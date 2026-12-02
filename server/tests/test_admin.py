"""The /admin dashboard and its /admin/api routes."""

import json
import os
import re
import shutil
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import admin, adminstats, db, security
from mamarmiton_server.api import WEB_DIR, create_app
from mamarmiton_server.config import Settings
from test_api import PASSWORD, RID, RID2, jpeg_bytes, put, register

ADMIN_DIR = WEB_DIR / "admin"


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60)


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


@pytest.fixture
def admin_headers(client, settings):
    register(client, settings, "bootstrap")  # creates the 'admin' row through make_invite
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD, "device": "Tableau de bord admin"})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture
def maman(client, settings):
    return register(client, settings, "maman")


def rows(settings, sql, *params):
    conn = sqlite3.connect(settings.db_path)
    try:
        return conn.execute(sql, params).fetchall()
    finally:
        conn.close()


# ------------------------------------------------------------------- access
ADMIN_ROUTES = [
    ("GET", "/admin/api/overview"), ("GET", "/admin/api/users"), ("GET", "/admin/api/invites"),
    ("GET", "/admin/api/reports"), ("GET", "/admin/api/usage"), ("GET", "/admin/api/stats"), ("GET", "/admin/api/metrics"), ("GET", "/admin/api/security"),
    ("GET", "/admin/api/backups"), ("POST", "/admin/api/backups"), ("POST", "/admin/api/backups/drill"),
    ("GET", "/admin/api/users/maman/sessions"), ("POST", "/admin/api/users/maman/signout"),
    ("POST", "/admin/api/invites/cleanup"), ("POST", "/admin/api/reports/read-all"),
]


@pytest.mark.parametrize("method,path", ADMIN_ROUTES)
def test_admin_routes_refuse_anonymous_and_members(client, maman, method, path):
    assert client.request(method, path).status_code == 401
    assert client.request(method, path, headers=maman).status_code == 403


def test_admin_page_is_served_with_strict_csp_and_noindex(client):
    r = client.get("/admin")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    csp = r.headers["content-security-policy"]
    assert "script-src 'self'" in csp and "unsafe-inline" not in csp
    assert "noindex" in r.headers["x-robots-tag"]
    assert "<style" not in r.text and " style=" not in r.text
    assert '<script type="module" src="/app/admin/main.js">' in r.text


def test_admin_modules_and_their_imports_are_served(client):
    for js in ADMIN_DIR.glob("*.js"):
        assert client.get(f"/app/admin/{js.name}").status_code == 200
        for target in re.findall(r'from "(\.\.?/[\w./-]+)"', js.read_text(encoding="utf-8")):
            path = (ADMIN_DIR / target).resolve()
            assert path.is_file(), f"{js.name} imports missing {target}"
            assert client.get("/app/" + str(path.relative_to(WEB_DIR.resolve()))).status_code == 200
    assert client.get("/app/admin/admin.css").headers["content-type"].startswith("text/css")


def test_admin_code_never_parses_html():
    for js in ADMIN_DIR.glob("*.js"):
        code = js.read_text(encoding="utf-8")
        for danger in ("innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval("):
            assert danger not in code, f"{js.name} uses {danger}"


def test_admin_files_are_packaged():
    text = (Path(__file__).parents[1] / "pyproject.toml").read_text()
    assert '"web/admin/*"' in text


# ----------------------------------------------------------------- overview
def test_overview_counts_and_alerts(client, admin_headers, maman, settings):
    put(client, maman, RID)
    client.post(f"/recipes/{RID}/images", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}, headers=maman)
    client.post("/reports", json={"message": "ça plante"}, headers=maman)
    data = client.get("/admin/api/overview", headers=admin_headers).json()
    c = data["counts"]
    assert c["users"] == 3 and c["admins"] == 1 and c["recipes"] == 1 and c["photos"] == 1
    assert c["photo_bytes"] > 0 and c["unread_reports"] == 1 and c["active_users_7d"] >= 2
    assert data["server"]["schema"] == data["server"]["schema_latest"] == db.latest_version()
    views = {a["view"] for a in data["alerts"]}
    assert {"reports", "backups"} <= views  # unread report, no backup yet
    assert data["storage"]["db_bytes"] > 0
    # nothing in the overview reveals a recipe's content
    assert "Gâteau" not in json.dumps(data)


