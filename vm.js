// Scores a vectorized result against its source per Vector Metrics (https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH).
// Vector Metrics rev: 42 (/metric-check compares this with the doc; docs/vector-metrics.txt is that revision's text)
// 14 per-image metrics, each scored 1-5 (5 excellent, 3 the gate, 1 unusable), grouped into the 9 criteria; each
// criterion takes its lowest metric and is weighted by profile. An image passes only when every applicable metric
// scores 3 or more, the weighted score is 80 or more and no hard-fail rule fires. VM-15 scores the method, not the image.
// Builds on what eval.js already measured (m.raw). Not measured here (N/A, weight shared out): VM-03 corners, VM-10 thin
// features, VM-12 text (needs OCR), and the parts of other metrics their rows name. The reviewer's visual check isn't here.
// shortcut: the browser renders (not librsvg) and upsamples the source bilinearly (not Lanczos); edge metrics run at 4×
// capped to 4 MP. Upgrade by running the doc's protocol in Node with Sharp when results must match the Vexel repo.
"use strict";

const VM = (() => {
  const { de2000, de76, labOf, rgbaOf, rasterize, distance, holes, contours, hexRgb } = Eval.lib;

  /** the source's dominant colors: 5-bit-per-channel histogram peaks covering ≥ 1% of the area, or ≥ 0.3% if
   *  strongly saturated (chroma ≥ 90) -> [{ rgb, lab, share }]
   *  shortcut: a pixel counts only when its 4 neighbours sit in the same or a next bin, so the blend colors along
   *  anti-aliased edges (dense fine print makes a gray peak) aren't taken for inks; the doc counts every pixel */
  function dominant(S, keep, w, h) {
    const n = w * h, cnt = new Uint32Array(32768), sum = new Float64Array(32768 * 3), bin = new Int32Array(n);
    for (let i = 0; i < n; i++) bin[i] = ((S[3 * i] >> 3) << 10) | ((S[3 * i + 1] >> 3) << 5) | (S[3 * i + 2] >> 3);
    const near = (a, b) => Math.abs((a >> 10) - (b >> 10)) <= 1 && Math.abs(((a >> 5) & 31) - ((b >> 5) & 31)) <= 1 && Math.abs((a & 31) - (b & 31)) <= 1;
    let N = 0;
    for (let i = 0; i < n; i++) {
      if (!keep(i)) continue;
      const k = bin[i], x = i % w;
      if ((x > 0 && !near(k, bin[i - 1])) || (x < w - 1 && !near(k, bin[i + 1])) || (i >= w && !near(k, bin[i - w])) || (i < n - w && !near(k, bin[i + w]))) continue;
      cnt[k]++;
      for (let c = 0; c < 3; c++) sum[3 * k + c] += S[3 * i + c];
      N++;
    }
    const out = [];
    for (let k = 0; k < 32768; k++) {
      if (!cnt[k]) continue;
      const rgb = [0, 1, 2].map((c) => Math.round(sum[3 * k + c] / cnt[k]));
      const L = labOf(...rgb);
      if (cnt[k] < (Math.hypot(L[1], L[2]) >= 90 ? 0.003 : 0.01) * N) continue;
      const r = k >> 10, g = (k >> 5) & 31, b = k & 31;
      let peak = true;
      for (let dr = -1; dr <= 1 && peak; dr++)
        for (let dg = -1; dg <= 1 && peak; dg++)
          for (let db = -1; db <= 1; db++) {
            const rr = r + dr, gg = g + dg, bb = b + db;
            if (rr < 0 || gg < 0 || bb < 0 || rr > 31 || gg > 31 || bb > 31) continue;
            if (cnt[(rr << 10) | (gg << 5) | bb] > cnt[k]) { peak = false; break; }
          }
      if (peak) out.push({ rgb, lab: L, share: cnt[k] / N });
    }
    return out;
  }

  /** each pixel's nearest dominant color (its index), or -1 where it's background: see-through, or a color the mode drops */
  function labels(rgba, w, h, bgRgb, pal) {
    const memo = new Map(), o = new Int16Array(w * h);
    for (let i = 0; i < o.length; i++) {
      const a = rgba[4 * i + 3];
      if (a < 128) { o[i] = -1; continue; }
      const t = a / 255, c = [0, 1, 2].map((k) => Math.round(rgba[4 * i + k] * t + bgRgb[k] * (1 - t)));
      const key = (c[0] << 16) | (c[1] << 8) | c[2];
      let v = memo.get(key);
      if (v === undefined) {
        const L = labOf(...c);
        let best = Infinity;
        pal.forEach((p, j) => { const d = de76(L, p.lab); if (d < best) (best = d), (v = p.bg ? -1 : j); });
        memo.set(key, v);
      }
      o[i] = v;
    }
    return o;
  }
  /** where the label changes: a 1 px line along every boundary between colors (the 50% contour) */
  function boundary(l, w, h) {
    const b = new Uint8Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if ((x < w - 1 && l[i] !== l[i + 1]) || (y < h - 1 && l[i] !== l[i + w])) b[i] = 1;
      }
    return b;
  }
  {
    // a 10 px square on a 20 px field: its boundary is a 39 px ring (one corner pixel serves two sides)
    const l = new Int16Array(400).fill(-1);
    for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) l[y * 20 + x] = 0;
    console.assert(boundary(l, 20, 20).reduce((t, v) => t + v, 0) === 39, "boundary() is off");
  }
  const pct = (a, q) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))] : null);
  const mean = (a) => (a.length ? a.reduce((t, v) => t + v, 0) / a.length : null);

  /**
   * src: { img, w, h }. out: { v, own, frame }. mode: "removed" | "preserved". m: eval.js's measurement of the same
   * output. run: { again: () => the tracer's result once more, ms: its first run's time }.
   */
  async function measure(src, out, mode, m, run) {
    const { w, h } = src, n = w * h;
    const { px, r, S, R, srcInk, outInk, bgRgb, bgLab, svgAt, ramp } = m.raw;
    const opaqueSrc = (i) => px[4 * i + 3] >= 128;
    const pal = dominant(S, opaqueSrc, w, h);
    // removing the background, its color is background on both sides (a white star inside a badge too, as the eraser takes it)
    if (mode === "removed" && bgLab) pal.forEach((p) => (p.bg = de76(p.lab, bgLab) <= 10));
    const met = {};

    // ---- geometry
    const lS = labels(px, w, h, bgRgb, pal), lR = labels(r, w, h, bgRgb, pal);
    const layers = [];
    let inter = 0, union = 0;
    pal.forEach((p, j) => {
      if (p.bg) return;
      let a = 0, i2 = 0, u = 0;
      for (let i = 0; i < n; i++) {
        if (ramp[i]) continue; // (gradients: their bands are graded by VM-07)
        const s = lS[i] === j, o = lR[i] === j;
        if (s) a++;
        if (s && o) i2++;
        if (s || o) u++;
      }
      inter += i2;
      union += u;
      if (a >= n * 0.01) layers.push({ hex: "#" + p.rgb.map((c) => c.toString(16).padStart(2, "0")).join(""), iou: u ? i2 / u : 1 });
    });
    layers.sort((a, b) => a.iou - b.iou);
    met.iou = { layers, whole: union ? inter / union : 1 };
    met.labels = { l: lR, w, h, bg: pal.map((q) => !!q.bg) }; // (for BP-4: this render's colors, by the source's palette)

    // boundaries at 4× (capped to 4 MP), source upsampled only as a comparison grid; distances in source px
    const k = Math.max(1, Math.min(4, Math.sqrt(4e6 / n))), W = Math.round(w * k), H = Math.round(h * k);
    const s4 = rgbaOf(src.img, W, H), r4 = await rasterize(svgAt(W, H), W, H);
    const bS = boundary(labels(s4, W, H, bgRgb, pal), W, H), bR = boundary(labels(r4, W, H, bgRgb, pal), W, H);
    const dS = distance(bS, W, H), dR = distance(bR, W, H);
    const ds = [];
    let nR = 0, hitR = 0, nS = 0, hitS = 0;
    for (let i = 0; i < W * H; i++) {
      if (ramp[Math.min(h - 1, ((i / W) | 0) / k | 0) * w + Math.min(w - 1, (i % W) / k | 0)]) continue;
      if (bR[i]) { const d = dS[i] / k; ds.push(Math.min(d, 50)); nR++; if (d <= 1) hitR++; }
      if (bS[i]) { const d = dR[i] / k; ds.push(Math.min(d, 50)); nS++; if (d <= 1) hitS++; }
    }
    ds.sort((a, b) => a - b);
    const P = nR ? hitR / nR : 0, Rc = nS ? hitS / nS : 0;
    met.bound = nR && nS ? { mean: mean(ds), p95: pct(ds, 0.95), f: P + Rc ? (2 * P * Rc) / (P + Rc) : 0, k } : null;

    // ---- color: per-pixel ΔE2000 at 1×, opaque in both, ≥ 2 px from any boundary
    const b1 = boundary(lS, w, h), b1r = boundary(lR, w, h);
    for (let i = 0; i < n; i++) b1[i] |= b1r[i];
    const d1 = distance(b1, w, h);
    const es = [];
    for (let i = 0; i < n; i++)
      if (d1[i] >= 2 && px[4 * i + 3] >= 250 && r[4 * i + 3] >= 250)
        es.push(de2000(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), labOf(r[4 * i], r[4 * i + 1], r[4 * i + 2])));
    es.sort((a, b) => a - b);
    met.fid = es.length ? { mean: mean(es), p95: pct(es, 0.95) } : null;

    // palette: each kept dominant color against its nearest fill; fills ≥ 0.5% of the area far from every source color
    const fills = out.v.layers.map((L) => ({ hex: L.hex, lab: labOf(...hexRgb(L.hex)), n: 0 }));
    const fillOf = new Map(fills.map((f) => [hexRgb(f.hex).join(","), f]));
    for (let i = 0; i < n; i++) if (r[4 * i + 3] === 255) { const f = fillOf.get(`${r[4 * i]},${r[4 * i + 1]},${r[4 * i + 2]}`); if (f) f.n++; }
    const kept = pal.filter((p) => !p.bg);
    const matched = kept.map((p) => ({ p, de: fills.length ? Math.min(...fills.map((f) => de2000(p.lab, f.lab))) : Infinity }));
    const strayFills = fills.filter((f) => f.n >= n * 0.005 && Math.min(...pal.map((p) => de2000(p.lab, f.lab))) > 5);
    const extra = fills.filter((f) => f.n > 0 && Math.min(...pal.map((p) => de2000(p.lab, f.lab))) > 5);
    met.pal = { worst: matched.reduce((a, b) => (b.de > (a ? a.de : -1) ? b : a), null), n: kept.length, strayFills, extra };

    // ---- holes: components ≥ 9 px (Vexel's minimum area), both ways
    const hS = holes(srcInk, w, h, 9), hO = holes(outInk, w, h, 9);
    const inAny = (list) => { const a = new Uint8Array(n); list.forEach((c) => c.px.forEach((i) => (a[i] = 1))); return a; };
    const mS = inAny(hS), mO = inAny(hO);
    met.holes = { src: hS.length, out: hO.length, missing: hS.filter((c) => !c.px.some((i) => mO[i])).length, extra: hO.filter((c) => !c.px.some((i) => mS[i])).length };

    // ---- debris: shapes under 9 px² (source px)
    const s2 = (w / out.frame.w) * (h / out.frame.h);
    const cs = out.v.layers.flatMap((L) => contours(L.d));
    const strays = cs.filter((c) => c.area * s2 < 9).length;
    met.debris = { strays, perMP: strays / (n / 1e6), gaps: m.structure.gaps };

    // ---- file
    const own = out.own;
    met.file = {
      valid: m.valid,
      viewBox: /<svg\b[^>]*\bviewBox=/.test(own),
      raster: /<image\b|base64/i.test(own),
      external: /\b(?:xlink:)?href\s*=\s*["'](?!#)/i.test(own),
      aspect: m.aspect.err,
      clipped: m.aspect.clipped,
      bytes: new Blob([own]).size,
      segments: m.noise.nodes,
    };

    // ---- stability and speed: trace again, the same input must give the same SVG
    // (an API engine isn't re-run: a second run costs a credit)
    const v2 = run.again ? run.again() : null;
    const sig = (v) => v.layers.map((L) => L.hex + L.d).join("|");
    met.run = { same: run.again ? !!v2 && sig(v2) === sig(out.v) : null, ms: run.ms, mp: n / 1e6 };
    return met;
  }

  // ------------------------------------------------------------ scores
  const f = (x, d = 2) => (x == null ? "—" : x.toFixed(d));
  /** one measure's 1-5, lower is better: ≤ t5 is 5, ≤ the gate t3 is 3 (4 halfway between), over t1 is 1, else 2 */
  const grade = (v, t5, t3, t1 = Infinity) => (v <= t5 ? 5 : v <= (t5 + t3) / 2 ? 4 : v <= t3 ? 3 : v <= t1 ? 2 : 1);
  console.assert(grade(0.2, 0.25, 0.5, 1.5) === 5 && grade(0.3, 0.25, 0.5, 1.5) === 4 && grade(0.45, 0.25, 0.5, 1.5) === 3 &&
    grade(1, 0.25, 0.5, 1.5) === 2 && grade(2, 0.25, 0.5, 1.5) === 1, "grade() is off");
  // each metric's criterion (the doc's Scoring table); VM-15 is method level
  const CRIT = {
    "VM-01": "edge", "VM-02": "edge", "VM-03": "curve", "VM-04": "curve", "VM-05": "color", "VM-06": "color", "VM-07": "color",
    "VM-08": "alpha", "VM-09": "structure", "VM-10": "thin", "VM-11": "noise", "VM-12": "type", "VM-13": "aspect", "VM-14": "noise",
  };

  /** x: VM.measure's result. ref: the reference vector for VM-14, { segments, bytes } (Vectorizer.AI's), or null */
  function score(m, x, profile = "logo", ref = null) {
    const rows = [];
    const add = (id, name, sc, value, limit) => rows.push({ id, name, crit: CRIT[id] || null, score: sc, value, limit });
    const lw = x.iou.layers[0];
    add("VM-01", "Shape overlap", Math.min(grade(1 - x.iou.whole, 0.005, 0.02), lw ? grade(1 - lw.iou, 0.01, 0.03, 0.07) : 5),
      `Whole image IoU ${f(x.iou.whole, 3)}; ${x.iou.layers.length} layer${x.iou.layers.length === 1 ? "" : "s"} ≥ 1% of the area` + (lw ? `, worst ${f(lw.iou, 3)} (${lw.hex})` : ""),
      "5: each layer ≥ 0.99, whole ≥ 0.995 · 3: layers ≥ 0.97, whole ≥ 0.98 · 1: a layer < 0.93. Gradient areas left to VM-07.");
    const b = x.bound;
    add("VM-02", "Boundary deviation", b ? Math.min(grade(b.mean, 0.25, 0.5, 1.5), grade(b.p95, 1, 1.5), grade(1 - b.f, 0.05, 0.05)) : null,
      b ? `Mean ${f(b.mean)} px, p95 ${f(b.p95)} px, F-score ${f(b.f, 3)} at 1 px (at ${f(b.k, 1)}×)` : "No boundaries to compare",
      "5: mean ≤ 0.25, p95 ≤ 1.0 px · 3: mean ≤ 0.5, p95 ≤ 1.5 px, F ≥ 0.95 · 1: mean > 1.5 px. Color boundaries, not Canny.");
    add("VM-03", "Corners", null, "Not measured: needs contour tracing", "5: ≥ 98% kept, ≤ 3° · 3: ≥ 95%, ≤ 5° · 1: < 85% or > 10°.");
    const cr = m.curve.ratio;
    add("VM-04", "Curve smoothness", cr == null ? null : grade(Math.abs(cr - 1), 0.01, 0.02, 0.1),
      cr == null ? "No outline to compare" : `Contour length ratio ${f(cr, 3)} (${Math.round(m.curve.lenO)} vs source ${Math.round(m.curve.lenS)} px)`,
      "5: 0.99–1.01 · 3: 0.98–1.02 · 1: under 0.90 or over 1.10. Wobble and false circles not measured.");

    const p = x.pal;
    const palScore = !p.n ? null : Math.min(grade(p.worst.de, 1, 2, 5), p.strayFills.length ? 2 : p.extra.length ? 4 : 5);
    add("VM-05", "Palette", palScore,
      p.n
        ? `${p.n} dominant color${p.n === 1 ? "" : "s"}, worst ΔE ${f(p.worst.de)} (#${p.worst.p.rgb.map((c) => c.toString(16).padStart(2, "0")).join("")})` +
          (p.extra.length ? `; ${p.extra.length} fill${p.extra.length === 1 ? "" : "s"} not in the source (${p.extra.map((e) => e.hex).join(", ")})` : "; no extra fills")
        : "No dominant colors kept in this mode",
      "5: all within ΔE 1, no extra fills · 3: within ΔE 2, no fill > 0.5% off by ΔE 5 · 1: one off by ΔE > 5. Edge blends not counted.");
    add("VM-06", "Color fidelity", x.fid ? Math.min(grade(x.fid.mean, 1, 2, 5), grade(x.fid.p95, 3, 5)) : null,
      x.fid ? `ΔE2000 mean ${f(x.fid.mean)}, p95 ${f(x.fid.p95)} (≥ 2 px from any edge)` : "No opaque pixels away from edges",
      "5: mean ≤ 1, p95 ≤ 3 · 3: mean ≤ 2, p95 ≤ 5 · 1: mean > 5.");
    const tr = m.color.trans;
    add("VM-07", "Tonal transitions", tr ? grade(tr.mean, 1, 5, 8) : null,
      tr ? `Transitions (${f(tr.pct, 1)}% of the image): mean ΔE2000 ${f(tr.mean)}` : "No measurable gradient in the source",
      "5: native gradient or mean ≤ 1 · 3: mean ≤ 5 · 1: mean > 8. Found by direction coherence, not a linear/radial fit.");

    const soft = m.alpha.soft;
    add("VM-08", "Alpha and soft edges", soft ? grade(1 - m.alpha.iou, 0.02, 0.07) : grade(1 - m.alpha.iou, 0.03, 0.05),
      `${soft ? "Soft" : "Hard"} alpha IoU ${f(m.alpha.iou, 3)} vs ${m.alpha.what}`,
      soft ? "5: soft ≥ 0.98 · 3: soft ≥ 0.93 (a clean hard edge qualifies). Halo not measured." : "5: hard ≥ 0.97 · 3: hard ≥ 0.95. Halo not measured.");
    const ho = x.holes, holesOk = ho.src === ho.out && !ho.missing && !ho.extra;
    add("VM-09", "Holes and seams", holesOk && !x.debris.gaps ? 5 : 1,
      `Holes ${ho.out} vs source ${ho.src}` + (ho.missing ? `, ${ho.missing} filled in` : "") + (ho.extra ? `, ${ho.extra} extra` : "") +
        `; ${x.debris.gaps} gap${x.debris.gaps === 1 ? "" : "s"} between fills`,
      "5: holes match, no gaps · 3: no gap > 0.25 px · 1: a hole missing or added, or visible gaps. Sub-pixel gaps not measured.");
    add("VM-10", "Thin features and patterns", null, "Not measured: needs stroke tracing", "5: 100% continuous · 3: ≥ 95% of length, width error ≤ 0.5 px.");
    const db = x.debris;
    add("VM-11", "Debris", grade(db.perMP, 0, 2, 10),
      `${db.strays} shape${db.strays === 1 ? "" : "s"} < 9 px² (${f(db.perMP, 1)} per MP)`,
      "5: 0 strays · 3: ≤ 2 per MP · 1: > 10 per MP. Slivers not measured; small shapes counted whether or not the source has them.");
    add("VM-12", "Text", null, "Not measured: needs OCR", "5: all characters, all counters open · 3: ≤ 1 filled counter.");

    const fl = x.file;
    add("VM-13", "Frame", fl.clipped ? 1 : grade(fl.aspect, 0.001, 0.005),
      `Aspect error ${f(fl.aspect * 100, 3)}%, ${fl.clipped ? "clipped" : "nothing clipped"}`,
      "5: ≤ 0.1%, no clipping · 3: ≤ 0.5% · 1: stretched, cropped or padded.");
    const big = fl.bytes >= 2 * 1024 * 1024;
    add("VM-14", "Complexity", ref ? Math.min(grade(fl.segments / ref.segments, 1.2, 1.5, 4), grade(fl.bytes / ref.bytes, 1.5, 2), big ? 2 : 5) : null,
      `${fl.segments.toLocaleString()} segments, ${f(fl.bytes / 1024, 1)} KB` +
        (ref ? ` (${f(fl.segments / ref.segments)}× and ${f(fl.bytes / ref.bytes)}× Vectorizer.AI's)` : ": no reference vector to compare"),
      "5: ≤ 1.2× segments, ≤ 1.5× size · 3: ≤ 1.5×, ≤ 2× and < 2 MB · 1: > 4× segments. Reference: Vectorizer.AI's output.");
    const rn = x.run;
    add("VM-15", "Stability and speed", rn.same === false ? 1 : rn.ms > 120000 ? 1 : rn.ms <= 30000 && rn.same ? 5 : rn.ms <= 60000 ? 3 : 2,
      `${rn.same == null ? "Not re-run (a second run costs an API credit)" : rn.same ? "Identical on a second run" : "Differs on a second run"}; ${f(rn.ms / 1000, 1)} s at ${f(rn.mp, 2)} MP`,
      "Method level, not in the image score. 5: identical, ≤ 30 s · 3: identical, ≤ 60 s · 1: drift or > 120 s.");

    // criteria: each takes its lowest metric; N/A weight shared out
    const W = Eval.WEIGHTS[profile];
    const crit = Eval.CRITERIA.map(([id, name]) => {
      const ms = rows.filter((r) => r.crit === id && r.score != null);
      const low = ms.reduce((a, r) => (!a || r.score < a.score ? r : a), null);
      if (low) low.decides = true;
      return { id, name, weight: W[id], score: low ? low.score : null };
    });
    const on = crit.filter((c) => c.score != null), wSum = on.reduce((t, c) => t + c.weight, 0);
    on.forEach((c) => (c.share = (c.weight / wSum) * 100));
    rows.forEach((r) => (r.share = r.decides ? crit.find((c) => c.id === r.crit).share : null));
    const total = Math.round(on.reduce((t, c) => t + (c.share * c.score) / 5, 0));
    const hardFails = [...m.hardFails];
    if (ref && fl.bytes > 10 * ref.bytes) hardFails.push("File over 10× the reference vector.");
    const floor = rows.some((r) => r.crit && r.score != null && r.score < 3);
    const verdict = hardFails.length || floor ? "Fail" : total >= 90 ? "Pass" : total >= 80 ? "Pass with notes" : "Conditional";
    return { rows, crit, total, verdict, floor, hardFails };
  }

  /** benchmark parity on one image (BP-1 to BP-5): ours against Vectorizer.AI's output of the same image and mode.
   *  s, x, run: our score, measurement and { ms, segments, bytes }; S, X, RUN: the same for Vectorizer.AI.
   *  The set-level verdict (Ahead, At parity, Behind) needs a test set, so it isn't given here. */
  function parity(s, x, run, S, X, RUN) {
    const gap = s.total - S.total; // BP-1
    const result = gap >= 2 ? "win" : gap <= -2 ? "loss" : "tie"; // BP-3
    const theirs = new Map(S.rows.map((r) => [r.id, r]));
    const gaps = s.rows // BP-2: per metric, where both were scored
      .filter((r) => r.crit && r.score != null && theirs.get(r.id)?.score != null)
      .map((r) => ({ id: r.id, name: r.name, gap: r.score - theirs.get(r.id).score }))
      .filter((g) => g.gap !== 0);
    // BP-4 (diagnostic): VM-01 and VM-02's formulas between the two renders, at 1×
    // shortcut: at the source's size, not 4×; upgrade with a 4× render of both if agreement ever becomes a gate
    const a = x.labels, b = X.labels, n = a.w * a.h;
    let inter = 0, union = 0;
    for (let i = 0; i < n; i++) {
      const p = a.l[i], q = b.l[i];
      if (p >= 0 && p === q) inter++;
      if (p >= 0) union++;
      if (q >= 0 && q !== p) union++;
    }
    const bA = boundary(a.l, a.w, a.h), bB = boundary(b.l, a.w, a.h), dA = distance(bA, a.w, a.h), dB = distance(bB, a.w, a.h);
    let sum = 0, cnt = 0;
    for (let i = 0; i < n; i++) {
      if (bA[i]) (sum += Math.min(dB[i], 50)), cnt++;
      if (bB[i]) (sum += Math.min(dA[i], 50)), cnt++;
    }
    const cost = { segments: run.segments / RUN.segments, bytes: run.bytes / RUN.bytes, time: RUN.ms ? run.ms / RUN.ms : null }; // BP-5
    return { gap, result, gaps, agree: { iou: union ? inter / union : 1, dev: cnt ? sum / cnt : 0 }, cost };
  }

  return { measure, score, parity };
})();
