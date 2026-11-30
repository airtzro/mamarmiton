"""How busy the server is: a small in-memory monitor for the admin dashboard.

An ASGI middleware counts requests per minute over the last hour: volume, in-flight requests
(the instant peak, and the average over time, which is what the verdict uses), latency (p50 / p95 from a fixed histogram), 4xx / 5xx / 429 answers and how many different people
and addresses called. Nothing is written to disk and nothing identifies anyone: a person or an
address is only a keyed 64-bit hash (the key is random per process and never leaves it), kept
long enough to be counted. Memory is bounded: at most ``WINDOW_MINUTES + 1`` buckets, each with at
most ``MAX_DISTINCT`` hashes per kind.

``assess`` turns the numbers into "normal" / "loaded" / "overloaded" with the reasons, using the
thresholds in ``THRESHOLDS`` (shown as such in the dashboard).
"""

from __future__ import annotations

import hashlib
import os
import secrets
import shutil
import threading
import time
from bisect import bisect_left
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

WINDOW_MINUTES = 60
RECENT_MINUTES = 5          # the "right now" figures and the status look at the last 5 minutes
MAX_DISTINCT = 500          # hashes kept per bucket and kind (a family server never gets near this)
MIN_SAMPLE = 20             # latency / error rates are ignored below this many requests in the window
LATENCY_BOUNDS_MS = (5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000)  # last bin: slower than that
IGNORED_PATHS = ("/admin/api/metrics",)  # the dashboard polling itself must not count as load

LEVELS = ("normal", "loaded", "overloaded")
LEVEL_LABELS = {"normal": "Normal", "loaded": "Chargé", "overloaded": "Surchargé"}

# (loaded from, overloaded from) for each signal; "low" ones are bad when the value is BELOW.
THRESHOLDS = {
    "load_per_cpu": {"loaded": 0.8, "overloaded": 1.5, "label": "Charge processeur (moyenne 1 min / cœurs)"},
    "p95_ms": {"loaded": 1000, "overloaded": 3000, "label": "Latence p95 (5 dernières min)"},
    "error_5xx_rate": {"loaded": 0.02, "overloaded": 0.10, "label": "Erreurs serveur 5xx (5 dernières min)"},
    # the AVERAGE number of requests being worked on (total time spent answering / time elapsed), not
    # the instant peak: opening one page fetches ~20 scripts and photos at once, a 20 ms burst that
    # says nothing about load. An average of 8 means 8 requests in progress all the time, for minutes.
    "avg_inflight": {"loaded": 8, "overloaded": 24, "label": "Requêtes en cours en moyenne (le serveur en traite 40 à la fois)"},
    "rate_limited": {"loaded": 30, "overloaded": 200, "label": "Réponses 429 « trop d'essais » (5 dernières min)"},
    "memory_free_ratio": {"loaded": 0.15, "overloaded": 0.05, "label": "Mémoire disponible", "low": True},
    "disk_free_ratio": {"loaded": 0.10, "overloaded": 0.03, "label": "Espace disque libre", "low": True},
}


class _Bucket:
    __slots__ = ("requests", "e4xx", "e5xx", "limited", "hist", "slowest_ms", "busy_s", "peak_inflight", "users", "ips")

    def __init__(self) -> None:
        self.requests = self.e4xx = self.e5xx = self.limited = 0
        self.hist = [0] * (len(LATENCY_BOUNDS_MS) + 1)
        self.slowest_ms = 0.0
        self.busy_s = 0.0  # seconds spent answering, summed over the minute's requests
        self.peak_inflight = 0
        self.users: set[int] = set()
        self.ips: set[int] = set()


