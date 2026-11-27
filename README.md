# png-squeeze — smallest lossless PNGs for screenshots

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/gjszhub/png-squeeze-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/gjszhub/png-squeeze-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

One Node 22 program (`main.ts`, stdlib only) that re-encodes 1280x720 RGBA
screenshots into the smallest possible lossless PNGs. Deterministic: the same
input always writes byte-identical output (no clock, no random).

How it squeezes:

- Decodes the stored PNG to RGBA, then reduces the colour type where the
  image allows it: palette (ordered by count or by luminance, transparent
  entries first), grey, grey+alpha, RGB, or RGBA — plus a `tRNS` key when the
  image has exactly one fully-transparent value and no other alpha.
- Picks the filter per row from fixed filters 0–4, minimum absolute sum,
  fewest distinct byte pairs, or brute force: each candidate row is actually
  compressed with the previous 32 KiB as dictionary and the smallest wins.
- Screens every form × filter choice with zlib level 6, keeps the best three,
  and writes the winner with zlib level 9 (default and filtered strategies),
  whichever is smallest.

Practice set: **710,964 / 1,000,000** (8/8 exact), deterministic across two
runs, ~21 s for all 8 instances (limit 60 s). House baseline fixed-paeth
scores 420,399 on the same set.

Run it with `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` set; it reads
`$MAKEFUN_INPUT_DIR/<id>/image.png` and writes `$MAKEFUN_OUTPUT_DIR/<id>/image.png`.
