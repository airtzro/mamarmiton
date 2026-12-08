"""Input checks: SQL injection, weak passwords, broken text, display names, error answers."""

import pytest

from mamarmiton_server import security
from test_api import PASSWORD, client, make_invite, register, settings  # noqa: F401  (fixtures)

RID = "ab" * 16
HALF = '"\\ud800"'  # JSON for half a character


def admin_headers(client, settings):
    make_invite(settings)  # creates the "admin" account on first use
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD})
    return {"Authorization": f"Bearer {r.json()['token']}"}


def sign_up(client, settings, username, display_name=""):
    return client.post("/auth/register", json={"invite": make_invite(settings), "username": username,
                                               "password": PASSWORD, "display_name": display_name,
                                               "accept_terms": True})


@pytest.mark.parametrize("payload", ["' OR '1'='1", "admin'--", "'; DROP TABLE users;--"])
def test_sql_injection_is_only_text(client, settings, payload):
    headers = admin_headers(client, settings)
    assert client.post("/auth/login", json={"username": payload, "password": payload}).status_code == 401
    assert client.post("/auth/login", json={"username": "admin", "password": payload}).status_code == 401
    r = client.put(f"/recipes/{RID}", json={"recipe": {"nom": payload}}, headers=headers)
    assert r.json()["recipe"]["nom"] == payload


@pytest.mark.parametrize("password", ["password", "Password123!", "12345678", "azertyuiop", "motdepasse",
                                      "Soleil2026", "abcdefgh", "87654321", "zoe-1234", "Mot de passe 1"])
def test_common_passwords_are_refused(password):
    assert security.password_problem(password, "zoe")


@pytest.mark.parametrize("password", [PASSWORD, "soleil et lune", "tarte aux pommes", "k7#mQz9p", "482915730264"])
def test_good_passwords_are_accepted(password):
    assert security.password_problem(password, "zoe") is None


@pytest.mark.parametrize("method, url, body", [
    ("POST", "/auth/login", '{"username": %s, "password": "x"}'),
    ("POST", "/auth/login", '{"username": "admin", "password": %s}'),
    ("POST", "/auth/login", '{"username": %s}'),
    ("POST", "/auth/reset/check", '{"token": %s}'),
    ("PUT", f"/recipes/{RID}", '{"recipe": {"nom": %s}}'),
    ("PUT", "/shopping", '{"base_version": 0, "list": {"extras": [{"text": %s}]}}'),
    ("POST", "/reports", '{"message": %s}'),
])
def test_half_a_character_is_refused_not_a_crash(client, settings, method, url, body):
    headers = {**admin_headers(client, settings), "content-type": "application/json"}
    assert client.request(method, url, content=body % HALF, headers=headers).status_code == 422


def test_errors_do_not_repeat_what_was_sent(client, settings):
    r = client.post("/auth/login", json={"username": "x" * 65, "password": "very-private-words"})
    assert r.status_code == 422 and "x" * 65 not in r.text
    r = client.post("/auth/login", json={"password": "very-private-words"})
    assert r.status_code == 422 and "very-private-words" not in r.text
    r = client.put(f"/recipes/{RID}", json={"recipe": {"nom": "y", "etapes": 5}},
                   headers=admin_headers(client, settings))
    assert r.status_code == 422 and "iterable" not in r.text


def test_display_names_are_cleaned(client, settings):
    r = sign_up(client, settings, "lea", display_name="\u202eL\u00e9a\n\x00 Martin\u200b")
    assert r.json()["user"]["display_name"] == "L\u00e9a Martin"
    assert sign_up(client, settings, "nina", display_name="\u200b\u3164").json()["user"]["display_name"] == "nina"
    family = "\U0001F469\u200d\U0001F373"  # one emoji made of two
    assert sign_up(client, settings, "chef", display_name=family).json()["user"]["display_name"] == family


def test_display_names_cannot_be_borrowed(client, settings):
    register(client, settings, "maman")
    for name in ("Maman", " mam\u00e2n ", "ma man", "Ad\u200bmin"):
        assert sign_up(client, settings, "autre", display_name=name).status_code == 409, name
    assert sign_up(client, settings, "autre", display_name="Maman B.").status_code == 201
    headers = admin_headers(client, settings)
    assert client.patch("/admin/api/users/autre", json={"display_name": "MAMAN"}, headers=headers).status_code == 409
    assert client.patch("/admin/api/users/maman", json={"display_name": "Maman"}, headers=headers).status_code == 200


def test_huge_report_number(client, settings):
    headers = admin_headers(client, settings)
    assert client.delete("/admin/api/reports/" + "9" * 30, headers=headers).status_code == 422
