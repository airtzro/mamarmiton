"""The in-memory load monitor: counting, bounded memory, privacy, the verdict, and the admin endpoint."""

import json
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mamarmiton_server import metrics as m
from mamarmiton_server.api import create_app
from mamarmiton_server.config import Settings
from test_api import PASSWORD, register


class Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


def hit(mon, status=200, seconds=0.01, who="Bearer secret-token", ip="203.0.113.7"):
    mon.started_request()
    mon.finished_request(status, seconds, who, ip)


# ------------------------------------------------------------------ counting
def test_percentile_uses_histogram_upper_edges():
    hist = [0] * (len(m.LATENCY_BOUNDS_MS) + 1)
    assert m.percentile(hist, 0.5) is None
    hist[m.LATENCY_BOUNDS_MS.index(25)] = 90   # 10 < t <= 25 ms
    hist[m.LATENCY_BOUNDS_MS.index(1000)] = 10  # 500 < t <= 1000 ms
    assert m.percentile(hist, 0.5) == 25
    assert m.percentile(hist, 0.9) == 25
    assert m.percentile(hist, 0.95) == 1000
    hist[-1] = 1000                              # the slow tail has no upper edge
    assert m.percentile(hist, 0.99) == m.LATENCY_BOUNDS_MS[-1] * 2


def test_counts_rates_latency_and_distinct_people():
    clock = Clock()
    mon = m.Metrics(clock)
    for _ in range(8):
        hit(mon, 200, 0.02, who="Bearer a", ip="1.1.1.1")
    hit(mon, 404, 0.02, who="Bearer b", ip="1.1.1.1")
    hit(mon, 429, 0.02, who=None, ip="2.2.2.2")
    hit(mon, 500, 3.0, who="Bearer a", ip="1.1.1.1")
    snap = mon.snapshot()
    r = snap["recent"]
    assert (r["requests"], r["errors_4xx"], r["errors_5xx"], r["rate_limited"]) == (11, 2, 1, 1)
    assert r["error_5xx_rate"] == round(1 / 11, 4)
    assert r["active_users"] == 2 and r["active_ips"] == 2
    assert r["p50_ms"] == 25 and r["p95_ms"] == 5000
    assert snap["inflight"] == 0 and r["peak_inflight"] == 1
    assert len(snap["series"]) == m.WINDOW_MINUTES
    assert snap["series"][-1]["requests"] == 11 and snap["series"][-2]["requests"] == 0
    assert snap["series"][-1]["p95_ms"] == 5000 and snap["series"][-2]["p95_ms"] is None


def test_inflight_goes_up_and_back_down():
    mon = m.Metrics(Clock())
    mon.started_request()
    mon.started_request()
    assert mon.snapshot()["inflight"] == 2
    mon.finished_request(200, 0.001, None, None)
    mon.finished_request(200, 0.001, None, None)
    mon.finished_request(200, 0.001, None, None)  # an unbalanced call never goes negative
    snap = mon.snapshot()
    assert snap["inflight"] == 0 and snap["recent"]["peak_inflight"] == 2


def test_a_burst_of_fast_requests_is_not_load():
    """Opening a page fetches ~20 files at once: a high instant peak, almost no work over time."""
    clock = Clock()
    mon = m.Metrics(clock)
    clock.t += 600
    for _ in range(21):
        mon.started_request()
    for _ in range(21):
        mon.finished_request(200, 0.02, None, None)
    snap = mon.snapshot()
    assert snap["recent"]["peak_inflight"] == 21
    assert snap["recent"]["avg_inflight"] < 0.01
    assert m.assess(snap, quiet_host())["status"] == "normal"


def test_average_inflight_follows_time_spent_answering():
    clock = Clock()
    mon = m.Metrics(clock)
    clock.t += 600
    for _ in range(5):  # five minutes, each with 600 s of answering: 10 requests in progress all along
        for _ in range(60):
            hit(mon, seconds=10.0)
        clock.t += 60
    clock.t -= 1  # still inside the last of those minutes
    snap = mon.snapshot()
    assert 9.5 <= snap["recent"]["avg_inflight"] <= 10.5
    assert snap["series"][-1]["avg_inflight"] == 10.0
    reasons = {r["signal"]: r["level"] for r in m.assess(snap, quiet_host())["reasons"]}
    assert reasons["avg_inflight"] == "loaded"  # (10 s answers also trip the latency rule)


def test_old_minutes_leave_the_window_and_memory_stays_bounded():
    clock = Clock()
    mon = m.Metrics(clock)
    for _ in range(m.WINDOW_MINUTES * 3):
        hit(mon)
        clock.t += 60
    assert len(mon._buckets) <= m.WINDOW_MINUTES + 1
    snap = mon.snapshot()
    assert sum(s["requests"] for s in snap["series"]) <= m.WINDOW_MINUTES
    clock.t += 3600 * 2
    assert mon.snapshot()["recent"]["requests"] == 0
    assert all(s["requests"] == 0 for s in mon.snapshot()["series"])


