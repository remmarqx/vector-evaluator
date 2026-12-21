// Curve fitting for boundary chains.
//
// 1. Corners are detected on the raw pixel-edge staircase with a windowed
//    turning angle (so 45° stair steps are not mistaken for corners).
// 2. Between corners the staircase is replaced by edge midpoints and lightly
//    smoothed, then fitted with cubic Béziers (Schneider's algorithm),
//    polygons (Ramer–Douglas–Peucker) or kept as exact pixel edges.
// Chain endpoints (junctions) are never moved, so neighbouring shapes that
// share a chain stay perfectly aligned.
//
// Output: { sx, sy, segs: [{t:0,x,y} | {t:1,x1,y1,x2,y2,x,y}] }

export function fitChain(pts, closed, o) {
  const n = pts.length >> 1;
  const X = new Float64Array(n), Y = new Float64Array(n);
  for (let i = 0; i < n; i++) { X[i] = pts[2 * i]; Y[i] = pts[2 * i + 1]; }
  if (o.mode === 'pixel') return fitPixel(X, Y, n, closed);
  if (closed) {
    const m = n - 1;
    const corners = mergeCorners(detectCorners(X, Y, m, true, o), polyCorners(X, Y, m, true, o), m, true, o);
    if (corners.length === 0) return fitClosedSmooth(X, Y, m, o);
    const r = corners[0];
    const X2 = new Float64Array(m + 1), Y2 = new Float64Array(m + 1);
    for (let i = 0; i < m; i++) { X2[i] = X[(r + i) % m]; Y2[i] = Y[(r + i) % m]; }
    X2[m] = X2[0]; Y2[m] = Y2[0];
    const bps = corners.map((c) => (c - r + m) % m);
    bps.push(m);
    return fitOpen(X2, Y2, bps, o, true);
  }
  let corners = mergeCorners(detectCorners(X, Y, n, false, o), polyCorners(X, Y, n, false, o), n, false, o);
  // A corner right next to a chain end adds nothing: the junction already breaks the outline
  // there, and the sliver of a section between the two only produces a stub segment.
  const guard = Math.round((o.endGuard ?? 2) * (o.px || 1));
  if (guard > 0) corners = corners.filter((c) => c >= guard && c <= n - 1 - guard);
  return fitOpen(X, Y, [0, ...corners, n - 1], o, false);
}

/** Least-squares line (centroid + unit direction) through vertices idx[]. */
function fitLine(X, Y, idx) {
  let cx = 0, cy = 0;
  for (const i of idx) { cx += X[i]; cy += Y[i]; }
  cx /= idx.length; cy /= idx.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const i of idx) {
    const dx = X[i] - cx, dy = Y[i] - cy;
    sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
  }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const ux = Math.cos(th), uy = Math.sin(th);
  let res = 0;
  for (const i of idx) { const d = (X[i] - cx) * uy - (Y[i] - cy) * ux; res += d * d; }
  return { cx, cy, ux, uy, rms: Math.sqrt(res / idx.length) };
}

/**
 * Upsampling and anti-aliasing round corners off over a few pixels. Where the
 * edges on both sides of a corner are straight, move the corner to the
 * intersection of the two edge lines so it comes out perfectly sharp.
 * Returns {x, y, trim} or null.
 */
function snapCorner(X, Y, i, lo, hi, cyclic, m, o) {
  const K = o.K;
  const r = Math.max(1, (K - 2) / 1.5); // approx. rounding radius (≈ upsampling factor)
  const at = (j) => (cyclic ? ((j % m) + m) % m : j);
  const lim = Math.max(0.6, o.tol * 0.5);
  let off = Math.max(2, K >> 1);
  let a, b, phi;
  for (let pass = 0; pass < 2; pass++) {
    const left = [], right = [];
    for (let j = Math.max(lo, i - off - 2 * K); j <= i - off; j++) left.push(at(j));
    for (let j = i + off; j <= Math.min(hi, i + off + 2 * K); j++) right.push(at(j));
    if (left.length < 3 || right.length < 3) return null;
    a = orient(fitLine(X, Y, left), X, Y, left);
    b = orient(fitLine(X, Y, right), X, Y, right);
    phi = Math.acos(Math.max(-1, Math.min(1, a.ux * b.ux + a.uy * b.uy))); // turning angle
    // both sides straight and (nearly) collinear: a false corner from stair-step noise
    if (pass === 0 && a.rms <= lim && b.rms <= lim && phi < o.cornerAngle * 0.5) return { reject: true };
    // the sharper the corner, the further the rounding reaches along each edge
    const need = Math.ceil((2.5 * r) / Math.tan(Math.max(0.15, Math.PI - phi) / 2)) + 1;
    if (pass === 0 && need > off) off = Math.min(need, 5 * K);
    else break;
  }
  if (a.rms > lim || b.rms > lim) return null;
  const den = a.ux * b.uy - a.uy * b.ux;
  if (Math.abs(den) < Math.sin((15 * Math.PI) / 180)) return null;
  const t = ((b.cx - a.cx) * b.uy - (b.cy - a.cy) * b.ux) / den;
  const x = a.cx + a.ux * t, y = a.cy + a.uy * t;
  const vi = at(i);
  const maxDist = Math.min(4 * K, (2 * r) / Math.sin(Math.max(0.15, Math.PI - phi) / 2) + 1);
  if (Math.hypot(x - X[vi], y - Y[vi]) > Math.max(K, maxDist)) return null;
  // Trim only the rounded part: walk outward from the corner until the edge
  // rejoins its fitted line. A fixed trim based on the angle would swallow
  // whole sides of small, sharp features (teeth) and straighten their curves.
  const thr = Math.max(0.8, 0.35 * (o.px || 1));
  const dist = (L, j) => { const v = at(j); return Math.abs((X[v] - L.cx) * L.uy - (Y[v] - L.cy) * L.ux); };
  let trimL = 0, trimR = 0;
  while (trimL < off && i - trimL - 1 > lo && dist(a, i - trimL) > thr) trimL++;
  while (trimR < off && i + trimR + 1 < hi && dist(b, i + trimR) > thr) trimR++;
  return { x, y, trimL: Math.max(1, trimL), trimR: Math.max(1, trimR) };
}

/** Point the fitted direction along the order of the vertices. */
function orient(line, X, Y, idx) {
  const f = idx[0], l = idx[idx.length - 1];
  if ((X[l] - X[f]) * line.ux + (Y[l] - Y[f]) * line.uy < 0) { line.ux = -line.ux; line.uy = -line.uy; }
  return line;
}

/**
 * Boundary point for one pixel edge (x0,y0)->(x1,y1): the edge midpoint, moved
 * along the edge normal to where the image actually crosses 50% between the
 * two region colors (o.sub supplies that offset, in [-0.5, 0.5]).
 */
function edgePoint(x0, y0, x1, y1, o, QX, QY, j) {
  let mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  if (o.sub) {
    const dx = x1 - x0, dy = y1 - y0;
    const off = o.sub(mx, my, dx, dy);
    mx += -dy * off; my += dx * off;
  }
  QX[j] = mx; QY[j] = my;
}

/**
 * Corners, confirmed at two scales. With windows k and 2k on each side:
 *   real corner  -> the turning angle is about the same at both scales;
 *   noise wiggle -> the angle collapses at the larger scale;
 *   smooth curve -> the angle grows with the window (≈ doubles on a circle).
 * So a corner must be sharp at k, still sharp at 2k, and not growing like a
 * curve. Curves then stay one smooth piece; corners stay crisp.
 */
