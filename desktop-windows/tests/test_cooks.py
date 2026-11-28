from mamarmiton.cooks import MIN_COOK_SECONDS, bump, cook_line, counts_as_cooked, finish_message


def test_reading_quickly_is_not_cooking():
    assert not counts_as_cooked(30)
    assert not counts_as_cooked(MIN_COOK_SECONDS - 1)
    assert counts_as_cooked(MIN_COOK_SECONDS)


def test_messages_match_the_web_app():
    assert finish_message(1) == "Bon appétit ! Première fois pour cette recette."
    assert finish_message(3) == "Bon appétit ! C'était la 3e fois."
    assert finish_message(3, shown=False) == finish_message(0) == "Bon appétit !"
    assert cook_line(0) == ""
    assert cook_line(1) == "Faite une fois"
    assert cook_line(4, "garbage") == "Faite 4 fois"
    assert cook_line(2, "2026-11-12T18:00:00+00:00").startswith("Faite 2 fois · la dernière le ")


def test_bump():
    d: dict = {}
    bump(d, "a", 1, "2026-01-01T00:00:00")
    bump(d, "a", 1, "2026-02-01T00:00:00")
    assert d["a"] == {"count": 2, "last": "2026-02-01T00:00:00"}
    bump(d, "a", -1)
    assert d["a"]["count"] == 1
    bump(d, "a", -1)
    bump(d, "a", -1)
    assert "a" not in d
