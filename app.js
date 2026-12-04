// Vector Evaluator: one imported image through each vectorizer, shown side by side.
// Apex's tracer (vendor/apex) is called exactly as Apex's Builder calls it (apps/builder/js/controller.js,
// _loadLogo -> eraseLogo -> traceLogo), so the shapes match what Apex prints.
"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const nextFrame = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(ok, 0))));

function canvasOf(img, w, h, quality) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (quality) g.imageSmoothingQuality = quality;
  g.drawImage(img, 0, 0, w, h);
  return { c, data: g.getImageData(0, 0, w, h).data };
}

const Apex = {
  OPTS: { colors: "auto", removeBackground: false }, // the Builder's settings for a new upload

  // The Builder: a background it can tell opens the eraser with it erased; "Use this" traces the eraser's canvas
  removed(img) {
    const V = DTP.Vectorize;
    const { w, h, k } = V.workSize(img.naturalWidth, img.naturalHeight);
    const guess = DTP.BackgroundEraser.autoMask(canvasOf(img, w, h).data, w, h);
    if (!guess.some((v) => v)) return V.trace(img, { ...Apex.OPTS }); // nothing to erase: traced as it is
    const er = canvasOf(img, w, h, "high"); // the eraser draws its own copy and guesses again on it
    const mask = DTP.BackgroundEraser.autoMask(er.data, w, h);
    return V.trace(er.c, { ...Apex.OPTS, mask, scale: k });
  },

  // The same tracer with no eraser: the background stays, traced as one of the colors
  preserved(img) {
    return DTP.Vectorize.trace(img, { ...Apex.OPTS });
  },
};

const ENGINES = [
  // ownFrame: drawn in its own SVG's viewBox. again: false, a second run costs an API credit, so VM-15 doesn't re-run it
  { id: "vectorizer-ai", name: "Vectorizer.AI", sub: "the benchmark · API, as Vexel calls it · max 8 colors · 1 credit per new image", run: VectorizerAI, ownFrame: true, again: false,
    subs: { removed: "largest shape touching all four borders removed", preserved: "as the API returns it" } },
  { id: "apex", name: "Apex DTP", sub: "Builder flow · colors: auto", run: Apex },
  { id: "vexel-v4r1", name: "Vexel v4-r1", sub: "vectorizer not connected" },
  { id: "vexel-v5", name: "Vexel v5", sub: "vectorizer not connected" },
];
const MODES = [
  { id: "removed", title: "Background removed", sub: "eraser's guess, accepted as is" },
  { id: "preserved", title: "Background preserved", sub: "no eraser" },
];

const ICON_WIPE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1v14M5 4 2 8l3 4M11 4l3 4-3 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_DL = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2 12v2h12v-2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const state = { name: "", img: null, url: null, results: {}, src: null, bg: null, profile: "logo", standard: "vm" };

// ---------------------------------------------------------------- the page
$("engines").innerHTML = ENGINES.map(
  (e) => `<section class="engine" data-engine="${e.id}">
    <div class="engine-head"><h2>${e.name}</h2><span class="sub">${e.sub}</span><span class="grow"></span>
      <span class="pill${e.run ? " active" : ""}">${e.run ? "Active" : "Standby"}</span></div>
    <div class="panels">${MODES.map(
      (m) => `<figure class="panel" id="${e.id}-${m.id}">
        <header><b>${m.title}</b>${e.run ? `<span class="sub">${e.subs?.[m.id] ?? m.sub}</span>` : ""}
          ${e.run ? `<span class="tools"><button class="tool diff-btn" aria-pressed="false" disabled title="Show in red where it differs from the original (ΔE > 10)">Diff</button><button class="tool wipe" aria-pressed="false" disabled title="Drag across to compare with the original">${ICON_WIPE}Wipe</button><button class="tool dl" disabled title="Download this SVG" aria-label="Download SVG">${ICON_DL}</button></span>` : ""}</header>
        <div class="stage"><div class="frame"><div class="art">${
          e.run ? '<p class="muted">Import an image to start.</p>' : `<div class="empty"><b>${e.name} not connected yet</b><span>Its vectorizer will run here</span></div>`
        }</div><img class="diff" alt=""><img class="peek" alt=""><div class="wipe-line"></div></div></div>
        <footer><span class="colors">${e.run ? "" : '<span class="muted">Awaiting vectorization run</span>'}</span><span class="stats mono">— ms · — KB</span></footer>
        ${e.run ? '<section class="eval" hidden></section>' : ""}
      </figure>`,
    ).join("")}</div>
  </section>`,
).join("");

