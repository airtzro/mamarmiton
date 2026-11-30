"""Numbers behind the admin "Statistiques" graphs: what the server holds, over time.

Same rule as the rest of the dashboard: counts only. No recipe title, no ingredient, no text
(so there is no "most cooked recipe": that would show what people cook). Accounts appear by
name only in the per-account storage and recipe charts, as in the "Comptes" view.
Days are UTC days (the first ten characters of the stored ISO timestamps); recipe creation
days are the ones the recipe itself carries (``cree_le``, written by the device).
"""

from __future__ import annotations

import sqlite3
from datetime import date, datetime, timedelta, timezone

MIN_DAYS, MAX_DAYS = 7, 365
TOP = 10
AI_MONTHS = 12
IMPORT_EVENTS = ("pdf_import", "url_import")
ACTIVITY_BUCKETS = (  # (key, French label, max days since last use; None = no limit)
    ("today", "Aujourd'hui", 0), ("week", "2 à 7 jours", 7), ("month", "8 à 30 jours", 30),
    ("older", "Plus de 30 jours", None),
)


def _day_list(start: date, n: int) -> list[str]:
    return [(start + timedelta(days=i)).isoformat() for i in range(n)]


def _daily(conn: sqlite3.Connection, sql: str, start: str, n: int, params: tuple = ()) -> list[int]:
    """Counts per day for ``n`` days from ``start``. ``sql`` selects (day, count) and takes ``start``
    as its first ``?``; days without a row are 0."""
    found = {day: count for day, count in conn.execute(sql, (start, *params))}
    return [int(found.get(day, 0) or 0) for day in _day_list(date.fromisoformat(start), n)]


def _before(conn: sqlite3.Connection, sql: str, start: str) -> int:
    return int(conn.execute(sql, (start,)).fetchone()[0] or 0)


def _has_column(conn: sqlite3.Connection, table: str, column: str) -> bool:
    return any(row[1] == column for row in conn.execute(f"PRAGMA table_info({table})"))


def _months(today: date, n: int) -> list[str]:
    year, month = today.year, today.month
    out = []
    for _ in range(n):
        out.append(f"{year:04d}-{month:02d}")
        month -= 1
        if month == 0:
            year, month = year - 1, 12
    return out[::-1]


