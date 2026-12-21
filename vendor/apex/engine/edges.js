import { oklabToRgb, mixPaths, pathDist2 } from './color.js';
// Edge-aware color assignment.
//
// Anti-aliasing and compression produce in-between colors only along edges.
// We classify pixels as "flat" (low local contrast) or "edge", build the
// palette from flat pixels only (so blends never become palette colors), and
// then resolve every edge pixel to the nearest of the solid colors found
// nearby. That places each cut at the midpoint of the color transition, at
// sub-pixel precision on upsampled input, and keeps hairlines whose core
// matches a palette color.

/**
 * Edge pixels that are not a mix of two palette colors belong to features
 * that are thin all the way through (hairlines in a color that never appears
 * as a solid area). Returns a 0/1 mask of a sample of such pixels so the
 * caller can cluster them into extra palette colors.
 */
export function unexplainedEdges(lab, edge, N, P, k, thr, maxSamples = 40000) {
  const mask = new Uint8Array(N);
  let nEdge = 0;
  for (let i = 0; i < N; i++) nEdge += edge[i];
  const step = Math.max(1, Math.floor(nEdge / maxSamples));
  let seen = 0, count = 0;
  for (let i = 0; i < N; i++) {
    if (!edge[i] || seen++ % step) continue;
    const o = i * 3, px = lab[o], py = lab[o + 1], pz = lab[o + 2];
    let best = Infinity;
    for (let a = 0; a < k && best > thr; a++) {
      const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
      const vx = px - ax, vy = py - ay, vz = pz - az;
      best = Math.min(best, Math.sqrt(vx * vx + vy * vy + vz * vz));
      for (let b = a + 1; b < k && best > thr; b++) {
        const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
        const L2 = ux * ux + uy * uy + uz * uz;
        let t = L2 > 1e-12 ? (vx * ux + vy * uy + vz * uz) / L2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const rx = vx - t * ux, ry = vy - t * uy, rz = vz - t * uz;
        best = Math.min(best, Math.sqrt(rx * rx + ry * ry + rz * rz));
      }
    }
    if (best > thr) { mask[i] = 1; count++; }
  }
  return { mask, count, step };
}

/**
 * Majority filter on edge pixels: each takes the most common label in its 3×3
 * neighbourhood when that label holds a clear majority (≥ 5 of 9). Removes
 * one-pixel jaggies from noisy per-pixel decisions; features 2+ px wide survive.
 */
export function majorityFilter(labels, edge, W, H, passes = 2) {
  let cur = labels;
  const cnt = new Int32Array(9), ids = new Int32Array(9);
  for (let pass = 0; pass < passes; pass++) {
    const next = Int32Array.from(cur);
    let changed = 0;
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const p = y * W + x;
        if (!edge[p]) continue;
        let n = 0;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          const l = cur[p + j * W + i];
          let f = -1;
          for (let q = 0; q < n; q++) if (ids[q] === l) { f = q; break; }
          if (f < 0) { ids[n] = l; cnt[n++] = 1; } else cnt[f]++;
        }
        let bi = 0;
        for (let q = 1; q < n; q++) if (cnt[q] > cnt[bi]) bi = q;
        if (cnt[bi] >= 5 && ids[bi] !== cur[p]) { next[p] = ids[bi]; changed++; }
      }
    }
    cur = next;
    if (!changed) break;
  }
  return cur;
}

/** 1 where the pixel differs from some 8-neighbour by more than `thr` in OKLab. */
export function edgeMask(lab, opaque, W, H, thr) {
  const N = W * H;
  const edge = new Uint8Array(N);
  const t2 = thr * thr;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (opaque && !opaque[p]) continue;
      const o = p * 3;
      let e = 0;
      for (let j = -1; j <= 1 && !e; j++) {
        const yy = y + j;
        if (yy < 0 || yy >= H) continue;
        for (let i = -1; i <= 1; i++) {
          const xx = x + i;
          if (xx < 0 || xx >= W || (i === 0 && j === 0)) continue;
          const q = (yy * W + xx) * 3;
          const a = lab[o] - lab[q], b = lab[o + 1] - lab[q + 1], c = lab[o + 2] - lab[q + 2];
          if (a * a + b * b + c * c > t2) { e = 1; break; }
        }
      }
      edge[p] = e;
    }
  }
  return edge;
}

/** Collect labels of flat pixels near (x,y), nearest rings first. Returns count. */
function gatherSolids(labels, edge, W, H, x, y, radius, cand) {
  let nc = 0;
  for (let r = 1; r <= radius && nc < 8; r++) {
    for (let j = -r; j <= r; j++) {
      const yy = y + j;
      if (yy < 0 || yy >= H) continue;
      const step = j === -r || j === r ? 1 : 2 * r;
      for (let i = -r; i <= r; i += step) {
        const xx = x + i;
        if (xx < 0 || xx >= W) continue;
        const q = yy * W + xx;
        if (edge[q]) continue;
        const l = labels[q];
        if (l < 0) continue;
        let seen = false;
        for (let c = 0; c < nc; c++) if (cand[c] === l) { seen = true; break; }
        if (!seen && nc < 16) cand[nc++] = l;
      }
    }
  }
  return nc;
}

/**
 * Distance from color (px,py,pz) to the best single color or two-color mix
 * among cand. Chroma counts half: compressed images (4:2:0 subsampling) smear
 * color at edges, while lightness — what thin lines are made of — stays exact.
 */
function mixResidual(px, py, pz, P, cand, nc, mix = null, thr2 = 0, minSag = 0) {
  const cw = 0.25; // chroma weight², i.e. 0.5×
  let best = Infinity;
  for (let i = 0; i < nc; i++) {
    const a = cand[i];
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const vx = px - ax, vy = py - ay, vz = pz - az;
    best = Math.min(best, vx * vx + cw * (vy * vy + vz * vz));
    for (let j = i + 1; j < nc; j++) {
      const b = cand[j];
      const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
      const L2 = ux * ux + uy * uy + uz * uz;
      let t = L2 > 1e-12 ? (vx * ux + vy * uy + vz * uz) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const rx = vx - t * ux, ry = vy - t * uy, rz = vz - t * uz;
      best = Math.min(best, rx * rx + cw * (ry * ry + rz * rz));
    }
  }
  // Off every straight line, but the picture does not mix two colors along a straight line: the
  // mixture of two different hues sags away from it (see mixPath in color.js), far enough for
  // the plain edge between a yellow and a blue to pass for a line of its own, olive, color. So a
  // pixel on the mixing path of two nearby colors is their mixture as well. This is asked only
  // of pairs whose path strays from the line by about as much as it takes to be called a line;
  // against every other pair a pixel is measured exactly as before.
  if (mix && best > thr2) {
    for (let i = 0; i < nc && best > thr2; i++) for (let j = i + 1; j < nc; j++) {
      const a = cand[i], b = cand[j];
      if (mix.sag(a, b) > minSag) best = Math.min(best, pathDist2(px, py, pz, mix.get(a, b), cw));
    }
  }
  return Math.sqrt(best);
}

/**
 * Line-core strength per edge pixel: how far its color is from anything the
 * surrounding solid colors (or a mix of two of them) can produce. Anti-aliased
 * transitions score ~0; the cores of thin lines — including faint ones such as
 * watermark outlines — score high.
 *
 * With `paths`, a mixture is also looked for along the path the picture's own mixing takes
 * between two colors (see mixResidual), for the pairs whose path strays more than `margin` ×
 * `thr` from the straight line. Only scores above `thr`, the level from which a pixel counts
 * as a line core, are looked at again: below it nothing depends on the exact value.
 */
export function lineResidual(labels, lab, edge, W, H, P, radius, { paths = false, thr = 0.04, margin = 0.75 } = {}) {
  const res = new Float32Array(W * H);
  const mix = paths ? mixPaths(P, 0.25) : null; // 0.25: the chroma weight of mixResidual
  const cand = new Int32Array(16);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (!edge[p] || labels[p] < 0) continue;
    const nc = gatherSolids(labels, edge, W, H, x, y, radius, cand);
    if (!nc) continue;
    const o = p * 3;
    res[p] = mixResidual(lab[o], lab[o + 1], lab[o + 2], P, cand, nc, mix, thr * thr, margin * thr);
  }
  return res;
}

/** Sample mask of line-core pixels (local maxima of the residual above thr). */
export function lineCoreMask(res, W, H, thr, maxSamples = 40000) {
  const N = W * H, mask = new Uint8Array(N);
  let count = 0;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const p = y * W + x, v = res[p];
    if (v <= thr) continue;
    if (v < res[p - 1] || v < res[p + 1] || v < res[p - W] || v < res[p + W]) continue;
    mask[p] = 1; count++;
  }
  if (count > maxSamples) {
    const keep = maxSamples / count;
    let acc = 0;
    for (let p = 0; p < N; p++) if (mask[p]) { acc += keep; if (acc >= 1) acc -= 1; else mask[p] = 0; }
  }
  return { mask, count };
}

/** Index of the max residual within a (2r+1)² window (separable). */
function argmaxFilter(res, W, H, r) {
  const tmp = new Int32Array(W * H), out = new Int32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let bi = y * W + x, bv = -1;
    for (let i = Math.max(0, x - r); i <= Math.min(W - 1, x + r); i++) { const q = y * W + i; if (res[q] > bv) { bv = res[q]; bi = q; } }
    tmp[y * W + x] = bi;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let bi = tmp[y * W + x], bv = -1;
    for (let j = Math.max(0, y - r); j <= Math.min(H - 1, y + r); j++) { const q = tmp[j * W + x]; if (res[q] > bv) { bv = res[q]; bi = q; } }
    out[y * W + x] = bi;
  }
  return out;
}

/**
 * Re-assign edge pixels. Candidates are the solid colors nearby plus, when a
 * thin line runs through the neighbourhood, that line's color (the palette
 * color nearest the line's core). Each pixel is explained as a mix of two
 * candidates (other palette colors cost a small penalty) and cut at 50%.
 */
/**
 * Pixels that closely match a palette color (chroma-weighted distance < thr).
 * Returns the matched label per pixel, or -1.
 */
export function exactMatches(labels, lab, N, P, thr = 0.03) {
  const m = new Int32Array(N).fill(-1), t2 = thr * thr;
  for (let p = 0, o = 0; p < N; p++, o += 3) {
    const l = labels[p];
    if (l < 0) continue;
    const x = lab[o] - P[l * 3], y = lab[o + 1] - P[l * 3 + 1], z = lab[o + 2] - P[l * 3 + 2];
    if (x * x + 4 * (y * y + z * z) < t2) m[p] = l;
  }
  return m;
}

