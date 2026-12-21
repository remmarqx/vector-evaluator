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

  /** the current image's report data; visuals: with pictures (the original, the output, its fault spots, Claude's marks)
   *  and its SVG */
  async function collect(visuals) {
    const size = fit(MAX);
    const original = visuals ? (await paint(drawOriginal, size)).toDataURL() : null;
    // (the original at full size, up to 1600 px: Blind rating magnifies it next to the results)
    const originalFull = visuals ? (await paint(drawOriginal, fit(1600))).toDataURL() : null;
    const ai = state.ai?.status === "done" ? state.ai.data.results : {};
    // the Ranking, for both modes: each method's place (a tie shares the place above, as on the Ranking panel), its three
    // scores and combined score; the benchmark scored the same way, never placed
    const ranked = {}, ranking = {};
    for (const m of MODES) {
      let place = 0, prev = null;
      ranking[m.id] = rankRows(false, m.id, true).map((row) => { // (every engine this image ran, whatever the filter shows)
        const tie = row.c != null && prev != null && prev - row.c <= TIE;
        if (row.c != null) (place = tie ? place : place + 1), (prev = row.c);
        return { place: row.c == null ? null : place, tie, id: row.id, engine: row.e.name, accuracy: row.a, visual: row.v, editability: row.ed, combined: row.c, fails: !!row.fail };
      });
      const b = rankRows(true, m.id)[0];
      if (b) ranking[m.id].push({ place: null, benchmark: true, id: b.id, engine: b.e.name, accuracy: b.a, visual: b.v, editability: b.ed, combined: b.c, fails: !!b.fail });
      for (const x of ranking[m.id]) ranked[x.id] = { place: x.place, of: ranking[m.id].filter((y) => !y.benchmark).length, accuracy: x.accuracy, visual: x.visual, editability: x.editability, combined: x.combined };
    }
    const outputs = [];
    for (const e of ENGINES.filter((x) => x.run)) for (const m of MODES) {
      const id = `${e.id}-${m.id}`, r = state.results[id];
      const error = r ? null : $(id)?.querySelector(".art .error")?.textContent || null;
      const a = ai[id] && !ai[id].error ? ai[id] : null;
      const o = {
        // (a Vexel API method: engine "Vexel API", its name in method)
        id, engine: e.group === "vexel-api" ? "Vexel API" : e.name, benchmark: e.id === BENCH, mode: m.id === "removed" ? "Background removed" : "Background kept",
        method: e.group === "vexel-api" ? `${e.method} (ran: ${e.run.ran() || "?"})` : null,
        error, ms: r?.ms ?? null, bytes: r ? new Blob([r.svg]).size : null, points: r?.points ?? null, colors: r ? new Set(r.v.layers.map((L) => L.hex)).size : null,
        accuracy: r?.vmTotal ?? null, verdict: r?.vmVerdict ?? null, vsBenchmark: r?.vmBench ?? null,
        criteria: r?.vmCrit?.map(({ id, name, weight, score }) => ({ id, name, weight, score })) ?? null,
        metrics: r?.vmRows?.map(({ id, name, score, value, limit }) => ({ id, name, score, value, limit })) ?? null,
        fails: r?.vmVerdict === "Fail" ? r.vmWhy : null,
        editability: r?.edit ? { score: r.edit.score, coverage: r.edit.coverage, spill: r.edit.spill, shapes: r.edit.shapes, pieces: r.edit.parts, color: r.edit.color, note: r.edit.note } : null,
        claude: a ? { rating: a.rating, passes: a.passes, stable: a.stable, rubric: a.rubric, sameLogo: a.same_logo, textRead: a.text_read, why: a.why,
          rank: a.rank, rankOf: a.of ?? null, batch: a.batch ?? null, batches: a.batch ? state.ai.data.batches : null, findings: a.findings ?? null } : null,
        aiAssisted: null, // (below: the AI Assisted verdict, Vector Metrics lowered by the text check and Claude's flags)
        ranking: ranked[id] || null,
      };
      if (r?.vmVerdict) {
        const t = await textCheck(id);
        o.aiAssisted = { ...withAI(r.vmVerdict, a, t), textCheck: t.error ? { error: t.error } : { original: t.orig, output: t.out, differs: t.differs } };
      }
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
        if (a?.findings?.length) { // (Claude's own marks, over the output on white: a JPEG, a tenth of a PNG's size)
          const marks = await imgOf(claudeImage(a.findings, ...size));
          o.claudePicture = (await paint((g, w, h) => { g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); g.drawImage(base, 0, 0); g.drawImage(marks, 0, 0, w, h); }, size)).toDataURL("image/jpeg", 0.85);
        }
      }
      if (r || error) outputs.push(o);
    }
    return { image: state.name, size: [state.src.w, state.src.h], profile: state.profile, intent: state.intent, made: new Date().toISOString(), original, originalFull, ranking, outputs };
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
      `<p>${R.place ? `<b>Ranked ${R.place} of ${R.of}</b> · ` : ""}<b>Accuracy ${num(o.accuracy)}</b> (${esc(o.verdict || "–")}) · Visual ${num(R.visual)} · Editability ${num(R.editability)} · Combined ${num(R.combined)}` +
      `<span class="muted"> · ${o.ms ?? "–"} ms · ${o.bytes != null ? (o.bytes / 1024).toFixed(1) + " KB" : "–"} · ${o.colors ?? "–"} colors${o.points != null ? ` · ${o.points.toLocaleString()} points` : ""}` +
      `${o.vsBenchmark ? ` · vs Vectorizer.AI ${o.vsBenchmark.gap > 0 ? "+" : ""}${o.vsBenchmark.gap} (${o.vsBenchmark.result})` : ""}</span></p>` +
      (o.fails ? `<p class="fail"><b>Why it fails, simply:</b></p><ul>${o.fails.simple.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` +
        `<p class="fail"><b>Technically:</b></p><ul>${o.fails.tech.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
      (c ? `<p><b>Claude (blind, ${c.rating} of 5${c.stable ? "" : ", its two passes disagree"}${c.sameLogo ? "" : ", may not be the same logo"}):</b> ${esc(c.why)}` +
        `<br><span class="muted">${Object.entries(c.rubric).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(" · ")}${c.textRead ? ` · reads “${esc(c.textRead)}”` : ""}</span></p>` +
        (c.findings?.length ? `<p><b>Where Claude sees faults</b> <span class="muted">(approximate)</span>:</p><ol>${c.findings.map((f) => `<li>${esc(f.fault.replace(/_/g, " "))}: ${esc(f.note)}</li>`).join("")}</ol>` : "") : "") +
      (o.aiAssisted ? `<p><b>With AI assistance: ${esc(o.aiAssisted.verdict)}</b>${o.aiAssisted.flags.length ? `, because ${esc(o.aiAssisted.flags.join("; "))}` : ""}` +
        `<br><span class="muted">Text check (VM-12): ${o.aiAssisted.textCheck.error ? `didn't run (${esc(o.aiAssisted.textCheck.error)})` : !o.aiAssisted.textCheck.original ? "no text in the original"
          : `the original reads “${esc(o.aiAssisted.textCheck.original)}”, this reads “${esc(o.aiAssisted.textCheck.output || "nothing")}” (${o.aiAssisted.textCheck.differs ? "differs" : "matches"})`}</span></p>` : "") +
      (ed ? `<p><b>Editability ${ed.score}:</b> ${esc(ed.note)}</p>` : "") +
      (o.metrics ? `<details><summary>All metrics</summary><table><tr><th>Metric</th><th>Score</th><th>Measured</th></tr>${o.metrics.map((m) =>
        `<tr><td>${esc(m.id)} ${esc(m.name)}</td><td>${m.score ?? "N/A"}</td><td>${esc(m.value ?? "")}</td></tr>`).join("")}</table></details>` : "") +
      (o.picture || o.claudePicture ? `<div class="pics">${o.picture ? `<figure><img src="${o.picture}" alt=""><figcaption>The output</figcaption></figure>` : ""}${(o.spots || []).map((s) =>
        `<figure><img src="${s.picture}" alt=""><figcaption>${esc(s.metric)} ${esc(s.name)} (${s.score} of 5): where, in pink</figcaption></figure>`).join("")}` +
        `${o.claudePicture ? `<figure><img src="${o.claudePicture}" alt=""><figcaption>Where Claude sees faults (numbered as above)</figcaption></figure>` : ""}</div>` : "") +
      `</div>`;
  }

  function imageHTML(d) {
    // (in a set: the image's name opens its own full report, the same page as a single import's)
    const name = d.part ? `<a href="/api/reports/${d.part}" target="_blank" rel="noopener" title="Open this image's full report">${esc(d.image)} ↗</a>` : esc(d.image);
    return `<h1 id="img-${safe(d.image)}">${name}</h1><p class="muted">${d.size.join(" × ")} px · ${esc(d.profile)} weights · intent ${esc(d.intent)} · ${esc(d.made)}</p>` +
      (d.original ? `<div class="pics"><figure><img src="${d.original}" alt=""><figcaption>The original</figcaption></figure></div>` : "") +
      rankingHTML(d) + d.outputs.map(outputHTML).join("");
  }

  /** the Ranking, as on its panel: both modes, best first, the benchmark under the line */
  function rankingHTML(d) {
    if (!d.ranking) return "";
    return `<h3>Ranking</h3><table><tr><th>Mode</th><th>Place</th><th>Method</th><th>Accuracy</th><th>Visual</th><th>Editability</th><th>Combined</th></tr>` +
      MODES.map((m) => (d.ranking[m.id] || []).map((x) => `<tr><td>${m.id === "removed" ? "Background removed" : "Background kept"}</td>` +
        `<td>${x.benchmark ? "benchmark" : x.place == null ? "–" : x.place + (x.tie ? "=" : "")}</td><td>${esc(x.engine)}${x.fails ? ' <span class="fail">fails Vector Metrics</span>' : ""}</td>` +
        `<td>${num(x.accuracy)}</td><td>${num(x.visual)}</td><td>${num(x.editability)}</td><td><b>${num(x.combined)}</b></td></tr>`).join("")).join("") + `</table>`;
  }

  /** each method (and mode) across a set: averages, what fails most and where, and Claude's reasons */
  function summary(reports) {
    const by = new Map();
    for (const d of reports) for (const o of d.outputs) {
      const key = `${o.engine}${o.method ? ` (method ${o.method.split(" (ran")[0]})` : ""} · ${o.mode}`;
      const g = by.get(key) || by.set(key, { key, n: 0, errors: [], pass: 0, acc: [], vis: [], edit: [], comb: [], places: [], firsts: 0, fails: new Map(), lowEdit: [], why: [] }).get(key);
      if (o.error) { g.errors.push(`${d.image}: ${o.error}`); continue; }
      g.n++;
      if (o.verdict && o.verdict !== "Fail") g.pass++;
      if (o.ranking?.place) { g.places.push(o.ranking.place); if (o.ranking.place === 1) g.firsts++; }
      [["acc", o.accuracy], ["vis", o.ranking?.visual], ["edit", o.ranking?.editability], ["comb", o.ranking?.combined]].forEach(([k, v]) => v != null && g[k].push(v));
      for (const m of o.metrics || []) if (m.score != null && m.score < 3) (g.fails.get(m.id) || g.fails.set(m.id, { name: m.name, images: [] }).get(m.id)).images.push(`${d.image} (${m.score})`);
      if (o.editability && o.editability.score < 80) g.lowEdit.push(`${d.image}: ${o.editability.score}, ${o.editability.note}`);
      if (o.claude && o.claude.rating < 4) g.why.push(`${d.image} (${o.claude.rating} of 5): ${o.claude.why}`);
    }
    const mean = (a) => (a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : "–");
    const meanPlace = (a) => (a.length ? Math.round((a.reduce((s, x) => s + x, 0) / a.length) * 10) / 10 : "–");
    return [...by.values()].map((g) => ({ ...g, fails: [...g.fails].map(([id, f]) => ({ id, ...f })).sort((a, b) => b.images.length - a.images.length),
      means: { accuracy: mean(g.acc), visual: mean(g.vis), editability: mean(g.edit), combined: mean(g.comb), place: meanPlace(g.places) } }))
      .sort((a, b) => (b.means.combined === "–" ? -1 : b.means.combined) - (a.means.combined === "–" ? -1 : a.means.combined));
  }
  function setHTML(reports) {
    const sum = summary(reports);
    return `<h1>Evaluator report: ${reports.length} image${reports.length === 1 ? "" : "s"}</h1><p class="muted">${esc(new Date().toISOString())} · ${esc(reports.map((d) => d.image).join(", "))}</p>` +
      `<h2>Each method at a glance</h2><table><tr><th>Method · mode</th><th>Scored</th><th>Passes</th><th>Mean place</th><th>Ranked 1st</th><th>Accuracy</th><th>Visual</th><th>Editability</th><th>Combined</th><th>No result</th></tr>` +
      sum.map((g) => `<tr><td>${esc(g.key)}</td><td>${g.n}</td><td>${g.pass} of ${g.n}</td><td>${g.means.place}</td><td>${g.firsts}</td><td>${g.means.accuracy}</td><td>${g.means.visual}</td><td>${g.means.editability}</td><td>${g.means.combined}</td><td>${g.errors.length}</td></tr>`).join("") + `</table>` +
      `<h2>Where each method fails, most often first</h2>` +
      sum.map((g) => `<h3>${esc(g.key)}</h3>` +
        (g.fails.length ? `<ul>${g.fails.slice(0, 8).map((f) => `<li><b>${esc(f.id)} ${esc(f.name)}</b>: under 3 on ${f.images.length} of ${g.n} (${esc(f.images.join(", "))})${SEE[f.id] ? ` <span class="muted">${esc(SEE[f.id])}</span>` : ""}</li>`).join("")}</ul>` : g.n ? `<p class="muted">No metric under 3.</p>` : "") +
        (g.lowEdit.length ? `<p><b>Hard to edit:</b></p><ul>${g.lowEdit.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (g.why.length ? `<p><b>Claude's reasons (rated under 4):</b></p><ul>${g.why.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "") +
        (g.errors.length ? `<p class="fail"><b>No result:</b> ${esc(g.errors.join("; "))}</p>` : "")).join("") +
      `<h2>Each image</h2>` + reports.map(imageHTML).join("<hr>");
  }

  function download(name, blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const safe = (s) => s.replace(/[^\w.-]+/g, "-");
  // the app behind a modal: not clickable or reachable with the keyboard (inert), and asked before the page closes
  const app = () => [...document.body.children].filter((el) => el.id !== "report-progress" && el.id !== "report-view" && el.tagName !== "SCRIPT");
  const hold = (on) => app().forEach((el) => (el.inert = on));
  const stay = (e) => { e.preventDefault(); e.returnValue = ""; };

  /** an image's best method (not the benchmark), on the Ranking's combined score */
  const best = (d) => d.outputs.filter((x) => !x.error && !x.benchmark && x.ranking?.combined != null).sort((a, b) => b.ranking.combined - a.ranking.combined)[0];
  const top = (d) => { const o = best(d); return o ? `${o.engine}${o.method ? ` (method ${o.method.split(" (ran")[0]})` : ""} · ${o.mode} · ${Math.round(o.ranking.combined)}` : ""; };
  /** the report's best, for the Reports page: an import's best output; a set's method with the best mean combined score */
  const bestOf = (reports, kind) => {
    if (kind !== "set") return top(reports[0]);
    const g = summary(reports).find((x) => !x.benchmark && x.means.combined !== "–" && !/Vectorizer\.AI/.test(x.key));
    return g ? `${g.key} · mean ${g.means.combined} · 1st on ${g.firsts} of ${reports.length}` : "";
  };
  /** a report, recorded in the reports database (serve.py) and listed on the Reports page; kind: import, set, or image
   *  (one image of a set, its full report: reached through its set) -> what was recorded ({ id, … }) */
  async function save(html, reports, kind) {
    const res = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html, kind, best: bestOf(reports, kind), images: reports.map((d) => ({ name: d.image, top: top(d), score: best(d)?.ranking.combined ?? null, ...(d.part ? { part: d.part } : {}) })) }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return res.json();
  }
  const recordedGen = { gen: -1 }; // (the import recorded: its report page says so)
  const RECORDED = `Recorded · <a href="reports.html" target="_blank" rel="noopener">All reports</a>`;

  /** an import, recorded by itself (if "Record in Reports" is on) once every engine and Claude's review are done */
  const RECORD = $("report-record");
  try { RECORD.checked = localStorage.getItem("recordImports") !== "0"; } catch {}
  RECORD.addEventListener("change", () => { try { localStorage.setItem("recordImports", RECORD.checked ? "1" : "0"); } catch {} });
  async function record(gen) {
    if (!RECORD.checked || gen !== state.gen) return;
    for (let t = 0; t < 900 && aiIds().length && (!state.ai || state.ai.status === "running" || state.aiAgain); t++) await sleep(1000); // (its review)
    if (gen !== state.gen || recordedGen.gen === gen) return; // (another image came in, or it's recorded)
    const chip = $("file-text"), d = await collect(true);
    try {
      const meta = await save(page(`Evaluator report: ${d.image}`, imageHTML(d), d), [d], "import");
      recordedGen.gen = gen;
      if (gen === state.gen) $("blind-link").href = `blind-rating.html?id=${encodeURIComponent(meta.id)}`; // (Blind rating opens on this image)
      if (gen === state.gen) chip.insertAdjacentHTML("beforeend", ` <span class="mono">· recorded</span>`);
    } catch (e) {
      if (gen === state.gen) chip.insertAdjacentHTML("beforeend", ` <span class="mono">· not recorded: ${esc(e.message)}</span>`);
    }
  }

  /** a finished report, in the report page (shown when asked, by View report); exported only if asked. note: whether
   *  it's recorded (HTML) */
  let shown = null;
  function view(title, html, data, name, note) {
    shown = { html, data, name };
    $("rv-saved").innerHTML = note;
    $("rv-title").textContent = title;
    $("rv-frame").srcdoc = html;
    $("report-view").hidden = false;
    hold(true);
    $("rv-close").focus();
  }
  function close() {
    $("report-view").hidden = true;
    $("rv-frame").srcdoc = "";
    hold(false);
    $("view-menu").querySelector("summary").focus();
  }

  // View report: the last set's report if a set was the last thing imported, else this image's, as it stands now
  let lastSet = null;
  const viewBtn = $("report-open");
  /** an import started (gen: its image) or finished (done: View report ready) */
  const viewItem = (title, sub, ready) => { viewBtn.disabled = !ready; viewBtn.innerHTML = `<b>${esc(title)}</b><span>${esc(sub)}</span>`; };
  /** the Set results page in a new tab, on the last set run (remembered across reloads: "?id=<report>" if recorded,
   *  "?local=<key>" if kept in this browser), else on the newest recorded set */
  function results() {
    $("view-menu").open = false;
    let last = "";
    try { last = localStorage.getItem("lastSetResults") || ""; } catch {}
    window.open(`set-results.html${last}`, "_blank");
  }
  $("results-open").addEventListener("click", results);
  document.addEventListener("click", (e) => e.target.closest("[data-results]") && results());
  function importing(done) {
    lastSet = null;
    if (!done) $("blind-link").href = "blind-rating.html"; // (a new image: until it's recorded, Blind rating opens as it was left)
    viewItem("This image's report", done ? `${state.name}: scores, why results fail, Claude's review, the Ranking, pictures` : "Ready once the import is done", done);
  }
  async function one() {
    if (!state.img) return;
    const d = await collect(true);
    const note = recordedGen.gen === state.gen ? RECORDED : RECORD.checked ? "Being recorded (when Claude's review is done)…" : "Not recorded (Record in Reports is off)";
    view(`Report: ${d.image}`, page(`Evaluator report: ${d.image}`, imageHTML(d), d), d, `${safe(d.image)}-evaluator-report`, note);
  }
  viewBtn.addEventListener("click", () => {
    $("view-menu").open = false;
    if (lastSet) view(...lastSet);
    else one().catch((e) => alert(`The report couldn't be made: ${e.message}`));
  });

  /** where one image stands while it runs: its results ready (measured or failed) of all, then Claude's review */
  function progress() {
    const ids = ENGINES.filter((e) => e.run && state.running.has(e.id)).flatMap((e) => MODES.map((m) => `${e.id}-${m.id}`)); // (the engines this image runs)
    const ready = ids.filter((id) => state.results[id]?.m || $(id)?.querySelector(".art .error")).length;
    const reviewing = ready === ids.length && state.ai?.status === "running";
    return { ready, total: ids.length, reviewing, share: (ready / ids.length) * 0.85 + (ready === ids.length && state.ai && state.ai.status !== "running" ? 0.15 : 0) };
  }

  /** a set: each image through every engine (and Claude's review), one at a time, behind a progress modal; then the
   *  report page */
  async function set(files) {
    if (!files.length) return;
    if (!confirm(`Run ${files.length} image${files.length === 1 ? "" : "s"} through the chosen engines, one at a time? View report shows the set's report when it's done.\n\n` +
      `Each new image costs 1 Vectorizer.AI credit, goes to Claude for review, and can take a few minutes (Vexel v4-r1). Images already run come from the cache.\n\n` +
      `The app is busy until the last image is done.`)) return;
    const list = $("rp-list"), t0 = Date.now(), reports = [];
    let stop = false, current = 0;
    list.innerHTML = files.map((f, i) => `<li data-i="${i}"><span class="rp-name">${esc(f.name)}</span> <span class="rp-state muted">Waiting</span></li>`).join("");
    const mark = (i, text, cls = "") => { const li = list.children[i]; li.className = cls; li.querySelector(".rp-state").textContent = text; };
    const clock = () => { const t = Math.round((Date.now() - t0) / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
    const overall = (share) => {
      const done = Math.min(100, Math.round(((current + share) / files.length) * 100));
      $("rp-overall").textContent = `Image ${Math.min(current + 1, files.length)} of ${files.length} · ${done}% overall · ${clock()} so far`;
      $("rp-bar").style.width = `${done}%`;
      $("rp-bar").parentElement.setAttribute("aria-valuenow", String(done));
    };
    $("rp-stop").disabled = false;
    $("rp-stop").textContent = "Stop after this image";
    $("rp-stop").onclick = () => { stop = true; $("rp-stop").disabled = true; $("rp-stop").textContent = "Stopping after this image…"; };
    importing(false);
    $("report-progress").hidden = false;
    hold(true);
    addEventListener("beforeunload", stay);
    $("rp-stop").focus();
    try {
      for (current = 0; current < files.length; current++) {
        if (stop) { for (let i = current; i < files.length; i++) mark(i, "Skipped (stopped)", "skipped"); break; }
        const f = files[current], t1 = Date.now();
        list.children[current].scrollIntoView({ block: "nearest" });
        const tick = setInterval(() => {
          const g = progress();
          mark(current, g.reviewing ? `Claude is reviewing ${g.total} outputs…` : g.ready === g.total && state.ai ? "Finishing…" : `Vectorizing: ${g.ready} of ${g.total} results ready`, "working");
          overall(g.share);
        }, 500);
        try {
          if ((await load(f)) === null) throw new Error($("file-text").textContent); // (the file was refused: why)
          for (let t = 0; t < 900 && aiIds().length && (!state.ai || state.ai.status === "running" || state.aiAgain); t++) await sleep(1000); // (its review)
          // its full report (as a single import's), recorded now; the set page keeps the original and Claude's marks only
          const full = await collect(true);
          const part = RECORD.checked ? await save(page(`Evaluator report: ${full.image}`, imageHTML(full), full), [full], "image").catch(() => null) : null;
          const { originalFull, ...kept } = full; // (the set's page keeps the small original only)
          reports.push({ ...kept, took: Date.now() - t1, part: part?.id, outputs: full.outputs.map(({ picture, svg, spots, ...o }) => o) });
          const fails = reports.at(-1).outputs.filter((o) => o.error).length;
          mark(current, fails ? `Done (${fails} output${fails === 1 ? "" : "s"} with no result)` : "Done", "done");
        } catch (e) {
          mark(current, `Error: ${e.message}`, "failed");
        } finally {
          clearInterval(tick);
        }
        overall(0);
      }
    } finally {
      removeEventListener("beforeunload", stay);
      $("report-progress").hidden = true;
      hold(false);
    }
    if (!reports.length) return void ($("file-text").textContent = `Set: none of the ${files.length} images finished, so there's no report`);
    // its report: recorded now (if Record in Reports is on), shown when View report is pressed
    const data = { images: reports, summary: summary(reports), started: new Date(t0).toISOString(), took: Date.now() - t0 }, html = page(`Evaluator report: ${reports.length} images`, setHTML(reports), data);
    let note = "Not recorded (Record in Reports was off)", setId = null;
    if (RECORD.checked) note = await save(html, reports, "set").then((m) => ((setId = m.id), RECORDED), (e) => `Not recorded: ${esc(e.message)}`);
    // its results, kept for the Set results page: in the database if recorded, else in this browser
    let where = setId ? `?id=${encodeURIComponent(setId)}` : null;
    if (!setId) where = await SavedSets.put({ made: data.started, data, html }).then((key) => `?local=${encodeURIComponent(key)}`, () => null);
    try { if (where) localStorage.setItem("lastSetResults", where); } catch {}
    lastSet = [`Report: ${reports.length} image${reports.length === 1 ? "" : "s"}`, html, data, `evaluator-report-${reports.length}-images-${new Date().toISOString().slice(0, 10)}`, note];
    viewItem("This set's report", `${reports.length} image${reports.length === 1 ? "" : "s"}: each method across them, then each image`, true);
    $("file-text").innerHTML = `Set: ${reports.length} of ${files.length} images done <span class="mono">· report ready${RECORD.checked ? ", recorded" : ""}</span> ` +
      (where ? `<button class="btn small" type="button" data-results>Show the results summary</button>` : `<span class="mono">· its results couldn't be kept (browser storage refused)</span>`);
  }

  // the report page's buttons
  $("rv-close").addEventListener("click", close);
  $("report-view").addEventListener("keydown", (e) => e.key === "Escape" && close());
  $("rv-open").addEventListener("click", () => { const u = URL.createObjectURL(new Blob([shown.html], { type: "text/html" })); window.open(u, "_blank"); setTimeout(() => URL.revokeObjectURL(u), 60000); });
  $("rv-html").addEventListener("click", () => download(`${shown.name}.html`, new Blob([shown.html], { type: "text/html" })));
  $("rv-json").addEventListener("click", () => download(`${shown.name}.json`, new Blob([JSON.stringify(shown.data, null, 1)], { type: "application/json" })));
  /** a recorded report's page made again from its data (kind "set": {images}; else one image's data), with the set's
   *  summary worked out again: for repairing a report, or showing an old one in today's layout */
  const rebuild = (data, kind) => kind === "set"
    ? page(`Evaluator report: ${data.images.length} images`, setHTML(data.images), { images: data.images, summary: summary(data.images) })
    : page(`Evaluator report: ${data.image}`, imageHTML(data), data);
  return { one, set, collect, summary, record, importing, rebuild };
})();

// the Import and View report menus: one open at a time, shut by a choice, a click outside or Escape
const importMenu = $("import-menu");
for (const menu of [importMenu, $("view-menu")]) {
  document.addEventListener("click", (e) => menu.open && !e.target.closest(`#${menu.id}`) && (menu.open = false));
  menu.addEventListener("keydown", (e) => e.key === "Escape" && ((menu.open = false), menu.querySelector("summary").focus()));
}
$("view-menu").querySelectorAll(".menu-list a").forEach((a) => a.addEventListener("click", () => ($("view-menu").open = false)));
$("file").addEventListener("click", () => (importMenu.open = false));
$("report-files").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = ""; // (the same files can be chosen again)
  importMenu.open = false;
  Report.set(files).catch((err) => alert(`The set couldn't be run: ${err.message}`));
});
