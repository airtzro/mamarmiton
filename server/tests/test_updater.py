"""Self-update from /admin: the API side (request/status files) and the host watcher (real git, fake docker)."""

import json
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import updater
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings
from test_admin import admin_headers  # noqa: F401 - fixture
from test_api import PASSWORD


def git(cwd, *args):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def commit(repo: Path, name: str, text: str = "x") -> str:
    path = repo / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", f"add {name}")
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def repos(tmp_path):
    """dev = where commits are made, origin = 'GitHub', app = the clone on the NAS."""
    origin = tmp_path / "origin.git"
    dev = tmp_path / "dev"
    git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    git(tmp_path, "clone", "-q", str(origin), str(dev))
    git(dev, "checkout", "-qb", "main")
    first = commit(dev, "server/docker-compose.yml")
    git(dev, "push", "-q", "origin", "main")
    app = tmp_path / "app"
    git(tmp_path, "clone", "-q", "-b", "main", str(origin), str(app))
    data = tmp_path / "data"
    (data / "backups").mkdir(parents=True)
    return {"origin": origin, "dev": dev, "app": app, "data": data, "first": first}


class FakeDocker:
    """Runs git for real; answers docker commands from a script of health states."""

    def __init__(self, data: Path, health=("healthy",), build_fails=False):
        self.calls: list[list[str]] = []
        self.data = data
        self.health = list(health)
        self.build_fails = build_fails

    def __call__(self, cmd, cwd=None, **kw):
        if cmd[0] != "docker":
            return subprocess.run(cmd, cwd=cwd, **kw)
        self.calls.append(cmd)
        out, rc = "", 0
        if "backup" in cmd:  # the snapshot "inside the container"
            folder = self.data / "backups" / Path(cmd[-1]).name
            folder.mkdir(parents=True)
            (folder / "mamarmiton-x.tar.gz").write_bytes(b"snapshot")
        elif cmd[-2:] == ["--build", "api"] and self.build_fails:
            rc, out = 1, "build error"
        elif cmd[4:6] == ["ps", "-q"]:
            out = "cid123"
        elif cmd[1] == "inspect":
            out = self.health.pop(0) if len(self.health) > 1 else self.health[0]
        return subprocess.CompletedProcess(cmd, rc, out, "")


def watcher(repos, docker, **kw):
    return updater.Watcher(repos["app"] / "server", repos["data"], run=docker, sleep=lambda s: None,
                           health_timeout_s=10, **kw)


def status(repos):
    return json.loads((repos["data"] / "updates" / "status.json").read_text())


# ---------------------------------------------------------------- watcher

def test_check_lists_new_commits(repos):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    w = watcher(repos, FakeDocker(repos["data"]))
    w.check()
    s = status(repos)
    assert s["current"]["sha"] == repos["first"]
    assert s["latest"]["sha"] == new
    assert s["behind"] == 1 and s["ahead"] == 0
    assert s["commits"][0]["subject"] == "add a.txt"


def test_install_backs_up_tags_merges_builds(repos, tmp_path):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    usb = tmp_path / "usb" / "snapshots"
    usb.mkdir(parents=True)
    docker = FakeDocker(repos["data"], health=("starting", "healthy"))
    w = watcher(repos, docker, usb_dir=usb)
    w.install(new, "admin")
    s = status(repos)
    assert s["state"] == "done", s
    assert git(repos["app"], "rev-parse", "HEAD") == new
    assert s["behind"] == 0
    assert any(c[:2] == ["docker", "tag"] and c[-1] == "server-api:previous" for c in docker.calls)
    assert any(c[-2:] == ["--build", "api"] for c in docker.calls)
    assert not any("caddy" in c for c in docker.calls)
    assert (usb.parent / f"mamarmiton-{s['snapshot']}" / "mamarmiton-x.tar.gz").read_bytes() == b"snapshot"
    # the backup came before the code changed
    tag_at = next(i for i, c in enumerate(docker.calls) if c[1] == "tag")
    assert next(i for i, c in enumerate(docker.calls) if "backup" in c) < tag_at


def test_caddy_changes_rebuild_caddy(repos):
    new = commit(repos["dev"], "server/caddy/Caddyfile")
    git(repos["dev"], "push", "-q")
    docker = FakeDocker(repos["data"])
    watcher(repos, docker).install(new)
    assert status(repos)["state"] == "done", status(repos)["message"]
    assert any(c[-2:] == ["--build", "caddy"] for c in docker.calls)
    assert any(c[-2:] == ["restart", "caddy"] for c in docker.calls)
    assert not any("reload" in c for c in docker.calls)


def test_unhealthy_new_version_is_rolled_back(repos):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    docker = FakeDocker(repos["data"], health=("unhealthy", "healthy"))
    watcher(repos, docker).install(new)
    s = status(repos)
    assert s["state"] == "rolled_back", s
    assert git(repos["app"], "rev-parse", "HEAD") == repos["first"]
    assert ["docker", "tag", "server-api:previous", "server-api:latest"] in docker.calls