def summary(conn: sqlite3.Connection, days: int = 90, now: datetime | None = None) -> dict:
    """Everything the Statistiques view draws. ``days`` is clamped to [MIN_DAYS, MAX_DAYS]."""
    now = now or datetime.now(timezone.utc)
    days = max(MIN_DAYS, min(MAX_DAYS, int(days)))
    today = now.date()
    first = today - timedelta(days=days - 1)
    start = first.isoformat()
    n = days

    # ------------------------------------------------------------ over time
    accounts_daily = _daily(conn, "SELECT substr(created_at, 1, 10), COUNT(*) FROM users "
                                  "WHERE substr(created_at, 1, 10) >= ? GROUP BY 1", start, n)
    accounts_before = _before(conn, "SELECT COUNT(*) FROM users WHERE substr(created_at, 1, 10) < ?", start)

    created = "substr(json_extract(data, '$.cree_le'), 1, 10)"
    recipes_daily = _daily(conn, f"SELECT {created}, COUNT(*) FROM recipes WHERE deleted = 0 AND {created} >= ? "
                                 f"GROUP BY 1", start, n)
    recipes_before = _before(conn, f"SELECT COUNT(*) FROM recipes WHERE deleted = 0 AND {created} < ?", start)
    recipes_total = conn.execute("SELECT COUNT(*) FROM recipes WHERE deleted = 0").fetchone()[0]
    recipes_edited = _daily(conn, "SELECT substr(updated_at, 1, 10), COUNT(*) FROM recipes WHERE deleted = 0 "
                                  "AND substr(updated_at, 1, 10) >= ? GROUP BY 1", start, n)

    cooks_daily = _daily(conn, "SELECT substr(cooked_at, 1, 10), COUNT(*) FROM cooks "
                               "WHERE substr(cooked_at, 1, 10) >= ? GROUP BY 1", start, n)
    cooks_people = _daily(conn, "SELECT substr(cooked_at, 1, 10), COUNT(DISTINCT user_id) FROM cooks "
                                "WHERE substr(cooked_at, 1, 10) >= ? GROUP BY 1", start, n)
    cooks_total = conn.execute("SELECT COUNT(*) FROM cooks").fetchone()[0]
    cooked_recipes = conn.execute("SELECT COUNT(DISTINCT c.recipe_id) FROM cooks c JOIN recipes r ON r.id = c.recipe_id "
                                  "WHERE r.deleted = 0").fetchone()[0]
    duration = {"known": 0, "unknown": cooks_total, "average_s": None}
    if _has_column(conn, "cooks", "duration_s"):
        known, total = conn.execute("SELECT COUNT(duration_s), COALESCE(SUM(MIN(duration_s, 21600)), 0) FROM cooks "
                                    "WHERE duration_s IS NOT NULL").fetchone()
        duration = {"known": known, "unknown": cooks_total - known, "average_s": round(total / known) if known else None}

    photos_daily = _daily(conn, "SELECT substr(created_at, 1, 10), COUNT(*) FROM images "
                                "WHERE substr(created_at, 1, 10) >= ? GROUP BY 1", start, n)
    reports_daily = _daily(conn, "SELECT substr(created_at, 1, 10), COUNT(*) FROM reports "
                                 "WHERE substr(created_at, 1, 10) >= ? GROUP BY 1", start, n)
    invites_daily = _daily(conn, "SELECT substr(created_at, 1, 10), COUNT(*) FROM invites "
                                 "WHERE substr(created_at, 1, 10) >= ? GROUP BY 1", start, n)

    # anonymous counters sent by the apps (usage_daily: the client's own local day)
    kinds = ("desktop", "web", "other")
    active = {k: _daily(conn, "SELECT day, SUM(count) FROM usage_daily WHERE day >= ? AND event = 'active' "
                              "AND client_kind = ? GROUP BY 1", start, n, (k,)) for k in kinds}
    imports = {e: _daily(conn, "SELECT day, SUM(count) FROM usage_daily WHERE day >= ? AND event = ? GROUP BY 1",
                         start, n, (e,)) for e in IMPORT_EVENTS}

    # ------------------------------------------------------------ AI credits per month
    months = _months(today, AI_MONTHS)
    ai = {m: (0, 0) for m in months}
    for month, used, people in conn.execute("SELECT month, SUM(used), COUNT(*) FROM ai_usage WHERE month >= ? "
                                            "GROUP BY month", (months[0],)):
        if month in ai:
            ai[month] = (int(used or 0), int(people))

    # ------------------------------------------------------------ snapshots
    tiers_now = {t: c for t, c in conn.execute("SELECT tier, COUNT(*) FROM users GROUP BY tier")}
    invite_state = {"used": 0, "open": 0, "expired": 0}
    for used_by, expires in conn.execute("SELECT used_by, expires_at FROM invites"):
        key = "used" if used_by is not None else "open" if expires > now.isoformat(timespec="microseconds") else "expired"
        invite_state[key] += 1

    since = {key: 0 for key, _, _ in ACTIVITY_BUCKETS} | {"never": 0}
    for (last,) in conn.execute("SELECT (SELECT MAX(last_used) FROM sessions s WHERE s.user_id = u.id) FROM users u"):
        if not last:
            since["never"] += 1
            continue
        try:
            age = (today - date.fromisoformat(last[:10])).days
        except ValueError:
            since["never"] += 1
            continue
        for key, _, limit in ACTIVITY_BUCKETS:
            if limit is None or age <= limit:
                since[key] += 1
                break

    per_account = conn.execute("""
        SELECT u.username, u.display_name, u.tier,
          (SELECT COUNT(*) FROM recipes r WHERE r.owner_id = u.id AND r.deleted = 0) AS recipes,
          (SELECT COUNT(*) FROM images i JOIN recipes r ON r.id = i.recipe_id WHERE r.owner_id = u.id) AS photos,
          (SELECT COALESCE(SUM(i.size), 0) FROM images i JOIN recipes r ON r.id = i.recipe_id
             WHERE r.owner_id = u.id) AS photo_bytes
        FROM users u""").fetchall()
    rows = [{"username": r["username"], "name": r["display_name"] or r["username"], "tier": r["tier"],
             "recipes": r["recipes"], "photos": r["photos"], "photo_bytes": r["photo_bytes"]} for r in per_account]

    return {
        "start": start, "end": today.isoformat(), "days": days,
        "accounts": {"daily": accounts_daily, "before": accounts_before},
        "recipes": {"daily": recipes_daily, "before": recipes_before, "edited_daily": recipes_edited, "total": recipes_total},
        "cooks": {"daily": cooks_daily, "people_daily": cooks_people, "total": cooks_total,
                  "recipes_cooked": cooked_recipes, "duration": duration},
        "photos": {"daily": photos_daily},
        "reports": {"daily": reports_daily},
        "invites": {"daily": invites_daily, "state": invite_state},
        "active_devices": active,
        "imports": imports,
        "ai": {"months": [{"month": m, "used": ai[m][0], "people": ai[m][1]} for m in months]},
        "tiers": {"base": tiers_now.get("base", 0), "plus": tiers_now.get("plus", 0)},
        "last_activity": {"buckets": [{"key": k, "label": label, "count": since[k]} for k, label, _ in ACTIVITY_BUCKETS]
                          + [{"key": "never", "label": "Jamais connecté", "count": since["never"]}]},
        "top_storage": sorted(rows, key=lambda r: (-r["photo_bytes"], r["name"]))[:TOP],
        "top_recipes": sorted(rows, key=lambda r: (-r["recipes"], r["name"]))[:TOP],
    }
