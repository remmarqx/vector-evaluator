# Vector Evaluator

Import one image and see what each vectorizer makes of it, side by side on one page:
the original, then each vectorizer's result with the background **removed** and with it **preserved**.

| Vectorizer | Status |
|---|---|
| Vectorizer.AI | the benchmark: the API, through `serve.py`, shown with the original in the sidebar |
| APEX (new engine) and APEX classic | working: `vendor/apex/` |
| Vexel v4-r1 | working: a running Vexel server, through `serve.py` |
| Vexel API | working: each of Vexel's current top methods (13 today), its own engine |
| Vexel v5 | placeholder |

What it does, in short (each has its own section below):

- **Vector Metrics** scores every output 1-5 on 14 metrics against the best vector the original allows, with
  benchmark parity against Vectorizer.AI. Plain-words guides: [docs/vector-metrics-in-the-app.md](docs/vector-metrics-in-the-app.md)
  and [docs/metrics-history.md](docs/metrics-history.md).
- **AI Assisted** adds a local text check and an automatic, blind Claude review that can only flag a result.
- **Ranking** ranks the outputs blind: 50% accuracy, 30% Claude's visual rating, 20% a scripted editability test.
- **Report** saves one image or a whole set for the vectorizer developers (HTML and JSON); **All reports** lists every
  recorded import and set.

## Run it

Mac: double-click `start.command` (the first time: right-click > Open). It opens http://localhost:8765/.
Or in Terminal, in this folder: `python3 serve.py` (Windows: `python serve.py`), then open that address.

Needs only Python 3 (for the local web server) and a browser. Use Chrome: Apex's customers use it, and image
decoding and resizing differ a little between browsers, which changes the traced shapes.

Scrolling the results comes to rest with a row's canvases level with the original's in the sidebar, so each result
sits right beside it. The sidebar's canvas never moves: only the part from Algorithm filter down scrolls (gentle snapping: long score details still scroll freely; a narrow window, where the original sits
above the results, doesn't snap).

## Importing an image

**Import Image ▾ → Single image…** takes a **PNG, JPG (JPEG) or SVG**, up to 20 MB, and shows it at once as the original. Each file is
checked by what's inside, not its name: a renamed text file, a web page saved as `.svg`, a WebP or GIF, an empty or
damaged file, or one over 20 MB is refused with the reason, and the image already on screen stays.

**An SVG is the truth, not vectorized.** No vectorizer runs (no Vectorizer.AI credit, no Vexel call): the original
shows the SVG itself, and every engine's panels, in both modes, show that same file as the browser draws it, gradients,
clip paths, strokes and all (its shapes, as the app reads them, show in Wireframe). Each is measured as the file itself,
drawn the same way as the original (pixel for pixel the same), and the metrics treat the file as its own reference: no
"attainable reference" recipe (that smooths away specks in a raster, and would count the file's real small details as
debris), its colors as drawn, its own frame, edges at 4× from the file at 4×; its own path construction (e.g. zero-length
segments) and VM-15 are noted, not counted. So it scores 100, and the Ranking, Claude's review and the report follow
from there: the truth compared with the truth. Checked on the 44 readable ground-truth SVGs of the test sets: all 100.
Any script inside an SVG never runs and it can't load anything from the web. An SVG with `<text>`, embedded pictures or
`<use>` references isn't read yet (convert its text to outlines). **Import Image ▾ → Set of images…** checks each file the
same way and marks a refused one as an error.