export function resolveEdges(labels, lab, edge, W, H, P, k, radius, nonLocalPenalty = 0.02, res = null, lineThr = Infinity, { only = null, alive = null, match = null, rgb = null, px = 1 } = {}) {
  const out = Int32Array.from(labels);
  // palette in sRGB, for placing cuts where the image was actually blended
  const PR = new Float32Array(k * 3);
  for (let c = 0; c < k; c++) PR.set(oklabToRgb(P[c * 3], P[c * 3 + 1], P[c * 3 + 2]), c * 3);
  const cand = new Int32Array(17);
  const pen = nonLocalPenalty;
  const arg = res ? argmaxFilter(res, W, H, radius) : null;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!edge[p] || labels[p] < 0 || (only && !only[p])) continue;
      const o = p * 3;
      let nc = gatherSolids(labels, edge, W, H, x, y, radius, cand);
      // A thin band of a real color (e.g. a 2-px shadow) has no solid pixels,
      // but its pixels match that color closely across a 5×5 patch, unlike an
      // anti-aliasing ramp that passes through the color for ~1 px.
      if (match && match[p] >= 0) {
        const m = match[p];
        let same = 0;
        for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
          const xx = x + i, yy = y + j;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H && match[yy * W + xx] === m) same++;
        }
        if (same >= (match.minSame || 10)) {
          let seen = false;
          for (let c = 0; c < nc; c++) if (cand[c] === m) { seen = true; break; }
          if (!seen && nc < 16) cand[nc++] = m;
        }
      }
      if (alive) { let w = 0; for (let c = 0; c < nc; c++) if (alive[cand[c]]) cand[w++] = cand[c]; nc = w; }
      if (nc === 0) continue; // no solid color nearby: keep global nearest
      if (arg) {
        const q = arg[p];
        if (res[q] > lineThr) {
          // The line's own color: the palette color that, mixed with one of the
          // surrounding solids, best reproduces the line's core. (Nearest color
          // alone would turn a light-grey tooth cream instead of white.) Ties
          // prefer the color itself over a dilute mix, so faint lines keep theirs.
          const qo = q * 3, qx = lab[qo], qy = lab[qo + 1], qz = lab[qo + 2];
          let bl = 0, bd = Infinity;
          for (let c = 0; c < k; c++) {
            if (alive && !alive[c]) continue;
            const cx = P[c * 3], cy = P[c * 3 + 1], cz = P[c * 3 + 2];
            // chroma counts double: a dim line's hue (pink vs orange) is what identifies it
            let sc = Math.hypot(qx - cx, 2 * (qy - cy), 2 * (qz - cz));
            for (let i = 0; i < nc; i++) {
              const a = cand[i];
              if (a === c) continue;
              const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
              const ux = cx - ax, uy = cy - ay, uz = cz - az, L2 = ux * ux + uy * uy + uz * uz;
              const vx = qx - ax, vy = qy - ay, vz = qz - az;
              let t = L2 > 1e-12 ? (vx * ux + vy * uy + vz * uz) / L2 : 0;
              t = t < 0 ? 0 : t > 1 ? 1 : t;
              sc = Math.min(sc, Math.hypot(vx - t * ux, 2 * (vy - t * uy), 2 * (vz - t * uz)) + 0.03 * (1 - t));
            }
            if (sc < bd) { bd = sc; bl = c; }
          }
          let seen = false;
          for (let c = 0; c < nc; c++) if (cand[c] === bl) { seen = true; break; }
          if (!seen) cand[nc++] = bl;
        }
      }
      const px0 = lab[o], py = lab[o + 1], pz = lab[o + 2];
      const pc = Math.hypot(py, pz); // pixel chroma
      // local slope: the largest step to a neighbour (OKLab per working px)
      let slope = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const xx = x + i, yy = y + j;
        if ((i || j) && xx >= 0 && yy >= 0 && xx < W && yy < H) {
          const q = (yy * W + xx) * 3;
          slope = Math.max(slope, Math.hypot(lab[q] - px0, lab[q + 1] - py, lab[q + 2] - pz) / (i && j ? Math.SQRT2 : 1));
        }
      }
      let best = cand[0], bs = Infinity;
      for (let i = 0; i < nc; i++) {
        const a = cand[i];
        const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
        for (let b = 0; b < k; b++) {
          if (b === a || (alive && !alive[b])) continue;
          let local = false;
          for (let j = 0; j < nc; j++) if (cand[j] === b) { local = true; break; }
          const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
          const L2 = ux * ux + uy * uy + uz * uz;
          const vx = px0 - ax, vy = py - ay, vz = pz - az;
          let t = L2 > 1e-12 ? (vx * ux + vy * uy + vz * uz) / L2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const rx = vx - t * ux, ry = vy - t * uy, rz = vz - t * uz;
          // the penalty picks the pair; the cut itself stays at an unbiased 50%.
          // Chroma counts double so a dim line keeps its hue (pink, not orange),
          // and a clearly tinted pixel is not handed to a neutral grey.
          // Anti-aliasing blends in gamma-encoded sRGB, so the 50% coverage
          // point is measured there (the OKLab midpoint sits off to one side).
          let tc = t;
          if (rgb) {
            const q = p * 4;
            const ar = PR[a * 3], ag = PR[a * 3 + 1], ab = PR[a * 3 + 2];
            const dr = PR[b * 3] - ar, dg = PR[b * 3 + 1] - ag, db = PR[b * 3 + 2] - ab;
            const l2 = dr * dr + dg * dg + db * db;
            if (l2 > 1) tc = ((rgb[q] - ar) * dr + (rgb[q + 1] - ag) * dg + (rgb[q + 2] - ab) * db) / l2;
          }
          const winner = tc < 0.5 ? a : b;
          const wc = Math.hypot(P[winner * 3 + 1], P[winner * 3 + 2]);
          // (only for a grey borrowed from elsewhere — never black, never a local color)
          const huePen = !local && t >= 0.5 && pc > 0.04 && wc < 0.3 * pc && P[b * 3] > 0.35 ? pc : 0;
          // A real anti-aliased transition between two quite different colors is
          // steep (it happens within ~1.5 source px). A pixel on a gentle slope
          // is not such a blend: there, the closest single color should win.
          const need = Math.sqrt(L2) / (3 * px);
          const mixPen = t > 0.15 && t < 0.85 && slope < need ? 0.08 : 0;
          const score = Math.sqrt(rx * rx + 4 * (ry * ry + rz * rz)) + (local ? 0 : pen) + huePen + mixPen;
          if (score < bs) { bs = score; best = winner; }
        }
      }
      out[p] = best;
    }
  }
  return out;
}

/**
 * Thin-band gap closing. A band of a real color that narrows to about a pixel
 * (the shadow line inside an ear) stops looking like its color pixel by pixel:
 * there it is indistinguishable from the anti-aliasing ramp between its two
 * neighbours, and the edge resolver cuts it away, leaving the band broken.
 * Continuity decides instead: a short strip of edge pixels whose nearest
 * palette color is C, running from one piece of C to another piece of C (or
 * back to the same piece somewhere else), is the band itself. Strips that are
 * long, or that touch C at one end only, are ordinary ramps and stay as cut.
 * Returns the number of pixels relabelled.
 */
export function bridgeBands(labels, near, lab, edge, W, H, P, { thr = 0.075, maxGap = 36, minLen = 3, endFrac = 0.6, even = true } = {}) {
  const N = W * H, t2 = thr * thr;
  const weak = new Uint8Array(N);
  for (let p = 0, o = 0; p < N; p++, o += 3) {
    const c = near[p];
    if (!edge[p] || c < 0 || labels[p] < 0 || labels[p] === c) continue;
    const x = lab[o] - P[c * 3], y = lab[o + 1] - P[c * 3 + 1], z = lab[o + 2] - P[c * 3 + 2];
    if (x * x + 4 * (y * y + z * z) < t2) weak[p] = 1;
  }
  const seen = new Uint8Array(N), stack = [], comp = [];
  let moved = 0;
  for (let s = 0; s < N; s++) {
    if (!weak[s] || seen[s]) continue;
    const c = near[s];
    comp.length = 0; stack.length = 0; stack.push(s); seen[s] = 1;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, tx0 = W, ty0 = H, tx1 = -1, ty1 = -1, touch = 0;
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p - x) / W;
      comp.push(p);
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      let t = false;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        if (!i && !j) continue;
        const xx = x + i, yy = y + j;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const q = yy * W + xx;
        if (labels[q] === c && !weak[q]) t = true;
        if (weak[q] && !seen[q] && near[q] === c) { seen[q] = 1; stack.push(q); }
      }
      if (t) { touch++; if (x < tx0) tx0 = x; if (x > tx1) tx1 = x; if (y < ty0) ty0 = y; if (y > ty1) ty1 = y; }
    }
    if (comp.length > 4 * maxGap * maxGap) continue;
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (touch < 2 || len < minLen || len > maxGap) continue;
    // the band color must be met at both ends of the strip, not along one side or at one tip
    if (Math.hypot(tx1 - tx0, ty1 - ty0) < endFrac * len) continue;
    if (touch > 0.5 * comp.length) continue; // hugging C along its length: just C's own soft edge
    // The strip of matching pixels is ragged (it is a threshold on noise). The
    // band is rebuilt as an even strip along the clean cut between its two
    // neighbours: the cut pixels on both sides, plus matching pixels beside them.
    const cut = [];
    const isCut = (p) => {
      const l = labels[p];
      if (l === c || l < 0) return false;
      const x = p % W, y = (p - x) / W;
      return (x > 0 && labels[p - 1] !== l && labels[p - 1] !== c && labels[p - 1] >= 0) || (x < W - 1 && labels[p + 1] !== l && labels[p + 1] !== c && labels[p + 1] >= 0)
        || (y > 0 && labels[p - W] !== l && labels[p - W] !== c && labels[p - W] >= 0) || (y < H - 1 && labels[p + W] !== l && labels[p + W] !== c && labels[p + W] >= 0);
    };
    const mark = new Set();
    for (const p of comp) {
      const x = p % W, y = (p - x) / W;
      for (const q of [p, x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q >= 0 && !mark.has(q) && edge[q] && isCut(q)) { mark.add(q); cut.push(q); }
      }
    }
    let set = comp;
    if (even && cut.length >= 0.5 * len) {
      const inComp = new Set(comp);
      set = cut.slice();
      for (const p of cut) {
        const x = p % W, y = (p - x) / W;
        for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
          if (q >= 0 && inComp.has(q) && !mark.has(q)) { mark.add(q); set.push(q); }
        }
      }
    }
    for (const p of set) labels[p] = c;
    moved += set.length;
  }
  return moved;
}

/**
 * Boundary relaxation on the final label map. A boundary pixel takes another
 * label when that single label clearly dominates its (2r+1)² neighbourhood
 * (≥ `frac`): notches and bumps a few pixels across, left by per-pixel
 * decisions, are flattened so the traced outline is as smooth as the image.
 * A thin band is safe: its own pixels plus the two different colors on either
 * side never give one of them a clear majority.
 */
export function relaxBoundaries(labels, W, H, r = 2, frac = 0.6, passes = 3) {
  const need = Math.ceil(frac * (2 * r + 1) ** 2);
  const ids = new Int32Array(32), cnt = new Int32Array(32);
  let cur = labels, total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const next = Int32Array.from(cur);
    let changed = 0;
    for (let y = r; y < H - r; y++) for (let x = r; x < W - r; x++) {
      const p = y * W + x, l0 = cur[p];
      if (l0 < 0 || (cur[p - 1] === l0 && cur[p + 1] === l0 && cur[p - W] === l0 && cur[p + W] === l0)) continue;
      let n = 0, over = false;
      for (let j = -r; j <= r && !over; j++) for (let i = -r; i <= r; i++) {
        const l = cur[p + j * W + i];
        let f = -1;
        for (let q = 0; q < n; q++) if (ids[q] === l) { f = q; break; }
        if (f < 0) { if (n === 32) { over = true; break; } ids[n] = l; cnt[n++] = 1; } else cnt[f]++;
      }
      if (over) continue;
      for (let q = 0; q < n; q++) if (cnt[q] >= need && ids[q] !== l0 && ids[q] >= 0) { next[p] = ids[q]; changed++; break; }
    }
    cur = next; total += changed;
    if (!changed) break;
  }
  if (cur !== labels) labels.set(cur);
  return total;
}

/**
 * Edge-directed label smoothing. Per-pixel decisions leave features about a
 * pixel wide ragged along their length: scallops on edges, wavy thin stripes,
 * highlight lines broken into pieces. The image itself says which way an edge
 * runs (structure tensor of the color gradient over ~1 source px). Each
 * boundary pixel looks along that direction and takes the label that clearly
 * dominates there. Variation ALONG an edge is noise and is removed; the width
 * of a band (across the edge) is untouched, and where no single direction
 * exists (corners, junctions, tight curves: low coherence) nothing changes.
 */
export function directedRelax(labels, lab, W, H, { reach = 4, rho = 3, frac = 0.7, minCoherence = 0.6, minEnergy = 1e-4, passes = 2 } = {}) {
  const N = W * H, m = Math.max(rho, reach) + 2;
  const ids = new Int32Array(2 * reach + 1), cnt = new Int32Array(2 * reach + 1);
  // tangent direction per boundary pixel (computed once, from the image)
  const tx = new Float32Array(N), ty = new Float32Array(N), ok = new Uint8Array(N);
  const tensorAt = (x, y, p) => {
    let jxx = 0, jxy = 0, jyy = 0;
    for (let j = -rho; j <= rho; j++) for (let i = -rho; i <= rho; i++) {
      const q = (p + j * W + i) * 3;
      for (let c = 0; c < 3; c++) {
        const w = c ? 2 : 1; // chroma counts double, as elsewhere
        const gx = (lab[q + 3 + c] - lab[q - 3 + c]) * w, gy = (lab[q + 3 * W + c] - lab[q - 3 * W + c]) * w;
        jxx += gx * gx; jxy += gx * gy; jyy += gy * gy;
      }
    }
    const tr = jxx + jyy, df = jxx - jyy, root = Math.sqrt(df * df + 4 * jxy * jxy);
    if (tr / ((2 * rho + 1) ** 2) < minEnergy || root < minCoherence * tr) return;
    const th = 0.5 * Math.atan2(2 * jxy, df); // gradient direction; tangent is perpendicular
    tx[p] = -Math.sin(th); ty[p] = Math.cos(th); ok[p] = 1;
  };
  const done = new Uint8Array(N);
  let total = 0, cur = labels;
  for (let pass = 0; pass < passes; pass++) {
    const next = Int32Array.from(cur);
    let changed = 0;
    for (let y = m; y < H - m; y++) for (let x = m; x < W - m; x++) {
      const p = y * W + x, l0 = cur[p];
      if (l0 < 0 || (cur[p - 1] === l0 && cur[p + 1] === l0 && cur[p - W] === l0 && cur[p + W] === l0)) continue;
      if (!done[p]) { done[p] = 1; tensorAt(x, y, p); }
      if (!ok[p]) continue;
      let n = 0;
      for (let k = -reach; k <= reach; k++) {
        const l = cur[Math.round(y + k * ty[p]) * W + Math.round(x + k * tx[p])];
        let f = -1;
        for (let q = 0; q < n; q++) if (ids[q] === l) { f = q; break; }
        if (f < 0) { ids[n] = l; cnt[n++] = 1; } else cnt[f]++;
      }
      const need = Math.ceil(frac * (2 * reach + 1));
      for (let q = 0; q < n; q++) if (cnt[q] >= need && ids[q] !== l0 && ids[q] >= 0) { next[p] = ids[q]; changed++; break; }
    }
    cur = next; total += changed;
    if (!changed) break;
  }
  if (cur !== labels) labels.set(cur);
  return total;
}

