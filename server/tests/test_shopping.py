"""The shopping list kept on the server (GET/PUT /shopping) and the aisle-correction log."""

import re
import sqlite3
from datetime import date, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import db, shopping
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings

from test_api import PASSWORD, register

ROOT = Path(__file__).resolve().parents[2]
TODAY = date.today().isoformat()
LIST = {"recipes": [{"id": "r1", "servings": 4}], "checked": ["farine|mass"],
        "extras": [{"text": "papier absorbant", "done": False}], "aisles": {"tomate": "Épicerie"}}


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path)


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


@pytest.fixture
def maman(client, settings):
    return register(client, settings, "maman")


def rows(settings, sql):
    conn = sqlite3.connect(settings.db_path)
    try:
        return conn.execute(sql).fetchall()
    finally:
        conn.close()


# ------------------------------------------------------------------ the list
def test_empty_list_then_save_and_read_back(client, maman):
    r = client.get("/shopping", headers=maman)
    assert r.status_code == 200
    assert r.json() == {"version": 0, "list": {"recipes": [], "checked": [], "extras": [], "aisles": {}}}
    r = client.put("/shopping", json={"list": LIST, "base_version": 0}, headers=maman)
    assert r.status_code == 200, r.text
    assert r.json() == {"version": 1, "list": LIST}
    assert client.get("/shopping", headers=maman).json() == {"version": 1, "list": LIST}


def test_a_stale_version_gets_the_current_list_to_merge(client, maman):
    client.put("/shopping", json={"list": LIST, "base_version": 0}, headers=maman)
    r = client.put("/shopping", json={"list": {"recipes": []}, "base_version": 0}, headers=maman)
    assert r.status_code == 409
    assert r.json()["detail"]["current"] == {"version": 1, "list": LIST}
    assert client.get("/shopping", headers=maman).json()["list"] == LIST  # untouched
    r = client.put("/shopping", json={"list": {"recipes": []}, "base_version": 1}, headers=maman)
    assert r.status_code == 200 and r.json()["version"] == 2


def test_each_account_has_its_own_list(client, settings, maman):
    other = register(client, settings, "papa")
    client.put("/shopping", json={"list": LIST, "base_version": 0}, headers=maman)
    assert client.get("/shopping", headers=other).json()["version"] == 0
    assert client.get("/shopping").status_code == 401


def test_list_is_cleaned_and_bounded():
    raw = {
        "recipes": [{"id": "a", "servings": 500}, {"id": "a", "servings": 2}, {"id": "", "servings": 1},
                    {"id": "b", "servings": True}, "x", {"id": "c", "servings": 0}],
        "checked": ["k", "k", 3, "", "x" * 999],
        "extras": [{"text": "  pile \n AA ", "done": 1}, {"text": "pile AA"}, {"text": ""}, None],
        "aisles": {"tomate": "Épicerie", "sel": "Rayon inventé", "": "Épicerie", "x" * 999: "Autres"},
        "admin": True,
    }
    assert shopping.clean_list(raw) == {
        "recipes": [{"id": "a", "servings": 99}, {"id": "c", "servings": 1}],
        "checked": ["k"],
        "extras": [{"text": "pile AA", "done": False}],
        "aisles": {"tomate": "Épicerie"},
    }
    assert shopping.clean_list("nonsense") == shopping.clean_list({})
    many = {"recipes": [{"id": str(i), "servings": 1} for i in range(1000)]}
    assert len(shopping.clean_list(many)["recipes"]) == shopping.MAX_RECIPES


def test_list_goes_with_the_account(client, settings, maman):
    client.put("/shopping", json={"list": LIST, "base_version": 0}, headers=maman)
    conn = sqlite3.connect(settings.db_path)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("DELETE FROM users WHERE username = 'maman'")
    conn.commit()
    conn.close()
    assert rows(settings, "SELECT COUNT(*) FROM shopping_lists") == [(0,)]


def test_aisles_are_the_same_on_server_and_web():
    web = (ROOT / "server/mamarmiton_server/web/shopping.js").read_text(encoding="utf-8")
    block = re.search(r"export const AISLES = \[(.*?)\];", web, re.S).group(1)
    assert tuple(re.findall(r'"([^"]+)"', block)) == shopping.AISLES


# ----------------------------------------------------------- aisle moves
def test_moves_arrive_with_the_usage_batch_without_the_account(client, settings, maman):
    moves = [
        {"day": TODAY, "word": "tomate", "from": "Fruits et légumes", "to": "Épicerie"},
        {"day": TODAY, "word": "machin", "from": "Autres", "to": "Rayon inventé"},   # unknown aisle
        {"day": TODAY, "word": "sel", "from": "Épicerie", "to": "Épicerie"},          # not a move
        {"day": "2001-01-01", "word": "vieux", "from": "Autres", "to": "Épicerie"},   # too old
        {"day": TODAY, "word": "", "from": "Autres", "to": "Épicerie"},
        "junk",
    ]
    r = client.post("/usage", json={"client": "web/5", "days": {}, "aisle_moves": moves}, headers=maman)
    assert r.status_code == 200 and r.json() == {"accepted": 0, "moves": 1}
    assert rows(settings, "SELECT day, client_kind, word, from_aisle, to_aisle FROM aisle_moves") == [
        (TODAY, "web", "tomate", "Fruits et légumes", "Épicerie")]
    columns = [r[1] for r in rows(settings, "PRAGMA table_info(aisle_moves)")]
    assert "user_id" not in columns


def test_old_clients_without_moves_still_work(client, maman):
    r = client.post("/usage", json={"client": "web/5", "days": {TODAY: {"search": 2}}}, headers=maman)
    assert r.json() == {"accepted": 1, "moves": 0}


def test_moves_summary_counts_and_orders(settings, client):
    conn = db.connect(settings.db_path)
    yesterday = (date.today() - timedelta(days=1)).isoformat()
    shopping.record_moves(conn, "web", [
        (TODAY, "tomate", "Fruits et légumes", "Épicerie"), (yesterday, "tomate", "Fruits et légumes", "Épicerie"),
        (TODAY, "sel", "Épicerie", "Autres"), ("2000-01-01", "ancien", "Autres", "Épicerie")])
    out = shopping.moves_summary(conn, 56)
    conn.close()
    assert out["total"] == 3
    assert out["moves"] == [
        {"word": "tomate", "from": "Fruits et légumes", "to": "Épicerie", "count": 2, "last": TODAY},
        {"word": "sel", "from": "Épicerie", "to": "Autres", "count": 1, "last": TODAY}]


def test_admin_sees_the_moves_and_others_do_not(client, settings, maman):
    client.post("/usage", json={"client": "web/5", "days": {}, "aisle_moves": [
        {"day": TODAY, "word": "tomate", "from": "Fruits et légumes", "to": "Épicerie"}]}, headers=maman)
    assert client.get("/admin/api/aisle-moves", headers=maman).status_code == 403
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD, "device": "test"})
    admin = {"Authorization": f"Bearer {r.json()['token']}"}
    out = client.get("/admin/api/aisle-moves?days=28", headers=admin).json()
    assert out["total"] == 1 and out["moves"][0]["word"] == "tomate"
