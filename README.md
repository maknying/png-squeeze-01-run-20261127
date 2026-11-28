# PNG Squeeze — smallest lossless PNG for screenshots

[![png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/maknying/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/maknying/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the
smallest PNG it can. Entry for the
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty on [make.fun](https://make.fun).

## How it works

`main.ts` (Node 22, built-ins only) answers all 8 instances of a set in one
run: it decodes each stored RGBA PNG, then searches for the smallest exact
re-encoding:

- **Colour-type reduction** — palette (≤256 colours, ordered by count or by
  luminance, with tRNS for transparent entries), grey, grey+alpha, RGB, RGBA,
  plus a tRNS transparent-key form when the image has a single transparent
  colour.
- **Per-row filter choice** — fixed None / Up / Paeth, an entropy-cost
  adaptive choice, and brute-force by real deflate cost for palette and grey
  forms.
- **DEFLATE ladder** — every candidate is ranked at zlib level 6, the best
  few at level 6 with both default and filtered strategies, the best two at
  level 9, and the winner is also tried as a block-split stream (separate
  Huffman tables every 60 / 90 / 120 rows via `Z_SYNC_FLUSH`).
- **Verification** — the chosen file is decoded again and compared pixel for
  pixel (including fully-transparent pixels' colours) before it is written;
  any mismatch falls back to fixed-Paeth RGBA.

Fixed work only — no clock, no environment input — so two runs write
byte-identical outputs. Whole practice set runs in ~23 s (limit 60 s).

## Practice-set score (kit scorer)

| instance | theme | bytes | points (of 1000) |
| --- | --- | --- | --- |
| i001 | flat | 12,374 | 724 |
| i002 | rich | 51,247 | 713 |
| i003 | alpha | 106,145 | 677 |
| i004 | grey | 105,517 | 697 |
| i005 | flat | 16,385 | 748 |
| i006 | rich | 177,125 | 696 |
| i007 | alpha | 60,495 | 706 |
| i008 | grey | 24,505 | 724 |

**Total: 710,712** (house baseline fixed-paeth 1.0.0: 420,399 on the same set).

## Run it

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

With `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` set, those directories are
used instead (as the kit's starter does).