function detectCorners(X, Y, len, cyclic, o) {
  const K = o.K, thr = o.cornerAngle;
  const ang = new Float64Array(len);
  const idx = (i) => (cyclic ? ((i % len) + len) % len : i);
  const turn = (i, k) => {
    const ia = idx(i - k), ib = idx(i + k);
    const ax = X[i] - X[ia], ay = Y[i] - Y[ia], bx = X[ib] - X[i], by = Y[ib] - Y[i];
    return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
  };
  for (let i = 0; i < len; i++) {
    const room = cyclic ? (len - 1) >> 1 : Math.min(i, len - 1 - i);
    const k = Math.min(K, room);
    if (k < 2) continue;
    const a1 = turn(i, k);
    if (a1 < thr) continue;
    const k2 = Math.min(2 * K, room);
    if (o.multiScale !== false && k2 >= Math.round(1.5 * k)) {
      const a2 = turn(i, k2);
      if (a2 < 0.7 * thr) continue; // noise: vanishes at the larger scale
      if (a2 > 1.45 * a1) continue; // curve: keeps turning as the window grows
    }
    ang[i] = a1;
  }
  const w = Math.max(1, K);
  const out = [];
  for (let i = 0; i < len; i++) {
    if (ang[i] < thr) continue;
    let isMax = true;
    for (let j = 1; j <= w && isMax; j++) {
      const a = i - j, b = i + j;
      if ((cyclic || a >= 0) && ang[idx(a)] >= ang[i]) isMax = false;
      if ((cyclic || b < len) && ang[idx(b)] > ang[i]) isMax = false;
    }
    if (isMax) out.push(i);
  }
  return out;
}

/**
 * Polygon corners: a straight run arriving, a straight run leaving, and a real
 * change of direction between them. Blur rounds the corners of small faceted
 * shapes (a 12-px letter), so the windowed turning angle above sees a gentle
 * bend and the fitter draws a curve through it. Here each candidate point
 * anchors the longest straight run in both directions (all points within
 * `polyTol` of a line through the anchor); two long runs meeting at an angle
 * are the two sides of a corner.
 * An arc also allows short straight runs, but there the angle between them is
 * tied to their length: runs of length L within tolerance τ on a circle turn by
 * at most 8τ/L. A corner must turn clearly more than that, so circles and
 * gentle curves are never faceted.
 */
function polyCorners(X, Y, len, cyclic, o) {
  if (o.polyCorners === false || o.mode !== 'bezier') return [];
  const px = o.px || 1, tau = (o.polyTol ?? 0.35) * px, Lmin = (o.polyMin ?? 4) * px;
  const thetaMin = o.polyAngle ?? (22 * Math.PI) / 180, arcK = o.polyArc ?? 2;
  const maxSteps = Math.round(40 * px), K = o.K;
  if (len < 2 * Lmin) return [];
  const idx = (i) => (cyclic ? ((i % len) + len) % len : i);
  // longest run from i in direction dir staying within tau of a line through i
  const run = (i, dir) => {
    let lo = -Infinity, hi = Infinity, ref = null, L = 0, best = 0, bestMid = 0;
    const lim = cyclic ? Math.min(maxSteps, (len >> 1) - 1) : Math.min(maxSteps, dir > 0 ? len - 1 - i : i);
    for (let k = 1; k <= lim; k++) {
      const j = idx(i + dir * k), dx = X[j] - X[i], dy = Y[j] - Y[i], d = Math.hypot(dx, dy);
      if (d <= tau) continue;
      let a = Math.atan2(dy, dx);
      if (ref === null) ref = a;
      a -= ref; if (a > Math.PI) a -= 2 * Math.PI; else if (a < -Math.PI) a += 2 * Math.PI;
      const w = Math.asin(Math.min(1, tau / d));
      if (a - w > lo) lo = a - w;
      if (a + w < hi) hi = a + w;
      if (lo > hi) break;
      if (d > best) { best = d; bestMid = (Math.max(lo, a - w) + Math.min(hi, a + w)) / 2; L = d; }
    }
    return ref === null ? null : { L, ang: ref + bestMid };
  };
  const score = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const room = cyclic ? (len - 1) >> 1 : Math.min(i, len - 1 - i);
    if (room < Lmin) continue;
    // cheap prefilter: some turning at the local scale
    const k = Math.min(K, room), ia = idx(i - k), ib = idx(i + k);
    const ax = X[i] - X[ia], ay = Y[i] - Y[ia], bx = X[ib] - X[i], by = Y[ib] - Y[i];
    if (Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by)) < 0.5 * thetaMin) continue;
    const F = run(i, 1); if (!F || F.L < Lmin) continue;
    const B = run(i, -1); if (!B || B.L < Lmin) continue;
    let phi = Math.abs(F.ang - (B.ang + Math.PI));
    phi %= 2 * Math.PI; if (phi > Math.PI) phi = 2 * Math.PI - phi;
    const Ls = Math.min(F.L, B.L);
    if (phi < thetaMin || phi < (arcK * 8 * tau) / Ls) continue;
    score[i] = phi * Math.min(Ls, 12 * px);
  }
  const w = Math.max(2, Math.round(Lmin * 0.75)), out = [];
  for (let i = 0; i < len; i++) {
    if (!score[i]) continue;
    let isMax = true;
    for (let j = 1; j <= w && isMax; j++) {
      const a = i - j, b = i + j;
      if ((cyclic || a >= 0) && score[idx(a)] >= score[i]) isMax = false;
      if ((cyclic || b < len) && score[idx(b)] > score[i]) isMax = false;
    }
    if (isMax) out.push(i);
  }
  return out;
}

/** Union of two corner lists; a polygon corner next to a detected one is the same corner. */
function mergeCorners(a, b, len, cyclic, o) {
  if (!b.length) return a;
  const near = Math.max(2, o.K), out = a.slice();
  for (const i of b) {
    let dup = false;
    for (const j of a) { let d = Math.abs(i - j); if (cyclic) d = Math.min(d, len - d); if (d <= near) { dup = true; break; } }
    if (!dup) out.push(i);
  }
  return out.sort((x, y) => x - y);
}

/**
 * Taubin λ|μ smoothing: alternating a smoothing step (λ) with a slightly
 * stronger inverse step (μ) removes high-frequency noise without the
 * shrinkage of plain averaging, so arcs keep their size and position.
 * `passes` counts single steps (as before); every pair is one λ|μ cycle.
 */
/**
 * Smoothing strength for a run of `len` points. The cutoff (wiggles shorter than it are
 * removed) is right for long outlines, but a small shape IS short wiggles: a 25-px loop
 * smoothed at a 20-px cutoff melts into a blob. So the cutoff never exceeds a fraction of
 * the run (a quarter of a closed loop, a third of an open section), and the pass count
 * shrinks with it (the passes needed grow with the square of the cutoff).
 */
function smoothFor(len, o, cyclic) {
  if (o.mode === 'polygon') return [1, o.cutoff];
  const frac = o.smoothFrac ?? (cyclic ? 0.25 : 0.33);
  if (!(frac > 0)) return [o.smooth, o.cutoff];
  const cut = Math.max(Math.min(o.cutoff, (o.minCutoff ?? 6) * (o.px || 1)), Math.min(o.cutoff, len * frac));
  const k = cut / o.cutoff;
  return [Math.max(2, Math.round(o.smooth * k * k)), cut];
}

function smooth(QX, QY, len, passes, cyclic, taubin = true, cutoff = 13) {
  // pass-band: wiggles shorter than `cutoff` samples are removed, longer
  // shapes are kept unchanged (k_pb = 1/λ + 1/μ = 1 − cos(2π/cutoff))
  const LAMBDA = 0.5;
  const kpb = 1 - Math.cos((2 * Math.PI) / Math.max(4, cutoff));
  const MU = 1 / (kpb - 1 / LAMBDA);
  for (let p = 0; p < passes; p++) {
    const f = taubin ? (p % 2 === 0 ? LAMBDA : MU) : 0.5;
    const ox = Float64Array.from(QX), oy = Float64Array.from(QY);
    if (cyclic) {
      for (let i = 0; i < len; i++) {
        const a = (i - 1 + len) % len, b = (i + 1) % len;
        QX[i] = ox[i] + f * ((ox[a] + ox[b]) / 2 - ox[i]);
        QY[i] = oy[i] + f * ((oy[a] + oy[b]) / 2 - oy[i]);
      }
    } else {
      for (let i = 1; i < len - 1; i++) {
        QX[i] = ox[i] + f * ((ox[i - 1] + ox[i + 1]) / 2 - ox[i]);
        QY[i] = oy[i] + f * ((oy[i - 1] + oy[i + 1]) / 2 - oy[i]);
      }
    }
  }
}

