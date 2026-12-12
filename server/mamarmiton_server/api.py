"""HTTP API.

Every recipe belongs to one account (its "book"). An owner can share the
whole book, or single recipes, with other accounts: read only, read and make
variants (copies of their own), or edit. Every recipe carries a permanent
credit (``author``), set by the server: a variant keeps the author of the
recipe it came from, so the name of whoever wrote it follows every copy.
Accounts are created with an invite code only.

Sync: ``GET /recipes?since=N`` returns what changed after change number N,
plus the ids of every recipe the caller can still see (so a device also
learns about deletions and revoked shares) and the caller's favourites.
"""


import contextlib
import hashlib
import json
import logging
import re
import secrets
import shutil
import sqlite3
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Iterator, Literal

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from starlette.background import BackgroundTask
from pydantic import BaseModel, Field

from mamarmiton.models import Recipe
from mamarmiton.redact import redact
from mamarmiton_server import (__version__, accounts, admin, db, images, importer, legal, portable, security, shopping,
                               ratelimit, stats, tiers, usage)
from mamarmiton_server.config import Settings

log = logging.getLogger(__name__)

Access = Literal["owner", "edit", "read"]

# limits on what one recipe may hold
MAX_TEXT = 4000
MAX_NOTES = 20000
MAX_ITEMS = 300
MAX_NUMBER = 1_000_000  # minutes / servings
MAX_JSON_BODY = 2 * 1024 * 1024  # a maximal recipe is well under 2 MB
MAX_RECIPES_PER_USER: int | None = None  # None: the account's tier decides (tiers.RECIPE_LIMITS); tests patch it
MAX_IMPORT_PHOTOS = 1000  # decoded under the write lock; cap the work one import can impose
INVITE_KEY = "invite:"  # limiter key for invite-code guesses (":" cannot be in a username)
RESET_KEY = "reset:"    # limiter key for password-reset link guesses

TERMS_REQUIRED_MSG = "Vous devez accepter les conditions d'utilisation et la politique de confidentialité."
BAD_TEXT_MSG = "Le texte envoyé contient des caractères illisibles."
NAME_TAKEN_MSG = "Ce prénom est déjà pris ici : ajoutez une initiale ou un surnom."
NO_VARIANT_MSG = "La personne qui vous a partagé cette recette ne permet pas d'en faire des variantes."


class BodyLimitMiddleware:
    """Refuse oversized request bodies while they stream in (Content-Length can be absent or a lie)."""

    def __init__(self, app, settings: Settings):
        self.app = app
        self.image_limit = (settings.max_image_mb + 1) * 1024 * 1024
        # the files themselves are checked against import_max_mb; +1 MB for the form around them
        self.import_limit = (settings.import_max_mb + 1) * 1024 * 1024
        self.backup_limit = (settings.backup_max_mb + 1) * 1024 * 1024
        self.backup_message = json.dumps(
            {"detail": f"Fichier trop lourd : {settings.backup_max_mb} Mo au maximum."}).encode()
        self.import_message = json.dumps(
            {"detail": f"Fichiers trop lourds : {settings.import_max_mb} Mo au maximum en tout."}).encode()

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        is_upload = scope["method"] == "POST" and scope["path"].endswith("/images")
        is_import = scope["method"] == "POST" and scope["path"] == "/import/recipe"
        is_backup = scope["method"] == "POST" and scope["path"] == "/import/backup"
        limit = (self.backup_limit if is_backup else self.import_limit if is_import
                 else self.image_limit if is_upload else MAX_JSON_BODY)
        started = False

        async def too_large():
            body = self.backup_message if is_backup else self.import_message if is_import else b'{"detail":"Requ\xc3\xaate trop volumineuse."}'
            await send({"type": "http.response.start", "status": 413,
                        "headers": [(b"content-type", b"application/json"), (b"connection", b"close"),
                                    (b"content-length", str(len(body)).encode())]})
            await send({"type": "http.response.body", "body": body})

        declared = dict(scope["headers"]).get(b"content-length", b"")
        if declared.isdigit() and int(declared) > limit:
            return await too_large()
        received = 0
        rejected = False

        async def limited_receive():
            nonlocal received, rejected
            if rejected:
                return {"type": "http.disconnect"}
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    # answer now and pretend the client left: FastAPI would turn an exception
                    # raised from here into a 400 "bad body"
                    rejected = True
                    if not started:
                        await too_large()
                    return {"type": "http.disconnect"}
            return message

        async def tracking_send(message):
            nonlocal started
            if rejected:
                return
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        await self.app(scope, limited_receive, tracking_send)


class SecurityHeadersMiddleware:
    """nosniff everywhere; API answers (tokens, recipes) are never cached unless a route says so."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def wrapped(message):
            if message["type"] == "http.response.start":
                names = {k.lower() for k, _ in message["headers"]}
                extra = []
                if b"x-content-type-options" not in names:
                    extra.append((b"x-content-type-options", b"nosniff"))
                if b"cache-control" not in names:
                    extra.append((b"cache-control", b"no-store"))
                message = {**message, "headers": [*message["headers"], *extra]}
            await send(message)

        await self.app(scope, receive, wrapped)


def parse_version(text: str) -> tuple[int, ...] | None:
    """"4.1.0" or "v4.1" -> (4, 1, 0); None when it is not a plain dotted version."""
    m = re.fullmatch(r"v?(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?", (text or "").strip())
    return tuple(int(g or 0) for g in m.groups()) if m else None


class MinVersionMiddleware:
    """Answer 426 to a desktop client older than ``min_desktop_version``.

    Clients say who they are with ``X-Mamarmiton-Client: desktop/4.0.0`` (or ``web/...``).
    A missing, malformed or non-desktop header is always let through (curl, health checks, the web app,
    which the server itself serves at its current version).
    """

    def __init__(self, app, settings: Settings):
        self.app = app
        self.minimum = settings.min_desktop_version
        self.minimum_tuple = parse_version(self.minimum)
        if self.minimum and self.minimum_tuple is None:
            log.warning("MIN_DESKTOP_VERSION %r is not a version; ignored", self.minimum)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and self.minimum_tuple is not None:
            raw = dict(scope["headers"]).get(b"x-mamarmiton-client", b"").decode("latin-1")
            kind, _, version = raw.partition("/")
            have = parse_version(version)
            if kind.strip().lower() == "desktop" and have is not None and have < self.minimum_tuple:
                body = json.dumps({"detail": "Cette version de Mamarmiton est trop ancienne. Mettez-la à jour.",
                                   "min_version": self.minimum}).encode()
                await send({"type": "http.response.start", "status": 426,
                            "headers": [(b"content-type", b"application/json"),
                                        (b"content-length", str(len(body)).encode())]})
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


# ------------------------------------------------------------------ schemas
class Credentials(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=security.MAX_PASSWORD)
    device: str = Field(default="", max_length=100)


class Registration(Credentials):
    invite: str = Field(max_length=64)
    display_name: str = Field(default="", max_length=60)
    # the box "J'ai lu et j'accepte les conditions d'utilisation et la politique de confidentialité"
    accept_terms: bool = False


class TermsAcceptance(BaseModel):
    version: str = Field(max_length=32)  # the legal.TERMS_VERSION the person was shown


class AccountDeletion(BaseModel):
    password: str = Field(max_length=security.MAX_PASSWORD)


class ResetCheck(BaseModel):
    token: str = Field(max_length=100)


class PasswordReset(ResetCheck):
    password: str = Field(max_length=security.MAX_PASSWORD)
    device: str = Field(default="", max_length=100)


class PasswordChange(BaseModel):
    old_password: str = Field(max_length=security.MAX_PASSWORD)
    new_password: str = Field(max_length=security.MAX_PASSWORD)


class InviteRequest(BaseModel):
    note: str = Field(default="", max_length=100)
    tier: Literal["base", "plus"] = tiers.DEFAULT_TIER  # the account created with this code starts on it


class RecipeWrite(BaseModel):
    recipe: dict
    # the version this edit is based on; None = create a new recipe
    base_version: int | None = None
    # on create only: the recipe this one is a variant of (needs the right to make variants of it)
    variant_of: str | None = None


class CookWrite(BaseModel):
    """Optional body of PUT /recipes/{id}/cooks/{cook_id}: older clients send none."""
    duration_s: int | None = Field(default=None, ge=0, le=10**7)  # seconds in kitchen mode; clamped to MAX_COOK_S


class UsageBatch(BaseModel):
    client: str = Field(default="", max_length=64)  # "desktop/4.1.0": only "desktop" or "web" is kept
    days: dict = Field(default_factory=dict)        # {"2026-11-27": {"recipe_open": 3}}, validated by usage.clean_batch
    # [{"day": "2026-11-27", "word": "tomate", "from": "Épicerie", "to": "Fruits et légumes"}]: shopping.clean_moves
    aisle_moves: list = Field(default_factory=list)


class ShoppingWrite(BaseModel):
    list: dict                        # {recipes, checked, extras, aisles}, cleaned by shopping.clean_list
    base_version: int = Field(ge=0)   # the version this device last saw (0: never synced)


MAX_REPORT_MESSAGE = 4000
MAX_REPORT_LOG = 64 * 1024  # bytes
MAX_REPORTS_PER_DAY = 20    # per account
MAX_REPORT_CATEGORY_OTHER = 80


class ReportBody(BaseModel):
    message: str = Field(max_length=MAX_REPORT_MESSAGE)
    # Older apps send no category: they only had "Signaler un problème", so "bug".
    category: Literal["bug", "idea", "other"] = "bug"
    category_other: str = Field(default="", max_length=MAX_REPORT_CATEGORY_OTHER)  # required for "other"
    client: str = Field(default="", max_length=64)
    app_version: str = Field(default="", max_length=64)
    os: str = Field(default="", max_length=300)
    log_tail: str = Field(default="", max_length=MAX_REPORT_LOG)


class ShareRequest(BaseModel):
    can_edit: bool = False
    # may the person make variants of it? None (older apps) = leave as it was; a new share allows it.
    # Editing always allows it.
    can_copy: bool | None = None


# ------------------------------------------------------------------ helpers
def _error(code: int, message: str) -> HTTPException:
    return HTTPException(status_code=code, detail=message)


def clean_recipe(raw: dict, recipe_id: str) -> dict:
    """Normalise a recipe the way the desktop app does, and enforce size limits.

    ``favori`` (per user) and ``images`` (managed by the image endpoints) are
    not stored in the recipe itself.
    """
    tags = raw.get("tags") if isinstance(raw, dict) else None
    if tags is not None and (not isinstance(tags, list) or not all(isinstance(t, str) for t in tags)):
        raise _error(422, "Les étiquettes doivent être une liste de textes.")
    if tags and len(tags) > MAX_ITEMS:
        raise _error(422, "Trop d'étiquettes.")
    try:
        recipe = Recipe.from_dict(raw)
    except (ValueError, TypeError, OverflowError) as exc:  # OverflowError: {"temps": Infinity}
        raise _error(422, "Recette invalide : vérifiez ce qui est écrit dans chaque champ.") from exc
    recipe.id = recipe_id
    data = recipe.to_dict()
    data.pop("favori", None)
    data.pop("images", None)
    try:
        json.dumps(data, ensure_ascii=False).encode()  # half a character ("\ud800") cannot be stored
    except UnicodeEncodeError as exc:
        raise _error(422, BAD_TEXT_MSG) from exc
    if any(abs(data[k]) > MAX_NUMBER for k in ("temps", "temps_cuisson", "pour")):
        raise _error(422, "Valeur numérique trop grande.")
    if len(data["nom"]) > 200:
        raise _error(422, "Le nom de la recette est trop long.")
    if len(data["notes"]) > MAX_NOTES:
        raise _error(422, "Les notes sont trop longues.")
    if len(data["ingredients"]) > MAX_ITEMS or len(data["etapes"]) > MAX_ITEMS:
        raise _error(422, "Trop d'ingrédients ou d'étapes.")
    texts = [data["source"], data["pour_unite"], data["cree_le"], data["modifie_le"], *data["etapes"]]
    texts += [part for i in data["ingredients"] for part in (i["nom"], i["quantité"])]
    if any(len(t) > MAX_TEXT for t in texts):
        raise _error(422, "Un des textes de la recette est trop long.")
    return data


def valid_recipe_id(recipe_id: str) -> bool:
    # the desktop app uses uuid4().hex; also used as a folder name, so stay strict
    return 8 <= len(recipe_id) <= 64 and all(c in "0123456789abcdefABCDEF-" for c in recipe_id)


WEB_DIR = Path(__file__).parent / "web"
WEB_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ttf": "font/ttf",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain; charset=utf-8",
}
WEB_COMMON_HEADERS = {"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"}
# no inline script or style: anything injected into the page cannot run or phone home
WEB_CSP = ("default-src 'self'; img-src 'self' blob: data:; script-src 'self'; style-src 'self'; "
           "font-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; "
           "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
WEB_PAGE_HEADERS = {**WEB_COMMON_HEADERS, "Content-Security-Policy": WEB_CSP, "Cache-Control": "no-cache",
                    "X-Frame-Options": "DENY"}


def too_many_recipes(conn: sqlite3.Connection, user_id: int) -> bool:
    """True when this person's book is full (the server-wide limit plus what an admin added)."""
    return tiers.recipes_used(conn, user_id) >= tiers.recipe_limit(conn, user_id, MAX_RECIPES_PER_USER)