The SVG reader (also used for every engine's SVG) reads paths, rects, circles, ellipses, polygons, polylines and lines;
a stroke in another color than the fill (an outline, a line) is kept as its own outline layer; numbers like `1e-4` are
read as numbers (they used to be taken for commands, which bent the shape after them; no cached engine output used them).

## Progress toast

While a single import works, a small notice at the bottom right (left of the Ranking when it's open) says what's left
and for how long: reading the image, then *Vectorizing and scoring: k of n results ready*, then *Claude is reviewing the
results*, then *Recording the report*. It has no close button: it goes only when everything is done, after a moment
saying *Done* with the time it took. Engines chosen after an import bring it back while they run. A set has its own
progress window instead.

## Engines run side by side

On import every engine starts at once (the Vectorizer.AI, Vexel API and v4-r1 calls go out while Apex traces), and each
engine and mode is its own track: drawn and scored as soon as it's back, never waiting for another. What still waits,
because it has to:
- a **Background removed** result is *scored* (not fetched) after Apex's guess of the background, which it's scored
  against: a few seconds;
- scoring runs one result at a time, as it all runs in this page (about a second each);
- once Vectorizer.AI's result is in, the others are scored again with it (VM-14 compares with it);
- **Claude's review** starts when every engine has finished or given up, as it compares them all.

Each engine has a time limit: APEX 4 minutes, APEX classic 1, Vectorizer.AI 3, the Vexel API 200 seconds, v4-r1 15 minutes (`TIMEOUT` in
`app.js`). Past it the panel says *Timed out: no result from … within …*, a late answer is ignored, and the report keeps
the reason, as it does any engine's error. Images in a set still run one after another: v4-r1 traces one image at a time
anyway, so side by side wouldn't be faster.

## APEX (new engine) and APEX classic

`vendor/apex/` holds APEX's own vectorizer, copied unchanged from its `main` branch (the commit is in
`vendor/apex/SOURCE.txt`): `vectorize.js`, the background eraser, and the **new engine** (the Vectorizer project's,
0.1.0, in `engine/`, run in a background worker by `engine-worker.js`). APEX doesn't need to be running.

Since Dec 7 APEX's Builder traces with the new engine by default, and can still use its **classic** one
(`?vectorizer=classic`). The evaluator runs both, the way the Builder does for a customer's PNG / JPG upload
(`colors: "auto"`, through `DTP.Vectorize.traceAsync`):

- **APEX**: the new engine, 15–40 s an image (up to about 1 GB in its worker), time limit 4 minutes. Not re-run for
  VM-15 (another 15–40 s).
- **APEX classic**: the classic engine, a second or two; its eraser's background guess and the source's colors are
  the ones the page uses (the other engines' Background removed results are scored against that guess).
- **Background removed:** the image drawn at APEX's working size (700-2000 px on its long side); the eraser's
  automatic guess (the border's color, flooded in from the edges) accepted as is, then traced with that mask and the
  original picture as `source` (which the new engine reads at its own size). An image with no background to guess (a
  transparent PNG) is traced as it is, as the Builder does.
- **Background preserved:** traced with no eraser, so the background is traced as one of the colors.

Reports made before Dec 21 name it "Apex DTP": that was the classic engine of an earlier APEX copy.

## Evaluation

The page no longer shows this standard: its button is now **AI Assisted** (below). `eval.js` still makes these
measurements, which Vector Metrics builds on.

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
[Vector Metrics](https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH) rev 68 (`vm.js`): 14 metrics scored 1–5, each
criterion taking its lowest metric, weighted by the Logo / Text-heavy profile. An image passes only when every metric
scores 3 or more, the weighted score is 80 or more and no hard fail fires (90+ Pass, 80+ Pass with notes, under 80
Conditional). VM-15 scores the method and isn't in the image score. VM-14 compares with Vectorizer.AI's output in the
same mode. VM-09 also reads the path data itself: subpaths left open, crossing themselves or with a zero-length segment
or handle (0 is a 5, up to 1 per 50 paths meets the gate, a provisional limit). The sidebar's **Intent** switch says
what a clean vector of this image looks like: Smooth (default; stair-steps fail VM-04) or Pixel grid (keep the square
pixels; VM-04 is N/A). Measured on first view, then cached.

Results are compared with the **attainable reference**, the closest image a vector can be expected to reach, made from
the upload by the doc's fixed recipe (v1 in `vm.js`): a 3 px median, specks under 9 px merged into their surroundings,
colors 2 px or more from an edge snapped to the nearest main color within ΔE2000 6, alpha cut at 50%. A 1 px band along
edges and texture (blocking, grain, fine screening) are don't-care zones, left out of VM-01, VM-02 and VM-06. VM-04 and
VM-11 use the reference too; hard fails and VM-13 use the raw upload. The app has no ground-truth SVGs, which the doc
would use first. Shortcut: texture is found as unsnapped pixels whose 3×3 neighbourhood varies, not a block or frequency
test.

Vectorizer.AI is the benchmark. Under every other engine the page shows **benchmark parity** against Vectorizer.AI's
output of the same image and mode: BP-1 score gap (both scores with VM-14 left out, since Vectorizer.AI's file is its
reference; cost is in BP-5), BP-3 win (+2 or more), tie or loss (−2 or less), BP-2 the metrics
where it's behind or ahead, BP-4 how closely the two drawings agree (diagnostic only, measured at 1×), BP-5 segments,
size and time as ratios. The doc's set-level verdict (Ahead, At parity, Behind) needs a whole test set, so the page
doesn't give it.

Not measured (N/A, weight shared out): VM-03 corners, VM-10 thin features, VM-12 text (OCR), the reviewer's visual
check. Partly measured: VM-04 (no wobble or false circles), VM-08 (no halo), VM-09 (no sub-pixel gaps), VM-11 (no
slivers). The doc's AI-assisted review is the AI Assisted page (below). Not applied: the damaged ground-truth copies, recipe check and per-area reference-error flags need the test set;
its pre-median corner and stroke detection feeds VM-03 and VM-10, both N/A here; keeping specks inside OCR character
boxes needs OCR. Departures from the doc: the browser renders (not librsvg); edges are the boundaries between dominant colors at
up to 4× (capped at 4 MP), not Canny; gradient areas are left to VM-07; anti-aliased edge blends don't count as dominant
colors; a 4 or 2 is halfway between the doc's 5, 3 and 1 lines.

In plain words: [docs/vector-metrics-in-the-app.md](docs/vector-metrics-in-the-app.md) (the rules and how the app
uses them) and [docs/metrics-history.md](docs/metrics-history.md) (how we got here).

**`/metric-check`** (in Claude Code, in this folder) reads the doc again and compares it with `docs/vector-metrics.txt`,
the revision the app uses. Same: it says so and changes nothing. Different: it lists the changes and updates the app.

## Ranking

**Ranking** (top bar) opens **Ranking for this image**, a slim panel on the right that ranks the imported image's
results on the team's Ranking Criterias sheet: **combined = 0.50 × Accuracy to original + 0.30 × Blind visual quality +
0.20 × SVG editability**, each 0-100. Its ⓘ explains it in plain words. Laid out like Vexel's ranking, cut to what a side
panel needs: a place badge (1 gold, 2 silver, 3 bronze), the name with its tags, and a bar with the combined score, and
under it the three scores. A **Both | Removed | Kept** switch under the title shows both modes in one list (each
result tagged **Removed**, background taken out, or **Kept**, each scored against the matching original), or one of
them, with places counted within what's shown; it's remembered in this browser. By default it lists only the results
there are: a method with none (an error, a time-out, a rejection, or not back yet) is left out, with a line saying how
many; **Methods with no result** lists them too. **Open in a new tab ↗** shows the whole Ranking in a page of its own
(`ranking.html`), with the same rows and options and more room: it follows the evaluator live, its rows open and its
typed scores count in the evaluator, and it picks the evaluator up again after a reload. A combined score shows only once all three are in; scores within
2 points share a place (`2=`). Click a result (or Enter) for its details: why it fails, the editability test, and the
boxes for your own scores.

- **Accuracy** is the output's Vector Metrics score. An output that fails Vector Metrics is tagged **Fails**, whatever its
  rank; its details give the reasons, *Simple* (what you'd see) or *Technical* (each metric, its score, what was measured
  and the gates), the same choice as the details' ⓘ.
- **Visual** is Claude's blind rating, put on the sheet's anchors (5 = 100, 4 = 80, 3 = 50, 2 = 25, 1 = 0; halves in
  between). Claude's review starts by itself once every engine has finished with the image (see AI Assisted).
- **Editability** is the sheet's edit task, scripted (`edit.js`): the original's largest single-color area (its background
  left out) is found, the output's shapes of that color are recolored, and the two renders are compared at up to 400 px.
  Scored on the anchors from how much of the area changed (97% for 100, 90% for 80, 70% for 50) and how much outside it
  did (2% / 5% / 15% of its size), capped at 80 when the area takes over 3 shapes a piece and 50 over 10. Its numbers show
  when you point at the Editability bar. An output with no shape in that color scores 0.
- A 0-100 typed in a result's details replaces either (marked "yours"). The panel says when Claude's review is running.

Each result shows its engine's name. (Claude's own review stays blind: it sees the outputs unlabeled and shuffled.)
Vectorizer.AI isn't ranked among the methods: it's the **benchmark**, both modes under the line at the
bottom, scored the same way (type its Visual and Editability too) so the methods can be read against it. Typed scores belong to the image and clear
on the next import.

## Developer report

**Import Image ▾** (top bar) asks what to import: **Single image…** or **Set of images…**, and below them **Record in
Reports** (on by default). The report of what was imported is made when it's done, and shown only when asked:
**View report ▾** (top bar) offers **This image's report** (greyed out while an import runs; *This set's report* after a
set) and **All reports** (the Reports page, in a new tab). It's written for the people who build the vectorizers (and for AI training):

- **A single image**: one HTML page with each output's scores (Accuracy, Visual, Editability, combined), why it fails in plain
  words and technically (each metric, what was measured, its gates), Claude's review and the places it marked, the AI
  Assisted verdict (with the text check), the editability test, every metric, the Ranking (each method's place in both
  modes, the benchmark under the line), and pictures: the output, where each metric under 5 found its faults (pink, as
  **Where?**) and where Claude sees faults. Its SVG is in it too.
- **A set of images**: pick several images; it asks first (new images cost Vectorizer.AI credits and go to Claude).
  Each then runs through every engine and Claude's review, one at a time, behind a window that blocks the app and shows
  each image's state (waiting, vectorizing *k* of *n* results, Claude reviewing, done, or why not) and the overall
  progress. **Stop after this image** ends it early with what's done. When it's done the window closes and the top bar
  says the set's report is ready (it doesn't open by itself). Its page sums up each method and mode across
  the set (averages, pass rate, mean place and times ranked 1st, the metrics it fails most and on which images, what's
  hard to edit, Claude's reasons), followed by each image with its original, Ranking, Claude's findings (with the marked
  picture of each output Claude found faults on) and the AI Assisted verdict. Each image's name (↗) opens its **own full
  report**, the same page as a single import's (every picture, fault spot and SVG): it's recorded with the set, listed
  only through it (not as an import, not counted twice in Methods), and archived or deleted with it. Sets recorded
  before this have no such page. On the Reports page, a set's image names open them too.

Either way **View report** opens it in a report page over the app, nothing downloaded: **Open in a new tab**, **Export page
(HTML)**, **Export data (JSON)** or **Close** (Esc). The page also carries its numbers as JSON in
`<script id="evaluator-data">`, for tools and training sets.

Reports are recorded in a database: `.data/reports.db` next to `serve.py` (SQLite, built into Python; not in git, and
never served as a file). It is a file on disk, so reports stay when the app stops, restarts or the computer restarts;
each one is written to disk before the app says "Recorded". `serve.py` prints where it is and how many reports it holds
when it starts. To back it up, copy that file while the app is stopped; any SQLite tool opens it. Recorded are:
- **every import**, while **Import Image ▾ → Record in Reports** is on (it is by default): once every engine and
  Claude's review are done, the image's full report is recorded and its name shows "· recorded".
- **every set**, while it's on too, even one stopped early (with each image's own full report).
Viewing a report never records it again; the report page says whether it's recorded.