function fitOpen(X, Y, bps, o, cyclic) {
  const m = X.length - 1; // cyclic: X[m] === X[0]
  // corner positions (chain endpoints are junctions and never move)
  const snapAll = (bps) => {
    const nb = bps.length;
    const out = bps.map((bp, k) => {
      if (!cyclic && (k === 0 || k === nb - 1)) return null;
      if (cyclic && k === nb - 1) return null; // same corner as k = 0
      const lo = cyclic ? (k === 0 ? bps[nb - 2] - m : bps[k - 1]) : bps[k - 1];
      const hi = cyclic && k === 0 ? bps[1] : bps[k + 1];
      const sc = snapCorner(X, Y, bp, lo, hi, cyclic, m, o);
      // without snapping the corner stays where it was traced (no invented tips)
      return sc && !sc.reject && !o.snap ? null : sc;
    });
    if (cyclic) out[nb - 1] = out[0];
    return out;
  };
  let snap = snapAll(bps);
  // drop false corners (the start of a cyclic run is kept: it anchors the loop)
  const keep = bps.filter((_, k) => !(snap[k] && snap[k].reject) || (cyclic && (k === 0 || k === bps.length - 1)));
  if (keep.length !== bps.length) { bps = keep; snap = snapAll(bps); }
  snap = snap.map((s) => (s && s.reject ? null : s));
  const nb = bps.length, ns = nb - 1;

  // build the point list of every section (corner, kept edge midpoints, corner)
  const secs = [];
  for (let s = 0; s < ns; s++) {
    const a = bps[s], b = bps[s + 1];
    const room = Math.floor((b - a) / 3);
    const ta = snap[s] ? Math.min(snap[s].trimR, room) : 0;
    const tb = snap[s + 1] ? Math.min(snap[s + 1].trimL, room) : 0;
    const inner = b - a - ta - tb; // number of edge midpoints kept
    const len = inner + 2;
    const QX = new Float64Array(len), QY = new Float64Array(len);
    QX[0] = snap[s] ? snap[s].x : X[a];
    QY[0] = snap[s] ? snap[s].y : Y[a];
    for (let j = 0; j < inner; j++) {
      const v = a + ta + j;
      edgePoint(X[v], Y[v], X[v + 1], Y[v + 1], o, QX, QY, j + 1);
    }
    QX[len - 1] = snap[s + 1] ? snap[s + 1].x : X[b];
    QY[len - 1] = snap[s + 1] ? snap[s + 1].y : Y[b];
    { const [sp, sc] = smoothFor(len, o, false); smooth(QX, QY, len, sp, false, o.taubin !== false, sc); }
    secs.push({ QX, QY, len, line: straightLine(QX, QY, len, o) });
  }

  // Where both sections around a corner are straight, place the corner at the
  // intersection of the two whole-section lines (far more accurate than a local fit).
  const K = o.K, r = Math.max(1, (K - 2) / 1.5);
  const cap = new Array(ns).fill(false); // a cap follows this section (to the start of the next)
  const cornerAt = (k, left, right) => {
    const A = secs[left].line, B = secs[right].line;
    const L = secs[left], R = secs[right];
    if (!A && !B) return;
    if (!A || !B) {
      // one side straight: slide the corner onto that line (perpendicular),
      // so the straight edge isn't tilted toward a blur-rounded corner
      const Ln = A || B;
      const px = L.QX[L.len - 1], py = L.QY[L.len - 1];
      const d = (px - Ln.cx) * Ln.uy - (py - Ln.cy) * Ln.ux;
      if (Math.abs(d) > 1.5 * r) return;
      const x = px - d * Ln.uy, y = py + d * Ln.ux;
      L.QX[L.len - 1] = x; L.QY[L.len - 1] = y;
      R.QX[0] = x; R.QY[0] = y;
      return;
    }
    const den = A.ux * B.uy - A.uy * B.ux;
    if (Math.abs(den) < Math.sin((10 * Math.PI) / 180)) {
      // Parallel sides with one corner between them: the end of a slot or bar narrower than the
      // corner detector can resolve (its two corners were found as one, at the middle of the
      // rounded end), or a small step. Each side is straight, so each runs on to the depth of
      // that point, and a short cap across joins them: a square end. Drawing each side as one
      // line to the single corner instead would turn an even slot into a needle.
      const px = L.QX[L.len - 1], py = L.QY[L.len - 1];
      const dA = (px - A.cx) * A.uy - (py - A.cy) * A.ux, dB = (px - B.cx) * B.uy - (py - B.cy) * B.ux;
      const span = Math.abs(dA) + Math.abs(dB), unit = o.px || 1;
      if (o.caps === false || span < (o.capMin ?? 0.3) * unit || span > (o.capMax ?? 6) * unit) return;
      L.QX[L.len - 1] = px - dA * A.uy; L.QY[L.len - 1] = py + dA * A.ux;
      R.QX[0] = px - dB * B.uy; R.QY[0] = py + dB * B.ux;
      cap[left] = true;
      return;
    }
    const t = ((B.cx - A.cx) * B.uy - (B.cy - A.cy) * B.ux) / den;
    const x = A.cx + A.ux * t, y = A.cy + A.uy * t;
    const phi = Math.acos(Math.max(-1, Math.min(1, A.ux * B.ux + A.uy * B.uy)));
    const maxDist = Math.min(5 * K, (3 * r) / Math.sin(Math.max(0.15, Math.PI - phi) / 2) + 2);
    const vi = cyclic ? bps[k] % m : bps[k];
    if (Math.hypot(x - X[vi], y - Y[vi]) > maxDist) return;
    L.QX[L.len - 1] = x; L.QY[L.len - 1] = y;
    R.QX[0] = x; R.QY[0] = y;
  };
  // Corners between verified straight edges go exactly where those edges meet:
  // accurate by construction (unlike local snapping, which can invent tips).
  for (let k = 1; k < ns; k++) cornerAt(k, k - 1, k);
  if (cyclic && ns > 1) cornerAt(0, ns - 1, 0);

  const res = { sx: secs[0].QX[0], sy: secs[0].QY[0], segs: [] };
  for (let q = 0; q < ns; q++) {
    const sec = secs[q];
    if (sec.line) res.segs.push({ t: 0, x: sec.QX[sec.len - 1], y: sec.QY[sec.len - 1] });
    else fitSection(sec.QX, sec.QY, 0, sec.len - 1, res.segs, o, null, null);
    if (cap[q]) { const nx = secs[(q + 1) % ns]; res.segs.push({ t: 0, x: nx.QX[0], y: nx.QY[0] }); }
  }
  return res;
}

/** If the interior points of a section lie on a line (within half the tolerance), return it. */
function straightLine(QX, QY, len, o) {
  if (len < 5) return null;
  // ignore the ends, where leftover corner rounding may remain
  const cut = Math.max(1, Math.floor(len * 0.12));
  const idx = [];
  for (let i = cut; i < len - cut; i++) idx.push(i);
  if (idx.length < 3) return null;
  const L = fitLine(QX, QY, idx);
  const lim = (o.ltol || o.tol) * 0.5;
  for (const i of idx) if (Math.abs((QX[i] - L.cx) * L.uy - (QY[i] - L.cy) * L.ux) > lim) return null;
  // Noise stays within the tolerance band, but so does a gentle arc. Fit a
  // parabola across the line: if its bow over the whole section is more than
  // ~0.1 source px, the section is a curve and must stay one.
  // Straight unless the section bows: the allowance is 0.1 source px, or 0.4%
  // of the section's length for long edges (anti-aliasing leaves ~0.1–0.15 px
  // of residue on a 40 px straight edge; a real arc bows ~1–2% of its length).
  const all = [];
  for (let i = 0; i < len; i++) all.push(i);
  const length = Math.hypot(QX[len - 1] - QX[0], QY[len - 1] - QY[0]);
  const allow = Math.max((o.bowLimit ?? 0.1) * (o.px || 1), 0.004 * length);
  if (bowOf(QX, QY, all, L) > allow) return null; // pixel-staircase residue stays below this; real arcs exceed it
  return orient(L, QX, QY, idx);
}