/**
 * Adopt bands the normal pass missed. `LO` is the label map resolved from the
 * original (soft) image, `LS` the one resolved from the un-blurred copy. The
 * soft image places edges accurately and keeps faint hairlines apart, but a
 * thin band squeezed between two other colors (a dark rim between a red letter
 * and a white field) can vanish in it. The un-blurred copy shows such bands
 * clearly but fattens and merges faint lines. So LO is kept, and from LS only
 * whole pieces are taken that LO has nowhere nearby: a connected piece of color
 * c (where LO says something else) with a core of pixels farther than `r` from
 * any LO pixel of color c. A piece that merely widens an existing shape has no
 * such core and is ignored.
 */
export function adoptBands(LO, LS, edge, W, H, { r = 3, minCore = 9, maxArea = Infinity } = {}) {
  const N = W * H, seen = new Uint8Array(N), stack = [], comp = [];
  let moved = 0;
  const out = LO; // modified in place after decisions are made on a snapshot
  const snap = Int32Array.from(LO);
  for (let s0 = 0; s0 < N; s0++) {
    if (seen[s0] || !edge[s0] || LS[s0] < 0 || LS[s0] === snap[s0]) continue;
    const c = LS[s0];
    comp.length = 0; stack.length = 0; stack.push(s0); seen[s0] = 1;
    let core = 0;
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p - x) / W;
      comp.push(p);
      let near = false;
      for (let j = -r; j <= r && !near; j++) {
        const yy = y + j; if (yy < 0 || yy >= H) continue;
        for (let i = -r; i <= r; i++) {
          const xx = x + i; if (xx < 0 || xx >= W) continue;
          if (snap[yy * W + xx] === c) { near = true; break; }
        }
      }
      if (!near) core++;
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q >= 0 && !seen[q] && edge[q] && LS[q] === c && snap[q] !== c) { seen[q] = 1; stack.push(q); }
      }
    }
    if (core < minCore || comp.length > maxArea) continue;
    for (const p of comp) out[p] = c;
    moved += comp.length;
  }
  return moved;
}

/**
 * Two readings, one image: keep whichever explains the pixels. `LO` (resolved
 * from the soft image) and `LS` (resolved from the un-blurred copy) disagree in
 * places: LS shows thin bands squeezed between two colors that LO loses, but it
 * fattens and merges faint hairlines that LO keeps apart. Neither is right
 * everywhere, so each small tile where they differ is tested: both label maps
 * are painted in their palette colors, blurred like the source (Gaussian,
 * `sigma` working px) and compared with the actual image. LS is taken in a
 * tile only if its error is clearly lower (`margin`). LO is modified in place.
 */
export function chooseReading(LO, LS, data, W, H, PR, { tile = 12, sigma = 1.5, margin = 0.85 } = {}) {
  const r = Math.max(1, Math.ceil(sigma * 2.5)), kern = new Float32Array(2 * r + 1);
  let ks = 0;
  for (let i = -r; i <= r; i++) ks += kern[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < kern.length; i++) kern[i] /= ks;
  const tw = Math.ceil(W / tile), th = Math.ceil(H / tile), dirty = new Uint8Array(tw * th);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (LO[p] !== LS[p] && LO[p] >= 0 && LS[p] >= 0) dirty[((y / tile) | 0) * tw + ((x / tile) | 0)] = 1;
  }
  const side = tile + 2 * r, buf = new Float32Array(side * side * 3), tmp = new Float32Array(side * tile * 3);
  // squared error of the blurred painting of label map L over one tile
  const tileError = (L, tx, ty) => {
    const x0 = tx * tile - r, y0 = ty * tile - r;
    for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) {
      const x = Math.min(W - 1, Math.max(0, x0 + i)), y = Math.min(H - 1, Math.max(0, y0 + j)), l = L[y * W + x], o = (j * side + i) * 3;
      if (l >= 0) { buf[o] = PR[l * 3]; buf[o + 1] = PR[l * 3 + 1]; buf[o + 2] = PR[l * 3 + 2]; }
      else { const q = (y * W + x) * 4; buf[o] = data[q]; buf[o + 1] = data[q + 1]; buf[o + 2] = data[q + 2]; }
    }
    for (let j = 0; j < side; j++) for (let i = 0; i < tile; i++) {
      let a = 0, b = 0, c = 0;
      for (let k = -r; k <= r; k++) { const o = (j * side + i + r + k) * 3, w = kern[k + r]; a += buf[o] * w; b += buf[o + 1] * w; c += buf[o + 2] * w; }
      const o = (j * tile + i) * 3; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c;
    }
    let err = 0;
    for (let j = 0; j < tile; j++) {
      const y = ty * tile + j; if (y >= H) break;
      for (let i = 0; i < tile; i++) {
        const x = tx * tile + i; if (x >= W) break;
        let a = 0, b = 0, c = 0;
        for (let k = -r; k <= r; k++) { const o = ((j + r + k) * tile + i) * 3, w = kern[k + r]; a += tmp[o] * w; b += tmp[o + 1] * w; c += tmp[o + 2] * w; }
        const q = (y * W + x) * 4;
        err += (a - data[q]) ** 2 + (b - data[q + 1]) ** 2 + (c - data[q + 2]) ** 2;
      }
    }
    return err;
  };
  const take = new Uint8Array(tw * th);
  for (let ty = 0; ty < th; ty++) for (let tx = 0; tx < tw; tx++) {
    if (!dirty[ty * tw + tx]) continue;
    const eO = tileError(LO, tx, ty), eS = tileError(LS, tx, ty);
    if (eS < margin * eO) take[ty * tw + tx] = 1;
  }
  let moved = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x;
    if (LO[p] !== LS[p] && LS[p] >= 0 && LO[p] >= 0 && take[((y / tile) | 0) * tw + ((x / tile) | 0)]) { LO[p] = LS[p]; moved++; }
  }
  return moved;
}

/**
 * Hairlines hidden in an edge. A line about a pixel wide that runs right
 * beside a strong edge (an orange highlight just inside a red shape on white)
 * is so diluted that its pixels match a plain red–white edge blend by color
 * alone. Its shape gives it away: across the line the color rises away from
 * the body color and falls back on BOTH sides, which an anti-aliased edge
 * never does (that one keeps rising toward the other color). Such ridge pixels
 * take the palette color their deviation points at, provided the peak is a
 * plausible dilution of it (t in [tMin, tMax]), that color is in use nearby,
 * and the ridge pixels form a run at least `minLen` long. Returns pixels changed.
 */
