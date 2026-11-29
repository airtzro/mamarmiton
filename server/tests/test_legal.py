"""Legal pages, acceptance of the conditions, deleting one's own account, and data retention."""

import sqlite3
from datetime import date, datetime, timezone

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import db, legal, security
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings
from test_api import PASSWORD, RID, jpeg_bytes, make_invite, put, register


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60,
                    legal_name="Jeanne <Dupont> & fils", legal_email="contact@example.org",
                    legal_address="1 rue des Lilas", legal_phone="01 02 03 04 05")


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


# ------------------------------------------------------------------ pages
@pytest.mark.parametrize("path", ["/mentions-legales", "/confidentialite", "/cgu"])
def test_legal_pages_are_public_filled_in_and_locked_down(client, path):
    r = client.get(path)
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/html")
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-frame-options"] == "DENY"
    assert "__LEGAL_" not in r.text and "__TERMS_" not in r.text and "__SITE_URL__" not in r.text
    assert "contact@example.org" in r.text
    assert "<Dupont>" not in r.text  # settings are text, never markup
    assert client.head(path).status_code == 200


def test_names_are_escaped_and_missing_values_flagged(tmp_path):
    (tmp_path / "cgu.html").write_text("<p>__LEGAL_NAME__ / __LEGAL_PHONE__ / __TERMS_VERSION__</p>", encoding="utf-8")
    page = legal.render("cgu", Settings(data_dir=tmp_path, legal_name="A <b>&</b>", legal_phone=""), root=tmp_path)
    assert page == f"<p>A &lt;b&gt;&amp;&lt;/b&gt; / [à compléter] / {legal.TERMS_VERSION}</p>"
    assert legal.render("nope", Settings(data_dir=tmp_path), root=tmp_path) is None


def test_stylesheet_served_but_not_the_raw_templates(client):
    assert client.get("/app/legal/legal.css").status_code == 200
    assert client.get("/app/legal/cgu.html").status_code == 404


def test_settings_read_from_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("MAMARMITON_LEGAL_NAME", " Jeanne ")
    monkeypatch.setenv("MAMARMITON_LEGAL_EMAIL", "a@b.fr")
    monkeypatch.delenv("MAMARMITON_SITE_URL", raising=False)
    s = Settings(data_dir=tmp_path)
    assert s.legal_name == "Jeanne" and s.legal_email == "a@b.fr"
    assert s.site_url == "https://mamarmiton.duckdns.org:51820"


# ------------------------------------------------------------------ terms
def test_register_needs_the_box_ticked(client, settings):
    code = make_invite(settings)
    body = {"invite": code, "username": "tata", "password": PASSWORD}
    r = client.post("/auth/register", json=body)
    assert r.status_code == 422
    assert "accepter les conditions" in r.json()["detail"]
    # the invite was not used up by the refusal
    r = client.post("/auth/register", json={**body, "accept_terms": True})
    assert r.status_code == 201
    assert r.json()["user"]["terms_version"] == legal.TERMS_VERSION
    conn = sqlite3.connect(settings.db_path)
    version, at = conn.execute("SELECT terms_version, terms_accepted_at FROM users WHERE username = 'tata'").fetchone()
    conn.close()
    assert version == legal.TERMS_VERSION and at


def test_me_says_whether_to_ask_and_post_terms_records_it(client, settings):
    headers = register(client, settings, "maman")
    me = client.get("/me", headers=headers).json()
    assert me["terms_version"] == me["terms_current"] == legal.TERMS_VERSION
    # an account from before the conditions existed
    conn = db.connect(settings.db_path)
    conn.execute("UPDATE users SET terms_version = NULL, terms_accepted_at = NULL WHERE username = 'maman'")
    conn.close()
    me = client.get("/me", headers=headers).json()
    assert me["terms_version"] is None and me["terms_current"] == legal.TERMS_VERSION
    login = client.post("/auth/login", json={"username": "maman", "password": PASSWORD}).json()
    assert login["user"]["terms_version"] is None
    assert client.post("/me/terms", json={"version": "1999-01-01"}, headers=headers).status_code == 409
    r = client.post("/me/terms", json={"version": legal.TERMS_VERSION}, headers=headers)
    assert r.status_code == 200 and r.json()["terms_version"] == legal.TERMS_VERSION
    assert client.get("/me", headers=headers).json()["terms_version"] == legal.TERMS_VERSION
    assert client.post("/me/terms", json={"version": legal.TERMS_VERSION}).status_code == 401


def test_migration_10_leaves_existing_accounts_to_be_asked(tmp_path):
    path = tmp_path / "x.sqlite3"
    conn = db.connect(path)
    conn.execute("BEGIN")
    for version, step in db.MIGRATIONS:
        if version < 10:
            step(conn)
    conn.execute("PRAGMA user_version = 9")
    conn.execute("COMMIT")
    conn.execute("INSERT INTO users (username, display_name, password_hash, created_at) VALUES ('m', 'M', 'x', 't')")
    conn.close()
    assert db.migrate(path) == (9, db.latest_version())
    conn = sqlite3.connect(path)
    assert conn.execute("SELECT terms_version, terms_accepted_at FROM users").fetchall() == [(None, None)]
    conn.close()


