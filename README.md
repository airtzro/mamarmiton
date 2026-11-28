# MAMARMITON

[![tests](https://github.com/airtzro/mamarmiton/actions/workflows/tests.yml/badge.svg)](https://github.com/airtzro/mamarmiton/actions/workflows/tests.yml)

A family recipe book (in French), served from a home NAS and used in the browser, on a phone or a computer. It can be installed on the home screen like an app and keeps working offline.
Each person has their own account and recipe book and can share books or single recipes. Recipes can be typed in or imported from a photo, a PDF, a document, a web page or pasted text. They are read **on the server**: OCR and a small local AI model. No online AI service is ever used.

> The old desktop app (customtkinter, Windows `.exe`, Linux binary) was abandoned on 2026-11-28. Its code is archived on the [`deprecated-windows-desktop`](https://github.com/airtzro/mamarmiton/tree/deprecated-windows-desktop/desktop-windows) branch. See [ROADMAP.md](ROADMAP.md).

## Features

- **Recipe book**: cards with photos, live search by name or ingredient (accents and capitals don't matter), filters, favourites, tags, notes.
- **Servings calculator**: rescales every quantity (`1/2 sachet`, `2,5 kg`, `2-3 oeufs`, `une pincée`…) without changing the saved recipe.
- **Kitchen mode**: one big step at a time, with the ingredients named in each step highlighted, timers, and the screen kept awake. "Terminer" counts how many times you have cooked a recipe.
- **Shopping list** ("Courses"): merges the ingredients of several recipes, sorted by aisle. Drag an item (or tap its handle) to put it in another aisle; that choice is remembered. The list is kept on the server, so it is the same on every device, and still works offline.
- **Import**: photo of a cookbook page or a handwritten card, PDF, Word / LibreOffice document, web page or pasted text. You always check the result before it is saved.
- **Accounts and sharing**: invite-only accounts, three share levels (read only, read + variants, edit), and the author's name follows every variant.
- **Offline**: the recipe book is cached in the browser. Changes made without a connection are sent later, and conflicts are shown to you.
- **Installable**: "Installer l'application" explains how to add it to the home screen (iPhone, Android) or as a desktop window.
- **Admin dashboard** at `/admin`: accounts, invitations, messages, usage counters, backups and **one-click server updates** from GitHub.

## Where things are

```
server/                    the product: API + web app + admin, Docker image, Caddy, ops scripts
  mamarmiton_server/       FastAPI app (api.py), SQLite (db.py), import (importer.py), updater, backups
    web/                   the web app (plain ES modules, no build step) and web/admin/
  tests/                   server tests (pytest) and web logic tests (tests/js, node)
  ops/                     cron scripts on the NAS: nightly backup, update watcher
mamarmiton/                shared core used by the server (no UI)
  models.py                Recipe / Ingredient, the recette.json format, parsing of times and numbers
  quantities.py            reading and scaling quantities
  importers/               documents, PDF text + OCR, rule-based parser, local LLM, web pages
  config.py tls.py redact.py
tests/                     tests of the shared core
```

The Docker image ships only the core files listed in `server/Dockerfile` (and allowed by `.dockerignore`). `server/tests/test_image_imports.py` checks that the server starts with just those files.

## Running it

Setup on the NAS (DuckDNS, HTTPS with Caddy, router, first admin account): see **[server/README.md](server/README.md)**.
Backups, the restore drill, monitoring and the update watcher: see **[server/ops/README.md](server/ops/README.md)**.

### Development

```sh
cd server
uv venv .venv && uv pip install --python .venv -e ".[dev]" && uv pip install --python .venv --no-deps -e ..
MAMARMITON_SERVER_DATA=./data .venv/bin/python -m mamarmiton_server serve --port 8000
# then open http://localhost:8000/ (web app) or http://localhost:8000/admin
```

### Tests

```sh
cd server && .venv/bin/python -m pytest -q     # API, web pages, import, updater, backups (+ node tests in tests/js)
.venv/bin/python -m pytest -q ../tests          # the shared core
```

## Updating the server

From the admin dashboard, under **Système > Mise à jour du serveur**. The NAS follows the branch its clone has checked out. It installs only fast-forward commits from that branch on GitHub. Before an install it takes a snapshot, and it rolls back on its own if the new version does not start. Details: [server/ops/README.md](server/ops/README.md#mise-à-jour-depuis-admin).

See [ROADMAP.md](ROADMAP.md) for what's next.