export function ridgeLines(labels, lab, W, H, P, k, { w = 4, minDev = 0.035, drop = 0.5, reach = 24, tMin = 0.5, tMax = 1.4, maxRes = 0.6, minLen = 12, grow = 1, touch = 6, tLow = tMin, minLenWeak = 6, touchWeak = 9, bigArea = 180, bridge = 10, bridgeLean = 0.05, onBridge = null, rim = 2, edgeCos = 0.3, edgeOnly = false, edgeRes = 0.3, edgeMix = 0.5, onAccept = null, enclosedOnly = false, solidAnchors = true, edgeFirst = false, thinEnds = true, thinShare = 0.4 } = {}) {
  const N = W * H, orig = touch > 0 ? Int32Array.from(labels) : null;
  // where each color is in use (coarse grid)
  const g = Math.max(4, reach), gw = Math.ceil(W / g), gh = Math.ceil(H / g);
  const used = new Uint8Array(gw * gh * k);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const l = labels[y * W + x]; if (l >= 0) used[(((y / g) | 0) * gw + ((x / g) | 0)) * k + l] = 1; }
  const near = (x, y, c) => {
    const gx = (x / g) | 0, gy = (y / g) | 0;
    for (let j = Math.max(0, gy - 1); j <= Math.min(gh - 1, gy + 1); j++) for (let i = Math.max(0, gx - 1); i <= Math.min(gw - 1, gx + 1); i++) if (used[(j * gw + i) * k + c]) return true;
    return false;
  };
  const mixCache = new Map();
  const mixOk = (c, body, T) => { // true when c lies away from T as seen from the body color
    const key = (c * 4096 + body) * 4096 + T;
    let v = mixCache.get(key);
    if (v === undefined) {
      const ax = P[c * 3] - P[body * 3], ay = P[c * 3 + 1] - P[body * 3 + 1], az = P[c * 3 + 2] - P[body * 3 + 2];
      const bx = P[T * 3] - P[body * 3], by = P[T * 3 + 1] - P[body * 3 + 1], bz = P[T * 3 + 2] - P[body * 3 + 2];
      const na = Math.hypot(ax, ay, az), nb = Math.hypot(bx, by, bz);
      v = na > 1e-6 && nb > 1e-6 && (ax * bx + ay * by + az * bz) / (na * nb) < edgeCos;
      mixCache.set(key, v);
    }
    return v;
  };
  const d1 = Math.max(1, Math.round(w * 0.7071));
  const dirs = [[w, 0], [0, w], [d1, d1], [d1, -d1]];
  const pick = new Int32Array(N).fill(-1), tt = new Float32Array(N);
  for (let y = w; y < H - w; y++) for (let x = w; x < W - w; x++) {
    const p = y * W + x, b = labels[p];
    if (b < 0) continue;
    const o = p * 3, b3 = b * 3;
    const dx = lab[o] - P[b3], dy = lab[o + 1] - P[b3 + 1], dz = lab[o + 2] - P[b3 + 2];
    const dn = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dn < minDev) continue;
    const proj = (q) => ((lab[q * 3] - P[b3]) * dx + (lab[q * 3 + 1] - P[b3 + 1]) * dy + (lab[q * 3 + 2] - P[b3 + 2]) * dz) / dn;
    let ridge = false, fl1 = -1, fl2 = -1;
    for (const [i, j] of dirs) {
      // each side: the lower of two samples (at w and at two thirds of it), so a narrow dark rim counts
      const i2 = Math.round(i * 0.67), j2 = Math.round(j * 0.67);
      if (Math.min(proj(p + j * W + i), proj(p + j2 * W + i2)) > drop * dn) continue;
      if (Math.min(proj(p - j * W - i), proj(p - j2 * W - i2)) > drop * dn) continue;
      ridge = true; fl1 = labels[p + j * W + i]; fl2 = labels[p - j * W - i]; break;
    }
    if (!ridge || edgeOnly) {
      // Second look, for a line that hugs an edge. Its pixels lean toward the color across the edge
      // as well as toward the line color, so "which way does it deviate" points partly outside and
      // the outside flank never falls. Measured along the line color alone the ridge is plain: the
      // amount of line color rises and falls back on both sides. Only for a line color that points
      // away from the outside color (it cannot be the edge's own blend).
      let eb = -1, er = edgeRes, et = 0;
      for (let c = 0; (edgeOnly || edgeFirst) && c < k; c++) {
        if (c === b) continue;
        const ux = P[c * 3] - P[b3], uy = P[c * 3 + 1] - P[b3 + 1], uz = P[c * 3 + 2] - P[b3 + 2];
        const u2 = ux * ux + uy * uy + uz * uz;
        if (u2 < 1e-6) continue;
        const un = Math.sqrt(u2), a0 = (dx * ux + dy * uy + dz * uz) / un;
        if (a0 < 0.7 * minDev || a0 / un < 0.6 * tLow) continue;
        const along = (q) => ((lab[q * 3] - P[b3]) * ux + (lab[q * 3 + 1] - P[b3 + 1]) * uy + (lab[q * 3 + 2] - P[b3 + 2]) * uz) / un;
        for (const [i, j] of dirs) {
          const i2 = Math.round(i * 0.67), j2 = Math.round(j * 0.67);
          if (Math.min(along(p + j * W + i), along(p + j2 * W + i2)) > drop * a0) continue;
          if (Math.min(along(p - j * W - i), along(p - j2 * W - i2)) > drop * a0) continue;
          for (const T of [labels[p + j * W + i], labels[p - j * W - i]]) {
            if (T < 0 || T === b || T === c || mixOk(c, b, T) !== true) continue;
            const vx = P[T * 3] - P[b3], vy = P[T * 3 + 1] - P[b3 + 1], vz = P[T * 3 + 2] - P[b3 + 2];
            const uv = ux * vx + uy * vy + uz * vz, v2 = vx * vx + vy * vy + vz * vz, det = u2 * v2 - uv * uv;
            if (det < 1e-12) continue;
            const du = dx * ux + dy * uy + dz * uz, dv = dx * vx + dy * vy + dz * vz;
            const t2 = (du * v2 - dv * uv) / det, s2 = (dv * u2 - du * uv) / det;
            if (t2 < tLow || t2 > tMax || s2 < 0 || s2 > edgeMix) continue;
            const rx = dx - t2 * ux - s2 * vx, ry = dy - t2 * uy - s2 * vy, rz = dz - t2 * uz - s2 * vz, r2 = Math.sqrt(rx * rx + ry * ry + rz * rz) / dn;
            if (r2 < er && near(x, y, c)) { er = r2; eb = c; et = t2; }
          }
          if (eb === c) break;
        }
      }
      if (eb >= 0) { pick[p] = eb; tt[p] = et; }
      continue;
    }
    if (edgeOnly) continue; // this pass is only for lines that hug an edge
    let best = -1, br = maxRes, bt = 0;
    for (let c = 0; c < k; c++) {
      if (c === b) continue;
      const ux = P[c * 3] - P[b3], uy = P[c * 3 + 1] - P[b3 + 1], uz = P[c * 3 + 2] - P[b3 + 2];
      const u2 = ux * ux + uy * uy + uz * uz;
      if (u2 < 1e-6) continue;
      // A line beside an edge is diluted by the color across that edge as well as by its own
      // shape. Where the line color could not be a blend of the two (see couldBlend below), the
      // pixel is read as body + t * line + s * outside, which is what such a rim looks like.
      let tUse = (dx * ux + dy * uy + dz * uz) / u2, rUse = Infinity;
      if (tUse >= tLow && tUse <= tMax) { const rx = dx - tUse * ux, ry = dy - tUse * uy, rz = dz - tUse * uz; rUse = Math.sqrt(rx * rx + ry * ry + rz * rz) / dn; }
      if (edgeFirst) for (const T of [fl1, fl2]) {
        if (T < 0 || T === b || T === c || mixOk(c, b, T) !== true) continue;
        const vx = P[T * 3] - P[b3], vy = P[T * 3 + 1] - P[b3 + 1], vz = P[T * 3 + 2] - P[b3 + 2];
        const uv = ux * vx + uy * vy + uz * vz, v2 = vx * vx + vy * vy + vz * vz, det = u2 * v2 - uv * uv;
        if (det < 1e-12) continue;
        const du = dx * ux + dy * uy + dz * uz, dv = dx * vx + dy * vy + dz * vz;
        const t2 = (du * v2 - dv * uv) / det, s2 = (dv * u2 - du * uv) / det;
        if (t2 < tLow || t2 > tMax || s2 < 0 || s2 > 0.5) continue;
        const rx = dx - t2 * ux - s2 * vx, ry = dy - t2 * uy - s2 * vy, rz = dz - t2 * uz - s2 * vz, r2 = Math.sqrt(rx * rx + ry * ry + rz * rz) / dn;
        if (r2 < rUse) { rUse = r2; tUse = t2; }
      }
      if (rUse < br && near(x, y, c)) { br = rUse; best = c; bt = tUse; }
    }
    if (best >= 0) { pick[p] = best; tt[p] = bt; }
  }
  // runs of ridge pixels of one color (8-connected); short ones are noise
  const seen = new Uint8Array(N), stack = [], runs = [];
  let total = 0;
  for (let s0 = 0; s0 < N; s0++) {
    if (pick[s0] < 0 || seen[s0]) continue;
    const c = pick[s0], run = [];
    let x0 = W, x1 = 0, y0 = H, y1 = 0, sx0 = W, sx1 = -1, sy0 = H, sy1 = -1;
    stack.push(s0); seen[s0] = 1;
    while (stack.length) {
      const p = stack.pop(); run.push(p);
      const y = (p / W) | 0, x = p - y * W;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (tt[p] >= tMin) { if (x < sx0) sx0 = x; if (x > sx1) sx1 = x; if (y < sy0) sy0 = y; if (y > sy1) sy1 = y; }
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const xx = x + i, yy = y + j;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const q = yy * W + xx;
        if (!seen[q] && pick[q] === c) { seen[q] = 1; stack.push(q); }
      }
    }
    const len = Math.max(x1 - x0, y1 - y0) + 1, slen = sx1 < 0 ? 0 : Math.max(sx1 - sx0, sy1 - sy0) + 1;
    if (len >= Math.min(minLen, minLenWeak)) runs.push({ c, run, len, strong: slen >= minLen });
  }
  // A clear run (peak at least tMin of the way to the color) must continue a visible line of that
  // color. A faint run (down to tLow) is taken only as the continuation of something solid: a
  // sizeable piece of that color, or a run already accepted.
  // solid anchors on a coarse grid (cell = touchWeak): pieces of at least bigArea pixels, then accepted runs
  const ag = Math.max(2, touchWeak), agw = Math.ceil(W / ag), agh = Math.ceil(H / ag), anchors = new Set();
  const mark = (p, c) => { const y = (p / W) | 0, x = p - y * W; anchors.add((((y / ag) | 0) * agw + ((x / ag) | 0)) * k + c); };
  if (orig && tLow < tMin && solidAnchors) {
    const vis = new Uint8Array(N), st = [];
    for (let s0 = 0; s0 < N; s0++) {
      if (vis[s0] || orig[s0] < 0) continue;
      const c = orig[s0], got = [s0];
      vis[s0] = 1; st.push(s0);
      while (st.length) {
        const p = st.pop(), y = (p / W) | 0, x = p - y * W;
        if (x > 0 && !vis[p - 1] && orig[p - 1] === c) { vis[p - 1] = 1; st.push(p - 1); got.push(p - 1); }
        if (x < W - 1 && !vis[p + 1] && orig[p + 1] === c) { vis[p + 1] = 1; st.push(p + 1); got.push(p + 1); }
        if (y > 0 && !vis[p - W] && orig[p - W] === c) { vis[p - W] = 1; st.push(p - W); got.push(p - W); }
        if (y < H - 1 && !vis[p + W] && orig[p + W] === c) { vis[p + W] = 1; st.push(p + W); got.push(p + W); }
      }
      // only modest pieces are worth marking: a huge area is a surface, and anything beside it is its edge
      if (got.length >= bigArea && got.length <= 400 * bigArea) for (const p of got) mark(p, c);
    }
  }
  const touches = (r, reachPx, weak) => {
    for (const p of r.run) {
      const y = (p / W) | 0, x = p - y * W;
      if (weak) {
        const gx = (x / ag) | 0, gy = (y / ag) | 0;
        for (let j = Math.max(0, gy - 1); j <= Math.min(agh - 1, gy + 1); j++) for (let i = Math.max(0, gx - 1); i <= Math.min(agw - 1, gx + 1); i++) if (anchors.has((j * agw + i) * k + r.c)) return true;
        continue;
      }
      for (let yy = Math.max(0, y - reachPx); yy <= Math.min(H - 1, y + reachPx); yy++) for (let xx = Math.max(0, x - reachPx); xx <= Math.min(W - 1, x + reachPx); xx++) if (orig[yy * W + xx] === r.c) return true;
    }
    return false;
  };
  // A third kind of anchor: the visible end of a thin line, whatever it belongs to. A black line
  // between teeth is part of the one black outline of the whole drawing, far too large to be a
  // "modest piece", yet where it runs between the teeth it is plainly a line. A faint run whose
  // END lies beside line-colored pixels that are thin there (the color fills only a small part of
  // their surroundings) continues that line.
  const thinMemo = new Map(), tr = Math.max(2, w + 1);
  const locallyThin = (q, c) => {
    let v = thinMemo.get(q);
    if (v === undefined) {
      const y = (q / W) | 0, x = q - y * W;
      let n = 0, tot = 0;
      for (let yy = Math.max(0, y - tr); yy <= Math.min(H - 1, y + tr); yy++) for (let xx = Math.max(0, x - tr); xx <= Math.min(W - 1, x + tr); xx++) { tot++; if (orig[yy * W + xx] === c) n++; }
      v = n <= thinShare * tot;
      thinMemo.set(q, v);
    }
    return v;
  };
  const continuesThin = (r) => {
    if (!thinEnds || !orig) return false;
    const run = r.run, c = r.c;
    let mx = 0, my = 0;
    for (const p of run) { mx += p % W; my += (p / W) | 0; }
    mx /= run.length; my /= run.length;
    const far = (fx, fy) => { let best = run[0], bd = -1; for (const p of run) { const d = (p % W - fx) ** 2 + (((p / W) | 0) - fy) ** 2; if (d > bd) { bd = d; best = p; } } return best; };
    const e1 = far(mx, my), e2 = far(e1 % W, (e1 / W) | 0), rr = Math.max(2, touch);
    for (const e of [e1, e2]) {
      const ex = e % W, ey = (e / W) | 0;
      for (let yy = Math.max(0, ey - rr); yy <= Math.min(H - 1, ey + rr); yy++) for (let xx = Math.max(0, ex - rr); xx <= Math.min(W - 1, ex + rr); xx++) { const q = yy * W + xx; if (orig[q] === c && locallyThin(q, c)) return true; }
    }
    return false;
  };
  const accepted = [], rid = new Int32Array(N);
  // Openings. An edge-hugging line is the rim of an opening when the color across the edge belongs
  // to a region the shape encloses: a piece smaller than the shape, lying inside the shape's own
  // bounding box (the counter of a letter). A line facing the open background is the shape's
  // outer outline; with `enclosedOnly` that one is left out.
  let cmp = null, cInfo = null;
  const buildComps = () => {
    cmp = new Int32Array(N).fill(-1); cInfo = [];
    const st = [];
    for (let s0 = 0; s0 < N; s0++) {
      if (cmp[s0] !== -1) continue;
      const L = labels[s0], id = cInfo.length, inf = { area: 0, x0: W, y0: H, x1: 0, y1: 0 };
      cmp[s0] = id; st.push(s0);
      while (st.length) {
        const p = st.pop(), y = (p / W) | 0, x = p - y * W;
        inf.area++; if (x < inf.x0) inf.x0 = x; if (x > inf.x1) inf.x1 = x; if (y < inf.y0) inf.y0 = y; if (y > inf.y1) inf.y1 = y;
        if (x > 0 && cmp[p - 1] === -1 && labels[p - 1] === L) { cmp[p - 1] = id; st.push(p - 1); }
        if (x < W - 1 && cmp[p + 1] === -1 && labels[p + 1] === L) { cmp[p + 1] = id; st.push(p + 1); }
        if (y > 0 && cmp[p - W] === -1 && labels[p - W] === L) { cmp[p - W] = id; st.push(p - W); }
        if (y < H - 1 && cmp[p + W] === -1 && labels[p + W] === L) { cmp[p + W] = id; st.push(p + W); }
      }
      cInfo.push(inf);
    }
  };
  const facesOpening = (r) => {
    if (!cmp) buildComps();
    const c = r.c, votes = new Map();
    let bodyComp = -1, bodyN = 0;
    const bc = new Map();
    for (const p of r.run) { const id = cmp[p]; if (labels[p] !== c) { const n = (bc.get(id) || 0) + 1; bc.set(id, n); if (n > bodyN) { bodyN = n; bodyComp = id; } } }
    if (bodyComp < 0) return false;
    const B = cInfo[bodyComp], bl = labels[r.run.find((p) => cmp[p] === bodyComp)], R = w + 1;
    let inN = 0, outN = 0;
    for (let q = 0; q < r.run.length; q += 2) {
      const p = r.run[q], y = (p / W) | 0, x = p - y * W;
      for (let jj = -R; jj <= R; jj += 2) for (let ii = -R; ii <= R; ii += 2) {
        const xx = x + ii, yy = y + jj;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const n = yy * W + xx, l = labels[n];
        if (l === c || l === bl || l < 0) continue;
        const o = cInfo[cmp[n]];
        if (o.area < B.area && o.x0 >= B.x0 - 1 && o.x1 <= B.x1 + 1 && o.y0 >= B.y0 - 1 && o.y1 <= B.y1 + 1) inN++; else outN++;
      }
    }
    return inN > 0 && inN >= 3 * outN;
  };
  // A hidden hairline has a strip of its shape between it and the color outside: line color is
  // never placed within `rim` pixels of a third color (that would be the edge's own anti-aliasing).
  const rimOffs = [];
  for (let jj = -rim; jj <= rim; jj++) for (let ii = -rim; ii <= rim; ii++) if (ii * ii + jj * jj <= rim * rim) rimOffs.push([ii, jj]);
  // ...unless the line color could not be that anti-aliasing: a blend of the shape and the color
  // outside lies between the two, so a line color that points AWAY from the outside color (a dark
  // rim on a red shape against white) is a drawn line even when it hugs the edge.
  const blendCache = new Map();
  const couldBlend = (c, body, l) => {
    if (l < 0 || body < 0) return true;
    const key = (c * 4096 + body) * 4096 + l;
    let v = blendCache.get(key);
    if (v === undefined) {
      const ax = P[c * 3] - P[body * 3], ay = P[c * 3 + 1] - P[body * 3 + 1], az = P[c * 3 + 2] - P[body * 3 + 2];
      const bx = P[l * 3] - P[body * 3], by = P[l * 3 + 1] - P[body * 3 + 1], bz = P[l * 3 + 2] - P[body * 3 + 2];
      const na = Math.hypot(ax, ay, az), nb = Math.hypot(bx, by, bz);
      v = !(na > 1e-6 && nb > 1e-6) || (ax * bx + ay * by + az * bz) / (na * nb) >= edgeCos;
      blendCache.set(key, v);
    }
    return v;
  };
  const atEdge = (p, c, body) => {
    if (rim <= 0) return false;
    const y = (p / W) | 0, x = p - y * W;
    for (const [ii, jj] of rimOffs) { const xx = x + ii, yy = y + jj; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const l = orig ? orig[yy * W + xx] : labels[yy * W + xx]; if (l !== c && l !== body && couldBlend(c, body, l)) return true; }
    return false;
  };
  const accept = (r) => {
    const c = r.c, run = r.run;
    r.done = true;
    if (enclosedOnly && !facesOpening(r)) return;
    if (onAccept) { let sx = 0, sy = 0, st = 0; for (const p of run) { sx += p % W; sy += (p / W) | 0; st += tt[p]; } onAccept({ x: sx / run.length, y: sy / run.length, c, len: r.len, px: run.length, t: st / run.length, strong: r.strong }); }
    { // the color this run lies in (most common label under it)
      const cnt = new Map();
      for (const p of run) if (labels[p] !== c) cnt.set(labels[p], (cnt.get(labels[p]) || 0) + 1);
      let bb = -1, bn = 0;
      for (const [l, n] of cnt) if (n > bn) { bn = n; bb = l; }
      r.body = bb; r.id = accepted.push(r);
      for (const p of run) rid[p] = r.id;
    }
    for (const p of run) mark(p, c);
    let front = run;
    for (const p of run) { if (labels[p] !== c && !atEdge(p, c, r.body)) { labels[p] = c; total++; } }
    // widen to the line's body: neighbours leaning at least half as far toward the color
    for (let it = 0; it < grow; it++) {
      const next = [];
      for (const p of front) {
        const y = (p / W) | 0, x = p - y * W;
        for (const q of [p - 1, p + 1, p - W, p + W]) {
          if (q < 0 || q >= N || (q === p - 1 && x === 0) || (q === p + 1 && x === W - 1)) continue;
          const b = labels[q];
          if (b < 0 || b === c) continue;
          const b3 = b * 3, o = q * 3;
          const ux = P[c * 3] - P[b3], uy = P[c * 3 + 1] - P[b3 + 1], uz = P[c * 3 + 2] - P[b3 + 2];
          const u2 = ux * ux + uy * uy + uz * uz;
          if (u2 < 1e-6) continue;
          const t = ((lab[o] - P[b3]) * ux + (lab[o + 1] - P[b3 + 1]) * uy + (lab[o + 2] - P[b3 + 2]) * uz) / u2;
          const rx = lab[o] - P[b3] - t * ux, ry = lab[o + 1] - P[b3 + 1] - t * uy, rz = lab[o + 2] - P[b3 + 2] - t * uz;
          if (t >= 0.5 * tt[p] && t >= 0.6 * tMin && Math.sqrt(rx * rx + ry * ry + rz * rz) <= maxRes * t * Math.sqrt(u2)) { if (atEdge(q, c, r.body)) continue; labels[q] = c; tt[q] = tt[p]; rid[q] = r.id; next.push(q); total++; }
        }
      }
      front = next;
    }
  };
  if (orig) {
    for (const r of runs) if (r.strong && touches(r, touch, false)) accept(r);
    for (let round = 0, more = true; more && round < 6; round++) {
      more = false;
      for (const r of runs) if (!r.done && !r.strong && r.len >= minLenWeak && (touches(r, touchWeak, true) || continuesThin(r))) { accept(r); more = true; }
    }
  } else for (const r of runs) if (r.strong) accept(r);
  // One line, not pieces: where the end of an accepted run points at more of the same color a
  // short way ahead, with nothing but the run's own background between them, the gap is drawn in.
  if (bridge > 0) for (const r of accepted) {
    if (r.body < 0 || r.run.length < 3) continue;
    const c = r.c, run = r.run;
    let mx = 0, my = 0;
    for (const p of run) { mx += p % W; my += (p / W) | 0; }
    mx /= run.length; my /= run.length;
    const far = (fx, fy) => { let best = run[0], bd = -1; for (const p of run) { const d = (p % W - fx) ** 2 + (((p / W) | 0) - fy) ** 2; if (d > bd) { bd = d; best = p; } } return best; };
    const e1 = far(mx, my), e2 = far(e1 % W, (e1 / W) | 0);
    for (const [e, o] of [[e1, e2], [e2, e1]]) {
      const ex = e % W, ey = (e / W) | 0;
      // direction of the line at this end: from the run's pixels a little way back
      let bx = 0, by = 0, bn = 0;
      for (const p of run) { const d = Math.hypot(p % W - ex, ((p / W) | 0) - ey); if (d >= 3 && d <= 12) { bx += p % W; by += (p / W) | 0; bn++; } }
      if (!bn) { bx = o % W; by = (o / W) | 0; bn = 1; }
      let ux = ex - bx / bn, uy = ey - by / bn;
      const ul = Math.hypot(ux, uy);
      if (ul < 1) continue;
      ux /= ul; uy /= ul;
      let target = -1, td = Infinity, joined = false;
      for (let yy = Math.max(0, ey - bridge); yy <= Math.min(H - 1, ey + bridge) && !joined; yy++) for (let xx = Math.max(0, ex - bridge); xx <= Math.min(W - 1, ex + bridge); xx++) {
        const q = yy * W + xx;
        if (labels[q] !== c || rid[q] === r.id) continue;
        const dx = xx - ex, dy = yy - ey, d = Math.hypot(dx, dy);
        if (d < 2.5) { joined = true; break; } // already touching
        if (d > bridge || (dx * ux + dy * uy) / d < 0.3) continue; // ahead, within about 70 degrees
        if (d < td) { td = d; target = q; }
      }
      if (joined || target < 0) continue;
      const tx = target % W, ty = (target / W) | 0, steps = Math.ceil(td * 2), path = [];
      let clear = true;
      for (let k2 = 1; k2 < steps && clear; k2++) {
        const q = Math.round(ey + ((ty - ey) * k2) / steps) * W + Math.round(ex + ((tx - ex) * k2) / steps);
        if (labels[q] === c) continue;
        if (labels[q] !== r.body) clear = false; else path.push(q);
      }
      if (!clear) continue;
      // The gap must show the line. A hairline that fades still leaves a trace of its color all
      // the way across; a gap in which even one pixel is plain background is where the line
      // ends. (The faded tip of a wedge can read as a faint line of a color between the wedge's
      // and the background's; joined across clean background to a shape of that color, it left
      // a hairline sticking out of the shape.) Each gap pixel is read with its four neighbours,
      // which is the width the join is drawn with.
      if (bridgeLean > 0) {
        const b3 = r.body * 3, ux2 = P[c * 3] - P[b3], uy2 = P[c * 3 + 1] - P[b3 + 1], uz2 = P[c * 3 + 2] - P[b3 + 2], u22 = ux2 * ux2 + uy2 * uy2 + uz2 * uz2;
        let shown = u22 > 1e-9;
        for (let k2 = 0; k2 < path.length && shown; k2++) {
          const q = path[k2];
          let lean = -Infinity;
          for (const n of [q, q - 1, q + 1, q - W, q + W]) {
            if (n < 0 || n >= N) continue;
            const o = n * 3, t = ((lab[o] - P[b3]) * ux2 + (lab[o + 1] - P[b3 + 1]) * uy2 + (lab[o + 2] - P[b3 + 2]) * uz2) / u22;
            if (t > lean) lean = t;
          }
          if (lean < bridgeLean) shown = false;
        }
        if (onBridge) onBridge({ x: ex, y: ey, tx, ty, c, body: r.body, gap: td, joined: shown });
        if (!shown) continue;
      }
      for (const q of path) for (const n of [q, q - 1, q + 1, q - W, q + W]) if (n >= 0 && n < N && labels[n] === r.body && !atEdge(n, c, r.body)) { labels[n] = c; rid[n] = r.id; total++; }
    }
  }
  return total;
}

