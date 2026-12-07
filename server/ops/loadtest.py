"""Load test for a LOCAL Mamarmiton server (never point it at the real one: it creates accounts).

    # 1. a throwaway data dir and a server pinned to 2 cores (an old laptop)
    export MAMARMITON_SERVER_DATA=/tmp/mm-load
    export MAMARMITON_RATE_BURST=0 MAMARMITON_HEAVY_BURST=0   # rate limits off: one account here is a whole family
    taskset -c 0,1 python -m mamarmiton_server serve --port 8765 &
    # 2. accounts, recipes and book shares (writes invites straight into the DB, then uses the API)
    python ops/loadtest.py seed --users 60 --recipes 150
    # 3. N people using the app at once, for D seconds
    taskset -c 2-15 python ops/loadtest.py run --users 40 --seconds 60 --etags   # client off the server's cores

What one virtual person does, in a loop: open the app (the page, its scripts, /me, a full sync,
the shopping list), then a few minutes of use squeezed together: delta syncs, opening recipes,
sometimes an edit, a favourite or a usage batch. No think time: the numbers are the most the
server can answer, and "people" = how many do this at the same time.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import re
import sqlite3
import statistics
import sys
import time
import uuid
from collections import defaultdict
from pathlib import Path

import httpx

PASSWORD = "load test password 1"
BASE = "http://127.0.0.1:8765"
STATE = Path(os.environ.get("MAMARMITON_SERVER_DATA", "/tmp/mm-load")) / "loadtest-accounts.json"

WORDS = ("farine beurre sucre œufs lait crème tomate oignon ail échalote carotte poireau pomme poire chocolat "
         "vanille cannelle thym laurier persil basilic poulet bœuf porc saumon cabillaud riz pâtes lentilles "
         "pois chiches courgette aubergine poivron champignons citron orange miel moutarde vinaigre huile").split()


def fake_recipe(i: int) -> dict:
    rnd = random.Random(i)
    return {
        "nom": f"Recette {i} " + " ".join(rnd.sample(WORDS, 2)),
        "categorie": rnd.choice(["Entrée", "Plat", "Dessert", "Soupe", "Gâteau"]),
        "portions": rnd.randint(2, 8),
        "temps_preparation": rnd.randint(5, 60),
        "temps_cuisson": rnd.randint(0, 90),
        "tags": rnd.sample(["rapide", "végétarien", "hiver", "été", "fête", "famille"], 2),
        "ingredients": [{"nom": w, "quantité": f"{rnd.randint(1, 500)} g"} for w in rnd.sample(WORDS, rnd.randint(5, 15))],
        "etapes": [f"Étape {k + 1} : " + " ".join(rnd.choices(WORDS, k=25)) for k in range(rnd.randint(3, 9))],
        "notes": " ".join(rnd.choices(WORDS, k=60)),
    }


# ---------------------------------------------------------------- seeding
def seed(args) -> None:
    from mamarmiton_server import db, security
    from mamarmiton_server.config import Settings

    settings = Settings()
    settings.ensure_dirs()
    db.init(settings.db_path)
    conn = db.connect(settings.db_path)
    admin = conn.execute("SELECT id FROM users WHERE is_admin = 1").fetchone()
    admin_id = admin[0] if admin else conn.execute(
        "INSERT INTO users (username, display_name, password_hash, is_admin, created_at) VALUES ('admin', 'Admin', ?, 1, ?)",
        (security.hash_password(PASSWORD), db.now())).lastrowid
    accounts = []
    with httpx.Client(base_url=args.base, timeout=60) as client:
        for n in range(args.users):
            code = security.new_invite_code()
            conn.execute("INSERT INTO invites (code_hash, created_by, note, created_at, expires_at, tier) "
                         "VALUES (?, ?, 'load', ?, '2999-01-01T00:00:00+00:00', 'plus')",
                         (security.sha256(code), admin_id, db.now()))
            name = f"load{n:04d}"
            r = client.post("/auth/register", json={"invite": code, "username": name, "password": PASSWORD,
                                                    "display_name": name, "accept_terms": True})
            r.raise_for_status()
            headers = {"Authorization": f"Bearer {r.json()['token']}"}
            ids = []
            for k in range(args.recipes):
                rid = uuid.uuid4().hex
                client.put(f"/recipes/{rid}", json={"recipe": fake_recipe(n * 10000 + k), "base_version": None},
                           headers=headers).raise_for_status()
                ids.append(rid)
            accounts.append({"username": name, "token": headers["Authorization"][7:], "ids": ids})
            print(f"\r{n + 1}/{args.users} accounts", end="", file=sys.stderr)
        # families: everyone shares their book with the next two people, so syncs include shared books
        for n, acc in enumerate(accounts):
            for other in (accounts[(n + 1) % len(accounts)], accounts[(n + 2) % len(accounts)]):
                if other is not acc:
                    client.put(f"/shares/book/{other['username']}", json={"can_edit": n % 2 == 0},
                               headers={"Authorization": f"Bearer {acc['token']}"}).raise_for_status()
    conn.close()
    STATE.write_text(json.dumps(accounts))
    print(f"\nseeded {len(accounts)} accounts x {args.recipes} recipes -> {STATE}", file=sys.stderr)


# ---------------------------------------------------------------- the run
class Stats:
    def __init__(self) -> None:
        self.lat: dict[str, list[float]] = defaultdict(list)
        self.errors: dict[str, int] = defaultdict(int)
        self.bytes = 0
        self.sizes: dict[str, int] = defaultdict(int)

    def add(self, name: str, seconds: float, status: int, size: int) -> None:
        self.lat[name].append(seconds * 1000)
        self.bytes += size
        self.sizes[name] += size
        if status >= 400 and status != 409:  # 409 = someone else edited it: an expected answer
            self.errors[f"{name} {status}"] += 1


async def person(client: httpx.AsyncClient, acc: dict, assets: list[str], stats: Stats, stop: float,
                 etags: bool) -> None:
    h = {"Authorization": f"Bearer {acc['token']}", "X-Mamarmiton-Client": "web/loadtest"}
    rnd = random.Random(acc["username"])
    cache: dict[str, str] = {}  # what a browser keeps: the ETag of every file it fetched

    async def call(name, method, url, **kw):
        t = time.perf_counter()
        r = await client.request(method, url, **kw)
        body = r.content
        stats.add(name, time.perf_counter() - t, r.status_code, len(body))
        return r

    while time.perf_counter() < stop:
        # --- opening the app
        await call("GET /", "GET", "/")
        await call("GET /version", "GET", "/version")
        for a in assets:
            extra = {"If-None-Match": cache[a]} if etags and a in cache else {}
            r = await call("GET /app/*", "GET", a, headers=extra)
            if "etag" in r.headers:
                cache[a] = r.headers["etag"]
        await call("GET /me", "GET", "/me", headers=h)
        r = await call("GET /recipes (full)", "GET", "/recipes?since=0", headers=h)
        seq = r.json().get("seq", 0) if r.status_code == 200 else 0
        await call("GET /shopping", "GET", "/shopping", headers=h)
        # --- using it for a while
        for _ in range(8):
            if time.perf_counter() >= stop:
                return
            r = await call("GET /recipes (delta)", "GET", f"/recipes?since={seq}", headers=h)
            if r.status_code == 200:
                seq = r.json().get("seq", seq)
            rid = rnd.choice(acc["ids"])
            r = await call("GET /recipes/{id}", "GET", f"/recipes/{rid}", headers=h)
            roll = rnd.random()
            if roll < 0.15 and r.status_code == 200:
                cur = r.json()
                recipe = cur["recipe"]
                recipe["notes"] = f"modifié {time.time()}"
                await call("PUT /recipes/{id}", "PUT", f"/recipes/{rid}", headers=h,
                           json={"recipe": recipe, "base_version": cur["version"]})
            elif roll < 0.25:
                await call("PUT favorite", "PUT", f"/recipes/{rid}/favorite", headers=h)
            elif roll < 0.30:
                await call("POST /usage", "POST", "/usage", headers=h,
                           json={"client": "web/loadtest", "days": {time.strftime("%Y-%m-%d"): {"recipe_open": 3}}})


def page_assets(base: str) -> list[str]:
    """The files a browser fetches on the first visit: the page's links plus every module app.js imports."""
    with httpx.Client(base_url=base) as c:
        html = c.get("/").text
        found = [m for m in re.findall(r'(?:src|href)="(/app/[^"]+)"', html)]
        todo, seen = [u for u in found if u.endswith(".js")], set(found)
        while todo:
            url = todo.pop()
            for mod in re.findall(r'from\s+"\./([\w.-]+\.js)"|import\(\s*"\./([\w.-]+\.js)"', c.get(url).text):
                path = "/app/" + (mod[0] or mod[1])
                if path not in seen:
                    seen.add(path)
                    found.append(path)
                    todo.append(path)
    return found


