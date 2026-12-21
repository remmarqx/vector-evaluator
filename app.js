// Vector Evaluator: one imported image through each vectorizer, shown side by side.
// APEX's vectorizer (vendor/apex) is called exactly as APEX's Builder calls it (apps/builder/js/controller.js,
// _loadLogo -> eraseLogo -> traceLogo -> DTP.Vectorize.traceAsync), so the shapes match what APEX prints: with its new
// engine (the Builder's default since Dec 7) and with its classic one (the Builder's ?vectorizer=classic).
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

const APEX_OPTS = { colors: "auto", removeBackground: false }; // the Builder's settings for a new upload
/** APEX's vectorizer with one engine ("new" or "classic"), as the Builder runs it */
const apexWith = (engine) => ({
  // The Builder: a background it can tell opens the eraser with it erased; "Use this" traces the eraser's canvas
  // (traceLogo: the work picture, its mask and scale, and the original as source, which the new engine reads)
  removed(img) {
    const V = DTP.Vectorize;
    const { w, h, k } = V.workSize(img.naturalWidth, img.naturalHeight);
    const guess = DTP.BackgroundEraser.autoMask(canvasOf(img, w, h).data, w, h);
    if (!guess.some((v) => v)) return V.traceAsync(img, { ...APEX_OPTS, mask: null, scale: null, source: img }, { engine }); // nothing to erase
    const er = canvasOf(img, w, h, "high"); // the eraser draws its own copy and guesses again on it
    const mask = DTP.BackgroundEraser.autoMask(er.data, w, h);
    return V.traceAsync(er.c, { ...APEX_OPTS, mask, scale: k, source: img }, { engine });
  },
  // The same with no eraser: the background stays, traced as one of the colors
  preserved(img) {
    return DTP.Vectorize.traceAsync(img, { ...APEX_OPTS, mask: null, scale: null, source: img }, { engine });
  },
});

const ENGINES = [
  // ownFrame: drawn in its own SVG's viewBox. again: false, a second run costs an API credit, so VM-15 doesn't re-run it
  { id: "vectorizer-ai", name: "Vectorizer.AI", sub: "the benchmark · API, as production calls it · unlimited colors, gap filler on · 1 credit per new image", run: VectorizerAI, ownFrame: true, again: false,
    subs: { removed: "largest shape touching all four borders removed", preserved: "as the API returns it" } },
  // apex: true (the eraser's background guess and the source's colors come from APEX classic: seconds, not 20-40 s)
  { id: "apex", name: "APEX", sub: "the Builder's flow · new engine (the Vectorizer's, 0.1.0; the Builder's default) · colors: auto · 20–40 s an image", run: apexWith("new"), apex: true, again: false }, // (again: no VM-15 re-run, it would take another 20-40 s and up to 1 GB)
  { id: "apex-classic", name: "APEX classic", sub: "the Builder's flow · classic engine (?vectorizer=classic) · colors: auto", run: apexWith("classic"), apex: true },
  // the Vexel API: one engine per method, from Vexel (GET /api/vexel-api/methods: its top methods change, so none are
  // named here); this stands in until they come (vexelMethods() puts them in its place)
  { id: "vexel-api", name: "Vexel API", sub: "Vexel's current top methods, each its own engine · fresh each time · seconds an image", group: "vexel-api", empty: "Loading Vexel's methods…" },
  { id: "vexel-v4r1", name: "Vexel v4-r1", sub: "Vexel's tracer on the v4-r1 model's enlargement · local Vexel server · about 1½ minutes per new 1000 px image with Core ML on a Mac, 6–8 on a CPU", run: VexelV4, ownFrame: true, again: false,
    subs: { removed: "largest shape touching all four borders removed", preserved: "as Vexel returns it" } },
  { id: "vexel-v5", name: "Vexel v5", sub: "vectorizer not connected" },
];
const MODES = [
  { id: "removed", title: "Background removed", sub: "eraser's guess, accepted as is" },
  { id: "preserved", title: "Background preserved", sub: "no eraser" },
];

const ICON_WIPE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1v14M5 4 2 8l3 4M11 4l3 4-3 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_DL = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2 12v2h12v-2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const state = { gen: 0, name: "", file: null, running: new Set(), img: null, url: null, results: {}, src: null, bg: null, profile: "logo", intent: "smooth", standard: "vm" };

// ---------------------------------------------------------------- the page
const BENCH = "vectorizer-ai"; // (the benchmark: shown with the original in the sidebar, not among the methods)
const METHODS = ENGINES.filter((e) => e.id !== BENCH);
const engineHTML = (e, cls) => `<section class="${cls}" data-engine="${e.id}"${e.run ? "" : " data-standby"}>
    <div class="engine-head"><h2>${e.name}</h2><span class="sub">${esc(e.sub)}</span><span class="grow"></span>
      <span class="pill${e.run ? " active" : ""}">${e.run ? "Active" : "Standby"}</span></div>
    <div class="panels">${MODES.map(
      (m) => `<figure class="panel" id="${e.id}-${m.id}">
        <header><b>${m.title}</b>${e.run ? `<span class="sub">${e.subs?.[m.id] ?? m.sub}</span>` : ""}
          ${e.run ? `<span class="tools"><button class="tool diff-btn" aria-pressed="false" disabled title="Difference map: where and how it differs from the original">Diff</button><button class="tool wipe" aria-pressed="false" disabled title="Drag across to compare with the original">${ICON_WIPE}Wipe</button><button class="tool dl" disabled title="Download this SVG" aria-label="Download SVG">${ICON_DL}</button></span>` : ""}</header>
        <div class="stage"><div class="frame"><div class="art">${
          e.run ? '<p class="muted">Import an image to start.</p>' : `<div class="empty"><b>${esc(e.empty || `${e.name} not connected yet`)}</b><span>Its vectorizer will run here</span></div>`
        }</div><img class="diff" alt=""><img class="spot" alt=""><img class="peek" alt=""><div class="wipe-line"></div></div></div><div class="diff-key"></div><div class="spot-key" role="status"></div>
        <footer><span class="colors">${e.run ? "" : '<span class="muted">Awaiting vectorization run</span>'}</span><span class="pts mono" title="Vector points (anchor points) in this SVG"></span><span class="stats mono">— ms · — KB</span></footer>
        ${e.run ? '<section class="eval" hidden></section>' : ""}
      </figure>`,
    ).join("")}</div>
  </section>`;
$("engines").innerHTML = METHODS.map((e) => engineHTML(e, "engine")).join("");
// Vectorizer.AI in the original's box: the canvas where the original's is, then which result it is, its footer and
// score; one of its two results at a time (each panel's switch shows its own as pressed, and swaps to the other)
$("ref-bench").innerHTML = engineHTML(ENGINES.find((e) => e.id === BENCH), "bench-engine");
for (const m of MODES)
  $(`${BENCH}-${m.id}`).querySelector(".stage").insertAdjacentHTML("afterend",
    `<div class="bench-bar"><div class="seg bench-mode" role="group" aria-label="Vectorizer.AI's result to show">${MODES.map((o) =>
      `<button data-mode="${o.id}" aria-pressed="${o.id === m.id}">${o.id === "removed" ? "Background removed" : "Background kept"}</button>`).join("")}</div>` +
    `<button class="btn small bench-score" type="button" aria-expanded="false" title="Its Vector Metrics score and details">Score</button></div>`);
$(`${BENCH}-preserved`).classList.add("on");

// ---------------------------------------------------------------- the engine filter: which engines run and show
// Several can be chosen: a click on one while all show narrows to it, then clicks add or take away; a family's name
// (APEX, Vexel API, Vexel) takes all of it; All engines shows every one; taking away the last one shows all again.
// Only the chosen ones run on an import (APEX classic always runs: its background guess scores every Background
// removed result); one chosen afterwards runs then. Remembered in this browser.
const FAMILIES = [["apex", "APEX", (e) => e.apex], ["vexel-api", "Vexel API", (e) => e.group === "vexel-api"], ["vexel", "Vexel", (e) => /^vexel-v/.test(e.id)]];
let chosenIds = null; // (null: all)
try { const s = JSON.parse(localStorage.getItem("engines") || "null"); if (Array.isArray(s) && s.length) chosenIds = new Set(s); } catch {}
const chosen = (e) => e.id === BENCH || !chosenIds || chosenIds.has(e.id);
function buildFilter() {
  const chip = (e) => `<button class="chip-btn" data-engine="${e.id}" aria-pressed="false" title="${esc(e.sub)}">${esc(e.short || e.name)}</button>`;
  $("filter").innerHTML = `<button class="chip-btn" data-engine="all" aria-pressed="false">All engines</button>` +
    FAMILIES.map(([id, name, has]) => { const es = METHODS.filter(has);
      return es.length ? `<div class="chip-group"><button class="chip-group-btn" data-group="${id}" aria-pressed="false" title="All of ${esc(name)}">${esc(name)}${es.length > 2 ? ` <span class="mono">${es.length}</span>` : ""}</button><div class="chips">${es.map(chip).join("")}</div></div>` : ""; }).join("");
  showChosen();
}
function showChosen() {
  // (none of the chosen here any more: all; not while Vexel's methods are still on their way)
  if (chosenIds && !METHODS.some((e) => chosenIds.has(e.id)) && !METHODS.some((e) => e.id === "vexel-api")) chosenIds = null;
  const n = METHODS.filter(chosen).length;
  $("filter").querySelector('[data-engine="all"]').setAttribute("aria-pressed", String(!chosenIds));
  $("filter").querySelectorAll(".chip-group [data-engine]").forEach((b) => b.setAttribute("aria-pressed", String(!!chosenIds && chosenIds.has(b.dataset.engine))));
  $("filter").querySelectorAll("[data-group]").forEach((b) => { const es = METHODS.filter(FAMILIES.find((f) => f[0] === b.dataset.group)[2]);
    b.setAttribute("aria-pressed", String(!!chosenIds && es.every((e) => chosenIds.has(e.id)))); });
  document.querySelectorAll("#engines .engine").forEach((s) => (s.hidden = !chosen({ id: s.dataset.engine })));
  $("filter-count").textContent = `${n} of ${METHODS.length}`;
  try { localStorage.setItem("engines", JSON.stringify(chosenIds ? [...chosenIds] : null)); } catch {}
  renderRank();
}
$("filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const ids = b.dataset.group ? METHODS.filter(FAMILIES.find((f) => f[0] === b.dataset.group)[2]).map((e) => e.id) : b.dataset.engine === "all" ? null : [b.dataset.engine];
  if (!ids) chosenIds = null;
  else if (!chosenIds) chosenIds = new Set(ids); // (all showing: narrow to it)
  else if (ids.every((id) => chosenIds.has(id))) ids.forEach((id) => chosenIds.delete(id));
  else ids.forEach((id) => chosenIds.add(id));
  if (chosenIds && !chosenIds.size) chosenIds = null; // (none left: all)
  showChosen();
  runChosen();
});

// ---------------------------------------------------------------- results
function swatches(layers) {
  return [...new Map(layers.map((L) => [L.hex, L])).values()].map((L) => `<i class="sw" style="background:${esc(L.hex)}" title="${esc(L.hex)}"></i>`).join("");
}

/** a path's vector points (anchor points: where each segment ends), in its own coordinates -> [[x, y]]. A closed shape's
 *  last segment back to its start adds no point (counted once, as a drawing program counts anchors) */
