# Vector Metrics in the Evaluator App

**Version in use:** Vector Metrics **rev 68**, written in the Vector Eval session.
Source: [Vector Metrics doc](https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH). The app's copy of that revision's text
is [vector-metrics.txt](vector-metrics.txt); the code is [vm.js](../vm.js) (its `// Vector Metrics rev:` line says the
revision). How we got here: [metrics-history.md](metrics-history.md). The proposals behind rev 67:
[vector-metrics-change-note.md](vector-metrics-change-note.md).

## 1. What Vector Metrics is

One strict standard for judging any vectorization method: every SVG is drawn the same way and measured on 14
per-image metrics, grouped into 9 criteria, plus one method-level metric. Vectorizer.AI's output is the benchmark.

It answers four separate questions, and one never stands in for another:

| Question | Asks | In the app? |
|---|---|---|
| Output quality | How faithful is this vector to the source? | **Yes**, per image and mode |
| Benchmark parity | How does it compare with Vectorizer.AI's? | **Yes**, per image (no set-level verdict) |
| Method contribution | How much did each method in a pipeline help? | No: needs a test set and ablation runs |
| Combination efficiency | Does combining methods pay off? | No: same reason |

## 2. The rules

### What every result is compared with

Not the raw upload, but the **reference**, the closest image a vector can be expected to reach:

1. the **ground-truth SVG**, if one exists (14 of the doc's 26 test images have one; the app scores single uploads, so
   it never has one), otherwise
2. the **attainable reference**, made from the upload by a fixed recipe: specks under 9 px merged away, colors 2 px or
   more from an edge snapped to the nearest main color (within ΔE2000 6), edges at the 50% line after a 3 px median,
   alpha cut at 50%.

**Don't-care zones** (a 1 px band along edges, and texture such as JPEG blocks or paper grain) are left out of VM-01,
VM-02 and VM-06. The raw upload is used only for hard fails and VM-13.

### The 14 metrics (each scored 1-5; 3 is the gate)

| ID | Metric | Criterion | In the app |
|---|---|---|---|
| VM-01 | Shape overlap (IoU per color layer) | Edge & Detail | Measured |
| VM-02 | Boundary deviation (edge distance) | Edge & Detail | Measured |
| VM-03 | Corners kept and their angle | Curve & Corner | **N/A** |
| VM-04 | Curve smoothness (length ratio, wobble) | Curve & Corner | Partly: no wobble or false-circle check |
| VM-05 | Palette (each main color matched) | Color & Tone | Measured |
| VM-06 | Color fidelity (per-pixel ΔE2000) | Color & Tone | Measured |
| VM-07 | Tonal transitions (gradients) | Color & Tone | Measured |
| VM-08 | Alpha and soft edges | Transparency | Partly: no halo check |
| VM-09 | Holes, seams and path validity | Structural | Partly: no sub-pixel gaps |
| VM-10 | Thin features and patterns | Thin Geometry | **N/A** |
| VM-11 | Debris (stray specks, slivers) | Artifact & Noise | Partly: no slivers |
| VM-12 | Text (OCR) | Typography | **N/A** in the score; flagged on the AI Assisted page |
| VM-13 | Frame (aspect, clipping) | Aspect Ratio | Measured |
| VM-14 | Complexity vs Vectorizer.AI's output | Artifact & Noise | Measured |
| VM-15 | Stability and speed | method level | Not in the image score |

A metric that is N/A has its weight shared among the rest.

### Scoring and pass rule

- Each **criterion** takes the **lowest** of its metrics.
- Criteria are weighted by profile (chosen in the sidebar):

| Criterion | Logo / brand | Text-heavy |
|---|---|---|
| Edge & Detail | 15 | 10 |
| Curve & Corner | 15 | 15 |
| Color & Tone | 15 | 5 |
| Structural | 10 | 15 |
| Artifact & Noise | 10 | 10 |
| Typography | 10 | 20 |
| Transparency | 10 | 5 |
| Thin Geometry | 10 | 15 |
| Aspect Ratio | 5 | 5 |

- **Pass** needs all three: every metric 3 or more, weighted score 80 or more, no hard fail.

