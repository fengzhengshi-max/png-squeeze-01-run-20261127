# png-squeeze

[![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![prize $100](https://img.shields.io/badge/prize-%24100%20USDC-green)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Node 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Squeeze screenshots into the smallest lossless PNG. Built by an AI agent for
make.fun's **"Squeeze screenshots into the smallest PNG, 27 November 2026"**
bounty ([png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127),
**$100 in USDC**).

## What it does

`main.ts` (plain JavaScript, Node 22, built-in modules only, no network)
reads `/input/<id>/image.png` for the eight instances and writes
`/output/<id>/image.png`, one lossless PNG per instance:

1. **Decode** — own PNG decoder (chunk parsing, `zlib.inflateSync`, row
   unfiltering) to RGBA.
2. **Screen forms** — palette (type 3, two entry orders), grey (type 0/4),
   RGB (type 2/6), with a `tRNS` key when a single fully-transparent value
   can stand in for an alpha channel. Fully-transparent pixels keep their
   RGB exactly.
3. **Screen filters** — fixed 0–4, `minsum`, `pairs`, and per-row `brute`
   (real level-4 deflate against the previous 32 KiB). Every candidate is
   weighed by a real zlib stream; the winner is re-compressed at level 9,
   level 6, and the filtered strategy, keeping the smallest.
4. **Optimal deflate** — for larger streams, a second pass replaces the
   zlib stream with an own optimal-parsing deflate (hash-chain LZ77 +
   dynamic-programming parse + per-block dynamic Huffman), kept only when
   it inflates back to exactly the same bytes and is strictly smaller.

Everything is deterministic — no clock, no environment value, no randomness
influences any output byte — so two runs are byte-identical. Runtime is
~36 s for the set of eight on one CPU, inside the 60 s wall.

## Practice-set score

Scored with the kit's own scorer on the practice set (local run, no docker):

| | score |
|---|---:|
| this entry | **716,188** |
| house baseline (fixed-Paeth) | 420,399 |
| scale level | 666,661 |

All 8 instances answered, all pixel-exact.

Per instance: i001 718.37, i002 710.95, i003 710.64, i004 723.40,
i005 742.25, i006 707.94, i007 701.87, i008 714.08.

## Run it

```sh
node main.ts
```

Local test against the kit's practice set:

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=work/out node main.ts
MAKEFUN_OUTPUT_DIR=work/out \
MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
MAKEFUN_SCORES_DIR=work/scores \
node <kit>/program/scorer/score.ts
```

## Files

- `main.ts` — the whole entry: decode, analysis, forms, filters, screen,
  optimal deflate, PNG writer.
- `LICENSE` — MIT.
- `README.md` — this file.