def full_book_message(conn: sqlite3.Connection, user_id: int) -> str:
    limit = tiers.recipe_limit(conn, user_id, MAX_RECIPES_PER_USER)
    return f"Votre livre est plein ({limit} recettes). Demandez plus de place à la personne qui s'occupe de Mamarmiton."


def web_build(root: Path = WEB_DIR) -> str:
    """A short fingerprint of every file of the web app: it changes with each deploy that changes the page.

    Open tabs compare it with the one their page was served with and reload when it differs,
    so nobody keeps running yesterday's code (see web/freshness.js)."""
    digest = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        digest.update(path.relative_to(root).as_posix().encode())
        digest.update(b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


def _web_file(asset_path: str) -> Path | None:
    """The file under web/ for a URL path, or None (unknown, outside web/, or a type we do not serve)."""
    if not asset_path or "\\" in asset_path or "\x00" in asset_path:
        return None
    root = WEB_DIR.resolve()
    path = (root / asset_path).resolve()
    if root not in path.parents or not path.is_file() or path.suffix.lower() not in WEB_TYPES:
        return None
    return path


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    settings.ensure_dirs()
    db.init(settings.db_path)
    limiter = security.LoginLimiter(settings.login_attempts, settings.login_window_s)

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        pool.close()  # the database connections kept between requests

    app = FastAPI(title="Mamarmiton", version=__version__, docs_url=None, redoc_url=None, openapi_url=None,
                  lifespan=lifespan)
    build = web_build()
    app.state.web_build = build
    app.state.settings = settings
    app.state.limiter = limiter
    usage_limiter = usage.BatchLimiter()
    app.state.usage_limiter = usage_limiter
    purge = legal.DailyPurge()  # old problem reports and usage counters, at most once a day
    app.state.purge = purge
    startup_conn = db.connect(settings.db_path)
    try:
        purge(startup_conn)
    finally:
        startup_conn.close()
    # JSON can carry half a character, which fails wherever it is hashed or stored: the request's fault
    @app.exception_handler(UnicodeEncodeError)
    def bad_text(request: Request, exc: UnicodeEncodeError) -> JSONResponse:
        return JSONResponse({"detail": BAD_TEXT_MSG}, status_code=422)

    # FastAPI's default answer repeats what was sent (passwords included): say only what is wrong and where
    @app.exception_handler(RequestValidationError)
    def invalid_request(request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [{"type": e["type"], "loc": [p if isinstance(p, int) else str(p).encode(errors="replace").decode()
                                              for p in e["loc"]], "msg": e["msg"]} for e in exc.errors()]
        return JSONResponse({"detail": errors}, status_code=422)

    # innermost: a 429 still gets the security headers and is counted by the load meter
    app.state.rate_general = ratelimit.TokenBuckets(settings.rate_burst, settings.rate_per_s)
    app.state.rate_heavy = ratelimit.TokenBuckets(settings.heavy_burst, settings.heavy_per_min / 60)
    app.add_middleware(ratelimit.RateLimitMiddleware, general=app.state.rate_general,
                       heavy=app.state.rate_heavy, lookup=ratelimit.AccountLookup(settings.db_path))
    app.add_middleware(BodyLimitMiddleware, settings=settings)
    app.add_middleware(MinVersionMiddleware, settings=settings)
    app.add_middleware(SecurityHeadersMiddleware)

    # -------------------------------------------------------- dependencies
    pool = db.Pool(settings.db_path)
    app.state.db_pool = pool

    def get_db() -> Iterator[sqlite3.Connection]:
        conn = pool.acquire()
        try:
            yield conn
        finally:
            pool.release(conn)

    Conn = Annotated[sqlite3.Connection, Depends(get_db)]

    def current_session(request: Request, conn: Conn) -> sqlite3.Row:
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(401, "Connexion requise.", headers={"WWW-Authenticate": "Bearer"})
        row = conn.execute(
            "SELECT s.token_hash, s.last_used, u.* FROM sessions s JOIN users u ON u.id = s.user_id "
            "WHERE s.token_hash = ?", (security.sha256(token),)).fetchone()
        if row is None:
            raise HTTPException(401, "Session expirée, reconnectez-vous.", headers={"WWW-Authenticate": "Bearer"})
        last_used = datetime.fromisoformat(row["last_used"])
        now = datetime.now(timezone.utc)
        if now - last_used > timedelta(days=settings.token_idle_days):
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (row["token_hash"],))
            raise HTTPException(401, "Session expirée, reconnectez-vous.", headers={"WWW-Authenticate": "Bearer"})
        if now - last_used > timedelta(hours=1):  # do not write on every request
            conn.execute("UPDATE sessions SET last_used = ? WHERE token_hash = ?", (db.now(), row["token_hash"]))
        return row

    Session = Annotated[sqlite3.Row, Depends(current_session)]

    def require_admin(user: Session) -> sqlite3.Row:
        if not user["is_admin"]:
            raise _error(403, "Réservé à l'administrateur.")
        return user

    Admin = Annotated[sqlite3.Row, Depends(require_admin)]

    def client_ip(request: Request) -> str:
        return request.client.host if request.client else "?"

    def access_to(conn: sqlite3.Connection, user_id: int, recipe: sqlite3.Row,
                  include_hidden: bool = False) -> Access | None:
        if recipe["owner_id"] == user_id:
            return "owner"
        if recipe["deleted"]:
            return None
        if not include_hidden and conn.execute("SELECT 1 FROM hidden_recipes WHERE user_id = ? AND recipe_id = ?",
                                               (user_id, recipe["id"])).fetchone():
            return None  # taken off my list: as if it were not shared
        rows = conn.execute(
            "SELECT can_edit FROM recipe_shares WHERE recipe_id = ? AND grantee_id = ? "
            "UNION ALL SELECT can_edit FROM book_shares WHERE owner_id = ? AND grantee_id = ?",
            (recipe["id"], user_id, recipe["owner_id"], user_id)).fetchall()
        if not rows:
            return None
        return "edit" if any(r["can_edit"] for r in rows) else "read"

    def may_copy(conn: sqlite3.Connection, user_id: int, recipe: sqlite3.Row) -> bool:
        """May this person make a variant of the recipe? Owner and editors always; readers if the
        share says so."""
        if recipe["owner_id"] == user_id:
            return True
        return conn.execute(
            "SELECT 1 FROM recipe_shares WHERE recipe_id = ? AND grantee_id = ? AND (can_edit OR can_copy) "
            "UNION ALL SELECT 1 FROM book_shares WHERE owner_id = ? AND grantee_id = ? AND (can_edit OR can_copy)",
            (recipe["id"], user_id, recipe["owner_id"], user_id)).fetchone() is not None

    def load_recipe(conn: sqlite3.Connection, user_id: int, recipe_id: str,
                    need: tuple[Access, ...] = ("owner", "edit", "read"),
                    allow_deleted: bool = False) -> tuple[sqlite3.Row, Access]:
        row = conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
        access = access_to(conn, user_id, row) if row else None
        # a tombstone is only visible to its owner, and only where asked (never a target for photos etc.)
        if row is None or access is None or (row["deleted"] and (access != "owner" or not allow_deleted)):
            raise _error(404, "Recette introuvable.")  # never reveal recipes you cannot see
        if access not in need:
            raise _error(403, "Vous ne pouvez pas modifier cette recette.")
        return row, access

    # recipes the user can see: own, from shared books, shared one by one
    VISIBLE = """
        SELECT r.*, u.username AS owner_name, u.display_name AS owner_display,
            CASE WHEN r.owner_id = :uid THEN 'owner'
                 WHEN EXISTS (SELECT 1 FROM book_shares b WHERE b.owner_id = r.owner_id
                                  AND b.grantee_id = :uid AND b.can_edit)
                   OR EXISTS (SELECT 1 FROM recipe_shares s WHERE s.recipe_id = r.id
                                  AND s.grantee_id = :uid AND s.can_edit) THEN 'edit'
                 ELSE 'read' END AS access,
            CASE WHEN r.owner_id = :uid
                   OR EXISTS (SELECT 1 FROM book_shares b WHERE b.owner_id = r.owner_id
                                  AND b.grantee_id = :uid AND (b.can_edit OR b.can_copy))
                   OR EXISTS (SELECT 1 FROM recipe_shares s WHERE s.recipe_id = r.id
                                  AND s.grantee_id = :uid AND (s.can_edit OR s.can_copy)) THEN 1
                 ELSE 0 END AS can_copy
        FROM recipes r JOIN users u ON u.id = r.owner_id
        -- candidates first, each from an index: mine, the books shared with me, the recipes shared one
        -- by one, changed after :since (0 = all). Without this SQLite reads every recipe on the server
        -- to find one person's few hundred, and a sync with nothing new would still read them all.
        WHERE r.id IN (SELECT id FROM recipes WHERE owner_id = :uid AND seq > :since
                       UNION SELECT o.id FROM book_shares b JOIN recipes o ON o.owner_id = b.owner_id
                             WHERE b.grantee_id = :uid AND o.seq > :since
                       UNION SELECT s.recipe_id FROM recipe_shares s JOIN recipes o ON o.id = s.recipe_id
                             WHERE s.grantee_id = :uid AND o.seq > :since)
          AND ((r.owner_id = :uid AND (r.deleted = 0 OR :tombstones))
           OR (r.deleted = 0 AND (
                EXISTS (SELECT 1 FROM book_shares b WHERE b.owner_id = r.owner_id AND b.grantee_id = :uid)
             OR EXISTS (SELECT 1 FROM recipe_shares s WHERE s.recipe_id = r.id AND s.grantee_id = :uid))
             AND NOT EXISTS (SELECT 1 FROM hidden_recipes x WHERE x.user_id = :uid AND x.recipe_id = r.id)))
    """
    # the ids alone of what VISIBLE gives without tombstones: answered from indexes, no recipe is read
    VISIBLE_IDS = """
        SELECT id FROM recipes WHERE owner_id = :uid AND deleted = 0
        UNION SELECT o.id FROM book_shares b JOIN recipes o ON o.owner_id = b.owner_id
              WHERE b.grantee_id = :uid AND o.deleted = 0
                AND NOT EXISTS (SELECT 1 FROM hidden_recipes x WHERE x.user_id = :uid AND x.recipe_id = o.id)
        UNION SELECT o.id FROM recipe_shares s JOIN recipes o ON o.id = s.recipe_id
              WHERE s.grantee_id = :uid AND o.deleted = 0
                AND NOT EXISTS (SELECT 1 FROM hidden_recipes x WHERE x.user_id = :uid AND x.recipe_id = o.id)
    """
    # VISIBLE changed after :since, as one JSON array of objects (see list_recipes for why). The keys are
    # the columns recipe_out, prefetch and credit_of read; ``data`` stays the stored JSON text.
    CHANGED_JSON = f"""
        SELECT json_group_array(json_object(
            'id', id, 'owner_id', owner_id, 'data', data, 'version', version, 'seq', seq,
            'updated_at', updated_at, 'deleted', deleted, 'author_id', author_id, 'author_name', author_name,
            'variant_of', variant_of, 'variant_of_nom', variant_of_nom, 'owner_name', owner_name,
            'access', access, 'can_copy', can_copy))
        FROM ({VISIBLE}) WHERE seq > :since
    """

    def recipe_out(conn: sqlite3.Connection, row: sqlite3.Row, user_id: int, access: Access,
                   prefetched: tuple[dict, dict] | None = None) -> dict:
        """``prefetched`` = ``prefetch(conn, rows)`` when serializing many recipes (sync): no query per recipe."""
        data = json.loads(row["data"])
        if prefetched is not None:
            pics = prefetched[0].get(row["id"], ())
        else:
            pics = conn.execute("SELECT id, content_type, size FROM images WHERE recipe_id = ? ORDER BY position, "
                                "created_at", (row["id"],)).fetchall()
        owner = row["owner_name"] if "owner_name" in row.keys() else conn.execute(
            "SELECT username FROM users WHERE id = ?", (row["owner_id"],)).fetchone()[0]
        can_copy = bool(row["can_copy"]) if "can_copy" in row.keys() else (
            access in ("owner", "edit") or may_copy(conn, user_id, row))
        return {
            "id": row["id"],
            "recipe": data,
            "version": row["version"],
            "seq": row["seq"],
            "updated_at": row["updated_at"],
            "deleted": bool(row["deleted"]),
            "owner": owner,
            "access": access,
            "can_copy": can_copy,
            "credit": credit_of(conn, row, prefetched[1] if prefetched is not None else None),
            "images": [dict(p) for p in pics],
        }

    def prefetch(conn: sqlite3.Connection, rows: list) -> tuple[dict, dict]:
        """Photos and authors of many recipes in a few queries: ({recipe id: [photo]}, {user id: author}).
        Each query answers one JSON value (see list_recipes)."""
        pics: dict[str, list[dict]] = {}
        authors: dict[int, dict] = {}
        ids = [r["id"] for r in rows]
        author_ids = sorted({r["author_id"] for r in rows if r["author_id"] is not None})
        for start in range(0, len(ids), 500):  # stay far below SQLite's bound-parameter limit
            chunk = ids[start:start + 500]
            found = db.json_value(conn, "SELECT json_group_array(json_array(recipe_id, position, created_at, id, "
                                        "content_type, size)) FROM images WHERE recipe_id IN "
                                        f"({','.join('?' * len(chunk))})", chunk)
            # photo order: position, then created_at (sorted here: an aggregate has no order of its own)
            found.sort(key=lambda p: (p[1], p[2]))
            for recipe_id, _position, _created, image_id, content_type, size in found:
                pics.setdefault(recipe_id, []).append({"id": image_id, "content_type": content_type, "size": size})
        for start in range(0, len(author_ids), 500):
            chunk = author_ids[start:start + 500]
            for a in db.json_value(conn, "SELECT json_group_array(json_object('id', id, 'username', username, "
                                         "'display_name', display_name)) FROM users WHERE id IN "
                                         f"({','.join('?' * len(chunk))})", chunk):
                authors[a["id"]] = a
        return pics, authors

    def credit_of(conn: sqlite3.Connection, row: sqlite3.Row, authors: dict | None = None) -> dict:
        """Who wrote the recipe (and which recipe it is a variant of). Never editable by clients.
        ``authors``: {user id: row} already read by prefetch."""
        if row["author_id"] is None:
            author = None
        elif authors is not None:
            author = authors.get(row["author_id"])
        else:
            author = conn.execute("SELECT username, display_name FROM users WHERE id = ?",
                                  (row["author_id"],)).fetchone()
        return {
            "author": author["username"] if author else None,  # None: the author's account is gone
            "author_name": (author["display_name"] if author else "") or row["author_name"],
            "variant_of": row["variant_of"],
            "variant_of_nom": row["variant_of_nom"],
        }

    def credit_for_new(conn: sqlite3.Connection, user: sqlite3.Row, variant_of: str | None) -> tuple:
        """(author_id, author_name, variant_of, variant_of_nom) for a recipe being created by ``user``.

        A variant keeps the author of its source; only someone allowed to make variants may create one.
        A source deleted meanwhile still passes its credit on (its tombstone keeps it): a grantee who had
        copy rights may have made the variant offline, before the owner deleted the original. The shares are
        gone once it is deleted, so this cannot be re-checked here -- see credit_of for the id-leak mitigation.
        """
        if variant_of is None:
            return user["id"], user["display_name"], None, ""
        source = conn.execute("SELECT * FROM recipes WHERE id = ?", (variant_of,)).fetchone() \
            if valid_recipe_id(variant_of) else None
        if source is None:
            raise _error(404, "La recette d'origine de cette variante est introuvable.")
        if not source["deleted"]:
            if access_to(conn, user["id"], source, include_hidden=True) is None:
                raise _error(404, "La recette d'origine de cette variante est introuvable.")
            if not may_copy(conn, user["id"], source):
                raise _error(403, NO_VARIANT_MSG)
        nom = json.loads(source["data"]).get("nom", "") if not source["deleted"] else ""
        return source["author_id"], source["author_name"], source["id"], str(nom)[:200]

    def insert_recipe(conn: sqlite3.Connection, recipe_id: str, owner_id: int, data: dict, version: int,
                      credit: tuple) -> None:
        conn.execute("INSERT OR REPLACE INTO recipes (id, owner_id, data, version, seq, updated_at, deleted, "
                     "author_id, author_name, variant_of, variant_of_nom) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
                     (recipe_id, owner_id, json.dumps(data, ensure_ascii=False), version, db.next_seq(conn),
                      db.now(), *credit))

    def bump(conn: sqlite3.Connection, where: str, params: tuple) -> None:
        """Mark recipes as changed so devices pick them up on their next sync."""
        conn.execute(f"UPDATE recipes SET seq = ?, updated_at = ? WHERE {where}", (db.next_seq(conn), db.now(), *params))

    def user_by_name(conn: sqlite3.Connection, username: str) -> sqlite3.Row:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (security.normalize_username(username),)).fetchone()
        if row is None:
            raise _error(404, "Utilisateur introuvable.")
        return row

    def public_user(row: sqlite3.Row) -> dict:
        return {"username": row["username"], "display_name": row["display_name"]}

    # ------------------------------------------------------------ web page
    # The recipe book as a web page: static files, no build step. They live
    # under /app so they can never collide with an API route.
    @app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
    def web_index() -> Response:
        # the page carries the build it belongs to; its scripts compare it with GET /version
        html = (WEB_DIR / "index.html").read_text(encoding="utf-8").replace("__BUILD__", build)
        return Response(html, media_type="text/html; charset=utf-8", headers=WEB_PAGE_HEADERS)

    # path -> (file, mtime_ns, size, bytes, etag). The app is ~50 small files opened on every visit:
    # reading them from memory skips the path resolution and file streaming each time, and the
    # ETag lets a browser that already has a file get a bodiless 304 instead (they are "no-cache",
    # so every visit asks). A changed file (mtime/size) is read again.
    asset_cache: dict[str, tuple[Path, int, int, bytes, str]] = {}
    legal_dir = legal.LEGAL_DIR.resolve()

    def web_asset_content(asset_path: str) -> tuple[Path, bytes, str] | None:
        cached = asset_cache.get(asset_path)
        if cached is not None:
            path, mtime, size, body, etag = cached
            try:
                st = path.stat()
            except OSError:
                st = None
            if st is not None and st.st_mtime_ns == mtime and st.st_size == size:
                return path, body, etag
            asset_cache.pop(asset_path, None)
        path = _web_file(asset_path)
        if path is None:
            return None
        st = path.stat()
        body = path.read_bytes()
        etag = '"' + hashlib.sha256(body).hexdigest()[:20] + '"'
        if len(asset_cache) < 500:  # only real files under web/ get here; bounded anyway
            asset_cache[asset_path] = (path, st.st_mtime_ns, st.st_size, body, etag)
        return path, body, etag

    @app.api_route("/app/{asset_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def web_asset(asset_path: str, request: Request) -> Response:
        if asset_path == "sw.js":
            # the service worker lives under /app but controls the whole site (photos are under /recipes);
            # the release number and the build in it make every deploy replace the old shell cache
            code = (WEB_DIR / "sw.js").read_text(encoding="utf-8").replace("__VERSION__", f"{__version__}+{build}")
            return Response(code, media_type=WEB_TYPES[".js"], headers={
                **WEB_COMMON_HEADERS, "Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})
        found = web_asset_content(asset_path)
        # the legal pages are served filled in at /cgu etc., never as their raw template
        if found is None or (found[0].parent == legal_dir and found[0].suffix.lower() == ".html"):
            raise _error(404, "Page introuvable.")
        path, body, etag = found
        # code and pages are re-checked on every visit so updates reach phones;
        # fonts and icons never change under the same name
        static = path.suffix.lower() in (".woff2", ".ttf", ".png")
        headers = {**WEB_COMMON_HEADERS, "ETag": etag,
                   "Cache-Control": "public, max-age=604800" if static else "no-cache"}
        if etag in {t.strip() for t in request.headers.get("if-none-match", "").split(",")}:
            return Response(status_code=304, headers=headers)
        return Response(body, media_type=WEB_TYPES[path.suffix.lower()], headers=headers)

    @app.api_route("/admin", methods=["GET", "HEAD"], include_in_schema=False)
    def admin_page() -> FileResponse:
        # the page itself is public (it is only a login form + code); every number comes from /admin/api
        return FileResponse(WEB_DIR / "admin" / "index.html", media_type="text/html; charset=utf-8",
                            headers={**WEB_PAGE_HEADERS, "X-Robots-Tag": "noindex, nofollow"})

    admin.register(app, settings, limiter, Conn, Admin, client_ip)

    # the legal pages: plain documents, readable without an account (linked from the login screen)
    def legal_page(name: str):
        def page() -> Response:
            html = legal.render(name, settings)
            if html is None:
                raise _error(404, "Page introuvable.")
            return Response(html, media_type="text/html; charset=utf-8", headers=WEB_PAGE_HEADERS)
        page.__name__ = f"legal_{name.replace('-', '_')}"
        return page

    for name in legal.LEGAL_PAGES:
        app.add_api_route(f"/{name}", legal_page(name), methods=["GET", "HEAD"], include_in_schema=False)

    # --------------------------------------------------------------- misc
    @app.get("/health")
    def health() -> dict:
        return {"ok": True, "version": __version__}

    @app.get("/version")
    def version() -> dict:
        return {"server": __version__, "min_desktop": settings.min_desktop_version or None, "web": build}

    # --------------------------------------------------------------- auth
    MAX_SESSIONS = 30  # devices one account stays signed in on; the least recently used go first

    def throttle(ip: str, key: str, message: str = "Trop d'essais. Réessayez plus tard.") -> None:
        """429 while this (address, key) is locked out after too many wrong tries."""
        wait = limiter.retry_after(ip, key)
        if wait:
            raise HTTPException(429, message, headers={"Retry-After": str(wait)})

    def _open_session(conn: sqlite3.Connection, user_id: int, device: str) -> str:
        token = security.new_token()
        now = db.now()
        cutoff = (datetime.now(timezone.utc) - timedelta(days=settings.token_idle_days)).isoformat(timespec="microseconds")
        conn.execute("DELETE FROM sessions WHERE last_used < ?", (cutoff,))  # tokens nobody will use again
        purge(conn)
        # every login adds a row: keep one account from piling up thousands of them
        conn.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (SELECT token_hash FROM sessions "
                     "WHERE user_id = ? ORDER BY last_used DESC LIMIT ?)", (user_id, user_id, MAX_SESSIONS - 1))
        conn.execute("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)",
                     (security.sha256(token), user_id, device.strip()[:100], now, now))
        return token

    def signed_in(token: str, user: sqlite3.Row) -> dict:
        """The answer to a login, sign-up or password reset."""
        return {"token": token, "user": {"username": user["username"], "display_name": user["display_name"],
                                         "is_admin": bool(user["is_admin"]), **terms_of(user["terms_version"])}}

    @app.post("/auth/register", status_code=201)
    def register(body: Registration, request: Request, conn: Conn) -> dict:
        ip = client_ip(request)
        # invite guessing has its own key, and counts toward the per-IP login limit too
        throttle(ip, INVITE_KEY)
        username = security.normalize_username(body.username)
        if not security.valid_username(username):
            raise _error(422, "Nom d'utilisateur : 2 à 32 lettres minuscules, chiffres, point, tiret ou souligné.")
        problem = security.password_problem(body.password, username)
        if problem:
            raise _error(422, problem)
        if not body.accept_terms:
            raise _error(422, TERMS_REQUIRED_MSG)
        display_name = security.clean_display_name(body.display_name) or username
        code_hash = security.sha256(security.normalize_invite(body.invite))
        valid_invite = "SELECT * FROM invites WHERE code_hash = ? AND used_by IS NULL AND expires_at > ?"
        # a wrong code is refused before the (deliberately slow) password hash: guessing costs us nothing
        if conn.execute(valid_invite, (code_hash, db.now())).fetchone() is None:
            limiter.failed(ip, INVITE_KEY)
            raise _error(403, "Code d'invitation invalide ou expiré.")
        password_hash = security.hash_password(body.password)
        with db.transaction(conn):
            invite = conn.execute(valid_invite, (code_hash, db.now())).fetchone()
            if invite is None:  # used by someone else in the meantime
                raise _error(403, "Code d'invitation invalide ou expiré.")
            if conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone():
                raise _error(409, "Ce nom d'utilisateur est déjà pris.")
            if security.display_name_taken(display_name, conn.execute("SELECT username, display_name FROM users")):
                raise _error(409, NAME_TAKEN_MSG)
            user_id = conn.execute(
                "INSERT INTO users (username, display_name, password_hash, is_admin, created_at, tier, "
                "terms_version, terms_accepted_at) VALUES (?, ?, ?, 0, ?, ?, ?, ?)",
                (username, display_name, password_hash, db.now(),
                 invite["tier"] if invite["tier"] in tiers.TIERS else tiers.DEFAULT_TIER,
                 legal.TERMS_VERSION, db.now())).lastrowid
            conn.execute("UPDATE invites SET used_by = ? WHERE code_hash = ?", (user_id, code_hash))
            token = _open_session(conn, user_id, body.device)
            return signed_in(token, conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone())

    @app.post("/auth/login")
    def login(body: Credentials, request: Request, conn: Conn) -> dict:
        ip = client_ip(request)
        username = security.normalize_username(body.username)
        throttle(ip, username, "Trop d'essais. Réessayez dans quelques minutes.")
        user = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        if not security.verify_password(user["password_hash"] if user else None, body.password):
            limiter.failed(ip, username)
            raise _error(401, "Nom d'utilisateur ou mot de passe incorrect.")
        limiter.succeeded(ip, username)
        if security.needs_rehash(user["password_hash"]):
            conn.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                         (security.hash_password(body.password), user["id"]))
        return signed_in(_open_session(conn, user["id"], body.device), user)

    # ------------------------------------------------ password reset links (made in /admin)
    RESET_GONE = ("Ce lien n'est plus valable : il a déjà servi, a expiré ou a été remplacé. "
                  "Demandez-en un nouveau à la personne qui gère le carnet.")

    def reset_row(conn: sqlite3.Connection, token: str, ip: str) -> sqlite3.Row:
        """The account a reset link is for. Unknown links count as guesses (POST: the token stays out of logs)."""
        throttle(ip, RESET_KEY)
        row = conn.execute("SELECT u.*, r.expires_at AS reset_expires FROM password_resets r "
                           "JOIN users u ON u.id = r.user_id WHERE r.token_hash = ?",
                           (security.sha256(token),)).fetchone()
        if row is None:
            limiter.failed(ip, RESET_KEY)
            raise _error(404, RESET_GONE)
        return row

    @app.post("/auth/reset/check")
    def reset_check(body: ResetCheck, request: Request, conn: Conn) -> dict:
        """Whom a reset link is for, to greet them by name before they choose a password."""
        conn.execute("DELETE FROM password_resets WHERE expires_at <= ?", (db.now(),))
        row = reset_row(conn, body.token, client_ip(request))
        return {"username": row["username"], "display_name": row["display_name"], "expires_at": row["reset_expires"]}

    @app.post("/auth/reset")
    def reset_password(body: PasswordReset, request: Request, conn: Conn) -> dict:
        """Choose a new password with a one-time link. Signs out every device, then signs this one in."""
        ip = client_ip(request)
        # outside the transaction below, which a refused link rolls back
        conn.execute("DELETE FROM password_resets WHERE expires_at <= ?", (db.now(),))
        with db.transaction(conn):
            user = reset_row(conn, body.token, ip)
            problem = security.password_problem(body.password, user["username"])
            if problem:
                raise _error(422, problem)  # the link stays valid: they can try another password
            conn.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                         (security.hash_password(body.password), user["id"]))
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))
            conn.execute("DELETE FROM password_resets WHERE user_id = ?", (user["id"],))
            token = _open_session(conn, user["id"], body.device)
        limiter.clear_user(user["username"])  # a lock-out from forgotten-password guesses ends here
        return signed_in(token, user)

    @app.post("/auth/logout", status_code=204)
    def logout(session: Session, conn: Conn) -> Response:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (session["token_hash"],))
        return Response(status_code=204)

    def terms_of(accepted: str | None) -> dict:
        """What the web app needs to know whether to ask the person to accept the current terms."""
        return {"terms_version": accepted, "terms_current": legal.TERMS_VERSION}

    @app.get("/me")
    def me(user: Session, conn: Conn) -> dict:
        return {"username": user["username"], "display_name": user["display_name"], "is_admin": bool(user["is_admin"]),
                **tiers.summary(conn, user["id"]), **tiers.space(conn, user["id"], settings.max_storage_mb, MAX_RECIPES_PER_USER),
                **terms_of(user["terms_version"])}

    @app.get("/me/stats")
    def my_stats(user: Session, conn: Conn) -> dict:
        """My personal statistics: recipes in my book, times cooked per recipe, time spent cooking.
        The last days are sent raw so the device cuts "today" and "this week" in its own timezone."""
        return stats.personal(conn, user["id"])

    @app.post("/me/terms")
    def accept_terms(body: TermsAcceptance, user: Session, conn: Conn) -> dict:
        """The person accepted the conditions of use and privacy policy they were shown."""
        if body.version != legal.TERMS_VERSION:
            # the page they read is not the current one: show them the new one first
            raise _error(409, "Les conditions ont changé entre-temps. Rechargez la page pour lire la nouvelle version.")
        conn.execute("UPDATE users SET terms_version = ?, terms_accepted_at = ? WHERE id = ?",
                     (legal.TERMS_VERSION, db.now(), user["id"]))
        return terms_of(legal.TERMS_VERSION)

    def confirm_own_password(request: Request, user: sqlite3.Row, password: str, message: str) -> None:
        """A stolen token must not allow guessing the account's password fast: limited like a login."""
        ip, key = client_ip(request), "pw:" + user["username"]
        throttle(ip, key)
        if not security.verify_password(user["password_hash"], password):
            limiter.failed(ip, key)
            raise _error(403, message)

    @app.post("/me/delete")
    def delete_me(body: AccountDeletion, request: Request, user: Session, conn: Conn) -> dict:
        """"Supprimer mon compte": the account with its recipes, photos, shares and everything else.
        Asks for the password again (same limit as a password change). Cannot be undone."""
        confirm_own_password(request, user, body.password, "Mot de passe incorrect.")
        try:
            removed = accounts.delete_account(conn, settings, user["id"])
        except accounts.LastAdmin:
            raise _error(409, "Vous êtes la seule personne qui administre ce serveur : donnez d'abord ce rôle à "
                              "quelqu'un d'autre depuis la page d'administration.") from None
        limiter.clear_user(user["username"])
        log.info("Compte supprimé par son titulaire (%d recettes, %d photos)", removed["recipes"], removed["photos"])
        return removed

    @app.post("/me/password", status_code=204)
    def change_password(body: PasswordChange, request: Request, user: Session, conn: Conn) -> Response:
        confirm_own_password(request, user, body.old_password, "L'ancien mot de passe est incorrect.")
        problem = security.password_problem(body.new_password, user["username"])
        if problem:
            raise _error(422, problem)
        with db.transaction(conn):
            conn.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                         (security.hash_password(body.new_password), user["id"]))
            # sign out every other device; a reset link made earlier must not undo this change
            conn.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?",
                         (user["id"], user["token_hash"]))
            conn.execute("DELETE FROM password_resets WHERE user_id = ?", (user["id"],))
        return Response(status_code=204)

    @app.get("/users")
    def list_users(user: Session, conn: Conn) -> list[dict]:
        """Everyone on this (invite-only) server, to pick whom to share with."""
        rows = conn.execute("SELECT username, display_name FROM users WHERE id != ? ORDER BY display_name",
                            (user["id"],)).fetchall()
        return [public_user(r) for r in rows]

    # ------------------------------------------------------------- invites
    @app.post("/invites", status_code=201)
    def create_invite(body: InviteRequest, admin: Admin, conn: Conn) -> dict:
        code = security.new_invite_code()
        expires = datetime.now(timezone.utc) + timedelta(days=settings.invite_days)
        conn.execute("INSERT INTO invites (code_hash, created_by, note, created_at, expires_at, tier) "
                     "VALUES (?, ?, ?, ?, ?, ?)",
                     (security.sha256(code), admin["id"], body.note.strip(), db.now(),
                      expires.isoformat(timespec="microseconds"), body.tier))
        return {"code": code, "link": security.invite_link(settings.site_url, code), "expires_at": expires.isoformat(timespec="seconds"),
                "note": body.note.strip(), "tier": body.tier}

    # ------------------------------------------------------------- recipes
    @app.get("/recipes")
    def list_recipes(user: Session, conn: Conn, since: Annotated[int, Query(ge=0, le=2**62)] = 0) -> dict:
        uid = user["id"]
        conn.execute("BEGIN")  # one consistent snapshot for everything below
        try:
            seq = db.current_seq(conn)
            # each list comes back as ONE JSON value built by SQLite: Python's sqlite3 lets go of the
            # interpreter lock for every row it steps through, and under load each row then waits for
            # it again behind the other requests (450 rows: ~40 ms of waiting for 0.2 ms of work)
            changed = db.json_value(conn, CHANGED_JSON, {"uid": uid, "tombstones": 1 if since else 0,
                                                         "since": since})
            changed.sort(key=lambda r: (r["seq"], r["id"]))  # sharing a book gives all its recipes one seq
            visible = db.json_value(conn, f"SELECT json_group_array(id) FROM ({VISIBLE_IDS})", {"uid": uid})
            favorites = db.json_value(conn, "SELECT json_group_array(recipe_id) FROM favorites WHERE user_id = ?",
                                      (uid,))
            cooked = cook_counts(conn, uid)
            known = prefetch(conn, changed)
            recipes = [recipe_out(conn, r, uid, r["access"], known) for r in changed]
        finally:
            conn.execute("COMMIT")
        return {
            "seq": seq,  # pass this as ?since= next time
            "recipes": recipes,
            "visible_ids": visible,
            "favorites": favorites,
            "cooked": cooked,  # {recipe_id: {count, last}}: how often I finished it in kitchen mode
        }

    @app.get("/recipes/{recipe_id}")
    def get_recipe(recipe_id: str, user: Session, conn: Conn) -> dict:
        row, access = load_recipe(conn, user["id"], recipe_id, allow_deleted=True)
        return recipe_out(conn, row, user["id"], access)

    @app.put("/recipes/{recipe_id}")
    def put_recipe(recipe_id: str, body: RecipeWrite, user: Session, conn: Conn) -> dict:
        """Create (base_version omitted) or update (base_version = the version you edited)."""
        if not valid_recipe_id(recipe_id):
            raise _error(422, "Identifiant de recette invalide.")
        data = clean_recipe(body.recipe, recipe_id)
        uid = user["id"]
        with db.transaction(conn):
            row = conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
            if row is None or (row["deleted"] and row["owner_id"] == uid):
                if body.base_version is not None and row is None:
                    raise _error(404, "Recette introuvable (supprimée ?).")
                if too_many_recipes(conn, uid):  # new, or a deleted one coming back: both take a place
                    raise _error(409, full_book_message(conn, uid))
                version = (row["version"] + 1) if row else 1
                if row is not None and body.variant_of is None:
                    # a deleted recipe of mine coming back (undo): it keeps its credit
                    credit = (row["author_id"], row["author_name"], row["variant_of"], row["variant_of_nom"])
                else:
                    credit = credit_for_new(conn, user, body.variant_of)
                insert_recipe(conn, recipe_id, uid, data, version, credit)
                access: Access = "owner"
            else:
                access = access_to(conn, uid, row)
                if access is None or row["deleted"]:
                    raise _error(404, "Recette introuvable.")
                if access == "read":
                    raise _error(403, "Vous ne pouvez pas modifier cette recette.")
                if body.base_version is None:
                    raise _error(409, "Cette recette existe déjà.")
                if body.base_version != row["version"]:
                    # someone else saved in between: the client shows both and lets the user choose
                    raise HTTPException(409, {"message": "La recette a été modifiée entre-temps.",
                                              "current": recipe_out(conn, row, uid, access)})
                conn.execute("UPDATE recipes SET data = ?, version = version + 1, seq = ?, updated_at = ? "
                             "WHERE id = ?", (json.dumps(data, ensure_ascii=False), db.next_seq(conn), db.now(),
                                              recipe_id))
            row = conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
            return recipe_out(conn, row, uid, access)

    @app.post("/recipes/{recipe_id}/variant", status_code=201)
    def make_variant(recipe_id: str, user: Session, conn: Conn) -> dict:
        """Copy a recipe into my book as "<nom> (variante)", photos included. The copy keeps the
        original author's credit. Refused when the share does not allow variants."""
        uid = user["id"]
        new_id = secrets.token_hex(16)
        with db.transaction(conn):
            source, _ = load_recipe(conn, uid, recipe_id)
            if too_many_recipes(conn, uid):
                raise _error(409, full_book_message(conn, uid))
            data = json.loads(source["data"])
            data.update(id=new_id, nom=f"{data.get('nom', '')} (variante)"[:200],
                        cree_le=datetime.now().isoformat(timespec="seconds"), modifie_le="")
            insert_recipe(conn, new_id, uid, clean_recipe(data, new_id), 1, credit_for_new(conn, user, recipe_id))
            pics = conn.execute("SELECT * FROM images WHERE recipe_id = ? ORDER BY position, created_at",
                                (recipe_id,)).fetchall()
            if pics and tiers.storage_used(conn, uid) + sum(p["size"] for p in pics) > \
                    tiers.storage_limit(conn, uid, settings.max_storage_mb):
                raise _error(413, "Espace de stockage plein : pas assez de place pour copier les photos de cette recette.")
            folder = settings.images_dir / new_id
            try:
                for n, pic in enumerate(pics):
                    src = settings.images_dir / recipe_id / pic["filename"]
                    if not src.is_file():
                        continue
                    image_id = secrets.token_hex(16)
                    filename = f"{image_id}{Path(pic['filename']).suffix}"
                    folder.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(src, folder / filename)
                    conn.execute("INSERT INTO images VALUES (?, ?, ?, ?, ?, ?, ?)",
                                 (image_id, new_id, filename, pic["content_type"], pic["size"], n, db.now()))
            except BaseException:
                shutil.rmtree(folder, ignore_errors=True)  # the transaction rolls back: no orphan files
                raise
            row = conn.execute("SELECT * FROM recipes WHERE id = ?", (new_id,)).fetchone()
            return recipe_out(conn, row, uid, "owner")

    @app.delete("/recipes/{recipe_id}", status_code=204)
    def delete_recipe(recipe_id: str, user: Session, conn: Conn) -> Response:
        with db.transaction(conn):
            row, _ = load_recipe(conn, user["id"], recipe_id, need=("owner",), allow_deleted=True)
            if row["deleted"]:
                return Response(status_code=204)
            files = conn.execute("SELECT filename FROM images WHERE recipe_id = ?", (recipe_id,)).fetchall()
            for table in ("images", "favorites", "recipe_shares", "hidden_recipes", "cooks"):
                conn.execute(f"DELETE FROM {table} WHERE recipe_id = ?", (recipe_id,))
            conn.execute("UPDATE recipes SET data = '{}', deleted = 1, version = version + 1, seq = ?, updated_at = ? "
                         "WHERE id = ?", (db.next_seq(conn), db.now(), recipe_id))
        folder = settings.images_dir / recipe_id
        for f in files:
            (folder / f["filename"]).unlink(missing_ok=True)
        try:
            folder.rmdir()
        except OSError:
            pass
        return Response(status_code=204)

    @app.put("/recipes/{recipe_id}/favorite", status_code=204)
    def add_favorite(recipe_id: str, user: Session, conn: Conn) -> Response:
        load_recipe(conn, user["id"], recipe_id)
        conn.execute("INSERT OR IGNORE INTO favorites VALUES (?, ?)", (user["id"], recipe_id))
        return Response(status_code=204)

    @app.delete("/recipes/{recipe_id}/favorite", status_code=204)
    def remove_favorite(recipe_id: str, user: Session, conn: Conn) -> Response:
        conn.execute("DELETE FROM favorites WHERE user_id = ? AND recipe_id = ?", (user["id"], recipe_id))
        return Response(status_code=204)

    # --------------------------------------------------------------- cooks
    def cook_counts(conn: sqlite3.Connection, uid: int, recipe_id: str | None = None) -> dict:
        where, args = ("AND recipe_id = ?", (uid, recipe_id)) if recipe_id else ("", (uid,))
        rows = db.json_value(conn, "SELECT json_group_array(json_array(recipe_id, n, last)) FROM (SELECT recipe_id, "
                                   "COUNT(*) AS n, MAX(cooked_at) AS last FROM cooks "
                                   f"WHERE user_id = ? {where} GROUP BY recipe_id)", args)
        return {recipe_id: {"count": n, "last": last} for recipe_id, n, last in rows}

    def one_count(conn: sqlite3.Connection, uid: int, recipe_id: str) -> dict:
        return cook_counts(conn, uid, recipe_id).get(recipe_id, {"count": 0, "last": None})

    @app.put("/recipes/{recipe_id}/cooks/{cook_id}")
    def add_cook(recipe_id: str, cook_id: str, user: Session, conn: Conn, body: CookWrite | None = None) -> dict:
        """I finished this recipe in kitchen mode. ``cook_id`` is made by the device, so sending
        the same one again (retry, offline replay) still counts once. The optional body carries the
        time spent (``duration_s``, clamped to 6 h so a tab left open overnight does not inflate the
        statistics). Returns my new count."""
        if not valid_recipe_id(cook_id):
            raise _error(422, "Identifiant invalide.")
        with db.transaction(conn):
            load_recipe(conn, user["id"], recipe_id)
            seconds = None if body is None or body.duration_s is None else min(body.duration_s, stats.MAX_COOK_S)
            conn.execute("INSERT OR IGNORE INTO cooks (id, user_id, recipe_id, cooked_at, duration_s) VALUES (?, ?, ?, ?, ?)",
                         (cook_id, user["id"], recipe_id, db.now(), seconds))
            return one_count(conn, user["id"], recipe_id)

    @app.delete("/recipes/{recipe_id}/cooks/{cook_id}")
    def remove_cook(recipe_id: str, cook_id: str, user: Session, conn: Conn) -> dict:
        """Undo one (the "Annuler" right after finishing). Unknown ids are fine: nothing to undo."""
        with db.transaction(conn):
            conn.execute("DELETE FROM cooks WHERE id = ? AND user_id = ? AND recipe_id = ?",
                         (cook_id, user["id"], recipe_id))
            return one_count(conn, user["id"], recipe_id)

    # -------------------------------------------------------------- images
    @app.post("/recipes/{recipe_id}/images", status_code=201)
    def upload_image(recipe_id: str, user: Session, conn: Conn, file: UploadFile = File(...)) -> dict:
        load_recipe(conn, user["id"], recipe_id, need=("owner", "edit"))
        limit = settings.max_image_mb * 1024 * 1024
        raw = file.file.read(limit + 1)
        if len(raw) > limit:
            raise _error(413, f"Photo trop lourde (maximum {settings.max_image_mb} Mo).")
        try:
            data, ext, content_type = images.process(raw)
        except images.BadImage as exc:
            raise _error(415, str(exc)) from exc
        image_id = secrets.token_hex(16)
        folder = settings.images_dir / recipe_id
        folder.mkdir(parents=True, exist_ok=True)
        filename = f"{image_id}.{ext}"
        with db.transaction(conn):
            recipe, _ = load_recipe(conn, user["id"], recipe_id, need=("owner", "edit"))  # deleted / unshared meanwhile?
            count = conn.execute("SELECT COUNT(*) FROM images WHERE recipe_id = ?", (recipe_id,)).fetchone()[0]
            if count >= settings.max_images_per_recipe:
                raise _error(409, f"Maximum {settings.max_images_per_recipe} photos par recette.")
            # photos count against the book they land in: an editor fills the owner's space, not their own
            quota = tiers.storage_limit(conn, recipe["owner_id"], settings.max_storage_mb)
            if tiers.storage_used(conn, recipe["owner_id"]) + len(data) > quota:
                raise _error(413, f"Espace de stockage plein ({quota // tiers.MB} Mo). Supprimez des photos.")
            tmp = folder / f".{filename}.tmp"
            tmp.write_bytes(data)
            tmp.replace(folder / filename)
            conn.execute("INSERT INTO images VALUES (?, ?, ?, ?, ?, ?, ?)",
                         (image_id, recipe_id, filename, content_type, len(data), count, db.now()))
            bump(conn, "id = ?", (recipe_id,))
        return {"id": image_id, "content_type": content_type, "size": len(data)}

    def _image_row(conn: sqlite3.Connection, recipe_id: str, image_id: str) -> sqlite3.Row:
        row = conn.execute("SELECT * FROM images WHERE id = ? AND recipe_id = ?", (image_id, recipe_id)).fetchone()
        if row is None:
            raise _error(404, "Photo introuvable.")
        return row

    @app.get("/recipes/{recipe_id}/images/{image_id}")
    def get_image(recipe_id: str, image_id: str, user: Session, conn: Conn) -> FileResponse:
        load_recipe(conn, user["id"], recipe_id)
        row = _image_row(conn, recipe_id, image_id)
        path: Path = settings.images_dir / recipe_id / row["filename"]
        if not path.is_file():
            raise _error(404, "Photo introuvable.")
        return FileResponse(path, media_type=row["content_type"],
                            headers={"Cache-Control": "private, max-age=31536000, immutable"})

    @app.delete("/recipes/{recipe_id}/images/{image_id}", status_code=204)
    def delete_image(recipe_id: str, image_id: str, user: Session, conn: Conn) -> Response:
        with db.transaction(conn):
            load_recipe(conn, user["id"], recipe_id, need=("owner", "edit"))
            row = _image_row(conn, recipe_id, image_id)
            conn.execute("DELETE FROM images WHERE id = ?", (image_id,))
            bump(conn, "id = ?", (recipe_id,))
        (settings.images_dir / recipe_id / row["filename"]).unlink(missing_ok=True)
        return Response(status_code=204)

    # ------------------------------------------------------- backup export / import
    @app.get("/export")
    def export_backup(user: Session, conn: Conn) -> FileResponse:
        """My own recipes and their photos as one zip (layout in portable.py), built in a temp file."""
        uid = user["id"]
        favorites = {r[0] for r in conn.execute("SELECT recipe_id FROM favorites WHERE user_id = ?", (uid,))}
        rows = conn.execute("SELECT id, data FROM recipes WHERE owner_id = ? AND deleted = 0 ORDER BY seq",
                            (uid,)).fetchall()
        tmp = tempfile.NamedTemporaryFile(prefix=".export-", suffix=".zip", dir=settings.data_dir, delete=False)
        path = Path(tmp.name)
        try:
            recipes = []
            with tmp, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as archive:
                for row in rows:
                    data = json.loads(row["data"])
                    names = []
                    pics = conn.execute("SELECT filename FROM images WHERE recipe_id = ? ORDER BY position, created_at",
                                        (row["id"],)).fetchall()
                    for pic in pics:
                        source = settings.images_dir / row["id"] / pic["filename"]
                        if source.is_file():
                            archive.write(source, f"images/{row['id']}/{pic['filename']}", zipfile.ZIP_STORED)
                            names.append(pic["filename"])
                    recipes.append({**data, "id": row["id"], "favori": row["id"] in favorites, "images": names})
                archive.writestr("recettes.json", json.dumps(recipes, ensure_ascii=False, indent=1))
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return FileResponse(path, media_type="application/zip",
                            filename=f"mamarmiton-sauvegarde-{datetime.now():%Y-%m-%d}.zip",
                            background=BackgroundTask(path.unlink, missing_ok=True))

    @app.post("/import/backup")
    def import_backup(user: Session, conn: Conn, file: UploadFile = File(...)) -> dict:
        """Add the recipes of a backup (our zip, a desktop recette.json, or a zipped desktop folder) to my book.

        A recipe I already own is skipped; one whose id belongs to someone else gets a new id.
        All recipes go in one transaction; photos go through the same checks as uploads."""
        source = file.file
        archive = None
        try:
            if zipfile.is_zipfile(source):
                archive = portable.BackupZip(source, max_file=settings.max_image_mb * 1024 * 1024)
                raw, prefix = archive.locate()
            else:
                source.seek(0)
                raw, prefix = source.read(portable.MAX_JSON_BYTES + 1), ""
                if len(raw) > portable.MAX_JSON_BYTES:
                    raise portable.BadBackup("Ce fichier est trop gros pour être une liste de recettes.")
            items = portable.decode_recipes(raw)
            del raw
            return _import_items(conn, user, items, archive, prefix)
        except portable.BadBackup as exc:
            raise _error(422, str(exc)) from exc
        finally:
            if archive:
                archive.close()

    def _import_items(conn: sqlite3.Connection, user: sqlite3.Row, items: list, archive, prefix: str) -> dict:
        uid = user["id"]
        added = skipped = invalid = photos = 0
        written: list[Path] = []
        try:
            with db.transaction(conn):
                max_recipes = tiers.recipe_limit(conn, uid, MAX_RECIPES_PER_USER)
                if len(items) > 2 * max_recipes:
                    raise _error(413, "Cette sauvegarde contient trop de recettes.")
                count = tiers.recipes_used(conn, uid)
                used = tiers.storage_used(conn, uid)
                quota = tiers.storage_limit(conn, uid, settings.max_storage_mb)
                seen: set[str] = set()
                for item in items:
                    try:
                        parsed = Recipe.from_dict(item)
                        old_id = parsed.id
                        new_id = old_id if valid_recipe_id(old_id) else secrets.token_hex(16)
                        data = clean_recipe(item, new_id)
                    except (HTTPException, ValueError, TypeError, OverflowError):
                        invalid += 1
                        continue
                    row = conn.execute("SELECT owner_id, deleted, version, author_id, author_name, variant_of, "
                                       "variant_of_nom FROM recipes WHERE id = ?", (new_id,)).fetchone()
                    if new_id in seen or (row and row["owner_id"] == uid and not row["deleted"]):
                        skipped += 1  # already there (or twice in the file): never duplicate
                        continue
                    seen.add(new_id)  # the id the file gave it, even if it gets a new one below
                    if row and row["owner_id"] == uid:  # one I deleted: it comes back, keeping its credit
                        version = row["version"] + 1
                        credit = (row["author_id"], row["author_name"], row["variant_of"], row["variant_of_nom"])
                    else:
                        if row:  # someone else's id: this copy is a new recipe
                            new_id = secrets.token_hex(16)
                            data["id"] = new_id
                        version, credit = 1, credit_for_new(conn, user, None)
                    seen.add(new_id)
                    count += 1
                    if count > max_recipes:
                        raise _error(409, full_book_message(conn, uid))
                    insert_recipe(conn, new_id, uid, data, version, credit)
                    added += 1
                    if parsed.favori:
                        conn.execute("INSERT OR IGNORE INTO favorites VALUES (?, ?)", (uid, new_id))
                    if archive is None or not (isinstance(item, dict) and isinstance(item.get("id"), str)):
                        continue  # photos are found under the id the file gave the recipe
                    attached = 0
                    for name in parsed.images[:settings.max_images_per_recipe]:
                        if photos + attached >= MAX_IMPORT_PHOTOS:
                            break  # bound the decode work (and write-lock hold) one import can impose
                        raw = archive.photo(prefix, old_id, name)
                        if raw is None:
                            continue
                        try:
                            pic, ext, content_type = images.process(raw)
                        except images.BadImage:
                            continue
                        if used + len(pic) > quota:
                            break  # storage full: keep the recipe, drop the rest of its photos
                        image_id = secrets.token_hex(16)
                        filename = f"{image_id}.{ext}"
                        folder = settings.images_dir / new_id
                        folder.mkdir(parents=True, exist_ok=True)
                        (folder / filename).write_bytes(pic)
                        written.append(folder / filename)
                        conn.execute("INSERT INTO images VALUES (?, ?, ?, ?, ?, ?, ?)",
                                     (image_id, new_id, filename, content_type, len(pic), attached, db.now()))
                        used += len(pic)
                        attached += 1
                    photos += attached
        except BaseException:
            for path in written:  # the transaction rolled back: its files must not stay behind
                path.unlink(missing_ok=True)
                try:
                    path.parent.rmdir()
                except OSError:
                    pass
            raise
        return {"added": added, "skipped": skipped, "invalid": invalid, "photos": photos}

    @app.put("/recipes/{recipe_id}/hidden", status_code=204)
    def hide_recipe(recipe_id: str, user: Session, conn: Conn) -> Response:
        """Take a recipe someone shared with me off my list (theirs stays as it is)."""
        with db.transaction(conn):
            row = conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
            access = access_to(conn, user["id"], row, include_hidden=True) if row else None
            if access is None:
                raise _error(404, "Recette introuvable.")
            if access == "owner":
                raise _error(422, "C'est votre recette : supprimez-la plutôt.")
            conn.execute("INSERT OR IGNORE INTO hidden_recipes VALUES (?, ?, ?)", (user["id"], recipe_id, db.now()))
        return Response(status_code=204)

    @app.delete("/recipes/{recipe_id}/hidden", status_code=204)
    def unhide_recipe(recipe_id: str, user: Session, conn: Conn) -> Response:
        """Put a recipe I took off my list back (if it is still shared with me)."""
        with db.transaction(conn):
            row = conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
            if row is None or access_to(conn, user["id"], row, include_hidden=True) is None:
                raise _error(404, "Recette introuvable (plus partagée ?).")
            gone = conn.execute("DELETE FROM hidden_recipes WHERE user_id = ? AND recipe_id = ?",
                                (user["id"], recipe_id)).rowcount
            if gone:
                bump(conn, "id = ?", (recipe_id,))  # so the next sync sends it again
        return Response(status_code=204)

    # ------------------------------------------------------------- sharing
    @app.get("/shares")
    def list_shares(user: Session, conn: Conn) -> dict:
        uid = user["id"]
        given = conn.execute("SELECT u.username, u.display_name, b.can_edit, b.can_copy FROM book_shares b "
                             "JOIN users u ON u.id = b.grantee_id WHERE b.owner_id = ?", (uid,)).fetchall()
        received = conn.execute("SELECT u.username, u.display_name, b.can_edit, b.can_copy FROM book_shares b "
                                "JOIN users u ON u.id = b.owner_id WHERE b.grantee_id = ?", (uid,)).fetchall()
        single = conn.execute("SELECT s.recipe_id, u.username, u.display_name, s.can_edit, s.can_copy "
                              "FROM recipe_shares s "
                              "JOIN recipes r ON r.id = s.recipe_id JOIN users u ON u.id = s.grantee_id "
                              "WHERE r.owner_id = ?", (uid,)).fetchall()
        hidden = conn.execute(
            "SELECT r.id, r.data, u.username, u.display_name FROM hidden_recipes x "
            "JOIN recipes r ON r.id = x.recipe_id JOIN users u ON u.id = r.owner_id "
            "WHERE x.user_id = :uid AND r.deleted = 0 AND ("
            "  EXISTS (SELECT 1 FROM book_shares b WHERE b.owner_id = r.owner_id AND b.grantee_id = :uid)"
            "  OR EXISTS (SELECT 1 FROM recipe_shares s WHERE s.recipe_id = r.id AND s.grantee_id = :uid)) "
            "ORDER BY x.created_at DESC", {"uid": uid}).fetchall()
        as_dict = lambda rows: [{**dict(r), "can_edit": bool(r["can_edit"]),  # noqa: E731
                                 "can_copy": bool(r["can_edit"] or r["can_copy"])} for r in rows]
        return {"book_shared_with": as_dict(given), "books_shared_with_me": as_dict(received),
                "recipes_shared": as_dict(single),
                # shared with me but taken off my list (still shared, so they can come back)
                "hidden": [{"recipe_id": r["id"], "nom": json.loads(r["data"]).get("nom", ""),
                            "username": r["username"], "display_name": r["display_name"]} for r in hidden]}

    def _grantee(conn: sqlite3.Connection, user: sqlite3.Row, username: str) -> sqlite3.Row:
        other = user_by_name(conn, username)
        if other["id"] == user["id"]:
            raise _error(422, "Vous ne pouvez pas partager avec vous-même.")
        return other

    def save_share(conn: sqlite3.Connection, table: str, key: str, key_value, grantee_id: int,
                   body: ShareRequest) -> None:
        """Create or change a share. ``can_copy=None`` (older apps) keeps what it was (a new one allows it)."""
        can_copy = 1 if body.can_edit or body.can_copy is None else int(body.can_copy)
        keep = body.can_copy is None and not body.can_edit
        conn.execute(f"INSERT INTO {table} ({key}, grantee_id, can_edit, can_copy, created_at) VALUES (?, ?, ?, ?, ?) "
                     f"ON CONFLICT ({key}, grantee_id) DO UPDATE SET can_edit = excluded.can_edit, "
                     f"can_copy = {'can_copy' if keep else 'excluded.can_copy'}",
                     (key_value, grantee_id, int(body.can_edit), can_copy, db.now()))

    @app.put("/shares/book/{username}", status_code=204)
    def share_book(username: str, body: ShareRequest, user: Session, conn: Conn) -> Response:
        with db.transaction(conn):
            other = _grantee(conn, user, username)
            save_share(conn, "book_shares", "owner_id", user["id"], other["id"], body)
            bump(conn, "owner_id = ? AND deleted = 0", (user["id"],))
        return Response(status_code=204)

    @app.delete("/shares/book/{username}", status_code=204)
    def unshare_book(username: str, user: Session, conn: Conn) -> Response:
        other = user_by_name(conn, username)
        with db.transaction(conn):
            removed = conn.execute("DELETE FROM book_shares WHERE owner_id = ? AND grantee_id = ?",
                                   (user["id"], other["id"])).rowcount
            if removed:  # nothing changed if no share existed: do not churn everyone's sync
                bump(conn, "owner_id = ? AND deleted = 0", (user["id"],))  # their share info changed
        return Response(status_code=204)

    @app.delete("/shares/received/{username}", status_code=204)
    def leave_book(username: str, user: Session, conn: Conn) -> Response:
        """Stop seeing someone's book (the grantee side of unshare)."""
        other = user_by_name(conn, username)
        with db.transaction(conn):
            # without the guard, anyone could bump any user's whole book on demand, over and over
            removed = conn.execute("DELETE FROM book_shares WHERE owner_id = ? AND grantee_id = ?",
                                   (other["id"], user["id"])).rowcount
            if removed:
                bump(conn, "owner_id = ? AND deleted = 0", (other["id"],))
        return Response(status_code=204)

    @app.put("/recipes/{recipe_id}/shares/{username}", status_code=204)
    def share_recipe(recipe_id: str, username: str, body: ShareRequest, user: Session, conn: Conn) -> Response:
        with db.transaction(conn):
            load_recipe(conn, user["id"], recipe_id, need=("owner",))
            other = _grantee(conn, user, username)
            save_share(conn, "recipe_shares", "recipe_id", recipe_id, other["id"], body)
            # sharing this very recipe again is a fresh offer: it comes back if they had taken it off
            conn.execute("DELETE FROM hidden_recipes WHERE user_id = ? AND recipe_id = ?", (other["id"], recipe_id))
            bump(conn, "id = ?", (recipe_id,))
        return Response(status_code=204)

    @app.delete("/recipes/{recipe_id}/shares/{username}", status_code=204)
    def unshare_recipe(recipe_id: str, username: str, user: Session, conn: Conn) -> Response:
        with db.transaction(conn):
            load_recipe(conn, user["id"], recipe_id, need=("owner",))
            other = user_by_name(conn, username)
            conn.execute("DELETE FROM recipe_shares WHERE recipe_id = ? AND grantee_id = ?", (recipe_id, other["id"]))
            bump(conn, "id = ?", (recipe_id,))
        return Response(status_code=204)

    @app.post("/usage")
    def post_usage(body: UsageBatch, user: Session, conn: Conn) -> dict:
        """Anonymous daily counters. The account only proves the sender is a family member; it is
        not stored. Unknown events and malformed days are skipped, never an error."""
        if not usage_limiter.allow(user["id"]):
            return {"accepted": 0, "moves": 0}  # over the hourly share: dropped quietly, the client does not retry
        purge(conn)  # devices send every few minutes: a cheap place for the daily clean-up
        rows = usage.clean_batch(body.days)
        moves = shopping.clean_moves(body.aisle_moves)
        kind = usage.client_kind(body.client)
        if rows:
            usage.record(conn, kind, rows)
        if moves:
            shopping.record_moves(conn, kind, moves)
        return {"accepted": len(rows), "moves": len(moves)}

    # ------------------------------------------------------------ shopping list
    @app.get("/shopping")
    def get_shopping(user: Session, conn: Conn) -> dict:
        """My shopping list, the same on every device: ``{version, list}``."""
        return shopping.load(conn, user["id"])

    @app.put("/shopping")
    def put_shopping(body: ShoppingWrite, user: Session, conn: Conn) -> dict:
        """Replace my list. ``base_version`` must be the current version; otherwise 409 with the
        current list, which the device merges with its own changes before sending again."""
        data = shopping.clean_list(body.list)
        with db.transaction(conn):
            current = shopping.load(conn, user["id"])
            if body.base_version != current["version"]:
                raise HTTPException(409, {"message": "La liste de courses a changé sur un autre appareil.",
                                          "current": current})
            version = shopping.save(conn, user["id"], data, db.now())
        return {"version": version, "list": data}

    # ------------------------------------------------------ import automatique
    importer.register(app, settings, Session)

    @app.post("/reports", status_code=201)
    def post_report(body: ReportBody, user: Session, conn: Conn) -> dict:
        message = body.message.strip()
        if not message:
            raise _error(422, "Écrivez quelques mots pour décrire le problème.")
        category_other = " ".join(body.category_other.split()) if body.category == "other" else ""
        if body.category == "other" and not category_other:
            raise _error(422, "Dites en quelques mots de quoi il s'agit.")
        log_tail = redact(body.log_tail)
        if len(log_tail.encode("utf-8")) > MAX_REPORT_LOG:
            raise _error(413, "Le journal joint est trop gros.")
        since = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat(timespec="microseconds")
        if conn.execute("SELECT COUNT(*) FROM reports WHERE user_id = ? AND created_at > ?",
                        (user["id"], since)).fetchone()[0] >= MAX_REPORTS_PER_DAY:
            raise _error(429, "Vous avez déjà envoyé beaucoup de messages aujourd'hui. Réessayez demain.")
        cur = conn.execute(
            "INSERT INTO reports (user_id, created_at, message, category, category_other, client, app_version, os, "
            "log_tail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (user["id"], db.now(), redact(message), body.category, redact(category_other), body.client,
             body.app_version, body.os, log_tail))
        return {"id": cur.lastrowid}

    return app