def test_failed_build_is_rolled_back(repos):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    watcher(repos, FakeDocker(repos["data"], build_fails=True)).install(new)
    s = status(repos)
    assert s["state"] == "rolled_back"
    assert "build error" in s["output"]
    assert git(repos["app"], "rev-parse", "HEAD") == repos["first"]


def test_rollback_that_does_not_start_says_so(repos):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    watcher(repos, FakeDocker(repos["data"], health=("unhealthy",))).install(new)
    s = status(repos)
    assert s["state"] == "failed"
    assert "intervention à la main" in s["message"] and s["snapshot"] in s["message"]


def test_refuses_a_commit_that_is_not_on_the_branch(repos):
    git(repos["dev"], "checkout", "-qb", "other")
    stray = commit(repos["dev"], "b.txt")
    git(repos["dev"], "push", "-q", "origin", "other")
    git(repos["app"], "fetch", "-q", "origin", "other")
    docker = FakeDocker(repos["data"])
    watcher(repos, docker).install(stray)
    s = status(repos)
    assert s["state"] == "failed" and "branche" in s["message"]
    assert docker.calls == []  # nothing touched, no rollback
    assert git(repos["app"], "rev-parse", "HEAD") == repos["first"]


def test_refuses_local_changes(repos):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    (repos["app"] / "server" / "docker-compose.yml").write_text("edited by hand")
    docker = FakeDocker(repos["data"])
    watcher(repos, docker).install(new)
    assert "modifications locales" in status(repos)["message"]
    assert docker.calls == []


def test_missing_usb_cancels_before_touching_anything(repos, tmp_path):
    new = commit(repos["dev"], "a.txt")
    git(repos["dev"], "push", "-q")
    docker = FakeDocker(repos["data"])
    watcher(repos, docker, usb_dir=tmp_path / "not-mounted").install(new)
    s = status(repos)
    assert s["state"] == "failed" and "USB" in s["message"]
    assert not any(c[1] == "tag" for c in docker.calls)
    assert git(repos["app"], "rev-parse", "HEAD") == repos["first"]


def test_run_takes_the_request_and_beats(repos):
    folder = repos["data"] / "updates"
    updater.write_json(folder / "request.json", {"action": "check"})
    watcher(repos, FakeDocker(repos["data"])).run(duration_s=0)
    assert not (folder / "request.json").exists()
    assert (folder / "watcher.json").exists()
    assert status(repos)["behind"] == 0


def test_interrupted_install_is_reported(repos):
    updater.write_json(repos["data"] / "updates" / "status.json",
                       {"state": "installing", "checked_at": updater.now_iso()})
    watcher(repos, FakeDocker(repos["data"])).run(duration_s=0)
    assert status(repos)["state"] == "failed"


# ---------------------------------------------------------------- API

@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60)


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


SHA = "a" * 40


def alive(settings, **status):
    folder = settings.data_dir / "updates"
    updater.write_json(folder / "watcher.json", {"seen_at": updater.now_iso()})
    if status:
        updater.write_json(folder / "status.json", status)


def test_update_needs_admin(client):
    assert client.get("/admin/api/update").status_code == 401


def test_check_refused_when_watcher_missing(client, admin_headers):
    r = client.get("/admin/api/update", headers=admin_headers)
    assert r.json()["watcher_alive"] is False
    assert client.post("/admin/api/update/check", headers=admin_headers).status_code == 503


def test_check_writes_a_request(client, admin_headers, settings):
    alive(settings)
    r = client.post("/admin/api/update/check", headers=admin_headers)
    assert r.status_code == 202
    assert r.json()["pending"]["action"] == "check"


def test_install_needs_password_and_the_listed_commit(client, admin_headers, settings):
    alive(settings, behind=2, latest={"sha": SHA}, state="idle")
    url = "/admin/api/update/install"
    assert client.post(url, json={"admin_password": "wrong", "target": SHA}, headers=admin_headers).status_code == 403
    assert client.post(url, json={"admin_password": PASSWORD, "target": "b" * 40}, headers=admin_headers).status_code == 409
    assert client.post(url, json={"admin_password": PASSWORD, "target": "not-a-sha"}, headers=admin_headers).status_code == 422
    r = client.post(url, json={"admin_password": PASSWORD, "target": SHA}, headers=admin_headers)
    assert r.status_code == 202
    req = json.loads((settings.data_dir / "updates" / "request.json").read_text())
    assert req["action"] == "install" and req["target"] == SHA and req["by"] == "admin"
    # a second click while it waits
    assert client.post(url, json={"admin_password": PASSWORD, "target": SHA}, headers=admin_headers).status_code == 409


def test_install_refused_while_installing(client, admin_headers, settings):
    alive(settings, behind=1, latest={"sha": SHA}, state="installing")
    r = client.post("/admin/api/update/install", json={"admin_password": PASSWORD, "target": SHA}, headers=admin_headers)
    assert r.status_code == 409
