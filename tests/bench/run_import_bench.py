"""Score the recipe-import AI on the cases in ``import_cases.json``.

Run it from the repository root, with the model file and the llama-cpp library installed::

    python tests/bench/run_import_bench.py --model model/qwen2.5-1.5b-instruct-q4_0.gguf
    python tests/bench/run_import_bench.py --rules-only     # the floor: no model at all

Each case is scored on the recipe the user would actually get: the model's answer merged with the
rule-based parser, exactly as ``pipeline.recipe_from_text`` does it. The score is the share of
checks passed (title, times, servings, types, each ingredient and its quantity, each key step).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from mamarmiton.importers import heuristic, llm, pipeline  # noqa: E402
from mamarmiton.models import Recipe, fold  # noqa: E402

CASES = Path(__file__).with_name("import_cases.json")


def norm(text: str) -> str:
    """norm() that also reads the ligature œ as oe (bœuf / boeuf)."""
    return fold(str(text).replace("œ", "oe").replace("Œ", "OE"))


def numbers(text: str) -> set[str]:
    return {n.replace(",", ".") for n in re.findall(r"\d+(?:[.,]\d+)?", text or "")}


def score_case(case: dict, recipe: Recipe | None, ai_data: dict | None) -> tuple[int, int, list[str]]:
    """Return (passed, total, failed-check labels)."""
    gold = case["gold"]
    passed, total, failed = 0, 0, []

    def check(label: str, ok: bool) -> None:
        nonlocal passed, total
        total += 1
        if ok:
            passed += 1
        else:
            failed.append(label)

    if gold.get("not_a_recipe"):
        check("not-a-recipe: no recipe from the model", ai_data is None)
        return passed, total, failed

    out_name = norm(recipe.nom)
    gold_name = norm(gold["nom"])
    check("nom", gold_name in out_name or out_name in gold_name)
    for key in ("temps", "temps_cuisson", "pour"):
        if key in gold:
            check(key, getattr(recipe, key) == gold[key])
    if "type_plat" in gold:
        check("type_plat", recipe.type_plat in gold["type_plat"])
    if "type_cuisson" in gold:
        check("type_cuisson", recipe.type_cuisson in gold["type_cuisson"])

    for item in gold["ingredients"]:
        keyword = norm(item["nom"])
        match = next((i for i in recipe.ingredients if keyword in norm(i.nom)), None)
        check(f"ingredient {item['nom']}", match is not None)
        if item.get("qty") and match is not None:
            check(f"quantity {item['nom']}", numbers(item["qty"]) <= numbers(match.quantite))

    steps = [norm(s) for s in recipe.etapes]
    for keyword in gold["etapes"]:
        check(f"step '{keyword}'", any(norm(keyword) in s for s in steps))
    return passed, total, failed


def run_case(case: dict, model, rules_only: bool) -> tuple[Recipe, dict | None]:
    text = case["text"]
    rules = heuristic.parse_recipe_text(text)
    if rules_only or model is None:
        return rules, None
    data = llm.ask_model(model, text)
    if not data:
        return rules, None
    return pipeline.merge(Recipe.from_dict(data), rules, text), data


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", type=Path, help="GGUF model file")
    parser.add_argument("--threads", type=int, default=4, help="CPU threads (the NAS has 4)")
    parser.add_argument("--rules-only", action="store_true", help="score the rule-based reader alone")
    parser.add_argument("--json", type=Path, help="also write the per-case results here")
    args = parser.parse_args()

    cases = json.loads(CASES.read_text(encoding="utf-8"))
    model = None
    if not args.rules_only:
        if args.model is None:
            parser.error("--model is required unless --rules-only")
        model = llm.load_model(args.model, n_threads=args.threads)

    results = []
    grand_pass = grand_total = 0
    total_seconds = 0.0
    for case in cases:
        started = time.monotonic()
        recipe, data = run_case(case, model, args.rules_only)
        seconds = time.monotonic() - started
        total_seconds += seconds
        passed, total, failed = score_case(case, recipe, data)
        grand_pass += passed
        grand_total += total
        pct = 100 * passed / total if total else 100
        print(f"{case['id']:<32} {passed:>2}/{total:<2} {pct:5.0f}%  {seconds:6.1f}s")
        for label in failed:
            print(f"    x {label}")
        results.append({"id": case["id"], "passed": passed, "total": total, "seconds": round(seconds, 1),
                        "failed": failed})

    print("-" * 60)
    print(f"TOTAL {grand_pass}/{grand_total} = {100 * grand_pass / grand_total:.1f}%   "
          f"time {total_seconds:.1f}s for {len(cases)} cases")
    if args.json:
        args.json.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