function anchors(d) {
  const t = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [], out = [];
  const N = { m: 2, l: 2, t: 2, h: 1, v: 1, c: 6, s: 4, q: 4, a: 7 };
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, start = 0;
  while (i < t.length) {
    if (/^[a-zA-Z]$/.test(t[i])) cmd = t[i++]; // (a whole token: "-1e-4" is a number, not a command)
    const lc = cmd.toLowerCase(), rel = cmd === lc;
    if (lc === "z") {
      const last = out[out.length - 1];
      if (out.length - start > 1 && Math.abs(last[0] - sx) < 1e-6 && Math.abs(last[1] - sy) < 1e-6) out.pop();
      [x, y, start, cmd] = [sx, sy, out.length, ""];
      continue;
    }
    const n = N[lc];
    if (!n) { i++; continue; } // (a number with no command before it: skipped)
    const a = t.slice(i, i + n).map(Number);
    if (a.length < n) break;
    i += n;
    if (lc === "h") x = (rel ? x : 0) + a[0];
    else if (lc === "v") y = (rel ? y : 0) + a[0];
    else [x, y] = [(rel ? x : 0) + a[n - 2], (rel ? y : 0) + a[n - 1]];
    if (lc === "m") { start = out.length; [sx, sy] = [x, y]; cmd = rel ? "l" : "L"; } // (a new shape; more pairs are lines)
    out.push([x, y]);
  }
  return out;
}
{ // self-check
  console.assert(anchors("M0 0L10 0L10 10L0 10L0 0Z").length === 4, "anchors: a closed square, the closing point counted once");
  console.assert(anchors("M0 0 10 0 10 10z m20 0 h5 v5z").length === 6, "anchors: implicit lines, relative moves, h and v");
  console.assert(anchors("M1 1C2 2 3 3 4 4S6 6 7 7").map((p) => p.join()).join(" ") === "1,1 4,4 7,7", "anchors: curves");
  console.assert(anchors("m0 0 l1 1-1e-4 2 3 4").length === 4, "anchors: 1e-4 is a number");
}

async function show(engine, mode, frame, live = () => true) {
  const id = `${engine.id}-${mode.id}`;
  const panel = $(id);
  const t0 = performance.now(), gen = state.gen;
  try {
    let v = await engine.run[mode.id](state.img);
    if (gen !== state.gen || !live()) return null; // (a slow engine's result for an image since replaced, or past its time limit)
    let ms = Math.round(performance.now() - t0), cached = false, hit = false;
    if (v.v) ({ v, ms, cached, hit } = v); // (an API engine reports its own round trip, and whether it came from the cache)
    if (engine.ownFrame) frame = { w: v.w, h: v.h };
    if (!v.layers.length) throw new Error("Nothing traced: the image looks empty (or all background).");
    const paths = v.layers.map((L) => Eval.lib.pathOf(L)).join(""); // (numbers and #hex only: the reader builds them)
    // Apex's own SVG (cropped to the art), downloaded as is; shown in the original's frame so it lines up with it
    const own = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${v.w} ${v.h}">${paths}</svg>`;
    const [cx, cy] = v.crop || [0, 0];
    // its vector points: dots over the outlines in Wireframe (one path of zero-length strokes: fast, the same size at any zoom)
    const points = v.layers.flatMap((L) => anchors(L.d)), r2 = (n) => Math.round(n * 100) / 100;
    const dots = `<path class="pts-dots" d="${points.map(([x, y]) => `M${r2(x)} ${r2(y)}h0`).join("")}"/>`;
    panel.querySelector(".art").innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-cx} ${-cy} ${frame.w} ${frame.h}">${paths}${dots}</svg>`;
    panel.querySelector(".pts").textContent = `${points.length.toLocaleString()} point${points.length === 1 ? "" : "s"}`;
    const colors = new Set(v.layers.map((L) => L.hex)).size; // (a stacked SVG can have a color in several layers)
    panel.querySelector(".colors").innerHTML = `${colors} color${colors > 1 ? "s" : ""} ${swatches(v.layers)}`;
    panel.querySelector(".stats").textContent =
      `${ms < 10000 ? `${ms} ms` : `${(ms / 1000).toFixed(0)} s`}${hit ? " (cached)" : ""} · ${(own.length / 1024).toFixed(1)} KB` + (v.background ? ` · bg ${v.background}` : "");
    panel.querySelector(".stage").classList.add("has-art");
    panel.querySelectorAll(".tool").forEach((b) => (b.disabled = false));
    state.results[id] = { svg: own, v, frame, ms, cached, points: points.length, mode: mode.id, again: engine.again === false ? null : () => engine.run[mode.id](state.img) };
    return v;
  } catch (e) {
    if (gen === state.gen && live()) panel.querySelector(".art").innerHTML = `<p class="error">${esc(e.message)}</p>`;
    return null;
  }
}

// ---------------------------------------------------------------- evaluation (eval.js, the standard)
const VERDICT = { Pass: "pass", "Pass with notes": "notes", Conditional: "cond", Fail: "fail" };

/** the difference map's key: each kind of difference, its color and how much of the picture it covers */
const DIFF_KINDS = [
  ["missing", "Missing", "in the original, left out of the vector"],
  ["extra", "Extra", "added by the vector: specks, blobs, filled-in holes"],
  ["color", "Wrong color", "the shape is there, its color is off"],
  ["edge", "Edge", "an outline a pixel or so off: usually minor"],
];
const diffKey = (d) => d.pct < 0.05 ? '<span class="dk">No visible difference</span>' :
  DIFF_KINDS.map(([k, name, what]) => `<span class="dk" title="${what}"><i class="sw dk-${k}"></i>${name} ${d.parts[k] < 0.05 && d.parts[k] > 0 ? "<0.1" : d.parts[k].toFixed(1)}%</span>`).join("");

// ---------------------------------------------------------------- the metric spotlight: a row's "Where?" on the picture
const spotBtn = (metric) => `<button class="spot-btn" type="button" data-spot="${metric}" aria-pressed="false" title="Show where on the picture this went wrong">Where?</button>`;
const hasSpots = (sp) => !!sp && ((sp.pts && sp.pts.length > 0) || (!!sp.mask && sp.mask.some((v) => v)));
function clearSpot(panel) {
  panel.classList.remove("spotting");
  panel.querySelector(".spot")?.removeAttribute("src");
  const k = panel.querySelector(".spot-key");
  if (k) k.textContent = "";
  panel.querySelectorAll(".spot-btn").forEach((b) => b.setAttribute("aria-pressed", "false"));
}
/** the picture darkened except where the metric went wrong (bright pink), with rings around small spots so they're findable */
function spotImage(sp, w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d"), img = g.createImageData(w, h), d = img.data, big = Math.max(w, h);
  // thicken the mask a little so a 1 px line shows at 100%
  const R = Math.max(1, Math.round(big / 500)), m = new Uint8Array(w * h), m2 = new Uint8Array(w * h);
  let count = 0;
  if (sp.mask) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (sp.mask[y * w + x]) for (let k = Math.max(0, x - R); k <= Math.min(w - 1, x + R); k++) m[y * w + k] = 1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) for (let k = Math.max(0, y - R); k <= Math.min(h - 1, y + R); k++) m2[k * w + x] = 1;
    count = sp.mask.reduce((t, v) => t + v, 0);
  }
  for (let i = 0; i < w * h; i++) d.set(m2[i] ? [255, 0, 110, 235] : [12, 12, 16, 150], 4 * i);
  g.putImageData(img, 0, 0);
  // rings: every point, and every small cluster of the mask (on a coarse grid)
  const rings = (sp.pts || []).map(([x, y]) => [x, y, 0]);
  if (sp.mask) {
    const cell = Math.max(4, Math.ceil(big / 50)), gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), grid = new Uint8Array(gw * gh);
    for (let i = 0; i < w * h; i++) if (sp.mask[i]) grid[((i / w / cell) | 0) * gw + (((i % w) / cell) | 0)] = 1;
    const seen = new Uint8Array(gw * gh);
    for (let s0 = 0; s0 < grid.length; s0++) {
      if (!grid[s0] || seen[s0]) continue;
      let x0 = gw, y0 = gh, x1 = 0, y1 = 0;
      const st = [s0];
      seen[s0] = 1;
      while (st.length) {
        const j = st.pop(), x = j % gw, y = (j / gw) | 0;
        (x0 = Math.min(x0, x)), (x1 = Math.max(x1, x)), (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y));
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy, k = yy * gw + xx;
          if (xx >= 0 && yy >= 0 && xx < gw && yy < gh && grid[k] && !seen[k]) (seen[k] = 1), st.push(k);
        }
      }
      // (a big region is plain to see already: rings only for the small ones)
      if (x1 - x0 <= 2 && y1 - y0 <= 2) rings.push([((x0 + x1 + 1) / 2) * cell, ((y0 + y1 + 1) / 2) * cell, ((Math.max(x1 - x0, y1 - y0) + 1) * cell) / 2]);
    }
  }
  g.strokeStyle = "#ff006e";
  g.lineWidth = Math.max(2, big / 250);
  rings.slice(0, 200).forEach(([x, y, r]) => { g.beginPath(); g.arc(x, y, Math.max(r * 1.3, big / 40), 0, 2 * Math.PI); g.stroke(); });
  return { url: c.toDataURL(), count, rings: rings.length };
}
/** Claude's own findings: the picture darkened except inside its boxes, each outlined in pink and numbered */
function claudeImage(findings, w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d"), big = Math.max(w, h), box = (f) => [f.x * w, f.y * h, f.w * w, f.h * h];
  g.fillStyle = "rgba(12, 12, 16, 0.55)";
  g.fillRect(0, 0, w, h);
  findings.forEach((f) => g.clearRect(...box(f)));
  g.lineWidth = Math.max(2, big / 250);
  g.font = `bold ${Math.max(12, Math.round(big / 28))}px system-ui, sans-serif`;
  g.textBaseline = "top";
  // (findings on the same place share one box, labeled with all their numbers)
  const same = new Map(), labels = [];
  findings.forEach((f, i) => { const k = box(f).map(Math.round).join(","); same.set(k, [...(same.get(k) || []), i + 1]); });
  [...same.values()].forEach((nums) => {
    const f = findings[nums[0] - 1], [x, y, bw, bh] = box(f), t = nums.join(", "), pad = g.lineWidth * 2, tw = g.measureText(t).width + pad * 2, th = Math.max(12, big / 28) + pad;
    g.strokeStyle = "#ff006e";
    g.strokeRect(x, y, bw, bh);
    // its number, just above the box (inside it when the box is at the top), moved right past any label already there
    let lx = x;
    const ly = Math.max(0, y - th);
    while (labels.some(([ax, ay, aw]) => Math.abs(ay - ly) < th && lx < ax + aw && ax < lx + tw)) lx = labels.filter(([ax, ay, aw]) => Math.abs(ay - ly) < th && lx < ax + aw && ax < lx + tw).reduce((m, [ax, , aw]) => Math.max(m, ax + aw + 2), lx);
    labels.push([lx, ly, tw]);
    g.fillStyle = "#ff006e";
    g.fillRect(lx, ly, tw, th);
    g.fillStyle = "#fff";
    g.fillText(t, lx + pad, ly + pad / 2);
  });
  return c.toDataURL();
}
const claudeOf = (id) => { const a = state.ai?.status === "done" && state.ai.data.results[id]; return a && !a.error ? a : null; };
const findingsKey = (fs) => fs.map((f, i) => `<span><b>${i + 1}</b> ${esc(AI_RUBRIC[f.fault] || f.fault)}: ${esc(f.note)}</span>`).join(" · ");
// Claude's rubric items show where the measurements found that kind of fault (Claude's own marks: the "claude" spot)
const AI_RUBRIC = { smudges: "Smudges", stray_shapes: "Stray shapes", color_bleed: "Color bleed", jagged_edges: "Jagged edges", broken_borders: "Broken borders", professional: "Professionally drawn" };
const AI_SPOTS = { smudges: ["VM-06", "VM-07"], stray_shapes: ["VM-11"], color_bleed: ["VM-05", "VM-01"], jagged_edges: ["VM-04", "VM-02"],
  broken_borders: ["VM-09", "VM-02"], professional: ["VM-01", "VM-02", "VM-04", "VM-05", "VM-06", "VM-07", "VM-09", "VM-11"] };
