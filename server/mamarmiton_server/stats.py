"""Personal statistics: how many recipes someone has, how often they cooked each, and for how long.

A "cook" is one press of "Terminer" in kitchen mode (table ``cooks``). Its duration is what the
device measured; cooks without one (older clients, rows from before migration 12) are estimated
from the recipe's own preparation + cooking time when it states any, otherwise left out of the
totals. The answer says how many of each kind there were, so the page can be honest about it.
"""

import json
import sqlite3
from datetime import datetime, timedelta, timezone

from mamarmiton_server import tiers

MAX_COOK_S = 6 * 3600  # one session counts for at most 6 h: a tab left open overnight is not cooking
RECENT_DAYS = 8        # raw cooks sent back: a week from Monday, plus a day of slack for timezones


def _stated_seconds(data: str) -> int | None:
    """The recipe's own prep + cooking time in seconds, None when it does not say."""
    try:
        recipe = json.loads(data)
        minutes = int(recipe.get("temps") or 0) + int(recipe.get("temps_cuisson") or 0)
    except (ValueError, TypeError, AttributeError):
        return None
    return min(minutes * 60, MAX_COOK_S) if minutes > 0 else None


def _title(data: str) -> str:
    try:
        return str(json.loads(data).get("nom") or "") or "Recette sans nom"
    except (ValueError, AttributeError):
        return "Recette sans nom"


def personal(conn: sqlite3.Connection, user_id: int) -> dict:
    """Everything the "Mes statistiques" page shows; see the keys below."""
    rows = conn.execute("SELECT c.recipe_id, c.cooked_at, c.duration_s, r.data, r.deleted FROM cooks c "
                        "JOIN recipes r ON r.id = c.recipe_id WHERE c.user_id = ? ORDER BY c.cooked_at",
                        (user_id,)).fetchall()
    cutoff = (datetime.now(timezone.utc) - timedelta(days=RECENT_DAYS)).isoformat(timespec="microseconds")
    per_recipe: dict[str, dict] = {}
    recent = []
    total = measured = estimated = unknown = 0
    for row in rows:
        if row["duration_s"] is not None:
            seconds, source = min(row["duration_s"], MAX_COOK_S), "measured"
            measured += 1
        else:
            seconds = _stated_seconds(row["data"])
            source = "estimated" if seconds is not None else "unknown"
            if seconds is None:
                unknown += 1
            else:
                estimated += 1
        total += seconds or 0
        if row["cooked_at"] >= cutoff:
            recent.append({"cooked_at": row["cooked_at"], "seconds": seconds, "source": source})
        if not row["deleted"]:
            entry = per_recipe.setdefault(row["recipe_id"], {"id": row["recipe_id"], "title": _title(row["data"]),
                                                             "count": 0, "last": ""})
            entry["count"] += 1
            entry["last"] = max(entry["last"], row["cooked_at"])
    recipes = sorted(per_recipe.values(), key=lambda e: (e["count"], e["last"]), reverse=True)  # most cooked first, then most recent
    return {
        "recipes_count": tiers.recipes_used(conn, user_id),  # my own book, as in "Mon espace"
        "cooks_count": len(rows),
        "recipes": recipes,
        "total_seconds": total,
        "measured": measured, "estimated": estimated, "unknown": unknown,
        "recent": recent,  # [{cooked_at (UTC), seconds | None, source}] over the last RECENT_DAYS days
    }
