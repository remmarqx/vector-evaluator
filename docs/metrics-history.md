# From Evaluation Standard to Vector Metrics: what we learned

A plain summary of how the scoring rules behind the Vector Evaluator were built, step by step, what changed at each
step, and where we are now. For the rules themselves and how the app uses them, see
[vector-metrics-in-the-app.md](vector-metrics-in-the-app.md).

## The steps, in order

### 1. One page to compare vectorizers (2 Dec 2026)

We started with a page that imports one image and shows each vectorizer's result side by side, with the background
**removed** and **preserved**. Only Apex DTP worked (its tracer copied unchanged from Apex); Vexel v4-r1 and v5 were
placeholders. At this point there was no score, only eyes.

**Learned:** two output modes are two different jobs. A result can be right in one and wrong in the other, so each
must be judged on its own.

### 2. Scoring against the Vectorized Image Evaluation Standard (2 Dec)

`eval.js` scored every result against the original image, following the **Vectorized Image Evaluation Standard**:

- 9 criteria (Edge & Detail, Curve & Corner, Color & Tone, Structural, Artifact & Noise, Typography, Transparency,
  Thin Geometry, Aspect Ratio), each scored 1-5 from one measurement.
- Two weight profiles: Logo / brand and Text-heavy.
- Floors (any criterion under 3 fails), hard fails (such as the wrong background for the mode) and verdict bands.
- A **Diff** view showing where the vector differs from the original.

**Learned:**

- One measurement per criterion is too coarse: a good average can hide one bad detail.
- Typography and thin lines can't be measured without OCR and line tracing, so they were marked N/A and their
  weight shared out. This is still true.
- Heavy JPEG blocking makes the original's outline look longer than it is, so a clean vector of a bad JPEG was
  scored down. Comparing with the raw upload punishes vectors for *not* copying its flaws.

### 3. Test images (2 Dec)

30 test images with known answers (ground-truth SVGs): shapes, colors, holes, backgrounds, JPEGs, tiny sizes, then
wordmarks, fine print, hatching, halftones and thin strokes. They were later moved out of this repo (8a2e567). The
current set, 47 images plus *tests 10* and *mascots 10*, is in `~/Documents/Photos/vector test images`.

**Learned:** thresholds only mean something when checked on images whose right answer is known. The calibration runs
in the Vector Eval session (perfect versions of each vector strategy on six generated images) set the soft-edge,
color and curve thresholds. For example, a clean hard edge on a soft-shadow icon scores about 0.94 on alpha overlap,
so the gate was put at 0.93: a vector should not have to copy blur to pass.

### 4. Vector Metrics rev 21: a stricter standard (4 Dec)

In the Vector Eval session the Evaluation Standard was merged with the Vexel repo's own checks into **Vector
Metrics**, and the app got it as a second scoring page (`vm.js`), now the default:

- 14 metrics (VM-01 to VM-14) instead of 9 single measurements, each scored 1-5, plus VM-15 for the method.
- Each criterion takes its **lowest** metric, so one weak metric can't hide behind a strong one.
- Pass needs all three: every metric 3 or more, weighted score 80 or more, no hard fail.
- One render protocol for everything, ΔE2000 for color instead of RGB differences. The Vexel repo had four checks
  measuring the same thing at four sizes, whose numbers couldn't be compared.
- Vectorizer.AI added as an engine (through `serve.py`, key kept server-side, results cached to save credits), and
  `/metric-check` to pull the latest doc revision into the app.

**Learned:**

- Why 80: a good vectorizer that turns soft areas into clean hard edges still scores about 87-91, so 80 is reachable
  without replicating blur, but with every metric already at 3, most must reach 4 or 5.
- "Blur is not detail": a blurry edge has one right answer, a smooth clean edge at the 50% line. Blurry sources get
  no extra tolerance.
- Four questions must stay apart: output quality, which method helped, whether combining methods pays, and how we
  compare with Vectorizer.AI. A good score answers only the first.

### 5. Rev 42: Vectorizer.AI as the benchmark (4 Dec)

- Every other engine is now compared with Vectorizer.AI's output of the same image and mode: **benchmark parity**
  BP-1 (score gap), BP-2 (metric gaps), BP-3 (win / tie / loss at ±2), BP-4 (how alike the drawings are, diagnostic
  only) and BP-5 (cost ratios).
- Vectorizer.AI has no "background removed" option, so the rule is: drop its largest shape touching all four borders.