/** a metric's spots, or ("ai:smudges") those of the metrics behind a rubric item, together */
function spotsOf(r, key) {
  if (!key.startsWith("ai:")) return r.vm.spots.by[key];
  const n = r.vm.spots.w * r.vm.spots.h, out = { mask: null, pts: [] };
  for (const m of AI_SPOTS[key.slice(3)]) {
    const sp = r.vm.spots.by[m];
    if (sp?.mask) { out.mask ||= new Uint8Array(n); for (let i = 0; i < n; i++) if (sp.mask[i]) out.mask[i] = 1; }
    if (sp?.pts) out.pts.push(...sp.pts);
  }
  return out;
}

function showSpot(panel, id, metric) {
  if (metric === "claude") {
    const r = state.results[id], fs = claudeOf(id)?.findings || [];
    panel.querySelector(".spot").src = claudeImage(fs, r.vm.spots.w, r.vm.spots.h);
    panel.classList.add("spotting");
    panel.querySelectorAll(".spot-btn").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.spot === metric)));
    panel.querySelector(".spot-key").innerHTML = `<span><b>Where Claude sees faults</b> (boxed in pink, approximate: Claude's eye, not a measurement):</span> ${findingsKey(fs)} ` +
      `<button class="btn small spot-off" type="button">Clear</button>`;
    return;
  }
  const r = state.results[id], sp = spotsOf(r, metric), ai = metric.startsWith("ai:"), row = !ai && r.vmRows.find((x) => x.id === metric);
  const { url, count, rings } = spotImage(sp, r.vm.spots.w, r.vm.spots.h);
  panel.querySelector(".spot").src = url;
  panel.classList.add("spotting");
  panel.querySelectorAll(".spot-btn").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.spot === metric)));
  const share = count / (r.vm.spots.w * r.vm.spots.h);
  const where = [share >= 0.0001 ? `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}% of the picture` : "", rings ? `${rings} small spot${rings === 1 ? "" : "s"} circled` : ""].filter(Boolean).join(", ");
  panel.querySelector(".spot-key").innerHTML =
    (ai ? `<span><b>Where:</b> ${esc(AI_RUBRIC[metric.slice(3)])}, in pink${where ? ` (${esc(where)})` : ""}: where the measurements found this kind of fault (${esc(AI_SPOTS[metric.slice(3)].join(", "))}).</span> `
      : `<span><b>Where:</b> ${esc(metric)} ${esc(row.name)}, in pink${where ? ` (${esc(where)})` : ""}.</span> <span class="muted">${esc(SEE[metric] || "")}</span> `) +
    `<button class="btn small spot-off" type="button">Clear</button>`;
}

async function evaluate(id, mode) {
  const r = state.results[id];
  const box = $(id).querySelector(".eval");
  box.hidden = false;
  box.innerHTML = '<p class="muted">Evaluating against the original…</p>';
  await nextFrame();
  try {
    r.m = await Eval.measure(state.src, { v: r.v, own: r.svg, frame: r.frame, exact: r.exact }, mode, state.bg);
    r.edit = await Edit.check(state.src, { v: r.v, frame: r.frame }).catch(() => null); // (the ranking's editability)
    $(id).querySelector(".diff").src = r.m.diff.url;
    $(id).querySelector(".diff-key").innerHTML = diffKey(r.m.diff);
    await renderEval(id);
  } catch (e) {
    box.innerHTML = `<p class="error">Couldn't evaluate: ${esc(e.message)}</p>`;
  }
}

function renderEval(id) {
  const r = state.results[id];
  if (!r || !r.m) return;
  return renderVM(id).then(() => state.standard === "ai" && state.results[id] === r && renderAI(id));
}

// ---------------------------------------------------------------- Vector Metrics (vm.js), the other page
async function renderVM(id) {
  const r = state.results[id];
  clearSpot($(id));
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
    if (state.results[id] !== r) return; // (a new image meanwhile)
  }
  const size = (x) => new Blob([x.svg]).size;
  const ref = vz && vz.m ? { segments: vz.m.noise.nodes, bytes: size(vz) } : null;
  const s = VM.score(r.m, r.vm, state.profile, ref, state.intent);
  r.vmRows = s.rows;
  r.vmVerdict = s.verdict; // (the AI Assisted page starts from it)
  r.vmTotal = s.total; // (the ranking's accuracy score)
  // why it fails, for the Ranking: simple (what you'd see) and technical (each metric, its score and what was measured)
  const low = s.rows.filter((x) => x.crit && x.score != null && x.score < 3);
  r.vmWhy = {
    simple: [...new Set([...s.hardFails.map(plainFail), ...low.map((x) => SEE[x.id] || PLAIN_VM[x.id] || x.name)])],
    tech: [...s.hardFails.map((h) => `Hard fail: ${h}`), ...low.map((x) => `${x.id} ${x.name}: ${x.score} out of 5. Measured: ${x.value}${x.limit ? ` (gates: ${x.limit})` : ""}`)],
  };
  renderRank();
  const S = vz && vz.vm ? VM.score(vz.m, vz.vm, state.profile, null, state.intent) : null;
  const bp = S && VM.parity(s, r.vm, { ms: r.ms, segments: r.m.noise.nodes, bytes: size(r) }, S, vz.vm, { ms: vz.cached ? null : vz.ms, segments: vz.m.noise.nodes, bytes: size(vz) });
  r.vmCrit = s.crit; // (for the developer report)
  r.vmBench = bp ? { gap: bp.gap, result: bp.result } : null;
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
    `<div class="muted small">Vector Metrics · ${state.profile === "text" ? "Text-heavy" : "Logo / brand"} weights, each criterion its lowest metric · vs the attainable reference ` +
    `(recipe v${r.vm.ref.recipe}) of the ${state.src.w} × ${state.src.h} px original` +
    (r.vm.ref.texture >= 0.001 ? `, ${(r.vm.ref.texture * 100).toFixed(1)}% left out as texture` : "") + `</div>` +
    (bp ? `<div class="bench ${bp.result}">vs Vectorizer.AI: <b>${bp.gap > 0 ? "+" : ""}${bp.gap}</b> (${S.bench}, VM-14 left out), a ${bp.result}</div>`
      : id === vzId ? '<div class="bench">The benchmark the other engines are compared with</div>' : "") +
    `</div>${DETAILS_BTN}</div>${explain(s, true, bp, (m) => hasSpots(r.vm.spots.by[m]))}<div class="eval-body">` +
    (notes ? `<ul class="notes">${notes}</ul>` : "") +
    (bp ? benchTable(bp, S) : "") +
    `<table class="crit"><thead><tr><th>Criterion</th><th>Measured</th><th>Score</th><th class="num">Weight</th></tr></thead><tbody>` +
    s.rows
      .map(
        (c) =>
          `<tr class="${c.score == null ? "na" : c.score < 3 ? "low" : c.score < 4 ? "warn" : ""}">` +
          `<td>${c.id} ${c.name}<div class="muted small">${c.crit ? esc(CN[c.crit]) : "Method level"}</div>` +
          (c.score != null && c.score < 5 && hasSpots(r.vm.spots.by[c.id]) ? spotBtn(c.id) : "") + `</td>` +
          `<td>${esc(c.value)}<div class="muted small">${esc(c.limit)}</div></td>` +
          `<td class="dots" title="${c.score == null ? "N/A" : c.score + " of 5"}">${c.score == null ? "N/A" : dots(c.score)}</td>` +
          `<td class="num mono" title="${c.share != null ? "Sets its criterion's score" : c.crit && c.score != null ? "Its criterion takes a lower metric" : ""}">${c.share != null ? Math.round(c.share) + "%" : "—"}</td></tr>`,
      )
      .join("") +
    "</tbody></table></div>";
  syncDetails();
}

// ---------------------------------------------------------------- AI Assisted: Vector Metrics plus two free AI checks
// Vector Metrics rev 68, AI-assisted review: advisory, a separate lane. It can flag or lower a result, never raise it
// or override a gate or hard fail. Both checks are free: Tesseract reads text on this computer (automatic), and the
// Claude review runs Claude Code on the user's Claude plan (on a click: it counts toward the plan's usage limits).
const AI_MAX = 768; // (px, the longer side of each picture Claude sees)
const OCR_MAX = 2000; // (px: Tesseract reads small text better from a bigger picture)
const ENGINE_OF = (id) => ENGINES.find((e) => id.startsWith(e.id + "-"));
function fit(max) {
  const k = Math.min(1, max / Math.max(state.src.w, state.src.h));
  return [Math.max(1, Math.round(state.src.w * k)), Math.max(1, Math.round(state.src.h * k))];
}
async function paint(draw, [w, h]) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  await draw(c.getContext("2d"), w, h);
  return c;
}
const drawSvg = (svg) => (g, w, h) => new Promise((ok, no) => {
  const im = new Image(), url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  im.onload = () => { g.drawImage(im, 0, 0, w, h); URL.revokeObjectURL(url); ok(); };
  im.onerror = () => { URL.revokeObjectURL(url); no(new Error("couldn't draw an output")); };
  im.src = url;
});
const drawOriginal = (g, w, h) => g.drawImage(state.img, 0, 0, w, h);
const b64 = (c) => c.toDataURL("image/png").split(",")[1];
const aiIds = () => Object.keys(state.results).filter((id) => state.results[id].m);

