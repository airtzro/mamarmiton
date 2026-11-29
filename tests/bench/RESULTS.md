# Import AI: benchmark results

Run with `python tests/bench/run_import_bench.py --model <file.gguf>` (4 CPU threads, one case at a time).
Six cases: a real two-column PDF, a prose recipe, an OCR-style text, a one-line ingredient list,
a non-recipe text, and a long beef stew. Score = checks passed / checks, on the merged recipe the user sees.

| Setup | Score | Time, 6 cases (desktop, 4 threads) |
|---|---|---|
| Rule-based reader only (no model) | 75% | 0 s |
| Qwen2.5 1.5B Q4_0, original prompt and settings | 86% | 67 s |
| Qwen2.5 1.5B Q4_0, revised code (this change) | 96% | 59 s |
| Qwen3 4B Q4_K_M, revised code (this change) | 99% | 118 s |

Translation (English recipe, answer must be in French): **not working yet**. Both models keep the
source language (the 1.5B scores 47% on it, the 4B 21%). French recipes are unaffected, so the
"always write in French" line stays in the prompt, but it is not a fix. Fixing it would need a
different approach (for example a translation step, or a model that handles it), which is not
worth it for French family recipes.

What changed in the code, and why it helps:
- greedy decoding (temperature 0) and no repeat penalty: copying names and numbers no longer fights the sampler;
- the answer is forced into the recipe schema (llama.cpp grammar): valid keys, integers, allowed types;
- a shorter prompt with explicit rules for types (Dessert, Casserole...) and "leave it empty rather than guess";
- an empty answer, or an answer whose ingredients are mostly absent from the text, counts as "no recipe";
- Qwen3 gets `/no_think` so it does not spend tokens on hidden reasoning;
- the context is 5120 tokens so the prompt, the 7,000-character input and the answer all fit.

## Timing on the NAS (not measured yet)

The desktop used for these numbers is a Ryzen 8700F (Zen 4, 5 GHz). The NAS has an i5-7300U
(2 cores, laptop class). Expect the NAS to be several times slower. The import timeout is 240 s
for everything including OCR, so the long recipe is the one to watch.

To measure on the NAS: check out this branch in the NAS clone (or copy `tests/bench/` and `mamarmiton/`),
copy the model file next to it, and run the benchmark with `--threads 4`. Keep the model only if the
long beef stew case finishes well under 90 s there.

Model files are not in git. The Qwen3 4B file is `Qwen3-4B-Q4_K_M.gguf` from Hugging Face (`Qwen/Qwen3-4B-GGUF`,
Apache-2.0). Set it on the server with `IMPORT_MODEL_PATH` in `server/.env`.