# ------------------------------------------------------------------- users
def test_users_list_has_counts_but_no_recipe_content(client, admin_headers, maman):
    put(client, maman, RID)
    put(client, maman, RID2, name="Tarte")
    client.put("/shares/book/bootstrap", json={"can_edit": False}, headers=maman)
    users = {u["username"]: u for u in client.get("/admin/api/users", headers=admin_headers).json()}
    assert users["maman"]["recipes"] == 2 and users["maman"]["devices"] == 1
    assert users["maman"]["shares_given"] == 1 and users["bootstrap"]["shares_received"] == 1
    assert users["admin"]["is_admin"] and users["admin"]["is_me"] and not users["maman"]["is_me"]
    assert "password_hash" not in users["maman"] and "id" not in users["maman"]
    text = json.dumps(users)
    assert "Tarte" not in text and "farine" not in text


def test_rename(client, admin_headers, maman):
    r = client.patch("/admin/api/users/maman", json={"display_name": "  Maman chérie "}, headers=admin_headers)
    assert r.json()["display_name"] == "Maman chérie"
    assert client.patch("/admin/api/users/maman", json={"display_name": " "}, headers=admin_headers).status_code == 422
    assert client.patch("/admin/api/users/nobody", json={"display_name": "x"}, headers=admin_headers).status_code == 404


def test_grant_and_revoke_admin_needs_password_and_keeps_one_admin(client, admin_headers, maman):
    r = client.patch("/admin/api/users/maman", json={"is_admin": True, "admin_password": "wrong"}, headers=admin_headers)
    assert r.status_code == 403
    r = client.patch("/admin/api/users/maman", json={"is_admin": True, "admin_password": PASSWORD}, headers=admin_headers)
    assert r.json()["is_admin"] is True
    assert client.get("/admin/api/users", headers=maman).status_code == 200
    r = client.patch("/admin/api/users/maman", json={"is_admin": False, "admin_password": PASSWORD}, headers=admin_headers)
    assert r.json()["is_admin"] is False
    r = client.patch("/admin/api/users/admin", json={"is_admin": False, "admin_password": PASSWORD}, headers=admin_headers)
    assert r.status_code == 409  # last admin


def test_sessions_list_and_revoke(client, admin_headers, maman):
    client.post("/auth/login", json={"username": "maman", "password": PASSWORD, "device": "PC cuisine"})
    sessions = client.get("/admin/api/users/maman/sessions", headers=admin_headers).json()
    assert len(sessions) == 2 and {s["device"] for s in sessions} >= {"PC cuisine"}
    assert all(len(s["id"]) == 16 and not s["current"] for s in sessions)
    target = next(s for s in sessions if s["device"] == "PC cuisine")
    assert client.delete(f"/admin/api/users/maman/sessions/{target['id']}", headers=admin_headers).status_code == 204
    assert len(client.get("/admin/api/users/maman/sessions", headers=admin_headers).json()) == 1
    assert client.get("/me", headers=maman).status_code == 200  # the other device is untouched
    assert client.delete(f"/admin/api/users/maman/sessions/{target['id']}", headers=admin_headers).status_code == 404
    assert client.delete("/admin/api/users/maman/sessions/' OR 1=1 --", headers=admin_headers).status_code == 404
    mine = client.get("/admin/api/users/admin/sessions", headers=admin_headers).json()
    assert [s["current"] for s in mine] == [True]


def test_sign_out_everywhere_keeps_the_admins_own_session(client, admin_headers, maman):
    assert client.post("/admin/api/users/maman/signout", headers=admin_headers).json() == {"signed_out": 1}
    assert client.get("/me", headers=maman).status_code == 401
    client.post("/admin/api/users/admin/signout", headers=admin_headers)
    assert client.get("/me", headers=admin_headers).status_code == 200