/**
 * One line, not pieces. After cleanup a thin line can end a pixel or two short
 * of the rest of itself (where a hairline turns a corner into a wider band of
 * the same color). A thin piece whose end points at more of its own color a
 * short way ahead, with a single other color in between, is joined to it with
 * a stroke of its own width. The gap must be small against the piece's length,
 * so the dashes of a dashed line stay dashes. Returns pixels changed.
 */
export function joinLineEnds(labels, W, H, { maxWidth = 6.6, minArea = 30, gap = 9, gapFrac = 0.4, rim = 2, lab = null, P = null, rgb = null, PR = null, evidence = 0.4, straight = 0.9, straightOther = 0.7, straightLean = -0.1, log = null } = {}) {
  const N = W * H, comp = new Int32Array(N).fill(-1), stack = [];
  let total = 0, nc = 0;
  const pieces = [];
  for (let s0 = 0; s0 < N; s0++) {
    if (comp[s0] !== -1 || labels[s0] < 0) continue;
    const c = labels[s0], id = nc++, run = [];
    let per = 0;
    comp[s0] = id; stack.push(s0);
    while (stack.length) {
      const p = stack.pop(), y = (p / W) | 0, x = p - y * W;
      run.push(p);
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q < 0 || labels[q] !== c) { per++; continue; }
        if (comp[q] === -1) { comp[q] = id; stack.push(q); }
      }
    }
    if (run.length >= minArea && run.length <= 4000 * minArea && (2 * run.length) / per <= maxWidth) pieces.push({ c, id, run, width: (2 * run.length) / per });
  }
  const pieceOf = new Map();
  for (const r of pieces) pieceOf.set(r.id, r);
  for (const r of pieces) {
    const { c, run } = r;
    let mx = 0, my = 0;
    for (const p of run) { mx += p % W; my += (p / W) | 0; }
    mx /= run.length; my /= run.length;
    const far = (fx, fy) => { let best = run[0], bd = -1; for (const p of run) { const d = (p % W - fx) ** 2 + (((p / W) | 0) - fy) ** 2; if (d > bd) { bd = d; best = p; } } return best; };
    const e1 = far(mx, my), e2 = far(e1 % W, (e1 / W) | 0);
    const length = Math.hypot(e1 % W - e2 % W, ((e1 / W) | 0) - ((e2 / W) | 0));
    const reach = Math.min(gap, gapFrac * length);
    if (reach < 2) continue;
    const R = Math.ceil(reach);
    for (const e of [e1, e2]) {
      const ex = e % W, ey = (e / W) | 0;
      let bx = 0, by = 0, bn = 0;
      for (const p of run) { const d = Math.hypot(p % W - ex, ((p / W) | 0) - ey); if (d >= 3 && d <= 12) { bx += p % W; by += (p / W) | 0; bn++; } }
      if (!bn) continue;
      let ux = ex - bx / bn, uy = ey - by / bn;
      const ul = Math.hypot(ux, uy);
      if (ul < 1) continue;
      ux /= ul; uy /= ul;
      const ux0 = ux, uy0 = uy;
      let target = -1, td = Infinity;
      for (let yy = Math.max(0, ey - R); yy <= Math.min(H - 1, ey + R); yy++) for (let xx = Math.max(0, ex - R); xx <= Math.min(W - 1, ex + R); xx++) {
        const q = yy * W + xx;
        if (labels[q] !== c || comp[q] === r.id) continue;
        const dx = xx - ex, dy = yy - ey, d = Math.hypot(dx, dy);
        if (d > reach || d < 1 || (dx * ux + dy * uy) / d < 0.3) continue;
        if (d < td) { td = d; target = q; }
      }
      if (target < 0) continue;
      const tx = target % W, ty = (target / W) | 0, steps = Math.ceil(td * 2), path = [];
      let body = -2, clear = true;
      for (let k2 = 1; k2 < steps && clear; k2++) {
        const q = Math.round(ey + ((ty - ey) * k2) / steps) * W + Math.round(ex + ((tx - ex) * k2) / steps);
        if (labels[q] === c) continue;
        if (body === -2) body = labels[q];
        if (labels[q] !== body || body < 0) clear = false; else path.push(q);
      }
      if (!clear || !path.length) continue;
      // The gap must show the line itself, however faintly: its pixels lean from the color they
      // were given toward the line color. A gap of plain background between a line's end and
      // another shape of the same color (an arc that stops short of a shadow) is a real gap.
      if (lab && P && body >= 0) {
        const ux = P[c * 3] - P[body * 3], uy = P[c * 3 + 1] - P[body * 3 + 1], uz = P[c * 3 + 2] - P[body * 3 + 2], u2 = ux * ux + uy * uy + uz * uz;
        let sum = 0, low = Infinity;
        // (how much of each gap pixel is the line's color is a matter of coverage, so it is measured
        // in sRGB, where the blending happened: a pixel two thirds covered by a dark line reads as
        // "half white" in a perceptual space, which once let two teeth be joined across the line between them)
        const cover = rgb && PR ? (q) => { const o = q * 4, ar = PR[body * 3], ag = PR[body * 3 + 1], ab = PR[body * 3 + 2], dr = PR[c * 3] - ar, dg = PR[c * 3 + 1] - ag, db = PR[c * 3 + 2] - ab, l2 = dr * dr + dg * dg + db * db; return l2 > 1 ? ((rgb[o] - ar) * dr + (rgb[o + 1] - ag) * dg + (rgb[o + 2] - ab) * db) / l2 : 0; } : null;
        for (const q of path) { const tq = cover ? cover(q) : u2 > 1e-9 ? ((lab[q * 3] - P[body * 3]) * ux + (lab[q * 3 + 1] - P[body * 3 + 1]) * uy + (lab[q * 3 + 2] - P[body * 3 + 2]) * uz) / u2 : 0; sum += tq; if (tq < low) low = tq; }
        const mean = sum / path.length;
        // ...unless the join is a plain continuation: the gap lies straight ahead of this end, and
        // the piece across it is itself a thin line that carries on in the same direction (a
        // highlight line that fades out for a pixel or two just before its corner). A line's end
        // that merely points near another shape (an arc beside a shadow) does not line up.
        let ahead = false;
        const other = pieceOf.get(comp[target]);
        if (other && mean >= straightLean) {
          // measured between the middles of the two ends (the nearest pixels are corners, which
          // would make a sideways step look straighter than it is)
          const mid = (run2, cx0, cy0, rr) => { let ax = 0, ay = 0, an = 0; for (const p of run2) { const px2 = p % W, py2 = (p / W) | 0; if (Math.hypot(px2 - cx0, py2 - cy0) <= rr) { ax += px2; ay += py2; an++; } } return an ? [ax / an, ay / an] : [cx0, cy0]; };
          const m1 = mid(run, ex, ey, Math.max(1.5, r.width)), m2 = mid(other.run, tx, ty, Math.max(1.5, other.width));
          const gl = Math.hypot(m2[0] - m1[0], m2[1] - m1[1]) || 1, gx = (m2[0] - m1[0]) / gl, gy = (m2[1] - m1[1]) / gl;
          let d1x = m1[0] - bx / bn, d1y = m1[1] - by / bn;
          const d1l = Math.hypot(d1x, d1y) || 1;
          d1x /= d1l; d1y /= d1l;
          let ox = 0, oy = 0, on = 0;
          for (const p of other.run) { const d = Math.hypot(p % W - tx, ((p / W) | 0) - ty); if (d >= 3 && d <= 12) { ox += p % W; oy += (p / W) | 0; on++; } }
          if (on) {
            let vx = ox / on - m2[0], vy = oy / on - m2[1];
            const vl = Math.hypot(vx, vy);
            if (vl >= 1) { vx /= vl; vy /= vl; ahead = gx * d1x + gy * d1y >= straight && vx * d1x + vy * d1y >= straightOther; }
          }
        }
        if (log) log(ex, ey, c, path.length, mean, low, ahead);
        if (mean < evidence && !ahead) continue;
      }
      // The join keeps clear of any third color (the rim between a highlight and the edge it follows
      // stays): full width where there is room, a single 4-connected pixel line where there is not.
      const rad = Math.max(1, Math.round(r.width / 2)), keep = rim;
      const free = (xx, yy) => {
        for (let j = -keep; j <= keep; j++) for (let i = -keep; i <= keep; i++) {
          const x2 = xx + i, y2 = yy + j;
          if (x2 < 0 || y2 < 0 || x2 >= W || y2 >= H) continue;
          const l = labels[y2 * W + x2];
          if (l !== c && l !== body) return false;
        }
        return true;
      };
      let prev = e;
      for (const q of path) {
        const qy = (q / W) | 0, qx = q - qy * W, py = (prev / W) | 0, px2 = prev - py * W;
        if (qx !== px2 && qy !== py) { const n = qy * W + px2; if (labels[n] === body) { labels[n] = c; comp[n] = r.id; total++; } } // close the diagonal step
        prev = q;
        if (labels[q] === body) { labels[q] = c; comp[q] = r.id; total++; }
        for (let j = -rad; j <= rad; j++) for (let i = -rad; i <= rad; i++) {
          if (i * i + j * j > rad * rad) continue;
          const xx = qx + i, yy = qy + j;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const n = yy * W + xx;
          if (labels[n] === body && free(xx, yy)) { labels[n] = c; comp[n] = r.id; total++; }
        }
      }
    }
  }
  return total;
}