/** Tesseract's words for the original ("orig") or one output, read once per image -> Promise<[word]> */
function ocrWords(key) {
  const o = (state.ocr ||= {});
  return (o[key] ||= (async () => {
    const size = fit(OCR_MAX);
    const c = await paint(key === "orig" ? drawOriginal : drawSvg(state.results[key].m.raw.svgAt(...size)), size);
    const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
    const res = await fetch("/api/ocr", { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
    const data = await res.json().catch(() => ({ error: `The server answered ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `The server answered ${res.status}`);
    return data.words;
  })());
}
const textKey = (words) => words.map((w) => w.toUpperCase().replace(/[^0-9A-Z]/g, "")).sort().join(" ");
/** the free text check (VM-12): the output's words vs the original's -> { orig, out, differs } or { error } */
async function textCheck(id) {
  try {
    const [orig, out] = await Promise.all([ocrWords("orig"), ocrWords(id)]);
    return { orig: orig.join(" "), out: out.join(" "), differs: orig.length > 0 && textKey(orig) !== textKey(out) };
  } catch (e) {
    return { error: e.message };
  }
}

/** Claude's review, started by itself once every engine has finished with this image (and again when the Vexel API's
 *  method changes); one at a time: a change while one runs reviews again after it */
function autoReview(gen) {
  if (gen !== state.gen || !aiIds().length) return;
  if (state.ai?.status === "running") return void (state.aiAgain = true);
  state.aiAgain = false;
  runAI().then(() => state.aiAgain && autoReview(state.gen));
}

async function runAI() {
  const gen = state.gen, ids = aiIds();
  state.ai = { status: "running", ids };
  ids.forEach(renderEval);
  try {
    const size = fit(AI_MAX);
    const original = b64(await paint(drawOriginal, size));
    // in batches of up to 12 outputs (the most one review takes): each output's rating stands on its own; its rank is
    // among its batch
    const BATCH = 12, n = Math.ceil(ids.length / BATCH), data = { results: {} };
    let cached = true;
    for (let k = 0; k < n; k++) {
      const part = ids.slice(Math.round((k * ids.length) / n), Math.round(((k + 1) * ids.length) / n)), outputs = {};
      for (const id of part) outputs[id] = b64(await paint(drawSvg(state.results[id].m.raw.svgAt(...size)), size));
      const res = await fetch("/api/ai-review", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ original, outputs }) });
      const d = await res.json().catch(() => ({ error: `The server answered ${res.status}` }));
      if (!res.ok) throw new Error(d.error || `The server answered ${res.status}`);
      cached &&= res.headers.get("X-Cache") === "hit";
      Object.assign(data, { model: d.model, prompt: d.prompt, tolerance: d.tolerance, count: ids.length, batches: n });
      for (const [id, r] of Object.entries(d.results)) data.results[id] = { ...r, of: part.length, batch: n > 1 ? k + 1 : null };
      if (gen !== state.gen) return;
    }
    if (gen === state.gen) state.ai = { status: "done", ids, data, cached };
  } catch (e) {
    if (gen === state.gen) state.ai = { status: "error", ids, error: e.message };
  }
  if (gen === state.gen) Object.keys(state.results).forEach(renderEval);
}

/** the metrics' verdict, lowered by the AI checks' flags (never raised) -> { verdict, flags } */
function withAI(verdict, a, t) {
  const flags = [];
  if (t.differs) flags.push(`its text reads “${t.out || "nothing"}” where the original reads “${t.orig}”`);
  if (a && a.rating < 3) flags.push(`Claude rates it ${a.rating} of 5`);
  if (a && !a.same_logo) flags.push("Claude says it may not read as the same logo");
  if (a && !a.stable) flags.push(`Claude's two passes disagree (${a.passes.join(" vs ")})`);
  return { verdict: verdict === "Fail" ? "Fail" : flags.length ? "Flagged for review" : verdict, flags };
}

async function renderAI(id) {
  const r = state.results[id], gen = state.gen;
  const t = await textCheck(id);
  if (gen !== state.gen || state.results[id] !== r || state.standard !== "ai") return;
  const box = $(id).querySelector(".eval"), head = box.querySelector(".eval-head");
  if (!head) return; // (Vector Metrics couldn't score it: nothing to assist)
  const ai = state.ai, n = aiIds().length;
  const a = ai?.status === "done" && ai.data.results[id] && !ai.data.results[id].error ? ai.data.results[id] : null;
  const v = withAI(r.vmVerdict, a, t), cls = VERDICT[v.verdict] || "cond";
  const text = t.error ? `<p class="error small">Text check didn't run: ${esc(t.error)}</p>` :
    !t.orig ? `<p class="small">Text check (VM-12): no text found in the original.</p>` :
    `<p class="small">Text check (VM-12): the original reads “${esc(t.orig)}”; this output reads “${esc(t.out || "nothing")}” · ` +
      `<b>${t.differs ? "differs" : "matches"}</b></p>`;
  let claude;
  if (!ai) {
    claude = `<p class="muted">Claude reviews this image by itself once every engine has finished: the original and the ` +
      `${n} output${n === 1 ? "" : "s"}, unlabeled, twice. It runs Claude Code on this computer with your Claude plan (no API ` +
      `charges; it counts toward the plan's usage limits). The same images again come from the cache.</p>`;
  } else if (ai.status === "running") {
    claude = `<p class="muted">Claude is reviewing ${ai.ids.length} outputs, twice (a minute or two)…</p>`;
  } else if (ai.status === "error") {
    claude = `<p class="error">Claude review failed: ${esc(ai.error)}</p><button class="btn small ai-run" type="button">Try again</button>`;
  } else if (!ai.data.results[id]) {
    claude = `<p class="muted">This output wasn't ready when Claude reviewed.</p><button class="btn small ai-run" type="button">Review again with all ${n} outputs</button>`;
  } else if (ai.data.results[id].error) {
    claude = `<p class="error">${esc(ai.data.results[id].error)}</p>`;
  } else {
    const eng = ENGINE_OF(id);
    claude =
      `<p><b>Claude rates it ${a.rating.toFixed(1)} of 5</b> · ranked ${a.rank == null ? "—" : a.rank.toFixed(1)} of ${a.of ?? ai.data.count}${a.batch ? ` in batch ${a.batch} of ${ai.data.batches}` : ""}` +
      ` · ${a.stable ? "both passes agree" : "unstable"} · ${a.same_logo ? "same logo" : "may not be the same logo"}</p>` +
      `<p>${esc(a.why)}</p>` +
      (a.findings?.length ? `<p><button class="btn small spot-btn" type="button" data-spot="claude" aria-pressed="false" title="Show the places Claude marked on this output">Where Claude sees faults (${a.findings.length})</button></p>`
        : a.findings ? `<p class="muted small">Claude marked no faults on this output.</p>` : "") +
      // (each item a Where? of its own, when the measurements found anything of that kind)
      `<div class="ai-rubric">${Object.entries(AI_RUBRIC).map(([k, t]) => hasSpots(spotsOf(r, `ai:${k}`))
        ? `<button class="chip small spot-btn ai-where" type="button" data-spot="ai:${k}" aria-pressed="false" title="Show where on the picture: where the measurements found this kind of fault">${t} ${a.rubric[k].toFixed(1)}</button>`
        : `<span class="chip small" title="The measurements found nothing of this kind to show">${t} ${a.rubric[k].toFixed(1)}</span>`).join("")}</div>` +
      `<p class="muted small">Seen blind as output ${esc(a.label)} <span class="ai-who">(it was ${esc(eng ? eng.name : id)})</span> · ${esc(ai.data.model)}, prompt ${esc(ai.data.prompt)}` +
      `${ai.cached ? " · from the cache" : ""}</p>`;
  }
  const html =
    `<div class="ai-verdict">With AI assistance: <span class="verdict ${cls}">${v.verdict}</span>` +
    `<span class="muted small"> · Vector Metrics alone: ${esc(r.vmVerdict)}</span></div>` +
    (v.flags.length ? `<p class="small">${v.verdict === "Fail" ? "Also" : "Lowered because"} ${esc(v.flags.join("; "))}.</p>` : "") +
    text + claude +
    `<p class="muted small">Advisory only: not yet calibrated against people's blind ratings, so it doesn't count toward any ranking.</p>`;
  box.querySelector(".ai-lane")?.remove();
  head.insertAdjacentHTML("afterend", `<section class="ai-lane" aria-label="AI-assisted review">${html}</section>`);
}
document.addEventListener("click", (e) => {
  if (e.target.closest(".ai-run") && state.ai?.status !== "running") runAI();
});

/** one result's Vector Metrics measurement, made once (both its own panel and the panels that compare with it ask) */
function vmOf(id) {
  const r = state.results[id];
  r.vmP ||= VM.measure(state.src, { v: r.v, own: r.svg, frame: r.frame }, r.mode, r.m, { again: r.again, ms: r.ms, truth: !!r.exact }).then((x) => (r.vm = x));
  return r.vmP;
}
/** BP-1 to BP-5 as a small table above the metrics */
function benchTable(bp, S) {
  const f = (x, d = 2) => (x == null ? "—" : x.toFixed(d));
  const trail = bp.gaps.filter((g) => g.gap < 0), lead = bp.gaps.filter((g) => g.gap > 0);
  const list = (a) => a.map((g) => `${g.id} ${g.name} ${g.gap > 0 ? "+" : ""}${g.gap}`).join(", ");
  const rows = [
    ["BP-1 Score gap", `${bp.gap > 0 ? "+" : ""}${bp.gap} points (Vectorizer.AI scores ${S.bench}); both scored with VM-14 left out, since Vectorizer.AI is its reference. Cost is in BP-5.`],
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
  "VM-09": "holes (like inside letters) stay open, no gaps show and the paths are well formed", "VM-10": "thin lines survive", "VM-11": "no stray specks",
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
function explain(s, vm, bp = null, where = () => false) {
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
    `<p><b>Why ${s.total} out of 100:</b> each area is graded 1 to 5 (5 ${vm ? "matches the best vector this original allows" : "matches the original"}, 3 is just acceptable, 1 is unusable) ` +
    `and counts by how much it matters${vm ? "; an area takes the grade of its worst check" : ""}. ` +
    (lost.length ? "Points lost:</p>" : "Every area got 5 out of 5.</p>") +
    (lost.length
      ? `<ul>${li(lost.slice(0, 5).map(({ c, pts }) => `${name(c)}: −${pts.toFixed(1)} (graded ${c.score} out of 5; worth ${Math.round(c.share)}% of the score)`))}` +
        (lost.length > 5 ? `<li>${lost.length - 5} more, smaller</li>` : "") + "</ul>"
      : "") +
    (na.length ? `<p>Not checked here, so the other areas share their weight: ${esc(na.join(", "))}.</p>` : "");
  const behind = bp ? bp.gaps.filter((g) => g.gap < 0).map((g) => `${PLAIN_VM[g.id] || g.name} (${g.id}, ${g.gap})`) : [];
  const bench = !bp ? "" :
    `<p class="vs-bench"><b>Against Vectorizer.AI</b> (the benchmark, judged against the same original): ` +
    (bp.result === "win" ? `${bp.gap} points better, a win` : bp.result === "loss" ? `${-bp.gap} points worse, a loss` : `within 2 points, a tie`) +
    (behind.length ? `. It does worse on: ${esc(behind.join("; "))}` : ". It does no worse on any check") +
    `. Being different from Vectorizer.AI isn't marked down; only closeness to the original counts. File size is left out of this comparison, since Vectorizer.AI's file is what it's measured against.</p>`;
  const fair = vm ? "<p>A vector is compared with a cleaned-up version of the original, so things no vector should copy, such as JPEG blocks, paper grain, specks and the soft pixels along edges, aren't marked down.</p>" : "";
  return `<div class="why" hidden>${WHY_SWITCH}<div class="why-simple">${simple(s, vm, bp, where)}</div>` +
    `<div class="why-tech">${verdict}${score}${fair}${bench}<p class="muted">${rule}</p></div></div>`;
}
// ---- the same explanation in everyday words (the default); "Technical" shows the one above
const WHY_SWITCH = '<div class="why-switch" role="group" aria-label="Explanation style">' +
  '<button type="button" data-tech="0">Simple</button><button type="button" data-tech="1">Technical</button></div>';
// what you'd see when an area or a check scores low
const SEE = {
  edge: "Edges and small details don't line up with the original.", curve: "Curves and corners lost their shape.",
  color: "Some colors are off.", structure: "Shapes, holes or gaps came out wrong.", noise: "Stray dots or clutter appear.",
  type: "Text is harder to read.", alpha: "See-through parts or soft edges are wrong.", thin: "Thin lines or patterns broke up.",
  aspect: "The picture is stretched or cut off.",
  "VM-01": "Some shapes are too big, too small or in the wrong place.", "VM-02": "Edges moved away from where they are in the original.",
  "VM-03": "Sharp corners came out rounded.", "VM-04": "Outlines look wobbly, jagged or blobby.", "VM-05": "Some colors are wrong.",
  "VM-06": "Colors inside shapes look off.", "VM-07": "Color fades look streaky or wrong.", "VM-08": "See-through parts are wrong.",
  "VM-09": "Holes (like the inside of an O) got filled in, gaps show between shapes, or paths are broken (open, crossing themselves or with zero-length pieces).", "VM-10": "Thin lines broke up or disappeared.",
  "VM-11": "Little stray dots appear that aren't in the original.", "VM-12": "Text is harder to read.",
  "VM-13": "The picture is stretched or cut off.", "VM-14": "The file is much bigger than it needs to be.",
};
function simple(s, vm, bp, where) {
  const head = {
    Pass: "✅ <b>Ready to use.</b> It looks like the original.",
    "Pass with notes": "✅ <b>Ready to use,</b> with a few small flaws you may want to look at.",
    Conditional: "⚠️ <b>Almost there.</b> It needs a quick fix by hand before use.",
    Fail: "❌ <b>Not ready to use.</b>",
  }[s.verdict];
  const seen = new Map(), add = (t, metric) => t && !seen.has(t) && seen.set(t, metric); // (text -> its metric, for Where?)
  s.hardFails.forEach((h) => add(plainFail(h)));
  // checks under the minimum first, then the weakest areas
  s.rows.filter((r) => (vm ? r.crit : true) && r.score != null && r.score < 3).sort((a, b) => a.score - b.score).forEach((r) => add(SEE[r.id], r.id));
  if (s.verdict !== "Fail") (vm ? s.crit : s.rows).filter((c) => c.score != null && c.score < 5).sort((a, b) => a.score - b.score).forEach((c) => add(SEE[c.id], vm ? s.rows.find((r) => r.crit === c.id && r.decides)?.id : null));
  const list = [...seen].slice(0, 4);
  const label = s.verdict === "Fail" || s.verdict === "Conditional" ? "What's wrong:" : "Small things to look at:";
  const issues = list.length ? `<p>${label}</p><ul>${list.map(([x, metric]) => `<li>${esc(x)}${metric && where(metric) ? ` ${spotBtn(metric)}` : ""}</li>`).join("")}</ul>` : "";
  const sc = `<p>Score: <b>${s.total} out of 100</b>, for how close it is to the original. 80 or more is a pass, as long as nothing is badly wrong.</p>`;
  const vs = !bp ? "" : `<p class="vs-bench">Compared with Vectorizer.AI: ${bp.result === "win" ? "better" : bp.result === "loss" ? "worse" : "about the same"}.</p>`;
  return `<p>${head}</p>${issues}${sc}${vs}`;
}
const setTech = (on) => {
  document.body.classList.toggle("why-tech-on", on);
  document.querySelectorAll(".why-switch button").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.tech === "1") === on)));
  try { localStorage.setItem("whyTech", on ? "1" : "0"); } catch {}
};
try { setTech(localStorage.getItem("whyTech") === "1"); } catch {}
document.querySelector(".layout").addEventListener("click", (e) => {
  const sb = e.target.closest(".spot-btn, .spot-off");
  if (sb) {
    const panel = sb.closest(".panel");
    return sb.classList.contains("spot-off") || sb.getAttribute("aria-pressed") === "true" ? clearSpot(panel) : showSpot(panel, panel.id, sb.dataset.spot);
  }
  const t = e.target.closest(".why-switch button");
  if (t) return setTech(t.dataset.tech === "1");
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
    box.querySelectorAll(".why-switch button").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.tech === "1") === document.body.classList.contains("why-tech-on"))));
  });
}
$("details").addEventListener("click", () => {
  document.body.classList.toggle("docked");
  document.querySelectorAll(".eval").forEach((box) => delete box.dataset.open);
  syncDetails();
});
document.querySelector(".layout").addEventListener("click", (e) => {
  const b = e.target.closest(".det");
  if (!b) return;
  const box = b.closest(".eval");
  box.dataset.open = detailsOpen(box) ? "0" : "1";
  syncDetails();
});

/** a result panel back to empty, saying what it's waiting for */
function resetPanel(p, waiting) {
  p.querySelector(".art").innerHTML = `<p class="muted">${waiting}</p>`;
  p.querySelector(".colors").textContent = "";
  p.querySelector(".stats").textContent = "— ms · — KB";
  p.querySelector(".pts").textContent = "";
  p.querySelector(".stage").classList.remove("has-art");
  p.querySelectorAll(".tool").forEach((b) => (b.disabled = true));
  p.querySelector(".eval").hidden = true;
  p.querySelector(".diff").removeAttribute("src");
  p.querySelector(".diff-key").textContent = "";
  clearSpot(p);
  p.classList.remove("truth");
}

// ---------------------------------------------------------------- Vexel API: one picked method, both modes from one call
/** Vexel's methods, each its own engine in the Vexel API's place (its sections, the filter); if Vexel's API isn't
 *  there, the stand-in says why */
const VX_SUBS = { removed: "largest shape touching all four borders removed", preserved: "as Vexel returns it" };
fetch("/api/vexel-api/methods")
  .then((r) => r.json().then((d) => (r.ok ? d : Promise.reject(new Error(d.error || `HTTP ${r.status}`)))))
  .then(({ methods }) => {
    const es = methods.map((m) => ({ id: `vexel-api-${m.id}`, name: `Vexel API · ${m.name}`, short: `${m.id} · ${m.name}`, method: `${m.id} · ${m.name}`, group: "vexel-api",
      sub: `Vexel API method ${m.id}: ${m.description} · fresh each time · seconds an image`, run: VexelApiMethod(String(m.id)), ownFrame: true, again: false, subs: VX_SUBS }));
    ENGINES.splice(ENGINES.findIndex((e) => e.id === "vexel-api"), 1, ...es);
    METHODS.splice(METHODS.findIndex((e) => e.id === "vexel-api"), 1, ...es);
    const old = document.querySelector('#engines [data-engine="vexel-api"]');
    old.insertAdjacentHTML("afterend", es.map((e) => engineHTML(e, "engine")).join(""));
    old.remove();
    buildFilter();
    runChosen(); // (an image imported before they came: they run now)
  })
  .catch((err) => {
    const e = ENGINES.find((x) => x.id === "vexel-api");
    e.empty = `Vexel's API isn't answering: ${err.message}`;
    document.querySelector('#engines [data-engine="vexel-api"] .empty b').textContent = e.empty;
  });

// ---------------------------------------------------------------- import: what's accepted, checked by the file's content
const IMPORT_MAX = 20 * 1024 * 1024; // (bytes: serve.py's limit for the engines)
const SVG_SIDE = 1000; // (px: the long side an SVG is drawn at when it doesn't say its own size)
/** the file's real format from its first bytes (a renamed file is caught), or null */
function sniff(b) {
  const at = (i, ...xs) => xs.every((x, k) => b[i + k] === x), text = (i, t) => [...t].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
  const head = new TextDecoder().decode(b.subarray(0, 4096)).replace(/^\uFEFF/, "");
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.test(head)) return "svg";
  return null;
}
{ // self-check
  const B = (...x) => new Uint8Array(x), T = (t) => new TextEncoder().encode(t);
  console.assert(sniff(B(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0)) === "png" && sniff(B(0xff, 0xd8, 0xff, 0xe0)) === "jpeg", "sniff: raster");
  console.assert(sniff(T('<?xml version="1.0"?>\n<!-- by hand -->\n<svg xmlns="http://www.w3.org/2000/svg">')) === "svg" && sniff(T("<svg>")) === "svg", "sniff: svg");
  console.assert(sniff(T("<html><svg>")) === null && sniff(T("hello")) === null && sniff(B()) === null, "sniff: not an image");
}
/** the file checked -> { file, kind, url (what the original shows), img (the picture measured against), svg (an SVG's text) }
 *  or throws a plain message. An SVG is also drawn to a PNG: the picture every output is measured against */