def percentile(hist: list[int], q: float) -> float | None:
    """Upper edge (ms) of the histogram bin that holds the q-quantile; None without data.
    The last bin has no upper edge: it answers with the largest bound times two."""
    total = sum(hist)
    if not total:
        return None
    rank = max(1, -(-total * q // 1))  # ceil without float noise for the common cases
    seen = 0
    for i, n in enumerate(hist):
        seen += n
        if seen >= rank:
            return float(LATENCY_BOUNDS_MS[i]) if i < len(LATENCY_BOUNDS_MS) else float(LATENCY_BOUNDS_MS[-1] * 2)
    return None


class Metrics:
    """Rolling per-minute counters. ``clock`` is injectable for tests (seconds, like time.time)."""

    def __init__(self, clock: Callable[[], float] = time.time) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: OrderedDict[int, _Bucket] = OrderedDict()
        self._key = secrets.token_bytes(16)
        self.inflight = 0
        self.started = clock()

    # ------------------------------------------------------------ recording
    def _hash(self, text: str) -> int:
        return int.from_bytes(hashlib.blake2b(text.encode("utf-8", "replace"), digest_size=8, key=self._key).digest(), "big")

    def _bucket(self, minute: int) -> _Bucket:
        b = self._buckets.get(minute)
        if b is None:
            b = self._buckets[minute] = _Bucket()
            oldest = minute - WINDOW_MINUTES
            while self._buckets and next(iter(self._buckets)) < oldest:
                self._buckets.popitem(last=False)
        return b

    def started_request(self) -> None:
        with self._lock:
            self.inflight += 1
            b = self._bucket(int(self._clock() // 60))
            b.peak_inflight = max(b.peak_inflight, self.inflight)

    def finished_request(self, status: int, seconds: float, who: str | None, ip: str | None) -> None:
        """``who`` is the Authorization header (or None), ``ip`` the client address; both are only hashed."""
        who_hash = self._hash(who) if who else None
        ip_hash = self._hash(ip) if ip else None
        ms = max(0.0, seconds * 1000)
        with self._lock:
            self.inflight = max(0, self.inflight - 1)
            b = self._bucket(int(self._clock() // 60))
            b.requests += 1
            if status == 429:
                b.limited += 1
            if 400 <= status < 500:
                b.e4xx += 1
            elif status >= 500:
                b.e5xx += 1
            b.hist[bisect_left(LATENCY_BOUNDS_MS, ms)] += 1
            b.slowest_ms = max(b.slowest_ms, ms)
            b.busy_s += ms / 1000
            if who_hash is not None and len(b.users) < MAX_DISTINCT:
                b.users.add(who_hash)
            if ip_hash is not None and len(b.ips) < MAX_DISTINCT:
                b.ips.add(ip_hash)

    # ------------------------------------------------------------ reading
    def snapshot(self) -> dict:
        """Minute by minute (oldest first, ``WINDOW_MINUTES`` entries, empty minutes included) and
        the figures for the last ``RECENT_MINUTES`` minutes."""
        now = self._clock()
        current = int(now // 60)
        with self._lock:
            copy = {m: b for m, b in self._buckets.items() if m > current - WINDOW_MINUTES}
            inflight = self.inflight
            series = []
            for m in range(current - WINDOW_MINUTES + 1, current + 1):
                b = copy.get(m)
                series.append({
                    "t": datetime.fromtimestamp(m * 60, timezone.utc).isoformat(timespec="minutes"),
                    "requests": b.requests if b else 0,
                    "errors_4xx": b.e4xx if b else 0,
                    "errors_5xx": b.e5xx if b else 0,
                    "rate_limited": b.limited if b else 0,
                    "p50_ms": percentile(b.hist, 0.5) if b else None,
                    "p95_ms": percentile(b.hist, 0.95) if b else None,
                    "peak_inflight": b.peak_inflight if b else 0,
                    "avg_inflight": round(b.busy_s / 60, 2) if b else 0,
                    "users": len(b.users) if b else 0,
                })
            recent = [copy[m] for m in range(current - RECENT_MINUTES + 1, current + 1) if m in copy]
            hist = [sum(col) for col in zip(*(b.hist for b in recent))] if recent else []
            requests = sum(b.requests for b in recent)
            users = set().union(*(b.users for b in recent)) if recent else set()
            ips = set().union(*(b.ips for b in recent)) if recent else set()
            # Little's law: average requests in progress = time spent answering / time elapsed. The
            # window ends now (the current minute is partial) and cannot start before the process did.
            elapsed = min((RECENT_MINUTES - 1) * 60 + (now - current * 60), now - self.started)
            busy = sum(b.busy_s for b in recent)
            recent_figures = {
                "minutes": RECENT_MINUTES,
                "requests": requests,
                "per_minute": round(requests / RECENT_MINUTES, 1),
                "errors_4xx": sum(b.e4xx for b in recent),
                "errors_5xx": sum(b.e5xx for b in recent),
                "rate_limited": sum(b.limited for b in recent),
                "error_5xx_rate": round(sum(b.e5xx for b in recent) / requests, 4) if requests else 0.0,
                "error_4xx_rate": round(sum(b.e4xx for b in recent) / requests, 4) if requests else 0.0,
                "p50_ms": percentile(hist, 0.5) if hist else None,
                "p95_ms": percentile(hist, 0.95) if hist else None,
                "slowest_ms": round(max((b.slowest_ms for b in recent), default=0.0)),
                "peak_inflight": max((b.peak_inflight for b in recent), default=0),
                "avg_inflight": round(busy / max(elapsed, 1.0), 2),
                "active_users": len(users),
                "active_ips": len(ips),
            }
        return {"inflight": inflight, "recent": recent_figures, "series": series,
                "since": datetime.fromtimestamp(self.started, timezone.utc).isoformat(timespec="seconds")}


# ---------------------------------------------------------------- the middleware
class MetricsMiddleware:
    """Pure ASGI (no BaseHTTPMiddleware: no extra task per request, streaming untouched)."""

    def __init__(self, app, metrics: Metrics) -> None:
        self.app = app
        self.metrics = metrics

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("path") in IGNORED_PATHS:
            return await self.app(scope, receive, send)
        status = 500  # what the client gets when the app raises before answering
        started = time.perf_counter()
        self.metrics.started_request()

        async def wrapped(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, wrapped)
        finally:
            who = None
            for name, value in scope.get("headers") or ():
                if name == b"authorization":
                    who = value.decode("latin-1")
                    break
            client = scope.get("client")
            self.metrics.finished_request(status, time.perf_counter() - started, who, client[0] if client else None)


# ---------------------------------------------------------------- host figures
def _read_kv(path: str) -> dict[str, int]:
    out: dict[str, int] = {}
    try:
        with open(path, encoding="ascii", errors="replace") as fh:
            for line in fh:
                name, _, rest = line.partition(":")
                parts = rest.split()
                if parts and parts[0].isdigit():
                    out[name] = int(parts[0]) * (1024 if len(parts) > 1 and parts[1].lower() == "kb" else 1)
    except OSError:
        pass
    return out


def host_stats(data_dir: Path, db_path: Path) -> dict:
    """Load, memory, disk and database size. Every figure is None where the system cannot say."""
    cpus = os.cpu_count() or 1
    try:
        l1, l5, l15 = os.getloadavg()
        load = {"1m": round(l1, 2), "5m": round(l5, 2), "15m": round(l15, 2)}
        per_cpu = round(l1 / cpus, 2)
    except (OSError, AttributeError):
        load, per_cpu = None, None
    meminfo = _read_kv("/proc/meminfo")
    total, available = meminfo.get("MemTotal"), meminfo.get("MemAvailable")
    rss = _read_kv("/proc/self/status").get("VmRSS")
    try:
        disk = shutil.disk_usage(data_dir)
        disk_info = {"total": disk.total, "free": disk.free, "free_ratio": round(disk.free / disk.total, 4) if disk.total else None}
    except OSError:
        disk_info = None
    db_bytes = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            db_bytes += db_path.with_name(db_path.name + suffix).stat().st_size
        except OSError:
            pass
    return {
        "cpus": cpus, "load": load, "load_per_cpu": per_cpu,
        "process_rss": rss,
        "memory": {"total": total, "available": available,
                   "free_ratio": round(available / total, 4) if total and available is not None else None}
        if total else None,
        "disk": disk_info,
        "db_bytes": db_bytes,
    }


# ---------------------------------------------------------------- verdict
def _level(value: float | None, rule: dict) -> str:
    if value is None:
        return "normal"
    if rule.get("low"):
        return "overloaded" if value < rule["overloaded"] else "loaded" if value < rule["loaded"] else "normal"
    return "overloaded" if value >= rule["overloaded"] else "loaded" if value >= rule["loaded"] else "normal"


def assess(snapshot: dict, host: dict) -> dict:
    """{"status": normal|loaded|overloaded, "label": French word, "reasons": [{signal, level, text}]}.
    Rates and latency need MIN_SAMPLE requests in the window: three slow requests are not a trend."""
    recent = snapshot["recent"]
    enough = recent["requests"] >= MIN_SAMPLE
    mem = host.get("memory") or {}
    disk = host.get("disk") or {}
    values = {
        "load_per_cpu": (host.get("load_per_cpu"), lambda v: f"charge {v:g} par cœur"),
        "p95_ms": (recent["p95_ms"] if enough else None, lambda v: f"latence p95 de {v:g} ms"),
        "error_5xx_rate": (recent["error_5xx_rate"] if enough else None, lambda v: f"{v * 100:.0f} % d'erreurs serveur"),
        "avg_inflight": (recent["avg_inflight"], lambda v: f"{v:g} requêtes en cours en moyenne"),
        "rate_limited": (recent["rate_limited"], lambda v: f"{v:g} réponses « trop d'essais »"),
        "memory_free_ratio": (mem.get("free_ratio"), lambda v: f"{v * 100:.0f} % de mémoire disponible"),
        "disk_free_ratio": (disk.get("free_ratio"), lambda v: f"{v * 100:.0f} % de disque libre"),
    }
    reasons = []
    for signal, (value, say) in values.items():
        level = _level(value, THRESHOLDS[signal])
        if level != "normal":
            reasons.append({"signal": signal, "level": level, "text": say(value)})
    status = max((r["level"] for r in reasons), key=LEVELS.index, default="normal")
    return {"status": status, "label": LEVEL_LABELS[status], "reasons": reasons}


def report(metrics: Metrics, data_dir: Path, db_path: Path) -> dict:
    snap = metrics.snapshot()
    host = host_stats(data_dir, db_path)
    return {**assess(snap, host), "thresholds": THRESHOLDS, "min_sample": MIN_SAMPLE,
            "window_minutes": WINDOW_MINUTES, "recent_minutes": RECENT_MINUTES,
            "now": datetime.fromtimestamp(metrics._clock(), timezone.utc).isoformat(timespec="seconds"),
            "since": snap["since"], "inflight": snap["inflight"], "recent": snap["recent"], "series": snap["series"], "host": host}