def test_distinct_hashes_per_minute_are_capped():
    mon = m.Metrics(Clock())
    for i in range(m.MAX_DISTINCT + 300):
        hit(mon, who=f"Bearer {i}", ip=f"10.0.{i // 250}.{i % 250}")
    bucket = next(iter(mon._buckets.values()))
    assert len(bucket.users) == len(bucket.ips) == m.MAX_DISTINCT
    assert bucket.requests == m.MAX_DISTINCT + 300  # the request count itself is exact


def test_nothing_personal_is_kept():
    mon = m.Metrics(Clock())
    hit(mon, who="Bearer super-secret-token", ip="198.51.100.23")
    blob = repr([(vars(b) if hasattr(b, "__dict__") else {s: getattr(b, s) for s in b.__slots__})
                 for b in mon._buckets.values()]) + json.dumps(mon.snapshot())
    assert "super-secret-token" not in blob and "198.51.100.23" not in blob
    first = next(iter(mon._buckets.values())).users
    other = m.Metrics(Clock())  # a different process key: the same token hashes differently
    hit(other, who="Bearer super-secret-token")
    assert first != next(iter(other._buckets.values())).users


def test_threads_do_not_lose_counts():
    mon = m.Metrics(Clock())

    def work():
        for _ in range(500):
            hit(mon)

    threads = [threading.Thread(target=work) for _ in range(8)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    snap = mon.snapshot()
    assert snap["recent"]["requests"] == 4000 and snap["inflight"] == 0


# ------------------------------------------------------------------ verdict
def quiet_host(**over):
    host = {"load_per_cpu": 0.1, "memory": {"free_ratio": 0.6}, "disk": {"free_ratio": 0.5}}
    return {**host, **over}


def snapshot_with(**recent):
    base = {"requests": 100, "p95_ms": 50.0, "error_5xx_rate": 0.0, "peak_inflight": 1, "avg_inflight": 0.1, "rate_limited": 0}
    return {"inflight": 0, "recent": {**base, **recent}}


def test_assess_normal_loaded_overloaded():
    assert m.assess(snapshot_with(), quiet_host())["status"] == "normal"
    loaded = m.assess(snapshot_with(p95_ms=1000.0), quiet_host())
    assert loaded["status"] == "loaded" and loaded["label"] == "Chargé" and loaded["reasons"][0]["signal"] == "p95_ms"
    over = m.assess(snapshot_with(p95_ms=1000.0), quiet_host(load_per_cpu=1.5))
    assert over["status"] == "overloaded" and over["label"] == "Surchargé"
    assert {r["signal"] for r in over["reasons"]} == {"p95_ms", "load_per_cpu"}  # the worst wins, all reasons listed


@pytest.mark.parametrize("signal,loaded,overloaded", [
    ("error_5xx_rate", 0.02, 0.10), ("rate_limited", 30, 200), ("avg_inflight", 8, 24),
])
def test_assess_each_request_signal(signal, loaded, overloaded):
    assert m.assess(snapshot_with(**{signal: loaded * 0.5}), quiet_host())["status"] == "normal"
    assert m.assess(snapshot_with(**{signal: loaded}), quiet_host())["status"] == "loaded"
    assert m.assess(snapshot_with(**{signal: overloaded}), quiet_host())["status"] == "overloaded"


def test_assess_low_memory_and_disk_are_bad_below_the_limit():
    assert m.assess(snapshot_with(), quiet_host(memory={"free_ratio": 0.14}))["status"] == "loaded"
    assert m.assess(snapshot_with(), quiet_host(memory={"free_ratio": 0.04}))["status"] == "overloaded"
    assert m.assess(snapshot_with(), quiet_host(disk={"free_ratio": 0.09}))["status"] == "loaded"
    assert m.assess(snapshot_with(), quiet_host(disk={"free_ratio": 0.02}))["status"] == "overloaded"


def test_few_requests_do_not_judge_latency_or_error_rate():
    few = snapshot_with(requests=m.MIN_SAMPLE - 1, p95_ms=9000.0, error_5xx_rate=1.0)
    assert m.assess(few, quiet_host())["status"] == "normal"
    assert m.assess(snapshot_with(requests=m.MIN_SAMPLE, p95_ms=9000.0), quiet_host())["status"] == "overloaded"


def test_unknown_host_figures_are_not_a_problem():
    host = {"load_per_cpu": None, "memory": None, "disk": None}
    assert m.assess(snapshot_with(), host)["status"] == "normal"


def test_host_stats_shape(tmp_path):
    db = tmp_path / "x.sqlite3"
    db.write_bytes(b"12345")
    (tmp_path / "x.sqlite3-wal").write_bytes(b"123")
    host = m.host_stats(tmp_path, db)
    assert host["cpus"] >= 1 and host["db_bytes"] == 8
    assert host["disk"]["total"] >= host["disk"]["free"] > 0
    assert host["load"] is None or set(host["load"]) == {"1m", "5m", "15m"}


# ------------------------------------------------------------------ in the app
@pytest.fixture
def settings(tmp_path):
    return Settings(data_dir=tmp_path, login_attempts=3, login_window_s=60)


@pytest.fixture
def client(settings):
    return TestClient(create_app(settings))


@pytest.fixture
def admin_headers(client, settings):
    register(client, settings, "bootstrap")
    r = client.post("/auth/login", json={"username": "admin", "password": PASSWORD, "device": "Tableau de bord admin"})
    return {"Authorization": f"Bearer {r.json()['token']}"}


def test_middleware_counts_real_requests_but_not_its_own_polling(client, admin_headers):
    before = client.get("/admin/api/metrics", headers=admin_headers).json()["recent"]["requests"]
    for _ in range(3):
        client.get("/health")
    client.get("/nope-" + "x")
    client.get("/admin/api/users")  # 401
    data = client.get("/admin/api/metrics", headers=admin_headers).json()
    assert data["recent"]["requests"] - before == 5
    assert data["recent"]["errors_4xx"] >= 2
    assert data["inflight"] == 0 and data["status"] in m.LEVELS


def test_metrics_endpoint_shape(client, admin_headers):
    data = client.get("/admin/api/metrics", headers=admin_headers).json()
    assert {"status", "label", "reasons", "thresholds", "min_sample", "window_minutes", "recent", "series", "host", "inflight",
            "now", "since"} <= set(data)
    assert len(data["series"]) == m.WINDOW_MINUTES == data["window_minutes"]
    assert set(data["series"][0]) == {"t", "requests", "errors_4xx", "errors_5xx", "rate_limited", "p50_ms", "p95_ms", "peak_inflight", "avg_inflight", "users"}
    assert set(data["thresholds"]) == set(m.THRESHOLDS)
    assert {"cpus", "load", "load_per_cpu", "process_rss", "memory", "disk", "db_bytes"} <= set(data["host"])
    # no address and no token anywhere in the answer
    assert "testclient" not in json.dumps(data) and admin_headers["Authorization"].split()[1] not in json.dumps(data)


def test_failed_login_flood_shows_as_rate_limited(client, admin_headers):
    for _ in range(6):
        client.post("/auth/login", json={"username": "admin", "password": "wrong password", "device": "x"})
    recent = client.get("/admin/api/metrics", headers=admin_headers).json()["recent"]
    assert recent["rate_limited"] >= 1


def test_server_errors_are_counted_as_5xx(settings):
    app = create_app(settings)

    @app.get("/boom")
    def boom():
        raise RuntimeError("boom")

    c = TestClient(app, raise_server_exceptions=False)
    assert c.get("/boom").status_code == 500
    assert app.state.metrics.snapshot()["recent"]["errors_5xx"] == 1
    assert app.state.metrics.snapshot()["inflight"] == 0


def test_overview_raises_an_alert_when_overloaded(client, admin_headers, monkeypatch):
    real = m.host_stats
    monkeypatch.setattr(m, "host_stats", lambda *a: {**real(*a), "load_per_cpu": 3.0})
    alerts = client.get("/admin/api/overview", headers=admin_headers).json()["alerts"]
    load = [a for a in alerts if a["view"] == "load"]
    assert load and load[0]["level"] == "bad" and "surchargé" in load[0]["text"]
    monkeypatch.setattr(m, "host_stats", lambda *a: {**real(*a), "load_per_cpu": 0.9})
    load = [a for a in client.get("/admin/api/overview", headers=admin_headers).json()["alerts"] if a["view"] == "load"]
    assert load and load[0]["level"] == "warn"
    monkeypatch.setattr(m, "host_stats", lambda *a: {**real(*a), "load_per_cpu": 0.1, "memory": None})
    assert not [a for a in client.get("/admin/api/overview", headers=admin_headers).json()["alerts"] if a["view"] == "load"]


def test_load_view_files_exist():
    admin_dir = Path(__file__).parents[1] / "mamarmiton_server" / "web" / "admin"
    for name in ("charge-view.js", "loadlogic.js", "charts.js", "chartmath.js", "statistics-view.js"):
        assert (admin_dir / name).is_file()