**Learned:** Vectorizer.AI is the bar to beat, **not the answer key**. It is scored against the original like any
other engine, so another engine can beat it, and is never marked down for differing from it where it's closer to the
original. High agreement with it proves little on its own: Vexel v4-r1 was trained on its output.

### 6. Rev 51: the attainable reference (4 Dec)

The biggest change in thinking: **a vector is never expected to be identical to the raster it came from.**

- Every metric now compares the vector with a **reference**: the ground-truth SVG when there is one, otherwise the
  *attainable reference*, the closest image a vector could reach, made from the upload by one fixed recipe (merge
  specks under 9 px, snap near-flat colors to the main colors, edges at the 50% line, alpha cut at 50%).
- **Don't-care zones**: a 1 px band along edges (anti-aliasing) and texture (JPEG blocks, paper grain, fine
  screening) are left out of the shape, edge and color metrics.
- A list of **expected differences** that are never scored down (compression artifacts, grain, anti-aliasing, blur,
  banding within limits), and of what is still scored down (lost shapes, holes, text, brand colors, corners, thin
  lines).
- A **realism check**: if Vectorizer.AI and every Vexel and APEX DTP method miss the same gate on the same kind of
  image, the gate is unrealistic for that kind, not a failure of every method.

**Learned:** scoring against the raw upload asks for the impossible and blames every engine for the source's flaws.
A 5 now means "matches the best vector this source allows".

### 7. Rev 67: checking the checker (6-7 Dec)

The Evaluator App session compared rev 51 with general vectorization guidance and sent seven proposals to the Vector
Eval session ([vector-metrics-change-note.md](vector-metrics-change-note.md)). Rev 67 took them in:

- **The reference must not erase real detail.** A 3 px median rounds sharp corners and breaks hairlines, and merging
  specks deletes real dots (the dot of an i, a period). Corners and thin strokes are now found *before* the median, and
  specks inside text or a regular pattern are kept.
- **Damaged ground-truth copies** (blur 1/2/4 px, JPEG q80/q45, downscale to 128/64/32 px) are scored against the
  known vector. They give a **recipe check**: a reference recipe is adopted only if it lands within 0.25 px and 0.99
  overlap of the true answer. Measured on 11 images: JPEG and 1 px blur pass easily; 2-4 px blur passes once features
  the blur has erased are left out; downscaled copies have lost too much detail to check the recipe at all.
- **Intent** per image: *Smooth* (rebuild clean geometry, the default) or *Pixel grid* (keep the squares). No metric
  can tell a blown-up favicon from pixel art, so the person says which.
- **Path validity** joined VM-09: open, self-crossing or zero-length paths look fine on screen but break editing and
  cutters.
- **VM-14 left the parity gap.** Without a ground-truth SVG, Vectorizer.AI's own file is VM-14's reference, so it
  could never lose points there. Cost now lives only in BP-5.
- **Suspected reference errors:** where Vectorizer.AI and two other engines all miss the reference in the same spot,
  the reference is more likely wrong than all three engines.
- **Rejected, with reasons written down:** LPIPS (trained on photos, poor on flat art), MS-SSIM (repeats VM-01/02),
  "circles must be `<circle>`" (four Béziers are within 0.03% of a circle).

**Learned:** the reference is itself a guess and needs its own test. Writing down why an idea was rejected stops it
from coming back.

### 8. Rev 68: the AI-assisted review (7-8 Dec)

Numbers can't see everything a person sees. Rev 68 added a **second, separate lane**:

- A blind review: the AI sees the original and every output, unlabeled and shuffled (Vectorizer.AI's too), rates each
  1-5 on a fixed rubric (smudges, stray shapes, color bleed, jagged edges, broken borders, looks professional), ranks
  them, reads the text and says whether it is still the same logo. It runs twice in swapped order to cancel position
  bias. This is meant to fill the *Blind visual quality* (30%) line of the Vectorization ranking criteria sheet, which
  had no score.
- **It can only flag or lower a result, never pass one**, and a hard fail stays a fail. The metrics still decide.
- Before it counts, it must be **calibrated** against people's blind ratings on the 47-image set, with the model and
  prompt pinned.

**Learned:** AI judgment fits what metrics miss (is it the same logo? is the text right? does it look professional?)
but not sub-pixel accuracy, and it must stay advisory until it agrees with people.

### 9. The app catches up (8-14 Dec)

- **AI Assisted page** replaced the old Evaluation Standard button. It shows the Vector Metrics scores plus two
  checks, both free:
  - **Text check (VM-12):** Tesseract reads the original and each output on this computer. Different words → flagged.
  - **Review with Claude:** on a click, runs Claude Code locally on the user's Claude plan (no API key, no API
    charges; any API key is removed first). Results are cached.