$("filter").insertAdjacentHTML(
  "beforeend",
  ENGINES.map((e) => `<button class="chip-btn" data-engine="${e.id}" aria-pressed="false">${e.name}</button>`).join(""),
);
$("filter-count").textContent = `${ENGINES.length} of ${ENGINES.length}`;

// ---------------------------------------------------------------- results
function swatches(layers) {
  return layers.map((L) => `<i class="sw" style="background:${esc(L.hex)}" title="${esc(L.hex)}"></i>`).join("");
}

async function show(engine, mode, frame) {
  const id = `${engine.id}-${mode.id}`;
  const panel = $(id);
  const t0 = performance.now();
  try {
    let v = await engine.run[mode.id](state.img);
    let ms = Math.round(performance.now() - t0), cached = false;
    if (v.v) ({ v, ms, cached } = v); // (an API engine reports its own round trip, and whether it came from the cache)
    if (engine.ownFrame) frame = { w: v.w, h: v.h };
    if (!v.layers.length) throw new Error("Nothing traced: the image looks empty (or all background).");
    const paths = v.layers.map((L) => `<path d="${esc(L.d)}" fill="${esc(L.hex)}"${L.rule ? ` fill-rule="${esc(L.rule)}"` : ""}/>`).join("");
    // Apex's own SVG (cropped to the art), downloaded as is; shown in the original's frame so it lines up with it
    const own = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${v.w} ${v.h}">${paths}</svg>`;
    const [cx, cy] = v.crop || [0, 0];
    panel.querySelector(".art").innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-cx} ${-cy} ${frame.w} ${frame.h}">${paths}</svg>`;
    panel.querySelector(".colors").innerHTML = `${v.layers.length} color${v.layers.length > 1 ? "s" : ""} ${swatches(v.layers)}`;
    panel.querySelector(".stats").textContent =
      `${ms} ms · ${(own.length / 1024).toFixed(1)} KB` + (v.background ? ` · bg ${v.background}` : "");
    panel.querySelector(".stage").classList.add("has-art");
    panel.querySelectorAll(".tool").forEach((b) => (b.disabled = false));
    state.results[id] = { svg: own, v, frame, ms, cached, mode: mode.id, again: engine.again === false ? null : () => engine.run[mode.id](state.img) };
    return v;
  } catch (e) {
    panel.querySelector(".art").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return null;
  }
}

// ---------------------------------------------------------------- evaluation (eval.js, the standard)
const VERDICT = { Pass: "pass", "Pass with notes": "notes", Conditional: "cond", Fail: "fail" };

async function evaluate(id, mode) {
  const r = state.results[id];
  const box = $(id).querySelector(".eval");
  box.hidden = false;
  box.innerHTML = '<p class="muted">Evaluating against the original…</p>';
  await nextFrame();
  try {
    r.m = await Eval.measure(state.src, { v: r.v, own: r.svg, frame: r.frame }, mode, state.bg);
    $(id).querySelector(".diff").src = r.m.diff.url;
    await renderEval(id);
  } catch (e) {
    box.innerHTML = `<p class="error">Couldn't evaluate: ${esc(e.message)}</p>`;
  }
}