/**
 * A rim that survives. A highlight line drawn just inside a shape's edge has a
 * strip of the shape's own color between it and the edge. When that strip is
 * under a pixel wide it cannot be drawn: the two outlines cross and the line
 * appears to touch the neighbouring color. For a thin piece that lies almost
 * entirely in one color (its body), the part closer than `rim` to any third
 * color goes back to the body, and the piece grows by the same amount on its
 * far side, so the line keeps its width and moves clear. Thin pieces that
 * genuinely separate two colors (an outline between them) are left alone:
 * their boundary is not mostly one color. Returns pixels changed.
 */
export function keepRim(labels, W, H, { maxWidth = 9, minArea = 30, rim = 3, bodyShare = 0.7, maxLoss = 0.35, maxTouch = 0.05, regrow = true, P = null, minCos = 0.5 } = {}) {
  const N = W * H, comp = new Int32Array(N).fill(-1), stack = [];
  let total = 0, nc = 0;
  const pieces = [];
  for (let s0 = 0; s0 < N; s0++) {
    if (comp[s0] !== -1 || labels[s0] < 0) continue;
    const c = labels[s0], id = nc++, run = [], nb = new Map();
    let per = 0;
    comp[s0] = id; stack.push(s0);
    while (stack.length) {
      const p = stack.pop(), y = (p / W) | 0, x = p - y * W;
      run.push(p);
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q < 0) { per++; continue; }
        if (labels[q] !== c) { per++; nb.set(labels[q], (nb.get(labels[q]) || 0) + 1); continue; }
        if (comp[q] === -1) { comp[q] = id; stack.push(q); }
      }
    }
    if (run.length < minArea || run.length > 4000 * minArea || (2 * run.length) / per > maxWidth) continue;
    let body = -1, bn = 0;
    for (const [l, n] of nb) if (l >= 0 && n > bn) { bn = n; body = l; }
    // only a line that already sits clear of other colors nearly everywhere: this widens a rim, it does not invent one
    if (body >= 0 && bn >= bodyShare * per && per - bn <= maxTouch * per) pieces.push({ c, body, run });
  }
  const offs = [];
  for (let j = -rim; j <= rim; j++) for (let i = -rim; i <= rim; i++) if (i * i + j * j <= rim * rim) offs.push([i, j]);
  // A fringe is line color that a blend of the shape and the color outside it could produce: seen
  // from the body color, the line color lies in the direction of that third color. A shadow along
  // an edge points the other way and is never a fringe.
  const fringeCache = new Map();
  const fringeOf = (c, body, l) => {
    if (!P || l < 0) return true;
    const key = (c * 4096 + body) * 4096 + l;
    let v = fringeCache.get(key);
    if (v === undefined) {
      const ax = P[c * 3] - P[body * 3], ay = P[c * 3 + 1] - P[body * 3 + 1], az = P[c * 3 + 2] - P[body * 3 + 2];
      const bx = P[l * 3] - P[body * 3], by = P[l * 3 + 1] - P[body * 3 + 1], bz = P[l * 3 + 2] - P[body * 3 + 2];
      const na = Math.hypot(ax, ay, az), nb = Math.hypot(bx, by, bz);
      v = na > 1e-6 && nb > 1e-6 && (ax * bx + ay * by + az * bz) / (na * nb) >= minCos && na < nb;
      fringeCache.set(key, v);
    }
    return v;
  };
  const crowded = (x, y, c, body) => {
    for (const [i, j] of offs) {
      const xx = x + i, yy = y + j;
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const l = labels[yy * W + xx];
      if (l !== c && l !== body && fringeOf(c, body, l)) return true;
    }
    return false;
  };
  const reach = rim + 2;
  const nearOffs = [];
  for (let jj = -reach; jj <= reach; jj++) for (let ii = -reach; ii <= reach; ii++) if (ii * ii + jj * jj <= reach * reach) nearOffs.push([ii, jj]);
  const state = new Uint8Array(N), geo = new Uint16Array(N); // per piece: 1 core, 2 close to a third color, 3 close and reached from the core (geo = steps)
  for (const { c, body, run } of pieces) {
    let removed = [];
    if (regrow) { for (const p of run) if (crowded(p % W, (p / W) | 0, c, body)) removed.push(p); }
    else {
      // A fringe is a separate strand: line color hugging the edge (all of it within `reach` of the
      // third color) that hangs on the real line only here and there, with the shape's own color
      // in between. Where a piece simply reaches the edge, the part near the edge is joined to the
      // rest all along, and nothing is cut. So: mark what is near the edge, walk from the rest into
      // it by at most reach + 1 pixels, and what was not reached is the strand.
      let core = [];
      for (const p of run) {
        const y = (p / W) | 0, x = p - y * W;
        let close = false;
        for (const [ii, jj] of nearOffs) { const xx = x + ii, yy = y + jj; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const l = labels[yy * W + xx]; if (l !== c && l !== body && fringeOf(c, body, l)) { close = true; break; } }
        state[p] = close ? 2 : 1;
        if (!close) core.push(p);
      }
      if (core.length && core.length < run.length) {
        // steps from the rest of the piece into the part near the edge (8-connected, capped)
        const cap = 4 * reach;
        let front = core;
        for (const p of core) geo[p] = 0;
        for (let d = 1; d <= cap && front.length; d++) {
          const next = [];
          for (const p of front) {
            const y = (p / W) | 0, x = p - y * W;
            for (let jj = -1; jj <= 1; jj++) for (let ii = -1; ii <= 1; ii++) {
              const xx = x + ii, yy = y + jj;
              if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
              const q = yy * W + xx;
              if (state[q] === 2 && labels[q] === c) { state[q] = 3; geo[q] = d; next.push(q); }
            }
          }
          front = next;
        }
        // strand: the rest of the piece is near as the crow flies (across a strip of the body
        // color), but far or unreachable along the piece itself
        const look = 2 * rim + 2;
        for (const p of run) {
          if (state[p] !== 2 && state[p] !== 3) continue;
          const y = (p / W) | 0, x = p - y * W;
          let de = Infinity;
          for (let jj = -look; jj <= look; jj++) for (let ii = -look; ii <= look; ii++) {
            const xx = x + ii, yy = y + jj;
            if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
            if (state[yy * W + xx] === 1) { const d2 = ii * ii + jj * jj; if (d2 < de) de = d2; }
          }
          if (de === Infinity) continue;
          de = Math.sqrt(de);
          if (state[p] === 2 || geo[p] > 2 * de + 2) removed.push(p);
        }
      }
      for (const p of run) state[p] = 0;
    }
    if (!removed.length || removed.length > maxLoss * run.length) continue;
    for (const p of removed) labels[p] = body;
    total += removed.length;
    if (!regrow) continue;
    // grow back on the far side, layer by layer, near where the piece was cut
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (const p of removed) { const y = (p / W) | 0, x = p - y * W; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    x0 = Math.max(0, x0 - reach); y0 = Math.max(0, y0 - reach); x1 = Math.min(W - 1, x1 + reach); y1 = Math.min(H - 1, y1 + reach);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, nearCut = new Uint8Array(bw * bh);
    for (const p of removed) {
      const y = (p / W) | 0, x = p - y * W;
      for (let j = -reach; j <= reach; j++) for (let i = -reach; i <= reach; i++) {
        const xx = x + i - x0, yy = y + j - y0;
        if (xx >= 0 && yy >= 0 && xx < bw && yy < bh && i * i + j * j <= reach * reach) nearCut[yy * bw + xx] = 1;
      }
    }
    let budget = regrow ? removed.length : 0;
    for (let it = 0; it < rim && budget > 0; it++) {
      const layer = [];
      for (let yy = 0; yy < bh; yy++) for (let xx = 0; xx < bw; xx++) {
        if (!nearCut[yy * bw + xx]) continue;
        const x = xx + x0, y = yy + y0, p = y * W + x;
        if (labels[p] !== body) continue;
        if (!((x > 0 && labels[p - 1] === c) || (x < W - 1 && labels[p + 1] === c) || (y > 0 && labels[p - W] === c) || (y < H - 1 && labels[p + W] === c))) continue;
        if (!crowded(x, y, c, body)) layer.push(p);
      }
      if (!layer.length || layer.length > budget * 1.5) break;
      for (const p of layer) labels[p] = c;
      budget -= layer.length; total += layer.length;
    }
  }
  return total;
}

/**
 * Drawn strokes, redrawn. A highlight line is a stroke: a centerline of a few
 * straight runs and a width. The pixels give it ragged edges, a width that
 * wanders by a pixel and corners rounded by blur. For a thin piece lying in
 * one color (its body), the centerline is recovered by ordering the piece's
 * pixels along its length, cut into straight runs (each a least-squares line,
 * corners where consecutive lines meet), each run takes its median width, and
 * the piece is painted again as that band with mitred corners and square ends.
 * Left alone: pieces whose centerline curves (many small turns), pieces that
 * taper (the width changes along a run), branched pieces and outlines between
 * two colors. Returns pixels changed.
 */
