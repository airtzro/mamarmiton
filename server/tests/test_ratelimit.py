import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import ratelimit
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings

from test_api import PASSWORD, RID, jpeg_bytes, put, register


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def test_bucket_burst_then_refill():
    clock = Clock()
    b = ratelimit.TokenBuckets(3, 2, clock=clock)
    for _ in range(3):
        assert b.wait("k") == 0
        b.take("k")
    assert b.wait("k") == pytest.approx(0.5)
    assert b.wait("other") == 0  # each key has its own bucket
    clock.now += 0.5
    assert b.wait("k") == 0


def test_bucket_off_when_zero():
    b = ratelimit.TokenBuckets(0, 10)
    for _ in range(100):
        b.take("k")
    assert b.wait("k") == 0


def test_full_buckets_are_forgotten(monkeypatch):
    monkeypatch.setattr(ratelimit, "MAX_KEYS", 10)
    clock = Clock()
    b = ratelimit.TokenBuckets(5, 1, clock=clock)
    for i in range(10):
        b.take(f"k{i}")
    clock.now += 60  # all refilled
    b.take("new")
    assert len(b) == 1


def test_routes_sorted():
    assert ratelimit.is_exempt("GET", "/app/app.js") and ratelimit.is_exempt("GET", "/")
    assert not ratelimit.is_exempt("POST", "/app/x") and not ratelimit.is_exempt("GET", "/recipes")
    assert ratelimit.is_heavy("POST", f"/recipes/{RID}/images") and ratelimit.is_heavy("GET", "/export")
    assert ratelimit.is_heavy("POST", "/import/backup") and not ratelimit.is_heavy("GET", f"/recipes/{RID}/images/x")


@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60,
                    rate_burst=5, rate_per_s=1, heavy_burst=2, heavy_per_min=1)


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


def test_account_limited_with_retry_after(client, settings):
    h = register(client, settings, "alice")  # registering is counted by address, not by alice
    for _ in range(5):
        assert client.get("/me", headers=h).status_code == 200
    r = client.get("/me", headers=h)
    assert r.status_code == 429
    assert int(r.headers["retry-after"]) >= 1
    assert r.headers["cache-control"] == "no-store"  # still wrapped by the security headers
    assert "Réessayez" in r.json()["detail"]
    # someone else is not affected, nor are the app's own files
    other = register(client, settings, "bob")
    assert client.get("/me", headers=other).status_code == 200
    assert client.get("/", headers=h).status_code == 200


def test_two_devices_share_one_budget(client, settings):
    phone = register(client, settings, "alice")
    r = client.post("/auth/login", json={"username": "alice", "password": PASSWORD})
    assert r.status_code == 200, r.text
    computer = {"Authorization": f"Bearer {r.json()['token']}"}
    assert computer != phone
    for i in range(5):
        client.get("/me", headers=phone if i % 2 else computer)
    assert client.get("/me", headers=computer).status_code == 429
    assert client.get("/me", headers=phone).status_code == 429


def test_made_up_tokens_count_against_the_address(client, settings):
    statuses = [client.get("/me", headers={"Authorization": f"Bearer fake{i}"}).status_code for i in range(7)]
    assert statuses[:5] == [401] * 5 and statuses[5:] == [429, 429]


def test_heavy_routes_have_a_smaller_budget(client, settings):
    h = register(client, settings, "alice")
    assert put(client, h).status_code == 200
    photo = {"file": ("a.jpg", jpeg_bytes((32, 32)), "image/jpeg")}
    assert client.post(f"/recipes/{RID}/images", files=photo, headers=h).status_code == 201
    assert client.get("/export", headers=h).status_code == 200
    r = client.post(f"/recipes/{RID}/images", files=photo, headers=h)
    assert r.status_code == 429 and int(r.headers["retry-after"]) >= 30
    assert client.get("/me", headers=h).status_code == 200  # ordinary calls still go through


def test_default_limits_do_not_get_in_the_way(tmp_path):
    client = TestClient(create_app(Settings(data_dir=tmp_path)))
    h = register(client, Settings(data_dir=tmp_path), "alice")
    assert all(client.get("/recipes", headers=h).status_code == 200 for _ in range(200))
