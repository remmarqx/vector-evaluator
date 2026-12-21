/* APEX logo vectorizer (packages/vectorize, served at /vectorize/; used by the Builder and the Admin).
 * A customer's raster logo (PNG / JPG, or an SVG drawn as one) turned into vector
 * shapes, one per color, so it can be recolored with the order's colors and printed as vectors (like InkSoft's or
 * Vectorizer's "convert to vector, then recolor"). Runs in the browser; no server, no library.
 *
 *   DTP.Vectorize.trace(image, { colors = 4 | "auto", mask, palette, scale, removeBackground, minSize = 700, maxSize = 2000 })
 *     mask: the customer's erasing (1 = background, from DTP.BackgroundEraser); palette: [{key, hex}] a vector file's
 *     own colors (drawn as a picture: traced with exactly those); scale: source pixels per traced pixel
 *     -> { w, h, crop: [x, y], layers: [{ key: "c0", hex, rgb, share, d }], background: hex | null }
 *        w, h: the art's own box (the background / transparent margin cropped off; crop: false keeps the image's)
 *        layers bottom to top; d = an SVG path (absolute M / L / C / Z) in the traced image's pixels (y down),
 *        holes wound against their outline (nonzero fill). The colors are a separation, like Pathfinder > Merge:
 *        every pixel is one color, the border between two colors traced once and used by both, so they meet
 *        exactly - none over another, no gap between. "Exact" always: curves within a third of a pixel.
 *        A transparent image's see-through stays see-through (pin-holes of it inside the art are filled).
 *   DTP.Vectorize.nearest(hex, [{hex, ...}]) -> the entry nearest a color as the eye sees it (Lab)
 *   DTP.Vectorize.traceAsync(image, opts, { onProgress, signal, engine }) -> Promise of trace's result + stats
 *     with either engine: "classic" (trace, this file) or "new" (the Vectorizer project's engine in engine/, run in a
 *     module worker: 20 to 40 s and up to about 1.5 GB for a large logo, so never on the page's thread). opts as
 *     trace's, plus source: the original picture when `image` is an enlarged copy of it (the eraser's canvas).
 *   DTP.Vectorize.engine() -> "new" | "classic" (?vectorizer=classic on the page's address, remembered in this
 *     browser; the new engine by default); engine("classic") sets it
 *   DTP.Vectorize.version -> the active engine's: { engine: "vectorizer", version: "0.1.0", copied: "2026-12-07" } (the
 *     Vectorizer's package.json version, and when it was copied in: written by sync_engine.mjs) or { engine: "classic",
 *     version: "apex" }; DTP.Vectorize.versions has both. traceAsync's stats carry it too: stats.version (and copied)
 *
 *   Steps: the image drawn at a working size (minSize..maxSize) -> transparent / background pixels out (the
 *   background: the color all round the border, flooded in from the edges; its color seen through a letter's
 *   counter too) -> the colors reduced to `colors` (k-means in Lab, as the eye sees; the in-between blends that
 *   anti-aliasing and JPEG leave along edges dropped, not kept as colors) -> specks cleaned -> each color's share
 *   of every pixel (sub-pixel edges) traced along its half-way line (marching squares) -> corners found and made
 *   sharp, straight edges kept straight, the rest smooth cubics fitted within a fraction of a pixel.
 */