export function straightenStrokes(labels, W, H, { maxWidth = 9, minArea = 60, minLen = 15, tol = 1.8, minRun = 9, minTurn = 25, maxRuns = 6, rim = 3, bodyShare = 0.7, taper = 0.45, step = 2, maxTouch = 0.08, log = null } = {}) {
  const N = W * H, comp = new Int32Array(N).fill(-1), stack = [];
  let total = 0, nc = 0;
  const pieces = [];
  for (let s0 = 0; s0 < N; s0++) {
    if (comp[s0] !== -1 || labels[s0] < 0) continue;
    const c = labels[s0], id = nc++, run = [], nb = new Map();
    let per = 0;
    comp[s0] = id; stack.push(s0);
    while (stack.length) {
      const p = stack.pop(), y = (p / W) | 0, x = p - y * W;
      run.push(p);
      for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
        if (q < 0) { per++; continue; }
        if (labels[q] !== c) { per++; nb.set(labels[q], (nb.get(labels[q]) || 0) + 1); continue; }
        if (comp[q] === -1) { comp[q] = id; stack.push(q); }
      }
    }
    if (run.length < minArea || run.length > 4000 * minArea || (2 * run.length) / per > maxWidth) continue;
    let body = -1, bn = 0;
    for (const [l, n] of nb) if (l >= 0 && n > bn) { bn = n; body = l; }
    if (body >= 0 && bn >= bodyShare * per && per - bn <= maxTouch * per) pieces.push({ c, body, run, id });
  }
  const dist = new Float32Array(N);
  const geodesic = (run, id, src) => { // 8-connected distances inside the piece (two-queue Dijkstra is overkill: widths are tiny)
    for (const p of run) dist[p] = Infinity;
    dist[src] = 0;
    let front = [src], far = src;
    while (front.length) {
      const next = [];
      for (const p of front) {
        const y = (p / W) | 0, x = p - y * W, d = dist[p];
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          if (!i && !j) continue;
          const xx = x + i, yy = y + j;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const q = yy * W + xx;
          if (comp[q] !== id) continue;
          const nd = d + (i && j ? 1.4142 : 1);
          if (nd < dist[q] - 1e-3) { dist[q] = nd; next.push(q); }
        }
      }
      front = next;
    }
    for (const p of run) if (dist[p] !== Infinity && dist[p] > dist[far]) far = p;
    return far;
  };
  const lsq = (pts, a, b) => {
    let cx = 0, cy = 0;
    for (let i = a; i <= b; i++) { cx += pts[i][0]; cy += pts[i][1]; }
    const n = b - a + 1; cx /= n; cy /= n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = a; i <= b; i++) { const dx = pts[i][0] - cx, dy = pts[i][1] - cy; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ux = Math.cos(th), uy = Math.sin(th);
    if ((pts[b][0] - pts[a][0]) * ux + (pts[b][1] - pts[a][1]) * uy < 0) { ux = -ux; uy = -uy; }
    return { cx, cy, ux, uy };
  };
  const meet = (A, B, fx, fy) => {
    const den = A.ux * B.uy - A.uy * B.ux;
    if (Math.abs(den) < 0.2) return [fx, fy];
    const t = ((B.cx - A.cx) * B.uy - (B.cy - A.cy) * B.ux) / den;
    return [A.cx + A.ux * t, A.cy + A.uy * t];
  };
  for (const { c, body, run, id } of pieces) {
    const why = (m) => { if (log) log(run[0] % W, (run[0] / W) | 0, run.length, m); };
    const e1 = geodesic(run, id, geodesic(run, id, run[0]));
    const end = geodesic(run, id, e1); // dist[] now measures from e1; `end` is the other tip
    const length = dist[end];
    if (!(length >= minLen) || length === Infinity) { why('short ' + length); continue; }
    // centerline: centroid and pixel count of each slice of geodesic distance
    const nb2 = Math.max(1, Math.ceil(length / step)), sx = new Float64Array(nb2), sy = new Float64Array(nb2), cnt = new Int32Array(nb2);
    for (const p of run) { const b = Math.min(nb2 - 1, (dist[p] / step) | 0); sx[b] += p % W; sy[b] += (p / W) | 0; cnt[b]++; }
    const trim = 2;
    if (nb2 < 2 * trim + 6) { why('few slices'); continue; }
    const pts = [], wid = [];
    let ok = true;
    for (let b = trim; b < nb2 - trim; b++) { if (!cnt[b]) { ok = false; break; } pts.push([sx[b] / cnt[b], sy[b] / cnt[b]]); wid.push(cnt[b] / step); }
    if (!ok) { why('empty slice'); continue; }
    // a stroke's area is close to length x width; a branched or blobby piece has far more
    // straight runs (Douglas-Peucker on the centerline)
    const keep = [0, pts.length - 1], split = (a, b) => {
      const ax = pts[a][0], ay = pts[a][1], dx = pts[b][0] - ax, dy = pts[b][1] - ay, L = Math.hypot(dx, dy) || 1;
      let worst = -1, wd = tol;
      for (let i = a + 1; i < b; i++) { const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / L; if (d > wd) { wd = d; worst = i; } }
      if (worst >= 0) { keep.push(worst); split(a, worst); split(worst, b); }
    };
    split(0, pts.length - 1);
    keep.sort((a, b) => a - b);
    const nr = keep.length - 1;
    if (nr > maxRuns) { why('runs ' + nr); continue; }
    const lines = [], ws = [];
    for (let k = 0; k < nr && ok; k++) {
      const a = keep[k], b = keep[k + 1];
      if (Math.hypot(pts[b][0] - pts[a][0], pts[b][1] - pts[a][1]) < minRun) { ok = false; why('short run ' + k + '/' + nr); break; }
      lines.push(lsq(pts, a, b));
      // taper: the width changes steadily along the run (a whisker, a pointed highlight). Noise in
      // an even stroke goes up and down instead, so the test is the trend, not the spread.
      const seg = wid.slice(a, b + 1), n = seg.length, med = seg.slice().sort((p, q) => p - q)[n >> 1];
      let sxw = 0, sxx2 = 0, mw = 0;
      for (let i = 0; i < n; i++) mw += seg[i];
      mw /= n;
      for (let i = 0; i < n; i++) { sxw += (i - (n - 1) / 2) * (seg[i] - mw); sxx2 += (i - (n - 1) / 2) ** 2; }
      const drift = sxx2 > 0 ? Math.abs(sxw / sxx2) * (n - 1) : 0;
      if (drift > taper * med + 1) { ok = false; why('taper run ' + k + ' drift ' + drift.toFixed(1) + ' med ' + med); }
      ws.push(Math.max(2, med));
    }
    if (!ok) continue;
    for (let k = 1; k < nr && ok; k++) {
      const A = lines[k - 1], B = lines[k];
      const turn = Math.abs(Math.atan2(A.ux * B.uy - A.uy * B.ux, A.ux * B.ux + A.uy * B.uy)) * 180 / Math.PI;
      if (turn < minTurn) { ok = false; why('gentle turn ' + turn.toFixed(0)); } // a gentle bend: the stroke curves, leave it to the curve fit
    }
    if (!ok) continue;
    // vertices: stroke ends at the farthest pixels, corners where consecutive lines meet
    const V = [];
    const proj = (L, x, y) => (x - L.cx) * L.ux + (y - L.cy) * L.uy;
    let tmin = Infinity, tmax = -Infinity;
    for (const p of run) {
      if (dist[p] < (trim + 1) * step) tmin = Math.min(tmin, proj(lines[0], p % W, (p / W) | 0));
      if (dist[p] > length - (trim + 1) * step) tmax = Math.max(tmax, proj(lines[nr - 1], p % W, (p / W) | 0));
    }
    V.push([lines[0].cx + lines[0].ux * tmin, lines[0].cy + lines[0].uy * tmin]);
    for (let k = 1; k < nr; k++) V.push(meet(lines[k - 1], lines[k], pts[keep[k]][0], pts[keep[k]][1]));
    V.push([lines[nr - 1].cx + lines[nr - 1].ux * tmax, lines[nr - 1].cy + lines[nr - 1].uy * tmax]);
    // band outline: each run offset by half its width, mitred where runs meet
    const side = (sgn) => {
      const off = lines.map((L, k) => ({ cx: L.cx - sgn * L.uy * ws[k] / 2, cy: L.cy + sgn * L.ux * ws[k] / 2, ux: L.ux, uy: L.uy })), out = [];
      out.push([V[0][0] - sgn * lines[0].uy * ws[0] / 2, V[0][1] + sgn * lines[0].ux * ws[0] / 2]);
      for (let k = 1; k < nr; k++) {
        const fx = V[k][0] - sgn * (lines[k - 1].uy * ws[k - 1] + lines[k].uy * ws[k]) / 4, fy = V[k][1] + sgn * (lines[k - 1].ux * ws[k - 1] + lines[k].ux * ws[k]) / 4;
        let m = meet(off[k - 1], off[k], fx, fy);
        const lim = 2.5 * Math.max(ws[k - 1], ws[k]);
        if (Math.hypot(m[0] - V[k][0], m[1] - V[k][1]) > lim) m = [fx, fy];
        out.push(m);
      }
      out.push([V[nr][0] - sgn * lines[nr - 1].uy * ws[nr - 1] / 2, V[nr][1] + sgn * lines[nr - 1].ux * ws[nr - 1] / 2]);
      return out;
    };
    const poly = [...side(1), ...side(-1).reverse()];
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (const [x, y] of poly) { x0 = Math.min(x0, Math.floor(x)); x1 = Math.max(x1, Math.ceil(x)); y0 = Math.min(y0, Math.floor(y)); y1 = Math.max(y1, Math.ceil(y)); }
    for (const p of run) { const y = (p / W) | 0, x = p - y * W; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(W - 1, x1); y1 = Math.min(H - 1, y1);
    const inside = (x, y) => {
      let inn = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inn = !inn;
      }
      return inn;
    };
    // paint: inside the band and clear of any third color -> the stroke; the rest of the old piece -> body
    const set = [];
    let painted = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = y * W + x, l = labels[p], mine = comp[p] === id;
      if (!mine && l !== body) continue;
      let inn = inside(x, y);
      if (inn && rim > 0) {
        for (let j = -rim; j <= rim && inn; j++) for (let i = -rim; i <= rim; i++) {
          if (i * i + j * j > rim * rim) continue;
          const xx = x + i, yy = y + j;
          if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const l2 = labels[yy * W + xx];
          if (l2 !== c && l2 !== body) { inn = false; break; }
        }
      }
      if (inn) { painted++; if (!mine) set.push(p, c); } else if (mine) set.push(p, body);
    }
    if (painted < 0.6 * run.length || painted > 1.6 * run.length) { why('painted ' + painted + ' vs ' + run.length); continue; }
    why('REDRAWN runs ' + nr + ' widths ' + ws.map((w) => w.toFixed(1)).join(',')); // the band does not describe this piece
    for (let i = 0; i < set.length; i += 2) labels[set[i]] = set[i + 1];
    total += set.length / 2;
  }
  return total;
}

/**
 * Tapers. A stroke that narrows to a point (a feather's highlight, a whisker) is traced only as
 * far as it stays about half a pixel wide: beyond that its color is too diluted for any single
 * pixel to be "its" color, and the tail is read as background, or as a darker neighbouring color
 * it happens to resemble. The ink is still there. From the visible end of every thin line (found
 * by shape: within a small disc the line's color fills a narrow strip that leaves the disc on one
 * side only), the stroke is followed onward a pixel at a time: at each step the coverage of the
 * line's color is measured against the background (the same color on both sides; in sRGB, where
 * the blending happened), the path may drift sideways by a pixel to stay on the ridge, and it ends when the
 * coverage falls below `minCover`, rises again (something else begins), or the line is reached
 * again. The pixels followed take the line's color, one pixel wide: a thin tail the fit then
 * draws to a point. Returns pixels changed.
 */