**View report ▾ → All reports** (or http://localhost:8765/reports.html) has three views, laid out like Vexel's Method
Performance Analysis page:
- **Methods**: every output of every report that isn't archived, per method and mode (each image counted once, from its
  latest report). Two cards: the outcomes (scored, input rejections, failures and timeouts) and how many methods scored
  every image and beat Vectorizer.AI. Then a table: images scored, the method's average and Vectorizer.AI's on the same
  images, the difference, wins, ties (within 2 points) and losses per image, rejections and failures. **Accuracy** (the
  Vector Metrics score) or **Combined** (the Ranking's); search, engine, mode and outcome filters, sort by any column,
  click a method for its images (each with a link to its report), and **Export CSV** of the table as shown. The engine
  list has each of Vexel API's methods too (under *Vexel API*, with *All Vexel API methods*). A short intro says what the
  page is for, and an ⓘ beside each card, option and column explains it (on hover, keyboard focus or a tap).
- **Blind rating** (`blind-rating.html`, from *View report ▾* or the Reports page): people rate a recorded image's results
  1-5 on Claude's scale without seeing which method made them (shuffled and lettered, a different order for each person),
  plus "could pass for a different logo" and a note. Saving reveals the names next to Claude's rating. *People vs Claude*
  compares every saved rating with Claude's (agree within half a point, close within one, the lean, by method, by person,
  the biggest disagreements): the calibration Claude's blind rating needs. Ratings are kept in the reports database
  (`ratings` table, `GET`/`POST /api/ratings`), one per person and result (rating again replaces it); they change no
  report, score or Ranking. Images need their own report with pictures (imports, and set images recorded since Dec 16).
  The original stays pinned in its own column while the results scroll beside it (on top, smaller, in a narrow window),
  and scrolling always comes to rest with a row of results level with it, as in the evaluator (the page's top too).
  To look closely it has the evaluator's own tools: Checker / Wireframe and Light / Dark backgrounds, Magnify (100, 200,
  350% or up to 1600%, every picture panned together), and Diff and Wipe on each result. Wireframe shows outlines and
  vector points but no point count, and SVG comments and metadata are stripped, so nothing names the method. Reports keep
  the original at full size (up to 1600 px) for this; older reports have it at 400 px, so it blurs when magnified.
