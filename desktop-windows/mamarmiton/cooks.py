"""« Faite 3 fois » : how often I finished a recipe in kitchen mode.

No extra step for the cook: pressing "Terminer" on the last step is the signal, and an
"Annuler" toast takes it back. Flipping through the steps to read them does not count
(see ``MIN_COOK_SECONDS``). Same wording as the web app (web/cooks.js).
"""

from __future__ import annotations

from datetime import datetime

MIN_COOK_SECONDS = 120


def counts_as_cooked(elapsed_seconds: float) -> bool:
    return elapsed_seconds >= MIN_COOK_SECONDS


def finish_message(count: int, shown: bool = True) -> str:
    """The toast after "Terminer"."""
    if not shown or not count:
        return "Bon appétit !"
    if count == 1:
        return "Bon appétit ! Première fois pour cette recette."
    return f"Bon appétit ! C'était la {count}e fois."


def cook_line(count: int, last: str = "") -> str:
    """Under the recipe title: "Faite 3 fois · la dernière le 12/11/2026". "" when never cooked."""
    if not count:
        return ""
    try:
        when = datetime.fromisoformat(last).astimezone().strftime("%d/%m/%Y") if last else ""
    except ValueError:
        when = ""
    if count == 1:
        return f"Faite une fois, le {when}" if when else "Faite une fois"
    return f"Faite {count} fois · la dernière le {when}" if when else f"Faite {count} fois"


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def bump(cooked: dict[str, dict], recipe_id: str, delta: int, at: str = "") -> None:
    """Add (or with ``delta=-1`` take back) one time in a ``{id: {"count", "last"}}`` dict."""
    old = cooked.get(recipe_id) or {"count": 0, "last": ""}
    count = max(0, int(old.get("count", 0)) + delta)
    if count == 0:
        cooked.pop(recipe_id, None)
    else:
        cooked[recipe_id] = {"count": count, "last": (at or now_iso()) if delta > 0 else old.get("last", "")}