# ------------------------------------------------------- delete my account
def test_delete_my_account(client, settings):
    headers = register(client, settings, "tata")
    other = register(client, settings, "cousin")
    assert put(client, headers).status_code in (200, 201)
    r = client.post(f"/recipes/{RID}/images", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}, headers=headers)
    assert r.status_code == 201
    assert (settings.images_dir / RID).is_dir()
    assert client.put("/shares/book/cousin", json={"can_edit": False}, headers=headers).status_code in (200, 204)

    assert client.post("/me/delete", json={"password": "wrong password!"}, headers=headers).status_code == 403
    r = client.post("/me/delete", json={"password": PASSWORD}, headers=headers)
    assert r.status_code == 200, r.text
    assert r.json() == {"recipes": 1, "photos": 1}
    assert not (settings.images_dir / RID).exists()
    assert client.get("/me", headers=headers).status_code == 401  # signed out everywhere
    assert client.post("/auth/login", json={"username": "tata", "password": PASSWORD}).status_code == 401
    assert client.get("/recipes", headers=other).json()["visible_ids"] == []


def test_wrong_passwords_are_rate_limited(client, settings):
    headers = register(client, settings, "tata")
    for _ in range(3):  # login_attempts=3 in the test settings
        assert client.post("/me/delete", json={"password": "nope nope nope"}, headers=headers).status_code == 403
    assert client.post("/me/delete", json={"password": PASSWORD}, headers=headers).status_code == 429


def test_the_last_admin_cannot_delete_themself(client, settings):
    make_invite(settings)  # creates the admin account
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD})
    admin = {"Authorization": f"Bearer {r.json()['token']}"}
    r = client.post("/me/delete", json={"password": PASSWORD}, headers=admin)
    assert r.status_code == 409
    assert "seule personne" in r.json()["detail"]
    # with a second admin it works
    conn = db.connect(settings.db_path)
    conn.execute("INSERT INTO users (username, display_name, password_hash, is_admin, created_at) "
                 "VALUES ('admin2', 'Admin 2', ?, 1, ?)", (security.hash_password(PASSWORD), db.now()))
    conn.close()
    assert client.post("/me/delete", json={"password": PASSWORD}, headers=admin).status_code == 200


# ---------------------------------------------------------------- retention
def test_months_before():
    assert legal.months_before(date(2026, 11, 29), 12) == date(2025, 11, 29)
    assert legal.months_before(date(2026, 11, 29), 25) == date(2024, 10, 29)
    assert legal.months_before(date(2026, 3, 31), 1) == date(2026, 2, 28)
    assert legal.months_before(date(2024, 3, 31), 1) == date(2024, 2, 29)
    assert legal.months_before(date(2026, 1, 15), 13) == date(2024, 12, 15)


def test_purge_old_keeps_recent_rows(settings):
    TestClient(create_app(settings))  # creates the database
    conn = db.connect(settings.db_path)
    uid = conn.execute("INSERT INTO users (username, display_name, password_hash, created_at) "
                       "VALUES ('m', 'M', 'x', 't')").lastrowid
    for created in ("2025-11-28T10:00:00.000000+00:00", "2025-11-30T10:00:00.000000+00:00"):
        conn.execute("INSERT INTO reports (user_id, created_at, message) VALUES (?, ?, 'x')", (uid, created))
    for day in ("2024-10-28", "2024-10-29", "2026-11-01"):
        conn.execute("INSERT INTO usage_daily VALUES (?, 'web', 'active', 1)", (day,))
        conn.execute("INSERT INTO aisle_moves (day, client_kind, word, from_aisle, to_aisle) "
                     "VALUES (?, 'web', 'tomate', 'a', 'b')", (day,))
    now = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)
    assert legal.purge_old(conn, now) == {"reports": 1, "usage_daily": 1, "aisle_moves": 1}
    assert [r[0] for r in conn.execute("SELECT created_at FROM reports")] == ["2025-11-30T10:00:00.000000+00:00"]
    assert [r[0] for r in conn.execute("SELECT day FROM usage_daily ORDER BY day")] == ["2024-10-29", "2026-11-01"]
    assert legal.purge_old(conn, now) == {"reports": 0, "usage_daily": 0, "aisle_moves": 0}
    conn.close()


def test_daily_purge_runs_at_most_once_a_day(settings):
    TestClient(create_app(settings))
    conn = db.connect(settings.db_path)
    clock = [1000.0]
    purge = legal.DailyPurge(clock=lambda: clock[0])
    assert purge(conn) is not None
    clock[0] += 3600
    assert purge(conn) is None
    clock[0] += 24 * 3600
    assert purge(conn) is not None
    conn.close()


def test_every_web_folder_is_packaged():
    """The Docker image installs the package, so a web/ folder missing from package-data is
    absent in production (the legal pages were 404 on the NAS while the tests, which run from
    the source tree, passed)."""
    import tomllib
    from pathlib import Path, PurePosixPath

    root = Path(__file__).resolve().parents[1]
    globs = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))[
        "tool"]["setuptools"]["package-data"]["mamarmiton_server"]
    packaged = {str(PurePosixPath(g).parent) for g in globs}
    pkg = root / "mamarmiton_server"
    folders = {f.parent.relative_to(pkg).as_posix() for f in (pkg / "web").rglob("*")
               if f.is_file() and "__pycache__" not in f.parts}
    assert folders <= packaged, f"add to package-data: {sorted(folders - packaged)}"
