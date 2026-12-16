// The developer report: what the evaluator found, saved for the people who build the vectorizers (and for AI training).
// One image: a self-contained HTML page with each output's scores, why it fails (simple and technical), what was measured,
// Claude's review, the editability test and pictures (the output, and where each failing metric found its faults). A set
// of images: each image run through every engine in turn, then one page summing up each method's weak spots across the
// set. Both pages carry all their numbers as JSON (<script id="evaluator-data">) for tools and training.
const Report = (() => {
  const MAX = 400; // (px: pictures in the report)
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
  const num = (x) => (x == null ? "–" : Math.round(x));
  const imgOf = (url) => new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => no(new Error("a picture didn't draw")); im.src = url; });

  /** the current image's report data; visuals: with pictures (the output, its fault spots) and its SVG */
  async function collect(visuals) {
    const size = fit(MAX);
    const original = visuals ? (await paint(drawOriginal, size)).toDataURL() : null;
    const ai = state.ai?.status === "done" ? state.ai.data.results : {};
    // the Ranking's three scores and combined score, for both modes
    const ranked = {};
    for (const m of MODES) {
      const keep = rank.mode;
      rank.mode = m.id;
      for (const row of [...rankRows(), ...rankRows(true)]) ranked[row.id] = { accuracy: row.a, visual: row.v, editability: row.ed, combined: row.c };
      rank.mode = keep;
    }
    const outputs = [];
    for (const e of ENGINES.filter((x) => x.run)) for (const m of MODES) {
      const id = `${e.id}-${m.id}`, r = state.results[id];
      const error = r ? null : $(id)?.querySelector(".art .error")?.textContent || null;
      const a = ai[id] && !ai[id].error ? ai[id] : null;
      const o = {
        id, engine: e.name, benchmark: e.id === BENCH, mode: m.id === "removed" ? "Background removed" : "Background kept",
        method: e.id === "vexel-api" ? `${$("vexel-method").selectedOptions[0]?.textContent || state.vexelMethod} (ran: ${VexelApi.ran() || "?"})` : null,
        error, ms: r?.ms ?? null, bytes: r ? new Blob([r.svg]).size : null, colors: r ? new Set(r.v.layers.map((L) => L.hex)).size : null,
        accuracy: r?.vmTotal ?? null, verdict: r?.vmVerdict ?? null, vsBenchmark: r?.vmBench ?? null,
        criteria: r?.vmCrit?.map(({ id, name, weight, score }) => ({ id, name, weight, score })) ?? null,
        metrics: r?.vmRows?.map(({ id, name, score, value, limit }) => ({ id, name, score, value, limit })) ?? null,
        fails: r?.vmVerdict === "Fail" ? r.vmWhy : null,
        editability: r?.edit ? { score: r.edit.score, coverage: r.edit.coverage, spill: r.edit.spill, shapes: r.edit.shapes, pieces: r.edit.parts, color: r.edit.color, note: r.edit.note } : null,
        claude: a ? { rating: a.rating, passes: a.passes, stable: a.stable, rubric: a.rubric, sameLogo: a.same_logo, textRead: a.text_read, why: a.why } : null,
        ranking: ranked[id] || null,
      };
      if (visuals && r?.m) {
        const base = await paint(drawSvg(r.m.raw.svgAt(...size)), size);
        o.picture = base.toDataURL();
        o.svg = r.svg;
        // where each metric under 5 found its faults, over the output
        o.spots = [];
        for (const row of r.vmRows.filter((x) => x.score != null && x.score < 5 && hasSpots(r.vm.spots.by[x.id]))) {
          const spot = await imgOf(spotImage(r.vm.spots.by[row.id], r.vm.spots.w, r.vm.spots.h).url);
          const c = await paint((g, w, h) => { g.drawImage(base, 0, 0); g.globalAlpha = 0.85; g.drawImage(spot, 0, 0, w, h); }, size);
          o.spots.push({ metric: row.id, name: row.name, score: row.score, picture: c.toDataURL() });
        }
      }
      if (r || error) outputs.push(o);
    }
    return { image: state.name, size: [state.src.w, state.src.h], profile: state.profile, intent: state.intent, made: new Date().toISOString(), original, outputs };
  }

  const css = `body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;margin:24px auto;max-width:1100px;padding:0 16px;color:#16181d}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:1px solid #e3e6ea;padding-bottom:4px}h3{font-size:14px;margin:16px 0 4px}
.muted{color:#6b7280}.fail{color:#b42318}.out{border:1px solid #e3e6ea;border-radius:8px;padding:12px 16px;margin:12px 0}
table{border-collapse:collapse;margin:6px 0;font-size:13px}td,th{border-bottom:1px solid #eee;padding:4px 10px 4px 0;text-align:left;vertical-align:top}
.pics{display:flex;flex-wrap:wrap;gap:10px}.pics figure{margin:0;font-size:12px;max-width:260px}.pics img{width:260px;border:1px solid #e3e6ea;background:#fff}
ul{margin:4px 0;padding-left:20px}`;
  const page = (title, body, data) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style></head><body>${body}` +
    `<script type="application/json" id="evaluator-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script></body></html>`;

  function outputHTML(o) {
    if (o.error) return `<div class="out"><h3>${esc(o.engine)} · ${esc(o.mode)}</h3><p class="fail">No result: ${esc(o.error)}</p></div>`;
    const R = o.ranking || {}, c = o.claude, ed = o.editability;
    return `<div class="out"><h3>${esc(o.engine)}${o.benchmark ? " (benchmark)" : ""} · ${esc(o.mode)}${o.method ? ` · method ${esc(o.method)}` : ""}</h3>` +
      `<p><b>Accuracy ${num(o.accuracy)}</b> (${esc(o.verdict || "–")}) · Visual ${num(R.visual)} · Editability ${num(R.editability)} · Combined ${num(R.combined)}` +
      `<span class="muted"> · ${o.ms ?? "–"} ms · ${o.bytes != null ? (o.bytes / 1024).toFixed(1) + " KB" : "–"} · ${o.colors ?? "–"} colors` +
      `${o.vsBenchmark ? ` · vs Vectorizer.AI ${o.vsBenchmark.gap > 0 ? "+" : ""}${o.vsBenchmark.gap} (${o.vsBenchmark.result})` : ""}</span></p>` +
      (o.fails ? `<p class="fail"><b>Why it fails, simply:</b></p><ul>${o.fails.simple.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` +
        `<p class="fail"><b>Technically:</b></p><ul>${o.fails.tech.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
      (c ? `<p><b>Claude (blind, ${c.rating} of 5${c.stable ? "" : ", its two passes disagree"}${c.sameLogo ? "" : ", may not be the same logo"}):</b> ${esc(c.why)}` +
        `<br><span class="muted">${Object.entries(c.rubric).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ")}${c.textRead ? ` · reads “${esc(c.textRead)}”` : ""}</span></p>` : "") +
      (ed ? `<p><b>Editability ${ed.score}:</b> ${esc(ed.note)}</p>` : "") +
      (o.metrics ? `<details><summary>All metrics</summary><table><tr><th>Metric</th><th>Score</th><th>Measured</th></tr>${o.metrics.map((m) =>
        `<tr><td>${esc(m.id)} ${esc(m.name)}</td><td>${m.score ?? "N/A"}</td><td>${esc(m.value ?? "")}</td></tr>`).join("")}</table></details>` : "") +
      (o.picture ? `<div class="pics"><figure><img src="${o.picture}" alt=""><figcaption>The output</figcaption></figure>${(o.spots || []).map((s) =>
        `<figure><img src="${s.picture}" alt=""><figcaption>${esc(s.metric)} ${esc(s.name)} (${s.score} of 5): where, in pink</figcaption></figure>`).join("")}</div>` : "") +
      `</div>`;
  }

  function imageHTML(d) {
    return `<h1>${esc(d.image)}</h1><p class="muted">${d.size.join(" × ")} px · ${esc(d.profile)} weights · intent ${esc(d.intent)} · ${esc(d.made)}</p>` +
      (d.original ? `<div class="pics"><figure><img src="${d.original}" alt=""><figcaption>The original</figcaption></figure></div>` : "") +
      d.outputs.map(outputHTML).join("");
  }

  /** each method (and mode) across a set: averages, what fails most and where, and Claude's reasons */
  function summary(reports) {
    const by = new Map();
    for (const d of reports) for (const o of d.outputs) {
      const key = `${o.engine}${o.method ? ` (method ${o.method.split(" (ran")[0]})` : ""} · ${o.mode}`;
      const g = by.get(key) || by.set(key, { key, n: 0, errors: [], pass: 0, acc: [], vis: [], edit: [], comb: [], fails: new Map(), lowEdit: [], why: [] }).get(key);
      if (o.error) { g.errors.push(`${d.image}: ${o.error}`); continue; }
      g.n++;
      if (o.verdict && o.verdict !== "Fail") g.pass++;
      [["acc", o.accuracy], ["vis", o.ranking?.visual], ["edit", o.ranking?.editability], ["comb", o.ranking?.combined]].forEach(([k, v]) => v != null && g[k].push(v));
      for (const m of o.metrics || []) if (m.score != null && m.score < 3) (g.fails.get(m.id) || g.fails.set(m.id, { name: m.name, images: [] }).get(m.id)).images.push(`${d.image} (${m.score})`);
      if (o.editability && o.editability.score < 80) g.lowEdit.push(`${d.image}: ${o.editability.score}, ${o.editability.note}`);
      if (o.claude && o.claude.rating < 4) g.why.push(`${d.image} (${o.claude.rating} of 5): ${o.claude.why}`);
    }
    const mean = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : "–");
    return [...by.values()].map((g) => ({ ...g, fails: [...g.fails].map(([id, f]) => ({ id, ...f })).sort((a, b) => b.images.length - a.images.length),
      means: { accuracy: mean(g.acc), visual: mean(g.vis), editability: mean(g.edit), combined: mean(g.comb) } }));
  }
  function setHTML(reports) {
    const sum = summary(reports);
    return `<h1>Evaluator report: ${reports.length} image${reports.length === 1 ? "" : "s"}</h1><p class="muted">${esc(new Date().toISOString())} · ${esc(reports.map((d) => d.image).join(", "))}</p>` +
      `<h2>Each method at a glance</h2><table><tr><th>Method · mode</th><th>Scored</th><th>Passes</th><th>Accuracy</th><th>Visual</th><th>Editability</th><th>Combined</th><th>No result</th></tr>` +
      sum.map((g) => `<tr><td>${esc(g.key)}</td><td>${g.n}</td><td>${g.pass} of ${g.n}</td><td>${g.means.accuracy}</td><td>${g.means.visual}</td><td>${g.means.editability}</td><td>${g.means.combined}</td><td>${g.errors.length}</td></tr>`).join("") + `</table>` +
      `<h2>Where each method fails, most often first</h2>` +
      sum.map((g) => `<h3>${esc(g.key)}</h3>` +
        (g.fails.length ? `<ul>${g.fails.slice(0, 8).map((f) => `<li><b>${esc(f.id)} ${esc(f.name)}</b>: under 3 on ${f.images.length} of ${g.n} (${esc(f.images.join(", "))})${SEE[f.id] ? ` <span class="muted">${esc(SEE[f.id])}</span>` : ""}</li>`).join("")}</ul>` : g.n ? `<p class="muted">No metric under 3.</p>` : "") +
        (g.lowEdit.length ? `<p><b>Hard to edit:</b></p><ul>${g.lowEdit.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (g.why.length ? `<p><b>Claude's reasons (rated under 4):</b></p><ul>${g.why.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (g.errors.length ? `<p class="fail"><b>No result:</b> ${esc(g.errors.join("; "))}</p>` : "")).join("") +
      `<h2>Each image</h2>` + reports.map(imageHTML).join("<hr>");
  }

  function download(name, html) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const safe = (s) => s.replace(/[^\w.-]+/g, "-");

  /** this image's report, as a page */
  async function one() {
    if (!state.img) return alert("Import an image first.");
    const d = await collect(true);
    download(`${safe(d.image)}-evaluator-report.html`, page(`Evaluator report: ${d.image}`, imageHTML(d), d));
  }

  /** a set: each image through every engine (and Claude's review), one at a time, then one page */
  async function set(files) {
    if (!files.length) return;
    if (!confirm(`Run ${files.length} image${files.length === 1 ? "" : "s"} through every engine, one at a time, then save one report?\n\n` +
      `Each new image costs 1 Vectorizer.AI credit, goes to Claude for review, and can take a few minutes (Vexel v4-r1). Images already run come from the cache.`)) return;
    const reports = [], note = (t) => ($("file-text").textContent = t);
    for (const [i, f] of [...files].entries()) {
      note(`Report: image ${i + 1} of ${files.length}, ${f.name}…`);
      await load(f);
      for (let t = 0; t < 900 && aiIds().length && (!state.ai || state.ai.status === "running" || state.aiAgain); t++) await sleep(1000); // (its review)
      reports.push(await collect(false));
    }
    note(`Report: ${files.length} images done`);
    const name = `evaluator-report-${files.length}-images-${new Date().toISOString().slice(0, 10)}.html`;
    download(name, page(`Evaluator report: ${files.length} images`, setHTML(reports), { images: reports, summary: summary(reports) }));
  }
  return { one, set, collect, summary };
})();

$("report-one").addEventListener("click", () => {
  $("report-menu").open = false;
  Report.one().catch((e) => alert(`The report couldn't be made: ${e.message}`));
});
$("report-files").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = ""; // (the same files can be chosen again)
  $("report-menu").open = false;
  Report.set(files).catch((err) => alert(`The report couldn't be made: ${err.message}`));
});
