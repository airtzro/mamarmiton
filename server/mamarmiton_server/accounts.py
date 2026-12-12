"""Deleting an account, for the admin dashboard and for "Supprimer mon compte" alike."""

from __future__ import annotations

import shutil
import sqlite3

from mamarmiton_server import db
from mamarmiton_server.config import Settings


def is_last_admin(conn: sqlite3.Connection, user: sqlite3.Row) -> bool:
    if not user["is_admin"]:
        return False
    return conn.execute("SELECT COUNT(*) FROM users WHERE is_admin = 1").fetchone()[0] <= 1


class LastAdmin(Exception):
    """Deleting this account would leave the server without an administrator."""


def delete_account(conn: sqlite3.Connection, settings: Settings, user_id: int) -> dict[str, int]:
    """Delete the account with everything that belongs to it, then its photo folders.

    The database cascades: recipes and their photo rows, favourites, shares (given and received),
    cooks, problem reports, the shopping list, sessions. Variants other people made keep the
    author's name (``author_name``); their link to the account becomes NULL. The anonymous usage
    counters were never linked to anyone and stay. Backups keep a copy until they age out.
    Returns {"recipes", "photos"} removed. Raises ``LastAdmin`` for the only administrator."""
    with db.transaction(conn):
        # checked under the write lock: two admins deleting each other at once cannot both pass
        target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if target is not None and is_last_admin(conn, target):
            raise LastAdmin()
        recipe_ids = [r[0] for r in conn.execute("SELECT id FROM recipes WHERE owner_id = ?", (user_id,))]
        n_recipes = conn.execute("SELECT COUNT(*) FROM recipes WHERE owner_id = ? AND deleted = 0",
                                 (user_id,)).fetchone()[0]
        # devices of people it shared with must learn that these recipes are gone
        db.next_seq(conn)
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))  # cascades: recipes, photos rows, shares…
    removed_photos = 0
    for rid in recipe_ids:
        folder = settings.images_dir / rid
        if folder.is_dir() and folder.parent == settings.images_dir:
            removed_photos += sum(1 for p in folder.iterdir() if p.is_file())
            shutil.rmtree(folder, ignore_errors=True)
    return {"recipes": n_recipes, "photos": removed_photos}