export function extendTapers(labels, rgb, W, H, PR, { R = 6, maxSigma = 2, maxShare = 0.3, reach = 18, minCover = 0.2, side = 4, minSteps = 3, blobArea = 0, joinCover = 0.45, ahead = 0, two = false, twoSep = 0.15, twoBoth = true, log = null } = {}) {
  const N = W * H, disc = [];
  for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) if (i * i + j * j <= R * R) disc.push([i, j]);
  // is the color A around pixel q a strip (clearly longer than wide within the disc), as a stroke is and the edge of a large area is not?
  let stripInfo = null;
  const isStrip = (q, A) => {
    const y = (q / W) | 0, x = q - y * W;
    if (x < R + 1 || y < R + 1 || x >= W - R - 1 || y >= H - R - 1) return false;
    let cnt = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const [i, j] of disc) if (labels[q + j * W + i] === A) { cnt++; sx += i; sy += j; sxx += i * i; syy += j * j; sxy += i * j; }
    stripInfo = null;
    if (cnt < 2 || cnt > 0.6 * disc.length) return false;
    const mx = sx / cnt, my = sy / cnt, cxx = sxx / cnt - mx * mx, cyy = syy / cnt - my * my, cxy = sxy / cnt - mx * my;
    const tr = cxx + cyy, df = Math.sqrt(Math.max(0, (cxx - cyy) ** 2 + 4 * cxy * cxy)), minor = Math.sqrt(Math.max(0, (tr - df) / 2)), major = Math.sqrt((tr + df) / 2);
    stripInfo = { cnt, minor, major };
    return minor <= 1.2 * maxSigma && major >= 2.6 * Math.max(minor, 0.3);
  };
  let total = 0;
  // First, the tail that was traced in the wrong color. Where a stroke fades, its diluted color can
  // match another palette color lying between the stroke's and the background's (teal fading into
  // black reads as the dark teal used for shading). Such a blob sits at the END of the stroke: a
  // small piece that touches the stroke along a short part of its border and is otherwise
  // surrounded by the background. It goes back to the background, and the stroke is then followed
  // through it like any other faded tail.
  if (blobArea > 0) {
    const comp = new Int32Array(N).fill(-1), st = [];
    for (let s0 = 0; s0 < N; s0++) {
      if (comp[s0] !== -1 || labels[s0] < 0) continue;
      const C = labels[s0], run = [], nb = new Map();
      let per = 0;
      comp[s0] = s0; st.push(s0);
      while (st.length) {
        const p = st.pop(), y = (p / W) | 0, x = p - y * W;
        if (run.length <= blobArea) run.push(p);
        for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) {
          if (q < 0) continue;
          if (labels[q] !== C) { per++; if (labels[q] >= 0) nb.set(labels[q], (nb.get(labels[q]) || 0) + 1); continue; }
          if (comp[q] === -1) { comp[q] = s0; st.push(q); }
        }
      }
      if (run.length > blobArea || run.length < 3 || nb.size < 2) continue;
      const order = [...nb].sort((u, v) => v[1] - u[1]), B = order[0][0], A = order[1][0];
      if (order[0][1] < 0.55 * per || order[1][1] > 0.35 * per || order[0][1] + order[1][1] < 0.9 * per) continue;
      // what it touches must itself be a thin stroke there (a highlight beside a large white
      // opening is not the faded end of that opening)
      let thinA = false;
      for (const p of run) {
        const y = (p / W) | 0, x = p - y * W;
        if (x < R + 1 || y < R + 1 || x >= W - R - 1 || y >= H - R - 1) continue;
        let q = -1;
        for (const n of [p - 1, p + 1, p - W, p + W]) if (labels[n] === A) { q = n; break; }
        if (q < 0) continue;
        // (the end of a thin stroke: within the disc its color is a small, narrow patch; the edge of
        // a large area fills close to half the disc)
        isStrip(q, A);
        thinA = !!stripInfo && stripInfo.cnt <= maxShare * disc.length && stripInfo.minor <= maxSigma;
        // ... lying in the background alone: a stroke that fades out does so into what surrounds
        // it. A thin piece wedged between several colors (cloth beside a button's outline) is not
        // a fading stroke, whatever lies at its end.
        if (thinA) { let other = 0; for (const [i, j] of disc) { const l = labels[q + j * W + i]; if (l !== A && l !== B && l !== C) other++; } if (other > 0.05 * disc.length) thinA = false; }
        // ... and the blob must lie AHEAD of the stroke's end, along the stroke: seen from the
        // point of contact, the stroke's pixels lie to one side and the blob to the opposite side.
        // A piece that touches a thin neighbour sideways is beside it, not its tail.
        if (thinA) {
          const qy = (q / W) | 0, qx = q - qy * W;
          let n = 0, ax = 0, ay = 0, bx = 0, by = 0;
          for (const [i, j] of disc) if (labels[q + j * W + i] === A) { n++; ax += i; ay += j; }
          for (const r of run) { const ry = (r / W) | 0; bx += r - ry * W - qx; by += ry - qy; }
          ax /= n || 1; ay /= n || 1; bx /= run.length; by /= run.length;
          const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
          if (la < 0.25 * R || lb < 1e-6 || -(ax * bx + ay * by) / (la * lb) < 0.5) thinA = false;
        }
        break;
      }
      if (!thinA) continue;
      // its color lies between the stroke's and the background's
      const ar = PR[B * 3], ag = PR[B * 3 + 1], ab = PR[B * 3 + 2], dr = PR[A * 3] - ar, dg = PR[A * 3 + 1] - ag, db = PR[A * 3 + 2] - ab, l2 = dr * dr + dg * dg + db * db;
      if (l2 < 400) continue;
      const er = PR[C * 3] - ar, eg = PR[C * 3 + 1] - ag, eb = PR[C * 3 + 2] - ab, t = (er * dr + eg * dg + eb * db) / l2;
      const rr = er - t * dr, rg = eg - t * dg, rb = eb - t * db;
      if (t < 0.15 || t > 0.85 || rr * rr + rg * rg + rb * rb > 0.04 * l2) continue;
      for (const p of run) { labels[p] = B; total++; }
      if (log) log({ x: s0 % W, y: (s0 / W) | 0, A, steps: 0, blob: run.length, shareB: order[0][1] / per, shareA: order[1][1] / per, t });
    }
  }
  const best = new Map(); // one tip per coarse cell and color
  for (let y = R; y < H - R; y++) for (let x = R; x < W - R; x++) {
    const p = y * W + x, A = labels[p];
    if (A < 0 || (labels[p - 1] === A && labels[p + 1] === A && labels[p - W] === A && labels[p + W] === A)) continue;
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (const [i, j] of disc) if (labels[p + j * W + i] === A) { n++; sx += i; sy += j; sxx += i * i; syy += j * j; sxy += i * j; }
    if (n < 4 || n > maxShare * disc.length) continue;
    const mx = sx / n, my = sy / n, ml = Math.hypot(mx, my);
    if (ml < 0.3 * R) continue; // the line's pixels lie to one side: this is an end
    const cxx = sxx / n - mx * mx, cyy = syy / n - my * my, cxy = sxy / n - mx * my;
    const tr = cxx + cyy, df = Math.sqrt(Math.max(0, (cxx - cyy) ** 2 + 4 * cxy * cxy)), minor = Math.sqrt(Math.max(0, (tr - df) / 2));
    if (minor > maxSigma) continue; // too wide to be a line (the corner of a shape)
    // the strip must run along the direction to its centre
    const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy), ax = Math.cos(th), ay = Math.sin(th);
    if (Math.abs(ax * mx + ay * my) / ml < 0.8) continue;
    const ux = -mx / ml, uy = -my / ml;
    // the outermost pixel of the end: just beyond it the color stops
    const fx = Math.round(x + 1.6 * ux), fy = Math.round(y + 1.6 * uy);
    if (labels[fy * W + fx] === A) continue;
    const key = (((y / R) | 0) * 100003 + ((x / R) | 0)) * 64 + A, old = best.get(key);
    if (!old || ml > old.ml) best.set(key, { x, y, A, ux, uy, ml });
  }
  for (const t of best.values()) {
    const A = t.A;
    let px = t.x, py = t.y, ux = t.ux, uy = t.uy, prev = 1, low = 1, joined = false;
    const path = [];
    for (let k = 0; k < reach; k++) {
      const nx = -uy, ny = ux;
      let bq = -1, ba = -Infinity, bx = 0, by = 0;
      for (const l of [0, -1, 1]) {
        const qx = px + ux + l * nx, qy = py + uy + l * ny, ix = Math.round(qx), iy = Math.round(qy);
        if (ix < side + 1 || iy < side + 1 || ix >= W - side - 1 || iy >= H - side - 1) continue;
        // the colors on either side of the stroke here
        let lL = labels[Math.round(qy + side * ny) * W + Math.round(qx + side * nx)], lR = labels[Math.round(qy - side * ny) * W + Math.round(qx - side * nx)];
        if (lL === A) lL = lR; if (lR === A) lR = lL;
        // One background on both sides: along an edge between two colors, the blend of those two
        // can pass for a little of almost any third color, and there is no telling it from ink.
        if (lL < 0 || lR < 0 || lL === A) continue;
        if (lL !== lR) {
          // Two backgrounds: a wedge that narrows between two other colors (a highlight between a
          // feather and the outline). The pixel is then a mixture of three colors, and the share of
          // the wedge's own can be told apart only if that color stands well off the line between
          // the other two; otherwise the old rule holds and nothing is followed.
          if (!two) continue;
          const o = (iy * W + ix) * 4, R0 = PR[lR * 3], R1 = PR[lR * 3 + 1], R2 = PR[lR * 3 + 2];
          const u0 = PR[A * 3] - R0, u1 = PR[A * 3 + 1] - R1, u2 = PR[A * 3 + 2] - R2, v0 = PR[lL * 3] - R0, v1 = PR[lL * 3 + 1] - R1, v2 = PR[lL * 3 + 2] - R2;
          const uu = u0 * u0 + u1 * u1 + u2 * u2, vv = v0 * v0 + v1 * v1 + v2 * v2, uv = u0 * v0 + u1 * v1 + u2 * v2, det = uu * vv - uv * uv;
          // (measured from whichever of the two backgrounds shows it better: seen from black, a
          // yellow and an amber lie in nearly one direction, yet seen from the amber the yellow
          // stands clear of the line to black, and the mixture has the same solution either way)
          const ww = (u0 - v0) * (u0 - v0) + (u1 - v1) * (u1 - v1) + (u2 - v2) * (u2 - v2);
          if (vv < 400 || det < twoSep * Math.min(uu, twoBoth ? ww : uu) * vv || uu - (uv * uv) / vv < 2500) continue;
          const e0 = rgb[o] - R0, e1 = rgb[o + 1] - R1, e2 = rgb[o + 2] - R2, eu = e0 * u0 + e1 * u1 + e2 * u2, ev = e0 * v0 + e1 * v1 + e2 * v2;
          const a2 = (eu * vv - ev * uv) / det, b2 = (ev * uu - eu * uv) / det;
          if (b2 < -0.15 || a2 + b2 > 1.15) continue;
          const r0 = e0 - a2 * u0 - b2 * v0, r1 = e1 - a2 * u1 - b2 * v1, r2 = e2 - a2 * u2 - b2 * v2;
          if (r0 * r0 + r1 * r1 + r2 * r2 > 0.06 * uu) continue;
          const score2 = a2 - (l ? 0.03 : 0);
          if (score2 > ba) { ba = score2; bq = iy * W + ix; bx = qx; by = qy; }
          continue;
        }
        const br = (PR[lL * 3] + PR[lR * 3]) / 2, bg = (PR[lL * 3 + 1] + PR[lR * 3 + 1]) / 2, bb = (PR[lL * 3 + 2] + PR[lR * 3 + 2]) / 2;
        const dr = PR[A * 3] - br, dg = PR[A * 3 + 1] - bg, db = PR[A * 3 + 2] - bb, l2 = dr * dr + dg * dg + db * db;
        if (l2 < 400) continue; // the line's color must stand out from what is around it
        const q = iy * W + ix, o = q * 4, er = rgb[o] - br, eg = rgb[o + 1] - bg, eb = rgb[o + 2] - bb;
        const a = (er * dr + eg * dg + eb * db) / l2;
        // and the pixel must be that mixture, not some third color
        const rr = er - a * dr, rg = eg - a * dg, rb = eb - a * db;
        if (rr * rr + rg * rg + rb * rb > 0.25 * l2) continue;
        const score = a - (l ? 0.03 : 0);
        if (score > ba) { ba = score; bq = q; bx = qx; by = qy; }
      }
      if (bq < 0) break;
      const a = ba;
      if (a < minCover || a > prev + 0.2) break;
      // Reaching more of its own color means this was a gap between two things of one color,
      // not a fading tail: whether to close a gap is decided elsewhere, on its own evidence.
      // More of its own color ahead. The first step or two may still be on the stroke's own ragged
      // end and are walked over. After that it is either a further piece of the same faint stroke
      // (a strip, reached with the ink clearly showing all the way: the two are one stroke) or
      // some other, larger thing of that color, in which case this was a gap between two shapes,
      // not a tail: whether to close such a gap is decided elsewhere, on its own evidence.
      if (labels[bq] === A) {
        if (path.length >= 2) { if (isStrip(bq, A) && low >= joinCover) joined = true; else path.length = 0; break; }
      } else { path.push(bq); if (a < low) low = a; }
      const sx = bx - px, sy = by - py, sl = Math.hypot(sx, sy) || 1;
      ux = 0.7 * ux + 0.3 * (sx / sl); uy = 0.7 * uy + 0.3 * (sy / sl);
      const ul = Math.hypot(ux, uy) || 1; ux /= ul; uy /= ul;
      px = bx; py = by; prev = Math.min(prev, Math.max(a, minCover));
    }
    // A tail fades out into open background. If more of the color lies just ahead of where the ink
    // ran out, this end is one side of a gap in a line, and gaps are the business of the joining
    // step (which has its own rules and works from the ends as traced): leave it untouched.
    if (path.length && ahead > 0 && !joined) {
      let hit = false;
      for (let k = 1; k <= ahead && !hit; k++) for (const l of [0, -1, 1]) { const ix = Math.round(px + k * ux - l * uy), iy = Math.round(py + k * uy + l * ux); if (ix >= 0 && iy >= 0 && ix < W && iy < H && labels[iy * W + ix] === A) { hit = true; break; } }
      if (hit) continue;
    }
    let fresh = 0;
    for (const q of path) if (labels[q] !== A) fresh++;
    if (fresh < minSteps) continue;
    for (const q of path) if (labels[q] !== A) { labels[q] = A; total++; }
    if (log) log({ x: t.x, y: t.y, A, steps: fresh });
  }
  return total;
}