def test_reset_password(client, admin_headers, maman):
    assert client.post("/admin/api/users/maman/password", json={"admin_password": "nope"},
                       headers=admin_headers).status_code == 403
    r = client.post("/admin/api/users/maman/password", json={"admin_password": PASSWORD}, headers=admin_headers)
    temp = r.json()["password"]
    assert re.fullmatch(r"[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}", temp)
    assert security.password_problem(temp, "maman") is None
    assert client.get("/me", headers=maman).status_code == 401  # devices signed out
    assert client.post("/auth/login", json={"username": "maman", "password": PASSWORD}).status_code == 401
    assert client.post("/auth/login", json={"username": "maman", "password": temp}).status_code == 200
    assert client.post("/admin/api/users/admin/password", json={"admin_password": PASSWORD},
                       headers=admin_headers).status_code == 409


NEW_PW = "Un-Nouveau-Mot-2026"


def reset_token(client, admin_headers, who="maman"):
    r = client.post(f"/admin/api/users/{who}/reset-link", json={"admin_password": PASSWORD}, headers=admin_headers)
    assert r.status_code == 200, r.text
    link = r.json()["link"]
    # the token rides in the fragment (never sent to a server), on the public site address
    assert link.startswith(f"{Settings().site_url}/#/nouveau-mot-de-passe/")
    return link.rsplit("/", 1)[1]


def test_reset_link_lets_the_person_choose_a_password_once(client, settings, admin_headers, maman):
    assert client.post("/admin/api/users/maman/reset-link", json={"admin_password": "nope"},
                       headers=admin_headers).status_code == 403
    assert client.post("/admin/api/users/admin/reset-link", json={"admin_password": PASSWORD},
                       headers=admin_headers).status_code == 409  # own account: "Mon compte"
    token = reset_token(client, admin_headers)
    # only the hash is stored, and the old password still works until the link is used
    assert rows(settings, "SELECT COUNT(*) FROM password_resets WHERE token_hash = ?", security.sha256(token))[0][0] == 1
    assert not rows(settings, "SELECT 1 FROM password_resets WHERE token_hash = ?", token)
    assert client.post("/auth/login", json={"username": "maman", "password": PASSWORD}).status_code == 200

    check = client.post("/auth/reset/check", json={"token": token})
    assert check.status_code == 200 and check.json()["username"] == "maman"
    weak = client.post("/auth/reset", json={"token": token, "password": "abc"})
    assert weak.status_code == 422
    assert client.post("/auth/reset/check", json={"token": token}).status_code == 200  # still valid after a refused password

    r = client.post("/auth/reset", json={"token": token, "password": NEW_PW, "device": "Navigateur web"})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["username"] == "maman"
    assert client.get("/me", headers={"Authorization": f"Bearer {r.json()['token']}"}).status_code == 200
    assert client.get("/me", headers=maman).status_code == 401  # every other device signed out
    assert client.post("/auth/login", json={"username": "maman", "password": PASSWORD}).status_code == 401
    assert client.post("/auth/login", json={"username": "maman", "password": NEW_PW}).status_code == 200
    # used: gone
    assert client.post("/auth/reset", json={"token": token, "password": "Encore-Un-Autre-2026"}).status_code == 404
    assert not rows(settings, "SELECT 1 FROM password_resets")


def test_a_new_reset_link_replaces_the_old_and_links_expire(client, settings, admin_headers, maman):
    first = reset_token(client, admin_headers)
    second = reset_token(client, admin_headers)
    assert client.post("/auth/reset/check", json={"token": first}).status_code == 404
    assert client.post("/auth/reset/check", json={"token": second}).status_code == 200
    conn = sqlite3.connect(settings.db_path)
    conn.execute("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00+00:00'")
    conn.commit(); conn.close()
    assert client.post("/auth/reset", json={"token": second, "password": NEW_PW}).status_code == 404
    assert not rows(settings, "SELECT 1 FROM password_resets")  # expired rows are cleaned


def test_reset_link_guesses_are_rate_limited(client, admin_headers, maman):
    codes = [client.post("/auth/reset/check", json={"token": f"guess{i}"}).status_code for i in range(5)]
    assert codes[:3] == [404, 404, 404] and codes[-1] == 429
    token = reset_token(client, admin_headers)
    assert client.post("/auth/reset", json={"token": token, "password": NEW_PW}).status_code == 429  # same IP, still blocked