function renderEval(id) {
  const r = state.results[id];
  if (!r || !r.m) return;
  if (state.standard === "vm") return renderVM(id);
  const s = Eval.score(r.m, state.profile);
  const cls = VERDICT[s.verdict];
  const dots = (n) => "●".repeat(n) + "○".repeat(5 - n);
  const notes = [
    ...s.hardFails.map((h) => `<li class="hard">Hard fail: ${esc(h)}</li>`),
    ...(s.floor ? ['<li class="hard">A criterion scores below 3: fails regardless of total.</li>'] : []),
  ].join("");
  $(id).querySelector(".eval").innerHTML =
    `<div class="eval-head"><span class="total ${cls}">${s.total}</span><div>` +
    `<span class="verdict ${cls}">${s.verdict}</span>${INFO_BTN}` +
    `<div class="muted small">${state.profile === "text" ? "Text-heavy" : "Logo / brand"} weights · vs the original at ` +
    `${state.src.w} × ${state.src.h} px · ${r.m.diff.pct.toFixed(1)}% of pixels off by ΔE > 10</div></div>${DETAILS_BTN}</div>${explain(s, false)}<div class="eval-body">` +
    (notes ? `<ul class="notes">${notes}</ul>` : "") +
    `<table class="crit"><thead><tr><th>Criterion</th><th>Measured</th><th>Score</th><th class="num">Weight</th></tr></thead><tbody>` +
    s.rows
      .map(
        (c) =>
          `<tr class="${c.score == null ? "na" : c.score < 3 ? "low" : c.score < 4 ? "warn" : ""}">` +
          `<td>${c.name}</td><td>${esc(c.value)}${c.limit ? `<div class="muted small">${esc(c.limit)}</div>` : ""}</td>` +
          `<td class="dots" title="${c.score == null ? "N/A" : c.score + " of 5"}">${c.score == null ? "N/A" : dots(c.score)}</td>` +
          `<td class="num mono">${c.score == null ? "—" : Math.round(c.share) + "%"}</td></tr>`,
      )
      .join("") +
    "</tbody></table></div>";
  syncDetails();
}

// ---------------------------------------------------------------- Vector Metrics (vm.js), the other page
async function renderVM(id) {
  const r = state.results[id];
  const box = $(id).querySelector(".eval");
  // Vectorizer.AI's output in the same mode is the benchmark (VM-14's reference, BP-1 to BP-5); not for itself
  const vzId = `vectorizer-ai-${r.mode}`, vz = id !== vzId && state.results[vzId];
  if (!r.vm || (vz && vz.m && !vz.vm)) {
    box.innerHTML = '<p class="muted">Measuring against Vector Metrics…</p>';
    await nextFrame();
    try {
      await vmOf(id);
    } catch (e) {
      box.innerHTML = `<p class="error">Couldn't evaluate: ${esc(e.message)}</p>`;
      return;
    }
    if (vz && vz.m) await vmOf(vzId).catch(() => null); // (its own panel says what went wrong)
    if (state.results[id] !== r || state.standard !== "vm") return; // (a new image, or switched back, meanwhile)
  }
  const size = (x) => new Blob([x.svg]).size;
  const ref = vz && vz.m ? { segments: vz.m.noise.nodes, bytes: size(vz) } : null;
  const s = VM.score(r.m, r.vm, state.profile, ref);
  const S = vz && vz.vm ? VM.score(vz.m, vz.vm, state.profile, null) : null;
  const bp = S && VM.parity(s, r.vm, { ms: r.ms, segments: r.m.noise.nodes, bytes: size(r) }, S, vz.vm, { ms: vz.cached ? null : vz.ms, segments: vz.m.noise.nodes, bytes: size(vz) });
  const cls = VERDICT[s.verdict];
  const dots = (n) => "●".repeat(n) + "○".repeat(5 - n);
  const notes = [
    ...s.hardFails.map((h) => `<li class="hard">Hard fail: ${esc(h)}</li>`),
    ...(s.floor ? ['<li class="hard">A metric scores below 3: fails regardless of total.</li>'] : []),
  ].join("");
  const CN = Object.fromEntries(Eval.CRITERIA);
  box.innerHTML =
    `<div class="eval-head"><span class="total ${cls}">${s.total}</span><div>` +
    `<span class="verdict ${cls}">${s.verdict}</span>${INFO_BTN}` +
    `<div class="muted small">Vector Metrics · ${state.profile === "text" ? "Text-heavy" : "Logo / brand"} weights, each criterion its lowest metric · vs the original at ` +
    `${state.src.w} × ${state.src.h} px · ${r.m.diff.pct.toFixed(1)}% of pixels off by ΔE > 10</div>` +
    (bp ? `<div class="bench ${bp.result}">vs Vectorizer.AI: <b>${bp.gap > 0 ? "+" : ""}${bp.gap}</b> (${S.total}), a ${bp.result}</div>`
      : id === vzId ? '<div class="bench">The benchmark the other engines are compared with</div>' : "") +
    `</div>${DETAILS_BTN}</div>${explain(s, true, bp)}<div class="eval-body">` +
    (notes ? `<ul class="notes">${notes}</ul>` : "") +
    (bp ? benchTable(bp, S) : "") +
    `<table class="crit"><thead><tr><th>Criterion</th><th>Measured</th><th>Score</th><th class="num">Weight</th></tr></thead><tbody>` +
    s.rows
      .map(
        (c) =>
          `<tr class="${c.score == null ? "na" : c.score < 3 ? "low" : c.score < 4 ? "warn" : ""}">` +
          `<td>${c.id} ${c.name}<div class="muted small">${c.crit ? esc(CN[c.crit]) : "Method level"}</div></td>` +
          `<td>${esc(c.value)}<div class="muted small">${esc(c.limit)}</div></td>` +
          `<td class="dots" title="${c.score == null ? "N/A" : c.score + " of 5"}">${c.score == null ? "N/A" : dots(c.score)}</td>` +
          `<td class="num mono" title="${c.share != null ? "Sets its criterion's score" : c.crit && c.score != null ? "Its criterion takes a lower metric" : ""}">${c.share != null ? Math.round(c.share) + "%" : "—"}</td></tr>`,
      )
      .join("") +
    "</tbody></table></div>";
  syncDetails();
}

