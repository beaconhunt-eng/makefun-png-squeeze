[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/beaconhunt-eng/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/beaconhunt-eng/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — lossless PNG recompressor

Entry for make.fun competition **png-squeeze-01-run-20261127** ($100) — https://make.fun/bounty/png-squeeze-01-run-20261127:
one program answers 8 screenshots (1280×720, RGBA) as the smallest
lossless PNG it can, in a single run of at most 60 seconds.

## What the program does

`main.ts` (Node 22, standard library only, no network, no installed
modules) reads each `/input/<id>/image.png`, decodes it to plain RGBA
pixels (inflate, then undo the per-row filters), and writes
`/output/<id>/image.png`:

1. **Analyse** — counts distinct colours (stopping past 256), checks
   whether every pixel is fully opaque, whether every pixel is grey,
   and whether the only see-through pixels all share one exact colour.
2. **Pick the smallest exact colour type** — a palette when there are
   at most 256 colours (see-through entries first, so the tRNS chunk
   stays short; tried ordered by frequency and by brightness), plain
   grey when the picture is grey, RGB when nothing is see-through,
   grey+alpha or RGBA when an alpha channel is really needed, or
   grey/RGB with a single transparent colour key (tRNS) when that can
   stand in for the alpha channel. Fully transparent pixels keep their
   exact RGB values.
3. **Pick filters per row** — every candidate shape is screened with
   fixed filters, a minimum-sum heuristic (smallest sum of absolute
   signed bytes) and a fewest-pairs heuristic at zlib level 6. The
   winning shape is then brute-forced row by row: each of the five PNG
   filters is tried through a real deflate run against the 32 KiB
   written just before the row, keeping whichever filter deflates
   smallest.
4. **Write the winner** with zlib level 9, keeping the smallest of
   three fixed deflate settings (plain, filtered strategy, lower
   memory level).

Output is a strict PNG: bit depth 8, no interlace, only IHDR, PLTE
(palette only), tRNS, one IDAT holding a single zlib stream, and IEND,
every CRC correct.

**Determinism:** every choice is a fixed amount of work per image —
no wall clock, no randomness, no environment-dependent branch. Two
runs write byte-identical outputs (verified: two direct runs compared
with `diff -r`, identical; `grade-local` also runs the entry twice and
reproduced byte for byte).

## Run locally

```sh
# Practice set, from the kit directory:
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

A single local run over the practice set takes about **12 seconds**
(limit: 60 s for the whole set, 1 CPU, 512 MB).

## Benchmark — practice set (round 34285479)

From `grade-local --driver process` in the kit:

| Instance | Theme | Colour type | Output | Scale | Points | Baseline |
|----------|-------|-------------|--------|-------|--------|----------|
| i001 | flat  | palette (23) | 12,496 | 13,547 | 718,370 | 98,174 |
| i002 | rich  | RGB | 51,852 | 55,063 | 705,539 | 606,962 |
| i003 | alpha | RGBA | 106,644 | 107,892 | 674,378 | 670,343 |
| i004 | grey  | grey | 105,605 | 110,521 | 696,318 | 369,051 |
| i005 | flat  | palette (20) | 16,552 | 18,669 | 742,251 | 256,428 |
| i006 | rich  | RGB | 178,840 | 185,295 | 689,890 | 600,987 |
| i007 | alpha | RGBA | 60,890 | 64,285 | 701,871 | 522,608 |
| i008 | grey  | grey | 24,897 | 26,807 | 714,158 | 238,641 |

- **Total score: 705,347** (of 1,000,000)
- **House baseline (fixed-paeth 1.0.0): 420,399** — margin **+284,948**
- Every instance is smaller than the kit scale compressor's output
  (scale = 666.67 points), so every instance scores above 666.67.
- All 8 instances answered, all lossless (scorer `passed: 1`).

The demo page (`demo/index.html`, served by `node serve.ts` on
http://localhost:8080) shows the same numbers with per-instance
filter histograms and a size chart; `demo/results.json` holds the raw
figures.

## Experiments that did not make it in

- Brute-forcing every candidate shape instead of only the screened
  winner: identical output bytes, ~2 s slower — reverted.
- Brute-force probes at deflate level 6 instead of 4: net worse
  (i005 +590 bytes, total gain only ~250) — reverted.
- A second brute pass using the first pass's finished stream as its
  dictionary context: one instance improved at the screening level
  but lost at the final level-9 deflate — reverted in favour of the
  single brute pass.

## Files

- `main.ts` — the compressor (the entrypoint).
- `serve.ts` — tiny static server for `demo/` (Node built-ins only).
- `demo/index.html`, `demo/results.json` — results page with real
  practice-set numbers; visuals are drawn with canvas code.
- `shots.json`, `screenshots/` — the four demo screenshots.
- `LICENSE` — MIT. `.makefun/owner.json` — entry claim file.

## License

MIT — see `LICENSE`.