/** Sagitta of the least-squares parabola v = a·u² + b·u + c in the line's frame. */
function bowOf(QX, QY, idx, L) {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0, umin = Infinity, umax = -Infinity;
  for (const i of idx) {
    const dx = QX[i] - L.cx, dy = QY[i] - L.cy;
    const u = dx * L.ux + dy * L.uy, v = dx * L.uy - dy * L.ux;
    const u2 = u * u;
    s0++; s1 += u; s2 += u2; s3 += u2 * u; s4 += u2 * u2;
    t0 += v; t1 += u * v; t2 += u2 * v;
    if (u < umin) umin = u;
    if (u > umax) umax = u;
  }
  // solve [[s4 s3 s2][s3 s2 s1][s2 s1 s0]] [a b c] = [t2 t1 t0] for a (Cramer's rule)
  const det3 = (a, b, c, d, e, f, g, h, i) => a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const D = det3(s4, s3, s2, s3, s2, s1, s2, s1, s0);
  if (Math.abs(D) < 1e-12) return 0;
  const a = det3(t2, s3, s2, t1, s2, s1, t0, s1, s0) / D;
  const half = (umax - umin) / 2;
  return Math.abs(a) * half * half;
}

function fitClosedSmooth(X, Y, m, o) {
  const QX = new Float64Array(m), QY = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    edgePoint(X[j], Y[j], X[(j + 1) % m], Y[(j + 1) % m], o, QX, QY, j);
  }
  { const [sp, sc] = smoothFor(m, o, true); smooth(QX, QY, m, sp, true, o.taubin !== false, sc); }
  const res = { sx: QX[0], sy: QY[0], segs: [] };
  if (m < 4) {
    for (let j = 1; j < m; j++) res.segs.push({ t: 0, x: QX[j], y: QY[j] });
    res.segs.push({ t: 0, x: QX[0], y: QY[0] });
    return res;
  }
  if (o.potrace && o.mode === 'bezier') return potraceClosed(QX, QY, m, o);
  // split at the point farthest from the start
  let f = 1, fd = -1;
  for (let j = 1; j < m; j++) {
    const d = (QX[j] - QX[0]) ** 2 + (QY[j] - QY[0]) ** 2;
    if (d > fd) { fd = d; f = j; }
  }
  const AX = new Float64Array(m + 1), AY = new Float64Array(m + 1);
  for (let j = 0; j < m; j++) { AX[j] = QX[j]; AY[j] = QY[j]; }
  AX[m] = QX[0]; AY[m] = QY[0];
  const w = Math.min(2, f - 1, m - f - 1);
  const tan = (i) => {
    const k = Math.max(1, w);
    const a = (i - k + m) % m, b = (i + k) % m;
    return norm(QX[b] - QX[a], QY[b] - QY[a]);
  };
  const t0 = tan(0), tf = tan(f);
  fitSection(AX, AY, 0, f, res.segs, o, t0, [-tf[0], -tf[1]]);
  fitSection(AX, AY, f, m, res.segs, o, tf, [-t0[0], -t0[1]]);
  return res;
}

function fitPixel(X, Y, n, closed) {
  let start = 0;
  const m = closed ? n - 1 : n;
  const dir = (i, j) => (X[j] - X[i]) * 2 + (Y[j] - Y[i]);
  if (closed) {
    for (let i = 0; i < m; i++) {
      const p = (i - 1 + m) % m, q = (i + 1) % m;
      if (dir(p, i) !== dir(i, q)) { start = i; break; }
    }
  }
  const at = (i) => (closed ? (start + i) % m : i);
  const res = { sx: X[at(0)], sy: Y[at(0)], segs: [] };
  const last = closed ? m : n - 1;
  for (let i = 1; i <= last; i++) {
    const c = at(i);
    if (i === last || dir(at(i - 1), c) !== dir(c, at(i + 1))) res.segs.push({ t: 0, x: X[c], y: Y[c] });
  }
  return res;
}

function norm(x, y) {
  const l = Math.hypot(x, y);
  return l > 1e-12 ? [x / l, y / l] : [1, 0];
}

function fitSection(QX, QY, first, last, segs, o, t1, t2) {
  const len = last - first + 1;
  if (len <= 2 || o.mode === 'polygon') {
    if (len <= 2) { segs.push({ t: 0, x: QX[last], y: QY[last] }); return; }
    rdp(QX, QY, first, last, o.tol * o.tol, segs);
    return;
  }
  if (o.potrace) { potraceOpen(QX, QY, first, last, segs, o); return; }
  // tangents from a wider window so stair-steps next to a corner don't skew them
  const j = Math.min(Math.max(2, o.K), len - 1);
  if (!t1) t1 = norm(QX[first + j] - QX[first], QY[first + j] - QY[first]);
  if (!t2) t2 = norm(QX[last - j] - QX[last], QY[last - j] - QY[last]);
  // only nearly-flat cubics collapse to lines, so gentle curves keep their bow
  fitCubic(QX, QY, first, last, t1[0], t1[1], t2[0], t2[1], (o.ctol || o.tol) ** 2, segs, Math.min(o.tol * 0.12, 0.08 * (o.px || 1)), 0);
}

function rdp(QX, QY, first, last, tol2, segs) {
  const ax = QX[first], ay = QY[first], bx = QX[last], by = QY[last];
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let md = -1, mi = -1;
  for (let i = first + 1; i < last; i++) {
    let d;
    if (L2 < 1e-12) d = (QX[i] - ax) ** 2 + (QY[i] - ay) ** 2;
    else {
      const c = (QX[i] - ax) * dy - (QY[i] - ay) * dx;
      d = (c * c) / L2;
    }
    if (d > md) { md = d; mi = i; }
  }
  if (md > tol2 && mi > 0) {
    rdp(QX, QY, first, mi, tol2, segs);
    rdp(QX, QY, mi, last, tol2, segs);
  } else segs.push({ t: 0, x: bx, y: by });
}

function emitCubic(segs, p0x, p0y, c1x, c1y, c2x, c2y, x, y, lineTol) {
  const dx = x - p0x, dy = y - p0y, L2 = dx * dx + dy * dy;
  if (L2 > 1e-9) {
    const L = Math.sqrt(L2);
    const d1 = Math.abs((c1x - p0x) * dy - (c1y - p0y) * dx) / L;
    const d2 = Math.abs((c2x - p0x) * dy - (c2y - p0y) * dx) / L;
    const u1 = ((c1x - p0x) * dx + (c1y - p0y) * dy) / L2;
    const u2 = ((c2x - p0x) * dx + (c2y - p0y) * dy) / L2;
    if (d1 < lineTol && d2 < lineTol && u1 > -0.05 && u1 < 1.05 && u2 > -0.05 && u2 < 1.05) {
      segs.push({ t: 0, x, y });
      return;
    }
  }
  segs.push({ t: 1, x1: c1x, y1: c1y, x2: c2x, y2: c2y, x, y });
}

// ---- Schneider, "An Algorithm for Automatically Fitting Digitized Curves" (Graphics Gems, 1990)

