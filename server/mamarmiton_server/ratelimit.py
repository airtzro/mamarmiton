"""A cap on how fast one account (or one address, when signed out) may call the API.

Two token buckets per caller, both in memory like the login limiter (so: one worker process):

* **general**: every API request. A generous burst, because opening the app fetches the recipe
  list and a screenful of photos at once, then a steady refill per second.
* **heavy**: photo uploads, imports and the backup export, which cost CPU or disk. Small burst,
  refill per minute. A heavy request takes a token from both buckets.

A signed-in caller is counted by account, so a phone and a computer share one budget, and inventing
tokens does not buy a fresh one: an unknown token is counted by address. The app's own files
(``/``, ``/app/...``, ``/admin``) and ``/health`` are never limited. A refused request gets 429
with ``Retry-After``; the web app already treats 429 as "keep the edit, retry later".
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
import threading
import time
from collections.abc import Callable
from pathlib import Path

from . import db, security

MAX_KEYS = 10_000       # buckets kept before the full (idle) ones are dropped
TOKEN_CACHE_S = 60.0    # how long a token -> account answer is reused
TOKEN_CACHE_MAX = 5_000

_HEAVY = (
    ("POST", re.compile(r"^/recipes/[^/]+/images$")),
    ("POST", re.compile(r"^/import/(recipe|url|backup)$")),
    ("GET", re.compile(r"^/export$")),
)


def is_exempt(method: str, path: str) -> bool:
    """The page, its code, fonts and icons, the admin page and the health check."""
    if method not in ("GET", "HEAD"):
        return False
    return path in ("/", "/admin", "/health") or path.startswith("/app/")


def is_heavy(method: str, path: str) -> bool:
    return any(method == m and rx.match(path) for m, rx in _HEAVY)


class TokenBuckets:
    """``capacity`` tokens per key, refilled at ``per_second``. ``capacity <= 0`` turns it off."""

    def __init__(self, capacity: int, per_second: float, clock: Callable[[], float] = time.monotonic):
        self.capacity = capacity
        self.per_second = per_second
        self._clock = clock
        self._state: dict[str, tuple[float, float]] = {}  # key -> (tokens, at)
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return self.capacity > 0 and self.per_second > 0

    def _level(self, key: str, now: float) -> float:
        tokens, at = self._state.get(key, (self.capacity, now))
        return min(self.capacity, tokens + (now - at) * self.per_second)

    def wait(self, key: str) -> float:
        """Seconds before ``key`` may make a request, 0 if it may now (nothing is taken)."""
        if not self.enabled:
            return 0.0
        with self._lock:
            level = self._level(key, self._clock())
        return 0.0 if level >= 1 else (1 - level) / self.per_second

    def take(self, key: str) -> None:
        if not self.enabled:
            return
        with self._lock:
            now = self._clock()
            if len(self._state) >= MAX_KEYS:
                self._forget_full(now)
            self._state[key] = (self._level(key, now) - 1, now)

    def _forget_full(self, now: float) -> None:
        # a full bucket holds nothing worth keeping: a new one starts full too
        for key in [k for k in self._state if self._level(k, now) >= self.capacity]:
            del self._state[key]

    def __len__(self) -> int:
        return len(self._state)


class AccountLookup:
    """Bearer token -> account id (None when unknown), from the sessions table, cached briefly.

    Used only from the event loop (the middleware), so one connection is enough.
    """

    def __init__(self, db_path: Path, clock: Callable[[], float] = time.monotonic):
        self.db_path = db_path
        self._clock = clock
        self._conn: sqlite3.Connection | None = None
        self._cache: dict[str, tuple[int | None, float]] = {}

    def __call__(self, token: str) -> int | None:
        token_hash = security.sha256(token)
        now = self._clock()
        hit = self._cache.get(token_hash)
        if hit is not None and now - hit[1] < TOKEN_CACHE_S:
            return hit[0]
        try:
            if self._conn is None:
                self._conn = db.connect(self.db_path)
            row = self._conn.execute("SELECT user_id FROM sessions WHERE token_hash = ?", (token_hash,)).fetchone()
        except sqlite3.Error:
            return None  # count by address; the route itself will answer properly
        if len(self._cache) >= TOKEN_CACHE_MAX:
            self._cache.clear()
        user_id = row[0] if row else None
        self._cache[token_hash] = (user_id, now)
        return user_id


class RateLimitMiddleware:
    def __init__(self, app, general: TokenBuckets, heavy: TokenBuckets, lookup: Callable[[str], int | None]):
        self.app = app
        self.general = general
        self.heavy = heavy
        self.lookup = lookup

    def caller(self, scope) -> str:
        header = dict(scope["headers"]).get(b"authorization", b"").decode("latin-1")
        scheme, _, token = header.partition(" ")
        if scheme.lower() == "bearer" and token:
            user_id = self.lookup(token.strip())
            if user_id is not None:
                return f"user:{user_id}"
        client = scope.get("client")
        return f"ip:{client[0] if client else '?'}"

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or is_exempt(scope["method"], scope["path"]):
            return await self.app(scope, receive, send)
        heavy = is_heavy(scope["method"], scope["path"])
        if not self.general.enabled and not (heavy and self.heavy.enabled):
            return await self.app(scope, receive, send)
        key = self.caller(scope)
        wait = max(self.general.wait(key), self.heavy.wait(key) if heavy else 0.0)
        if wait > 0:
            seconds = max(1, math.ceil(wait))
            body = json.dumps({"detail": f"Trop de demandes d'un coup. Réessayez dans {seconds} s."}).encode()
            await send({"type": "http.response.start", "status": 429,
                        "headers": [(b"content-type", b"application/json"),
                                    (b"retry-after", str(seconds).encode()),
                                    (b"content-length", str(len(body)).encode())]})
            await send({"type": "http.response.body", "body": body})
            return
        self.general.take(key)
        if heavy:
            self.heavy.take(key)
        await self.app(scope, receive, send)
