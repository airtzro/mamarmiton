"""Regression tests for the 2026-12-12 code review: quota holes, stale reset links, partial admin writes,
the last-admin race and the session cap."""

import sqlite3

import pytest

from mamarmiton_server import accounts, api, db, tiers

from test_api import PASSWORD, RID, RID2, client, jpeg_bytes, put, register, settings  # noqa: F401
from test_admin import NEW_PW, admin_headers, maman, reset_token  # noqa: F401


def upload(client, headers, rid=RID):
    return client.post(f"/recipes/{rid}/images", files={"file": ("a.jpg", jpeg_bytes(), "image/jpeg")}, headers=headers)


def set_storage_mb(settings, username, extra_mb):
    conn = sqlite3.connect(settings.db_path)
    conn.execute("UPDATE users SET storage_extra_mb = ? WHERE username = ?", (extra_mb, username))
    conn.commit()
    conn.close()


def test_editor_upload_counts_against_the_owner(client, settings, monkeypatch):
    a, b = register(client, settings, "alice"), register(client, settings, "bob")
    assert put(client, a).status_code == 200
    client.put(f"/recipes/{RID}/shares/bob", json={"can_edit": True}, headers=a)
    monkeypatch.setattr(tiers, "MB", 1)  # limits counted in bytes: the owner's book has room for nothing
    settings.max_storage_mb = 1
    set_storage_mb(settings, "bob", 10_000_000)  # the editor's own room must not matter
    assert upload(client, b).status_code == 413
    assert upload(client, a).status_code == 413


def test_variant_photos_respect_the_storage_quota(client, settings, monkeypatch):
    a = register(client, settings, "alice")
    assert put(client, a).status_code == 200
    assert upload(client, a).status_code == 201
    monkeypatch.setattr(tiers, "MB", 1)
    settings.max_storage_mb = 1
    r = client.post(f"/recipes/{RID}/variant", headers=a)
    assert r.status_code == 413
    conn = sqlite3.connect(settings.db_path)
    assert conn.execute("SELECT COUNT(*) FROM recipes").fetchone()[0] == 1  # nothing half-made
    conn.close()
    assert sorted(p.name for p in settings.images_dir.iterdir()) == [RID]  # no orphan folder


def test_undoing_a_delete_respects_the_recipe_limit(client, settings, monkeypatch):
    monkeypatch.setattr(api, "MAX_RECIPES_PER_USER", 1)
    a = register(client, settings, "alice")
    assert put(client, a).status_code == 200
    assert client.delete(f"/recipes/{RID}", headers=a).status_code == 204
    assert put(client, a, rid=RID2).status_code == 200  # the freed place is taken
    assert put(client, a).status_code == 409  # bringing the old one back would go over the limit
    assert client.delete(f"/recipes/{RID2}", headers=a).status_code == 204
    assert put(client, a).status_code == 200  # with room, undo still works


def test_password_change_kills_pending_reset_links(client, settings, admin_headers, maman):
    token = reset_token(client, admin_headers)
    r = client.post("/me/password", json={"old_password": PASSWORD, "new_password": NEW_PW}, headers=maman)
    assert r.status_code == 204
    assert client.post("/auth/reset/check", json={"token": token}).status_code == 404


def test_admin_temporary_password_kills_pending_reset_links(client, settings, admin_headers, maman):
    token = reset_token(client, admin_headers)
    r = client.post("/admin/api/users/maman/password", json={"admin_password": PASSWORD}, headers=admin_headers)
    assert r.status_code == 200
    assert client.post("/auth/reset/check", json={"token": token}).status_code == 404


def test_refused_admin_change_writes_nothing(client, settings, admin_headers, maman):
    r = client.patch("/admin/api/users/maman", headers=admin_headers,
                     json={"display_name": "Renamed", "is_admin": True, "tier": "plus", "admin_password": "wrong"})
    assert r.status_code == 403
    conn = sqlite3.connect(settings.db_path)
    assert conn.execute("SELECT display_name, is_admin, tier FROM users WHERE username = 'maman'").fetchone() == \
        ("Maman", 0, "base")
    conn.close()
    r = client.patch("/admin/api/users/maman", headers=admin_headers,
                     json={"display_name": "Mamounette", "tier": "plus", "storage_extra_mb": 5})
    assert r.status_code == 200 and r.json()["display_name"] == "Mamounette"


def test_last_admin_cannot_be_deleted_even_directly(settings, client, admin_headers):
    conn = db.connect(settings.db_path)
    try:
        admin_id = conn.execute("SELECT id FROM users WHERE username = 'admin'").fetchone()[0]
        with pytest.raises(accounts.LastAdmin):
            accounts.delete_account(conn, settings, admin_id)
        assert conn.execute("SELECT COUNT(*) FROM users WHERE id = ?", (admin_id,)).fetchone()[0] == 1
    finally:
        conn.close()