- **Set results** (`set-results.html`): a set's results at a glance, per background mode. The best method across the set
  (most 1st places, its average Combined, Accuracy, Visual and Editability), the methods by 1st places (top 5, or all),
  the 1st place on each image with its scores (click an image for its whole ranking; *Report* opens its full report), and
  the time: the whole set and each image (sets run before Dec 21, 2026 have no times: their slowest engine's time is shown
  as "≥"). Open it any time from *View report ▾ → Set results* (it opens on the last set run, remembered across reloads),
  after a set from *Show the results summary*, or from *Results summary* on the Reports page's Sets; a picker switches
  sets. Results last across restarts: recorded sets are in the reports database; a set run with *Record in Reports* off
  is kept in this browser (IndexedDB, `saved-sets.js`, the newest 10; *Forget this set* removes one). Clearing the
  browser's site data removes those, and they're only in the browser that ran them.
- **Imports**: each recorded image with its date, time, how many reports (imports and sets) used it, and its best
  method and combined score.
- **Sets**: each set with its date, time, its images (each a link to its section of the set report) and the method with
  the best mean combined score across it.

Each row has **View**, **Archive** and **Delete**. **Search** matches image names, methods and dates; **Sort by**:
newest, oldest, image name, most used (most images, for sets) or best score. Archived reports stay in the database, out
of the list until **Show archived**; **Unarchive** brings one back. **Delete** asks first and can't be undone. Images
are matched by name.

