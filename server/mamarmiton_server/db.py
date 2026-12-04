"""SQLite storage. Each request borrows a connection from a small pool (``Pool``); WAL mode allows
concurrent reads.

Recipes are stored as the JSON of ``mamarmiton.models.Recipe`` (the old recette.json format),
minus the per-user ``favori`` flag and the ``images`` list, which live in
their own tables.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterator

log = logging.getLogger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL
);

-- opaque bearer tokens; only their SHA-256 is stored
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device     TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    last_used  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invites (
    code_hash  TEXT PRIMARY KEY,
    created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- a counter bumped by every change, so devices can ask "what changed since N?"
-- (timestamps could miss a write that commits while another device is reading)
CREATE TABLE IF NOT EXISTS counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters VALUES ('changes', 0);

CREATE TABLE IF NOT EXISTS recipes (
    id         TEXT PRIMARY KEY,
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data       TEXT NOT NULL,          -- JSON, see models.Recipe
    version    INTEGER NOT NULL DEFAULT 1,  -- content version, for edit conflicts
    seq        INTEGER NOT NULL,            -- value of the change counter at the last change
    updated_at TEXT NOT NULL,
    deleted    INTEGER NOT NULL DEFAULT 0  -- tombstone so other devices learn about deletions
);
CREATE INDEX IF NOT EXISTS recipes_owner ON recipes(owner_id, seq);
CREATE INDEX IF NOT EXISTS recipes_seq ON recipes(seq);

CREATE TABLE IF NOT EXISTS favorites (
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, recipe_id)
);

CREATE TABLE IF NOT EXISTS images (
    id           TEXT PRIMARY KEY,
    recipe_id    TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL,   -- file inside images/<recipe_id>/
    content_type TEXT NOT NULL,
    size         INTEGER NOT NULL,
    position     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS images_recipe ON images(recipe_id, position);

-- the owner shares the whole book with someone
CREATE TABLE IF NOT EXISTS book_shares (
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    can_edit   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, grantee_id)
);

-- or only one recipe
CREATE TABLE IF NOT EXISTS recipe_shares (
    recipe_id  TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    can_edit   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (recipe_id, grantee_id)
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def connect(path: Path) -> sqlite3.Connection:
    # one connection per request, used by one thread at a time; FastAPI may hop threads between
    # the dependency and the handler, so the same-thread check would raise spuriously
    conn = sqlite3.connect(path, timeout=15, isolation_level=None, check_same_thread=False)  # autocommit; explicit BEGIN when needed
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 15000")
    return conn


class SchemaTooNew(RuntimeError):
    """The database was written by a newer server than this code."""


class MigrationError(RuntimeError):
    """A migration failed; the database was rolled back to its previous version."""


def _statements(script: str) -> Iterator[str]:
    """Split a SQL script into statements (``executescript`` would commit mid-transaction)."""
    buffer = ""
    for line in script.splitlines(keepends=True):
        buffer += line
        if sqlite3.complete_statement(buffer):
            if buffer.strip():
                yield buffer
            buffer = ""
    if buffer.strip() and not all(part.strip().startswith("--") or not part.strip()
                                  for part in buffer.splitlines()):
        yield buffer


def _m1_baseline(conn: sqlite3.Connection) -> None:
    """The v4.0 schema. Every statement is IF NOT EXISTS, so it is safe on a database that already
    has these tables but no ``user_version`` (everything created before migrations existed)."""
    for statement in _statements(SCHEMA):
        conn.execute(statement)


def _m2_usage_and_reports(conn: sqlite3.Connection) -> None:
    """Anonymous usage counters (no user id, no recipe id) and problem reports (tied to the sender,
    so the developer can answer)."""
    for statement in _statements(USAGE_REPORTS_SCHEMA):
        conn.execute(statement)


USAGE_REPORTS_SCHEMA = """
CREATE TABLE usage_daily (
    day         TEXT NOT NULL,      -- YYYY-MM-DD, the client's local day
    client_kind TEXT NOT NULL,      -- desktop | web | other (never a version, never a device)
    event       TEXT NOT NULL,      -- one of usage.EVENTS, or "active"
    count       INTEGER NOT NULL,
    PRIMARY KEY (day, client_kind, event)
);