/** one result's Vector Metrics measurement, made once (both its own panel and the panels that compare with it ask) */
function vmOf(id) {
  const r = state.results[id];
  r.vmP ||= VM.measure(state.src, { v: r.v, own: r.svg, frame: r.frame }, r.mode, r.m, { again: r.again, ms: r.ms }).then((x) => (r.vm = x));
  return r.vmP;
}
/** BP-1 to BP-5 as a small table above the metrics */
function benchTable(bp, S) {
  const f = (x, d = 2) => (x == null ? "—" : x.toFixed(d));
  const trail = bp.gaps.filter((g) => g.gap < 0), lead = bp.gaps.filter((g) => g.gap > 0);
  const list = (a) => a.map((g) => `${g.id} ${g.name} ${g.gap > 0 ? "+" : ""}${g.gap}`).join(", ");
  const rows = [
    ["BP-1 Score gap", `${bp.gap > 0 ? "+" : ""}${bp.gap} points (Vectorizer.AI scores ${S.total})`],
    ["BP-3 Result", `${bp.result[0].toUpperCase() + bp.result.slice(1)} (win at +2 or more, loss at −2 or less)`],
    ["BP-2 Metric gaps", trail.length || lead.length ? (trail.length ? `Behind on ${list(trail)}` : "Behind on none") + (lead.length ? `; ahead on ${list(lead)}` : "") : "Same score on every metric"],
    ["BP-4 Agreement", `Shapes overlap ${f(bp.agree.iou, 3)}, edges ${f(bp.agree.dev)} px apart (diagnostic only, never a gate)`],
    ["BP-5 Cost", `${f(bp.cost.segments)}× its segments, ${f(bp.cost.bytes)}× its file size` + (bp.cost.time != null ? `, ${f(bp.cost.time)}× its time` : "; time not compared (Vectorizer.AI's result came from the cache)")],
  ];
  return `<table class="crit bench-t"><thead><tr><th colspan="2">Benchmark parity · vs Vectorizer.AI on this image</th></tr></thead><tbody>` +
    rows.map(([k, v]) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join("") + "</tbody></table>";
}

// ---------------------------------------------------------------- details: docked (just the score) or shown
// All panels follow the top bar's switch; a panel's own Details button flips just that panel until the switch is used.
const DETAILS_BTN = '<button class="btn small det" type="button" aria-expanded="false">Details</button>';
const detailsOpen = (box) => (box.dataset.open ? box.dataset.open === "1" : !document.body.classList.contains("docked"));
// ---------------------------------------------------------------- why this score: the ⓘ next to the verdict
const INFO_BTN = '<button class="info" type="button" aria-expanded="false" title="Why this verdict and score">i</button>';
// plain words for each criterion and each Vector Metrics check (the technical name stays beside it)
const PLAIN = {
  edge: "Edges and fine detail", curve: "Curves and corners", color: "Colors", structure: "Solid shapes, holes and gaps",
  noise: "Stray specks and clutter", type: "Text", alpha: "Transparency and soft edges", thin: "Thin lines and patterns",
  aspect: "Proportions (not stretched or cut off)",
};
const PLAIN_VM = {
  "VM-01": "shapes cover the same areas as the original", "VM-02": "edges sit where the original's edges are",
  "VM-03": "corners stay sharp", "VM-04": "outlines are smooth, not jagged or rounded off", "VM-05": "the main colors match",
  "VM-06": "colors inside shapes match", "VM-07": "color fades (gradients) look right", "VM-08": "transparent areas are right",
  "VM-09": "holes (like inside letters) stay open and no gaps show", "VM-10": "thin lines survive", "VM-11": "no stray specks",
  "VM-12": "text reads the same", "VM-13": "not stretched or cut off", "VM-14": "the file isn't bloated",
};
/** a hard-fail message -> plain words (anything unknown passes through as written) */
const plainFail = (h) =>
  /^Invalid or unparseable/.test(h) ? "The file is broken: it can't be opened as an SVG."
  : /^Embedded raster/.test(h) ? "It has a pasted-in picture instead of real vector shapes."
  : /nodes: over 50,000/.test(h) ? `The file is far too complex (${h.split(" ")[0]} points; the limit for a logo is 50,000).`
  : /^Aspect ratio off by/.test(h) ? `The picture is stretched: its proportions are off by ${h.match(/[\d.]+%/)[0]} (more than 1% fails).`
  : /^Content falls outside/.test(h) ? "Part of the picture is cut off at the edge."
  : /^Wrong background/.test(h) ? (/removed/.test(h) ? "The background was supposed to be removed, but it's still there." : /preserved/.test(h) ? "The background was supposed to be kept, but it's missing or changed." : "The see-through background came out solid.")
  : /^File over 10×/.test(h) ? "The file is more than 10 times bigger than Vectorizer.AI's version of the same image."
  : h;
/** s: Eval.score's or VM.score's result -> a short, plain explanation (hidden until its ⓘ is clicked) */
function explain(s, vm, bp = null) {
  const crit = vm ? s.crit : s.rows; // (criteria: id, score 1-5 or null, share of the total in %)
  const name = (c) => PLAIN[c.id] || c.name;
  const low = vm
    ? s.rows.filter((r) => r.crit && r.score != null && r.score < 3).map((r) => `${PLAIN_VM[r.id] || r.name} (${r.id}): ${r.score} out of 5`)
    : s.rows.filter((c) => c.score != null && c.score < 3).map((c) => `${name(c)}: ${c.score} out of 5`);
  const rule = vm
    ? "To pass, every check needs at least 3 out of 5 and nothing seriously wrong; then the score decides: 90+ Pass, 80–89 Pass with notes, under 80 needs a touch-up."
    : "To pass, every area needs at least 3 out of 5 and nothing seriously wrong; then the score decides: 90+ Pass, 80–89 Pass with notes, 70–79 needs a touch-up, under 70 fails.";
  const li = (a) => a.map((x) => `<li>${esc(x)}</li>`).join("");
  let verdict;
  if (s.verdict === "Fail") {
    const why = [
      ...s.hardFails.map(plainFail),
      ...(low.length ? [`${low.length === 1 ? "This scored" : "These scored"} below the minimum of 3 out of 5: ` + low.slice(0, 4).join("; ") + (low.length > 4 ? `; and ${low.length - 4} more` : "") + "."] : []),
      ...(!vm && s.total < 70 ? [`The score, ${s.total}, is under the 70 needed.`] : []),
    ];
    verdict = `<p><b>Fail:</b> not usable as it is, because:</p><ul>${li(why)}</ul>`;
  } else {
    const what = { Pass: "good to use as it is", "Pass with notes": "usable, with small flaws worth knowing about", Conditional: "close, but needs a manual touch-up before use" }[s.verdict];
    verdict = `<p><b>${esc(s.verdict)}:</b> ${what}. Nothing scored below 3 out of 5, nothing is seriously wrong, and the score is ${s.total}.</p>`;
  }
  const lost = crit
    .filter((c) => c.score != null && c.score < 5)
    .map((c) => ({ c, pts: (c.share * (5 - c.score)) / 5 }))
    .sort((a, b) => b.pts - a.pts);
  const na = crit.filter((c) => c.score == null).map((c) => name(c).toLowerCase());
  const score =
    `<p><b>Why ${s.total} out of 100:</b> each area is graded 1 to 5 (5 matches the original, 3 is just acceptable, 1 is unusable) ` +
    `and counts by how much it matters${vm ? "; an area takes the grade of its worst check" : ""}. ` +
    (lost.length ? "Points lost:</p>" : "Every area got 5 out of 5.</p>") +
    (lost.length
      ? `<ul>${li(lost.slice(0, 5).map(({ c, pts }) => `${name(c)}: −${pts.toFixed(1)} (graded ${c.score} out of 5; worth ${Math.round(c.share)}% of the score)`))}` +
        (lost.length > 5 ? `<li>${lost.length - 5} more, smaller</li>` : "") + "</ul>"
      : "") +
    (na.length ? `<p>Not checked here, so the other areas share their weight: ${esc(na.join(", "))}.</p>` : "");
  const behind = bp ? bp.gaps.filter((g) => g.gap < 0).map((g) => `${PLAIN_VM[g.id] || g.name} (${g.id}, ${g.gap})`) : [];
  const bench = !bp ? "" :
    `<p><b>Against Vectorizer.AI</b> (the benchmark, judged against the same original): ` +
    (bp.result === "win" ? `${bp.gap} points better, a win` : bp.result === "loss" ? `${-bp.gap} points worse, a loss` : `within 2 points, a tie`) +
    (behind.length ? `. It does worse on: ${esc(behind.join("; "))}` : ". It does no worse on any check") +
    `. Being different from Vectorizer.AI isn't marked down; only closeness to the original counts.</p>`;
  return `<div class="why" hidden>${verdict}${score}${bench}<p class="muted">${rule}</p></div>`;
}
$("engines").addEventListener("click", (e) => {
  const b = e.target.closest(".info");
  if (!b) return;
  const box = b.closest(".eval");
  box.dataset.why = box.dataset.why === "1" ? "0" : "1";
  syncDetails();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  document.querySelectorAll('.eval[data-why="1"]').forEach((box) => (box.dataset.why = "0"));
  syncDetails();
});

function syncDetails() {
  const all = document.body.classList.contains("docked");
  $("details").setAttribute("aria-pressed", String(!all));
  $("details").textContent = all ? "Show all details" : "Dock all details";
  document.querySelectorAll(".eval").forEach((box) => {
    const open = detailsOpen(box);
    box.classList.toggle("shut", !open);
    const b = box.querySelector(".det");
    if (b) (b.setAttribute("aria-expanded", String(open)), (b.textContent = open ? "Hide details" : "Details"));
    const why = box.querySelector(".why"), info = box.querySelector(".info");
    if (why) (why.hidden = box.dataset.why !== "1"), info.setAttribute("aria-expanded", String(!why.hidden));
  });
}
$("details").addEventListener("click", () => {
  document.body.classList.toggle("docked");
  document.querySelectorAll(".eval").forEach((box) => delete box.dataset.open);
  syncDetails();
});
$("engines").addEventListener("click", (e) => {
  const b = e.target.closest(".det");
  if (!b) return;
  const box = b.closest(".eval");
  box.dataset.open = detailsOpen(box) ? "0" : "1";
  syncDetails();
});

async function load(file) {
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) {
    $("file-text").textContent = "Use a PNG, JPG, WebP or GIF.";
    return;
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.alt = file.name;
  try {
    await new Promise((ok, bad) => {
      img.onload = ok;
      img.onerror = () => bad(new Error("That image couldn't be read."));
      img.src = url;
    });
  } catch (e) {
    $("file-text").textContent = e.message;
    return;
  }
  if (state.url) URL.revokeObjectURL(state.url);
  Object.assign(state, {
    name: file.name.replace(/\.[^.]+$/, ""),
    img,
    url,
    results: {},
    src: { img, w: img.naturalWidth, h: img.naturalHeight },
    bg: null,
  });
  const kb = `${(file.size / 1024).toFixed(1)} KB`;
  const dim = `${img.naturalWidth} × ${img.naturalHeight} px`;
  $("file-chip").classList.add("loaded");
  $("file-text").innerHTML = `${esc(file.name)} <span class="mono">· ${dim} · ${kb}</span>`;
  $("original").replaceChildren(img);
  $("f-dim").textContent = dim;
  $("f-size").textContent = kb;
  $("f-format").textContent = `${file.type.split("/")[1].toUpperCase().replace("JPG", "JPEG")} (Raster)`;
  $("f-palette").textContent = "…";
  $("swatches").innerHTML = '<span class="muted small">Tracing…</span>';

  const running = ENGINES.filter((e) => e.run);
  for (const e of running)
  for (const m of MODES) {
    const p = $(`${e.id}-${m.id}`);
    p.querySelector(".art").innerHTML = `<p class="muted">${e.ownFrame ? "Waiting for Apex to finish…" : "Tracing…"}</p>`;
    p.querySelector(".colors").textContent = "";
    p.querySelector(".stats").textContent = "— ms · — KB";
    p.querySelector(".stage").classList.remove("has-art");
    p.querySelectorAll(".tool").forEach((b) => (b.disabled = true));
    p.querySelector(".eval").hidden = true;
    p.querySelector(".diff").removeAttribute("src");
  }
  document.querySelectorAll(".peek").forEach((p) => (p.src = url));
  const frame = DTP.Vectorize.workSize(img.naturalWidth, img.naturalHeight); // the tracer's own pixels
  // (tracing holds the page a few seconds: let "Tracing…" paint first)
  VectorizerAI.start(file); // (its one call goes out now, while Apex traces)
  const apex = ENGINES.find((e) => e.id === "apex");
  let source = null;
  for (const m of MODES) {
    await nextFrame();
    const v = await show(apex, m, frame);
    if (m.id === "removed" && v) state.bg = v.background || null; // (the source's background, as the eraser found it)
    if (m.id === "preserved") source = v;
    if (v) await evaluate(`${apex.id}-${m.id}`, m.id);
  }
  // Vectorizer.AI: its call went out above; drawn once Apex is done (the page is busy while Apex traces)
  for (const m of MODES) {
    $(`vectorizer-ai-${m.id}`).querySelector(".art").innerHTML = '<p class="muted">Vectorizing…</p>';
    if (await show(ENGINES[0], m, null)) await evaluate(`vectorizer-ai-${m.id}`, m.id);
  }
  if (state.standard === "vm") Object.keys(state.results).forEach(renderEval); // (VM-14 compares with Vectorizer.AI's output)
  // the source's colors: what Apex finds with nothing left out
  $("f-palette").textContent = source ? `${source.layers.length} colors` : "—";
  $("swatches").innerHTML = source
    ? source.layers.map((L) => `<span class="swatch"><i class="sw" style="background:${esc(L.hex)}"></i>${esc(L.hex)}</span>`).join("")
    : '<span class="muted small">None found</span>';
}

$("file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  e.target.value = ""; // (the same file can be imported again)
  if (f) load(f);
});

