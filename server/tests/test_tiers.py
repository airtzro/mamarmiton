"""Account tiers and monthly AI credits: base = no AI, plus = 30 a month, admin can add more."""

import sqlite3

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import db, importer, tiers
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings

from test_admin import PASSWORD, register  # noqa: F401
from test_import import RECIPE_TEXT, FakeModel, FakeOcr, post

ANSWER = {"nom": "Tarte", "ingredients": [{"nom": "farine", "quantité": "250 g"}], "etapes": ["Cuire."]}


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60)


@pytest.fixture
def app(settings, monkeypatch):
    monkeypatch.setattr(importer.pipeline, "rules_are_clear", lambda rules: False)  # always ask the model
    app = create_app(settings)
    app.state.importer.ocr = FakeOcr(ok=False)
    app.state.importer.model = FakeModel(ANSWER)
    return app


@pytest.fixture
def client(app):
    return TestClient(app)


@pytest.fixture
def admin_headers(client, settings):
    register(client, settings, "bootstrap")
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD, "device": "admin"})
    return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture
def maman(client, settings):
    return register(client, settings, "maman")


def set_user(client, admin_headers, **body):
    r = client.patch("/admin/api/users/maman", headers=admin_headers, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_new_accounts_are_base_and_get_no_ai(client, maman):
    me = client.get("/me", headers=maman).json()
    assert me["tier"] == "base" and me["ai_allowance"] == 0
    body = post(client, maman, text=RECIPE_TEXT).json()
    assert body["method"] == "regles"
    assert importer.W_NO_AI_TIER in body["warnings"]


def test_plus_gets_thirty_then_falls_back_to_rules(client, app, settings, admin_headers, maman):
    assert set_user(client, admin_headers, tier="plus")["ai_allowance"] == tiers.TIERS["plus"] == 30
    uid = sqlite3.connect(settings.db_path).execute("SELECT id FROM users WHERE username='maman'").fetchone()[0]
    conn = db.connect(settings.db_path)
    conn.execute("INSERT INTO ai_usage (user_id, month, used) VALUES (?, ?, 29)", (uid, tiers.month()))
    assert post(client, maman, text=RECIPE_TEXT).json()["method"] == "ia"
    body = post(client, maman, text=RECIPE_TEXT).json()
    assert body["method"] == "regles" and importer.W_NO_AI_CREDIT in body["warnings"]
    status = client.get("/import/status", headers=maman).json()
    assert status["ai_used"] == 30 and status["ai_left"] == 0


def test_admin_extra_credits_and_reset(client, admin_headers, maman):
    r = set_user(client, admin_headers, ai_extra=2)  # still base: only the extra
    assert r["ai_allowance"] == 2
    assert post(client, maman, text=RECIPE_TEXT).json()["method"] == "ia"
    assert post(client, maman, text=RECIPE_TEXT).json()["method"] == "ia"
    assert post(client, maman, text=RECIPE_TEXT).json()["method"] == "regles"
    assert set_user(client, admin_headers, reset_ai_month=True)["ai_left"] == 2
    users = {u["username"]: u for u in client.get("/admin/api/users", headers=admin_headers).json()}
    assert users["maman"]["ai_extra"] == 2 and users["maman"]["ai_used"] == 0


def test_failed_model_gives_the_credit_back(client, app, admin_headers, maman):
    set_user(client, admin_headers, tier="plus")
    app.state.importer.model = FakeModel(None)  # model answers nothing
    assert post(client, maman, text=RECIPE_TEXT).json()["method"] == "regles"
    assert client.get("/me", headers=maman).json()["ai_used"] == 0


def test_only_admins_change_tiers(client, maman):
    assert client.patch("/admin/api/users/maman", headers=maman, json={"tier": "plus"}).status_code == 403
    assert client.get("/admin/api/tiers", headers=maman).status_code == 403


def test_migration_keeps_existing_accounts_on_plus(tmp_path):
    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, "
                 "password_hash TEXT, is_admin INTEGER, created_at TEXT)")
    conn.execute("INSERT INTO users VALUES (1, 'maman', 'Maman', 'x', 0, '2026-01-01')")
    conn.execute("PRAGMA user_version = 5")
    conn.commit()
    conn.close()
    conn = sqlite3.connect(path)
    conn.execute("BEGIN")
    db._m6_tiers_and_ai_credits(conn)
    conn.execute("COMMIT")
    assert conn.execute("SELECT tier, ai_extra FROM users").fetchone() == ("plus", 0)