function fitCubic(QX, QY, first, last, t1x, t1y, t2x, t2y, err2, segs, lineTol, depth) {
  const n = last - first + 1;
  const p0x = QX[first], p0y = QY[first], p3x = QX[last], p3y = QY[last];
  if (n === 2 || depth > 32) {
    const d = Math.hypot(p3x - p0x, p3y - p0y) / 3;
    emitCubic(segs, p0x, p0y, p0x + t1x * d, p0y + t1y * d, p3x + t2x * d, p3y + t2y * d, p3x, p3y, lineTol);
    return;
  }
  // straight runs become exact lines (checked before trying a curve)
  if (chordError(QX, QY, first, last) < Math.min(err2 * 0.25, lineTol * lineTol * 2.25)) {
    segs.push({ t: 0, x: p3x, y: p3y });
    return;
  }
  let u = chordParam(QX, QY, first, last);
  let bz = genBezier(QX, QY, first, last, u, t1x, t1y, t2x, t2y);
  let [maxE, split] = maxError(QX, QY, first, last, bz, u);
  if (maxE < err2) {
    emitCubic(segs, bz[0], bz[1], bz[2], bz[3], bz[4], bz[5], bz[6], bz[7], lineTol);
    return;
  }
  if (maxE < err2 * 4) {
    for (let it = 0; it < 6; it++) {
      u = reparam(QX, QY, first, last, u, bz);
      bz = genBezier(QX, QY, first, last, u, t1x, t1y, t2x, t2y);
      [maxE, split] = maxError(QX, QY, first, last, bz, u);
      if (maxE < err2) {
        emitCubic(segs, bz[0], bz[1], bz[2], bz[3], bz[4], bz[5], bz[6], bz[7], lineTol);
        return;
      }
    }
  }
  if (split <= first || split >= last) split = (first + last) >> 1;
  const w = Math.max(1, Math.min(2, split - first, last - split));
  let [cx, cy] = norm(QX[split - w] - QX[split + w], QY[split - w] - QY[split + w]);
  fitCubic(QX, QY, first, split, t1x, t1y, cx, cy, err2, segs, lineTol, depth + 1);
  fitCubic(QX, QY, split, last, -cx, -cy, t2x, t2y, err2, segs, lineTol, depth + 1);
}

/** Max squared distance of interior points from the chord (inf if points fall outside it). */
function chordError(QX, QY, first, last) {
  const ax = QX[first], ay = QY[first], dx = QX[last] - ax, dy = QY[last] - ay;
  const L2 = dx * dx + dy * dy;
  if (L2 < 1e-9) return Infinity;
  let m = 0;
  for (let i = first + 1; i < last; i++) {
    const px = QX[i] - ax, py = QY[i] - ay;
    const t = (px * dx + py * dy) / L2;
    if (t < -0.02 || t > 1.02) return Infinity;
    const c = px * dy - py * dx;
    const d = (c * c) / L2;
    if (d > m) m = d;
  }
  return m;
}

function chordParam(QX, QY, first, last) {
  const n = last - first + 1;
  const u = new Float64Array(n);
  for (let i = 1; i < n; i++) u[i] = u[i - 1] + Math.hypot(QX[first + i] - QX[first + i - 1], QY[first + i] - QY[first + i - 1]);
  const total = u[n - 1];
  for (let i = 1; i < n; i++) u[i] = total > 0 ? u[i] / total : i / (n - 1);
  return u;
}

function genBezier(QX, QY, first, last, u, t1x, t1y, t2x, t2y) {
  const p0x = QX[first], p0y = QY[first], p3x = QX[last], p3y = QY[last];
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < u.length; i++) {
    const t = u[i], mt = 1 - t;
    const b0 = mt * mt * mt, b1 = 3 * t * mt * mt, b2 = 3 * t * t * mt, b3 = t * t * t;
    const a1x = t1x * b1, a1y = t1y * b1, a2x = t2x * b2, a2y = t2y * b2;
    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;
    const tx = QX[first + i] - (p0x * (b0 + b1) + p3x * (b2 + b3));
    const ty = QY[first + i] - (p0y * (b0 + b1) + p3y * (b2 + b3));
    x0 += a1x * tx + a1y * ty;
    x1 += a2x * tx + a2y * ty;
  }
  const det = c00 * c11 - c01 * c01;
  const segLen = Math.hypot(p3x - p0x, p3y - p0y);
  let al = 0, ar = 0;
  if (Math.abs(det) > 1e-12) {
    al = (x0 * c11 - x1 * c01) / det;
    ar = (c00 * x1 - c01 * x0) / det;
  }
  const eps = 1e-6 * segLen;
  if (!(al > eps && ar > eps) || al > segLen * 2 || ar > segLen * 2) al = ar = segLen / 3;
  return Float64Array.of(p0x, p0y, p0x + t1x * al, p0y + t1y * al, p3x + t2x * ar, p3y + t2y * ar, p3x, p3y);
}

function bez(b, t) {
  const mt = 1 - t, a = mt * mt * mt, c = 3 * t * mt * mt, d = 3 * t * t * mt, e = t * t * t;
  return [a * b[0] + c * b[2] + d * b[4] + e * b[6], a * b[1] + c * b[3] + d * b[5] + e * b[7]];
}

function maxError(QX, QY, first, last, b, u) {
  let maxE = 0, split = (first + last) >> 1;
  for (let i = 1; i < u.length - 1; i++) {
    const [x, y] = bez(b, u[i]);
    const d = (x - QX[first + i]) ** 2 + (y - QY[first + i]) ** 2;
    if (d >= maxE) { maxE = d; split = first + i; }
  }
  return [maxE, split];
}

function reparam(QX, QY, first, last, u, b) {
  const out = new Float64Array(u.length);
  for (let i = 0; i < u.length; i++) {
    const t = u[i], mt = 1 - t;
    const [qx, qy] = bez(b, t);
    const d1x = 3 * (mt * mt * (b[2] - b[0]) + 2 * mt * t * (b[4] - b[2]) + t * t * (b[6] - b[4]));
    const d1y = 3 * (mt * mt * (b[3] - b[1]) + 2 * mt * t * (b[5] - b[3]) + t * t * (b[7] - b[5]));
    const d2x = 6 * (mt * (b[4] - 2 * b[2] + b[0]) + t * (b[6] - 2 * b[4] + b[2]));
    const d2y = 6 * (mt * (b[5] - 2 * b[3] + b[1]) + t * (b[7] - 2 * b[5] + b[3]));
    const ex = qx - QX[first + i], ey = qy - QY[first + i];
    const num = ex * d1x + ey * d1y;
    const den = d1x * d1x + d1y * d1y + ex * d2x + ey * d2y;
    const nt = den === 0 ? t : t - num / den;
    out[i] = Math.min(1, Math.max(0, nt));
  }
  return out;
}


// ---------------------------------------------------------------------------
// Potrace-style polygon and corner stage (after Selinger, "Potrace: a
// polygon-based tracing algorithm", 2003; written from the paper).
//
//  1. Optimal polygon: the fewest straight segments that stay within `ptol` of
//     the boundary points; among those, the one with the smallest squared
//     deviation (dynamic programming over "straight from i to j" pairs).
//  2. Vertex adjustment: each segment gets its least-squares line through the
//     points it covers; a vertex moves to where its two lines meet (limited to
//     a small distance from the traced point), so long edges are exact.
//  3. Corner analysis: for each vertex, how far it sticks out from the chord
//     joining the midpoints of its two edges, in units of the blur scale. Far
//     out = a real corner, kept sharp (two straight lines). Otherwise the
//     corner is replaced by a Bézier from midpoint to midpoint, tangent to both
//     edges, so curves are smooth by construction.
// Section end points (junctions, detected corners) never move.
// ---------------------------------------------------------------------------

