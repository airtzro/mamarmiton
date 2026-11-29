"""The legal pages (mentions légales, politique de confidentialité, conditions d'utilisation) and
the retention periods they promise.

The pages are plain HTML files in ``web/legal/``. Who publishes the site (name, address, phone,
e-mail) is not in them: the repository is public, so those come from the server's settings
(``MAMARMITON_LEGAL_*`` in .env) and are put in when a page is served.

``TERMS_VERSION`` is the version of the conditions and of the privacy policy that people accept
when they create their account. Change it whenever either text changes in a way people must
agree to again: the web app then asks everyone once (``POST /me/terms``).
"""

from __future__ import annotations

import html
import sqlite3
import time
from datetime import date, datetime, timezone
from pathlib import Path

from mamarmiton_server.config import Settings

TERMS_VERSION = "2026-11-29"
TERMS_DATE = "29 novembre 2026"

LEGAL_DIR = Path(__file__).parent / "web" / "legal"
# URL path -> file in web/legal/
LEGAL_PAGES = {
    "mentions-legales": "mentions-legales.html",
    "confidentialite": "confidentialite.html",
    "cgu": "cgu.html",
}
MISSING = "[à compléter]"

# How long data is kept (the privacy policy says the same; change both together)
REPORT_MONTHS = 12        # "Signaler un problème" messages
USAGE_MONTHS = 25         # anonymous usage counters and aisle corrections (CNIL audience-measurement limit)
PURGE_EVERY_S = 24 * 3600


def placeholders(settings: Settings) -> dict[str, str]:
    return {
        "__LEGAL_NAME__": settings.legal_name,
        "__LEGAL_ADDRESS__": settings.legal_address,
        "__LEGAL_PHONE__": settings.legal_phone,
        "__LEGAL_EMAIL__": settings.legal_email,
        "__SITE_URL__": settings.site_url,
        "__TERMS_VERSION__": TERMS_VERSION,
        "__TERMS_DATE__": TERMS_DATE,
    }


def render(name: str, settings: Settings, root: Path = LEGAL_DIR) -> str | None:
    """The page ``name`` (a key of LEGAL_PAGES) with the settings put in, or None if unknown.

    Every value is HTML-escaped: the settings are text, never markup."""
    filename = LEGAL_PAGES.get(name)
    if filename is None or not (root / filename).is_file():
        return None
    page = (root / filename).read_text(encoding="utf-8")
    for key, value in placeholders(settings).items():
        page = page.replace(key, html.escape(value or MISSING))
    return page


def months_before(day: date, months: int) -> date:
    """The same day ``months`` months earlier (the last day of that month when it is shorter)."""
    year, month = divmod(day.year * 12 + day.month - 1 - months, 12)
    month += 1
    for d in (day.day, 30, 29, 28):
        try:
            return date(year, month, d)
        except ValueError:
            continue
    raise ValueError(day)  # unreachable


def purge_old(conn: sqlite3.Connection, now: datetime | None = None) -> dict[str, int]:
    """Delete what is older than the policy allows. Returns how many rows went, per table.

    ``reports.created_at`` is an ISO timestamp in UTC (db.now()); ``usage_daily.day`` and
    ``aisle_moves.day`` are ``YYYY-MM-DD``. Both compare correctly as text."""
    now = now or datetime.now(timezone.utc)
    reports_cutoff = datetime.combine(months_before(now.date(), REPORT_MONTHS), now.timetz())
    usage_cutoff = months_before(now.date(), USAGE_MONTHS).isoformat()
    return {
        "reports": conn.execute("DELETE FROM reports WHERE created_at < ?",
                                (reports_cutoff.isoformat(timespec="microseconds"),)).rowcount,
        "usage_daily": conn.execute("DELETE FROM usage_daily WHERE day < ?", (usage_cutoff,)).rowcount,
        "aisle_moves": conn.execute("DELETE FROM aisle_moves WHERE day < ?", (usage_cutoff,)).rowcount,
    }


class DailyPurge:
    """Runs purge_old at most once a day per process (it is called from frequent requests)."""

    def __init__(self, every_s: float = PURGE_EVERY_S, clock=time.monotonic):
        self.every_s = every_s
        self.clock = clock
        self.last: float | None = None

    def __call__(self, conn: sqlite3.Connection) -> dict[str, int] | None:
        if self.last is not None and self.clock() - self.last < self.every_s:
            return None
        self.last = self.clock()
        return purge_old(conn)