CREATE TABLE reports (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    message     TEXT NOT NULL,
    client      TEXT NOT NULL DEFAULT '',
    app_version TEXT NOT NULL DEFAULT '',
    os          TEXT NOT NULL DEFAULT '',
    log_tail    TEXT NOT NULL DEFAULT '',
    read_at     TEXT
);
CREATE INDEX reports_unread ON reports(read_at, id);
"""


def _m3_report_categories(conn: sqlite3.Connection) -> None:
    """A label on each message: bug, idea or other (with the sender's own word for "other").
    Every message sent before this was a "Signaler un problème", so it becomes a bug."""
    conn.execute("ALTER TABLE reports ADD COLUMN category TEXT NOT NULL DEFAULT 'bug'")
    conn.execute("ALTER TABLE reports ADD COLUMN category_other TEXT NOT NULL DEFAULT ''")
    conn.execute("CREATE INDEX reports_category ON reports(category, id)")


def _m4_hidden_recipes(conn: sqlite3.Connection) -> None:
    """Recipes someone shared with me that I took off my list (one by one, e.g. from a shared book).
    The owner's recipe is untouched; only this person stops seeing it."""
    conn.execute("""CREATE TABLE hidden_recipes (
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipe_id  TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, recipe_id)
    )""")


def _m5_credit_and_copy_rights(conn: sqlite3.Connection) -> None:
    """Who created a recipe, kept for good, and whether a share lets the person make variants.

    ``author_id`` is the person who wrote the recipe in the first place. A variant keeps the author of
    the recipe it comes from (and ``variant_of`` / ``variant_of_nom`` say which one), so the credit
    follows every copy. Only the server writes these columns; editing a recipe never changes them.
    ``author_name`` keeps the author's name for when their account is gone but a variant remains.

    ``can_copy`` on a share: may the person make their own variant? Shares made before this keep
    allowing it, as the apps always did.
    """
    conn.execute("ALTER TABLE recipes ADD COLUMN author_id INTEGER REFERENCES users(id) ON DELETE SET NULL")
    conn.execute("ALTER TABLE recipes ADD COLUMN author_name TEXT NOT NULL DEFAULT ''")
    conn.execute("ALTER TABLE recipes ADD COLUMN variant_of TEXT")
    conn.execute("ALTER TABLE recipes ADD COLUMN variant_of_nom TEXT NOT NULL DEFAULT ''")
    conn.execute("UPDATE recipes SET author_id = owner_id, "
                 "author_name = (SELECT display_name FROM users WHERE users.id = recipes.owner_id)")
    conn.execute("ALTER TABLE book_shares ADD COLUMN can_copy INTEGER NOT NULL DEFAULT 1")
    conn.execute("ALTER TABLE recipe_shares ADD COLUMN can_copy INTEGER NOT NULL DEFAULT 1")


def _m6_tiers_and_ai_credits(conn: sqlite3.Connection) -> None:
    """Account tiers (``base`` / ``plus``), extra AI credits granted by an admin, and how many AI
    imports each person used per month (see tiers.py). Accounts that exist already keep the AI
    they had: they start on ``plus``. New accounts start on ``base``."""
    conn.execute("ALTER TABLE users ADD COLUMN tier TEXT NOT NULL DEFAULT 'base'")
    conn.execute("ALTER TABLE users ADD COLUMN ai_extra INTEGER NOT NULL DEFAULT 0")
    conn.execute("UPDATE users SET tier = 'plus'")
    conn.execute("""CREATE TABLE ai_usage (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    month   TEXT NOT NULL,
    used    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, month)
)""")


def _m7_cooks(conn: sqlite3.Connection) -> None:
    """Each time someone finished a recipe in kitchen mode. Per person, like favourites: a shared
    recipe keeps one count per cook, and cooking never touches the recipe (no version bump, no
    conflict). ``id`` comes from the device, so a retried or replayed offline send counts once."""
    conn.execute("""CREATE TABLE cooks (
    id        TEXT PRIMARY KEY,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    cooked_at TEXT NOT NULL
)""")
    conn.execute("CREATE INDEX cooks_user ON cooks(user_id, recipe_id)")


def _m8_invite_tier(conn: sqlite3.Connection) -> None:
    """The tier (``base`` / ``plus``) an invite gives the account created with it. Codes made
    before this keep the old behaviour: they create a ``base`` account."""
    conn.execute("ALTER TABLE invites ADD COLUMN tier TEXT NOT NULL DEFAULT 'base'")


def _m9_shopping_on_server(conn: sqlite3.Connection) -> None:
    """The shopping list of each account (it used to live on one device only), and the anonymous
    log of aisle corrections: which ingredient word was moved from which aisle to which, per day."""
    conn.execute("""CREATE TABLE shopping_lists (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data       TEXT NOT NULL,
    version    INTEGER NOT NULL,
    updated_at TEXT NOT NULL
)""")
    conn.execute("""CREATE TABLE aisle_moves (
    id          INTEGER PRIMARY KEY,
    day         TEXT NOT NULL,
    client_kind TEXT NOT NULL,
    word        TEXT NOT NULL,
    from_aisle  TEXT NOT NULL,
    to_aisle    TEXT NOT NULL
)""")
    conn.execute("CREATE INDEX aisle_moves_day ON aisle_moves(day)")


def _m10_terms_acceptance(conn: sqlite3.Connection) -> None:
    """Which version of the conditions of use and privacy policy each person accepted, and when
    (see legal.TERMS_VERSION). Accounts created before this have NULL: the web app asks them once."""
    conn.execute("ALTER TABLE users ADD COLUMN terms_version TEXT")
    conn.execute("ALTER TABLE users ADD COLUMN terms_accepted_at TEXT")


def _m11_space_extras(conn: sqlite3.Connection) -> None:
    """Room an admin can add for one person, on top of the server-wide limits (see tiers.space):
    more recipes in their book, and more megabytes of photos."""
    conn.execute("ALTER TABLE users ADD COLUMN recipes_extra INTEGER NOT NULL DEFAULT 0")
    conn.execute("ALTER TABLE users ADD COLUMN storage_extra_mb INTEGER NOT NULL DEFAULT 0")


def _m12_cook_duration(conn: sqlite3.Connection) -> None:
    """How long the kitchen-mode session lasted, in seconds, for the personal statistics. NULL for
    the cooks recorded before this and for clients that do not send it (the statistics then
    estimate from the recipe's own times, and say so)."""
    conn.execute("ALTER TABLE cooks ADD COLUMN duration_s INTEGER")


def _m13_password_resets(conn: sqlite3.Connection) -> None:
    """One-time links to choose a new password, made by an admin for someone who forgot theirs.
    Only the SHA-256 of the token is kept. A row goes away when the link is used, when a newer
    link is made for the same person, or once it has expired (cleaned when links are made or read)."""
    conn.execute("""CREATE TABLE password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
)""")
    conn.execute("CREATE INDEX password_resets_user ON password_resets(user_id)")


# Ordered, append-only: (version, function(conn)). Never edit or reorder a released migration.
# A migration runs inside the transaction that also bumps ``user_version``: just execute SQL,
# never commit. See "Schema migrations" in server/README.md.
MIGRATIONS: list[tuple[int, Callable[[sqlite3.Connection], None]]] = [
    (1, _m1_baseline),
    (2, _m2_usage_and_reports),
    (3, _m3_report_categories),
    (4, _m4_hidden_recipes),
    (5, _m5_credit_and_copy_rights),
    (6, _m6_tiers_and_ai_credits),
    (7, _m7_cooks),
    (8, _m8_invite_tier),
    (9, _m9_shopping_on_server),
    (10, _m10_terms_acceptance),
    (11, _m11_space_extras),
    (12, _m12_cook_duration),
    (13, _m13_password_resets),
]


def latest_version() -> int:
    return MIGRATIONS[-1][0]


def schema_version(conn: sqlite3.Connection) -> int:
    return conn.execute("PRAGMA user_version").fetchone()[0]


def _has_tables(conn: sqlite3.Connection) -> bool:
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' "
                        "AND name NOT LIKE 'sqlite_%' LIMIT 1").fetchone() is not None