/** Vertex indices (first..last) of the optimal polygon through Q[first..last]. */
function optimalPolygon(QX, QY, first, last, tau, maxSpan) {
  const n = last - first + 1;
  // prefix sums for O(1) squared deviation of a point range from a chord
  const sx = new Float64Array(n + 1), sy = new Float64Array(n + 1), sxx = new Float64Array(n + 1), sxy = new Float64Array(n + 1), syy = new Float64Array(n + 1);
  const ox = QX[first], oy = QY[first];
  for (let i = 0; i < n; i++) {
    const x = QX[first + i] - ox, y = QY[first + i] - oy;
    sx[i + 1] = sx[i] + x; sy[i + 1] = sy[i] + y; sxx[i + 1] = sxx[i] + x * x; sxy[i + 1] = sxy[i] + x * y; syy[i + 1] = syy[i] + y * y;
  }
  const pen = (i, j) => { // sum of squared distances of points i..j to the chord i->j
    const ax = QX[first + i] - ox, ay = QY[first + i] - oy, dx = QX[first + j] - ox - ax, dy = QY[first + j] - oy - ay, l2 = dx * dx + dy * dy;
    if (l2 < 1e-12) return 0;
    const k = j - i + 1, X = sx[j + 1] - sx[i], Y = sy[j + 1] - sy[i], XX = sxx[j + 1] - sxx[i], XY = sxy[j + 1] - sxy[i], YY = syy[j + 1] - syy[i];
    // sum ((x-ax)*dy - (y-ay)*dx)^2
    const a = dy, b = -dx, c = -(ax * dy - ay * dx);
    return Math.max(0, (a * a * XX + 2 * a * b * XY + b * b * YY + 2 * a * c * X + 2 * b * c * Y + k * c * c) / l2);
  };
  const cnt = new Int32Array(n).fill(1 << 30), cost = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1);
  cnt[0] = 0; cost[0] = 0;
  for (let i = 0; i < n - 1; i++) {
    if (cnt[i] === (1 << 30)) continue;
    // cone of directions from point i that pass within tau of every point so far
    let lo = -Infinity, hi = Infinity, ref = null;
    const jMax = Math.min(n - 1, i + maxSpan);
    for (let j = i + 1; j <= jMax; j++) {
      const dx = QX[first + j] - QX[first + i], dy = QY[first + j] - QY[first + i], d = Math.hypot(dx, dy);
      let a = 0, w = Math.PI;
      if (d > tau) {
        a = Math.atan2(dy, dx);
        if (ref === null) ref = a;
        a -= ref; if (a > Math.PI) a -= 2 * Math.PI; else if (a < -Math.PI) a += 2 * Math.PI;
        w = Math.asin(tau / d);
        // the chord i->j is allowed if its direction passes within tau of all points before j
        if (a >= lo && a <= hi || j === i + 1) {
          const c = cnt[i] + 1, p = cost[i] + pen(i, j);
          if (c < cnt[j] || (c === cnt[j] && p < cost[j])) { cnt[j] = c; cost[j] = p; prev[j] = i; }
        }
        if (a - w > lo) lo = a - w;
        if (a + w < hi) hi = a + w;
        if (lo > hi) break;
      } else {
        const c = cnt[i] + 1, p = cost[i] + pen(i, j);
        if (c < cnt[j] || (c === cnt[j] && p < cost[j])) { cnt[j] = c; cost[j] = p; prev[j] = i; }
      }
    }
  }
  const idx = [];
  for (let j = n - 1; j >= 0; j = prev[j]) { idx.push(first + j); if (j === 0) break; if (prev[j] < 0) { idx.push(first); break; } }
  return idx.reverse();
}

/**
 * Polygon with facets. A coarse optimal polygon (tolerance `ftol`, about the blur scale) is
 * found first. On a straight facet whose corners blur has rounded, a coarse edge runs corner
 * to corner and the points along it have no bow; on an arc, a coarse edge is as long as the
 * tolerance allows, so its points bow by about the full tolerance. Coarse edges that are long
 * and bow-free are facets: they stay single ruler-straight edges. Everything else is refined
 * with the fine polygon as before. Returns { idx, facet } (facet[e] = 1: edge idx[e]..idx[e+1]).
 */
function facetPolygon(QX, QY, first, last, o) {
  const px = o.px || 1, tau = (o.ptol ?? 0.2) * px, maxSpan = Math.round(60 * px);
  const ftol = (o.facetTol ?? 0.45) * px, minLen = (o.facetMin ?? 5) * px, minEndTurn = ((o.facetTurn ?? 30) * Math.PI) / 180;
  if (o.facets === false || ftol <= tau) { const idx = optimalPolygon(QX, QY, first, last, tau, maxSpan); return { idx, facet: new Uint8Array(idx.length) }; }
  const coarse = optimalPolygon(QX, QY, first, last, ftol, maxSpan);
  const idx = [first], facet = [];
  // turn of the coarse polygon at vertex v (Infinity at the two section ends, which are corners
  // or junctions already). On an arc every coarse edge of this length turns < 30 degrees at
  // each end; a facet ends in real corners.
  const nc = coarse.length, closedLoop = nc > 3 && QX[first] === QX[last] && QY[first] === QY[last];
  const turnAt = (v) => {
    let pv = v - 1, nv = v + 1;
    if (v === 0 || v === nc - 1) { if (!closedLoop) return Infinity; pv = nc - 2; nv = 1; }
    const P = coarse[pv], C = coarse[v], Nx = coarse[nv];
    const ax = QX[C] - QX[P], ay = QY[C] - QY[P], bx = QX[Nx] - QX[C], by = QY[Nx] - QY[C];
    return Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
  };
  // candidate facets
  const ne = coarse.length - 1, cand = new Uint8Array(ne);
  for (let e = 0; e < ne; e++) {
    const a = coarse[e], b = coarse[e + 1];
    if (!(b - a >= 4 && Math.hypot(QX[b] - QX[a], QY[b] - QY[a]) >= minLen && turnAt(e) >= minEndTurn && turnAt(e + 1) >= minEndTurn)) continue;
    // ignore the ends, where the rounding of the corner lives
    const cut = Math.max(1, Math.floor((b - a) * 0.15)), ids = [];
    for (let i = a + cut; i <= b - cut; i++) ids.push(i);
    if (ids.length < 3) continue;
    const L = fitLine(QX, QY, ids);
    let dev = 0;
    for (const i of ids) dev = Math.max(dev, Math.abs((QX[i] - L.cx) * L.uy - (QY[i] - L.cy) * L.ux));
    const len = Math.hypot(QX[b] - QX[a], QY[b] - QY[a]);
    // straight: stays near its line and does not bow (an arc edge bows by ~ftol)
    if (dev <= 0.6 * ftol && bowOf(QX, QY, ids, L) <= Math.max((o.facetBow ?? 0.12) * px, 0.004 * len)) cand[e] = 1;
  }
  // Facets come in runs: a faceted shape is straight side after straight side. One flat-looking
  // stretch in an otherwise curved outline (the top of an ear's opening) is part of the curve.
  // A section that is a single straight edge is the exception.
  const context = o.facetContext !== false;
  for (let e = 0; e < ne; e++) {
    const a = coarse[e], b = coarse[e + 1];
    let isFacet = !!cand[e];
    if (isFacet && context && ne > 1) {
      const prev = e > 0 ? cand[e - 1] : closedLoop ? cand[ne - 1] : 0, next = e < ne - 1 ? cand[e + 1] : closedLoop ? cand[0] : 0;
      if (!prev && !next) isFacet = false;
    }
    if (isFacet) { idx.push(b); facet.push(1); }
    else {
      const fine = optimalPolygon(QX, QY, a, b, tau, maxSpan);
      for (let k = 1; k < fine.length; k++) { idx.push(fine[k]); facet.push(0); }
    }
  }
  facet.push(0);
  return { idx, facet: Uint8Array.from(facet) };
}

/** Least-squares line through Q[a..b] (centroid + unit direction), or null if degenerate. */
function lsqLine(QX, QY, a, b) {
  const k = b - a + 1;
  if (k < 2) return null;
  let cx = 0, cy = 0;
  for (let i = a; i <= b; i++) { cx += QX[i]; cy += QY[i]; }
  cx /= k; cy /= k;
  let xx = 0, xy = 0, yy = 0;
  for (let i = a; i <= b; i++) { const dx = QX[i] - cx, dy = QY[i] - cy; xx += dx * dx; xy += dx * dy; yy += dy * dy; }
  if (xx + yy < 1e-12) return null;
  const th = 0.5 * Math.atan2(2 * xy, xx - yy);
  return { cx, cy, ux: Math.cos(th), uy: Math.sin(th) };
}