def test_reset_links_go_with_the_account(client, settings, admin_headers, maman):
    reset_token(client, admin_headers)
    r = client.post("/admin/api/users/maman/delete", json={"admin_password": PASSWORD, "confirm_username": "maman"},
                    headers=admin_headers)
    assert r.status_code == 200
    assert not rows(settings, "SELECT 1 FROM password_resets")


def test_password_confirmation_is_rate_limited(client, admin_headers, maman):
    codes = [client.post("/admin/api/users/maman/password", json={"admin_password": "bad"},
                         headers=admin_headers).status_code for _ in range(4)]
    assert codes == [403, 403, 403, 429]
    # and it shows up as a lockout the admin can lift
    blocked = client.get("/admin/api/security", headers=admin_headers).json()["blocked"]
    assert any(b["username"] == "pw:admin" for b in blocked)
    b = next(b for b in blocked if b["username"] == "pw:admin")
    client.post("/admin/api/security/unblock", json={"ip": b["ip"], "username": b["username"]}, headers=admin_headers)
    assert client.post("/admin/api/users/maman/password", json={"admin_password": PASSWORD},
                       headers=admin_headers).status_code == 200


def test_reset_password_lifts_the_users_lockout(client, admin_headers, maman):
    for _ in range(3):
        client.post("/auth/login", json={"username": "maman", "password": "wrong password"})
    assert client.post("/auth/login", json={"username": "maman", "password": PASSWORD}).status_code == 429
    temp = client.post("/admin/api/users/maman/password", json={"admin_password": PASSWORD},
                       headers=admin_headers).json()["password"]
    assert client.post("/auth/login", json={"username": "maman", "password": temp}).status_code == 200


def test_delete_user_removes_recipes_photos_and_shares(client, admin_headers, maman, settings):
    put(client, maman, RID)
    client.post(f"/recipes/{RID}/images", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}, headers=maman)
    client.put("/shares/book/bootstrap", json={"can_edit": False}, headers=maman)
    assert (settings.images_dir / RID).is_dir()
    url = "/admin/api/users/maman/delete"
    assert client.post(url, json={"admin_password": PASSWORD, "confirm_username": "mama"},
                       headers=admin_headers).status_code == 422
    assert client.post(url, json={"admin_password": "nope", "confirm_username": "maman"},
                       headers=admin_headers).status_code == 403
    r = client.post(url, json={"admin_password": PASSWORD, "confirm_username": "Maman"}, headers=admin_headers)
    assert r.status_code == 200 and r.json() == {"username": "maman", "recipes": 1, "photos": 1}
    assert not (settings.images_dir / RID).exists()
    assert rows(settings, "SELECT COUNT(*) FROM recipes")[0][0] == 0
    assert rows(settings, "SELECT COUNT(*) FROM images")[0][0] == 0
    assert rows(settings, "SELECT COUNT(*) FROM book_shares")[0][0] == 0
    assert client.get("/me", headers=maman).status_code == 401
    assert client.post("/admin/api/users/admin/delete", json={"admin_password": PASSWORD, "confirm_username": "admin"},
                       headers=admin_headers).status_code == 409


def test_deleted_users_recipes_leave_the_people_they_were_shared_with(client, admin_headers, maman, settings):
    other = register(client, settings, "fille")
    put(client, maman, RID)
    client.put("/shares/book/fille", json={"can_edit": False}, headers=maman)
    first = client.get("/recipes", headers=other).json()
    assert RID in json.dumps(first)
    client.post("/admin/api/users/maman/delete", json={"admin_password": PASSWORD, "confirm_username": "maman"},
                headers=admin_headers)
    later = client.get(f"/recipes?since={first['seq']}", headers=other).json()
    assert RID not in json.dumps(later)