// ---------------------------------------------------------------- view, zoom, filter
function pick(group, btn) {
  group.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
}

$("views").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("views"), b);
  document.body.className = document.body.className.replace(/\bview-\S+/, `view-${b.dataset.view}`);
});

$("zooms").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("zooms"), b);
  const z = Number(b.dataset.zoom);
  document.body.style.setProperty("--zoom", z);
  document.body.classList.toggle("zoomed", z > 1);
  // (zoomed into the middle, every canvas alike)
  document.querySelectorAll(".stage").forEach((s) => {
    s.scrollLeft = (s.scrollWidth - s.clientWidth) / 2;
    s.scrollTop = (s.scrollHeight - s.clientHeight) / 2;
  });
});

$("standard").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("standard"), b);
  state.standard = b.dataset.standard;
  Object.keys(state.results).forEach(renderEval);
});

$("profile").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("profile"), b);
  state.profile = b.dataset.profile;
  Object.keys(state.results).forEach(renderEval); // (re-scored; nothing measured again)
});

$("filter").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("filter"), b);
  const only = b.dataset.engine;
  let n = 0;
  document.querySelectorAll(".engine").forEach((s) => {
    s.hidden = only !== "all" && s.dataset.engine !== only;
    n += s.hidden ? 0 : 1;
  });
  $("filter-count").textContent = `${n} of ${ENGINES.length}`;
});