(function (DTP) {
  "use strict";

  // ---------------------------------------------------------------- color
  const srgb2lin = (c) => {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  function rgb2lab(r, g, b) {
    const R = srgb2lin(r),
      G = srgb2lin(g),
      B = srgb2lin(b);
    let x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047,
      y = R * 0.2126 + G * 0.7152 + B * 0.0722,
      z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    x = f(x);
    y = f(y);
    z = f(z);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  }
  const hex2rgb = (h) => {
    const n = parseInt(String(h).replace("#", ""), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const rgb2hex = ([r, g, b]) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

  /** k-means (k-means++ start) on Lab samples -> centers [[L, a, b]] */
  function kmeans(samples, k, iters = 12) {
    const n = samples.length;
    if (!n) return [];
    k = Math.min(k, n);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const centers = [samples[Math.floor(rnd() * n)].slice()];
    const d = new Float64Array(n).fill(Infinity);
    while (centers.length < k) {
      let sum = 0;
      const c = centers[centers.length - 1];
      for (let i = 0; i < n; i++) {
        d[i] = Math.min(d[i], dist2(samples[i], c));
        sum += d[i];
      }
      if (!sum) break;
      let t = rnd() * sum,
        j = 0;
      while (j < n - 1 && (t -= d[j]) > 0) j++;
      centers.push(samples[j].slice());
    }
    const assign = new Int32Array(n);
    for (let it = 0; it < iters; it++) {
      const acc = centers.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < n; i++) {
        let best = 0,
          bd = Infinity;
        for (let c = 0; c < centers.length; c++) {
          const dd = dist2(samples[i], centers[c]);
          if (dd < bd) (bd = dd), (best = c);
        }
        assign[i] = best;
        const a = acc[best];
        a[0] += samples[i][0];
        a[1] += samples[i][1];
        a[2] += samples[i][2];
        a[3]++;
      }
      centers.forEach((c, i) => {
        if (acc[i][3]) (c[0] = acc[i][0] / acc[i][3]), (c[1] = acc[i][1] / acc[i][3]), (c[2] = acc[i][2] / acc[i][3]);
      });
    }
    return centers;
  }

  // ---------------------------------------------------------------- tracing
  /** marching squares on a field (w x h floats, padded with 0 all round) at level 0.5 -> closed loops [[x, y], ...]
   *  in pixel coordinates (pixel centers at i + 0.5) */
  function isolines(F, w, h, level = 0.5) {
    const W = w + 2,
      H = h + 2;
    const at = (x, y) => (x < 1 || y < 1 || x > w || y > h ? 0 : F[(y - 1) * w + (x - 1)]);
    const L = level;
    // edge points: a key per cell edge
    const pt = (x0, y0, x1, y1) => {
      const a = at(x0, y0),
        b = at(x1, y1);
      const t = a === b ? 0.5 : (L - a) / (b - a);
      return [x0 + (x1 - x0) * t - 0.5, y0 + (y1 - y0) * t - 0.5];
    };
    const next = new Map(); // edge key -> {to: edge key, p: point}
    const ek = (x0, y0, x1, y1) => (x0 === x1 ? `v${x0},${Math.min(y0, y1)}` : `h${Math.min(x0, x1)},${y0}`);
    for (let y = 0; y < H - 1; y++)
      for (let x = 0; x < W - 1; x++) {
        const tl = at(x, y) > L ? 1 : 0,
          tr = at(x + 1, y) > L ? 1 : 0,
          br = at(x + 1, y + 1) > L ? 1 : 0,
          bl = at(x, y + 1) > L ? 1 : 0;
        const c = tl * 8 + tr * 4 + br * 2 + bl;
        if (c === 0 || c === 15) continue;
        const T = [x, y, x + 1, y],
          R = [x + 1, y, x + 1, y + 1],
          B = [x, y + 1, x + 1, y + 1],
          Lf = [x, y, x, y + 1];
        // segments oriented so the inside (above the level) is on the left, walking from -> to
        const segs = {
          1: [[Lf, B]],
          2: [[B, R]],
          3: [[Lf, R]],
          4: [[R, T]],
          5: [
            [Lf, T],
            [R, B],
          ],
          6: [[B, T]],
          7: [[Lf, T]],
          8: [[T, Lf]],
          9: [[T, B]],
          10: [
            [T, R],
            [B, Lf],
          ],
          11: [[T, R]],
          12: [[R, Lf]],
          13: [[R, B]],
          14: [[B, Lf]],
        }[c];
        for (const [a, b] of segs) next.set(ek(...a), { to: ek(...b), p: pt(...a) });
      }
    const loops = [];
    const used = new Set();
    for (const start of next.keys()) {
      if (used.has(start)) continue;
      const loop = [];
      let k = start;
      while (k && !used.has(k)) {
        used.add(k);
        const e = next.get(k);
        if (!e) break;
        loop.push(e.p);
        k = e.to;
      }
      if (loop.length > 2) loops.push(loop);
    }
    return loops;
  }

  // ---------------------------------------------------------------- curves
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const mul = (a, k) => [a[0] * k, a[1] * k];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const len = (a) => Math.hypot(a[0], a[1]);
  const unit = (a) => {
    const l = len(a) || 1;
    return [a[0] / l, a[1] / l];
  };
  const bez = (B, t) => {
    const u = 1 - t;
    return add(add(mul(B[0], u * u * u), mul(B[1], 3 * u * u * t)), add(mul(B[2], 3 * u * t * t), mul(B[3], t * t * t)));
  };
  const bezD1 = (B, t) => {
    const u = 1 - t;
    return add(add(mul(sub(B[1], B[0]), 3 * u * u), mul(sub(B[2], B[1]), 6 * u * t)), mul(sub(B[3], B[2]), 3 * t * t));
  };
  const bezD2 = (B, t) => add(mul(add(sub(B[2], mul(B[1], 2)), B[0]), 6 * (1 - t)), mul(add(sub(B[3], mul(B[2], 2)), B[1]), 6 * t));

  /** one cubic through points d (with u = their parameters) from end tangents t1 (out of d[0]) and t2 (into the
   *  last, pointing back), by least squares (Schneider) */
  function generate(d, u, t1, t2) {
    const p0 = d[0],
      p3 = d[d.length - 1];
    let c00 = 0,
      c01 = 0,
      c11 = 0,
      x0 = 0,
      x1 = 0;
    for (let i = 0; i < d.length; i++) {
      const t = u[i],
        v = 1 - t;
      const a1 = mul(t1, 3 * v * v * t),
        a2 = mul(t2, 3 * v * t * t);
      c00 += dot(a1, a1);
      c01 += dot(a1, a2);
      c11 += dot(a2, a2);
      const tmp = sub(d[i], add(mul(p0, v * v * v + 3 * v * v * t), mul(p3, 3 * v * t * t + t * t * t)));
      x0 += dot(a1, tmp);
      x1 += dot(a2, tmp);
    }
    const det = c00 * c11 - c01 * c01;
    let a = det ? (x0 * c11 - x1 * c01) / det : 0,
      b = det ? (c00 * x1 - c01 * x0) / det : 0;
    const seg = len(sub(p3, p0)),
      eps = 1e-6 * seg;
    if (a < eps || b < eps) a = b = seg / 3; // (degenerate: the Wu / Barsky heuristic)
    return [p0, add(p0, mul(t1, a)), add(p3, mul(t2, b)), p3];
  }
  function chordParams(d) {
    const u = [0];
    for (let i = 1; i < d.length; i++) u.push(u[i - 1] + len(sub(d[i], d[i - 1])));
    const L = u[u.length - 1] || 1;
    return u.map((x) => x / L);
  }
  function maxError(d, B, u) {
    let m = 0,
      at = Math.floor(d.length / 2);
    for (let i = 1; i < d.length - 1; i++) {
      const e = len(sub(bez(B, u[i]), d[i])) ** 2;
      if (e > m) (m = e), (at = i);
    }
    return [m, at];
  }
  function reparam(d, u, B) {
    return u.map((t, i) => {
      const q = sub(bez(B, t), d[i]),
        q1 = bezD1(B, t),
        q2 = bezD2(B, t);
      const den = dot(q1, q1) + dot(q, q2);
      return den ? Math.min(1, Math.max(0, t - dot(q, q1) / den)) : t;
    });
  }
  /** cubics fitted through d (open), within `err` px, end tangents given -> [[p0, c1, c2, p3], ...] */
  function fitCubic(d, t1, t2, err) {
    if (d.length === 2) {
      const dist = len(sub(d[1], d[0])) / 3;
      return [[d[0], add(d[0], mul(t1, dist)), add(d[1], mul(t2, dist)), d[1]]];
    }
    let u = chordParams(d);
    let B = generate(d, u, t1, t2);
    let [e, split] = maxError(d, B, u);
    const err2 = err * err;
    if (e < err2) return [B];
    if (e < err2 * 9) {
      for (let k = 0; k < 6; k++) {
        u = reparam(d, u, B);
        B = generate(d, u, t1, t2);
        [e, split] = maxError(d, B, u);
        if (e < err2) return [B];
      }
    }
    split = Math.max(1, Math.min(d.length - 2, split));
    const tc = unit(sub(d[split - 1], d[split + 1])); // the tangent at the split, pointing back
    return fitCubic(d.slice(0, split + 1), t1, tc, err).concat(fitCubic(d.slice(split), mul(tc, -1), t2, err));
  }

  /** a closed loop of points -> SVG path: corners found where the outline turns sharply (and stays sharp), the
   *  stretches between fitted with as few smooth cubics as keep within `err` px of the traced edge */
  function loopToPath(P, err = 0.6, cornerDeg = 40, passes = 4) {
    const n = P.length,
      f = (v) => Math.round(v * 100) / 100;
    if (n < 3) return "";
    // a light smoothing of the traced points (not at corners: found first, on the raw points)
    const k = Math.max(2, Math.min(4, Math.round(n / 40)));
    const turn = P.map((p, i) => {
      const a = unit(sub(p, P[(i - k + n) % n])),
        b = unit(sub(P[(i + k) % n], p));
      return (Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180) / Math.PI;
    });
    const corner = turn.map((t, i) => {
      if (t < cornerDeg) return false;
      for (let j = 1; j <= k; j++) if (turn[(i + j) % n] > t || turn[(i - j + n) % n] >= t) return false;
      return true;
    });
    // light passes (not at corners): the traced points' small steps evened out, the shape kept
    let Q = P;
    for (let pass = 0; pass < passes; pass++)
      Q = Q.map((p, i) => {
        if (corner[i] || corner[(i + 1) % n] || corner[(i - 1 + n) % n]) return P[i];
        const a = Q[(i - 1 + n) % n],
          b = Q[(i + 1) % n];
        return [(a[0] + 2 * p[0] + b[0]) / 4, (a[1] + 2 * p[1] + b[1]) / 4];
      });
    const cs = [];
    for (let i = 0; i < n; i++) if (corner[i]) cs.push(i);
    // a corner made sharp, as drawn: tracing rounds a tip off by a pixel or so (the image's own anti-aliasing);
    // the corner goes where its two edges, carried on straight, meet
    const at = (i) => P[((i % n) + n) % n];
    const meet = (p1, d1, p2, d2) => {
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      if (Math.abs(den) < 1e-6) return null;
      const t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den;
      return [p1[0] + d1[0] * t, p1[1] + d1[1] * t];
    };
    for (const i of cs) {
      const a1 = at(i - 2 * k),
        a2 = at(i - k),
        b1 = at(i + k),
        b2 = at(i + 2 * k);
      const x = meet(a2, unit(sub(a2, a1)), b1, unit(sub(b2, b1)));
      if (x && len(sub(x, P[i])) < 1.2 * k + 1) Q[i] = x;
    }
    const tangent = (i) => unit(sub(Q[(i + 2) % n], Q[(i - 2 + n) % n]));
    const run = (from, to) => {
      const pts = [];
      for (let i = from; ; i = (i + 1) % n) {
        pts.push(Q[i]);
        if (i === to && pts.length > 1) break;
      }
      return pts;
    };
    let curves = [];
    if (!cs.length) {
      // a smooth loop: two halves, the same tangent where they meet (no kink)
      const h = Math.floor(n / 2);
      const ta = tangent(0),
        tb = tangent(h);
      curves = fitCubic(run(0, h), ta, mul(tb, -1), err).concat(fitCubic(run(h, 0), tb, mul(ta, -1), err));
    } else {
      for (let c = 0; c < cs.length; c++) {
        const a = cs[c],
          b = cs[(c + 1) % cs.length];
        const pts = run(a, b === a ? (a - 1 + n) % n : b);
        if (b === a) pts.push(Q[a]);
        if (pts.length < 2) continue;
        // a straight edge between two corners stays a straight line (as drawn: a star's arm, a box's side)
        const A = pts[0],
          Bp = pts[pts.length - 1],
          ab = sub(Bp, A),
          L = len(ab);
        if (L > 1) {
          // (judged away from its ends: a tip is rounded by the image's anti-aliasing for a pixel or two)
          let dev = 0;
          for (const q of pts) {
            const skip = Math.max(3, 0.08 * L);
            if (len(sub(q, A)) < skip || len(sub(q, Bp)) < skip) continue;
            dev = Math.max(dev, Math.abs((q[0] - A[0]) * ab[1] - (q[1] - A[1]) * ab[0]) / L);
          }
          if (dev < Math.max(0.6, err)) {
            curves.push([A, null, null, Bp]);
            continue;
          }
        }
        // one-sided tangents at corners: the outline leaves and arrives in its own direction
        const m = Math.min(3, pts.length - 1);
        const t1 = unit(sub(pts[m], pts[0])),
          t2 = unit(sub(pts[pts.length - 1 - m], pts[pts.length - 1]));
        curves = curves.concat(fitCubic(pts, t1, t2, err));
      }
    }
    if (!curves.length) return "";
    let d = `M${f(curves[0][0][0])} ${f(curves[0][0][1])}`;
    for (const B of curves) {
      if (len(sub(B[3], B[0])) < 1e-9) continue;
      if (!B[1]) {
        d += `L${f(B[3][0])} ${f(B[3][1])}`;
        continue;
      }
      d += `C${f(B[1][0])} ${f(B[1][1])} ${f(B[2][0])} ${f(B[2][1])} ${f(B[3][0])} ${f(B[3][1])}`;
    }
    return d + "Z";
  }

  /** a polyline (a shared border between two colors, or a closed loop) -> segments [[p0, c1, c2, p3]] (c1 null:
   *  a straight line): corners found and kept sharp, straight runs kept straight, the rest as few smooth cubics as
   *  keep within `err`. An open polyline keeps its two ends exactly (they are where three colors meet: the
   *  neighboring borders end there too). */
  function fitPoly(P, closed, err, passes) {
    const n = P.length;
    if (n < 2) return [];
    if (!closed && n === 2) return [[P[0], null, null, P[1]]];
    const at = closed ? (i) => P[((i % n) + n) % n] : (i) => P[Math.max(0, Math.min(n - 1, i))];
    const k = closed ? Math.max(2, Math.min(4, Math.round(n / 40))) : Math.max(1, Math.min(4, Math.floor((n - 1) / 4)));
    const turn = P.map((p, i) => {
      if (!closed && (i < 1 || i > n - 2)) return 0;
      const a = unit(sub(p, at(i - k))),
        b = unit(sub(at(i + k), p));
      return (Math.acos(Math.max(-1, Math.min(1, dot(a, b)))) * 180) / Math.PI;
    });
    const corner = turn.map((t, i) => {
      if (!closed && (i === 0 || i === n - 1)) return true;
      if (t < 40) return false;
      for (let j = 1; j <= k; j++) {
        const a = closed ? (i + j) % n : i + j,
          b = closed ? (i - j + n) % n : i - j;
        if ((a < n && turn[a] > t) || (b >= 0 && turn[b] >= t)) return false;
      }
      return true;
    });
    let Q = P;
    for (let pass = 0; pass < passes; pass++)
      Q = Q.map((p, i) => {
        const prev = closed ? (i - 1 + n) % n : i - 1,
          next = closed ? (i + 1) % n : i + 1;
        if (corner[i] || prev < 0 || next >= n || corner[prev] || corner[next]) return P[i];
        return [(Q[prev][0] + 2 * p[0] + Q[next][0]) / 4, (Q[prev][1] + 2 * p[1] + Q[next][1]) / 4];
      });
    const cs = [];
    for (let i = 0; i < n; i++) if (corner[i]) cs.push(i);
    const meet = (p1, d1, p2, d2) => {
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      if (Math.abs(den) < 1e-6) return null;
      const t = ((p2[0] - p1[0]) * d2[1] - (p2[1] - p1[1]) * d2[0]) / den;
      return [p1[0] + d1[0] * t, p1[1] + d1[1] * t];
    };
    // a corner made sharp, as drawn (not a chain's own ends: they are shared)
    for (const i of cs) {
      if (!closed && (i === 0 || i === n - 1)) continue;
      if (!closed && (i - 2 * k < 0 || i + 2 * k > n - 1)) continue;
      const a1 = at(i - 2 * k),
        a2 = at(i - k),
        b1 = at(i + k),
        b2 = at(i + 2 * k);
      const x = meet(a2, unit(sub(a2, a1)), b1, unit(sub(b2, b1)));
      if (x && len(sub(x, P[i])) < 1.2 * k + 1) Q[i] = x;
    }
    const run = (from, to) => {
      const pts = [];
      for (let i = from; ; i = closed ? (i + 1) % n : i + 1) {
        pts.push(Q[i]);
        if (i === to && pts.length > 1) break;
      }
      return pts;
    };
    const piece = (pts) => {
      const A = pts[0],
        Bp = pts[pts.length - 1],
        ab = sub(Bp, A),
        L = len(ab);
      if (pts.length <= 2) return [[A, null, null, Bp]];
      if (L > 1) {
        let dev = 0;
        const skip = Math.max(2, 0.08 * L);
        for (const q of pts) {
          if (len(sub(q, A)) < skip || len(sub(q, Bp)) < skip) continue;
          dev = Math.max(dev, Math.abs((q[0] - A[0]) * ab[1] - (q[1] - A[1]) * ab[0]) / L);
        }
        if (dev < Math.max(0.45, err)) return [[A, null, null, Bp]];
      }
      const m = Math.min(3, pts.length - 1);
      return fitCubic(pts, unit(sub(pts[m], pts[0])), unit(sub(pts[pts.length - 1 - m], pts[pts.length - 1])), err);
    };
    if (closed && !cs.length) {
      const h = Math.floor(n / 2);
      const tg = (i) => unit(sub(Q[(i + 2) % n], Q[(i - 2 + n) % n]));
      const ta = tg(0),
        tb = tg(h);
      return fitCubic(run(0, h), ta, mul(tb, -1), err).concat(fitCubic(run(h, 0), tb, mul(ta, -1), err));
    }
    let out = [];
    for (let c = 0; c < cs.length - (closed ? 0 : 1); c++) {
      const a = cs[c],
        b = cs[(c + 1) % cs.length];
      const pts = run(a, b === a ? (a - 1 + n) % n : b);
      if (b === a) pts.push(Q[a]);
      if (pts.length >= 2) out = out.concat(piece(pts));
    }
    // (the ends exactly where the border's neighbours have them)
    if (!closed && out.length) {
      out[0][0] = P[0];
      out[out.length - 1][3] = P[n - 1];
    }
    return out;
  }

  /** Colors as a silkscreen separation (like Illustrator's Pathfinder > Merge): every pixel is one color, and the
   *  border between two colors is traced ONCE and used by both, so the colors meet exactly - none overlaps another,
   *  no gap opens between them. label: class per pixel (BG: nothing printed); shareOf(cls, i): how much of pixel
   *  i is that class (for the border's sub-pixel place). -> {cls: path d} */
  function planar(label, w, h, BG, shareOf, err, passes) {
    const L = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? BG : label[y * w + x]);
    const W1 = w + 1;
    // boundary edges: H(x, y) between pixel rows y-1 and y (x 0..w-1, y 0..h); V(x, y) between columns x-1 and x
    const hEdge = new Uint8Array(w * (h + 1)),
      vEdge = new Uint8Array(W1 * h);
    for (let y = 0; y <= h; y++) for (let x = 0; x < w; x++) if (L(x, y - 1) !== L(x, y)) hEdge[y * w + x] = 1;
    for (let y = 0; y < h; y++) for (let x = 0; x <= w; x++) if (L(x - 1, y) !== L(x, y)) vEdge[y * W1 + x] = 1;
    const deg = (x, y) =>
      (x > 0 && hEdge[y * w + x - 1] ? 1 : 0) + (x < w && hEdge[y * w + x] ? 1 : 0) + (y > 0 && vEdge[(y - 1) * W1 + x] ? 1 : 0) + (y < h && vEdge[y * W1 + x] ? 1 : 0);
    // an edge as walked: from corner (x, y) in direction d (0 E, 1 S, 2 W, 3 N) -> [id, x2, y2, left, right]
    const DX = [1, 0, -1, 0],
      DY = [0, 1, 0, -1];
    const step = (x, y, d) => {
      if (d === 0) return ["h", y * w + x, x + 1, y, L(x, y - 1), L(x, y)];
      if (d === 2) return ["h", y * w + x - 1, x - 1, y, L(x - 1, y), L(x - 1, y - 1)];
      if (d === 1) return ["v", y * W1 + x, x, y + 1, L(x, y), L(x - 1, y)];
      return ["v", (y - 1) * W1 + x, x, y - 1, L(x - 1, y - 1), L(x, y - 1)];
    };
    const isEdge = (x, y, d) => {
      if (d === 0) return x < w && hEdge[y * w + x];
      if (d === 2) return x > 0 && hEdge[y * w + x - 1];
      if (d === 1) return y < h && vEdge[y * W1 + x];
      return y > 0 && vEdge[(y - 1) * W1 + x];
    };
    const hSeen = new Uint8Array(hEdge.length),
      vSeen = new Uint8Array(vEdge.length);
    const seen = (t, id) => (t === "h" ? hSeen[id] : vSeen[id]);
    const mark = (t, id) => (t === "h" ? (hSeen[id] = 1) : (vSeen[id] = 1));
    // the border's place along an edge: where the two colors' shares cross, between the two pixels' centers
    const mid = (x, y, d, left, right) => {
      const mx = x + DX[d] / 2,
        my = y + DY[d] / 2;
      // left pixel center is to the left of the walking direction: (dy, -dx) in y-down... left normal = (DY, -DX)
      const nx = DY[d],
        ny = -DX[d];
      const lx = Math.floor(mx + nx * 0.5),
        ly = Math.floor(my + ny * 0.5),
        rx = Math.floor(mx - nx * 0.5),
        ry = Math.floor(my - ny * 0.5);
      const inside = (xx, yy) => xx >= 0 && yy >= 0 && xx < w && yy < h;
      const sh = (c, xx, yy) => (inside(xx, yy) ? shareOf(c, yy * w + xx) : c === BG ? 1 : 0);
      const ta = (() => {
        const p = sh(left, lx, ly),
          q = sh(left, rx, ry);
        return p - q > 0.02 ? (p - 0.5) / (p - q) : 0.5;
      })();
      const tb2 = (() => {
        const p = sh(right, lx, ly),
          q = sh(right, rx, ry);
        return q - p > 0.02 ? (0.5 - p) / (q - p) : 0.5;
      })();
      const t = Math.max(0.05, Math.min(0.95, (ta + tb2) / 2));
      // from the left center (mx + n/2) toward the right center (mx - n/2)
      return [mx + nx * (0.5 - t), my + ny * (0.5 - t)];
    };
    const chains = [];
    const walk = (x0, y0, d0, closedWalk) => {
      let x = x0,
        y = y0,
        d = d0;
      const pts = [[x0, y0]];
      let left = null,
        right = null,
        lastD = d0;
      for (let guard = 0; guard < 1e8; guard++) {
        const [t, id, x2, y2, l, r] = step(x, y, d);
        if (seen(t, id)) break;
        mark(t, id);
        if (left === null) (left = l), (right = r);
        pts.push(mid(x, y, d, l, r));
        x = x2;
        y = y2;
        lastD = d;
        if (x === x0 && y === y0 && closedWalk) break;
        const dg = deg(x, y);
        if (dg !== 2 && !closedWalk) break;
        if (dg !== 2 && closedWalk) break;
        // the other edge at this corner (not back the way it came)
        let nd = -1;
        for (const dd of [d, (d + 1) % 4, (d + 3) % 4]) if (isEdge(x, y, dd)) nd = dd;
        if (nd < 0) break;
        d = nd;
      }
      pts.push([x, y]);
      chains.push({ pts, left, right, x0, y0, x1: x, y1: y, d0, d1: lastD, closed: closedWalk && x === x0 && y === y0 });
    };
    // chains from every junction (3 or 4 borders meet), then the loops that touch none
    for (let y = 0; y <= h; y++)
      for (let x = 0; x <= w; x++) {
        const dg = deg(x, y);
        if (dg < 3) continue;
        for (let d = 0; d < 4; d++) {
          if (!isEdge(x, y, d)) continue;
          const [t, id] = step(x, y, d);
          if (!seen(t, id)) walk(x, y, d, false);
        }
      }
    for (let y = 0; y <= h; y++)
      for (let x = 0; x < w; x++) if (hEdge[y * w + x] && !hSeen[y * w + x]) walk(x, y, 0, true);
    for (let y = 0; y < h; y++)
      for (let x = 0; x <= w; x++) if (vEdge[y * W1 + x] && !vSeen[y * W1 + x]) walk(x, y, 1, true);
    // each border fitted once
    chains.forEach((c) => {
      if (c.closed) {
        const P = c.pts.slice(1, -1); // (the refined points round the loop)
        c.segs = P.length >= 3 ? fitPoly(P, true, err, passes) : [];
      } else c.segs = fitPoly(c.pts, false, err, passes);
    });
    // each color's outline: its borders, walked with the color on the left (holes come out the other way round:
    // nonzero fills it right), taking the sharpest left turn where a corner has two (pixels touching only at a
    // corner stay apart)
    const out = {};
    const uses = new Map(); // "x,y,cls" -> [{chain, rev}]
    const add = (k, u) => (uses.has(k) ? uses.get(k).push(u) : uses.set(k, [u]));
    const byCls = new Map();
    chains.forEach((c, i) => {
      for (const [cls, rev] of [
        [c.left, false],
        [c.right, true],
      ]) {
        if (cls === BG || cls === null) continue;
        if (!byCls.has(cls)) byCls.set(cls, []);
        if (c.closed) byCls.get(cls).push({ c, rev, loop: true });
        else {
          const u = { c, rev, i };
          add(rev ? `${c.x1},${c.y1},${cls}` : `${c.x0},${c.y0},${cls}`, u);
          byCls.get(cls).push(u);
        }
      }
    });
    const f = (v) => Math.round(v * 100) / 100;
    const segsOf = (u) =>
      u.rev ? u.c.segs.slice().reverse().map((B) => [B[3], B[2], B[1], B[0]]) : u.c.segs;
    const toD = (segs) => {
      if (!segs.length) return "";
      let d = `M${f(segs[0][0][0])} ${f(segs[0][0][1])}`;
      for (const B of segs) d += B[1] ? `C${f(B[1][0])} ${f(B[1][1])} ${f(B[2][0])} ${f(B[2][1])} ${f(B[3][0])} ${f(B[3][1])}` : `L${f(B[3][0])} ${f(B[3][1])}`;
      return d + "Z";
    };
    const endDir = (u) => (u.rev ? (u.c.d0 + 2) % 4 : u.c.d1); // heading when arriving at its end
    const startDir = (u) => (u.rev ? (u.c.d1 + 2) % 4 : u.c.d0);
    byCls.forEach((list, cls) => {
      let d = "";
      const done = new Set();
      for (const u of list) {
        if (u.loop) {
          d += toD(segsOf(u));
          continue;
        }
        if (done.has(u)) continue;
        let segs = [],
          cur = u;
        for (let guard = 0; guard < 1e6 && cur && !done.has(cur); guard++) {
          done.add(cur);
          segs = segs.concat(segsOf(cur));
          const ex = cur.rev ? cur.c.x0 : cur.c.x1,
            ey = cur.rev ? cur.c.y0 : cur.c.y1;
          const cand = (uses.get(`${ex},${ey},${cls}`) || []).filter((v) => !done.has(v) || v === u);
          if (!cand.length) break;
          // sharpest left turn (y down: heading d, left is d + 3)
          const din = endDir(cur);
          const rank = (v) => ({ 3: 0, 0: 1, 1: 2, 2: 3 })[(startDir(v) - din + 4) % 4];
          cand.sort((a, b) => rank(a) - rank(b));
          if (cand[0] === u) break;
          cur = cand[0];
        }
        d += toD(segs);
      }
      out[cls] = d;
    });
    return out;
  }

  const area = (loop) => {
    let s = 0;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) s += loop[j][0] * loop[i][1] - loop[i][0] * loop[j][1];
    return s / 2;
  };
  const inside = (loop, x, y) => {
    let c = false;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const a = loop[i],
        b = loop[j];
      if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1] || 1e-9) + a[0]) c = !c;
    }
    return c;
  };

  /** a field (w x h, 0..1: how much of each pixel is this color) -> one SVG path along its `level` line: outlines
   *  and holes, wound so nonzero fills it right */
  function traceField(F, w, h, { err = 0.6, minArea = 6, level = 0.5, passes = 4 } = {}) {
    let loops = isolines(F, w, h, level).filter((l) => l.length >= 3 && Math.abs(area(l)) >= minArea);
    loops = loops.map((l) => {
      const depth = loops.filter((o) => o !== l && Math.abs(area(o)) > Math.abs(area(l)) && inside(o, l[0][0], l[0][1])).length;
      const want = depth % 2 === 0 ? 1 : -1;
      return Math.sign(area(l)) === want ? l : l.slice().reverse();
    });
    return loops.map((l) => loopToPath(l, err, 40, passes)).join("");
  }

  // ---------------------------------------------------------------- the whole logo
  /** draw an image (HTMLImageElement / ImageBitmap / canvas) between minSize and maxSize px (a small logo drawn
   *  larger, smoothly: more points to trace its curves on) -> {data, w, h} */
  /** the size a picture is traced at: its own, a small one drawn larger (more points on its curves), a huge one
   *  smaller (time) -> {w, h, k} */
  function workSize(iw, ih, minSize = 700, maxSize = 2000) {
    const k = Math.min(maxSize / Math.max(iw, ih), Math.max(1, minSize / Math.max(iw, ih)));
    return { w: Math.max(1, Math.round(iw * k)), h: Math.max(1, Math.round(ih * k)), k };
  }

  function pixels(image, minSize, maxSize) {
    const iw = image.naturalWidth || image.width,
      ih = image.naturalHeight || image.height;
    const k = Math.min(maxSize / Math.max(iw, ih), Math.max(1, minSize / Math.max(iw, ih)));
    const w = Math.max(1, Math.round(iw * k)),
      h = Math.max(1, Math.round(ih * k));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(image, 0, 0, w, h);
    return { data: g.getImageData(0, 0, w, h).data, w, h, k };
  }

  /** how speckled the flat areas are: the median, over flat-looking pixels, of how far a pixel's brightness is
   *  from its neighbours' (0: clean art; JPEG: 1 and up) */
  function noiseOf(data, w, h) {
    // the share (%) of pixels, away from strong edges, whose brightness bumps away from its neighbours' (a smooth
    // anti-aliased ramp doesn't; JPEG speckle does)
    const Y = (i) => 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
    const step = Math.max(1, Math.floor((w * h) / 60000));
    let bumpy = 0,
      seen = 0;
    for (let i = w + 1; i < w * h - w - 1; i += step) {
      if (data[4 * i + 3] < 250) continue;
      const y = Y(i),
        nb = [Y(i - 1), Y(i + 1), Y(i - w), Y(i + w)];
      if (Math.max(...nb, y) - Math.min(...nb, y) > 10) continue;
      seen++;
      if (Math.abs(y - (nb[0] + nb[1] + nb[2] + nb[3]) / 4) > 0.8) bumpy++;
    }
    return seen ? (100 * bumpy) / seen : 0;
  }

  /** a median filter (separable: along rows, then columns), RGB, in place */
  function median(data, w, h, r) {
    const tmp = new Uint8ClampedArray(data.length);
    const win = new Array(2 * r + 1);
    const pass = (src, dst, horizontal) => {
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          dst[4 * i + 3] = src[4 * i + 3];
          for (let ch = 0; ch < 3; ch++) {
            let m = 0;
            for (let k = -r; k <= r; k++) {
              const xx = horizontal ? Math.min(w - 1, Math.max(0, x + k)) : x,
                yy = horizontal ? y : Math.min(h - 1, Math.max(0, y + k));
              win[m++] = src[4 * (yy * w + xx) + ch];
            }
            for (let a = 1; a < m; a++) {
              const v = win[a];
              let b = a - 1;
              while (b >= 0 && win[b] > v) (win[b + 1] = win[b]), b--;
              win[b + 1] = v;
            }
            dst[4 * i + ch] = win[r];
          }
        }
    };
    pass(data, tmp, true);
    pass(tmp, data, false);
  }

  /** the background: what the customer erased (mask), else (removeBackground, no fixed palette) the border's main
   *  color flooded in from the edges while it stays close -> { isBg (1 per background pixel), bg (Lab), bgRgb } */
  function backgroundOf(data, alpha, lab, w, h, { mask = null, removeBackground = true, pal = null, tolerance = 20 } = {}) {
    const n = w * h;
    let bg = null,
      bgRgb = null;
    const isBg = new Uint8Array(n);
    if (mask) {
      // the customer chose what's background (the eraser): exactly that, its color known for the edges' sake
      const acc = [0, 0, 0];
      let m = 0;
      for (let i = 0; i < n; i++)
        if (mask[i]) {
          isBg[i] = 1;
          if (alpha[i] > 0.5) {
            acc[0] += data[4 * i];
            acc[1] += data[4 * i + 1];
            acc[2] += data[4 * i + 2];
            m++;
          }
        }
      if (m) {
        bgRgb = acc.map((v) => v / m);
        bg = rgb2lab(...bgRgb);
      }
    } else if (removeBackground && !pal) {
      const border = [];
      for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
      for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
      const sb = border.filter((i) => alpha[i] > 0.5);
      if (sb.length > border.length * 0.5) {
        const bl = kmeans(
          sb.filter((_, k) => k % 3 === 0).map((i) => lab[i]),
          2,
          8,
        );
        const tol2 = tolerance * tolerance;
        const count = bl.map((c) => sb.filter((i) => dist2(lab[i], c) < tol2).length);
        bg = bl[count.indexOf(Math.max(...count))];
        const stack = sb.filter((i) => dist2(lab[i], bg) < tol2);
        stack.forEach((i) => (isBg[i] = 1));
        while (stack.length) {
          const i = stack.pop(),
            x = i % w,
            y = (i / w) | 0;
          for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
            if (j >= 0 && !isBg[j] && alpha[j] > 0.5 && dist2(lab[j], bg) < tol2) {
              isBg[j] = 1;
              stack.push(j);
            }
        }
        const acc = [0, 0, 0];
        let m = 0;
        for (let i = 0; i < n; i++)
          if (isBg[i]) {
            acc[0] += data[4 * i];
            acc[1] += data[4 * i + 1];
            acc[2] += data[4 * i + 2];
            m++;
          }
        bgRgb = acc.map((v) => v / Math.max(1, m));
      }
    }
    return { isBg, bg, bgRgb };
  }

  /** opts: colors (how many), smooth (0 exact .. 3 smoother: how far a curve may stray from the traced edge),
   *  removeBackground, minSize / maxSize (px traced), tolerance (background, Lab) */
  function trace(image, opts = {}) {
    const { colors = 4, removeBackground = true, minSize = 700, maxSize = 2000, tolerance = 20 } = opts;
    const px0 = pixels(image, minSize, maxSize);
    const { data, w, h } = px0;
    const up = opts.scale || px0.k; // (the source's pixels per traced pixel: an edited copy is already drawn to size)
    const mask = opts.mask && opts.mask.length === w * h ? opts.mask : null; // erased by the customer (1)
    const pal = opts.palette && opts.palette.length ? opts.palette : null; // a vector file's own colors
    const n = w * h;
    // a JPEG (or a screenshot of one): its blocks and ringing make every flat color speckled and every edge ragged.
    // Found by its noise in the flat areas; then evened out with a median (edges kept, specks gone) before anything
    // is traced. A clean PNG is left exactly as it is (its hairlines kept)
    const noise = opts.denoise === undefined ? noiseOf(data, w, h) : opts.denoise ? 9 : 0;
    if (noise > 1.5) median(data, w, h, Math.max(1, Math.round(up * 0.8)));
    const alpha = new Float32Array(n);
    const lab = new Array(n);
    for (let i = 0; i < n; i++) {
      alpha[i] = data[4 * i + 3] / 255;
      if (alpha[i] > 0.02) lab[i] = rgb2lab(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
    }
    const { isBg, bg, bgRgb } = backgroundOf(data, alpha, lab, w, h, { mask, removeBackground, pal, tolerance });
    // the colors: k-means on a sample of the logo's own pixels (clearly inside a color: not edge blends)
    const idx = [];
    for (let i = 0; i < n; i++) if (alpha[i] > 0.9 && !isBg[i]) idx.push(i);
    if (!idx.length) return { w, h, layers: [], background: bgRgb ? rgb2hex(bgRgb) : null };
    const step = Math.max(1, Math.floor(idx.length / 30000));
    const sample = [];
    for (let k = 0; k < idx.length; k += step) sample.push(lab[idx[k]]);
    // more clusters than asked, then cleaned like a designer would: blends (the in-between colors anti-aliasing and
    // JPEG ringing leave along edges: thin, lying between two real colors) dropped, near-identical colors merged,
    // then the smallest folded into their nearest until `colors` are left
    // colors: a number, or "auto" (as many as the logo really has, up to 8: found below)
    const auto = !(Number(colors) > 0);
    const want = auto ? 8 : Math.max(1, Math.min(12, Number(colors)));
    const minSolid = Math.max(12, Math.round(3 * up * up)); // a few of the source's own pixels, solid
    const IR = Math.max(2, Math.round(up * 1.2)); // (how far "inside" reaches)
    let cl;
    if (pal) {
      // a vector file drawn as a picture: its colors are known exactly, nothing to find
      cl = pal.map((c) => {
        const rgb = hex2rgb(c.hex);
        return { lab: rgb2lab(...rgb), rgb, key: c.key };
      });
    } else {
    cl = kmeans(sample, auto ? 14 : Math.min(16, want + 4)).map((c) => ({ lab: c }));
    const labelOf = (i, list) => {
      let best = 0,
        bd = Infinity;
      for (let c = 0; c < list.length; c++) {
        const dd = dist2(lab[i], list[c].lab);
        if (dd < bd) (bd = dd), (best = c);
      }
      return best;
    };
    const tally = (list) => {
      const own = new Int16Array(n).fill(-1);
      for (const i of idx) own[i] = labelOf(i, list);
      list.forEach((c) => ((c.m = 0), (c.inner = 0), (c.sum = [0, 0, 0]), (c.sumIn = [0, 0, 0])));
      for (const i of idx) {
        const c = list[own[i]],
          x = i % w,
          y = (i / w) | 0;
        c.m++;
        c.sum[0] += data[4 * i];
        c.sum[1] += data[4 * i + 1];
        c.sum[2] += data[4 * i + 2];
        // inside the color (a source pixel or so all round the same): solid area, not an edge blend (a band along
        // an edge is a source pixel or two wide, however large the image is drawn)
        let inner = x >= IR && y >= IR && x < w - IR && y < h - IR;
        for (let d = 1; inner && d <= IR; d++)
          inner = own[i - d] === own[i] && own[i + d] === own[i] && own[i - d * w] === own[i] && own[i + d * w] === own[i];
        if (inner) {
          c.inner++;
          c.sumIn[0] += data[4 * i];
          c.sumIn[1] += data[4 * i + 1];
          c.sumIn[2] += data[4 * i + 2];
        }
      }
      // a color is what its solid inside is (not pulled toward its edge blends): the true black of a pupil
      list.forEach(
        (c) => (c.rgb = c.inner ? c.sumIn.map((v) => v / c.inner) : c.m ? c.sum.map((v) => v / c.m) : [0, 0, 0]),
      );
      const out = list.filter((c) => c.m > 0);
      out.own = own;
      return out;
    };
    // small details (a mascot's eyes, a dot): too few pixels for the sample to seed a cluster, so look at every
    // pixel: those far from all the colors found so far, and solid (their neighbours alike), become colors too
    for (let round = 0; round < 3; round++) {
      const far = [];
      for (const i of idx) {
        let bd = Infinity;
        for (const c of cl) bd = Math.min(bd, dist2(lab[i], c.lab));
        if (bd < 15 * 15) continue;
        const x = i % w,
          y = (i / w) | 0;
        if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) continue;
        let alike = true;
        for (const j of [i - 1, i + 1, i - w, i + w]) if (!lab[j] || dist2(lab[j], lab[i]) > 6 * 6) alike = false;
        if (alike) far.push(lab[i]);
      }
      if (far.length < minSolid) break;
      const extra = kmeans(far, Math.min(4, Math.ceil(far.length / minSolid)));
      const support = extra.map((c) => far.filter((f) => dist2(f, c) < 12 * 12).length);
      const add = extra.filter((c, k) => support[k] >= minSolid);
      if (!add.length) break;
      cl = cl.concat(add.map((c) => ({ lab: c })));
    }
    cl = tally(cl);
    // blends: mostly edge, and its color between two others'
    // (the background counts as a color here: a logo's edge on it blends into it)
    const bgC = bgRgb ? { lab: bg, inner: Infinity } : null;
    // (a blend with the background may look more solid: JPEG fills a letter's counter and its fringe with it)
    const isBlend = (c, list) => {
      if (c.inner > c.m * (bgC ? 0.5 : 0.35)) return false;
      const with_ = bgC ? list.concat([bgC]) : list;
      for (const a of with_)
        for (const b of with_) {
          if (a === c || b === c || a === b || a.inner < c.inner || b.inner < c.inner) continue;
          if (c.inner > c.m * 0.35 && a !== bgC && b !== bgC) continue;
          const ab = sub3(b.lab, a.lab),
            L2 = dot3(ab, ab);
          if (!L2) continue;
          const t = dot3(sub3(c.lab, a.lab), ab) / L2;
          if (t < 0.1 || t > 0.9) continue;
          const r = Math.sqrt(dist2(c.lab, [a.lab[0] + ab[0] * t, a.lab[1] + ab[1] * t, a.lab[2] + ab[2] * t]));
          if (r < 14) return true;
        }
      return false;
    };
    const dropBlends = () => {
      for (let guard = 0; guard < 8; guard++) {
        const blend = cl.find((c) => isBlend(c, cl));
        if (!blend || cl.length <= 1) break;
        cl = tally(cl.filter((c) => c !== blend));
      }
    };
    dropBlends();
    // near-identical colors (ΔE under 8) merged; then the least solid folded into its nearest, down to `want`
    // two shades of one color, as JPEG leaves them, are mixed in among each other (they touch all over); two
    // colors a designer put side by side only meet along a clean border: shades merge, neighbours don't
    const contact = (list, a, b) => {
      const own = list.own,
        ia = list.indexOf(a),
        ib = list.indexOf(b);
      let k = 0;
      for (const i of idx) {
        if (own[i] !== ia) continue;
        const x = i % w;
        if ((x < w - 1 && own[i + 1] === ib) || (x > 0 && own[i - 1] === ib) || own[i + w] === ib || own[i - w] === ib) k++;
      }
      return k / Math.min(a.m, b.m);
    };
    const merge = (list) => {
      for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
          const dE = Math.sqrt(dist2(list[i].lab, list[j].lab));
          // (shades only come from a noisy image: in clean art two close colors are two colors - a white and a
          // cream drawn in among each other stay two)
          if (dE < 8 || (auto && noise > 1.5 && dE < 18 && contact(list, list[i], list[j]) > 0.2)) {
            const a = list[i],
              b = list[j];
            a.lab = a.lab.map((v, k) => (v * a.m + b.lab[k] * b.m) / (a.m + b.m));
            return tally(list.filter((c) => c !== b));
          }
        }
      return null;
    };
    for (let m = merge(cl); m; m = merge(cl)) cl = m;
    // auto: a color counts when it is a real area of the logo (solid inside, not a sliver along edges, not a
    // shade of a texture or gradient); the rest fold into their nearest
    if (auto)
      for (let guard = 0; guard < 16 && cl.length > 1; guard++) {
        const total = cl.reduce((t, c) => t + c.m, 0);
        const weak = cl
          .filter((c) => c.inner < minSolid || c.inner < c.m * 0.2 || c.m < total * 0.0002)
          .sort((a, b) => a.inner / a.m - b.inner / b.m)[0];
        if (!weak) break;
        cl = tally(cl.filter((c) => c !== weak));
      }
    if (auto) dropBlends(); // (merging can gather a blend's pieces into one color: checked again)
    // still too many: the two most alike merge (as a designer would: two greens become one green), never a
    // small but distinct detail dropped for being small
    while (cl.length > want) {
      let bi = 0,
        bj = 1,
        bd = Infinity;
      for (let i = 0; i < cl.length; i++)
        for (let j = i + 1; j < cl.length; j++) {
          const d = dist2(cl[i].lab, cl[j].lab);
          if (d < bd) (bd = d), (bi = i), (bj = j);
        }
      const [keep, drop] = cl[bi].inner >= cl[bj].inner ? [cl[bi], cl[bj]] : [cl[bj], cl[bi]];
      cl = tally(cl.filter((c) => c !== drop));
      void keep;
    }
    }
    const centers = cl.map((c) => c.lab);
    const RGB = cl.map((c) => c.rgb);
    const K = centers.length,
      BG = K; // the background is class K (transparent: nothing printed)
    if (bgRgb) RGB.push(bgRgb);
    // edges are judged on brightness first, color second (Y'CbCr, chroma at 0.4): JPEG keeps brightness sharp but
    // smears color over a few pixels, so an edge found by its brightness falls where it was drawn. (A linear
    // change of sRGB: an anti-aliased blend of two colors still lies on the line between them)
    const W = (r, g, b) => {
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      return [Y, 0.564 * (b - Y), 0.713 * (r - Y)];
    };
    const CH = 0.16; // (chroma's weight, squared)
    const distW = (p, q) => (p[0] - q[0]) ** 2 + CH * ((p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2);
    /** a pixel as a blend of colors A and B: [t (0: A .. 1: B), how far off that line, how far apart A and B].
     *  Two colors of different brightness: judged on brightness (chroma down-weighted); two of about the same
     *  brightness (gray on a light blue): on their color, all there is to tell them apart */
    const seg = (px, A, B) => {
      const c = Math.abs(B[0] - A[0]) > 40 ? CH : 1;
      const ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]],
        ap = [px[0] - A[0], px[1] - A[1], px[2] - A[2]];
      const L2 = ab[0] ** 2 + c * (ab[1] ** 2 + ab[2] ** 2);
      if (!L2) return [0, Infinity, 0];
      const t = (ap[0] * ab[0] + c * (ap[1] * ab[1] + ap[2] * ab[2])) / L2;
      const r = (ap[0] - ab[0] * t) ** 2 + c * ((ap[1] - ab[1] * t) ** 2 + (ap[2] - ab[2] * t) ** 2);
      return [t, r * (CH / c), L2 * (CH / c)]; // (in the distW scale, comparable to distances)
    };
    const YC = RGB.map((c) => W(...c));
    const bgYC = bgRgb ? W(...bgRgb) : null;
    // 1. each pixel's color (hard label): its nearest class. The background only next to the background itself
    //    (a white box inside a logo on white stays a white shape)
    const classes = bgRgb ? K + 1 : K;
    const nearBg = new Uint8Array(n);
    if (bgRgb)
      for (let i = 0; i < n; i++)
        if (isBg[i] || alpha[i] <= 0.02) {
          const x = i % w,
            y = (i / w) | 0;
          for (let dy = -2; dy <= 2; dy++)
            for (let dx = -2; dx <= 2; dx++) {
              const xx = x + dx,
                yy = y + dy;
              if (xx >= 0 && yy >= 0 && xx < w && yy < h) nearBg[yy * w + xx] = 1;
            }
        }
    // the flood is only sure well away from the logo: along its edge (a band a source pixel or two wide) a
    // background-ish pixel may be the logo's edge (JPEG smears a gray ear into a light blue background), so there
    // every pixel is judged like the rest: background or the logo's color, whichever it is nearer
    if (bgRgb && !mask) {
      const R = Math.max(2, Math.ceil(up * 1.2));
      const band = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (isBg[i] || alpha[i] <= 0.5) continue;
        const x = i % w,
          y = (i / w) | 0;
        for (let dy = -R; dy <= R; dy++)
          for (let dx = -R; dx <= R; dx++) {
            const xx = x + dx,
              yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h && isBg[yy * w + xx]) band[yy * w + xx] = 1;
          }
      }
      for (let i = 0; i < n; i++) if (band[i]) (isBg[i] = 0), (nearBg[i] = 1);
    }
    const paleC = centers.map((c) => !!bg && dist2(c, bg) < tolerance * tolerance);
    const label = new Int16Array(n).fill(BG);
    for (let i = 0; i < n; i++) {
      if (alpha[i] <= 0.02 || isBg[i]) continue;
      const px = W(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
      let best = 0,
        bd = Infinity;
      for (let c = 0; c < classes; c++) {
        if (c === BG && !nearBg[i]) continue;
        const dd = distW(px, YC[c]);
        if (dd < bd) (bd = dd), (best = c);
      }
      // by the background, a pale pixel is most often the logo's edge fading into it (light orange round orange
      // letters on white), not a pale color of the logo's own: it goes to whichever of the two it is more of
      if (nearBg[i])
        for (let c = 0; c < K; c++) {
          const [t, r, L2] = seg(px, bgYC, YC[c]);
          if (L2 < 30 * 30) continue; // (a color close to the background's: no telling the two apart)
          if (t <= 0 || t >= 1) continue;
          if (r * 4 < bd) (bd = r * 4), (best = t >= 0.5 ? c : BG);
        }
      // a pale color the same as the background's, right by the background: the background (a white muzzle
      // stays white where the logo closes it in; along the logo's outside edge it's the background showing)
      if (nearBg[i] && best !== BG && paleC[best]) best = BG;
      label[i] = best;
    }
    // 1b. fringes: where two colors meet, the blend between them can land nearer a third color (navy meeting
    //     orange makes a dull red): a thin, not-solid pixel that lies on the line between two colors next to it
    //     goes to whichever of the two it is more of, so no sliver of a third color runs along the edge
    {
      const fixed = label.slice();
      for (let i = 0; i < n; i++) {
        const c = label[i];
        if (c === BG) continue;
        const x = i % w,
          y = (i / w) | 0;
        if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) continue;
        let same = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (label[i + dy * w + dx] === c) same++;
        if (same >= 7) continue; // (solid: its own color)
        const near = new Set();
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            const l = label[i + dy * w + dx];
            if (l !== c && (l !== BG || bgRgb)) near.add(l);
          }
        if (near.size < 2) continue;
        const px = W(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
        let bd = distW(px, YC[c]),
          to = c;
        const L = [...near];
        for (let p = 0; p < L.length; p++)
          for (let q = p + 1; q < L.length; q++) {
            const [t, r0, L2] = seg(px, YC[L[p]], YC[L[q]]);
            if (L2 < 25 * 25) continue;
            if (t <= 0.05 || t >= 0.95) continue;
            const r = r0 * 3;
            if (r < bd) (bd = r), (to = t < 0.5 ? L[p] : L[q]);
          }
        fixed[i] = to;
      }
      label.set(fixed);
    }
    // 2. specks: a patch of one color smaller than `speck` pixels becomes the color round it
    const speck = Math.max(6, Math.round(4 * up * up)); // (noise: a couple of the source's pixels; an eye is kept)
    const seen = new Uint8Array(n);
    // (a speck of background inside the logo - a pin-hole a color left - is filled in too; the background
    //  proper, flooded in from the edges or transparent, is not)
    // (transparent counts as the background where it reaches the image's edge - a pin-hole of see-through left
    //  inside the art is a gap, filled; a big opening, like a letter's counter, is kept)
    const open = new Uint8Array(n);
    {
      const st = [];
      for (let x = 0; x < w; x++) for (const i of [x, (h - 1) * w + x]) if (alpha[i] <= 0.02 && !open[i]) (open[i] = 1), st.push(i);
      for (let y = 0; y < h; y++) for (const i of [y * w, y * w + w - 1]) if (alpha[i] <= 0.02 && !open[i]) (open[i] = 1), st.push(i);
      while (st.length) {
        const i = st.pop(),
          x = i % w,
          y = (i / w) | 0;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
          if (j >= 0 && !open[j] && (alpha[j] <= 0.02 || isBg[j])) (open[j] = 1), st.push(j);
      }
    }
    const realBg = (i) => isBg[i] || open[i];
    for (let i0 = 0; i0 < n; i0++) {
      if (seen[i0] || (label[i0] === BG && realBg(i0))) continue;
      const l = label[i0],
        members = [i0],
        around = new Map();
      let anchored = false;
      seen[i0] = 1;
      for (let k = 0; k < members.length; k++) {
        const i = members[k],
          x = i % w,
          y = (i / w) | 0;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
          if (j < 0) continue;
          if (label[j] === l) {
            if (l === BG && realBg(j)) anchored = true;
            else if (!seen[j]) {
              seen[j] = 1;
              members.push(j);
            }
          } else around.set(label[j], (around.get(label[j]) || 0) + 1);
        }
      }
      // (a pin-hole of see-through inside the art - a gap the drawing left - up to a few hundredths of an inch)
      const most = l === BG ? Math.max(speck, Math.round(n * 0.00006)) : speck;
      if (members.length <= most && around.size && !anchored) {
        let to = BG,
          bc = -1;
        around.forEach((c, k) => c > bc && ((bc = c), (to = k)));
        members.forEach((i) => (label[i] = to));
      }
    }
    // 3. sub-pixel edges: a pixel next to another color is a blend of the two (as the image's anti-aliasing mixed
    //    them): how far it lies from its own color toward that neighbour's. An edge then falls between pixels
    //    exactly where the image has it, smooth and accurate
    const ca = label.slice(),
      cb = label.slice(),
      tb = new Float32Array(n);
    const alphaPart = new Float32Array(n); // a see-through edge pixel's coverage (0: solid)
    for (let i = 0; i < n; i++) {
      if (alpha[i] > 0.02 && alpha[i] < 0.98 && !isBg[i]) alphaPart[i] = alpha[i]; // a transparent logo's edge
      const a = label[i];
      if (a === BG && (!bgRgb || alpha[i] <= 0.02)) continue; // (a background pixel by an edge: partly that color)
      const x = i % w,
        y = (i / w) | 0;
      const px = W(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
      let bestB = -1,
        bestR = Infinity,
        bestT = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx,
            yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const b = label[yy * w + xx];
          if (b === a || b === bestB || (b === BG && !bgRgb)) continue;
          const [t0, r0, L2] = seg(px, YC[a], YC[b]);
          if (!L2) continue;
          const t = Math.max(0, Math.min(1, t0));
          const r = r0 + (t - t0) ** 2 * L2; // (past either end: its distance to that end)
          if (r < bestR) (bestR = r), (bestB = b), (bestT = t);
        }
      if (bestB >= 0) {
        cb[i] = bestB;
        tb[i] = Math.min(0.5, bestT); // (it is still mostly its own color: that's why it has its label)
      }
    }
    // a class's share of each pixel
    const field = (c) => {
      const F = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (alpha[i] <= 0.02) continue;
        const v = (ca[i] === c ? 1 - tb[i] : 0) + (cb[i] === c ? tb[i] : 0);
        F[i] = v * (alphaPart[i] || 1);
      }
      return F;
    };
    const share = new Array(K).fill(0);
    for (let i = 0; i < n; i++) if (label[i] !== BG) share[label[i]]++;
    const total = share.reduce((s, x) => s + x, 0) || 1;
    const order = share
      .map((m, c) => ({ c, m }))
      .filter((s) => s.m >= Math.max(20, minSolid)) // (an eye counts: kept by its size in pixels, not its share)
      .sort((a, b) => b.m - a.m);
    // "Exact": the curves keep to the image's own edge (a fraction of one of its pixels)
    const err = 0.3 * Math.max(1, up);
    const passes = Math.round(2 * Math.max(1, up));
    // a color too small to keep goes to the nearest kept one (every pixel stays some color: no hole)
    const kept = new Set(order.map((s) => s.c));
    if (kept.size < K)
      for (let i = 0; i < n; i++) {
        const c = label[i];
        if (c === BG || kept.has(c)) continue;
        let best = BG,
          bd = Infinity;
        for (const kc of kept) {
          const dd = dist2(RGB[c], RGB[kc]);
          if (dd < bd) (bd = dd), (best = kc);
        }
        label[i] = best;
        if (ca[i] === c) ca[i] = best;
        if (cb[i] === c) cb[i] = best;
      }
    // a class's share of a pixel (with a see-through edge's coverage); the background's is the rest
    const shareOf = (c, i) => {
      if (alpha[i] <= 0.02) return c === BG ? 1 : 0;
      const ap = alphaPart[i] || 1;
      if (c === BG) {
        const ink = ((ca[i] !== BG ? 1 - tb[i] : 0) + (cb[i] !== BG ? tb[i] : 0)) * ap;
        return 1 - ink;
      }
      return ((ca[i] === c ? 1 - tb[i] : 0) + (cb[i] === c ? tb[i] : 0)) * ap;
    };
    // the colors as a separation: each pixel one color, each border between two traced once and shared
    const paths = planar(label, w, h, BG, shareOf, err, passes);
    const layers = order.map((s, k) => ({
      key: cl[s.c] && cl[s.c].key ? cl[s.c].key : `c${k}`,
      hex: rgb2hex(RGB[s.c]),
      rgb: RGB[s.c].map(Math.round),
      share: Math.round((s.m / total) * 1000) / 1000,
      d: paths[s.c] || "",
    }));
    const out = layers.filter((l) => l.d);
    return cropToArt(out, w, h, bgRgb, opts.crop !== false);
  }
  /** the result, cropped to the art's own box: what was left out (the background, transparent margins) doesn't count
   *  toward its size, so a logo sized 4 in wide is 4 in of ink */
  function cropToArt(out, w, h, bgRgb, crop = true) {
    const background = bgRgb ? rgb2hex(bgRgb) : null;
    if (crop && out.length) {
      const b = pathBox(out.map((l) => l.d).join(""));
      if (b && b[2] > b[0] && b[3] > b[1]) {
        const shift = (d) => {
          let k = 0;
          return d.replace(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g, (v) => String(Math.round((+v - (k++ % 2 ? b[1] : b[0])) * 100) / 100));
        };
        out.forEach((l) => (l.d = shift(l.d)));
        return { w: Math.round((b[2] - b[0]) * 100) / 100, h: Math.round((b[3] - b[1]) * 100) / 100, crop: [b[0], b[1]], layers: out, background };
      }
    }
    return { w, h, crop: [0, 0], layers: out, background };
  }
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

  /** the exact box of a path (absolute M / L / C / Z): end points, and each cubic's turning points */
  function pathBox(d) {
    const nums = (d.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?|[MLCZ]/g) || []);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const put = (x, y) => {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    };
    let cmd = null, cur = [0, 0];
    for (let i = 0; i < nums.length; ) {
      const t = nums[i];
      if (/[MLCZ]/.test(t)) {
        cmd = t;
        i++;
        continue;
      }
      if (cmd === "C") {
        const q = nums.slice(i, i + 6).map(Number);
        i += 6;
        const P = [cur, [q[0], q[1]], [q[2], q[3]], [q[4], q[5]]];
        for (let ax = 0; ax < 2; ax++) {
          // B'(t) = 0: a quadratic in t per axis
          const [a0, a1, a2, a3] = P.map((p) => p[ax]);
          const A = -a0 + 3 * a1 - 3 * a2 + a3, B = 2 * (a0 - 2 * a1 + a2), C = a1 - a0;
          const roots = [];
          if (Math.abs(A) < 1e-12) {
            if (Math.abs(B) > 1e-12) roots.push(-C / B);
          } else {
            const D = B * B - 4 * A * C;
            if (D >= 0) roots.push((-B + Math.sqrt(D)) / (2 * A), (-B - Math.sqrt(D)) / (2 * A));
          }
          roots.filter((r) => r > 0 && r < 1).forEach((r) => put(...bez(P, r)));
        }
        cur = P[3];
        put(...cur);
      } else {
        cur = [Number(nums[i]), Number(nums[i + 1])];
        i += 2;
        put(...cur);
      }
    }
    return x1 >= x0 ? [x0, y0, x1, y1] : null;
  }

  /** the palette color nearest a layer's color (as the eye sees it), among those allowed */
  function nearest(hex, entries) {
    const t = rgb2lab(...hex2rgb(hex));
    let best = null,
      bd = Infinity;
    for (const e of entries) {
      if (!e.hex) continue;
      const d = dist2(t, rgb2lab(...hex2rgb(e.hex)));
      if (d < bd) (bd = d), (best = e);
    }
    return best;
  }

  // ---------------------------------------------------------------- vector logos (SVG): recolored, not traced
  /** an SVG path's d -> absolute M / L / C / Z through matrix m ([a, b, c, d, e, f]); arcs and quadratics as
   *  cubics, H / V / S / T expanded */
  function normalizePath(d, m) {
    const T = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    const toks = String(d).match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
    const out = [];
    let i = 0,
      cmd = null,
      cx = 0,
      cy = 0,
      sx = 0,
      sy = 0,
      qx = null,
      qy = null, // last quadratic control (for T)
      kx = null,
      ky = null; // last cubic second control (for S)
    const num = () => parseFloat(toks[i++]);
    const pt = (x, y) => T(x, y).map((v) => Math.round(v * 1000) / 1000).join(" ");
    const cubic = (x1, y1, x2, y2, x, y) => {
      out.push(`C${pt(x1, y1)} ${pt(x2, y2)} ${pt(x, y)}`);
      kx = x2;
      ky = y2;
      cx = x;
      cy = y;
    };
    const arc = (rx, ry, phi, large, sweep, x, y) => {
      // (the SVG spec's endpoint -> center conversion, then <= 90 degree cubic pieces)
      if (rx === 0 || ry === 0) return out.push(`L${pt(x, y)}`), (cx = x), (cy = y);
      rx = Math.abs(rx);
      ry = Math.abs(ry);
      const r = (phi * Math.PI) / 180,
        cs = Math.cos(r),
        sn = Math.sin(r);
      const dx = (cx - x) / 2,
        dy = (cy - y) / 2;
      const x1 = cs * dx + sn * dy,
        y1 = -sn * dx + cs * dy;
      const lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
      if (lam > 1) (rx *= Math.sqrt(lam)), (ry *= Math.sqrt(lam));
      const sign = large === sweep ? -1 : 1;
      const num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1;
      const co = sign * Math.sqrt(Math.max(0, num2 / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
      const ccx = (co * rx * y1) / ry,
        ccy = (-co * ry * x1) / rx;
      const ox = cs * ccx - sn * ccy + (cx + x) / 2,
        oy = sn * ccx + cs * ccy + (cy + y) / 2;
      const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
      let t1 = ang(1, 0, (x1 - ccx) / rx, (y1 - ccy) / ry);
      let dt = ang((x1 - ccx) / rx, (y1 - ccy) / ry, (-x1 - ccx) / rx, (-y1 - ccy) / ry);
      if (!sweep && dt > 0) dt -= 2 * Math.PI;
      else if (sweep && dt < 0) dt += 2 * Math.PI;
      const segs = Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9) || 1;
      const step = dt / segs,
        kk = (4 / 3) * Math.tan(step / 4);
      const P = (t) => [ox + rx * Math.cos(t) * cs - ry * Math.sin(t) * sn, oy + rx * Math.cos(t) * sn + ry * Math.sin(t) * cs];
      const D = (t) => [-rx * Math.sin(t) * cs - ry * Math.cos(t) * sn, -rx * Math.sin(t) * sn + ry * Math.cos(t) * cs];
      for (let k = 0; k < segs; k++) {
        const a = t1 + k * step,
          b = a + step;
        const p0 = P(a),
          p3 = P(b),
          d0 = D(a),
          d3 = D(b);
        cubic(p0[0] + kk * d0[0], p0[1] + kk * d0[1], p3[0] - kk * d3[0], p3[1] - kk * d3[1], k === segs - 1 ? x : p3[0], k === segs - 1 ? y : p3[1]);
      }
    };
    while (i < toks.length) {
      if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
      else if (!cmd) return "";
      const rel = cmd === cmd.toLowerCase(),
        C = cmd.toUpperCase();
      const ox = rel ? cx : 0,
        oy = rel ? cy : 0;
      if (C === "Z") {
        out.push("Z");
        cx = sx;
        cy = sy;
        qx = kx = null;
        cmd = null;
        continue;
      }
      if (i >= toks.length || /[a-zA-Z]/.test(toks[i])) continue;
      if (C === "M") {
        cx = num() + ox;
        cy = num() + oy;
        sx = cx;
        sy = cy;
        out.push(`M${pt(cx, cy)}`);
        cmd = rel ? "l" : "L";
        qx = kx = null;
      } else if (C === "L" || C === "H" || C === "V") {
        if (C === "L") (cx = num() + ox), (cy = num() + oy);
        else if (C === "H") cx = num() + ox;
        else cy = num() + oy;
        out.push(`L${pt(cx, cy)}`);
        qx = kx = null;
      } else if (C === "C") {
        const a = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy];
        cubic(...a);
        qx = null;
      } else if (C === "S") {
        const x1 = kx === null ? cx : 2 * cx - kx,
          y1 = kx === null ? cy : 2 * cy - ky;
        const a = [num() + ox, num() + oy, num() + ox, num() + oy];
        cubic(x1, y1, ...a);
        qx = null;
      } else if (C === "Q" || C === "T") {
        let x1, y1;
        if (C === "Q") (x1 = num() + ox), (y1 = num() + oy);
        else (x1 = qx === null ? cx : 2 * cx - qx), (y1 = qx === null ? cy : 2 * cy - qy);
        const x = num() + ox,
          y = num() + oy;
        const p0x = cx,
          p0y = cy;
        cubic(p0x + (2 / 3) * (x1 - p0x), p0y + (2 / 3) * (y1 - p0y), x + (2 / 3) * (x1 - x), y + (2 / 3) * (y1 - y), x, y);
        qx = x1;
        qy = y1;
        kx = null;
      } else if (C === "A") {
        const rx = num(),
          ry = num(),
          phi = num(),
          large = num() ? 1 : 0,
          sweep = num() ? 1 : 0;
        arc(rx, ry, phi, large, sweep, num() + ox, num() + oy);
        qx = kx = null;
      } else return "";
    }
    return out.join("");
  }

  /** an SVG's own shapes, each in its own color, recolorable as they are (no tracing): in the order they paint,
   *  one layer per shape, a color key per fill color. -> {w, h, layers: [{key, d, rule}], colors: [{key, hex}]}
   *  in the art's own box (y down), or {fallback: why} when the SVG has what flat colors can't carry (gradients,
   *  outlines (strokes), text, embedded images, masks): then it is traced like a picture. */
  function fromSvg(text) {
    const doc = new DOMParser().parseFromString(text, "image/svg+xml");
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return { fallback: "not an SVG" };
    // drawn (off screen) so the browser works out styles (classes, CSS) and transforms
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-10000px;top:0;width:1000px;height:1000px;overflow:hidden;pointer-events:none";
    const svg = document.importNode(root, true);
    host.appendChild(svg);
    document.body.appendChild(host);
    try {
      const SKIP = new Set(["defs", "clippath", "mask", "pattern", "symbol", "marker", "lineargradient", "radialgradient", "style", "title", "desc", "metadata", "filter"]);
      const SHAPES = new Set(["path", "polygon", "polyline", "rect", "circle", "ellipse", "line"]);
      const rootM = svg.getScreenCTM();
      if (!rootM) return { fallback: "no size" };
      const inv = rootM.inverse();
      const shapes = [];
      let why = null;
      const walk = (el) => {
        for (const c of el.children) {
          const tag = c.nodeName.toLowerCase().replace(/^svg:/, "");
          if (SKIP.has(tag)) continue;
          const cs = getComputedStyle(c);
          if (cs.display === "none") continue;
          if (tag === "g" || tag === "a" || tag === "switch") {
            if (c.getAttribute("mask") || cs.mask !== "none" && cs.mask && cs.mask !== "") why = why || "a mask";
            walk(c);
            continue;
          }
          if (tag === "text" || tag === "image" || tag === "use" || tag === "foreignobject") {
            why = why || { text: "text", image: "an embedded picture", use: "reused shapes", foreignobject: "embedded content" }[tag];
            continue;
          }
          if (!SHAPES.has(tag)) continue;
          if (cs.visibility === "hidden") continue;
          const fill = cs.fill,
            stroke = cs.stroke,
            sw = parseFloat(cs.strokeWidth) || 0;
          if (stroke && stroke !== "none" && sw > 0 && parseFloat(cs.strokeOpacity) !== 0) why = why || "outlines (strokes)";
          if (fill && fill.startsWith("url(")) why = why || "a gradient or pattern";
          // (a fill whose own color is fully see-through - rgba(..., 0), "#00000000", "transparent" - paints
          // nothing: Fabric.js / Vectorsoft lay one such rectangle over the whole canvas)
          const clear = fill === "transparent" || /^rgba\([^)]*,\s*0(\.0+)?\)$/.test(fill || "");
          if (!fill || fill === "none" || clear || fill.startsWith("url(") || parseFloat(cs.fillOpacity) === 0 || parseFloat(cs.opacity) === 0) continue;
          if (parseFloat(cs.fillOpacity) < 1 || parseFloat(cs.opacity) < 1) why = why || "see-through colors";
          const m = inv.multiply(c.getScreenCTM());
          const M = [m.a, m.b, m.c, m.d, m.e, m.f];
          const n = (a) => parseFloat(c.getAttribute(a)) || 0;
          let d = "";
          if (tag === "path") d = c.getAttribute("d") || "";
          else if (tag === "polygon" || tag === "polyline") {
            const p = (c.getAttribute("points") || "").trim().split(/[\s,]+/).map(Number);
            for (let k = 0; k + 1 < p.length; k += 2) d += (k ? "L" : "M") + p[k] + " " + p[k + 1];
            if (tag === "polygon") d += "Z";
          } else if (tag === "rect") {
            // (lengths in % of the canvas, "100%": the browser's own layout of it)
            const pc = /%/.test((c.getAttribute("width") || "") + (c.getAttribute("height") || "") + (c.getAttribute("x") || "") + (c.getAttribute("y") || ""));
            const bb = pc ? c.getBBox() : null;
            const x = bb ? bb.x : n("x"), y = bb ? bb.y : n("y"), w = bb ? bb.width : n("width"), h = bb ? bb.height : n("height");
            let rx = parseFloat(c.getAttribute("rx")), ry = parseFloat(c.getAttribute("ry"));
            if (isNaN(rx)) rx = isNaN(ry) ? 0 : ry;
            if (isNaN(ry)) ry = rx;
            rx = Math.min(rx, w / 2);
            ry = Math.min(ry, h / 2);
            d = rx || ry
              ? `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`
              : `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
          } else if (tag === "circle" || tag === "ellipse") {
            const cx = n("cx"), cy = n("cy");
            const rx = tag === "circle" ? n("r") : n("rx"), ry = tag === "circle" ? n("r") : n("ry");
            d = `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
          } else continue; // (a line has no fill)
          const nd = normalizePath(d, M);
          if (!nd) continue;
          const rgb = (fill.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
          shapes.push({ hex: rgb2hex(rgb), d: nd, rule: cs.fillRule === "evenodd" ? "evenodd" : "nonzero" });
        }
      };
      walk(svg);
      if (why) return { fallback: why };
      if (!shapes.length) return { fallback: "no filled shapes" };
      // color keys: one per fill color, the most used first
      const area = new Map();
      shapes.forEach((s) => {
        const b = pathBox(s.d);
        area.set(s.hex, (area.get(s.hex) || 0) + (b ? (b[2] - b[0]) * (b[3] - b[1]) : 0));
      });
      const hexes = [...area.keys()].sort((a, b) => area.get(b) - area.get(a));
      const keyOf = new Map(hexes.map((h, k) => [h, `c${k}`]));
      const b = pathBox(shapes.map((s) => s.d).join(""));
      if (!b) return { fallback: "no size" };
      // (in the art's own box, like a traced logo: the size is the ink's)
      const shift = (d) => {
        let k = 0;
        return d.replace(/-?\d+(?:\.\d+)?(?:e-?\d+)?/g, (v) => String(Math.round((+v - (k++ % 2 ? b[1] : b[0])) * 1000) / 1000));
      };
      return {
        w: Math.round((b[2] - b[0]) * 1000) / 1000,
        h: Math.round((b[3] - b[1]) * 1000) / 1000,
        vector: true,
        layers: shapes.map((s) => ({ key: keyOf.get(s.hex), d: shift(s.d), ...(s.rule === "evenodd" ? { rule: "evenodd" } : {}) })),
        colors: hexes.map((h) => ({ key: keyOf.get(h), hex: h })),
      };
    } finally {
      host.remove();
    }
  }

  /** a logo's colors (one per key, in order) */
  function colorsOf(logo) {
    if (logo.colors) return logo.colors;
    const seen = new Map();
    logo.layers.forEach((L) => seen.has(L.key) || seen.set(L.key, { key: L.key, hex: L.hex }));
    return [...seen.values()];
  }

  /** the paths a logo prints, in order, with the colors chosen: a traced layer stacked under the colors over it
   *  (no gaps) while all of those are printed, else its own shape; left-out colors skipped -> [{key, d, rule}] */
  function paintPaths(logo, colors) {
    const L = logo.layers;
    return L.map((layer, i) => {
      if (!colors[layer.key]) return null;
      const stacked = layer.under && L.slice(i + 1).every((u) => colors[u.key]);
      return { key: layer.key, d: stacked ? layer.under : layer.d, rule: layer.rule || "nonzero" };
    }).filter(Boolean);
  }

  // ---------------------------------------------------------------- the engine: classic (this file) or new (engine/)
  // The new engine is the Vectorizer project's (engine/, see engine/SOURCE.md), run in a module worker
  // (engine-worker.js) and mapped onto trace's result by engine-adapter.js. It takes 20 to 40 s and up to about 1 GB
  // for a logo, so it never runs on the page's own thread.
  const SCRIPT = (document.currentScript && document.currentScript.src) || "/vectorize/vectorize.js"; // (the worker sits beside it)
  const ENGINES = ["classic", "new"];
  const DEFAULT_ENGINE = "new";
  // which version of each engine: classic is this file (APEX's own); new, the Vectorizer copied into engine/
  const NEW_VERSION = {"engine":"vectorizer","version":"0.1.0","copied":"2026-12-07"}; // (written by sync_engine.mjs)
  const VERSIONS = { classic: { engine: "classic", version: "apex" }, new: NEW_VERSION };
  const ENGINE_KEY = "dtp.vectorizer.engine";
  /** which engine traces: ?vectorizer=classic | new on the page's address (remembered in this browser), else the one
   *  remembered, else the new one. engine("classic") sets it. */
  function engine(set) {
    if (ENGINES.includes(set)) {
      try {
        if (set === DEFAULT_ENGINE) localStorage.removeItem(ENGINE_KEY);
        else localStorage.setItem(ENGINE_KEY, set);
      } catch (e) {} // (no storage here: this page only)
      engine.current = set;
      return set;
    }
    if (engine.current) return engine.current;
    let asked = null;
    try {
      asked = new URLSearchParams(location.search).get("vectorizer");
    } catch (e) {}
    if (ENGINES.includes(asked)) return engine(asked);
    try {
      const kept = localStorage.getItem(ENGINE_KEY);
      if (ENGINES.includes(kept)) return (engine.current = kept);
    } catch (e) {}
    return (engine.current = DEFAULT_ENGINE);
  }

  const aborted = () => Object.assign(new Error("stopped"), { name: "AbortError" });

  /** trace, with either engine, off the click that asked for it -> Promise of trace's result, plus stats
   *  ({engine, ms, ...}). hooks: onProgress(0..1, stage) (the new engine reports it; the classic one can't),
   *  signal (an AbortSignal: stops the new engine at once), engine (else engine()) */
  function traceAsync(image, opts = {}, { onProgress = null, signal = null, engine: which = engine() } = {}) {
    if (signal && signal.aborted) return Promise.reject(aborted());
    if (which === "new") return traceNew(image, opts, { onProgress, signal });
    return new Promise((ok, bad) =>
      setTimeout(() => {
        try {
          const t0 = performance.now();
          const v = trace(image, opts);
          ok({ ...v, stats: { engine: "classic", version: VERSIONS.classic.version, ms: Math.round(performance.now() - t0), colors: v.layers.length } });
        } catch (e) {
          bad(e);
        }
      }, 0),
    );
  }

  /** the new engine: the picture read as trace reads it (same size, same mask, same background), traced in a worker
   *  (the background's shapes left out there); its layers come back in trace's pixels and are cropped as trace's */
  function traceNew(image, opts, { onProgress, signal }) {
    const { removeBackground = true, minSize = 700, maxSize = 2000, tolerance = 20 } = opts;
    const px0 = pixels(image, minSize, maxSize);
    const { data, w, h } = px0;
    const n = w * h;
    const mask = opts.mask && opts.mask.length === n ? opts.mask : null;
    const pal = opts.palette && opts.palette.length ? opts.palette : null;
    const alpha = new Float32Array(n);
    const lab = new Array(n);
    const flood = !mask && removeBackground && !pal; // (only the flood from the border compares colors)
    for (let i = 0; i < n; i++) {
      alpha[i] = data[4 * i + 3] / 255;
      if (flood && alpha[i] > 0.02) lab[i] = rgb2lab(data[4 * i], data[4 * i + 1], data[4 * i + 2]);
    }
    const { isBg, bgRgb } = backgroundOf(data, alpha, lab, w, h, { mask, removeBackground, pal, tolerance });
    // the engine's input: a small picture at its own size (trace draws it larger; the engine upsamples it better,
    // and reads its blends right only at the picture's own pixels). up: the source's pixels per traced pixel - an
    // edited copy (the eraser's) is already drawn larger: then its original (opts.source) is read at its own size
    const up = opts.scale || px0.k;
    let src = data,
      sw = w,
      sh = h;
    if (up > 1) {
      sw = Math.max(1, Math.round(w / up));
      sh = Math.max(1, Math.round(h / up));
      const c = document.createElement("canvas");
      c.width = sw;
      c.height = sh;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.imageSmoothingQuality = "high";
      g.drawImage(opts.source || image, 0, 0, sw, sh);
      src = g.getImageData(0, 0, sw, sh).data;
    } else src = new Uint8ClampedArray(data);
    // the background (erased, or flooded in from the border), at the engine's size: traced with the rest (so the cut
    // between it and the art falls where the picture puts it), then its shapes left out
    let background = null;
    if (isBg.some((v) => v)) {
      background = new Uint8Array(sw * sh);
      for (let y = 0; y < sh; y++) {
        const wy = Math.min(h - 1, Math.floor(((y + 0.5) * h) / sh)) * w;
        for (let x = 0; x < sw; x++) background[y * sw + x] = isBg[wy + Math.min(w - 1, Math.floor(((x + 0.5) * w) / sw))];
      }
    }
    return new Promise((ok, bad) => {
      let worker;
      try {
        worker = new Worker(new URL("engine-worker.js", SCRIPT), { type: "module" });
      } catch (e) {
        return bad(new Error(`the new vectorizer can't start in this browser (${e.message})`));
      }
      const end = () => {
        worker.terminate();
        if (signal) signal.removeEventListener("abort", stop);
      };
      const stop = () => {
        end();
        bad(aborted());
      };
      if (signal) signal.addEventListener("abort", stop);
      worker.onerror = (e) => {
        end();
        bad(new Error(`the new vectorizer stopped (${e.message || "it couldn't load"})`));
      };
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "progress") return onProgress && onProgress(m.f, m.stage);
        end();
        if (m.type === "error") return bad(new Error(m.message));
        const v = cropToArt(m.layers, w, h, bgRgb, opts.crop !== false);
        ok({ ...v, stats: m.stats });
      };
      const { colors = "auto" } = opts;
      worker.postMessage(
        {
          image: { data: src, width: sw, height: sh, background },
          opts: {
            colors,
            palette: pal && pal.map((c) => ({ key: c.key, hex: c.hex })),
            bgColor: bgRgb && !pal ? bgRgb.map(Math.round) : null, // (seen through a letter's counter too)
            tolerance,
            factor: w / sw,
            ...(opts.engineOptions || {}),
          },
        },
        background ? [src.buffer, background.buffer] : [src.buffer],
      );
    });
  }

  DTP.Vectorize = {
    /** the active engine's version: { engine: "vectorizer", version, copied } | { engine: "classic", version: "apex" } */
    get version() {
      return VERSIONS[engine()];
    },
    versions: VERSIONS,
  };
  Object.assign(DTP.Vectorize, { trace, traceAsync, engine, workSize, nearest, rgb2lab, traceField, isolines, loopToPath, pathBox, fromSvg, normalizePath, colorsOf, paintPaths });
})(window.DTP);