# ------------------------------------------------------------------ invites
def test_invites_list_revoke_and_cleanup(client, admin_headers, maman, settings):
    code = client.post("/invites", json={"note": "tante Marie"}, headers=admin_headers).json()["code"]
    conn = db.connect(settings.db_path)
    conn.execute("INSERT INTO invites (code_hash, created_by, note, created_at, expires_at) "
                 "VALUES ('deadbeef' || hex(randomblob(28)), 1, 'old', '2020-01-01', '2020-01-08')")
    conn.close()
    invites = client.get("/admin/api/invites", headers=admin_headers).json()
    by_note = {i["note"]: i for i in invites}
    assert by_note["tante Marie"]["status"] == "open"
    assert by_note["old"]["status"] == "expired"
    assert any(i["status"] == "used" and i["used_by"] == "maman" for i in invites)
    assert code not in json.dumps(invites) and security.sha256(code) not in json.dumps(invites)
    used = next(i for i in invites if i["status"] == "used")
    assert client.delete(f"/admin/api/invites/{used['id']}", headers=admin_headers).status_code == 409
    assert client.delete(f"/admin/api/invites/{by_note['tante Marie']['id']}", headers=admin_headers).status_code == 204
    r = client.post("/auth/register", json={"invite": code, "username": "marie", "password": PASSWORD, "accept_terms": True})
    assert r.status_code == 403  # the revoked code no longer works
    assert client.post("/admin/api/invites/cleanup", headers=admin_headers).json() == {"deleted": 1}
    assert client.delete("/admin/api/invites/zz", headers=admin_headers).status_code == 404


def test_invite_with_a_member_account_is_refused(client, maman):
    assert client.post("/invites", json={"note": "x"}, headers=maman).status_code == 403


# ------------------------------------------------------------------ reports
def test_reports_read_unread_delete(client, admin_headers, maman):
    a = client.post("/reports", json={"message": "premier", "log_tail": "ligne 1"}, headers=maman).json()["id"]
    b = client.post("/reports", json={"message": "second"}, headers=maman).json()["id"]
    unread = client.get("/admin/api/reports?status=unread", headers=admin_headers).json()
    assert [r["id"] for r in unread] == [b, a] and unread[1]["username"] == "maman" and unread[1]["log_tail"] == "ligne 1"
    assert client.post(f"/admin/api/reports/{a}/read", json={"read": True}, headers=admin_headers).status_code == 204
    assert [r["id"] for r in client.get("/admin/api/reports?status=unread", headers=admin_headers).json()] == [b]
    client.post(f"/admin/api/reports/{a}/read", json={"read": False}, headers=admin_headers)
    assert client.post("/admin/api/reports/read-all", headers=admin_headers).json() == {"marked": 2}
    assert client.delete(f"/admin/api/reports/{a}", headers=admin_headers).status_code == 204
    assert [r["id"] for r in client.get("/admin/api/reports", headers=admin_headers).json()] == [b]
    assert client.post("/admin/api/reports/999/read", json={"read": True}, headers=admin_headers).status_code == 404
    assert client.get("/admin/api/reports?status=evil", headers=admin_headers).status_code == 422



def test_reports_labels_filter_and_relabel(client, admin_headers, maman):
    bug = client.post("/reports", json={"message": "ça plante"}, headers=maman).json()["id"]  # old apps: no label
    idea = client.post("/reports", json={"message": "des menus", "category": "idea"}, headers=maman).json()["id"]
    other = client.post("/reports", json={"message": "bravo", "category": "other", "category_other": "  un   merci "},
                        headers=maman).json()["id"]
    # "other" must say what it is; unknown labels are refused
    assert client.post("/reports", json={"message": "x", "category": "other"}, headers=maman).status_code == 422
    assert client.post("/reports", json={"message": "x", "category": "other", "category_other": "  "},
                       headers=maman).status_code == 422
    assert client.post("/reports", json={"message": "x", "category": "spam"}, headers=maman).status_code == 422
    # the side text is dropped when the label is not "other"
    client.post("/reports", json={"message": "y", "category": "idea", "category_other": "ignored"}, headers=maman)

    def ids(**query):
        q = "&".join(f"{k}={v}" for k, v in query.items())
        return [r["id"] for r in client.get(f"/admin/api/reports?{q}", headers=admin_headers).json()]

    all_rows = {r["id"]: r for r in client.get("/admin/api/reports", headers=admin_headers).json()}
    assert all_rows[bug]["category"] == "bug" and all_rows[other]["category_other"] == "un merci"
    assert all(r["category_other"] == "" for r in all_rows.values() if r["category"] != "other")
    assert ids(category="bug") == [bug]
    assert ids(category="other") == [other]
    assert idea in ids(category="idea") and bug not in ids(category="idea")
    assert client.get("/admin/api/reports?category=evil", headers=admin_headers).status_code == 422
    assert client.get("/admin/api/reports/counts", headers=admin_headers).json() == {"bug": 1, "idea": 2, "other": 1}

    client.post(f"/admin/api/reports/{bug}/read", json={"read": True}, headers=admin_headers)
    assert ids(status="unread", category="bug") == []
    assert client.get("/admin/api/reports/counts?status=unread", headers=admin_headers).json()["bug"] == 0

    # the admin moves a message to another label
    url = f"/admin/api/reports/{bug}/category"
    assert client.post(url, json={"category": "other"}, headers=admin_headers).status_code == 422
    assert client.post(url, json={"category": "other", "category_other": "question"}, headers=admin_headers).status_code == 204
    assert bug in ids(category="other")
    assert client.post(url, json={"category": "idea", "category_other": "x"}, headers=admin_headers).status_code == 204
    row = next(r for r in client.get("/admin/api/reports", headers=admin_headers).json() if r["id"] == bug)
    assert (row["category"], row["category_other"]) == ("idea", "")
    assert client.post("/admin/api/reports/999/category", json={"category": "bug"}, headers=admin_headers).status_code == 404
    assert client.post(url, json={"category": "bug"}, headers=maman).status_code in (401, 403)