def _one_process(job: tuple) -> tuple[dict, dict, int]:
    """Run some of the people in this process (one Python process cannot drive many: the client
    would become the bottleneck, not the server)."""
    base, picked, assets, seconds, etags = job
    stats = Stats()

    async def main():
        limits = httpx.Limits(max_connections=len(picked) * 6, max_keepalive_connections=len(picked) * 6)
        async with httpx.AsyncClient(base_url=base, timeout=120, limits=limits) as client:
            stop = time.perf_counter() + seconds
            await asyncio.gather(*(person(client, acc, assets, stats, stop, etags) for acc in picked))

    asyncio.run(main())
    return dict(stats.lat), dict(stats.errors), dict(stats.sizes)


def run(args) -> None:
    from concurrent.futures import ProcessPoolExecutor

    accounts = json.loads(STATE.read_text())
    assets = page_assets(args.base)
    people = [accounts[i % len(accounts)] for i in range(args.users)]
    procs = max(1, min(args.procs, args.users))
    jobs = [(args.base, people[k::procs], assets, args.seconds, args.etags) for k in range(procs)]
    stats = Stats()
    t0 = time.perf_counter()
    with ProcessPoolExecutor(procs) as ex:
        for lat, errors, sizes in ex.map(_one_process, jobs):
            for name, values in lat.items():
                stats.lat[name].extend(values)
            for name, n in errors.items():
                stats.errors[name] += n
            for name, n in sizes.items():
                stats.sizes[name] += n
                stats.bytes += n
    wall = time.perf_counter() - t0
    total = sum(len(v) for v in stats.lat.values())
    report = {"people": args.users, "seconds": round(wall, 1), "requests": total, "req_per_s": round(total / wall, 1),
              "MB_sent": round(stats.bytes / 1e6, 1), "assets_per_open": len(assets), "errors": dict(stats.errors),
              "endpoints": {}}
    print(f"\n{args.users} people, {wall:.0f} s: {total} requests = {total / wall:.0f}/s, "
          f"{stats.bytes / 1e6:.0f} MB, {len(assets)} files per app open, errors {dict(stats.errors) or 0}")
    print(f"{'endpoint':24} {'count':>7} {'p50 ms':>8} {'p95 ms':>8} {'max ms':>8} {'avg KB':>8}")
    for name, values in sorted(stats.lat.items()):
        values.sort()
        p50, p95 = statistics.median(values), values[int(len(values) * 0.95) - 1] if len(values) > 1 else values[0]
        kb = stats.sizes[name] / len(values) / 1024
        report["endpoints"][name] = {"n": len(values), "p50": round(p50, 1), "p95": round(p95, 1), "avg_kb": round(kb, 1)}
        print(f"{name:24} {len(values):7} {p50:8.1f} {p95:8.1f} {values[-1]:8.1f} {kb:8.1f}")
    if args.json:
        Path(args.json).write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--base", default=BASE)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("seed")
    s.add_argument("--users", type=int, default=60)
    s.add_argument("--recipes", type=int, default=150)
    r = sub.add_parser("run")
    r.add_argument("--users", type=int, default=40)
    r.add_argument("--seconds", type=int, default=60)
    r.add_argument("--etags", action="store_true", help="send If-None-Match like a browser with a warm cache")
    r.add_argument("--procs", type=int, default=8, help="client processes (keep the client from being the bottleneck)")
    r.add_argument("--json", help="also write the numbers to this file")
    args = p.parse_args()
    seed(args) if args.cmd == "seed" else run(args)
