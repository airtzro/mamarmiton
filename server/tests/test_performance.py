"""The speed-ups keep the answers the same: the batched sync, the connection pool, the web-file cache."""

import os
import shutil
import sqlite3

from mamarmiton_server import db
from tests.test_api import (PASSWORD, RID, RID2, client, jpeg_bytes, put, recipe, register,  # noqa: F401
                            settings)

RID3 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
RID4 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"


def test_sync_gives_each_recipe_exactly_as_reading_it_alone(client, settings):
    """GET /recipes builds every recipe in batches; GET /recipes/{id} one query at a time. Same answer."""
    maman, papa, zoe = (register(client, settings, n) for n in ("maman", "papa", "zoe"))
    for rid, name in ((RID, "Tarte"), (RID2, "Soupe"), (RID3, "Gratin")):
        assert put(client, maman, rid=rid, name=name).status_code == 200
    for _ in range(3):  # several photos: their order must survive the batching
        assert client.post(f"/recipes/{RID}/images", files={"file": ("p.jpg", jpeg_bytes(), "image/jpeg")},
                           headers=maman).status_code == 201
    assert client.post(f"/recipes/{RID3}/images", files={"file": ("p.jpg", jpeg_bytes(), "image/jpeg")},
                       headers=maman).status_code == 201
    # the whole book to papa (edit), one recipe to zoe (read, may copy) who makes a variant of it
    assert client.put("/shares/book/papa", json={"can_edit": True}, headers=maman).status_code == 204
    assert client.put(f"/recipes/{RID2}/shares/zoe", json={"can_edit": False, "can_copy": True},
                      headers=maman).status_code == 204
    r = client.put(f"/recipes/{RID4}", json={"recipe": recipe("Ma soupe"), "base_version": None, "variant_of": RID2},
                   headers=zoe)
    assert r.status_code == 200, r.text
    assert client.put(f"/recipes/{RID2}/cooks/0123456789abcdef0123456789abcdef", headers=papa).status_code == 200
    assert client.put(f"/recipes/{RID3}/favorite", headers=papa).status_code == 204
    assert client.delete(f"/recipes/{RID3}", headers=maman).status_code == 204  # a tombstone for delta syncs

    for who in (maman, papa, zoe):
        for since in (0, 1, 5):
            body = client.get(f"/recipes?since={since}", headers=who).json()
            seqs = [r["seq"] for r in body["recipes"]]
            assert seqs == sorted(seqs)
            for entry in body["recipes"]:
                alone = client.get(f"/recipes/{entry['id']}", headers=who)
                if entry["deleted"]:
                    assert entry["id"] == RID3
                    continue
                assert alone.json() == entry
    papa_sync = client.get("/recipes", headers=papa).json()
    assert sorted(papa_sync["visible_ids"]) == sorted([RID, RID2])  # RID3 deleted
    assert papa_sync["cooked"][RID2]["count"] == 1
    photos = client.get(f"/recipes/{RID}", headers=maman).json()["images"]
    assert len(photos) == 3
    with sqlite3.connect(settings.db_path) as conn:
        in_order = [r[0] for r in conn.execute("SELECT id FROM images WHERE recipe_id = ? ORDER BY position, "
                                               "created_at", (RID,))]
    assert [p["id"] for p in photos] == in_order
    zoe_sync = client.get("/recipes", headers=zoe).json()
    assert sorted(zoe_sync["visible_ids"]) == sorted([RID2, RID4])
    variant = next(r for r in zoe_sync["recipes"] if r["id"] == RID4)
    assert variant["credit"]["author"] == "maman" and variant["credit"]["variant_of"] == RID2


def test_hidden_and_revoked_recipes_leave_the_visible_list(client, settings):
    maman, papa = register(client, settings, "maman"), register(client, settings, "papa")
    put(client, maman, rid=RID)
    put(client, maman, rid=RID2)
    client.put("/shares/book/papa", json={"can_edit": False}, headers=maman)
    assert sorted(client.get("/recipes", headers=papa).json()["visible_ids"]) == sorted([RID, RID2])
    assert client.put(f"/recipes/{RID}/hidden", headers=papa).status_code == 204
    assert client.get("/recipes", headers=papa).json()["visible_ids"] == [RID2]
    assert client.delete("/shares/book/papa", headers=maman).status_code == 204
    assert client.get("/recipes", headers=papa).json()["visible_ids"] == []


def test_web_files_answer_304_when_the_browser_has_them(client):
    first = client.get("/app/app.js")
    assert first.status_code == 200 and first.headers["etag"]
    again = client.get("/app/app.js", headers={"If-None-Match": first.headers["etag"]})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["cache-control"] == "no-cache"
    other = client.get("/app/app.js", headers={"If-None-Match": '"something-else"'})
    assert other.status_code == 200 and other.content == first.content
    assert client.get("/app/../index.html").status_code == 404
    assert client.get("/app/nope.js").status_code == 404


def test_pool_rolls_back_unfinished_work_and_follows_a_replaced_file(tmp_path):
    path = tmp_path / "m.sqlite3"
    db.init(path)
    pool = db.Pool(path, size=2)
    conn = pool.acquire()
    conn.execute("BEGIN IMMEDIATE")
    conn.execute("INSERT INTO counters VALUES ('left-open', 1)")
    pool.release(conn)  # a request that failed mid-transaction
    again = pool.acquire()
    assert again is conn and not again.in_transaction
    assert again.execute("SELECT 1 FROM counters WHERE name = 'left-open'").fetchone() is None
    pool.release(again)
    # a restore puts another file in place: the next request must read the new one
    other = tmp_path / "other.sqlite3"
    db.init(other)
    with sqlite3.connect(other) as c:
        c.execute("INSERT INTO counters VALUES ('restored', 7)")
    c.close()
    for ext in ("-wal", "-shm"):
        if os.path.exists(str(path) + ext):
            os.remove(str(path) + ext)
    shutil.move(other, path)
    fresh = pool.acquire()
    assert fresh is not conn
    assert fresh.execute("SELECT value FROM counters WHERE name = 'restored'").fetchone()[0] == 7
    pool.release(fresh)
    pool.close()


def test_performance_indexes_do_not_change_the_schema_version(tmp_path):
    """They are created at every start but never bump user_version, so an older server still opens the file."""
    path = tmp_path / "m.sqlite3"
    db.init(path)
    conn = sqlite3.connect(path)
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'")}
    assert {"book_shares_grantee", "recipe_shares_grantee", "recipes_owner_live"} <= names
    assert conn.execute("PRAGMA user_version").fetchone()[0] == db.latest_version()
    conn.close()
    db.init(path)  # idempotent