// ---------------------------------------------------------------- compare, wipe, pan, download
const peek = (on) => document.body.classList.toggle("peeking", on && !!state.img);
const cmp = $("compare");
const cmpOn = () => cmp.getAttribute("aria-pressed") === "true";
// a toggle, so the canvases stay free to pan and zoom while it is on
cmp.addEventListener("click", () => (cmp.setAttribute("aria-pressed", String(!cmpOn())), peek(cmpOn())));
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || e.target.matches("input, textarea")) return;
  e.preventDefault();
  peek(true);
});
document.addEventListener("keyup", (e) => e.code === "Space" && peek(cmpOn()));

$("engines").addEventListener("click", (e) => {
  const b = e.target.closest(".tool");
  if (!b || b.disabled) return;
  const panel = b.closest(".panel");
  if (b.classList.contains("diff-btn")) {
    const on = b.getAttribute("aria-pressed") !== "true";
    b.setAttribute("aria-pressed", String(on));
    panel.classList.toggle("diffing", on);
    return;
  }
  if (b.classList.contains("wipe")) {
    const on = b.getAttribute("aria-pressed") !== "true";
    b.setAttribute("aria-pressed", String(on));
    panel.classList.toggle("wiping", on);
    return;
  }
  const r = state.results[panel.id];
  if (!r) return;
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([r.svg], { type: "image/svg+xml" }));
  a.download = `${state.name}.${panel.id}.svg`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

let drag = null;
let syncing = false;
$("engines").addEventListener("pointerdown", (e) => {
  const stage = e.target.closest(".stage");
  if (!stage || stage.closest(".wiping") || !document.body.classList.contains("zoomed")) return;
  drag = { stage, x: e.clientX, y: e.clientY };
  stage.classList.add("grabbing");
  stage.setPointerCapture(e.pointerId);
});
$("engines").addEventListener("pointermove", (e) => {
  const stage = e.target.closest(".stage");
  const panel = stage && stage.closest(".wiping");
  if (panel) {
    const r = stage.querySelector(".frame").getBoundingClientRect();
    panel.style.setProperty("--x", `${Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100))}%`);
  }
  if (!drag) return;
  drag.stage.scrollLeft -= e.clientX - drag.x;
  drag.stage.scrollTop -= e.clientY - drag.y;
  drag.x = e.clientX;
  drag.y = e.clientY;
});
for (const ev of ["pointerup", "pointercancel"])
  $("engines").addEventListener(ev, () => {
    if (drag) drag.stage.classList.remove("grabbing");
    drag = null;
  });
// pan one canvas, pan them all (same place in each)
$("engines").addEventListener(
  "scroll",
  (e) => {
    const s = e.target;
    if (syncing || !s.classList || !s.classList.contains("stage")) return;
    syncing = true;
    document.querySelectorAll(".stage").forEach((o) => {
      if (o !== s) {
        o.scrollLeft = s.scrollLeft;
        o.scrollTop = s.scrollTop;
      }
    });
    requestAnimationFrame(() => (syncing = false));
  },
  true,
);
