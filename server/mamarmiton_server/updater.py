"""Server self-update, started from the /admin dashboard and carried out on the NAS host.

The API container has no Docker access and a read-only filesystem, so it cannot update itself.
Instead the two sides talk through two small files in DATA_DIR/updates:

* ``request.json``: written by the API when an admin clicks "Vérifier" or "Installer";
* ``status.json``: written by this watcher (what is installed, what GitHub has, install progress).

The watcher runs on the host as the NAS user, from cron every minute (``ops/update-watch.sh``),
and stays up for about a minute, looking for a request every few seconds. It only uses the
standard library (the host has a plain python3), like ``backup prune``.

An install: check that the target is a fast-forward of what runs → snapshot of the data
(+ copy to the USB disk) → tag the running image as ``<image>:previous`` → ``git merge --ff-only``
→ ``docker compose up -d --build api`` → wait until the container is healthy. If the build or
the health check fails, it goes back to the previous commit and image on its own.
"""

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

UPDATES = "updates"                 # folder inside the data dir
REQUEST = "request.json"
STATUS = "status.json"
HEARTBEAT = "watcher.json"          # rewritten on every pass, so the dashboard knows the watcher runs
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
MAX_COMMITS = 30
AUTO_CHECK_S = 6 * 3600             # look at GitHub on its own this often (install stays manual)
HEALTH_TIMEOUT_S = 180
BUILD_TIMEOUT_S = 45 * 60
LOG_TAIL = 40


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def open_own(path: Path, mode: str):
    """Open a file in the updates folder for writing ("w" or "a") without following a symlink.

    That folder is writable from inside the container, while the watcher runs on the NAS itself:
    a link planted there must not make the watcher write over a file of the NAS account."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | (os.O_APPEND if mode == "a" else os.O_TRUNC)
    return os.fdopen(os.open(path, flags, 0o600), mode, encoding="utf-8")


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.unlink(missing_ok=True)  # whatever is there (a link included) goes; the file is made fresh
    with open_own(tmp, "w") as f:
        f.write(json.dumps(data, ensure_ascii=False, indent=1))
    tmp.replace(path)


class StepFailed(Exception):
    pass


class Watcher:
    def __init__(self, app_dir: Path, data_dir: Path, *, project: str = "server", service: str = "api",
                 branch: str | None = None, usb_dir: Path | None = None, log_file: Path | None = None,
                 run=subprocess.run, sleep=time.sleep, health_timeout_s: int = HEALTH_TIMEOUT_S):
        self.app_dir = app_dir                    # .../app/server (where docker-compose.yml is)
        self.repo = app_dir.parent                # the git clone
        self.folder = data_dir / UPDATES
        self.data_dir = data_dir
        self.project = project
        self.service = service
        self.image = f"{project}-{service}"
        self.branch = branch
        self.usb_dir = usb_dir
        self.log_file = log_file
        self._run = run
        self._sleep = sleep
        self.health_timeout_s = health_timeout_s
        self.status: dict = read_json(self.folder / STATUS) or {}
        self.output: list[str] = []

    # ------------------------------------------------------------ helpers
    def log(self, line: str) -> None:
        if self.log_file:
            try:
                with open_own(self.log_file, "a") as f:
                    f.write(f"{datetime.now():%F %T} {line}\n")
            except OSError:
                pass

    def sh(self, *cmd: str, cwd: Path | None = None, timeout: int = 300, check: bool = True) -> str:
        self.log("$ " + " ".join(cmd))
        try:
            p = self._run(list(cmd), cwd=str(cwd or self.repo), capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            raise StepFailed(f"« {' '.join(cmd[:3])} » a dépassé {timeout} s") from exc
        out = ((p.stdout or "") + (p.stderr or "")).strip()
        if out:
            self.log(out)
            self.output = (self.output + out.splitlines())[-LOG_TAIL:]
        if check and p.returncode != 0:
            raise StepFailed(f"« {' '.join(cmd[:4])} » a échoué (code {p.returncode})")
        return (p.stdout or "").strip()

    def git(self, *args: str, **kw) -> str:
        return self.sh("git", *args, **kw)

    def compose(self, *args: str, **kw) -> str:
        return self.sh("docker", "compose", "-p", self.project, *args, cwd=self.app_dir, **kw)

    def save(self, **changes) -> None:
        self.status.update(changes)
        write_json(self.folder / STATUS, self.status)

    def commit_info(self, ref: str) -> dict:
        sha, date, subject = self.git("log", "-1", "--format=%H%x1f%cI%x1f%s", ref).split("\x1f", 2)
        return {"sha": sha, "date": date, "subject": subject}

    def current_branch(self) -> str:
        return self.branch or self.git("rev-parse", "--abbrev-ref", "HEAD")

    # ------------------------------------------------------------ check
    def check(self) -> None:
        """git fetch, then record what runs, what GitHub has and the commits in between."""
        branch = self.current_branch()
        self.git("fetch", "--quiet", "origin", branch, timeout=120)
        remote = f"origin/{branch}"
        current = self.commit_info("HEAD")
        latest = self.commit_info(remote)
        behind = int(self.git("rev-list", "--count", f"HEAD..{remote}") or 0)
        ahead = int(self.git("rev-list", "--count", f"{remote}..HEAD") or 0)
        commits = []
        if behind:
            raw = self.git("log", f"--max-count={MAX_COMMITS}", "--format=%H%x1f%cI%x1f%s", f"HEAD..{remote}")
            for line in raw.splitlines():
                sha, date, subject = line.split("\x1f", 2)
                commits.append({"sha": sha, "date": date, "subject": subject})
        self.save(checked_at=now_iso(), branch=branch, current=current, latest=latest,
                  behind=behind, ahead=ahead, commits=commits, check_error=None)

    # ------------------------------------------------------------ install
    def container_health(self) -> str:
        cid = self.compose("ps", "-q", self.service, check=False).splitlines()
        if not cid:
            return "absent"
        return self.sh("docker", "inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
                       cid[0], check=False) or "unknown"

    def wait_healthy(self) -> bool:
        waited = 0
        while waited <= self.health_timeout_s:
            state = self.container_health()
            if state == "healthy":
                return True
            if state in ("unhealthy", "exited", "dead"):
                return False
            self._sleep(5)
            waited += 5
        return False

    def step(self, text: str) -> None:
        self.log("--- " + text)
        steps = self.status.get("steps") or []
        steps.append({"at": now_iso(), "text": text})
        self.save(step=text, steps=steps)

    def snapshot(self) -> str:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        name = f"predeploy-{stamp}"
        # a separate folder: the daily pruning of /data/backups keeps one snapshot per day
        self.compose("exec", "-T", self.service, "python", "-m", "mamarmiton_server", "backup",
                     f"/data/backups/{name}", timeout=600)
        folder = self.data_dir / "backups" / name
        if self.usb_dir:
            if not self.usb_dir.is_dir():
                raise StepFailed(f"Le disque USB n'est pas monté ({self.usb_dir}) : mise à jour annulée.")
            dest = self.usb_dir.parent / f"mamarmiton-{name}"
            shutil.copytree(folder, dest)
            for src in folder.iterdir():
                if src.is_file() and _sha256(src) != _sha256(dest / src.name):
                    raise StepFailed("La copie sur le disque USB est différente de l'original.")
            self.log(f"USB copy ok: {dest}")
        return name

    def install(self, target: str, by: str = "") -> None:
        self.output = []
        self.save(state="installing", target=target, by=by, started_at=now_iso(), finished_at=None,
                  message=None, steps=[], step=None, output=[], snapshot=None)
        old = None
        touched = False  # True once the code or the image may have changed: a failure then rolls back
        changed_files: list[str] = []
        try:
            self.step("Vérification de la version demandée")
            if not SHA_RE.match(target):
                raise StepFailed("Version demandée invalide.")
            if self.git("status", "--porcelain", "--untracked-files=no"):
                raise StepFailed("Le dossier de l'application sur le NAS a des modifications locales : mise à jour à faire à la main.")
            branch = self.current_branch()
            self.git("fetch", "--quiet", "origin", branch, timeout=120)
            old = self.git("rev-parse", "HEAD")
            if old == target:
                raise StepFailed("Cette version est déjà installée.")
            if self._rc("git", "merge-base", "--is-ancestor", old, target) != 0:
                raise StepFailed("La version demandée ne suit pas celle qui tourne (pas une simple avance).")
            if self._rc("git", "merge-base", "--is-ancestor", target, f"origin/{branch}") != 0:
                raise StepFailed(f"La version demandée n'est pas sur la branche {branch} de GitHub.")
            changed_files = self.git("diff", "--name-only", old, target).splitlines()

            self.step("Sauvegarde des données")
            self.save(snapshot=self.snapshot())

            self.step("Mise de côté de la version actuelle (retour arrière possible)")
            self.sh("docker", "tag", f"{self.image}:latest", f"{self.image}:previous")

            self.step("Téléchargement du nouveau code")
            touched = True
            self.git("merge", "--ff-only", "--quiet", target)

            self.step("Construction et redémarrage du serveur (quelques minutes)")
            self.compose("up", "-d", "--build", self.service, timeout=BUILD_TIMEOUT_S)
            if any(f.startswith("server/caddy/") for f in changed_files):
                self.compose("up", "-d", "--build", "caddy", timeout=BUILD_TIMEOUT_S)
                # not "caddy reload": git writes the Caddyfile as a new file, and the container keeps
                # the one it was started with (it is mounted alone); a restart mounts the new one
                self.compose("restart", "caddy")

            self.step("Vérification que le serveur répond")
            if not self.wait_healthy():
                raise StepFailed("Le nouveau serveur ne répond pas.")
        except StepFailed as exc:
            self.fail(str(exc), old if touched else None)
            return
        except Exception as exc:  # noqa: BLE001 - whatever happens, try to put the old version back
            self.fail(f"Erreur inattendue : {exc}", old if touched else None)
            return
        self.step("Terminé")
        self.save(state="done", finished_at=now_iso(), message="Mise à jour installée.", output=self.output)
        try:
            self.check()
        except StepFailed:
            pass

    def _rc(self, *cmd: str) -> int:
        self.log("$ " + " ".join(cmd))
        return self._run(list(cmd), cwd=str(self.repo), capture_output=True, text=True, timeout=60).returncode

    def fail(self, message: str, old: str | None) -> None:
        """``old`` = the commit to go back to, or None when nothing was changed yet."""
        self.log("ERROR: " + message)
        if not old:
            # the old server is still the one running
            self.save(state="failed", finished_at=now_iso(), message=message, output=self.output)
            return
        self.step("Retour à la version précédente")
        try:
            self.git("reset", "--hard", "--quiet", old)
            self.sh("docker", "tag", f"{self.image}:previous", f"{self.image}:latest")
            self.compose("up", "-d", self.service, timeout=600)
            ok = self.wait_healthy()
        except StepFailed as exc:
            message += f" Le retour arrière a aussi échoué ({exc})."
            ok = False
        if ok:
            self.save(state="rolled_back", finished_at=now_iso(), output=self.output,
                      message=message + " L'ancienne version a été remise et tourne.")
        else:
            snap = self.status.get("snapshot")
            self.save(state="failed", finished_at=now_iso(), output=self.output,
                      message=message + " L'ancienne version ne démarre pas non plus : intervention à la main nécessaire"
                      + (f" (sauvegarde d'avant : backups/{snap})." if snap else "."))
        try:
            self.check()
        except StepFailed:
            pass

    # ------------------------------------------------------------ loop
    def handle(self, request: dict) -> None:
        action = request.get("action")
        if action == "check":
            try:
                self.check()
            except StepFailed as exc:
                self.save(check_error=str(exc), checked_at=now_iso())
        elif action == "install":
            self.install(str(request.get("target", "")), str(request.get("by", ""))[:64])

    def take_request(self) -> dict | None:
        path = self.folder / REQUEST
        req = read_json(path)
        if path.exists():
            try:
                path.unlink()
            except OSError:
                pass
        return req

    def beat(self) -> None:
        write_json(self.folder / HEARTBEAT, {"seen_at": now_iso(), "pid": os.getpid()})

    def run(self, duration_s: float = 55, poll_s: float = 3) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        lock = open_own(self.folder / ".watcher.lock", "a")  # "a": never truncates through a link
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return  # the previous pass is still busy (an install takes minutes)
        try:
            if self.status.get("state") == "installing":
                # the host rebooted or the watcher was killed in the middle of an install
                self.save(state="failed", finished_at=now_iso(),
                          message="La mise à jour a été interrompue (redémarrage du NAS ?). Vérifiez la version qui tourne.")
            last = self.status.get("checked_at")
            if not last or _age_s(last) > AUTO_CHECK_S:
                try:
                    self.check()
                except StepFailed as exc:
                    self.save(check_error=str(exc), checked_at=now_iso())
            end = time.monotonic() + duration_s
            while True:
                self.beat()
                req = self.take_request()
                if req:
                    self.handle(req)
                if time.monotonic() >= end:
                    break
                self._sleep(poll_s)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            lock.close()


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _age_s(iso: str) -> float:
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds()
    except ValueError:
        return float("inf")


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python3 -m mamarmiton_server.updater",
                                description="Watch for update requests from /admin and install them (run on the NAS host).")
    p.add_argument("--app-dir", type=Path, default=Path(os.environ.get("APP_DIR", "/opt/mamarmiton/app/server")))
    p.add_argument("--data-dir", type=Path, default=Path(os.environ.get("DATA_DIR", "/opt/mamarmiton/data")))
    p.add_argument("--usb", type=Path, default=None,
                   help="the USB backups folder (the same one as backup-cron.sh): pre-update snapshots are copied next to it")
    p.add_argument("--project", default=os.environ.get("COMPOSE_PROJECT", "server"))
    p.add_argument("--log", type=Path, default=Path(os.environ.get("UPDATE_LOG", "/opt/mamarmiton/update.log")))
    p.add_argument("--once", action="store_true", help="handle a pending request and exit (no polling)")
    args = p.parse_args(argv)
    w = Watcher(args.app_dir, args.data_dir, project=args.project, usb_dir=args.usb, log_file=args.log)
    w.run(duration_s=0 if args.once else 55)
    return 0


if __name__ == "__main__":
    sys.exit(main())