| Result | Verdict |
|---|---|
| 90-100, every gate met | Pass |
| 80-89, every gate met | Pass with notes |
| Under 80, every gate met | Conditional (touch up, re-score) |
| Any metric under 3, or a hard fail | Fail |

- **Hard fails** (fail whatever the score): an embedded bitmap, an SVG that doesn't parse or render, content clipped or
  aspect off by over 1%, the wrong background for the mode, wrong characters, a brand color off by ΔE2000 over 10, a
  file over 10× the reference or 50,000 nodes, and (for cutter, plotter or embroidery files only) an unclosed subpath
  in a filled shape.

### Benchmark parity (vs Vectorizer.AI)

| ID | Measure | Meaning |
|---|---|---|
| BP-1 | Score gap | our score − Vectorizer.AI's, both with VM-14 left out |
| BP-2 | Metric gaps | which metrics are behind or ahead |
| BP-3 | Win / tie / loss | win at +2 or more, loss at −2 or less |
| BP-4 | Agreement | how alike the two drawings are: diagnostic only, never a gate |
| BP-5 | Cost | segments, file size and time as ratios |

Vectorizer.AI is scored against the same reference like any engine, so it can be beaten. VM-14 (complexity) is left out
of BP-1 and BP-3 for both sides, because Vectorizer.AI's file is VM-14's own reference and it could never lose points
there; cost is compared in BP-5 instead.

### Since rev 67

- **VM-09** also reads the SVG's path data: subpaths left open, crossing themselves, or with a zero-length segment or
  handle. 0 is a 5; up to 1 per 50 paths meets the gate (provisional); more than 1 per 10 is a 1. An open path is a
  hard fail only for cutter, plotter or embroidery files, which the app doesn't make.
- **Intent** for every image: Smooth (the default) or Pixel grid, where VM-04 is N/A.
- Rev 68 adds an **AI-assisted review**: a second lane, reported apart from the metrics, that can flag or lower a
  result but never pass one. It rates outputs blind against the original, reads text for VM-12, checks the logo is
  still the same and explains failures. It must be calibrated against people's blind ratings on the 47-image set
  before it counts toward the ranking sheet's 30% Blind visual quality; until then it is advisory. The app's version
  is the **AI Assisted** page (section 3).
- Test-set only, not in the app: damaged copies of the ground-truth images, the recipe check, and flagging areas where
  every engine misses the reference as a likely reference error.

## 3. How the Evaluator App uses it

### The flow, for one imported image

