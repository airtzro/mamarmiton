"""Personal statistics: GET /me/stats, and the cook duration sent with PUT /recipes/{id}/cooks/{id}."""
from datetime import datetime, timedelta, timezone

from mamarmiton_server import db, stats
from test_api import RID, RID2, client, put, recipe, register, settings  # noqa: F401  (fixtures)

C = [f"c{i:031d}" for i in range(10)]


def cook(client, headers, rid, cook_id, body=None):
    kwargs = {} if body is None else {"json": body}
    return client.put(f"/recipes/{rid}/cooks/{cook_id}", headers=headers, **kwargs)


def set_cooked_at(settings, cook_id, when):
    conn = db.connect(settings.db_path)
    conn.execute("UPDATE cooks SET cooked_at = ? WHERE id = ?", (when.isoformat(timespec="microseconds"), cook_id))
    conn.close()


def test_empty_stats(client, settings):
    maman = register(client, settings, "maman")
    out = client.get("/me/stats", headers=maman).json()
    assert out["recipes_count"] == 0 and out["recipes"] == [] and out["recent"] == []
    assert out["total_seconds"] == 0 and out["cooks_count"] == 0
    assert client.get("/me/stats").status_code == 401


def test_recipe_count_is_my_own_book_like_mon_espace(client, settings):
    maman = register(client, settings, "maman")
    soeur = register(client, settings, "soeur")
    put(client, maman)
    put(client, maman, rid=RID2)
    client.put("/shares/book/soeur", json={"can_edit": False}, headers=maman)
    assert client.get("/me/stats", headers=soeur).json()["recipes_count"] == 0  # shared with me is not mine
    mine = client.get("/me/stats", headers=maman).json()["recipes_count"]
    assert mine == client.get("/me", headers=maman).json()["recipes_used"] == 2
    client.delete(f"/recipes/{RID2}", headers=maman)
    assert client.get("/me/stats", headers=maman).json()["recipes_count"] == 1


def test_duration_is_stored_clamped_and_optional(client, settings):
    maman = register(client, settings, "maman")
    put(client, maman)
    assert cook(client, maman, RID, C[0]).json()["count"] == 1             # old client: no body
    assert cook(client, maman, RID, C[1], {"duration_s": 1800}).status_code == 200
    assert cook(client, maman, RID, C[2], {"duration_s": 10 * 3600}).status_code == 200  # left open overnight
    assert cook(client, maman, RID, C[3], {"duration_s": -5}).status_code == 422
    assert cook(client, maman, RID, C[3], {"duration_s": "beaucoup"}).status_code == 422
    assert cook(client, maman, RID, C[4], {}).status_code == 200            # empty object: fine too
    conn = db.connect(settings.db_path)
    got = dict(conn.execute("SELECT id, duration_s FROM cooks").fetchall())
    conn.close()
    assert got == {C[0]: None, C[1]: 1800, C[2]: stats.MAX_COOK_S, C[4]: None}


def test_replay_with_same_id_keeps_first_duration(client, settings):
    maman = register(client, settings, "maman")
    put(client, maman)
    cook(client, maman, RID, C[0], {"duration_s": 600})
    cook(client, maman, RID, C[0], {"duration_s": 900})
    out = client.get("/me/stats", headers=maman).json()
    assert out["cooks_count"] == 1 and out["total_seconds"] == 600


def test_counts_sorted_totals_and_estimates(client, settings):
    maman = register(client, settings, "maman")
    soeur = register(client, settings, "soeur")
    put(client, maman, name="Quiche", temps=20, temps_cuisson=40)   # stated: 60 min
    put(client, maman, rid=RID2, name="Salade")                    # states nothing
    cook(client, maman, RID, C[0], {"duration_s": 3000})           # measured
    cook(client, maman, RID, C[1])                                 # no duration: estimated 3600 s
    cook(client, maman, RID2, C[2])                                # no duration, nothing stated: unknown
    cook(client, maman, RID2, C[3], {"duration_s": 120})
    cook(client, maman, RID2, C[4], {"duration_s": 60})
    set_cooked_at(settings, C[4], datetime.now(timezone.utc) + timedelta(seconds=5))
    out = client.get("/me/stats", headers=maman).json()
    assert [(r["title"], r["count"]) for r in out["recipes"]] == [("Salade", 3), ("Quiche", 2)]
    assert out["measured"] == 3 and out["estimated"] == 1 and out["unknown"] == 1
    assert out["total_seconds"] == 3000 + 3600 + 120 + 60
    assert out["cooks_count"] == 5
    assert sorted(c["source"] for c in out["recent"]) == ["estimated", "measured", "measured", "measured", "unknown"]
    unknown = [c for c in out["recent"] if c["source"] == "unknown"]
    assert unknown[0]["seconds"] is None
    assert client.get("/me/stats", headers=soeur).json()["cooks_count"] == 0  # nobody else's cooks


def test_recent_window_and_estimate_cap(client, settings):
    maman = register(client, settings, "maman")
    put(client, maman, temps=600, temps_cuisson=0)  # 10 h stated: capped like a measured one
    cook(client, maman, RID, C[0])
    cook(client, maman, RID, C[1], {"duration_s": 300})
    set_cooked_at(settings, C[1], datetime.now(timezone.utc) - timedelta(days=20))
    out = client.get("/me/stats", headers=maman).json()
    assert [c["source"] for c in out["recent"]] == ["estimated"] and out["recent"][0]["seconds"] == stats.MAX_COOK_S
    assert out["total_seconds"] == stats.MAX_COOK_S + 300  # the old one still counts all-time


def test_undone_cook_and_deleted_recipe_leave_no_trace(client, settings):
    maman = register(client, settings, "maman")
    put(client, maman)
    put(client, maman, rid=RID2, name="Autre")
    cook(client, maman, RID, C[0], {"duration_s": 100})
    cook(client, maman, RID2, C[1], {"duration_s": 200})
    client.delete(f"/recipes/{RID}/cooks/{C[0]}", headers=maman)
    client.delete(f"/recipes/{RID2}", headers=maman)
    out = client.get("/me/stats", headers=maman).json()
    assert out["recipes"] == [] and out["recipes_count"] == 1          # deleted recipe leaves the list
    assert out["total_seconds"] == 0 and out["cooks_count"] == 0       # deleting a recipe removes its cooks