async function readImport(file) {
  if (file.size > IMPORT_MAX) throw new Error(`${file.name} is ${(file.size / 1048576).toFixed(1)} MB; the most is 20 MB.`);
  if (!file.size) throw new Error(`${file.name} is empty.`);
  const kind = sniff(new Uint8Array(await file.slice(0, 4096).arrayBuffer()));
  if (!kind) throw new Error(`${file.name} isn't a PNG, JPG (JPEG) or SVG inside, whatever its name says.`);
  const decode = (url) => new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => (img.naturalWidth ? ok(img) : bad(new Error("no size")));
    img.onerror = () => bad(new Error("unreadable"));
    img.src = url;
  });
  if (kind !== "svg") {
    const url = URL.createObjectURL(file);
    const img = await decode(url).catch(() => { URL.revokeObjectURL(url); throw new Error(`${file.name} looks like a ${kind.toUpperCase()} but couldn't be read (damaged?).`); });
    return { file, kind, url, img, svg: null };
  }
  // an SVG: drawn once to a PNG at its own size (or SVG_SIDE on its long side), which every engine then traces
  const text = await file.text(), doc = new DOMParser().parseFromString(text, "image/svg+xml"), root = doc.documentElement;
  if (doc.querySelector("parsererror") || root.localName !== "svg") throw new Error(`${file.name} isn't a valid SVG (it doesn't parse).`);
  const vb = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
  const own = [parseFloat(root.getAttribute("width")), parseFloat(root.getAttribute("height"))];
  let [w, h] = own.every((x) => x > 0) && !/%/.test(root.getAttribute("width") + root.getAttribute("height")) ? own : vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? [vb[2], vb[3]] : [SVG_SIDE, SVG_SIDE];
  const k = own.every((x) => x > 0) ? Math.min(1, 4000 / Math.max(w, h)) : SVG_SIDE / Math.max(w, h); // (no own size: drawn at SVG_SIDE; never over 4000 px)
  [w, h] = [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
  root.setAttribute("width", w);
  root.setAttribute("height", h);
  if (!root.getAttribute("viewBox") && own.every((x) => x > 0)) root.setAttribute("viewBox", `0 0 ${own[0]} ${own[1]}`);
  // (an <img> draws it: its scripts never run and it can't load anything from outside; the original shows the SVG itself)
  const exact = new XMLSerializer().serializeToString(doc); // (the file at its drawn size: what every panel shows and is measured as)
  const svgUrl = URL.createObjectURL(new Blob([exact], { type: "image/svg+xml" }));
  const im = await decode(svgUrl).catch(() => { URL.revokeObjectURL(svgUrl); throw new Error(`${file.name} is an SVG the browser couldn't draw.`); });
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d", { willReadFrequently: true }).drawImage(im, 0, 0, w, h); // (drawn as eval.js draws for measuring: GPU and CPU drawing differ at edges and clips)
  const png = await new Promise((ok) => c.toBlob(ok, "image/png"));
  const out = new File([png], file.name.replace(/\.svg$/i, "") + ".png", { type: "image/png" }), pngUrl = URL.createObjectURL(out);
  const img = await decode(pngUrl);
  URL.revokeObjectURL(pngUrl);
  return { file: out, kind, url: svgUrl, img, svg: text, exact };
}

