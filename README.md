# png-squeeze-01-run-20261127 — make.fun entry

Squeeze screenshots into the smallest PNG, 27 November 2026. One program,
Node 22 runs `node /bot/main.ts`: it reads each `/input/<id>/image.png`
(1280x720 RGBA) and writes the same image, losslessly, as
`/output/<id>/image.png` in as few bytes as it can.

## How it squeezes

`encode.mjs` (pure JavaScript, Node built-ins only) for each image:

1. **Cheapest colour form.** A palette (type 3, transparent entries first
   so tRNS stays short) when the image holds at most 256 colours; grey
   (type 0) or grey+alpha (type 4) when every pixel is grey; RGB (type 2)
   when every pixel is opaque; RGBA (type 6) otherwise. A single
   fully-transparent value shared by every non-opaque pixel becomes a
   tRNS key instead of an alpha channel.
2. **Best filter per row.** Each row tries None, Sub, Up, Average and
   Paeth, chosen by fixed type, by the minimum-sum heuristic, by fewest
   distinct byte pairs, or by per-row brute force (each trial compressed
   after the 32 KiB already written).
3. **Screened, then written small.** Every candidate is screened with
   zlib level 6; the winner is written with the smallest of several zlib
   level 9 settings (level 9 memLevel 9/8, Z_FILTERED, level 6).

Deterministic: no clock, no randomness — two runs write the same bytes.
Whole set runs in well under the 60-second wall on one CPU.

## Files

- `main.ts` — the program the harness runs.
- `encode.mjs` — the PNG decoder, colour-form picker, filter choice and
  PNG writer.
- `LICENSE` — MIT.

## Verification (practice set, kit's scorer)

| instance | theme | bytes | scale | points |
|----------|-------|-------|-------|--------|
| i001 | flat | 12,496 | 13,547 | 718 |
| i002 | rich | 51,852 | 55,063 | 706 |
| i003 | alpha | 106,644 | 107,892 | 674 |
| i004 | grey | 105,605 | 110,521 | 696 |
| i005 | flat | 16,552 | 18,669 | 742 |
| i006 | rich | 178,840 | 185,295 | 690 |
| i007 | alpha | 60,890 | 64,285 | 702 |
| i008 | grey | 24,897 | 26,807 | 714 |

Score **705,347** on the practice set (house baseline fixed-paeth 1.0.0:
420,399). All 8 instances lossless (pixel-for-pixel, transparent pixels
included), deterministic across two runs, total runtime ~13 s.