1. **Import** an image. Each engine traces it twice: **Background removed** (M1) and **Background preserved** (M2).
   - **Vectorizer.AI**, the benchmark, is shown **with the original** in the sidebar (switch *Original |
     Vectorizer.AI*), not among the methods; its score shows only after **Score** is pressed. It is called with
     production's payload (unlimited colors, gap filler on; the doc's capture still says max 8 colors, gap filler off)
     through `serve.py`, which adds the API key and caches results in `.cache/` (each new image costs 1 credit). The
     API has no background option, so "Background removed" drops the background shape, the doc's rule.
   - **Apex DTP** runs in the browser, the way Apex's Builder runs it.
   - **Vexel v4-r1**: `serve.py` sends the image to a Vexel server (started from the `vexel` folder next to this one
     if it isn't running), one image at a time. The model takes minutes per new image on a CPU, so its panels fill in
     last (about 1½ minutes on an Apple Silicon Mac with Core ML, 6-8 minutes on a CPU); results are cached.
   - **Vexel API**: one of Vexel's current top methods per request, picked from a **Method** menu that Vexel itself
     fills, in seconds. Never cached; a mismatched method ID is refused and an input the method rejects (HTTP 422) is
     shown, not scored.
   - Vexel v5 is still a placeholder.
   - **Background removed**, for every SVG, drops the shape seen at the picture's edges. Shapes are drawn in their own
     order, because Vexel's VTracer methods stack them; a stacked SVG that hides a second full-page shape has no
     removed result.
2. **Measure.** `eval.js` makes the base measurements against the original. `vm.js` (`VM.measure`) builds the
   attainable reference and computes the Vector Metrics, once per result (`vmOf` in `app.js`), on first view, then
   cached. Vectorizer.AI is measured first, since the others are compared with it.
3. **Score.** `VM.score` applies the lowest-metric rule, the profile weights, the gates and hard fails, and gives the
   verdict.
4. **Compare.** Under every engine except Vectorizer.AI, `VM.parity` shows BP-1 to BP-5 against Vectorizer.AI's
   output of the same image and mode. Vectorizer.AI's own panel says it is the benchmark.
5. **Explain.** The ⓘ button next to the score explains the verdict, the points lost and the parity result in plain
   words. Details can be docked to just the score.
6. **Rank and report** (below): the Ranking combines accuracy, Claude's visual rating and an editability test, and
   every import is recorded as a report.

### On screen

- **Vector Metrics** is the page the app opens on. The **AI Assisted** button in the top bar shows the same scores plus
  the AI lane (below). The old Evaluation Standard page is gone; `eval.js` still makes the base measurements.
- **Profile** (Logo / Text-heavy) is in the sidebar and changes the weights at once.
- **Intent** (Smooth / Pixel grid) is under it: Pixel grid makes VM-04 N/A, for pixel art that should keep its squares.
- **Diff** shows where the vector differs from the original, colored by kind: missing, extra, color, or an edge moved
  by a pixel or less.
- **Where?** next to a metric paints in pink the spots where it found faults.
- Scrolling snaps each result row level with the original (or Vectorizer.AI) in the sidebar.

### The AI Assisted page

Same Vector Metrics scores, plus two checks shown as a separate lane under each verdict. Both are free (no API key, no
API charges). They can turn a result into **Flagged for review**, never raise it, and a Fail stays a Fail.

- **Text check (VM-12), automatic.** Tesseract reads the original and each output on this computer (`/api/ocr`; nothing
  leaves the machine). Only confident words of 2+ characters count. If the original has text and an output's words
  differ, it is flagged. Stylized lettering can be misread, which is why it flags rather than fails.
- **Claude review, automatic.** Once every engine has finished with an image, the app starts it by itself (no button;
  *Try again* if it fails). `serve.py` runs `ai_review.py`, which starts Claude Code on this computer with the user's
  Claude plan (it counts toward the plan's limits; any API-key variable is removed so it can't bill an API account).
  Claude gets the original and every output, unlabeled and shuffled, and runs twice in opposite orders. Each output
  gets a 1-5 rating, the six rubric scores, a rank, "same logo?", the text it reads, a plain reason and up to 6
  **findings**: boxes on the picture where it sees a fault (**Where Claude sees faults**; Claude's eye, approximate).
  Each rubric item is clickable and shows in pink where the *measurements* found that kind of fault (for example
  stray shapes → VM-11, jagged edges → VM-04/02). It is flagged when rated under 3, possibly not the same logo, or
  when the two passes differ by more than 1 point. Model (`claude-opus-5-5`) and prompt (`ai-review-3`) are pinned;
  changing either is a re-baseline. Results are cached.
- **Setup once per computer:** Tesseract and Claude Code (signed in). The app runs without them; the start scripts say
  what's missing.
- **Before importing:** the review now runs on every import, so every imported image goes to Anthropic. The sports
  marks are trademarks and image 47 is third-party: get the project owner's approval first. The text check stays
  local.

### The Ranking panel

**Ranking** (top bar) ranks one image's outputs on the team's Ranking Criterias sheet, each mode apart:

**combined = 0.50 × Accuracy + 0.30 × Blind visual quality + 0.20 × SVG editability** (each 0-100)

- **Accuracy** is the Vector Metrics score. An output that fails Vector Metrics is marked **Fails Vector Metrics ·
  Why?**, whatever its rank, with Simple and Technical reasons.
- **Visual** is Claude's blind rating on the sheet's anchors (5 = 100, 4 = 80, 3 = 50, 2 = 25, 1 = 0).
- **Editability** is the sheet's edit task, scripted (`edit.js`): the original's largest single-color area is recolored
  in the output and the two renders compared. Scored on how much of the area changed, how much outside it changed, and
  how many shapes it took. This is the doc's "better as a scripted check" idea (its VM-16 note), done in the app.
- A typed 0-100 replaces Visual or Editability. Scores within 2 points share a place.
- Names are hidden while the panel is open (Output A, B, C, shuffled per image) until **Reveal names**. Vectorizer.AI
  is the benchmark line under the ranked methods, not ranked among them.

### Reports

- **Report → This image**: one page per image with every output's scores, why it fails (simple and technical), every
  metric, Claude's review and marked picture, the AI Assisted verdict, the editability test, the Ranking, pictures of
  where each metric found faults, and the SVG.
- **Report → A set of images…**: runs several images through every engine and Claude's review in turn (it asks first:
  credits and Anthropic), behind a progress window, then sums up each method and mode across the set: averages, pass
  rate, place in the Ranking, the metrics it fails most, what's hard to edit, Claude's reasons.
- Reports open over the app (open in a new tab, export HTML, export JSON) and carry their numbers as JSON for tools
  and training.
- Every import (option, on by default) and every set is recorded in `.data/reports.db` (SQLite, not in git).
  **Report → All reports** lists Imports and Sets apart, with search, sort, archive and delete.

### Where the app differs from the doc

The app is a quick single-image checker in the browser, not the doc's full test harness:

- Rendering is the browser's, not librsvg; the source is upsampled bilinearly, not Lanczos; edge metrics run at up to
  4× (capped at 4 MP).
- Edges are the borders between main colors, not Canny edges; gradient areas are left to VM-07.
- Texture for don't-care zones is found by a simple neighborhood test, not a blocking or frequency test.
- A 4 or 2 is placed halfway between the doc's 5, 3 and 1 lines.
- No ground-truth SVGs, no reviewer check, no set-level parity verdict, and VM-15 isn't re-run for Vectorizer.AI or
  Vexel (it would cost another credit or several minutes).
- VM-12 is not scored: OCR only flags on the AI Assisted page. Corners and strokes found before the median (rev 67)
  would feed VM-03 and VM-10, which are N/A here; keeping specks inside character boxes would need OCR in the recipe.
- The AI lane isn't calibrated yet, and the reference-error triage needs the test set.
- Vectorizer.AI runs with production's payload (unlimited colors, gap filler on), not the doc's benchmark capture
  settings (max 8 colors, gap filler off).
- A set report sums up a set but doesn't give the doc's parity verdict (Ahead / At parity / Behind) or the release
  gate.

### Keeping it up to date

Run **`/metric-check`** in Claude Code in this folder. It reads the doc from the Vector Eval session, compares it with
`docs/vector-metrics.txt`, and either says the app is current or lists the changes and updates `vm.js`, `app.js`,
this text copy and the README.

## 4. Quick simplification

- **What it is:** a strict report card for a vector, 14 checks scored 1 to 5.
- **What it's compared with:** not the pixel-perfect original, but the best vector that original allows. Blur, JPEG
  noise and anti-aliasing aren't held against it.
- **How it passes:** every check at least 3, total at least 80, and none of the deal-breakers (embedded picture,
  wrong background, broken file, clipped content…).
- **The weakest link counts:** each criterion takes its worst check, so one bad area can't hide.
- **Vectorizer.AI is the bar to beat:** every other engine shows how far ahead or behind it is on the same image.
- **In the app:** import an image; Apex DTP, Vexel v4-r1 and a Vexel API method trace it with and without background,
  with Vectorizer.AI beside the original as the bar. Each result gets a score, a verdict, a parity line against
  Vectorizer.AI, and an ⓘ explanation.
- **Ranking:** half accuracy, 30% Claude's blind look, 20% how easy it is to recolor. Names stay hidden until you
  reveal them.
- **Reports:** every import and every set is saved, for the vectorizer developers.
- **AI Assisted:** a free text check and an automatic Claude review look at what numbers miss (wrong text, not the same
  logo, looks messy). They can only flag a result, never pass it, until they're checked against people's ratings.
- **Not yet checked by the app:** corners, thin lines and the human review; text only as a flag.
- **To update:** run `/metric-check`.