async function load(input) {
  let file, kind, url, img, svg, exact;
  try {
    ({ file, kind, url, img, svg, exact } = await readImport(input));
  } catch (e) {
    $("file-text").textContent = e.message + (state.img ? ` Still showing ${state.file.name.replace(/\.png$/, "")}.` : "");
    return null;
  }
  img.alt = input.name;
  const gen = ++state.gen; // (results that arrive for an earlier image are dropped)
  state.ai = state.ocr = null; // (AI checks belong to one image)
  state.truth = kind === "svg"; // (an SVG: not vectorized; every result is the SVG itself)
  if (state.url) URL.revokeObjectURL(state.url);
  Object.assign(state, {
    name: file.name.replace(/\.[^.]+$/, ""),
    file,
    img,
    url,
    results: {},
    src: { img, w: img.naturalWidth, h: img.naturalHeight },
    bg: null,
  });
  newRank();
  const kb = `${(input.size / 1024).toFixed(1)} KB`; // (the file as imported: an SVG's own size, not its PNG's)
  const dim = `${img.naturalWidth} × ${img.naturalHeight} px`;
  $("file-chip").classList.add("loaded");
  $("file-text").innerHTML = `${esc(input.name)} <span class="mono">· ${dim} · ${kb}</span>`;
  const shown = new Image(); // (the original as imported: an SVG shown as itself, sharp at every zoom)
  shown.alt = input.name;
  shown.src = url;
  $("original").replaceChildren(shown);
  $("f-dim").textContent = dim;
  $("f-size").textContent = kb;
  $("f-format").textContent = kind === "svg" ? "SVG (Vector): not vectorized, every result is this SVG" : `${kind.toUpperCase()} (Raster)`;
  $("f-palette").textContent = "…";
  $("swatches").innerHTML = '<span class="muted small">Tracing…</span>';

  const running = ENGINES.filter((e) => e.run && (chosen(e) || e.id === "apex-classic")); // (APEX classic: the background guess)
  state.running = new Set(running.map((e) => e.id));
  state.truthData = state.truth ? { exact, url } : null;
  for (const e of running) for (const m of MODES) resetPanel($(`${e.id}-${m.id}`), state.truth ? "The imported SVG…" : e.ownFrame ? "Vectorizing…" : "Tracing…");
  document.querySelectorAll(".peek").forEach((p) => (p.src = url));
  if (state.truth) return truthRun(svg, exact, url, running, gen);
  const frame = (state.frame = DTP.Vectorize.workSize(img.naturalWidth, img.naturalHeight)); // the tracer's own pixels
  running.forEach((e) => e.run.start?.(file)); // (the API and Vexel calls go out now, while APEX traces)
  // every engine and mode on its own track: drawn and scored as soon as it's back, none waiting for another. The one wait:
  // a Background removed result is scored against Apex's guess of the background, so its scoring (not its call) waits for it
  let bgKnown;
  const bgReady = new Promise((ok) => (bgKnown = ok));
  const vx = ENGINES.find((e) => e.id === "vexel-v4r1"), vai = ENGINES.find((e) => e.id === BENCH);
  for (const e of running) if (e.ownFrame) for (const m of MODES) $(`${e.id}-${m.id}`).querySelector(".art").innerHTML =
    e === vx ? `<p class="muted vx-wait">${vxWait(null)}</p>` : '<p class="muted">Vectorizing…</p>';
  const ticker = setInterval(async () => { // (v4-r1's place in Vexel's line, every 2 s while it waits: it traces one image at a time)
    const p = await VexelV4.place();
    if (gen === state.gen) document.querySelectorAll(`[id^="${vx.id}-"] .vx-wait`).forEach((el) => (el.textContent = vxWait(p)));
  }, 2000);
  const of = new Map(running.map((e) => [e, MODES.map((m) => track(e, m, gen, frame, bgReady, bgKnown))])); // (each Vexel API method: both modes from one call)
  const tracks = [...of.values()].flat();
  // VM-14 compares every output with Vectorizer.AI's: once it's in, the others are scored again with it
  Promise.allSettled(of.get(vai) || []).then(() => queueEval(gen, () => Promise.all(Object.keys(state.results).filter((id) => !id.startsWith(BENCH)).map(renderEval))));
  Promise.allSettled(of.get(vx) || []).then(() => clearInterval(ticker));
  await Promise.allSettled(tracks);
  clearInterval(ticker);
  if (gen !== state.gen) return;
  autoReview(gen); // (every engine has finished: Claude's review starts by itself, as it compares them all)
  return gen; // (this image finished; earlier returns: it didn't, or another came in)
}

