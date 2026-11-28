"""Shopping lists kept on the server, and the log of aisle corrections.

One list per account (``shopping_lists``): the chosen recipes, ticked lines, hand-written lines and
the aisles the person picked for some ingredients. Devices keep a copy, send their changes with the
version they started from, and merge on a conflict (see ``mergeShopping`` in ``web/shopping.js``).

``aisle_moves`` records each time someone moved an ingredient to another aisle: the ingredient word
(its folded key, e.g. "tomate"), both aisles and the day. No account, no recipe. It shows which
words the built-in aisle lists get wrong. It travels with the usage counters, so the same switch in
"Mon compte" turns it off.
"""

from __future__ import annotations

import json
import re
import sqlite3
from datetime import date, timedelta

# the same list, in the same order, as AISLES in web/shopping.js (tests/test_shopping.py checks it)
AISLES = ("Fruits et légumes", "Crèmerie", "Boucherie / poisson", "Épicerie", "Boulangerie", "Surgelés",
          "Boissons", "Autres")

MAX_RECIPES = 300
MAX_CHECKED = 3000
MAX_EXTRAS = 300
MAX_AISLES = 3000
MAX_KEY = 200       # an ingredient key ("farine|mass") or a recipe id
MAX_TEXT = 200      # a hand-written line
MAX_MOVES = 200     # aisle moves in one batch
MAX_MOVE_AGE_DAYS = 100
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _text(value: object, cap: int) -> str:
    return " ".join(value.split())[:cap] if isinstance(value, str) else ""


def clean_list(raw: object) -> dict:
    """The list as stored: known fields only, bounded sizes. Bad entries are dropped, never an error."""
    data = raw if isinstance(raw, dict) else {}
    recipes, seen = [], set()
    for entry in data.get("recipes") if isinstance(data.get("recipes"), list) else []:
        if not isinstance(entry, dict):
            continue
        rid = _text(entry.get("id"), MAX_KEY)
        servings = entry.get("servings")
        if not rid or rid in seen or isinstance(servings, bool) or not isinstance(servings, int):
            continue
        seen.add(rid)
        recipes.append({"id": rid, "servings": max(1, min(99, servings))})
        if len(recipes) >= MAX_RECIPES:
            break
    checked = sorted({k for k in (data.get("checked") if isinstance(data.get("checked"), list) else [])
                      if isinstance(k, str) and 0 < len(k) <= MAX_KEY})[:MAX_CHECKED]
    extras, texts = [], set()
    for extra in data.get("extras") if isinstance(data.get("extras"), list) else []:
        if not isinstance(extra, dict):
            continue
        text = _text(extra.get("text"), MAX_TEXT)
        if text and text not in texts:
            texts.add(text)
            extras.append({"text": text, "done": extra.get("done") is True})
        if len(extras) >= MAX_EXTRAS:
            break
    aisles = {}
    raw_aisles = data.get("aisles") if isinstance(data.get("aisles"), dict) else {}
    for key, aisle in list(raw_aisles.items())[:MAX_AISLES]:
        if isinstance(key, str) and 0 < len(key) <= MAX_KEY and aisle in AISLES:
            aisles[key] = aisle
    return {"recipes": recipes, "checked": checked, "extras": extras, "aisles": aisles}


def load(conn: sqlite3.Connection, user_id: int) -> dict:
    """``{"version": n, "list": {...}}``; version 0 and an empty list when nothing was saved yet."""
    row = conn.execute("SELECT data, version FROM shopping_lists WHERE user_id = ?", (user_id,)).fetchone()
    if row is None:
        return {"version": 0, "list": clean_list({})}
    try:
        data = json.loads(row[0])
    except ValueError:
        data = {}
    return {"version": row[1], "list": clean_list(data)}


def save(conn: sqlite3.Connection, user_id: int, data: dict, now: str) -> int:
    """Store the (cleaned) list and return its new version. Call inside a transaction."""
    text = json.dumps(data, ensure_ascii=False)
    return conn.execute(
        "INSERT INTO shopping_lists (user_id, data, version, updated_at) VALUES (?, ?, 1, ?) "
        "ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, version = version + 1, "
        "updated_at = excluded.updated_at RETURNING version", (user_id, text, now)).fetchone()[0]


# ------------------------------------------------------------------ aisle moves
def clean_moves(raw: object, today: date | None = None) -> list[tuple[str, str, str, str]]:
    """Valid ``(day, word, from_aisle, to_aisle)`` rows of a client batch; the rest is skipped."""
    today = today or date.today()
    oldest, newest = today - timedelta(days=MAX_MOVE_AGE_DAYS), today + timedelta(days=1)  # time zones
    rows = []
    for move in (raw if isinstance(raw, list) else [])[:MAX_MOVES]:
        if not isinstance(move, dict):
            continue
        day, word = move.get("day"), _text(move.get("word"), MAX_KEY)
        source, target = move.get("from"), move.get("to")
        if not word or source not in AISLES or target not in AISLES or source == target:
            continue
        if not isinstance(day, str) or not _DAY.match(day):
            continue
        try:
            when = date.fromisoformat(day)
        except ValueError:
            continue
        if oldest <= when <= newest:
            rows.append((day, word, source, target))
    return rows


def record_moves(conn: sqlite3.Connection, kind: str, rows: list[tuple[str, str, str, str]]) -> None:
    conn.executemany("INSERT INTO aisle_moves (day, client_kind, word, from_aisle, to_aisle) VALUES (?, ?, ?, ?, ?)",
                     [(day, kind, word, source, target) for day, word, source, target in rows])


def moves_summary(conn: sqlite3.Connection, days: int = 56, today: date | None = None, limit: int = 200) -> dict:
    """The words moved most often over the last ``days``, one line per (word, from, to)."""
    today = today or date.today()
    start = today - timedelta(days=max(1, days) - 1)
    rows = conn.execute(
        "SELECT word, from_aisle, to_aisle, COUNT(*) AS n, MAX(day) AS last FROM aisle_moves "
        "WHERE day >= ? AND day <= ? GROUP BY word, from_aisle, to_aisle "
        "ORDER BY n DESC, last DESC, word LIMIT ?", (start.isoformat(), today.isoformat(), limit)).fetchall()
    total = conn.execute("SELECT COUNT(*) FROM aisle_moves WHERE day >= ? AND day <= ?",
                         (start.isoformat(), today.isoformat())).fetchone()[0]
    return {"start": start.isoformat(), "end": today.isoformat(), "total": total,
            "moves": [{"word": r[0], "from": r[1], "to": r[2], "count": r[3], "last": r[4]} for r in rows]}