def backup_to(conn: sqlite3.Connection, dest: Path) -> None:
    """Consistent snapshot of the open database into ``dest``, even mid-write."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    target = sqlite3.connect(dest)
    try:
        conn.backup(target)
    finally:
        target.close()


def migrate(path: Path, dry_run: bool = False) -> tuple[int, int]:
    """Bring the database at ``path`` to the latest schema; returns ``(from_version, to_version)``.

    Refuses (``SchemaTooNew``) a database from a newer server. Before changing a database that
    already holds tables, a copy is written next to it (``<name>.pre-v<N>-<timestamp>.bak``).
    All steps and the version bump are one transaction: a failing step leaves the file untouched.
    With ``dry_run`` nothing is written and ``to_version`` is the version it would reach.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = connect(path)
    try:
        current = schema_version(conn)
        target = latest_version()
        if current > target:
            raise SchemaTooNew(f"La base de données est en version {current}, mais ce serveur ne connaît que la "
                               f"version {target}. Mettez le serveur à jour (la base n'a pas été modifiée).")
        if dry_run or current == target:
            return current, target
        conn.execute("PRAGMA journal_mode = WAL")
        if _has_tables(conn):
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            backup = path.with_name(f"{path.name}.pre-v{current}-{stamp}.bak")
            backup_to(conn, backup)
            log.info("Sauvegarde avant migration : %s", backup)
        conn.execute("BEGIN IMMEDIATE")
        try:
            current = schema_version(conn)  # another process may have migrated while we waited
            if current > target:
                raise SchemaTooNew(f"La base de données est en version {current}, ce serveur en connaît {target}.")
            start = current
            for version, step in MIGRATIONS:
                if version <= current:
                    continue
                step(conn)
                conn.execute(f"PRAGMA user_version = {int(version)}")  # no bound parameters in PRAGMA
                log.info("Migration %d appliquée", version)
            conn.execute("COMMIT")
        except BaseException as exc:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            if isinstance(exc, (SchemaTooNew, KeyboardInterrupt)):
                raise
            raise MigrationError(f"La migration de la base a échoué ({exc}); elle a été annulée.") from exc
        return start, target
    finally:
        conn.close()


