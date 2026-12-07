"""Settings, read from environment variables (see .env.example)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


@dataclass
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("MAMARMITON_SERVER_DATA", "/data")))
    # a session token stays valid this long after its last use
    token_idle_days: int = field(default_factory=lambda: _int("MAMARMITON_TOKEN_IDLE_DAYS", 90))
    invite_days: int = field(default_factory=lambda: _int("MAMARMITON_INVITE_DAYS", 7))
    # a "choose a new password" link made by an admin works once, for this long
    reset_hours: int = field(default_factory=lambda: _int("MAMARMITON_RESET_HOURS", 24))
    max_image_mb: int = field(default_factory=lambda: _int("MAMARMITON_MAX_IMAGE_MB", 15))
    max_images_per_recipe: int = field(default_factory=lambda: _int("MAMARMITON_MAX_IMAGES", 20))
    # total photo bytes one account may store, so a single user cannot fill the NAS disk
    max_storage_mb: int = field(default_factory=lambda: _int("MAMARMITON_MAX_STORAGE_MB", 2048))
    # failed logins allowed per (IP, username) and per IP within the window
    login_attempts: int = field(default_factory=lambda: _int("MAMARMITON_LOGIN_ATTEMPTS", 5))
    login_window_s: int = field(default_factory=lambda: _int("MAMARMITON_LOGIN_WINDOW_S", 900))
    # API requests per account (or per address when signed out), see ratelimit.py; 0 turns a limit off.
    # general: any API call, a burst of rate_burst then rate_per_s a second
    rate_burst: int = field(default_factory=lambda: _int("MAMARMITON_RATE_BURST", 300))
    rate_per_s: int = field(default_factory=lambda: _int("MAMARMITON_RATE_PER_S", 10))
    # heavy: photo uploads, imports, backup export; a burst of heavy_burst then heavy_per_min a minute
    heavy_burst: int = field(default_factory=lambda: _int("MAMARMITON_HEAVY_BURST", 20))
    heavy_per_min: int = field(default_factory=lambda: _int("MAMARMITON_HEAVY_PER_MIN", 10))

    # desktop clients older than this get 426 (empty = no minimum), e.g. "4.1.0"
    min_desktop_version: str = field(default_factory=lambda: (
        os.environ.get("MAMARMITON_MIN_DESKTOP_VERSION") or os.environ.get("MIN_DESKTOP_VERSION") or "").strip())

    # backup upload (.json or .zip, see portable.py)
    backup_max_mb: int = field(default_factory=lambda: _int("MAMARMITON_BACKUP_MAX_MB", 300))

    # "import automatique": files -> recipe (OCR with Tesseract, optional local model)
    import_max_mb: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_MAX_MB", 30))  # all files together
    import_daily: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_DAILY", 40))  # per account
    import_daily_all: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_DAILY_ALL", 300))  # whole server
    import_timeout_s: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_TIMEOUT_S", 240))
    import_max_pages: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_MAX_PAGES", 12))  # read per PDF
    import_parallel: int = field(default_factory=lambda: _int("MAMARMITON_IMPORT_PARALLEL", 2))
    # the GGUF file of the local model; empty = <data dir>/models/<config.LLM_MODEL_FILENAME>
    import_model_path: str = field(default_factory=lambda: os.environ.get("MAMARMITON_IMPORT_MODEL_PATH", "").strip())

    # who publishes the site, shown on /mentions-legales, /confidentialite and /cgu (see legal.py).
    # Kept out of the code (the repository is public): set them in .env on the server.
    legal_name: str = field(default_factory=lambda: os.environ.get("MAMARMITON_LEGAL_NAME", "").strip())
    legal_address: str = field(default_factory=lambda: os.environ.get("MAMARMITON_LEGAL_ADDRESS", "").strip())
    legal_phone: str = field(default_factory=lambda: os.environ.get("MAMARMITON_LEGAL_PHONE", "").strip())
    legal_email: str = field(default_factory=lambda: os.environ.get("MAMARMITON_LEGAL_EMAIL", "").strip())
    site_url: str = field(default_factory=lambda: (
        os.environ.get("MAMARMITON_SITE_URL", "").strip() or "https://mamarmiton.duckdns.org:51820"))

    @property
    def import_model_file(self) -> Path:
        if self.import_model_path:
            return Path(self.import_model_path)
        from mamarmiton.config import LLM_MODEL_FILENAME

        return self.data_dir / "models" / LLM_MODEL_FILENAME

    @property
    def db_path(self) -> Path:
        return self.data_dir / "mamarmiton.sqlite3"

    @property
    def images_dir(self) -> Path:
        return self.data_dir / "images"

    def ensure_dirs(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.images_dir.mkdir(parents=True, exist_ok=True)
