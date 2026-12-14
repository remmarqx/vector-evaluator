# Proposed changes to Vector Metrics (against rev 51)

From the Evaluator App session, 2026-12-06. Paste into the Vector Eval session. Each item names the section, what changes and why.
Nothing here changes the core design: every method, Vectorizer.AI included, is rendered back and scored against the reference,
and Vectorizer.AI is the bar to beat, not the answer key.

## 1. Damaged versions of the ground-truth images

**Section:** Calibration and starter test set; How Vector Metrics evolves.

**Change:** For each of the 14 test images that have a ground-truth SVG (and the 6 generated images once the generator writes
SVGs), add damaged copies made by fixed steps: blur of 1, 2 and 4 px; JPEG q80 and q45; and a downscale to 32–128 px followed by
the usual upscale. Each copy is scored against its ground-truth SVG, which is the original vector, not against the attainable
reference.

**Why:** It tests the hardest case, a blurry or pixelated input whose clean answer is known exactly. It also covers EC-11
(upscaled favicon) and EC-25 (blurred edge), and gives item 2 its check.

## 2. Make sure the attainable reference doesn't erase real detail

**Section:** Reference image and expected differences → Attainable reference.

**Change:**
- Corners (turns of 40° or more that are a local maximum) and strokes under 2 px wide are detected on the raw upload,
  before the 3 px median. VM-03 and VM-10 match against those, not against the median-filtered reference.
- The noise step does not merge a speck under 9 px when it lines up with text (a dot, the period in ".com", a dot over an i) or
  is part of a regular pattern (VM-10's period test).
- Recipe check: on the damaged set from item 1, the attainable reference must land within VM-02 mean ≤ 0.25 px and VM-01
  ≥ 0.99 of the ground-truth render. A recipe change that fails this check is not adopted.

**Why:** A 3 px median rounds sharp corners and can thin out or break 1 px hairlines. Merging specks deletes real dots. A
method that keeps real detail is then marked down for it.

## 3. Record each image's intent

**Section:** Test image matrix; Method applicability.

**Change:** Add a per-image field: **Intent: smooth** (rebuild clean geometry, the default) or **Intent: pixel grid** (keep the
square pixels). For pixel-grid images, VM-04 is N/A and VM-03 expects 90° corners at every pixel step, as VTracer Pixel grid
already assumes. For smooth images, stair-steps fail VM-04 as they do today.

**Why:** No metric can tell a blown-up favicon (should come out smooth, EC-11) from pixel art (should keep its squares, EC-10).
Today the intent only lives in those two edge-case rows.

## 4. Invalid-geometry check

**Section:** The metrics (VM-14 Complexity); Hard fails.

**Change:** Read the SVG itself, not the render, and count:
- filled paths that cross themselves (where the fill rule then decides the result),
- zero-length segments and zero-length control handles on curves,
- unclosed subpaths inside filled shapes.

Report the count with VM-14: 0 scores 5; up to 1 per 50 paths meets the gate. Add one hard fail: **an unclosed subpath
in a filled shape**, because apps disagree on how to draw it.

**Why:** These look fine when rendered, so every render-based metric misses them. They still break editing, boolean operations
and CNC or plotter output.

## 5. Make VM-14 fair in the parity gap

**Section:** Vectorizer.AI benchmark → parity measures.

**Change:** BP-1 and BP-3 are computed on the weighted score with VM-14 left out, and its weight shared among the other metrics
for **both** sides. Cost against the benchmark stays in BP-5. Where a ground-truth SVG exists, VM-14 is still scored for every
method against that SVG, Vectorizer.AI included, and may enter BP-1.

**Why:** Without a ground-truth SVG, Vectorizer.AI is the VM-14 reference, so it can never lose points there while every other
method can. That tilts BP-1 in its favour by up to the full VM-14 weight.

## 6. Use agreement to check the reference

**Section:** Vectorizer.AI benchmark → BP-4.

**Change:** BP-4 stays diagnostic only, but add one rule: when Vectorizer.AI and at least two other methods all miss the
reference (VM-01 or VM-02 below the gate) in the same area, mark that area as a suspected reference error. A reviewer confirms or
clears it before those images' scores are used for a release or a parity verdict. Confirmed cases go into the recipe check from
item 2.

**Why:** When every method gets the same spot "wrong", the reference recipe is more likely at fault than every method at once.

## 7. Write down what was rejected, and why

**Section:** Common ground → existing checks (the "Not measured anywhere" note).

**Change:** Add:
- **LPIPS:** not adopted. It needs a neural network, is trained on photos (poorly calibrated on flat art), and what it
  catches is already covered by VM-10 and VM-05/06.
- **MS-SSIM:** not adopted. It repeats VM-01 and VM-02 in a form that is harder to explain.
- **Circles must be `<circle>` elements:** not adopted. Four Bézier curves are within about 0.03% of a true circle. VM-04's rule,
  a circle only where the source has one and no false circles, is the test that matters.

**Why:** Each comes up in general vectorization guides. Writing down why it was left out stops it from being proposed again.

---

## Correction to the Evaluator App session

The doc already gives 14 of the 26 test images a ground-truth SVG. That session said there were none. The Evaluator App has none
because it vectorizes single uploads, not the test set. Item 1 builds on those 14 images. It does not start a new set.
