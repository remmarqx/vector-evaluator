# Vector Evaluator

Import one image and see what each vectorizer makes of it, side by side on one page:
the original, then each vectorizer's result with the background **removed** and with it **preserved**.

| Vectorizer | Status |
|---|---|
| Apex DTP | working: `vendor/apex/` |
| Vexel v4-r1 | placeholder |
| Vexel v5 | placeholder |

## Run it

Mac: double-click `start.command` (the first time: right-click > Open). It opens http://localhost:8765/.
Or in Terminal, in this folder: `python3 serve.py` (Windows: `python serve.py`), then open that address.

Needs only Python 3 (for the local web server) and a browser. Use Chrome: Apex's customers use it, and image
decoding and resizing differ a little between browsers, which changes the traced shapes.

## Apex DTP

`vendor/apex/vectorize.js` and `vendor/apex/eraser.js` are Apex's own files, copied unchanged; the commit is in
`vendor/apex/SOURCE.txt`. Apex doesn't need to be running.

`app.js` calls them the way Apex's Builder does for a customer's PNG / JPG upload (`colors: "auto"`):

- **Background removed:** the image drawn at Apex's working size (700-2000 px on its long side); the eraser's
  automatic guess (the border's color, flooded in from the edges) accepted as is, then traced with that mask.
  An image with no background to guess (a transparent PNG) is traced as it is, as the Builder does.
- **Background preserved:** traced with no eraser, so the background is traced as one of the colors.

## Evaluation

Right after each trace, `eval.js` scores the result against the original image, per the
[Vectorized Image Evaluation Standard](https://claude.ai/artifact/XC3wafUwuxE3DK9zMJYMKN) (revision of 2026-12-02): each
output mode scored on its own, each criterion 1-5 from a measured metric, the Logo or Text-heavy weights (sidebar),
floors (any criterion under 3 fails), hard fails, and the verdict bands. A criterion's score counts as score / 5 of its
weight.

Measured at the source's native size, the vector rendered in the source's frame:

| Criterion | Measured here |
|---|---|
| Edge & Detail | mean distance between source and render edge maps (both ways), leaving out band steps inside transition areas |
| Curve & Corner | outline length, vector ÷ source, each after a 3×3 median (shorter: corners rounded; longer: jagged) |
| Color & Tone | flat fills: ΔE2000 of each traced color's region; transition areas (smooth ramps in the source): mean / p95 ΔE2000. The lower score counts |
| Structural | SVG parses; hairline gaps between fills (with where); holes in source vs render (with where one was filled in or opened) |
| Artifact & Noise | paths under 4 px², per megapixel; node count |
| Transparency & Soft Transitions | soft IoU of the render's alpha against the source's alpha; with the background removed, its foreground; with it kept, the whole frame. Hard or soft alpha thresholds |
| Aspect Ratio | the vector frame's ratio against the source's; anything outside the viewBox |
| Typography, Thin Geometry | not measured (they need OCR and line tracing): N/A, their weight shared out |

Hard fail "wrong background for the mode": an opaque background left in the background-removed output, or the
background missing or replaced in the background-preserved one.

**Diff** shows in red where the render differs from the source by ΔE > 10. Not done here: detail retention %, corner
retention and angle, wobble, halo width, node ratio to a reference vector, the 4× render and the reviewer's visual check.
Known bias: heavy JPEG blocking lengthens the source's outline, so a clean vector of a quality-15 JPEG reads about 5%
short on Curve & Corner.

Not covered by the Apex runner: a customer's hand edits in the eraser or the color slider, and SVG / PDF uploads (Apex reads their
own shapes instead of tracing a picture).

## Vector Metrics

The **Vector Metrics** toggle in the top bar re-scores the same results against
[Vector Metrics](https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH) rev 42 (`vm.js`): 14 metrics scored 1–5, each
criterion taking its lowest metric, weighted by the Logo / Text-heavy profile. An image passes only when every metric
scores 3 or more, the weighted score is 80 or more and no hard fail fires (90+ Pass, 80+ Pass with notes, under 80
Conditional). VM-15 scores the method and isn't in the image score. VM-14 compares with Vectorizer.AI's output in the
same mode. Measured on first view, then cached.

Vectorizer.AI is the benchmark. Under every other engine the page shows **benchmark parity** against Vectorizer.AI's
output of the same image and mode: BP-1 score gap, BP-3 win (+2 or more), tie or loss (−2 or less), BP-2 the metrics
where it's behind or ahead, BP-4 how closely the two drawings agree (diagnostic only, measured at 1×), BP-5 segments,
size and time as ratios. The doc's set-level verdict (Ahead, At parity, Behind) needs a whole test set, so the page
doesn't give it.

Not measured (N/A, weight shared out): VM-03 corners, VM-10 thin features, VM-12 text (OCR), the reviewer's visual
check. Partly measured: VM-04 (no wobble or false circles), VM-08 (no halo), VM-09 (no sub-pixel gaps), VM-11 (no
slivers). Departures from the doc: the browser renders (not librsvg); edges are the boundaries between dominant colors at
up to 4× (capped at 4 MP), not Canny; gradient areas are left to VM-07; anti-aliased edge blends don't count as dominant
colors; a 4 or 2 is halfway between the doc's 5, 3 and 1 lines.

**`/metric-check`** (in Claude Code, in this folder) reads the doc again and compares it with `docs/vector-metrics.txt`,
the revision the app uses. Same: it says so and changes nothing. Different: it lists the changes and updates the app.

## Vectorizer.AI

Shown first, above Apex DTP. It's called the way Vexel calls it (`vexel/src/modules/upload/vectorizer-ai.service.ts`):
production mode, at most 8 colors, gap filler off, SVG, nothing kept on their side. **Each new image costs 1 API
credit**; `serve.py` caches results in `.cache/`, so importing the same image again is free.

The key never reaches the browser: `serve.py` adds it. Put Vexel's value in a `.env` file next to `serve.py` (it's
gitignored), then start the app with `start.command` (Windows: `start.bat`):

```
VECTORIZER_AI_KEY="Basic ..."
```

One call serves both panels. The API has no background option, so **Background removed** is the same SVG without its
largest shape touching all four borders, the rule Vector Metrics sets for the benchmark. Vector Metrics doesn't
re-run it for VM-15 (that would cost another credit).

## Test images

`test_sets/input/` holds the test images, one file each (PNG / JPG). Each has its known ground-truth SVG in
`test_sets/ground_truth/` (where one exists) and its details (colors, background, what it tests) in
`test_sets/manifest.json`. Import any of them with **Import Image…**.

- **01-19:** the images the evaluator was first tested with (shapes, colors, holes, backgrounds, JPEG, small sizes).
- **20-30:** logos with text and thin geometry, for Typography & Micro-Text and Thin Geometry & Patterns: serif and
  heavy wordmarks, ring text, fine print down to 10 px, tight counters, knockout and outline letters (20-24); hatching,
  halftone dots, pinstripes and monoline strokes (25-28); a JPEG and a small copy (29-30). Their manifest entries add
  `text` (the exact strings, for OCR), `thin_geometry` (stroke widths, pattern periods) and `profile`. Each input is
  Chrome's render of its ground-truth SVG, with text outlined to paths.
