// Scores a vectorized result against its source per Vector Metrics (https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH).
// Vector Metrics rev: 68 (/metric-check compares this with the doc; docs/vector-metrics.txt is that revision's text)
// 14 per-image metrics, each scored 1-5 (5 excellent, 3 the gate, 1 unusable), grouped into the 9 criteria; each
// criterion takes its lowest metric and is weighted by profile. An image passes only when every applicable metric
// scores 3 or more, the weighted score is 80 or more and no hard-fail rule fires. VM-15 scores the method, not the image.
// Builds on what eval.js already measured (m.raw). Not measured here (N/A, weight shared out): VM-03 corners, VM-10 thin
// features, VM-12 text (needs OCR), and the parts of other metrics their rows name. The reviewer's visual check isn't here.
// shortcut: the browser renders (not librsvg) and upsamples the source bilinearly (not Lanczos); edge metrics run at 4×
// capped to 4 MP. Upgrade by running the doc's protocol in Node with Sharp when results must match the Vexel repo.
"use strict";

const VM = (() => {
  const { de2000, de76, labOf, rgbaOf, rasterize, distance, holes, contours, hexRgb, outline, median } = Eval.lib;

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
    // every stable color, however small (edge blends left out, as above): a fill matching one isn't "not in the source"
    out.stable = [];
    for (let k = 0; k < 32768; k++) if (cnt[k]) out.stable.push({ lab: labOf(...[0, 1, 2].map((c) => Math.round(sum[3 * k + c] / cnt[k]))), n: cnt[k] });
    out.N = N;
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
  // ------------------------------------------------------------ the attainable reference (rev 51)
  // The closest image a vector can be expected to reach, built from the upload by one fixed recipe; VM-01, VM-02, VM-04,
  // VM-06 and VM-11 compare with it, so JPEG blocks, grain and anti-aliasing aren't scored down. (A ground-truth SVG
  // would come first, but the app has none.) Changing the recipe's settings is a re-baseline: bump RECIPE.
  const RECIPE = 1;
  /** the recipe's shape cleanup on a label map (-1 = background): edges at the 50% contour after a 3 px median (the
   *  labels' 3×3 majority), then specks under 9 px merged into what surrounds them. K: the number of labels */
  function cleanLabels(lS, w, h, K) {
    const n = w * h;
    const l = new Int16Array(n), cnt = new Int32Array(K);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let best = lS[y * w + x], top = 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const v = lS[yy * w + xx] + 1;
            if (++cnt[v] > top) (top = cnt[v]), (best = v - 1);
          }
        if (cnt[lS[y * w + x] + 1] === top) best = lS[y * w + x]; // (a tie keeps the pixel's own)
        l[y * w + x] = best;
        cnt.fill(0);
      }
    // specks under 9 px merge into what surrounds them
    const seen = new Uint8Array(n);
    for (let i0 = 0; i0 < n; i0++) {
      if (seen[i0]) continue;
      const v = l[i0], px = [i0];
      seen[i0] = 1;
      for (let k = 0; k < px.length; k++) {
        const i = px[k], x = i % w;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w])
          if (j >= 0 && j < n && !seen[j] && l[j] === v) (seen[j] = 1), px.push(j);
      }
      if (px.length >= 9) continue;
      const around = new Int32Array(K);
      for (const i of px) {
        const x = i % w;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < n && l[j] !== v) around[l[j] + 1]++;
      }
      let to = v + 1;
      around.forEach((c, k) => c > (around[to] || 0) && (to = k));
      if (to !== v + 1) px.forEach((i) => (l[i] = to - 1));
    }
    return l;
  }
  /** lS: the upload's color labels, S its RGB over the background -> { l: labels, rgb, band (1 px along every edge),
   *  texture (left out as don't-care) } */
  function reference(lS, S, w, h, pal, ramp) {
    const n = w * h, l = cleanLabels(lS, w, h, pal.length + 1);
    // colors 2 px or more from an edge snap to their dominant color when within ΔE2000 6; texture there is don't-care
    const b = boundary(l, w, h), d = distance(b, w, h);
    const rgb = new Uint8ClampedArray(S), band = new Uint8Array(n), texture = new Uint8Array(n);
    const memo = new Map();
    for (let i = 0; i < n; i++) {
      if (d[i] <= 1) band[i] = 1;
      if (d[i] < 2 || l[i] < 0) continue;
      const p = pal[l[i]], key = ((S[3 * i] << 16) | (S[3 * i + 1] << 8) | S[3 * i + 2]) * 16 + l[i];
      let near = memo.get(key);
      if (near === undefined) memo.set(key, (near = de2000(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), p.lab) <= 6));
      if (near) for (let c = 0; c < 3; c++) rgb[3 * i + c] = p.rgb[c];
      else if (!ramp[i]) {
        // shortcut: texture = an unsnapped pixel whose 3×3 neighbourhood varies (blocking, grain, fine screening);
        // upgrade to a block-grid and frequency test if real detail gets left out
        let s1 = 0, s2 = 0, m = 0;
        const x = i % w;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const j = i + dy * w + dx;
            if (j < 0 || j >= n || x + dx < 0 || x + dx >= w) continue;
            const g = S[3 * j] + S[3 * j + 1] + S[3 * j + 2];
            (s1 += g), (s2 += g * g), m++;
          }
        if (Math.sqrt(Math.max(0, s2 / m - (s1 / m) ** 2)) / 3 > 6) texture[i] = 1;
      }
    }
    return { l, rgb, band, texture };
  }
  {
    // a 2 px speck inside a 10 px square is merged away; the square stays (its corner pixels round off, as a 3 px median does)
    const L = new Int16Array(400).fill(-1);
    for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) L[y * 20 + x] = 0;
    L[9 * 20 + 9] = L[9 * 20 + 10] = -1;
    const S = new Uint8ClampedArray(1200).fill(10); // (near-black ink: snaps to the dominant black inside)
    const ref = reference(L, S, 20, 20, [{ rgb: [0, 0, 0], lab: [0, 0, 0] }], new Uint8Array(400));
    console.assert(ref.l[9 * 20 + 9] === 0 && ref.l[6 * 20 + 6] === 0 && ref.l[4 * 20 + 4] === -1 && ref.rgb[3 * (7 * 20 + 7)] === 0, "reference() is off");
  }

  /** VM-09's path validity, read from the path data itself (absolute M / L / C / Z), not the render: subpaths with a
   *  zero-length segment or handle, left open, or crossing themselves. Each problem subpath counts once.
   *  shortcut: "paths" are subpaths (the app keeps each color as one path); curves are flattened to 8 pieces for the
   *  crossing test, so a crossing tighter than that is missed. Even-odd holes are separate subpaths, so never counted. */
  function pathIssues(layers) {
    const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(a[1] - b[1]) < 1e-3;
    const out = { paths: 0, zero: 0, open: 0, cross: 0, issues: 0, at: [] };
    const winding = (P, x, y) => {
      let w = 0;
      for (let k = 0; k < P.length; k++) {
        const [x0, y0] = P[k], [x1, y1] = P[(k + 1) % P.length];
        const side = (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0);
        if (y0 <= y ? y1 > y && side > 0 : y1 <= y && side < 0) w += y0 <= y ? 1 : -1;
      }
      return w;
    };
    // a proper crossing of segments ab and cd changes the fill when the fill rule decides it: right around the crossing
    // some region is wound twice (or more, evenly), which nonzero fills and even-odd leaves empty. A figure-8 twist
    // (windings +1 and -1) fills the same either way, so isn't counted.
    const changesFill = (P, a, b, c, d) => {
      const r = b[0] - a[0], s = b[1] - a[1], u = d[0] - c[0], v = d[1] - c[1];
      const t = ((c[0] - a[0]) * v - (c[1] - a[1]) * u) / (r * v - s * u), X = a[0] + t * r, Y = a[1] + t * s;
      const e = 1e-3 * Math.min(Math.hypot(r, s), Math.hypot(u, v)), n1 = Math.hypot(r, s), n2 = Math.hypot(u, v);
      for (const [i, j] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const w = winding(P, X + e * (i * r / n1 + j * u / n2), Y + e * (i * s / n1 + j * v / n2));
        if (w !== 0 && w % 2 === 0) return true;
      }
      return false;
    };
    const crosses = (P) => {
      const m = P.length; // closed: segment k runs from P[k] to P[(k + 1) % m]
      if (m < 4) return false;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of P) (x0 = Math.min(x0, x)), (y0 = Math.min(y0, y)), (x1 = Math.max(x1, x)), (y1 = Math.max(y1, y));
      const cs = Math.max(x1 - x0, y1 - y0, 1e-6) / Math.ceil(Math.sqrt(m)), grid = new Map(), seen = new Int32Array(m).fill(-1);
      const o = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
      for (let k = 0; k < m; k++) {
        const a = P[k], b = P[(k + 1) % m];
        const gx0 = Math.floor((Math.min(a[0], b[0]) - x0) / cs), gx1 = Math.floor((Math.max(a[0], b[0]) - x0) / cs);
        const gy0 = Math.floor((Math.min(a[1], b[1]) - y0) / cs), gy1 = Math.floor((Math.max(a[1], b[1]) - y0) / cs);
        for (let gx = gx0; gx <= gx1; gx++)
          for (let gy = gy0; gy <= gy1; gy++) {
            const key = gx * 1e6 + gy, list = grid.get(key) || [];
            for (const j of list) {
              if (seen[j] === k || k - j === 1 || (j === 0 && k === m - 1)) continue; // (neighbours share a point)
              seen[j] = k;
              const c = P[j], d = P[(j + 1) % m];
              if (o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0 && changesFill(P, a, b, c, d)) return true;
            }
            list.push(k);
            grid.set(key, list);
          }
      }
      return false;
    };
    for (const L of layers) {
      const t = L.d.match(/[MLCZ]|-?\d*\.?\d+(?:e-?\d+)?/gi) || [];
      let sub = null, start = [0, 0], cmd = "";
      const end = (closed) => {
        if (sub && sub.pts.length > 1) {
          const last = sub.pts[sub.pts.length - 1], open = !closed && !same(last, sub.pts[0]);
          if (same(last, sub.pts[0])) sub.pts.pop();
          const cross = crosses(sub.pts);
          out.paths++;
          if (sub.zero) out.zero++;
          if (open) out.open++;
          if (cross) out.cross++;
          if (sub.zero || open || cross) out.issues++, out.at.push(sub.pts[0]);
        }
        sub = null;
      };
      for (let i = 0; i < t.length; ) {
        if (/^[MLCZ]$/i.test(t[i])) {
          cmd = t[i++].toUpperCase();
          if (cmd === "Z") end(true);
          continue;
        }
        const k = cmd === "C" ? 6 : 2, v = t.slice(i, i + k).map(Number);
        i += k;
        const p = [v[k - 2], v[k - 1]];
        if (cmd === "M") { end(false); start = p; sub = { pts: [p], zero: false }; cmd = "L"; continue; }
        if (!sub) sub = { pts: [start], zero: false }; // (drawing on after a Z starts at the last move)
        const q = sub.pts[sub.pts.length - 1];
        if (cmd === "C") {
          const c1 = [v[0], v[1]], c2 = [v[2], v[3]];
          if (same(q, c1) || same(c2, p) || same(q, p)) sub.zero = true;
          for (let s = 1; s <= 8; s++) {
            const u = s / 8, w = 1 - u;
            sub.pts.push([0, 1].map((e) => w * w * w * q[e] + 3 * w * w * u * c1[e] + 3 * w * u * u * c2[e] + u * u * u * p[e]));
          }
        } else {
          if (same(q, p)) sub.zero = true;
          sub.pts.push(p);
        }
      }
      end(false);
    }
    return out;
  }
  {
    // a square; a figure-8 (fills the same either way: fine); an open path; a zero-length line; a 5-point star (its
    // centre is wound twice: nonzero fills it, even-odd doesn't)
    const r = pathIssues([{ d: "M0 0L10 0L10 10L0 10ZM20 0L30 10L30 0L20 10ZM40 0L50 0L50 10M60 0L60 0L70 0L70 10ZM85 0L88 10L80 4L90 4L82 10Z" }]);
    console.assert(r.paths === 5 && r.cross === 1 && r.open === 1 && r.zero === 1 && r.issues === 3, "pathIssues() is off", r);
  }

  const pct = (a, q) =>(a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))] : null);
  const mean = (a) => (a.length ? a.reduce((t, v) => t + v, 0) / a.length : null);

  /**
   * src: { img, w, h }. out: { v, own, frame }. mode: "removed" | "preserved". m: eval.js's measurement of the same
   * output. run: { again: () => the tracer's result once more, ms: its first run's time }.
   */
  async function measure(src, out, mode, m, run) {
    const { w, h } = src, n = w * h;
    const { px, r, S, R, srcInk, outInk, bgRgb, bgLab, svgAt, ramp, alphaBad, gapAt } = m.raw;
    const opaqueSrc = (i) => px[4 * i + 3] >= 128;
    const pal = dominant(S, opaqueSrc, w, h);
    // removing the background, its color is background on both sides (a white star inside a badge too, as the eraser takes it)
    if (mode === "removed" && bgLab) pal.forEach((p) => (p.bg = de76(p.lab, bgLab) <= 10));
    const met = {};
    // the spotlight: per metric, where on the picture it went wrong (mask: 1 per source pixel; pts: [x, y] in source px)
    const spots = {};
    const mask = () => new Uint8Array(n);

    // ---- geometry
    const lS = labels(px, w, h, bgRgb, pal), lR = labels(r, w, h, bgRgb, pal);
    // the attainable reference: the source through the recipe (specks merged, corners rounded, colors snapped). An imported
    // SVG is its own reference: the file itself, nothing to attain, so the recipe can't count its real small details off
    const ref = run.truth ? { l: lS, rgb: new Uint8ClampedArray(S), band: new Uint8Array(n), texture: new Uint8Array(n) } : reference(lS, S, w, h, pal, ramp);
    met.ref = { recipe: RECIPE, texture: ref.texture.reduce((t, v) => t + v, 0) / n };
    const layers = [];
    let inter = 0, union = 0;
    pal.forEach((p, j) => {
      if (p.bg) return;
      let a = 0, i2 = 0, u = 0;
      for (let i = 0; i < n; i++) {
        if (ramp[i] || ref.band[i] || ref.texture[i]) continue; // (gradients: VM-07's; edge band and texture: don't-care)
        const s = ref.l[i] === j, o = lR[i] === j;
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
    spots["VM-01"] = { mask: mask() };
    for (let i = 0; i < n; i++) {
      const a = ref.l[i], o = lR[i];
      if (a !== o && !(ramp[i] || ref.band[i] || ref.texture[i]) && ((a >= 0 && !pal[a].bg) || (o >= 0 && !pal[o].bg))) spots["VM-01"].mask[i] = 1;
    }
    met.labels = { l: lR, w, h, bg: pal.map((q) => !!q.bg) }; // (for BP-4: this render's colors, by the source's palette)

    // boundaries at 4× (capped to 4 MP), source upsampled only as a comparison grid; distances in source px
    const k = Math.max(1, Math.min(4, Math.sqrt(4e6 / n))), W = Math.round(w * k), H = Math.round(h * k);
    const r4 = await rasterize(svgAt(W, H), W, H), s4 = run.truth ? r4 : rgbaOf(src.img, W, H); // (an imported SVG at 4×: the file drawn at 4×, not its picture enlarged)
    // the reference at 4×: the upsampled upload's labels, where the recipe changed a pixel (a speck merged, a corner
    // rounded) the reference's label
    const l4 = labels(s4, W, H, bgRgb, pal), at1 = (i) => Math.min(h - 1, ((i / W) | 0) / k | 0) * w + Math.min(w - 1, (i % W) / k | 0);
    for (let i = 0; i < W * H; i++) { const p = at1(i); if (ref.l[p] !== lS[p]) l4[i] = ref.l[p]; }
    const bS = boundary(l4, W, H), bR = boundary(labels(r4, W, H, bgRgb, pal), W, H);
    const dS = distance(bS, W, H), dR = distance(bR, W, H);
    const ds = [];
    let nR = 0, hitR = 0, nS = 0, hitS = 0;
    spots["VM-02"] = { mask: mask() }; // (edges more than 1 px from where they should be)
    for (let i = 0; i < W * H; i++) {
      const p = at1(i);
      if (ramp[p] || ref.texture[p]) continue;
      if (bR[i]) { const d = dS[i] / k; ds.push(Math.min(d, 50)); nR++; if (d <= 1) hitR++; else spots["VM-02"].mask[p] = 1; }
      if (bS[i]) { const d = dR[i] / k; ds.push(Math.min(d, 50)); nS++; if (d <= 1) hitS++; else spots["VM-02"].mask[p] = 1; }
    }
    ds.sort((a, b) => a - b);
    const P = nR ? hitR / nR : 0, Rc = nS ? hitS / nS : 0;
    met.bound = nR && nS ? { mean: mean(ds), p95: pct(ds, 0.95), f: P + Rc ? (2 * P * Rc) / (P + Rc) : 0, k } : null;

    // VM-04: contour length against the reference's (already through its 3 px median)
    // (background removed: the art's silhouette, only the background reaching the edges taken away, as eval.js does)
    const refInk = new Uint8Array(n);
    if (mode === "removed") {
      const cl = cleanLabels(Int16Array.from(srcInk, (v) => v - 1), w, h, 2);
      for (let i = 0; i < n; i++) refInk[i] = cl[i] >= 0 ? 1 : 0;
    } else for (let i = 0; i < n; i++) refInk[i] = ref.l[i] >= 0 && !(bgLab && de76(pal[ref.l[i]].lab, bgLab) <= 10) ? 1 : 0;
    // (an imported SVG's reference skipped the recipe, so it gets the same 3 px median as the output: like for like)
    const refSm = run.truth ? median(refInk, w, h, 1) : refInk;
    const outSm = median(outInk, w, h, 1), lenRef = outline(refSm, w, h), lenO = outline(outSm, w, h);
    spots["VM-04"] = { mask: mask() }; // (where the outline runs differently from the reference's)
    for (let i = 0; i < n; i++) if (refSm[i] !== outSm[i]) spots["VM-04"].mask[i] = 1;
    met.curve = lenRef > 0 ? { ratio: lenO / lenRef, lenRef, lenO } : null;

    // ---- color: per-pixel ΔE2000 at 1×, render vs reference, opaque in both, ≥ 2 px from any boundary, not texture
    const b1 = boundary(ref.l, w, h), b1r = boundary(lR, w, h);
    for (let i = 0; i < n; i++) b1[i] |= b1r[i];
    const d1 = distance(b1, w, h);
    const es = [];
    spots["VM-06"] = { mask: mask() }; // (off by more than ΔE 5, the gate's p95)
    for (let i = 0; i < n; i++)
      if (d1[i] >= 2 && !ref.texture[i] && px[4 * i + 3] >= 250 && r[4 * i + 3] >= 250) {
        const e = de2000(labOf(ref.rgb[3 * i], ref.rgb[3 * i + 1], ref.rgb[3 * i + 2]), labOf(r[4 * i], r[4 * i + 1], r[4 * i + 2]));
        es.push(e);
        if (e > 5) spots["VM-06"].mask[i] = 1;
      }
    es.sort((a, b) => a - b);
    met.fid = es.length ? { mean: mean(es), p95: pct(es, 0.95) } : null;

    // palette: each kept dominant color against its nearest fill; fills ≥ 0.5% of the area far from every source color
    // (an imported SVG: its colors as the browser draws it, gradients included, not the app's reading of its shapes)
    const fills = run.truth ? pal.filter((p) => !p.bg).map((p) => ({ hex: "#" + p.rgb.map((c) => c.toString(16).padStart(2, "0")).join(""), lab: p.lab, n: 0 }))
      : out.v.layers.map((L) => ({ hex: L.hex, lab: labOf(...hexRgb(L.hex)), n: 0 }));
    const fillOf = new Map(fills.map((f) => [hexRgb(f.hex).join(","), f]));
    for (let i = 0; i < n; i++) if (r[4 * i + 3] === 255) { const f = fillOf.get(`${r[4 * i]},${r[4 * i + 1]},${r[4 * i + 2]}`); if (f) f.n++; }
    const kept = pal.filter((p) => !p.bg);
    const matched = kept.map((p) => ({ p, de: fills.length ? Math.min(...fills.map((f) => de2000(p.lab, f.lab))) : Infinity }));
    // a fill is the source's when a dominant color is within ΔE 5, or a real area of the source (solid, not an edge blend;
    // ≥ 0.05% of it and ≥ 20 px) is: a small gray in shaded art isn't dominant, yet a vector keeping it is right
    const inSource = (f) => Math.min(...pal.map((p) => de2000(p.lab, f.lab))) <= 5 ||
      pal.stable.reduce((t, b) => t + (de76(b.lab, f.lab) <= 5 ? b.n : 0), 0) >= Math.max(20, pal.N * 0.0005);
    const strayFills = fills.filter((f) => f.n >= n * 0.005 && !inSource(f));
    const extra = fills.filter((f) => f.n > 0 && !inSource(f));
    met.pal = { worst: matched.reduce((a, b) => (b.de > (a ? a.de : -1) ? b : a), null), n: kept.length, strayFills, extra };
    // (fills the source doesn't have, and the area of a source color more than ΔE 2 from every fill)
    spots["VM-05"] = { mask: mask() };
    const extraFill = new Set(extra), offColor = new Set(matched.filter((x) => x.de > 2).map((x) => pal.indexOf(x.p)));
    for (let i = 0; i < n; i++) {
      const f = r[4 * i + 3] === 255 && fillOf.get(`${r[4 * i]},${r[4 * i + 1]},${r[4 * i + 2]}`);
      if ((f && extraFill.has(f)) || offColor.has(ref.l[i])) spots["VM-05"].mask[i] = 1;
    }
    // VM-07: gradient pixels off by more than ΔE 5 (the gate), VM-08: eval.js's alpha mismatches
    if (m.color.trans) {
      spots["VM-07"] = { mask: mask() };
      for (let i = 0; i < n; i++)
        if (ramp[i] && de2000(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), labOf(R[3 * i], R[3 * i + 1], R[3 * i + 2])) > 5) spots["VM-07"].mask[i] = 1;
    }
    spots["VM-08"] = { mask: alphaBad };

    // ---- holes: components ≥ 9 px (Vexel's minimum area), both ways
    const hS = holes(srcInk, w, h, 9), hO = holes(outInk, w, h, 9);
    const inAny = (list) => { const a = new Uint8Array(n); list.forEach((c) => c.px.forEach((i) => (a[i] = 1))); return a; };
    const mS = inAny(hS), mO = inAny(hO);
    const holesMissing = hS.filter((c) => !c.px.some((i) => mO[i])), holesExtra = hO.filter((c) => !c.px.some((i) => mS[i]));
    met.holes = { src: hS.length, out: hO.length, missing: holesMissing.length, extra: holesExtra.length };
    spots["VM-09"] = { mask: inAny([...holesMissing, ...holesExtra]), pts: [...holesMissing, ...holesExtra].map((c) => c.at).concat(gapAt) };

    // ---- debris: shapes under 9 px² (source px) with no match in the reference: its color isn't there (within 1 px)
    const s2 = (w / out.frame.w) * (h / out.frame.h), [cx, cy] = out.v.crop || [0, 0];
    const labelOf = (hex) => { const L = labOf(...hexRgb(hex)); let best = Infinity, v = -1; pal.forEach((p, j) => { const e = de76(L, p.lab); if (e < best) (best = e), (v = p.bg ? -1 : j); }); return v; };
    const strayAt = [];
    const strays = run.truth ? 0 : out.v.layers.reduce((t, L) => { // (an imported SVG's small shapes are the file's own, not debris)
      const v = labelOf(L.hex);
      return t + contours(L.d).filter((c) => {
        if (c.area * s2 >= 9) return false;
        const x = Math.round((c.at[0] + cx) * (w / out.frame.w)), y = Math.round((c.at[1] + cy) * (h / out.frame.h));
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h && ref.l[yy * w + xx] === v) return false;
          }
        strayAt.push([x, y]);
        return true;
      }).length;
    }, 0);
    met.debris = { strays, perMP: strays / (n / 1e6), gaps: m.structure.gaps };
    spots["VM-11"] = { pts: strayAt };
    // ---- path validity (VM-09), from the path data
    met.paths = pathIssues(out.v.layers.filter((L) => !L.line)); // (an outline stroke is meant to be open)
    if (run.truth) met.paths = { ...met.paths, truth: true, issues: 0, own: met.paths.issues }; // (the imported SVG is the reference: its own construction isn't held against it)
    met.paths.at.forEach(([x, y]) => spots["VM-09"].pts.push([Math.round((x + cx) * (w / out.frame.w)), Math.round((y + cy) * (h / out.frame.h))]));
    met.spots = { w, h, by: spots };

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
    const v2 = run.again ? await run.again() : null; // (an engine may answer later: APEX's traceAsync does)
    const sig = (v) => v.layers.map((L) => L.hex + L.d).join("|");
    met.run = { same: run.again ? !!v2 && sig(v2) === sig(out.v) : null, ms: run.ms, mp: n / 1e6, truth: !!run.truth };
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

  /** x: VM.measure's result. ref: the reference vector for VM-14, { segments, bytes } (Vectorizer.AI's), or null.
   *  intent: "smooth" (rebuild clean geometry, the default) or "pixel" (keep the square pixels: VM-04 is N/A) */
  function score(m, x, profile = "logo", ref = null, intent = "smooth") {
    const rows = [];
    const add = (id, name, sc, value, limit) => rows.push({ id, name, crit: CRIT[id] || null, score: sc, value, limit });
    const lw = x.iou.layers[0];
    add("VM-01", "Shape overlap", Math.min(grade(1 - x.iou.whole, 0.005, 0.02), lw ? grade(1 - lw.iou, 0.01, 0.03, 0.07) : 5),
      `Whole image IoU ${f(x.iou.whole, 3)}; ${x.iou.layers.length} layer${x.iou.layers.length === 1 ? "" : "s"} ≥ 1% of the area` + (lw ? `, worst ${f(lw.iou, 3)} (${lw.hex})` : ""),
      "5: each layer ≥ 0.99, whole ≥ 0.995 · 3: layers ≥ 0.97, whole ≥ 0.98 · 1: a layer < 0.93. Against the reference; edge band, texture and gradients (VM-07) left out.");
    const b = x.bound;
    add("VM-02", "Boundary deviation", b ? Math.min(grade(b.mean, 0.25, 0.5, 1.5), grade(b.p95, 1, 1.5), grade(1 - b.f, 0.05, 0.05)) : null,
      b ? `Mean ${f(b.mean)} px, p95 ${f(b.p95)} px, F-score ${f(b.f, 3)} at 1 px (at ${f(b.k, 1)}×)` : "No boundaries to compare",
      "5: mean ≤ 0.25, p95 ≤ 1.0 px · 3: mean ≤ 0.5, p95 ≤ 1.5 px, F ≥ 0.95 · 1: mean > 1.5 px. Against the reference's color boundaries (not Canny); texture left out.");
    add("VM-03", "Corners", null, "Not measured: needs contour tracing", "5: ≥ 98% kept, ≤ 3° · 3: ≥ 95%, ≤ 5° · 1: < 85% or > 10°.");
    const cr = x.curve ? x.curve.ratio : null;
    add("VM-04", "Curve smoothness", cr == null || intent === "pixel" ? null : grade(Math.abs(cr - 1), 0.01, 0.02, 0.1),
      intent === "pixel" ? "N/A: Intent is pixel grid (keep the square pixels)" : cr == null ? "No outline to compare" : `Contour length ratio ${f(cr, 3)} (${Math.round(x.curve.lenO)} vs reference ${Math.round(x.curve.lenRef)} px)`,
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
      x.fid ? `ΔE2000 mean ${f(x.fid.mean)}, p95 ${f(x.fid.p95)} vs the reference (≥ 2 px from any edge)` : "No opaque pixels away from edges",
      "5: mean ≤ 1, p95 ≤ 3 · 3: mean ≤ 2, p95 ≤ 5 · 1: mean > 5. Texture (blocking, grain, screening) left out.");
    const tr = m.color.trans;
    add("VM-07", "Tonal transitions", tr ? grade(tr.mean, 1, 5, 8) : null,
      tr ? `Transitions (${f(tr.pct, 1)}% of the image): mean ΔE2000 ${f(tr.mean)}` : "No measurable gradient in the source",
      "5: native gradient or mean ≤ 1 · 3: mean ≤ 5 · 1: mean > 8. Found by direction coherence, not a linear/radial fit.");

    const soft = m.alpha.soft;
    add("VM-08", "Alpha and soft edges", soft ? grade(1 - m.alpha.iou, 0.02, 0.07) : grade(1 - m.alpha.iou, 0.03, 0.05),
      `${soft ? "Soft" : "Hard"} alpha IoU ${f(m.alpha.iou, 3)} vs ${m.alpha.what}`,
      soft ? "5: soft ≥ 0.98 · 3: soft ≥ 0.93 (a clean hard edge qualifies). Halo not measured." : "5: hard ≥ 0.97 · 3: hard ≥ 0.95. Halo not measured.");
    const ho = x.holes, holesOk = ho.src === ho.out && !ho.missing && !ho.extra;
    const pi = x.paths, issues = [pi.zero && `${pi.zero} with a zero-length segment or handle`, pi.open && `${pi.open} left open`, pi.cross && `${pi.cross} crossing itself`].filter(Boolean);
    add("VM-09", "Holes, seams and path validity", Math.min(holesOk && !x.debris.gaps ? 5 : 1, grade(pi.paths ? pi.issues / pi.paths : 0, 0, 1 / 50, 1 / 10)),
      `Holes ${ho.out} vs source ${ho.src}` + (ho.missing ? `, ${ho.missing} filled in` : "") + (ho.extra ? `, ${ho.extra} extra` : "") +
        `; ${x.debris.gaps} gap${x.debris.gaps === 1 ? "" : "s"} between fills; ` + (pi.truth
          ? `the imported SVG's own paths: ${pi.own} of ${pi.paths} with issues${issues.length ? ` (${issues.join(", ")})` : ""}, not counted (it is the reference)`
          : `${pi.issues} of ${pi.paths} paths with issues` + (issues.length ? ` (${issues.join(", ")})` : "")),
      "5: holes match, no gaps, 0 path issues · 3: no gap > 0.25 px, ≤ 1 path issue per 50 paths (provisional) · 1: a hole missing or added, visible gaps, or > 1 per 10. " +
        "Sub-pixel gaps not measured. Open paths are a hard fail only for cutter, plotter or embroidery files, not scored here.");
    add("VM-10", "Thin features and patterns", null, "Not measured: needs stroke tracing", "5: 100% continuous · 3: ≥ 95% of length, width error ≤ 0.5 px.");
    const db = x.debris;
    add("VM-11", "Debris", grade(db.perMP, 0, 2, 10),
      `${db.strays} shape${db.strays === 1 ? "" : "s"} < 9 px² (${f(db.perMP, 1)} per MP)`,
      "5: 0 strays · 3: ≤ 2 per MP · 1: > 10 per MP. A stray is a shape under 9 px whose color the reference doesn't have there. Slivers not measured.");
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
    add("VM-15", "Stability and speed", rn.truth ? null : rn.same === false ? 1 : rn.ms > 120000 ? 1 : rn.ms <= 30000 && rn.same ? 5 : rn.ms <= 60000 ? 3 : 2,
      rn.truth ? "N/A: the imported SVG, not vectorized" : `${rn.same == null ? "Not re-run (a second run costs an API credit, or minutes)" : rn.same ? "Identical on a second run" : "Differs on a second run"}; ${f(rn.ms / 1000, 1)} s at ${f(rn.mp, 2)} MP`,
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
    // the parity score: VM-14 left out for both sides (Vectorizer.AI is its reference, so it can't lose points there)
    const pc = Eval.CRITERIA.map(([id]) => rows.filter((r) => r.crit === id && r.score != null && r.id !== "VM-14"))
      .map((ms, k) => ms.length && { w: W[Eval.CRITERIA[k][0]], s: Math.min(...ms.map((r) => r.score)) }).filter(Boolean);
    const pw = pc.reduce((t, c) => t + c.w, 0), bench = Math.round(pc.reduce((t, c) => t + (c.w / pw) * 20 * c.s, 0));
    const hardFails = [...m.hardFails];
    if (ref && fl.bytes > 10 * ref.bytes) hardFails.push("File over 10× the reference vector.");
    const floor = rows.some((r) => r.crit && r.score != null && r.score < 3);
    const verdict = hardFails.length || floor ? "Fail" : total >= 90 ? "Pass" : total >= 80 ? "Pass with notes" : "Conditional";
    return { rows, crit, total, bench, verdict, floor, hardFails };
  }

  /** benchmark parity on one image (BP-1 to BP-5): ours against Vectorizer.AI's output of the same image and mode.
   *  s, x, run: our score, measurement and { ms, segments, bytes }; S, X, RUN: the same for Vectorizer.AI.
   *  The set-level verdict (Ahead, At parity, Behind) needs a test set, so it isn't given here. */
  function parity(s, x, run, S, X, RUN) {
    const gap = s.bench - S.bench; // BP-1, on the scores with VM-14 left out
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