/** Polygon vertices as points; interior ones moved to the meeting point of their edge lines. */
function adjustVertices(QX, QY, idx, maxShift, fixedEnds, facet = null, facetShift = 0) {
  const m = idx.length, V = idx.map((i) => [QX[i], QY[i]]);
  const lines = [];
  for (let s = 0; s < m - 1; s++) {
    // a facet's line comes from its middle, not from the rounded ends
    const a = idx[s], b = idx[s + 1], cut = facet && facet[s] ? Math.max(1, Math.floor((b - a) * 0.15)) : 0;
    lines.push(lsqLine(QX, QY, a + cut, b - cut));
  }
  const lo = fixedEnds ? 1 : 0, hi = fixedEnds ? m - 2 : m - 1;
  for (let v = lo; v <= hi; v++) {
    const A = lines[(v - 1 + (m - 1)) % (m - 1)], B = lines[v % (m - 1)];
    if (!A || !B) continue;
    const den = A.ux * B.uy - A.uy * B.ux;
    let x, y;
    if (Math.abs(den) < 0.12) { // nearly parallel: project the vertex onto the average line
      const px = V[v][0], py = V[v][1];
      const da = (px - A.cx) * A.uy - (py - A.cy) * A.ux, db = (px - B.cx) * B.uy - (py - B.cy) * B.ux;
      x = px - 0.5 * (da * A.uy + db * B.uy); y = py + 0.5 * (da * A.ux + db * B.ux);
    } else {
      const t = ((B.cx - A.cx) * B.uy - (B.cy - A.cy) * B.ux) / den;
      x = A.cx + A.ux * t; y = A.cy + A.uy * t;
    }
    const dx = x - V[v][0], dy = y - V[v][1], d = Math.hypot(dx, dy);
    // where two facets meet, the true corner lies beyond the blur-rounded outline
    const sA = (v - 1 + (m - 1)) % (m - 1), sB = v % (m - 1);
    const lim = facet && facet[sA] && facet[sB] ? Math.max(maxShift, facetShift) : maxShift;
    if (d > lim) { x = V[v][0] + (dx * lim) / d; y = V[v][1] + (dy * lim) / d; }
    V[v] = [x, y];
  }
  return V;
}

/** Potrace's alpha for vertex b between a and c: >= 1 means corner. `unit` is the rounding scale. */
function cornerAlpha(a, b, c, unit) {
  const dx = c[0] - a[0], dy = c[1] - a[1], l = Math.hypot(dx, dy);
  if (l < 1e-9) return 2;
  const dd = Math.abs((b[0] - a[0]) * dy - (b[1] - a[1]) * dx) / l / unit;
  return (dd > 1 ? 1 - 1 / dd : 0) / 0.75;
}

function emitPolyCurve(V0, segs, o, cyclic, facet = null) {
  // polygon vertices that nearly coincide are one vertex (two corners under a pixel apart
  // would only leave a stub between them); fixed end vertices are always kept
  const minEdge = (o.minEdge ?? 0) * (o.px || 1);
  let V = V0;
  if (minEdge > 0 && V0.length > 3) {
    V = [V0[0]];
    for (let i = 1; i < V0.length - 1; i++) {
      const p = V[V.length - 1], q = V0[i];
      if (Math.hypot(q[0] - p[0], q[1] - p[1]) >= minEdge) V.push(q);
    }
    const e = V0[V0.length - 1], l = V[V.length - 1];
    if (V.length > 2 && Math.hypot(e[0] - l[0], e[1] - l[1]) < minEdge) V.pop();
    V.push(e);
    if (cyclic && V.length < 4) V = V0;
  }
  const m = V.length, unit = (o.cornerUnit ?? 0.3) * (o.px || 1), amax = o.alphaMax ?? 1, minTurn = ((o.minTurn ?? 35) * Math.PI) / 180, minSide = (o.minSide ?? 3.5) * (o.px || 1), longSide = (o.longSide ?? 8) * (o.px || 1), shortSide = (o.shortSide ?? 2.5) * (o.px || 1);
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  // pieces are collected per run (corner to corner) so each run can be merged afterwards
  let run = [], pen, start;
  const runs = [];
  const line = (p) => { run.push({ t: 0, x: p[0], y: p[1] }); pen = p; };
  const closeRun = () => { if (run.length) runs.push(run); run = []; };
  const around = (prev, v, next, onFacet) => {
    // a vertex at the end of a facet is always a break: the facet is drawn as one straight line
    if (onFacet) { line(v); closeRun(); return; }
    let alpha = cornerAlpha(prev, v, next, unit);
    // A corner must also turn sharply. The polygon of a small circle sticks out far enough to
    // pass the distance test, but each of its vertices turns only 20–30 degrees; a facet corner
    // turns 45 or more.
    if (alpha >= amax) {
      const ax = v[0] - prev[0], ay = v[1] - prev[1], bx = next[0] - v[0], by = next[1] - v[1];
      const turn = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
      // ...and have two real sides: a tiny circle's polygon has few vertices, each turning
      // sharply, but its sides are only 2-3 px long
      // (a stroke end in lettering is a short edge between two long ones: one long side is
      // enough there, as long as the short one is not tiny)
      const sa = Math.hypot(ax, ay), sb = Math.hypot(bx, by), lo = Math.min(sa, sb), hi = Math.max(sa, sb);
      if (turn < minTurn || (lo < minSide && !(hi >= longSide && lo >= shortSide))) alpha = Math.min(alpha, 0.99 * amax);
    }
    if (alpha >= amax) { line(v); closeRun(); return; }
    const a = mid(prev, v), b = mid(v, next), al = 0.5 + 0.5 * Math.max(alpha, 0.55);
    if (Math.hypot(pen[0] - a[0], pen[1] - a[1]) > 1e-6) line(a);
    const c1 = lerp(prev, v, al), c2 = lerp(next, v, al);
    run.push({ t: 1, x1: c1[0], y1: c1[1], x2: c2[0], y2: c2[1], x: b[0], y: b[1] });
    pen = b;
  };
  if (!cyclic) {
    start = pen = V[0];
    for (let i = 1; i < m - 1; i++) around(V[i - 1], V[i], V[i + 1], !!(facet && V === V0 && (facet[i - 1] || facet[i])));
    line(V[m - 1]);
  } else {
    // cyclic: V[m-1] is the same vertex as V[0]; start on the midpoint of the last edge
    const k = m - 1;
    start = pen = mid(V[k - 1], V[0]);
    for (let i = 0; i < k; i++) around(V[(i - 1 + k) % k], V[i], V[(i + 1) % k], !!(facet && V === V0 && (facet[(i - 1 + k) % k] || facet[i])));
    if (Math.hypot(pen[0] - start[0], pen[1] - start[1]) > 1e-6) line(start);
  }
  closeRun();
  let at = start;
  for (const r of runs) { mergeRun(at, r, segs, o); const l = r[r.length - 1]; at = [l.x, l.y]; }
  return start;
}

/**
 * Curve merging (Potrace's last step, done here by re-fitting): a run of small
 * smooth pieces between two corners is replaced by the fewest cubic Béziers
 * that stay within `optTol` of it. The run is already smooth, so this removes
 * anchor points without bringing any wobble back.
 */