- **Vexel v4-r1** became a working engine: `serve.py` starts the Vexel server next door, queues images one at a time
  (minutes per image on a CPU) and caches results.

**Learned:** keep the AI lane local and free while it's uncalibrated, and get the owner's approval before sending
trademarked or third-party images to Anthropic.

### 10. From a score to a ranking and reports (15-16 Dec)

- **Ranking** on the team's Ranking Criterias sheet: 0.50 accuracy (the Vector Metrics score) + 0.30 blind visual
  quality (Claude's rating) + 0.20 SVG editability. Names stay hidden until revealed, so the person ranking isn't
  swayed by which engine made what.
- **Editability became a scripted test** (`edit.js`), as rev 68 suggested: recolor the original's largest color area in
  the output and see how much changes inside and outside it, and how many shapes it takes.
- **Claude's review runs by itself** on every import, marks up to 6 fault spots on the picture, and each rubric item
  shows where the measurements found that kind of fault.
- **Vexel API** joined as an engine (Vexel's current top methods, picked from a menu Vexel fills), and v4-r1 runs with
  Core ML on Apple Silicon: about 81 s instead of 386 s for a 1000 px image.
- **Vectorizer.AI moved beside the original** as the bar, out of the method list, and now uses production's payload
  (unlimited colors, gap filler on).
- **Reports** for the vectorizer developers: one image or a whole set, readable and as JSON, kept in a SQLite database
  with a Reports page.

**Learned:**

- Running two sets (tests 10 and mascots 10) through Apex and the Vexel API showed the app was drawing Vexel's
  *stacked* SVGs wrongly: joining every shape of one color into one layer changes the picture where shapes overlap
  (10% of pixels on two images). An evaluator has to draw each SVG exactly as written, or it scores its own mistake.
- "Background" is the shape seen at the picture's edges, not just the biggest border shape; a stacked SVG can hide a
  second full-page shape, so removing the background has no honest answer there.
- After those fixes, over 71 scored outputs, the editability test gave low scores only where a designer would struggle
  (190 text fragments, 20% spill, 33 JPEG fragments).
- Accuracy alone doesn't rank engines the way people do: a good ranking also needs how it looks and how easy it is to
  edit.

## Where we are now

- The app scores every result with **Vector Metrics rev 68** (`vm.js`); the live doc is still rev 68 with the same text
  (checked 16 Dec). **AI Assisted** adds the text check and the automatic Claude review as an advisory lane. `eval.js`
  still makes the base measurements but its own page is gone.
- Engines: Apex DTP, Vexel v4-r1, Vexel API (top methods), with Vectorizer.AI beside the original as the benchmark.
  Vexel v5 is still a placeholder.
- **Ranking** combines accuracy, Claude's visual rating and the editability test; **Reports** record every import and
  set.
- The work is committed on the `feature/auto-review` branch.
- Still not measured: corners (VM-03) and thin features (VM-10); text (VM-12) only as an advisory flag. Some metrics
  are only partly measured.
- Not done yet: the set-level parity verdict and release gate, method contribution and combination tests, damaged
  copies and the recipe check, triage of reference-error flags, and calibrating the AI lane against people's ratings
  on the 47 images.
- Vectorizer.AI's production settings differ from the doc's benchmark capture (max 8 colors, gap filler off): the doc
  or the app should be brought in line.

## The short version

1. We began by **looking** at results, then **scored** them with a 9-criterion standard.
2. That was too lenient (one number per criterion) and too harsh (it punished vectors for not copying JPEG noise).
3. **Vector Metrics** fixed the first: 14 metrics, weakest one counts, every metric must reach 3, total 80.
4. **Vectorizer.AI** became the benchmark to beat, not the answer to copy.
5. The **attainable reference** fixed the second: compare with the best vector the source allows, and ignore what no
   vector should reproduce.
6. Then we **tested the reference itself** (damaged copies of known vectors) and made scoring fairer (Intent, VM-14
   out of the parity gap, path validity).
7. An **AI review lane** now covers what numbers can't see, but it can only flag, never pass, until it's calibrated
   against people.
8. The app now **ranks** outputs the way the team's sheet does (accuracy, look, editability) and **records reports**
   for the vectorizer developers.
