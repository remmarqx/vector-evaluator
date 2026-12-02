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

const state = { name: "", img: null, url: null, results: {}, src: null, bg: null, profile: "logo" };

// ---------------------------------------------------------------- the page
$("engines").innerHTML = ENGINES.map(
  (e) => `<section class="engine" data-engine="${e.id}">
    <div class="engine-head"><h2>${e.name}</h2><span class="sub">${e.sub}</span><span class="grow"></span>
      <span class="pill${e.run ? " active" : ""}">${e.run ? "Active" : "Standby"}</span></div>
    <div class="panels">${MODES.map(
      (m) => `<figure class="panel" id="${e.id}-${m.id}">
        <header><b>${m.title}</b>${e.run ? `<span class="sub">${m.sub}</span>` : ""}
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

// ---------------------------------------------------------------- results
function swatches(layers) {
  return layers.map((L) => `<i class="sw" style="background:${esc(L.hex)}" title="${esc(L.hex)}"></i>`).join("");
}

function show(engine, mode, frame) {
  const id = `${engine.id}-${mode.id}`;
  const panel = $(id);
  const t0 = performance.now();
  try {
    const v = engine.run[mode.id](state.img);
    const ms = Math.round(performance.now() - t0);
    if (!v.layers.length) throw new Error("Nothing traced: the image looks empty (or all background).");
    const paths = v.layers.map((L) => `<path d="${esc(L.d)}" fill="${esc(L.hex)}"/>`).join("");
    // Apex's own SVG (cropped to the art), downloaded as is; shown in the original's frame so it lines up with it
    const own = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${v.w} ${v.h}">${paths}</svg>`;
    const [cx, cy] = v.crop || [0, 0];
    panel.querySelector(".art").innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-cx} ${-cy} ${frame.w} ${frame.h}">${paths}</svg>`;
    panel.querySelector(".colors").innerHTML = `${v.layers.length} color${v.layers.length > 1 ? "s" : ""} ${swatches(v.layers)}`;
    panel.querySelector(".stats").textContent =
      `${ms} ms · ${(own.length / 1024).toFixed(1)} KB` + (v.background ? ` · bg ${v.background}` : "");
    panel.querySelector(".stage").classList.add("has-art");
    panel.querySelectorAll(".tool").forEach((b) => (b.disabled = false));
    state.results[id] = { svg: own, v, frame };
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
    renderEval(id);
  } catch (e) {
    box.innerHTML = `<p class="error">Couldn't evaluate: ${esc(e.message)}</p>`;
  }
}

function renderEval(id) {
  const r = state.results[id];
  if (!r || !r.m) return;
  const s = Eval.score(r.m, state.profile);
  const cls = VERDICT[s.verdict];
  const dots = (n) => "●".repeat(n) + "○".repeat(5 - n);
  const notes = [
    ...s.hardFails.map((h) => `<li class="hard">Hard fail: ${esc(h)}</li>`),
    ...(s.floor ? ['<li class="hard">A criterion scores below 3: fails regardless of total.</li>'] : []),
  ].join("");
  $(id).querySelector(".eval").innerHTML =
    `<div class="eval-head"><span class="total ${cls}">${s.total}</span><div>` +
    `<span class="verdict ${cls}">${s.verdict}</span>` +
    `<div class="muted small">${state.profile === "text" ? "Text-heavy" : "Logo / brand"} weights · vs the original at ` +
    `${state.src.w} × ${state.src.h} px · ${r.m.diff.pct.toFixed(1)}% of pixels off by ΔE > 10</div></div></div>` +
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
    "</tbody></table>";
}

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

  const apex = ENGINES[0];
  for (const m of MODES) {
    const p = $(`${apex.id}-${m.id}`);
    p.querySelector(".art").innerHTML = '<p class="muted">Tracing…</p>';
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
  let source = null;
  for (const m of MODES) {
    await nextFrame();
    const v = show(apex, m, frame);
    if (m.id === "removed" && v) state.bg = v.background || null; // (the source's background, as the eraser found it)
    if (m.id === "preserved") source = v;
    if (v) await evaluate(`${apex.id}-${m.id}`, m.id);
  }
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
cmp.addEventListener("pointerdown", () => (peek(true), cmp.setAttribute("aria-pressed", "true")));
for (const ev of ["pointerup", "pointerleave", "pointercancel"])
  cmp.addEventListener(ev, () => (peek(false), cmp.setAttribute("aria-pressed", "false")));
document.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || e.target.matches("input, textarea")) return;
  e.preventDefault();
  peek(true);
});
document.addEventListener("keyup", (e) => e.code === "Space" && peek(false));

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