function mergeRun(from, run, segs, o) {
  const px = o.px || 1, lineTol = Math.min(o.tol * 0.12, 0.08 * px);
  if (run.length === 1 || o.optTol === 0) {
    let p = from;
    for (const g of run) {
      if (g.t === 0) segs.push(g); else emitCubic(segs, p[0], p[1], g.x1, g.y1, g.x2, g.y2, g.x, g.y, lineTol);
      p = [g.x, g.y];
    }
    return;
  }
  // dense samples along the run
  const X = [from[0]], Y = [from[1]], step = Math.max(0.5, 0.35 * px);
  let p = from;
  for (const g of run) {
    if (g.t === 0) {
      const n = Math.max(1, Math.ceil(Math.hypot(g.x - p[0], g.y - p[1]) / step));
      for (let i = 1; i <= n; i++) { X.push(p[0] + ((g.x - p[0]) * i) / n); Y.push(p[1] + ((g.y - p[1]) * i) / n); }
    } else {
      const len = Math.hypot(g.x1 - p[0], g.y1 - p[1]) + Math.hypot(g.x2 - g.x1, g.y2 - g.y1) + Math.hypot(g.x - g.x2, g.y - g.y2);
      const n = Math.max(4, Math.ceil(len / step));
      for (let i = 1; i <= n; i++) {
        const t = i / n, u = 1 - t;
        X.push(u * u * u * p[0] + 3 * u * u * t * g.x1 + 3 * u * t * t * g.x2 + t * t * t * g.x);
        Y.push(u * u * u * p[1] + 3 * u * u * t * g.y1 + 3 * u * t * t * g.y2 + t * t * t * g.y);
      }
    }
    p = [g.x, g.y];
  }
  const n = X.length, QX = Float64Array.from(X), QY = Float64Array.from(Y);
  // end tangents: exact directions of the run's first and last piece
  const f = run[0], l = run[run.length - 1], bl = run.length > 1 ? run[run.length - 2] : null;
  const t1 = f.t === 0 ? norm(f.x - from[0], f.y - from[1]) : norm(f.x1 - from[0], f.y1 - from[1]);
  const lp = bl ? [bl.x, bl.y] : from;
  const t2 = l.t === 0 ? norm(lp[0] - l.x, lp[1] - l.y) : norm(l.x2 - l.x, l.y2 - l.y);
  const tol = (o.optTol ?? 0.1) * px;
  if (o.longestFit === false) fitCubic(QX, QY, 0, n - 1, t1[0], t1[1], t2[0], t2[1], tol * tol, segs, lineTol, 0);
  else fitLongest(QX, QY, 0, n - 1, t1[0], t1[1], t2[0], t2[1], tol * tol, segs, lineTol);
}

function potraceOpen(QX, QY, first, last, segs, o) {
  const px = o.px || 1, tau = (o.ptol ?? 0.2) * px;
  const { idx, facet } = facetPolygon(QX, QY, first, last, o);
  const V = adjustVertices(QX, QY, idx, (o.pshift ?? 1.5) * tau, true, facet, (o.facetShift ?? 1.2) * px);
  emitPolyCurve(V, segs, o, false, facet);
}

function potraceClosed(QX, QY, m, o) {
  const px = o.px || 1, tau = (o.ptol ?? 0.2) * px;
  // start the cycle at the sharpest local turn so a real corner is never forced mid-edge
  const AX = new Float64Array(m + 1), AY = new Float64Array(m + 1);
  let s0 = 0, best = -1;
  const k = Math.max(2, Math.round(1.5 * px));
  if (m > 4 * k) for (let i = 0; i < m; i++) {
    const a = (i - k + m) % m, b = (i + k) % m;
    const ax = QX[i] - QX[a], ay = QY[i] - QY[a], bx = QX[b] - QX[i], by = QY[b] - QY[i];
    const t = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
    if (t > best) { best = t; s0 = i; }
  }
  for (let j = 0; j <= m; j++) { AX[j] = QX[(s0 + j) % m]; AY[j] = QY[(s0 + j) % m]; }
  const { idx, facet } = facetPolygon(AX, AY, 0, m, o);
  const res = { sx: AX[0], sy: AY[0], segs: [] };
  if (idx.length < 4) { // degenerate (tiny loop): fall back to the points themselves
    for (let j = 1; j <= m; j++) res.segs.push({ t: 0, x: AX[j], y: AY[j] });
    return res;
  }
  const V = adjustVertices(AX, AY, idx, (o.pshift ?? 1.5) * tau, false, facet, (o.facetShift ?? 1.2) * px);
  V[V.length - 1] = V[0];
  const start = emitPolyCurve(V, res.segs, o, true, facet);
  res.sx = start[0]; res.sy = start[1];
  return res;
}


/** Best single cubic through Q[first..last] with the given end tangents: { bz, err } (err = max squared distance). */
function fitOne(QX, QY, first, last, t1x, t1y, t2x, t2y, err2) {
  if (last - first < 2) {
    const d = Math.hypot(QX[last] - QX[first], QY[last] - QY[first]) / 3;
    return { bz: [QX[first], QY[first], QX[first] + t1x * d, QY[first] + t1y * d, QX[last] + t2x * d, QY[last] + t2y * d, QX[last], QY[last]], err: 0 };
  }
  let u = chordParam(QX, QY, first, last);
  let bz = genBezier(QX, QY, first, last, u, t1x, t1y, t2x, t2y);
  let [e] = maxError(QX, QY, first, last, bz, u);
  let best = { bz, err: e };
  for (let it = 0; it < 4 && best.err >= err2 && best.err < err2 * 6; it++) {
    u = reparam(QX, QY, first, last, u, bz);
    bz = genBezier(QX, QY, first, last, u, t1x, t1y, t2x, t2y);
    [e] = maxError(QX, QY, first, last, bz, u);
    if (e < best.err) best = { bz, err: e };
  }
  return best;
}

/**
 * Longest-fit segmentation: from the current point, the next cubic reaches as
 * far along the run as it can while staying within tolerance (binary search on
 * its end), then the next one starts there with a matching tangent. Splitting
 * at the worst point and recursing (Schneider) is simpler but spends more
 * pieces than the run needs; this uses close to the fewest.
 */
function fitLongest(QX, QY, first, last, t1x, t1y, t2x, t2y, err2, segs, lineTol) {
  const tanAt = (j) => { // direction of travel at an interior sample
    const w = Math.max(1, Math.min(3, j - first, last - j));
    return norm(QX[j + w] - QX[j - w], QY[j + w] - QY[j - w]);
  };
  let i = first, sx = t1x, sy = t1y;
  const minTail = 6;
  while (i < last) {
    // does one cubic from i to j fit?
    const tryTo = (j) => {
      let ex = t2x, ey = t2y;
      if (j < last) { const t = tanAt(j); ex = -t[0]; ey = -t[1]; }
      const f = fitOne(QX, QY, i, j, sx, sy, ex, ey, err2);
      return f.err < err2 ? { f, ex, ey } : null;
    };
    let got = tryTo(last), j = last;
    if (!got) {
      // "Fits up to j" is not monotone in j on a wobbly run (a shorter span can fail where a
      // longer one fits), so a binary search can stall and creep forward one sample at a time.
      // Candidate ends are tried from far to near; the first that fits wins, then it is
      // extended sample by sample while it still fits.
      got = null;
      const span = last - i;
      for (let frac = 0.8; !got && span * frac >= 2; frac *= 0.8) {
        const cand = i + Math.max(2, Math.round(span * frac));
        if (cand >= last) continue;
        const g = tryTo(cand);
        if (g) { got = g; j = cand; }
      }
      if (got) {
        for (let step = Math.max(1, (last - j) >> 3); step >= 1; step >>= 1) {
          for (;;) { const nj = j + step; if (nj >= last) break; const g = tryTo(nj); if (!g) break; got = g; j = nj; }
        }
      } else {
        // no span from here fits as one curve (a tangent estimate is off, or the run turns too
        // tightly): the rest goes to the recursive fitter instead of creeping forward in stubs
        fitCubic(QX, QY, i, last, sx, sy, t2x, t2y, err2, segs, lineTol, 0);
        return;
      }
    }
    // Never leave a tail of a few samples: it would become a tiny stub. Either this curve
    // reaches the end at a slightly relaxed tolerance, or it stops earlier so the tail is a
    // proper curve of its own.
    if (j < last && last - j < minTail) {
      const f = fitOne(QX, QY, i, last, sx, sy, t2x, t2y, err2 * 2.25);
      if (f.err < err2 * 2.25) { got = { f, ex: t2x, ey: t2y }; j = last; }
      else if (j - i > 2 * minTail) {
        const nj = last - minTail, t = tanAt(nj);
        got = { f: fitOne(QX, QY, i, nj, sx, sy, -t[0], -t[1], Infinity), ex: -t[0], ey: -t[1] };
        j = nj;
      }
    }
    const b = got.f.bz;
    emitCubic(segs, b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], lineTol);
    if (j < last) { sx = -got.ex; sy = -got.ey; }
    i = j;
  }
}