# Indexes that only make queries faster. They are not part of the versioned schema: an older server
# reads a database that has them, so rolling back after an update still works. IF NOT EXISTS makes
# this cheap to run at every start.
PERFORMANCE_INDEXES = (
    # "what is shared with me" (sync, visibility): the primary keys start with the owner / the recipe
    "CREATE INDEX IF NOT EXISTS book_shares_grantee ON book_shares(grantee_id, owner_id)",
    "CREATE INDEX IF NOT EXISTS recipe_shares_grantee ON recipe_shares(grantee_id, recipe_id)",
    # the ids of a book's live recipes (the list every sync sends) without reading the recipes
    "CREATE INDEX IF NOT EXISTS recipes_owner_live ON recipes(owner_id, deleted, id)",
)


def ensure_indexes(path: Path) -> None:
    conn = connect(path)
    try:
        for sql in PERFORMANCE_INDEXES:
            conn.execute(sql)
        conn.execute("PRAGMA optimize")  # refresh the planner's statistics where they are stale
    finally:
        conn.close()


def init(path: Path) -> None:
    migrate(path)
    ensure_indexes(path)


class Pool:
    """Open connections kept for the next request: opening one costs ~0.25 ms (file, schema parse),
    a query on an open one a few microseconds.

    A connection comes back in autocommit mode (an unfinished transaction is rolled back) and is only
    kept while the database file is the same one: if the file is replaced (a restore), the pooled
    connections are dropped and new ones open the new file.
    """

    def __init__(self, path: Path, size: int = 16) -> None:
        self.path = path
        self.size = size
        self._free: list[sqlite3.Connection] = []
        self._lock = threading.Lock()
        self._file_id: tuple[int, int] | None = None

    def _current_file(self) -> tuple[int, int] | None:
        try:
            st = os.stat(self.path)
        except OSError:
            return None
        return st.st_dev, st.st_ino

    def acquire(self) -> sqlite3.Connection:
        file_id = self._current_file()
        stale: list[sqlite3.Connection] = []
        conn = None
        with self._lock:
            if file_id != self._file_id:
                stale, self._free = self._free, []
                self._file_id = file_id
            elif self._free:
                conn = self._free.pop()
        for old in stale:
            old.close()
        return conn if conn is not None else connect(self.path)

    def release(self, conn: sqlite3.Connection) -> None:
        try:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
        except sqlite3.Error:
            conn.close()
            return
        # no stat here: if the file was replaced meanwhile, the next acquire drops the whole pool
        with self._lock:
            if len(self._free) < self.size:
                self._free.append(conn)
                return
        conn.close()

    def close(self) -> None:
        with self._lock:
            free, self._free = self._free, []
        for conn in free:
            conn.close()


def next_seq(conn: sqlite3.Connection) -> int:
    """Bump the change counter. Call inside a transaction."""
    return conn.execute(
        "UPDATE counters SET value = value + 1 WHERE name = 'changes' RETURNING value").fetchone()[0]


def json_value(conn: sqlite3.Connection, sql: str, params=()) -> list:
    """Run a query that answers one row holding one JSON value (``json_group_array(...)``) and decode it.

    Why: Python's sqlite3 releases the interpreter lock around every row it steps through. Under load
    a thread then waits to get the lock back once per row, so a 450-row answer costs tens of
    milliseconds of waiting; one row built by SQLite costs a single wait."""
    row = conn.execute(sql, params).fetchone()
    return json.loads(row[0]) if row and row[0] is not None else []


def current_seq(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT value FROM counters WHERE name = 'changes'").fetchone()[0]


@contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    else:
        conn.execute("COMMIT")