def test_sessions_per_account_are_capped(client, settings):
    register(client, settings, "alice")
    for _ in range(40):
        assert client.post("/auth/login", json={"username": "alice", "password": PASSWORD}).status_code == 200
    conn = sqlite3.connect(settings.db_path)
    n = conn.execute("SELECT COUNT(*) FROM sessions s JOIN users u ON u.id = s.user_id "
                     "WHERE u.username = 'alice'").fetchone()[0]
    conn.close()
    assert n <= 30


def test_wrong_invite_is_refused_before_hashing(client, settings, monkeypatch):
    from mamarmiton_server import security
    called = []
    monkeypatch.setattr(security, "hash_password", lambda pw: called.append(pw) or "x")
    r = client.post("/auth/register", json={"invite": "AAAA-BBBB-CCCC-DDDD", "username": "eve",
                                            "password": PASSWORD, "accept_terms": True})
    assert r.status_code == 403 and called == []


# ------------------------------------------------ imports: hostile files must be cheap and never a 500
import io  # noqa: E402
import time  # noqa: E402
import zipfile  # noqa: E402

from mamarmiton import models  # noqa: E402
from mamarmiton.importers import documents, heuristic, web  # noqa: E402
from mamarmiton_server import safeweb  # noqa: E402

_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
_T = 'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"'


def _zip(name, xml):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as zf:
        zf.writestr(name, xml)
    return out.getvalue()


def _fast(fn, limit_s=2.0):
    start = time.monotonic()
    result = fn()
    assert time.monotonic() - start < limit_s
    return result


def test_deeply_nested_docx_is_refused_quickly():
    n = 20000  # took ~34 s before the depth limit
    xml = f"<w:document {_W}>" + "<w:p>" * n + "<w:r><w:t>x</w:t></w:r>" + "</w:p>" * n + "</w:document>"
    with pytest.raises(documents.DocumentError):
        _fast(lambda: documents.docx_text(_zip("word/document.xml", xml)))


def test_docx_text_box_paragraph_is_not_repeated():
    xml = (f"<w:document {_W}><w:p><w:r><w:t>out</w:t></w:r><w:r><w:p><w:r><w:t>in</w:t></w:r></w:p></w:r></w:p>"
           "</w:document>")
    assert documents.docx_text(_zip("word/document.xml", xml)) == "out\nin"


def test_odt_space_count_is_capped_and_garbage_tolerated():
    xml = f'<r {_T}><text:p>a<text:s text:c="999999999"/>b<text:s text:c="abc"/>c</text:p></r>'
    text = documents.odt_text(_zip("content.xml", xml))
    assert text.startswith("a ") and text.endswith("b c") and len(text) < 200


def test_utf16_xml_is_refused():
    xml = '<?xml version="1.0" encoding="UTF-16"?><a/>'.encode("utf-16")
    with pytest.raises(documents.DocumentError):
        documents.docx_text(_zip("word/document.xml", xml))


def test_heuristics_have_no_catastrophic_backtracking():
    assert _fast(lambda: heuristic.extract_times("four " * 20000)) == (0, 0)  # took ~54 s
    assert heuristic.extract_times("Cuire au four pendant 20 min.") == (0, 20)


def test_huge_numbers_never_raise():
    assert heuristic.find_servings("9" * 5000 + " personnes") is None
    assert heuristic.find_servings("Pour 6 personnes") == 6
    assert web.parse_duration("PT" + "9" * 400 + "H") == 0
    assert web.parse_duration("PT1H30M") == 90
    assert web._servings("9" * 5000) == 4
    assert web._servings(float("inf")) == 4
    assert web._servings(["x", "6 personnes"]) == 6
    assert heuristic.extract_times("préparation : " + "9" * 5000 + " min") == (0, 0)
    # models stays strict on purpose: a recipe saved with Infinity is a 422 (test_hardening)
    with pytest.raises(OverflowError):
        models.parse_minutes(float("inf"))


def test_import_parser_crash_is_422_not_500(settings, monkeypatch):
    from mamarmiton_server import importer as server_importer
    imp = server_importer.Importer(settings)

    def boom(*args, **kwargs):
        raise RecursionError("[[[[")
    monkeypatch.setattr(imp, "_run_url", boom)
    monkeypatch.setattr(server_importer.safeweb, "check_url", lambda url: None)
    with pytest.raises(server_importer.ImportProblem) as caught:
        imp.handle_url(1, "https://example.org/recette")
    assert caught.value.status == 422


def test_html_tag_stripping_is_linear():
    assert len(_fast(lambda: web._text("<" * 1_000_000))) == 1_000_000
    assert web._text("<b>Bon</b> &amp; chaud") == "Bon & chaud"


def test_deeply_nested_json_ld_is_skipped():
    assert web._json_blocks('<script type="application/ld+json">' + "[" * 100000 + "</script>") == []


def test_special_address_ranges_are_not_public():
    for address in ("fec0::1", "5f00::1", "192.88.99.1"):
        assert not safeweb.is_public(address)
    assert safeweb.is_public("93.184.216.34")