# -------------------------------------------------------------------- usage
def test_usage_summary(client, admin_headers, maman):
    from datetime import date
    client.post("/usage", json={"client": "web/1", "days": {date.today().isoformat(): {"search": 2, "active": 1}}},
                headers=maman)
    data = client.get("/admin/api/usage?days=28", headers=admin_headers).json()
    assert len(data["weeks"]) == 4
    search = next(e for e in data["events"] if e["event"] == "search")
    assert search["counts"][-1] == 2 and search["total"] == 2 and search["days"] == 1
    assert data["events"][-1]["event"] == "search"  # least used first
    assert data["active"]["web"][-1] == 1
    assert client.get("/admin/api/usage?days=3", headers=admin_headers).status_code == 422


# ------------------------------------------------------------------ backups
def test_backup_now_drill_and_status(client, admin_headers, maman, settings):
    put(client, maman, RID)
    status = client.get("/admin/api/backups", headers=admin_headers).json()
    assert status["snapshots"] == [] and status["stale"] and status["drill_due"] and status["nightly"] is None
    r = client.post("/admin/api/backups", headers=admin_headers)
    assert r.status_code == 201 and r.json()["counts"]["recipes"] == 1
    assert client.post("/admin/api/backups", headers=admin_headers).status_code == 429  # one per minute
    status = client.get("/admin/api/backups", headers=admin_headers).json()
    assert len(status["snapshots"]) == 1 and not status["stale"]
    drill = client.post("/admin/api/backups/drill", headers=admin_headers).json()
    assert drill["ok"] is True and drill["snapshot"] == r.json()["name"]
    status = client.get("/admin/api/backups", headers=admin_headers).json()
    assert status["drill"]["ok"] and not status["drill_due"]
    assert client.post("/admin/api/backups/drill?name=../../etc/passwd", headers=admin_headers).status_code == 404
    overview = client.get("/admin/api/overview", headers=admin_headers).json()
    assert "backups" not in {a["view"] for a in overview["alerts"]}


def test_nightly_status_file_is_reported(client, admin_headers, settings):
    folder = settings.data_dir / "backups"
    folder.mkdir()
    (folder / "last-run.json").write_text(json.dumps({"finished_at": db.now(), "exit": 1, "message": "USB absent",
                                                      "snapshot": "", "usb": False, "offsite": "off"}))
    assert client.get("/admin/api/backups", headers=admin_headers).json()["nightly"]["message"] == "USB absent"
    alerts = client.get("/admin/api/overview", headers=admin_headers).json()["alerts"]
    assert any("USB absent" in a["text"] for a in alerts)
    (folder / "last-run.json").write_text("not json")
    assert client.get("/admin/api/backups", headers=admin_headers).json()["nightly"] is None