@pytest.mark.parametrize("tier", ["plus", "base"])
def test_invite_chooses_the_new_accounts_tier(client, admin_headers, tier):
    r = client.post("/invites", headers=admin_headers, json={"note": "tante", "tier": tier})
    assert r.status_code == 201 and r.json()["tier"] == tier
    listed = client.get("/admin/api/invites", headers=admin_headers).json()
    assert listed[0]["tier"] == tier
    r = client.post("/auth/register", json={"invite": r.json()["code"], "username": "tante", "password": PASSWORD, "accept_terms": True})
    assert r.status_code == 201
    me = client.get("/me", headers={"Authorization": f"Bearer {r.json()['token']}"}).json()
    assert me["tier"] == tier and me["ai_allowance"] == tiers.TIERS[tier]


def test_invite_defaults_to_base_and_refuses_unknown_tiers(client, admin_headers):
    assert client.post("/invites", headers=admin_headers, json={}).json()["tier"] == "base"
    assert client.post("/invites", headers=admin_headers, json={"tier": "gold"}).status_code == 422


def test_me_shows_room_used_and_allowed(client, settings, maman):
    me = client.get("/me", headers=maman).json()
    assert me["recipes_used"] == 0 and me["recipes_limit"] == tiers.RECIPE_LIMITS["base"]
    assert me["storage_used"] == 0 and me["storage_limit"] == settings.max_storage_mb * tiers.MB
    assert me["recipes_extra"] == 0 and me["storage_extra_mb"] == 0


def test_admin_adds_recipes_and_storage(client, settings, admin_headers, maman, monkeypatch):
    monkeypatch.setattr("mamarmiton_server.api.MAX_RECIPES_PER_USER", 1)
    recipe = {"nom": "Tarte", "ingredients": [], "etapes": []}
    assert client.put("/recipes/" + "a" * 32, headers=maman, json={"recipe": recipe}).status_code == 200
    r = client.put("/recipes/" + "b" * 32, headers=maman, json={"recipe": recipe})
    assert r.status_code == 409 and "plein (1 recettes)" in r.json()["detail"]

    r = set_user(client, admin_headers, recipes_extra=1, storage_extra_mb=500)
    assert r["recipes_extra"] == 1 and r["storage_extra_mb"] == 500
    assert r["storage_limit"] == (settings.max_storage_mb + 500) * tiers.MB
    assert client.put("/recipes/" + "b" * 32, headers=maman, json={"recipe": recipe}).status_code == 200
    me = client.get("/me", headers=maman).json()
    assert me["recipes_used"] == 2 and me["recipes_limit"] == 2  # MAX patched to 1, plus the extra one

    users = {u["username"]: u for u in client.get("/admin/api/users", headers=admin_headers).json()}
    assert users["maman"]["recipes_extra"] == 1 and users["maman"]["storage_extra_mb"] == 500


def test_extras_cannot_be_negative(client, admin_headers, maman):
    r = client.patch("/admin/api/users/maman", headers=admin_headers, json={"storage_extra_mb": -1})
    assert r.status_code == 422


def test_storage_limit_follows_the_extra(client, settings, admin_headers, maman):
    conn = db.connect(settings.db_path)
    uid = conn.execute("SELECT id FROM users WHERE username='maman'").fetchone()[0]
    assert tiers.storage_limit(conn, uid, 1) == tiers.MB
    set_user(client, admin_headers, storage_extra_mb=3)
    assert tiers.storage_limit(conn, uid, 1) == 4 * tiers.MB


def test_recipe_limit_follows_the_tier(client, admin_headers, maman):
    assert tiers.RECIPE_LIMITS == {"base": 100, "plus": 5000}
    assert client.get("/me", headers=maman).json()["recipes_limit"] == 100
    set_user(client, admin_headers, tier="plus")
    assert client.get("/me", headers=maman).json()["recipes_limit"] == 5000
    set_user(client, admin_headers, tier="base", recipes_extra=20)
    assert client.get("/me", headers=maman).json()["recipes_limit"] == 120