// ---------------------------------------------------------------- the parallel runner: one track per engine and mode
// seconds before an engine is given up on (serve.py's own limits are longer: Vectorizer.AI 3 min, Vexel API 10, v4-r1 30)
// (the Vexel API's methods: 300 s each, as all of them go out at once and Vexel's few workers take them in turn)
const TIMEOUT = { apex: 240, "apex-classic": 60, [BENCH]: 180, "vexel-api": 300, "vexel-v4r1": 900 };
const vxWait = (p) => {
  const clock = (t) => `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  return !p ? "Vexel v4-r1 is vectorizing… (about 1½ minutes for a new 1000 px image with Core ML on a Mac, 6–8 on a CPU)"
    : p.running != null ? `Vexel v4-r1 is vectorizing this image: ${clock(p.running)} so far (a new 1000 px image takes about 1½ minutes with Core ML on a Mac, 6–8 on a CPU)`
    : `Waiting for Vexel: ${p.ahead === 1 ? "1 image" : `${p.ahead} images`} ahead of this one, from this or another page (each takes minutes)`;
};
/** scoring, one at a time (it all runs in this page, so side by side would only interleave), and dropped for an old image */
let evalChain = Promise.resolve();
const queueEval = (gen, job) => (evalChain = evalChain.then(() => (gen === state.gen ? job() : null)).catch(() => {}));
/** one engine's result in one mode, given up on after its time limit (shown as the panel's error, kept in the report) */
async function timed(e, m, frame, gen) {
  let over = false, timer;
  const limit = TIMEOUT[e.id] ?? TIMEOUT[e.group] ?? 300;
  const late = new Promise((ok) => (timer = setTimeout(() => ok("late"), limit * 1000)));
  const v = await Promise.race([show(e, m, frame, () => !over), late]);
  clearTimeout(timer);
  if (v !== "late") return v;
  over = true; // shortcut: the engine's call isn't cancelled (serve.py's own limit ends it); cancel it if a slow one holds Vexel's line
  if (gen === state.gen) $(`${e.id}-${m.id}`).querySelector(".art").innerHTML =
    `<p class="error">Timed out: no result from ${esc(e.name)} within ${limit >= 120 ? `${limit / 60} minutes` : `${limit} seconds`}.</p>`;
  return null;
}
/** a track: the result, then its score (a Background removed one after Apex's background guess) */
async function track(e, m, gen, frame, bgReady, bgKnown) {
  const apex = !!e.apex, guide = e.id === "apex-classic"; // (guide: its eraser's background and colors, in seconds)
  if (apex) await nextFrame(); // (classic tracing holds the page a few seconds: let "Tracing…" paint first)
  let v = null;
  try {
    v = await timed(e, m, apex ? frame : null, gen);
  } finally {
    if (guide && m.id === "removed") { if (gen === state.gen) state.bg = v?.background || null; bgKnown?.(); } // (the source's background, as the eraser found it)
  }
  if (guide && m.id === "preserved" && gen === state.gen) swatchesOf(v); // (the source's colors: what APEX finds with nothing left out)
  if (!v || gen !== state.gen) return;
  if (m.id === "removed" && !guide) await bgReady;
  await queueEval(gen, () => evaluate(`${e.id}-${m.id}`, m.id));
}
function swatchesOf(source) {
  $("f-palette").textContent = source ? `${source.layers.length} colors` : "—";
  $("swatches").innerHTML = source
    ? source.layers.map((L) => `<span class="swatch"><i class="sw" style="background:${esc(L.hex)}"></i>${esc(L.hex)}</span>`).join("")
    : '<span class="muted small">None found</span>';
}

/** an SVG import: the truth compared with the truth. No vectorizer runs (no API call, no credit); each engine's panels
 *  show the SVG as it is, in both modes (its background kept: nothing to erase from the truth), measured and scored like
 *  any output; the Ranking, Claude's review and the report follow as usual */
async function truthRun(svg, exact, url, running, gen) {
  Truth.use(svg);
  state.bg = null;
  let source = null;
  for (const e of running) {
    source = (await truthOne(e, gen)) || source;
    if (gen !== state.gen) return;
  }
  if (gen !== state.gen) return;
  Object.keys(state.results).forEach(renderEval);
  $("f-palette").textContent = source ? `${new Set(source.layers.map((L) => L.hex)).size} colors` : "—";
  $("swatches").innerHTML = source
    ? [...new Set(source.layers.map((L) => L.hex))].map((h) => `<span class="swatch"><i class="sw" style="background:${esc(h)}"></i>${esc(h)}</span>`).join("")
    : '<span class="muted small">None found</span>';
  autoReview(gen);
  return gen;
}

/** an SVG import in one engine's panels: the file itself, measured as itself, both modes -> its shapes, or null */
async function truthOne(e, gen) {
  const truth = { removed: Truth.preserved, preserved: Truth.preserved }, { exact, url } = state.truthData;
  let source = null;
  for (const m of MODES) {
    await nextFrame();
    if (gen !== state.gen) return null;
    const v = await show({ ...e, run: truth, ownFrame: true, again: false }, m, null); // (again: nothing to re-run)
    if (!v) continue;
    source ||= v;
    const id = `${e.id}-${m.id}`;
    Object.assign(state.results[id], { mode: "preserved", exact }); // (measured as the file itself, in both modes)
    // the panel shows the file itself, drawn by the browser (every feature exactly); its shapes only in Wireframe
    $(id).querySelector(".art").insertAdjacentHTML("afterbegin", `<img class="exact-art" alt="" src="${url}">`);
    $(id).classList.add("truth");
    $(id).querySelector(".stats").textContent += " · the imported SVG, not vectorized";
    await evaluate(id, "preserved");
  }
  return source;
}

// ---------------------------------------------------------------- the progress toast
// Up while an import works, saying what's left (the engines' results, Claude's review, the recording) and for how long;
// it goes only when everything is done, after a moment saying so. work: the import's promise (settles when its results
// and recording are done); Claude's review is read from state. A newer import takes it over.
const Busy = (() => {
  const el = $("busy");
  let job = null;
  const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  /** fresh: a new image (until load() has taken it in, the state is still the last image's) */
  function watch(work, what, fresh = true) {
    const me = (job = { t0: Date.now(), settled: false, gen: fresh ? state.gen : null });
    work.finally(() => (me.settled = true));
    el.hidden = false;
    el.classList.remove("done");
    (function tick() {
      if (job !== me) return;
      const ids = ENGINES.filter((e) => e.run && state.running.has(e.id)).flatMap((e) => MODES.map((m) => `${e.id}-${m.id}`));
      const ready = ids.filter((id) => state.results[id]?.vmTotal != null || state.results[id]?.vmVerdict || $(id)?.querySelector(".art .error")).length;
      const reviewing = state.ai?.status === "running" || state.aiAgain, s = Math.round((Date.now() - me.t0) / 1000);
      const share = ids.length ? ready / ids.length : 1;
      if (me.settled && !reviewing) {
        el.classList.add("done");
        $("busy-title").textContent = "Done";
        $("busy-text").textContent = `${what}: ${ready} result${ready === 1 ? "" : "s"} in ${clock(s)}`;
        $("busy-bar").style.width = "100%";
        return setTimeout(() => job === me && (el.hidden = true), 2500);
      }
      $("busy-title").textContent = `Still working on ${what}…`;
      if (me.gen === state.gen && !me.settled) { // (not taken in yet)
        $("busy-text").textContent = `Reading the image · ${clock(s)}. This goes away when everything is done.`;
        $("busy-bar").style.width = "2%";
        return setTimeout(tick, 500);
      }
      $("busy-text").textContent = (ready < ids.length ? `Vectorizing and scoring: ${ready} of ${ids.length} results ready`
        : reviewing ? "Claude is reviewing the results (a minute or two)"
        : $("report-record").checked ? "Recording the report" : "Finishing") + ` · ${clock(s)}. This goes away when everything is done.`;
      $("busy-bar").style.width = `${Math.round((ready < ids.length ? share * 0.8 : reviewing ? 0.9 : 0.97) * 100)}%`;
      setTimeout(tick, 500);
    })();
  }
  return { watch };
})();

/** engines chosen after an import (or Vexel's methods, come after it): they run now, then Claude reviews again */
function runChosen() {
  const list = ENGINES.filter((e) => e.run && chosen(e) && !state.running.has(e.id));
  if (!state.img || !list.length) return Promise.resolve();
  const work = runMore(list);
  Busy.watch(work, `${list.length} more engine${list.length === 1 ? "" : "s"}`, false);
  return work;
}
async function runMore(list) {
  const gen = state.gen;
  list.forEach((e) => state.running.add(e.id));
  for (const e of list) for (const m of MODES) resetPanel($(`${e.id}-${m.id}`), state.truth ? "The imported SVG…" : e.ownFrame ? "Vectorizing…" : "Tracing…");
  if (state.truth) for (const e of list) await truthOne(e, gen);
  else {
    list.forEach((e) => e.run.start?.(state.file));
    await Promise.allSettled(list.flatMap((e) => MODES.map((m) => track(e, m, gen, state.frame, Promise.resolve(), null))));
  }
  if (gen === state.gen) autoReview(gen); // (the new outputs reviewed with the others)
}

$("file").addEventListener("change", (e) => {
  const f = e.target.files[0];
  e.target.value = ""; // (the same file can be imported again)
  if (!f) return;
  $("import-menu").open = false;
  Report.importing(false); // (View report waits for this import)
  const work = load(f).then((gen) => gen && gen === state.gen && (Report.importing(true), Report.record(gen))); // (record skips it if another image came in meanwhile)
  Busy.watch(work, f.name);
});

// ---------------------------------------------------------------- Ranking (the Ranking Criterias sheet)
// Combined = 0.50 × Accuracy + 0.30 × Blind visual quality + 0.20 × SVG editability, each 0-100, once all three are in.
// Accuracy is the Vector Metrics score; visual is Claude's blind rating (1-5 on the sheet's anchors) or a typed 0-100;
// editability is typed for now (its scripted check comes later). Names stay hidden (Output A, B…) until Reveal.
const RANK_W = { a: 0.5, v: 0.3, e: 0.2 };
const TIE = 2; // (points: this close or closer is a tie, as in BP-3)
const ANCHOR = [0, 25, 50, 80, 100]; // (a 1-5 rating on the sheet's 0-100 anchors; halves fall between)
const anchored = (x) => { const i = Math.min(3, Math.floor(x - 1)); return Math.round(ANCHOR[i] + (ANCHOR[i + 1] - ANCHOR[i]) * (x - 1 - i)); };
// (why: results whose details are open; show: the background(s) the list shows, "both", "removed" or "preserved")
// (empty: list the methods with no result too)
const rank = { open: false, mode: "removed", typed: {}, why: new Set(), show: "both", empty: false };
try { const v = localStorage.getItem("rankShow"); if (["both", "removed", "preserved"].includes(v)) rank.show = v; rank.empty = localStorage.getItem("rankEmpty") === "1"; } catch {}
/** a new image: its typed scores and open details start over */
function newRank() {
  rank.typed = {};
  rank.why.clear();
}
/** one output's scores for the ranking: the methods' rows, or the benchmark's line (bench) */
/** ran: every engine this image ran (the report), not only the ones the filter shows (the panel) */
function rankRows(bench = false, mode = rank.mode, ran = false) {
  const ai = state.ai?.status === "done" ? state.ai.data.results : {};
  return (bench ? ENGINES.filter((e) => e.id === BENCH) : METHODS.filter((e) => e.run && (ran ? state.running.has(e.id) : chosen(e)))).map((e) => {
    const id = `${e.id}-${mode}`, r = state.results[id], t = rank.typed[id] || {};
    const claude = ai[id] && !ai[id].error ? anchored(ai[id].rating) : null;
    const row = { id, e, mode, has: !!r, label: e.name, a: r && r.vmTotal != null ? Math.round(r.vmTotal) : null,
      fail: r?.vmVerdict === "Fail" ? r.vmWhy || { simple: [], tech: [] } : null, claude, v: t.v ?? claude, auto: r?.edit ?? null, ed: t.e ?? r?.edit?.score ?? null };
    row.c = row.a != null && row.v != null && row.ed != null ? Math.round(RANK_W.a * row.a + RANK_W.v * row.v + RANK_W.e * row.ed) : null;
    return row;
  }).sort((x, y) => (y.c ?? -1) - (x.c ?? -1) || x.label.localeCompare(y.label));
}
/** the Ranking panel: both modes in one list, best first (Vexel's ranking, cut to what a side panel needs: a place badge,
 *  the name with its mode, one bar for the combined score); a row opens for its three scores' details, why it fails and
 *  a typed score */
/** the Ranking's list, for the side panel and for its own tab (ranking.html): show "both" | "removed" | "preserved";
 *  empty: list the methods with no result (an error, a time-out, a rejection, or not back yet) too -> { image, status,
 *  html, hidden: how many were left out } */
function rankView({ show = rank.show, empty = rank.empty } = {}) {
  const ai = state.ai;
  const status = !state.img ? "" : ai?.status === "running" ? "Claude is reviewing the results now (a minute or two): Visual fills in after."
    : ai?.status === "error" ? `<span class="fail">Claude's review failed: ${esc(ai.error)}</span>` : !ai ? "Visual fills in once every engine has finished and Claude has looked." : "";
  if (!state.img) return { image: "", status, html: '<li class="muted small">Import an image to rank its results.</li>', hidden: 0 };
  const shownModes = MODES.filter((m) => show === "both" || m.id === show);
  const all = shownModes.flatMap((m) => rankRows(false, m.id)).sort((x, y) => (y.c ?? -1) - (x.c ?? -1) || x.label.localeCompare(y.label) || x.mode.localeCompare(y.mode));
  const rows = empty ? all : all.filter((r) => r.has), bench = shownModes.flatMap((m) => rankRows(true, m.id)).filter((r) => empty || r.has);
  const hidden = all.length - rows.length;
  let place = 0, prev = null;
  const html = rows.map((row) => {
    const tie = row.c != null && prev != null && prev - row.c <= TIE; // (a tie shares the place above)
    if (row.c != null) (place = tie ? place : place + 1), (prev = row.c);
    return rowHTML(row, row.c == null ? null : place, tie);
  }).join("") +
    // the benchmark: scored the same way, never ranked among the methods
    bench.map((row) => rowHTML(row, null, false, true)).join("") +
    (hidden ? `<li class="rk-hidden muted small">${hidden} result${hidden === 1 ? "" : "s"} with none to rank left out (an error, a time-out, a rejection, or not back yet): tick <b>Methods with no result</b> to list ${hidden === 1 ? "it" : "them"}.</li>` : "") +
    (!rows.length && !hidden ? '<li class="muted small">No results yet.</li>' : "");
  return { image: state.name, status, html, hidden };
  function rowHTML(row, place, tie, bench = false) {
    const open = rank.why.has(row.id), name = esc(row.e.name);
    const missing = !row.has ? "no result" : row.a == null ? "needs accuracy" : row.v == null ? "needs visual" : row.ed == null ? "needs editability" : "";
    const field = (k, label, ph) => `<label class="rk-in"><span>${label}</span><input type="number" min="0" max="100" step="1" inputmode="numeric" data-id="${row.id}" data-k="${k}"` +
      ` value="${rank.typed[row.id]?.[k] ?? ""}" placeholder="${ph}" aria-label="Your ${label} score for ${name}, ${MODE_TAG[row.mode]}, 0 to 100"></label>`;
    const part = (label, x, note) => `<span${note ? ` title="${esc(note)}"` : ""}>${label} <b class="mono">${x ?? "–"}</b>${rank.typed[row.id]?.[label === "Visual" ? "v" : "e"] != null && label !== "Accuracy" ? " (yours)" : ""}</span>`;
    return `<li class="rk-row${bench ? " rk-bench" : ""}${place && place <= 3 ? ` rk-p${place}` : ""}">` +
      `<div class="rk-top" role="button" tabindex="0" data-id="${row.id}" aria-expanded="${open}">` +
      `<span class="rk-badge mono">${bench ? "–" : place ? place + (tie ? "=" : "") : "–"}</span>` +
      `<span class="rk-name"><b>${name}</b><span class="rk-tags"><span class="rk-tag">${MODE_TAG[row.mode]}</span>` +
      `${bench ? '<span class="rk-tag">benchmark</span>' : ""}${row.fail ? '<span class="rk-tag rk-tag-fail" title="Fails Vector Metrics: check it before accepting it, whatever its rank">Fails</span>' : ""}</span></span>` +
      `<span class="rk-score">${row.c != null ? `<i style="--w:${row.c}%"></i><b class="mono">${row.c}</b>` : `<span class="muted small">${missing}</span>`}</span></div>` +
      `<div class="rk-parts small">${part("Accuracy", row.a)} · ${part("Visual", row.v, row.claude != null ? `Claude's blind rating: ${row.claude}` : "")} · ${part("Editability", row.ed, row.auto?.note || "")}</div>` +
      (open ? `<div class="rk-more small">` +
        (row.fail ? `<div class="rk-why-box"><b class="fail">Fails Vector Metrics</b> ${WHY_SWITCH}` +
          `<ul class="why-simple">${row.fail.simple.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` +
          `<ul class="why-tech">${row.fail.tech.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` +
          `<p>Check it before accepting it, whatever its rank.</p></div>` : "") +
        (row.auto?.note ? `<p class="muted">Editability: ${esc(row.auto.note)}</p>` : "") +
        (row.has ? `<p class="muted">Your own score replaces Claude's (Visual) or the recolor test's (Editability):</p>` +
          `<div class="rk-ins">${field("v", "Visual", row.claude != null ? `Claude ${row.claude}` : "0–100")}${field("e", "Editability", row.auto ? `test ${row.auto.score}` : "0–100")}</div>` : "") +
        `</div>` : "") +
      `</li>`;
  }
}
function renderRank() {
  dispatchEvent(new Event("rankchange")); // (the Ranking in its own tab redraws too)
  if (!rank.open) return;
  const list = $("rank-list");
  // (scores arrive while someone types: keep their place in the field they're in, wherever its row moves)
  const a = list.contains(document.activeElement) && document.activeElement.dataset.k ? [document.activeElement.dataset.id, document.activeElement.dataset.k] : null;
  const v = rankView();
  $("rank-status").innerHTML = v.status;
  list.innerHTML = v.html;
  if (a) list.querySelector(`input[data-id="${a[0]}"][data-k="${a[1]}"]`)?.focus();
  const tech = document.body.classList.contains("why-tech-on");
  list.querySelectorAll(".why-switch button").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.tech === "1") === tech)));
}
/** for the Ranking's own tab: open or shut a row's details; keep a typed score (done: leaving the field, re-rank) */
function rankToggle(id) { rank.why.has(id) ? rank.why.delete(id) : rank.why.add(id); renderRank(); }
function rankType(id, k, value, done) {
  const n = value === "" ? null : Math.max(0, Math.min(100, Math.round(Number(value))));
  (rank.typed[id] ||= {})[k] = Number.isFinite(n) ? n : null;
  if (done) renderRank();
}
const MODE_TAG = { removed: "Removed", preserved: "Kept" };
function openRank(on) {
  rank.open = on;
  $("rank").hidden = !on;
  $("rank-open").setAttribute("aria-expanded", String(on));
  document.body.classList.toggle("ranking", on);
  renderRank();
  if (on) $("rank-close").focus();
}
$("rank-open").addEventListener("click", () => openRank(!rank.open));
$("rank-close").addEventListener("click", () => { openRank(false); $("rank-open").focus(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && rank.open) { openRank(false); $("rank-open").focus(); } });
// Both | Removed | Kept: which results the list shows (remembered in this browser)
const showRank = (v) => {
  rank.show = v;
  $("rank-show").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.show === v)));
  try { localStorage.setItem("rankShow", v); } catch {}
  renderRank();
};
$("rank-show").addEventListener("click", (e) => { const b = e.target.closest("[data-show]"); if (b) showRank(b.dataset.show); });
$("rank-show").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.show === rank.show)));
// methods with no result: left out unless asked for (remembered); the whole Ranking in its own tab, live
$("rank-empty").checked = rank.empty;
$("rank-empty").addEventListener("change", (e) => { rank.empty = e.target.checked; try { localStorage.setItem("rankEmpty", rank.empty ? "1" : "0"); } catch {} renderRank(); });
$("rank-tab").addEventListener("click", () => window.open("ranking.html", "vector-evaluator-ranking")); // (a named tab: opened again, it's the same one)
// the ⓘ: how the ranking works, shut by a second click, Escape or a click elsewhere
const about = (on) => { $("rank-about").hidden = !on; $("rank-info").setAttribute("aria-expanded", String(on)); };
$("rank-info").addEventListener("click", () => about($("rank-about").hidden));
document.addEventListener("click", (e) => !$("rank-about").hidden && !e.target.closest("#rank-about, #rank-info") && about(false));
document.addEventListener("keydown", (e) => { // (Escape shuts the pop-up only, not the panel under it)
  if (e.key !== "Escape" || $("rank-about").hidden) return;
  e.stopPropagation();
  about(false);
  $("rank-info").focus();
}, true);
// typing is kept as it goes (a redraw mid-typing keeps it); leaving the field re-ranks
const typedScore = (f) => {
  const n = f.value === "" ? null : Math.max(0, Math.min(100, Math.round(Number(f.value))));
  (rank.typed[f.dataset.id] ||= {})[f.dataset.k] = Number.isFinite(n) ? n : null;
};
// a row opens (or shuts) for its details: why it fails, the editability test, your own scores
const toggleRow = (top) => { rank.why.has(top.dataset.id) ? rank.why.delete(top.dataset.id) : rank.why.add(top.dataset.id); renderRank(); };
$("rank-list").addEventListener("keydown", (e) => { const top = e.target.closest(".rk-top"); if (top && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleRow(top); } });
$("rank-list").addEventListener("click", (e) => {
  const top = e.target.closest(".rk-top");
  if (top) return toggleRow(top);
  const t = e.target.closest(".why-switch button");
  if (t) setTech(t.dataset.tech === "1"); // (the same choice as the details' ⓘ, everywhere)
});
$("rank-list").addEventListener("input", (e) => e.target.dataset.k && typedScore(e.target));
$("rank-list").addEventListener("change", (e) => {
  if (!e.target.dataset.k) return;
  typedScore(e.target);
  setTimeout(renderRank); // (after Tab has moved focus, so focus stays on the next field)
});