## AI Assisted

The standard button in the top bar shows the one in use, **Vector Metrics** or **AI Assisted**; a click switches to the
other. (**Wireframe** draws each result as outlines and also shows its **vector points**, the anchor points of every
path, as dots, with their count across from the colors under the canvas, e.g. *108 points*; a closed shape's closing
point counts once. The count is in the reports too. The canvas background has two buttons, **Checker or Wireframe** and
**Light or Dark**: the one in use is pressed, a
click on it switches to the other half of its pair, a click on the other one picks it as shown. Zoom: 100%, 200%,
350%, or **+** for a slider up to 1600% that floats under them (−/+ steps of 25%; − , a click outside or Escape shuts it); every canvas keeps the spot it's panned to.) **AI Assisted** shows the same Vector Metrics scores plus the doc's AI-assisted review (rev 68), as a separate
lane under each verdict. Both of its checks are free: no API key and no API charges. The metrics still decide: the
checks can lower a result to *Flagged for review*, never raise one, and a Fail stays a Fail. Until they're calibrated
against people's blind ratings on the 47-image set, they're advisory only.

**Text check (VM-12), automatic.** Tesseract, a free text reader, reads the original and each output on this computer
(`/api/ocr`, nothing leaves the machine). Only words of 2+ letters or digits read with confidence count, since a logo's
shapes can look like letters. If the original has text and the output's words differ, the output is flagged. Script and
stylized lettering may be misread: that's why it flags rather than fails, until it's tested on the 47 images.

**Claude review, automatic.** Once every engine has finished with an image (and again when the Vexel API's method
changes), the app starts Claude's review by itself; there's no button (a failed review offers *Try again*). Every
imported image is therefore sent to Anthropic: get the project owner's OK before importing the sports marks or image 47.
It runs Claude Code on this computer, signed in with your Claude
plan: it counts toward the plan's usage limits, with no API charges. `serve.py` (`ai_review.py`) removes any API-key
variable (`ANTHROPIC_API_KEY` and the like) before starting it, so it can't bill an API account. Claude gets the
original and every output shown so far, drawn at up to 768 px, unlabeled and shuffled (Vectorizer.AI's included), as
files it may only read; it runs twice at once, the second time in reverse order. For each output it returns a 1-5
rating and the six rubric scores (smudges, stray shapes, color bleed, jagged edges, broken borders, professionally
drawn; each item with a pink border shows, like **Where?**, the spots where the measurements found that kind of fault:
smudges VM-06/07, stray shapes VM-11, color bleed VM-05/01, jagged edges VM-04/02, broken borders VM-09/02, professionally
drawn all of them), its rank, "same logo?", the text it reads, a plain-language reason, and its own **findings**: up to 6
places it sees a fault, each a box on the picture with the fault and a few words. **Where Claude sees faults** draws
them on the canvas, numbered (Claude's eye, approximate: not a measurement; from its first pass). It flags an output rated under 3, one that
may not be the same logo, or one whose two passes differ by more than 1 point. Results are cached in `.cache/`, so the
same images again use nothing. The model (`claude-opus-5-5`) and the prompt (`ai-review-3`) are pinned in
`ai_review.py`; changing either means a re-baseline (bump `PROMPT_VERSION`).

Setup, once per computer (the start scripts say if either is missing; the app runs without them):
- Tesseract. Mac: `brew install tesseract`. Windows: the installer from github.com/UB-Mannheim/tesseract/wiki, with
  *Add to PATH* ticked.
- Claude Code. Mac: `curl -fsSL https://claude.ai/install.sh | bash`. Windows (PowerShell): `irm https://claude.ai/install.ps1 | iex`.
  Then run `claude` once and sign in with your Claude account (a Pro, Max, Team or Enterprise plan). If your company's
  plan has paid extra usage turned on, going past the limits could cost money: check with whoever manages it.

The sports marks are trademarks and image 47 is third-party: the Claude review sends pictures to Anthropic, so get the
project owner's approval before reviewing them (the text check stays on this computer). Not done yet: triage of
reference-error flags (needs the test set). `python3 ai_review.py` runs its self-check (no Claude calls).

## Vectorizer.AI

The benchmark, so it isn't listed among the methods: it's shown **with the original**, in the sidebar. The switch above
the original's canvas (**Original | Vectorizer.AI**) shows Vectorizer.AI's result in its place, the same size and at the
same height, with *Background removed / Background kept* and **Score** under it, then its footer; its score and **Details** show
only after Score is pressed. The methods'
results line up with it when scrolling as they do with the original. It's called the way production calls it (Nico's production payload, Dec 16):
production mode, unlimited colors (`processing.max_colors` 0), gap filler on, SVG, nothing kept on their side. **Each new image costs 1 API
credit**; `serve.py` caches results in `.cache/`, so importing the same image again is free.

The key never reaches the browser: `serve.py` adds it. Put Vexel's value in a `.env` file next to `serve.py` (it's
gitignored), then start the app with `start.command` (Windows: `start.bat`):

```
VECTORIZER_AI_KEY="Basic ..."
```

One call serves both panels. The API has no background option, so **Background removed** is the same SVG without its
largest shape touching all four borders, the rule Vector Metrics sets for the benchmark. Vector Metrics doesn't
re-run it for VM-15 (that would cost another credit).

## Algorithm filter

The left panel chooses which engines run and show, several at once: **All engines**, then each family (**APEX**,
**Vexel API** with its methods, **Vexel**), whose name takes all of it. With all showing, a click on one engine narrows to
it; after that, clicks add engines or take them away; taking away the last one shows all again. The choice is
remembered in this browser. Only the chosen engines run on an import (APEX classic always runs: its background guess
scores every Background removed result), which saves Vexel's time, the scoring and Claude's review; one chosen after
an import runs then, and Claude reviews again. The Ranking lists the chosen ones. Claude reviews at most 12 outputs at a
time, so with more it reviews them in batches: each rating stands on its own, a rank is within its batch.

## Vexel API

Vexel's evaluator API (`POST /v1/vectorize`, see the VEXEL API tab and `vexel/docs/vexel-api.md`) runs one of Vexel's
current top methods per request, in seconds. **Each method is its own engine**, with its own section (Background
removed and kept, as APEX's and v4-r1's) and its own chip in the Algorithm filter: the methods come from Vexel's API when
the page opens (IDs from the API, names from its `docs/vexel-api.md`), so when Nico changes the top methods the app
follows with no change here. Each method is one call per image; both modes come from it. All of them go out at once and
Vexel's workers (up to 4) take them in turn, so each has 5 minutes.

- Every request asks for a fresh result (`cache=false`) and nothing is cached here, since an ID can mean another method
  on another day. The header shows what Vexel says it ran (tracer / preset / upscaler).
- A result whose method ID doesn't match the one asked for is refused, never scored. HTTP 422 is shown as *Input rejected
  by this method* (for example Opacity layers on art with no transparency) and isn't scored or ranked.
- It counts in the Ranking like any engine.
- Vexel's VTracer methods **stack** their shapes (a later shape drawn over an earlier one), so the app keeps every SVG's
  shapes in their own order. A stacked SVG can hide a second full-page shape under its background; dropping the
  background would uncover it, so such an output has no *Background removed* result (its panel says so). For every SVG,
  the background is the shape seen at the picture's edges.

It runs as its own process on port 3001 (`VEXEL_API_URL`), next to v4-r1's server on 3000. `serve.py` starts it with
`npm run start:api` (Windows the same) when the Vexel folder has the API built (`dist/api.js`), and stops it on exit;
its output goes to `.cache/vexel-api.log`. To build it, in the vexel folder: `npm run build` (on a new branch: we
don't change Vexel's `develop`). Methods 1, 2, 7 and 8 need APEX and Chrome on this computer, 5 and 6 Python with
scikit-image, 8 and 13 Waifu2x, 9–13 VTracer: see Vexel's guide.

## Vexel v4-r1

Shown after APEX. `serve.py` sends the image to Vexel with `tracer=vexel` and `upscale=v4-r1`, as Vexel's own
comparison page runs it: the v4-r1 model enlarges the image, then Vexel traces it.

**Vexel starts with the app.** `start.command` (Windows: `start.bat`) starts Vexel from the `vexel` folder next to this
one if it isn't already running, and stops it again when you close the app's window. Its output goes to
`.cache/vexel.log`. It runs Vexel as already built (`npm run start:prod`), so nothing in the vexel folder is changed. Vexel needs
Node.js, its `npm ci` and `npm run build`, its `.env` and `dl/train/vexel_sr_v4.onnx` (see Vexel's README);
if anything is missing, the app's window says what, and the Vexel panels show an error. A Vexel you started yourself is
used as it is and left running. Set `VEXEL_DIR` if the folder is elsewhere.

Vexel listens on http://127.0.0.1:3000; set `VEXEL_URL` before starting `serve.py` if it's elsewhere. On a CPU the model
takes **6–8 minutes per new 1000 px image**. On an Apple Silicon Mac `serve.py` asks Vexel to run it with Core ML (the GPU
and Neural Engine) in 384 px tiles: **about 1½ minutes** (28-monoline-emblem: 81 s vs 386 s on the CPU; the result differs
from the CPU's by 0.014/255 on average). That needs Vexel's `VEXEL_SR_PROVIDER` setting, on the Vexel branch
`evaluator/sr-coreml` until Nico merges it; a Vexel without it ignores the setting and runs on the CPU. Put
`VEXEL_SR_PROVIDER=cpu` in `.env` to keep the CPU (Windows uses the CPU unless set). Either way the panels fill in last; `serve.py` caches each result in `.cache/`, so
importing the same image again is instant. Delete `.cache/` after changing Vexel to trace again. Vexel works on one
image at a time: importing several new images in a row queues them all there (the page shows only the latest).

One SVG serves both panels: **Background removed** drops its largest shape touching all four borders, the same rule as
Vectorizer.AI's. Vector Metrics doesn't re-run it for VM-15.

## Test images

The test images aren't in this repo any more (removed in 8a2e567). They're in `~/Documents/Photos/vector test images`:

- **01-47:** the curated set, one file each (PNG / JPG): shapes, colors, holes, backgrounds, JPEG and small sizes
  (01-19); wordmarks, ring text, fine print, hatching, halftone, pinstripes and monoline strokes (20-30); jersey marks,
  soft alpha, white-on-transparent, pixel art, a favicon, a 20:1 banner, gradient mascots, thin gaps, a rough edge and
  a dark-background JPEG (31-47). `manifest.json` gives each one's colors, background, what it tests, its text and
  profile; `ground_truth/` holds the known SVGs where they exist; `benchmark/` a vector supplied with an input that isn't
  ground truth (47's). The folder's own README describes every file.
- **tests 10** and **mascots 10:** the two ten-image sets used for set reports.

Import any of them with **Import Image…**, or several with **Import Image ▾ → Set of images…**. The sports marks are
trademarks and image 47 is third-party: every import goes to Claude's review, so get the project owner's OK first.