@pytest.mark.skipif(shutil.which("bash") is None or shutil.which("sha256sum") is None, reason="needs bash")
def test_backup_cron_script_writes_the_status_file(tmp_path):
    """Run ops/backup-cron.sh with a fake `docker` that drops a snapshot, and read the status it writes."""
    data, usb, bin_dir = tmp_path / "data", tmp_path / "usb", tmp_path / "bin"
    for d in (data / "backups", usb, bin_dir):
        d.mkdir(parents=True)
    (bin_dir / "docker").write_text(
        "#!/bin/sh\n"
        f"printf 'x' > '{data}/backups/mamarmiton-20261127-031500.tar.gz'\n"
        "echo 'Sauvegarde : ok'\n")
    (bin_dir / "docker").chmod(0o755)
    server = Path(__file__).parents[1]
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "DATA_DIR": str(data), "APP_DIR": str(server),
           "LOG_FILE": str(tmp_path / "backup.log"), "MAMARMITON_OPS_ENV": str(tmp_path / "none.env"),
           "DOCKER_CONFIG": str(tmp_path / "docker-config")}
    r = subprocess.run(["bash", str(server / "ops" / "backup-cron.sh"), str(usb)], env=env,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr
    status = json.loads((data / "backups" / "last-run.json").read_text())
    assert status["exit"] == 0 and status["usb"] is True and status["offsite"] == "off"
    assert status["snapshot"] == "mamarmiton-20261127-031500.tar.gz"

    # a missing USB folder is reported too
    r = subprocess.run(["bash", str(server / "ops" / "backup-cron.sh"), str(tmp_path / "unplugged")], env=env,
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 1
    status = json.loads((data / "backups" / "last-run.json").read_text())
    assert status["exit"] == 1 and "does not exist" in status["message"]


def test_temporary_passwords_are_unique_and_readable():
    seen = {admin.new_temporary_password() for _ in range(200)}
    assert len(seen) == 200
    assert all(not set(p) & set("01ilo") for p in seen)


# ---------------------------------------------------------------- statistics
def test_stats_counts_by_day_without_any_recipe_content(client, admin_headers, maman, settings):
    today = datetime.now(timezone.utc).date()
    put(client, maman, RID, cree_le=f"{today}T09:00:00")
    put(client, maman, RID2, name="Tarte secrète", cree_le=f"{today - timedelta(days=2)}T09:00:00")
    client.post(f"/recipes/{RID}/images", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}, headers=maman)
    client.post("/reports", json={"message": "ça plante"}, headers=maman)
    conn = sqlite3.connect(settings.db_path)
    uid = conn.execute("SELECT id FROM users WHERE username = 'maman'").fetchone()[0]
    conn.execute("INSERT INTO cooks (id, user_id, recipe_id, cooked_at) VALUES ('c1', ?, ?, ?)", (uid, RID, f"{today}T12:00:00+00:00"))
    conn.execute("INSERT INTO usage_daily (day, client_kind, event, count) VALUES (?, 'web', 'active', 3)", (str(today),))
    conn.execute("INSERT INTO usage_daily (day, client_kind, event, count) VALUES (?, 'web', 'url_import', 2)", (str(today),))
    conn.execute("INSERT INTO ai_usage (user_id, month, used) VALUES (?, ?, 4)", (uid, today.strftime("%Y-%m")))
    conn.commit()
    conn.close()

    r = client.get("/admin/api/stats?days=30", headers=admin_headers)
    assert r.status_code == 200
    d = r.json()
    assert d["days"] == 30 and d["end"] == str(today) and d["start"] == str(today - timedelta(days=29))
    for key in ("accounts", "recipes", "cooks", "photos", "reports", "invites"):
        assert len(d[key]["daily"]) == 30
    assert d["accounts"]["daily"][-1] == 3 and d["accounts"]["before"] == 0
    assert d["recipes"]["daily"][-1] == 1 and d["recipes"]["daily"][-3] == 1 and d["recipes"]["total"] == 2
    assert d["cooks"]["daily"][-1] == 1 and d["cooks"]["people_daily"][-1] == 1
    assert d["cooks"]["total"] == 1 and d["cooks"]["recipes_cooked"] == 1
    assert d["cooks"]["duration"]["unknown"] == 1 and d["cooks"]["duration"]["average_s"] is None
    assert d["photos"]["daily"][-1] == 1 and d["reports"]["daily"][-1] == 1
    assert d["active_devices"]["web"][-1] == 3 and d["active_devices"]["desktop"] == [0] * 30
    assert d["imports"]["url_import"][-1] == 2 and d["imports"]["pdf_import"] == [0] * 30
    assert d["ai"]["months"][-1] == {"month": today.strftime("%Y-%m"), "used": 4, "people": 1}
    assert len(d["ai"]["months"]) == 12
    assert d["tiers"]["base"] + d["tiers"]["plus"] == 3
    assert sum(b["count"] for b in d["last_activity"]["buckets"]) == 3
    assert d["top_storage"][0]["username"] == "maman" and d["top_storage"][0]["photo_bytes"] > 0
    assert d["top_recipes"][0]["recipes"] == 2
    assert "Tarte" not in r.text and "Gâteau" not in r.text  # counts only


def test_stats_period_is_validated_and_old_data_becomes_the_baseline(client, admin_headers, maman, settings):
    assert client.get("/admin/api/stats?days=3", headers=admin_headers).status_code == 422
    assert client.get("/admin/api/stats?days=9999", headers=admin_headers).status_code == 422
    conn = sqlite3.connect(settings.db_path)
    conn.execute("UPDATE users SET created_at = '2020-01-01T00:00:00+00:00' WHERE username = 'maman'")
    conn.commit()
    conn.close()
    d = client.get("/admin/api/stats?days=7", headers=admin_headers).json()
    assert d["accounts"]["before"] == 1 and sum(d["accounts"]["daily"]) == 2


def test_stats_on_an_empty_server_is_all_zeros(client, admin_headers):
    d = client.get("/admin/api/stats", headers=admin_headers).json()
    assert d["days"] == 90 and sum(d["cooks"]["daily"]) == 0 and d["cooks"]["recipes_cooked"] == 0
    assert d["recipes"]["total"] == 0 and d["top_storage"][0]["photo_bytes"] == 0


def test_stats_uses_measured_cook_durations_when_the_column_exists(client, admin_headers, maman, settings):
    put(client, maman, RID)
    conn = sqlite3.connect(settings.db_path)
    uid = conn.execute("SELECT id FROM users WHERE username = 'maman'").fetchone()[0]
    if not any(r[1] == "duration_s" for r in conn.execute("PRAGMA table_info(cooks)")):
        pytest.skip("cooks.duration_s (migration 12) is not in this tree")
    conn.execute("INSERT INTO cooks (id, user_id, recipe_id, cooked_at, duration_s) VALUES ('a', ?, ?, '2026-01-01T10:00:00', 600)", (uid, RID))
    conn.execute("INSERT INTO cooks (id, user_id, recipe_id, cooked_at, duration_s) VALUES ('b', ?, ?, '2026-01-02T10:00:00', 1800)", (uid, RID))
    conn.execute("INSERT INTO cooks (id, user_id, recipe_id, cooked_at) VALUES ('c', ?, ?, '2026-01-03T10:00:00')", (uid, RID))
    conn.commit()
    conn.close()
    dur = client.get("/admin/api/stats", headers=admin_headers).json()["cooks"]["duration"]
    assert dur == {"known": 2, "unknown": 1, "average_s": 1200}


def test_stats_module_stays_tolerant_without_the_duration_column(tmp_path):
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE cooks (id TEXT, user_id INT, recipe_id TEXT, cooked_at TEXT)")
    assert adminstats._has_column(conn, "cooks", "duration_s") is False
    assert adminstats._has_column(conn, "cooks", "cooked_at") is True


def test_statistics_view_is_in_the_navigation():
    main = (ADMIN_DIR / "main.js").read_text(encoding="utf-8")
    assert 'id: "statistiques"' in main and 'id: "charge"' in main
    assert "https://" not in "".join((ADMIN_DIR / n).read_text(encoding="utf-8") for n in ("charts.js", "chartmath.js", "charge-view.js"))
