# Mamarmiton server

Stores recipes and photos on the NAS so several people can use Mamarmiton,
each with their own account and recipe book, and share books or single
recipes with each other.

- **API**: FastAPI, SQLite, photos as files. Everything lives in one folder (`DATA_DIR`).
- **HTTPS**: Caddy, with a free Let's Encrypt certificate for a DuckDNS name.
- **Accounts**: invite-only. Nobody can sign up without a code from the admin.

```
Internet ──443──▶ router ──8443──▶ NAS: caddy (HTTPS) ──▶ api (not reachable from outside)
                                                          └── DATA_DIR/ mamarmiton.sqlite3, images/
```

## Before you start: can the NAS be reached from outside?

Some internet providers put home connections behind CGNAT (a shared public
address), and then port forwarding cannot work. Compare the **WAN IP** on your
router's status page with what https://ifconfig.me shows. If they differ, or the
router's address starts with `100.64.`–`100.127.`, `10.` or `192.168.`, you are
behind CGNAT. Ask your provider for a "full-stack" public IPv4 (often free in
France, e.g. Free and SFR offer it), or use Tailscale instead of DuckDNS.

## Setup on OpenMediaVault

1. **DuckDNS**: sign in at https://www.duckdns.org, create a name (e.g.
   `mamarmiton-famille`), and copy your **token**.
2. **Shared folder**: in OMV, create a shared folder for the data (e.g.
   `mamarmiton`). Note its path (`/srv/dev-disk-by-uuid-…/mamarmiton`) and
   run `id <your user>` over SSH for its uid (PUID) and group (PGID, usually 100).
3. **Files**: copy this repository to the NAS (e.g. `git clone` into
   `/srv/…/apps/mamarmiton`), then:
   ```sh
   cd server
   cp .env.example .env
   nano .env            # DUCKDNS_SUBDOMAIN, DOMAIN, DUCKDNS_TOKEN, DATA_DIR, PUID, PGID
   chmod 600 .env
   ```
   With OMV's compose plugin you can instead paste `docker-compose.yml` and the
   `.env` values into a new compose file in the web interface, but keep the
   repository on the NAS: the `api` image is built from it.
4. **Start**:
   ```sh
   docker compose up -d --build
   docker compose logs -f caddy     # wait for "certificate obtained successfully"
   ```
5. **Router**: forward **TCP port 443** (public) to the NAS's **port 8443**
   (`HTTPS_PORT`). No other port is needed. If the router cannot change the
   port, forward 8443→8443 and use `https://<name>.duckdns.org:8443` in the app.
6. **Check** from a phone on 4G (not Wi-Fi):
   `https://<name>.duckdns.org/health` should show `{"ok":true,…}`.
7. **Your admin account**:
   ```sh
   docker compose exec api python -m mamarmiton_server create-admin tristan
   ```

## Inviting someone

```sh
docker compose exec api python -m mamarmiton_server invite --note "pour maman"
```

This prints a code like `HB3J-24PD-KENJ-S45G` and a link
(`<MAMARMITON_SITE_URL>/#/invitation/HB3J-24PD-KENJ-S45G`). Send the link: it opens
the sign-up form with the code already filled in. It works once and expires after
7 days. The person can also type the code by hand ("J'ai un code d'invitation").

Easier: create the invitation from the app ("Mon compte" → "Créer une invitation")
or the admin dashboard. Both show the link, a QR code to scan with the invited
person's phone, and a ready-to-send message. The link uses `MAMARMITON_SITE_URL`
(the public address), not the address the admin happens to be using. The code is in
the `#` part of the link, which browsers never send, so it never reaches the server
or proxy logs.

## Admin dashboard

`https://<name>.duckdns.org:51820/admin` (any address of the server, followed by `/admin`). Sign in with an
**admin** account (made with `create-admin`); other accounts are refused. It replaces most of the commands below:

| Section | What you can do |
|---|---|
| Vue d'ensemble | what needs attention (unread messages, old backup, no restore drill this quarter, full disk, lockouts), counts, storage, server version and settings |
| Comptes | every account with recipe/photo counts, devices, last activity and shares; rename, sign out one device or all, a one-time link (with QR code) for someone who forgot their password, so they choose the new one themselves (valid `MAMARMITON_RESET_HOURS`, default 24; a temporary password is still there as a fallback), grant/remove admin, delete an account |
| Invitations | create an invitation (link, QR code and a ready-to-send message), see which codes were used and by whom, cancel a code |
| Messages | the "Signaler un problème" reports with their log; mark read, delete |
| Utilisation | the anonymous usage counters per week, least used first, and "Rayons corrigés": the ingredient words people moved to another aisle (what the built-in aisle lists in `web/shopping.js` get wrong) |
| Système | last nightly backup (USB copy, off-site), snapshots on the server, "back up now", restore drill, lifting a login lockout |

Recipe and photo content is never shown, only counts. Resetting a password, deleting an account and granting
admin ask for your own password again. The nightly backup status comes from `DATA_DIR/backups/last-run.json`,
written by `ops/backup-cron.sh`.

## Web version

The server also serves the web version of the app at its root address, for example `https://<name>.duckdns.org/` (its files are under `/app/`). Nothing to install: open the address in a phone browser, log in, and use "Add to home screen" for an icon. It has accounts, sharing and conflict handling, plus "Importer" (photos, PDFs, documents or pasted text, read on the server; see "Import automatique" below).

With the router forwarding public port 51820 to the NAS (as in the current setup), the address is `https://<name>.duckdns.org:51820/`.

The web page is part of the `api` image, so the update command below also updates it.

## Import automatique (photo, PDF, Word → recipe)

The apps can send one or more files (a PDF, photos of a cookbook page or a handwritten card,
screenshots, a Word `.docx` or LibreOffice `.odt` document, a `.txt`) or pasted text to the
server, which answers with a prefilled recipe to check before saving. **Everything runs on the
NAS**: no account, no API key, nothing is sent to any outside service, and nothing is kept
(files stay in memory, or in the container's `/tmp`, which is in RAM; the log holds only sizes
and timings, never recipe text).

How a file is read:

| File | How |
|---|---|
| `.txt`, `.docx`, `.odt`, pasted text | read directly |
| PDF with text in it | its text layer (pdfplumber) |
| scanned PDF (little or no text) | each page rendered (pypdfium2), then OCR |
| photo (JPEG, PNG, WebP, GIF, HEIC) | turned upright (EXIF, then Tesseract's orientation check), greyscale, resized, contrast stretched, then OCR |

OCR is Tesseract with French + English, installed in the image (`tesseract-ocr`,
`tesseract-ocr-fra`). The text is then structured by the rule-based reader of the shared core
(`mamarmiton/importers/`), and, if the model file is there, by a small local model (Qwen 2.5
1.5B), whose times, servings and quantities are cross-checked against the text. A photo on which OCR finds almost no text is taken as the photo of the dish
(`dish_photo` in the answer), and the app attaches it to the recipe.

**Optional: the local model.** Without it the import works (rules only, answer `"method":
"regles"`). With it the result is better (`"method": "ia"`):

```sh
mkdir -p "$DATA_DIR/models"
# Qwen/Qwen2.5-1.5B-Instruct-GGUF on Hugging Face, about 1 GB:
cp qwen2.5-1.5b-instruct-q4_0.gguf "$DATA_DIR/models/"
docker compose up -d api        # the status (GET /import/status) then says "ai": true
```

It needs about 1 GB of RAM once loaded (it stays loaded), and the image includes its library
(`llama-cpp-python`, prebuilt CPU wheel). Build with `IMPORT_WITH_LLM=0` in `.env` to leave
the library out. The first time it is used, the server runs it once in a separate process: a
CPU the prebuilt library does not support would crash, so in that case the model is switched
off (logged as an error) and the rules are used. A path other than `DATA_DIR/models/` can be
set with `IMPORT_MODEL_PATH` (a path inside the container).

**Limits** (all in `.env`, see `.env.example`): 8 files and 30 MB per import (`IMPORT_MAX_MB`;
the Caddyfile lets 32 MB through for `/import/recipe`), 100 000 characters of pasted text, 40
imports per account per day (`IMPORT_DAILY`), 300 for the whole server (`IMPORT_DAILY_ALL`),
two imports at once (others wait up to a minute), and an import gives up after 240 s
(`IMPORT_TIMEOUT_S`; each OCR page also stops after 90 s; a model answer that comes too late
is dropped and the rules are used). On a modest NAS CPU, expect a few seconds per photo or
scanned page and 10 to 60 s for the model; the log line `import user=… read=…s model=…s
total=…s` shows the real times.

API: `GET /import/status` → `{"available", "ocr", "ai", "max_files", "max_mb", "accepts"}`;
`POST /import/recipe` (multipart: `files` repeated, and/or `text`) → `{"recipe", "dish_photo",
"method", "warnings"}`. Errors are a French sentence in `detail`: 400 nothing sent / too many
files / text too long, 413 too large, 415 type not accepted (the content is checked, not only
the name), 422 no recipe found, 429 daily limit, 503 photo or scan sent while OCR is missing,
or server busy.

## Day-to-day

| Task | Command (in `server/`) |
|---|---|
| List accounts | `docker compose exec api python -m mamarmiton_server users` |
| Forgotten password | `docker compose exec -it api python -m mamarmiton_server reset-password maman` (signs out all of her devices) |
| Back up | `docker compose exec api python -m mamarmiton_server backup /data/backups` (database + photos, one `.tar.gz`); nightly job, restore drill and uptime monitoring: see [`ops/README.md`](ops/README.md) |
| Update | `/admin` > Système > Mise à jour du serveur (see [`ops/README.md`](ops/README.md)), or by hand: `git pull && docker compose up -d --build` |
| Logs | `docker compose logs --tail 100 api caddy` (rotated: 3 files of 10 MB per container, and each redeploy recreates the containers, so access logs with IP addresses do not pile up) |

## Sharing levels and recipe credit

A share (a whole book or one recipe) has three levels: **Lecture seule** (read
only, no variants), **Lecture + variantes** (read, and make your own copy),
**Modification** (edit; variants always allowed). The API stores them as
`can_edit` + `can_copy`. Apps that send no `can_copy` keep a share's current
setting, and a new share made by them allows variants, as before.

Every recipe has a credit set by the server and never by a client
(`author_id`, `variant_of` in `recipes`): the person who wrote it. A variant
(`POST /recipes/{id}/variant`, or `PUT` with `"variant_of"`) keeps the author of
its source, so the name follows every copy, even after edits, after the
original is deleted, or after the author's account is gone. The apps show it
quietly at the bottom of the recipe ("— Variante de « Tarte » de Maman").

Not prevented: anyone who can read a recipe can still retype it by hand. Old
desktop apps (before this change) make variants without the credit; set
`MIN_DESKTOP_VERSION` to the release that contains it to close that gap.

## Schema migrations and minimum client version

The database carries `PRAGMA user_version`. At startup the server applies the
missing steps of `MIGRATIONS` (in `mamarmiton_server/db.py`) in one transaction;
a database that already holds tables is first copied to
`mamarmiton.sqlite3.pre-v<N>-<time>.bak` next to it. A database from a *newer*
server is refused with a clear error instead of being damaged. Manual run:
`python -m mamarmiton_server migrate [--dry-run]`.

**To add a migration:** write `def _m2_something(conn): conn.execute("ALTER TABLE ...")`
(plain SQL, never commit), append `(2, _m2_something)` to `MIGRATIONS`, and add a
test in `tests/test_migrations.py` that upgrades a database built at the
previous version. Never edit or reorder a released migration, and never change
`SCHEMA` (it is migration 1, frozen).

**Indexes that only make queries faster** are not migrations: they live in
`PERFORMANCE_INDEXES` (`db.py`) and are created with `IF NOT EXISTS` at every start,
without touching `user_version`. An older server opens a database that has them, so
rolling back an update stays possible. Add one there, not in `MIGRATIONS`.

Set `MIN_DESKTOP_VERSION=4.1.0` in `.env` to make the server answer `426` (in
French, with `min_version`) to desktop apps older than that (legacy: the desktop app is
abandoned, see the `deprecated-windows-desktop` branch). Clients announce
themselves with `X-Mamarmiton-Client: desktop/<version>`; requests without the
header are allowed. `GET /version` returns `{"server", "min_desktop"}`.

## Other sites on the same Caddy

To serve another app through this Caddy (one public port, one set of certificates), do not edit
`Caddyfile` or `docker-compose.yml`: the /admin updater refuses to update a folder with local
changes. Both extra files below are ignored by git.

`server/caddy/sites/<name>.caddy`: a normal site block, e.g. `{$OTHER_DOMAIN} { … reverse_proxy other-app:8080 }`
(copy the `tls { dns duckdns … }` part from `Caddyfile`).

`server/docker-compose.override.yml` (Compose reads it with `docker-compose.yml` on its own):

```yaml
services:
  caddy:
    environment:
      OTHER_DOMAIN: ${OTHER_DOMAIN:?set OTHER_DOMAIN in .env}
    volumes:
      - ./caddy/sites:/etc/caddy/sites:ro
    networks: [internal, other_web]   # the other app's network
  duckdns:
    environment:
      SUBDOMAINS: ${DUCKDNS_SUBDOMAIN:?set DUCKDNS_SUBDOMAIN in .env},${OTHER_SUBDOMAIN:?set OTHER_SUBDOMAIN in .env}
networks:
  other_web:
    external: true
```

Then `docker compose -p server up -d caddy duckdns`.

## Security notes

- Only Caddy is exposed. The API container has no published port, runs as
  your NAS user, on a read-only filesystem, with no Linux capabilities.
- Passwords are hashed with Argon2id. Session tokens and invite codes are
  stored as SHA-256 hashes, so a stolen database copy cannot be used to log in.
- Failed logins: after 5 wrong passwords for one account from one address,
  that address waits 15 minutes (20 failures from one address block all
  attempts from it). Invite-code guesses count too.
- Request rate: each account (or each address, when signed out or with an
  unknown token) may make 300 API calls in a burst, then 10 a second
  (`RATE_BURST`, `RATE_PER_S`). Photo uploads, imports and the backup export
  also take from a smaller budget: 20 at once, then 10 a minute
  (`HEAVY_BURST`, `HEAVY_PER_MIN`). Over that the server answers 429 with
  `Retry-After`, and the app keeps the change and tries again later. The page
  and its files are never limited. `0` turns a limit off.
- Every photo is decoded and re-encoded (JPEG/PNG, at most 2560 px): the
  server never stores the uploaded bytes, and phone metadata such as GPS
  position is removed. Uploads over 15 MB are refused.
- Users only ever see their own recipes and what was shared with them.
  Recipes they cannot see answer "not found", so ids leak nothing.
- Keep the NAS and Docker images up to date (`docker compose pull` for Caddy
  and DuckDNS, `--build` for the API).

## Development

```sh
cd server
uv venv .venv && uv pip install --python .venv -e ".[dev]" && uv pip install --python .venv --no-deps -e ..
.venv/bin/python -m pytest          # API tests (test_api.py) and web page tests (test_web.py)
# the import tests fake Tesseract and the model; two real OCR tests run when `tesseract` is installed
MAMARMITON_SERVER_DATA=./data .venv/bin/python -m mamarmiton_server serve --port 8000
```

The server's own access log is off (Caddy already logs every request); set
`MAMARMITON_ACCESS_LOG=1` to turn it back on, e.g. when running without Caddy.

### Load test

`ops/loadtest.py` measures how many people the server can take at once. It creates
accounts, so only point it at a throwaway data directory, never at the NAS:

```sh
export MAMARMITON_SERVER_DATA=/tmp/mm-load
export MAMARMITON_RATE_BURST=0 MAMARMITON_HEAVY_BURST=0  # rate limits off: virtual people have no think time
taskset -c 0,1 .venv/bin/python -m mamarmiton_server serve --host 127.0.0.1 --port 8765 &  # 2 cores, like an old laptop
.venv/bin/python ops/loadtest.py seed --users 60 --recipes 150   # 60 books, each shared with 2 people
taskset -c 2-15 .venv/bin/python ops/loadtest.py run --users 40 --seconds 40 --etags
```

Each virtual person opens the app (page, ~46 scripts, a full sync) and then syncs,
reads and edits recipes with no pause, so "40 people" is far more traffic than 40
real ones. Results from 2026-12-04, 2 desktop cores, 60 accounts × 150 recipes
(each sync sees ~450), before → after the sync and web-file work:

| people | requests/s | full sync p50 | delta sync p50 | recipe p50 |
|---|---|---|---|---|
| 10 | 427 → 1525 | 333 → 31 ms | 63 → 10 ms | 14 → 8 ms |
| 40 | 264 → 1408 | 4338 → 81 ms | 419 → 49 ms | 80 → 46 ms |
| 80 | 263 → 1342 | 5784 → 227 ms | 648 → 93 ms | 240 → 87 ms |

What made the difference: the sync no longer reads every recipe on the server to find
one person's (indexed candidates, `VISIBLE` in `api.py`); its lists come back from
SQLite as one JSON value each (`db.json_value`: Python's sqlite3 gives up the
interpreter lock for every row, and under load each row then waits for it again);
database connections are reused (`db.Pool`); the web files are served from memory with
an ETag, so a returning browser gets `304`s. Caddy compresses text (`encode`), which
makes a full sync ~5x smaller on the wire.

The server is one process, so it uses one CPU core for Python. Going further means
several workers (`uvicorn --workers`), which first needs the login limiter, usage
limiter, import limits and the load meter to be shared between processes (they live in
memory today), and the local AI model must not be loaded once per worker.

## Shopping list

`GET /shopping` returns `{version, list}` (version 0 and an empty list before the first save);
`list` holds `recipes` (`{id, servings}`), `checked` (line keys), `extras` (`{text, done}`) and
`aisles` (`{ingredient key: aisle}`, the aisles the person chose). `PUT /shopping` takes
`{list, base_version}`; when `base_version` is not the current version (another device saved in
between) it answers 409 with `detail.current`, and the device merges both lists
(`mergeShopping` in `web/shopping.js`: three-way, this device wins where both changed the same
thing) and sends again. Devices keep a copy and send their changes once back online. The list is
deleted with the account. The aisle names are listed in `shopping.py` and `web/shopping.js`; a
test keeps them equal.

## Usage counters and problem reports

`POST /usage` takes anonymous daily counts (`usage_daily`: day, client kind, event, count; no user id,
no recipe id, no text) so that after 8 weeks `python -m mamarmiton_server usage [--days 56]` shows
which features are used (least used first). The allowed events are listed once per client
(`mamarmiton_server/usage.py` and `web/usage.js`; a test keeps them equal);
unknown ones are ignored. The same batch carries `aisle_moves` (`aisle_moves` table: day, client
kind, ingredient word, automatic aisle, chosen aisle; no user id, no recipe): each time someone put
a shopping-list item in another aisle. Clients have an opt-out switch, which stops both. "Signaler un problème" posts to
`POST /reports` (tied to the account so you can reply), with a label: `category` is `bug`
(the default, what older apps send), `idea` or `other`; `other` needs `category_other`, the
sender's own word for it. The admin page filters by label and can change it. Read them with
`python -m mamarmiton_server reports [--all]` (shown ones are marked read). Tokens and passwords
are masked in the log on the client and again on the server.

## Legal pages, terms and data retention

`/mentions-legales`, `/confidentialite` and `/cgu` are served from `web/legal/*.html`, linked from
the login screen and from "Mon compte". Who publishes the site is not in the repository: set
`LEGAL_NAME`, `LEGAL_ADDRESS`, `LEGAL_PHONE`, `LEGAL_EMAIL` (and `SITE_URL`) in `.env`, then
`docker compose up -d`. Until then the pages show "[à compléter]".

Creating an account needs the box "J'ai lu et j'accepte les conditions d'utilisation et la
politique de confidentialité" (`accept_terms` on `POST /auth/register`); the accepted version and
time are stored on the account (`users.terms_version`, `terms_accepted_at`, migration 10). When the
texts change in a way people must agree to again, bump `TERMS_VERSION` and `TERMS_DATE` in
`mamarmiton_server/legal.py`: the web app then asks everyone once (`POST /me/terms`), and older
accounts (version NULL) are asked at their next visit.

People can delete their own account from "Mon compte" (`POST /me/delete` with their password; the
last admin cannot). It removes the same things as the admin's delete.

Retention, enforced by `legal.purge_old` (at start-up and at most once a day): problem reports
12 months, anonymous usage counters and aisle corrections 25 months. Change those numbers together
with the privacy policy.