// ---------------------------------------------------------------- view, zoom, filter
function pick(group, btn) {
  group.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
}

// the standard: one button showing the one in use, a click switches. The canvas background: two buttons, Checker or
// Wireframe and Light or Dark; a click on the one in use switches it to its pair's other half, on the other one picks it
const VIEW_NAME = { checker: "Checker", wireframe: "Wireframe", light: "Light", dark: "Dark" };
const STANDARDS = [["vm", "Vector Metrics", "14 checks scored 1–5, grouped into 9 weighted criteria"],
  ["ai", "AI Assisted", "Vector Metrics with the AI-assisted review (rev 68): the metrics decide, the AI can only flag or lower a result"]];
const after = (list, id) => list[(list.findIndex((x) => x[0] === id) + 1) % list.length];
function showView(b, id) {
  const other = b.dataset.pair.split(" ").find((x) => x !== id);
  b.dataset.view = id;
  b.innerHTML = `<i class="ico ${id === "wireframe" ? "wire" : id}"></i><span>${VIEW_NAME[id]}</span>`;
  b.title = `${VIEW_NAME[id]} canvas background. Click again for ${VIEW_NAME[other]}`;
}
$("views").querySelectorAll("button").forEach((b) => showView(b, b.dataset.view));
$("views").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.getAttribute("aria-pressed") === "true") showView(b, b.dataset.pair.split(" ").find((x) => x !== b.dataset.view));
  pick($("views"), b);
  document.body.className = document.body.className.replace(/\bview-\S+/, `view-${b.dataset.view}`);
});
$("standard").addEventListener("click", () => {
  const b = $("standard"), [id, name, what] = after(STANDARDS, b.dataset.standard), next = after(STANDARDS, id)[1];
  b.dataset.standard = id;
  b.textContent = name;
  b.title = `Showing ${name}: ${what}. Click for ${next}`;
  b.setAttribute("aria-label", `Evaluation standard: ${name}. Click for ${next}`);
  state.standard = id;
  Object.keys(state.results).forEach(renderEval);
});

// zoom: 100%, 200%, 350%, or any step to 1600% on the slider behind "+" (shut until wanted, so it takes no room)
function zoomTo(z) {
  // (each canvas keeps the same point in its middle: the middle of the picture at first, wherever it's been panned to after)
  const at = [...document.querySelectorAll(".stage")].map((s) => [s, (s.scrollLeft + s.clientWidth / 2) / s.scrollWidth, (s.scrollTop + s.clientHeight / 2) / s.scrollHeight]);
  document.body.style.setProperty("--zoom", z);
  document.body.classList.toggle("zoomed", z > 1);
  for (const [s, fx, fy] of at) {
    s.scrollLeft = fx * s.scrollWidth - s.clientWidth / 2;
    s.scrollTop = fy * s.scrollHeight - s.clientHeight / 2;
  }
  $("zooms").querySelectorAll("[data-zoom]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.zoom) === z)));
  $("zoom-range").value = z;
  $("zoom-out").textContent = `${Math.round(z * 100)}%`;
}
// the slider floats under the zoom buttons; "+" opens it and turns to "−", which (or a click outside, or Escape) shuts it
const slider = (on) => {
  $("zoom-slider").hidden = !on;
  const b = $("zoom-more");
  b.textContent = on ? "−" : "+";
  b.title = on ? "Hide the zoom slider" : "Zoom further, up to 1600%";
  b.setAttribute("aria-expanded", String(on));
  b.setAttribute("aria-pressed", String(on));
  if (on) $("zoom-range").focus();
};
$("zooms").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "zoom-more") return slider($("zoom-slider").hidden);
  zoomTo(Number(b.dataset.zoom));
});
$("zoom-range").addEventListener("input", (e) => zoomTo(Number(e.target.value)));
$("zoom-slider").addEventListener("click", (e) => {
  const s = e.target.closest("[data-step]");
  if (s) zoomTo(Math.min(16, Math.max(1, Number($("zoom-range").value) + Number(s.dataset.step))));
});
document.addEventListener("pointerdown", (e) => !$("zoom-slider").hidden && !e.target.closest(".zoom-wrap") && slider(false));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("zoom-slider").hidden) return;
  e.stopPropagation(); // (shuts the slider only)
  slider(false);
  $("zoom-more").focus();
}, true);

// the sidebar shows the original or the benchmark (Vectorizer.AI's result, with its score and details)
$("refview").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("refview"), b);
  $("ref-original").hidden = b.dataset.ref !== "original";
  $("ref-bench").hidden = b.dataset.ref !== "bench";
});
$("ref-bench").addEventListener("click", (e) => {
  const b = e.target.closest(".bench-mode button");
  if (b) MODES.forEach((m) => $(`${BENCH}-${m.id}`).classList.toggle("on", m.id === b.dataset.mode));
  if (e.target.closest(".bench-score")) { // (its score and explanation stay hidden until asked for; both results alike)
    const on = $("ref-bench").classList.toggle("show-score");
    $("ref-bench").querySelectorAll(".bench-score").forEach((x) => x.setAttribute("aria-expanded", String(on)));
  }
});

$("profile").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("profile"), b);
  state.profile = b.dataset.profile;
  Object.keys(state.results).forEach(renderEval); // (re-scored; nothing measured again)
});

$("intent").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  pick($("intent"), b);
  state.intent = b.dataset.intent;
  Object.keys(state.results).forEach(renderEval); // (re-scored; nothing measured again)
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

document.querySelector(".layout").addEventListener("click", (e) => {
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

// the original's canvas (in the sidebar) is exactly the size of a result's, so it zooms and pans in step with them
function sizeRef() {
  const w = [...document.querySelectorAll("main .panel .stage")].map((s) => s.getBoundingClientRect().width).find((w) => w > 0);
  // (whole pixels, and a 1 px dead band: a sub-pixel change would resize the sidebar, which resizes the results, every frame)
  if (w && !(Math.abs(w - (state.refW || 0)) < 1)) (state.refW = Math.round(w)), document.body.style.setProperty("--ref-w", `${state.refW}px`);
}
new ResizeObserver(sizeRef).observe($("engines"));
// the top bar wraps onto more rows in a narrow window: the sticky sidebar sits under its real height
const topBar = document.querySelector(".top");
new ResizeObserver(() => document.body.style.setProperty("--top", `${topBar.offsetHeight}px`)).observe(topBar);
// where the original's canvas sits in the window: scrolling snaps each result row's canvases to the same height.
// (below the top bar even when the sidebar is scrolled and the original is out of view)
const refBox = document.querySelector(".ref");
const refTop = () => document.body.style.setProperty("--ref-top", `${Math.round(Math.max(topBar.offsetHeight, refBox.getBoundingClientRect().top + 1))}px`);
new ResizeObserver(refTop).observe(document.querySelector(".side"));
new ResizeObserver(refTop).observe(topBar);
document.querySelector(".side").addEventListener("scroll", refTop, { passive: true });

// panning: any canvas, the original's included (the sidebar and the results)
const canvases = document.querySelector(".layout");
let drag = null;
let syncing = false;
canvases.addEventListener("pointerdown", (e) => {
  const stage = e.target.closest(".stage");
  if (!stage || stage.closest(".wiping") || !document.body.classList.contains("zoomed")) return;
  drag = { stage, x: e.clientX, y: e.clientY };
  stage.classList.add("grabbing");
  stage.setPointerCapture(e.pointerId);
});
canvases.addEventListener("pointermove", (e) => {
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
  canvases.addEventListener(ev, () => {
    if (drag) drag.stage.classList.remove("grabbing");
    drag = null;
  });
// pan one canvas, pan them all (same place in each)
canvases.addEventListener(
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

buildFilter(); // (last: the filter redraws the Ranking, which needs everything above)
