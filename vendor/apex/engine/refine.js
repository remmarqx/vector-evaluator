// Fit by rendering. The usual order is pixels -> color decision -> outline -> curve, so the
// geometry only ever sees decisions, not the image. This stage closes the loop: the fitted
// shapes are rendered back to pixels through a model of how the bitmap was made (area
// coverage, then a blur), compared with the bitmap, and their points are moved to make the
// two agree. It is the classical idea behind "inverting rasterization": the best vector
// drawing is the simple one whose rendering reproduces the picture.
//
// What moves: anchor points (chain joints and junctions) and the lengths of curve handles.
// A smooth joint moves only across its curve and handles only change length, so a smooth
// outline stays smooth; the number of points never changes. Every window is rendered again
// from scratch at the end and put back if it is not closer to the image than it was.

const SS = 3; // sub-samples per pixel side for coverage
const CURVE_STEPS = 8;

/** Polyline of segment j of a fit, from its start to its end. */
function segPoly(f, j) {
  const g = f.segs[j], px = j === 0 ? f.sx : f.segs[j - 1].x, py = j === 0 ? f.sy : f.segs[j - 1].y;
  if (g.t === 0) return [px, py, g.x, g.y];
  // enough chords that they stay within a few hundredths of a pixel of the curve: a coarse
  // polyline lies inside every bulge, and the fit would push the outline out to make up for it
  const span = Math.hypot(g.x1 - px, g.y1 - py) + Math.hypot(g.x2 - g.x1, g.y2 - g.y1) + Math.hypot(g.x - g.x2, g.y - g.y2);
  const steps = Math.max(CURVE_STEPS, Math.min(64, Math.ceil(span / 4)));
  const out = [px, py];
  for (let k = 1; k <= steps; k++) {
    const t = k / steps, u = 1 - t;
    out.push(u * u * u * px + 3 * u * u * t * g.x1 + 3 * u * t * t * g.x2 + t * t * t * g.x, u * u * u * py + 3 * u * u * t * g.y1 + 3 * u * t * t * g.y2 + t * t * t * g.y);
  }
  return out;
}

/** Flatten a fit ({sx, sy, segs}) to a polyline [x0, y0, x1, y1, ...]. */
function flatten(f) {
  const out = [f.sx, f.sy];
  for (let j = 0; j < f.segs.length; j++) { const p = segPoly(f, j); for (let i = 2; i < p.length; i++) out.push(p[i]); }
  return out;
}

function gaussKernel(sigma) {
  const r = Math.max(1, Math.ceil(3 * sigma)), k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return { k, r };
}

/** Separable Gaussian blur of a w x h x 3 float image (edges clamped). */
function blur3(img, w, h, sigma) {
  if (sigma < 0.05) return Float32Array.from(img);
  const { k, r } = gaussKernel(sigma);
  const tmp = new Float32Array(img.length), out = new Float32Array(img.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0, b = 0, c = 0;
    for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i, o = (y * w + xx) * 3, kv = k[i + r]; a += img[o] * kv; b += img[o + 1] * kv; c += img[o + 2] * kv; }
    const o = (y * w + x) * 3; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let a = 0, b = 0, c = 0;
    for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i, o = (yy * w + x) * 3, kv = k[i + r]; a += tmp[o] * kv; b += tmp[o + 1] * kv; c += tmp[o + 2] * kv; }
    const o = (y * w + x) * 3; out[o] = a; out[o + 1] = b; out[o + 2] = c;
  }
  return out;
}

/**
 * Render the regions that reach a window: area coverage per pixel (SS x SS samples, even-odd
 * fill of each region's rings), as a w x h x 3 color image. Samples no drawn region covers
 * take the source pixel, so they never count as error.
 */
function renderWindow(win, polys, ringsOf, regRGB, src, W) {
  const { x0, y0, w, h } = win, ws = w * SS, hs = h * SS;
  const acc = new Float32Array(w * h * 3), cnt = new Float32Array(w * h);
  const xs = [];
  for (const [r, rings] of ringsOf) {
    const cr = regRGB[r * 3], cg = regRGB[r * 3 + 1], cb = regRGB[r * 3 + 2];
    const edges = []; // edges of this region that cross the window's rows
    for (const ring of rings) for (const [ci] of ring) {
      const p = polys[ci];
      for (let i = 0; i + 3 < p.length; i += 2) {
        const ay = p[i + 1], by = p[i + 3];
        if (ay === by || (ay < y0 && by < y0) || (ay > y0 + h && by > y0 + h)) continue;
        edges.push(p[i], ay, p[i + 2], by);
      }
    }
    if (!edges.length) continue;
    for (let sy = 0; sy < hs; sy++) {
      const y = y0 + (sy + 0.5) / SS;
      xs.length = 0;
      for (let e = 0; e < edges.length; e += 4) {
        const ay = edges[e + 1], by = edges[e + 3];
        if ((ay <= y) === (by <= y)) continue;
        xs.push(edges[e] + ((y - ay) / (by - ay)) * (edges[e + 2] - edges[e]));
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      const py = (sy / SS) | 0;
      for (let i = 0; i + 1 < xs.length; i += 2) {
        let sa = Math.ceil((xs[i] - x0) * SS - 0.5), sb = Math.ceil((xs[i + 1] - x0) * SS - 0.5) - 1;
        if (sa < 0) sa = 0; if (sb >= ws) sb = ws - 1;
        for (let sx = sa; sx <= sb; sx++) { const q = py * w + ((sx / SS) | 0); acc[q * 3] += cr; acc[q * 3 + 1] += cg; acc[q * 3 + 2] += cb; cnt[q]++; }
      }
    }
  }
  const full = SS * SS, img = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const q = y * w + x, o = ((y0 + y) * W + x0 + x) * 4, miss = Math.max(0, full - cnt[q]), n = Math.max(full, cnt[q]);
    img[q * 3] = (acc[q * 3] + miss * src[o]) / n; img[q * 3 + 1] = (acc[q * 3 + 1] + miss * src[o + 1]) / n; img[q * 3 + 2] = (acc[q * 3 + 2] + miss * src[o + 2]) / n;
  }
  return img;
}

function sqErr(R, S, w, h, m) {
  let e = 0;
  for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) { const o = (y * w + x) * 3; const a = R[o] - S[o], b = R[o + 1] - S[o + 1], c = R[o + 2] - S[o + 2]; e += a * a + b * b + c * c; }
  return e;
}

const boxOf = (p) => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (let i = 0; i < p.length; i += 2) { if (p[i] < a) a = p[i]; if (p[i] > c) c = p[i]; if (p[i + 1] < b) b = p[i + 1]; if (p[i + 1] > d) d = p[i + 1]; } return [a, b, c, d]; };

/**
 * @param chains   traced chains ({left, right, closed})
 * @param fits     fitChain results per chain; moved points are written back here
 * @param rings    rings[r] = [[halfEdge, ...], ...], with hChain / hRev per half-edge
 * @param regRGB   Float32Array(nReg * 3) fill color per region (negative = not drawn)
 * @param src      prepared RGBA image the outlines were traced from (W x H)
 * @param movable  Uint8Array per chain: 0 fixed, 1 its points may move, 2 also "straight-sided"
 *                 (short curves on it become straight segments first)
 * @param windows  [{x0, y0, x1, y1}] in image pixels, fitted first (each should hold whole shapes);
 *                 with `tile` > 0 the rest of the picture follows in tiles
 */
export function refineByRendering(chains, fits, rings, hChain, hRev, regRGB, src, W, H, movable, windows, { sigmas = [1.5, 2.1, 2.7, 3.3], steps = [1, 0.5, 0.25], sweeps = 3, maxMove = 3, minGain = 0.5, shortCurve = 0, bendGain = 0, bendStep = 0.5, bendMin = 0.75, bendLog = null, mitre = 0, mitreSide = 7.5, mitreLoss = 0.03, mitreLog = null, curves = true, tile = 0, margin = 36, tipTurn = 0, tipGap = 1, pinEnds = null, pinLen = 0, swing = 3, low = null, lowWeight = 1, lowSigmas = [0.01, 0.75, 1.2, 1.8], log = null, onProgress = null } = {}) {
  const nReg = rings.length;
  // On a straight-sided shape a short curved piece is the rounding of a corner or the wobble of a
  // thin line, not a drawn curve: it becomes a straight segment whose ends the fit may place.
  // An end that an earlier step has just drawn from the shapes themselves (`pinEnds`: '<outline>:s'
  // or ':e') stays as drawn over its last `pinLen`: where a band thins to nothing the picture
  // has too little of its color left to place the points by.
  const pinned = new Set(), pinnedEnd = [];
  if (pinEnds && pinLen > 0) for (const key of pinEnds) {
    const [c, which] = key.split(':'), ci = +c, f = fits[ci];
    if (!f || !f.segs.length) continue;
    const n = f.segs.length, atStart = which === 's';
    pinnedEnd.push([ci, atStart]);
    let acc = 0;
    for (let q = 0; q < n; q++) {
      const sj = atStart ? q : n - 1 - q, g = f.segs[sj], px = sj === 0 ? f.sx : f.segs[sj - 1].x, py = sj === 0 ? f.sy : f.segs[sj - 1].y;
      acc += Math.hypot(g.x - px, g.y - py);
      if (q > 0 && acc > pinLen) break; // (the piece at the end itself is always pinned, however long)
      pinned.add(g);
    }
  }
  const undo = [];
  if (shortCurve > 0) for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || movable[ci] !== 2) continue;
    let px = f.sx, py = f.sy;
    for (const g of f.segs) {
      if (g.t === 1 && !pinned.has(g) && Math.hypot(g.x - px, g.y - py) <= shortCurve) { undo.push([g, g.x1, g.y1, g.x2, g.y2]); g.t = 0; }
      px = g.x; py = g.y;
    }
  }
  // A stroke end that was fitted as a single sharp point cannot open into a square end, because
  // the fit never adds points. On straight-sided shapes such a tip (two straight segments folding
  // back by more than `tipTurn` degrees) gets a second point right beside the first; the fit then
  // moves the two apart if the image shows an end with width, or leaves them together if not.
  if (tipTurn > 0) for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || movable[ci] !== 2) continue;
    for (let j = f.segs.length - 2; j >= 0; j--) {
      const a = f.segs[j], b = f.segs[j + 1];
      if (a.t !== 0 || b.t !== 0) continue;
      const px = j === 0 ? f.sx : f.segs[j - 1].x, py = j === 0 ? f.sy : f.segs[j - 1].y;
      let ix = a.x - px, iy = a.y - py, ox = b.x - a.x, oy = b.y - a.y;
      const il = Math.hypot(ix, iy), ol = Math.hypot(ox, oy);
      if (il < 4 * tipGap || ol < 4 * tipGap) continue;
      ix /= il; iy /= il; ox /= ol; oy /= ol;
      if (ix * ox + iy * oy > Math.cos((tipTurn * Math.PI) / 180)) continue;
      // across the tip: perpendicular to the direction the stroke points in
      let tx = ix - ox, ty = iy - oy; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      const nx = -ty, ny = tx, sgn = nx * ix + ny * iy > 0 ? -1 : 1; // first point on the incoming side
      const vx = a.x, vy = a.y;
      a.x = vx + sgn * nx * tipGap / 2; a.y = vy + sgn * ny * tipGap / 2;
      f.segs.splice(j + 1, 0, { t: 0, x: vx - sgn * nx * tipGap / 2, y: vy - sgn * ny * tipGap / 2 });
    }
  }
  const polys = fits.map((f) => (f ? flatten(f) : null));
  const boxes = polys.map((p) => (p ? boxOf(p) : null));
  const done = new Set(); // "chain:point" already fitted in an earlier window
  for (const [ci, atStart] of pinnedEnd) {
    const f = fits[ci], n = f.segs.length;
    done.add(ci + ':' + (atStart ? -1 : n - 1));
    // (a pinned piece keeps both its ends and its handles)
    for (let sj = 0; sj < n; sj++) if (pinned.has(f.segs[sj])) { done.add(ci + ':' + sj); done.add(ci + ':' + (sj - 1)); done.add(ci + ':h' + sj + '1'); done.add(ci + ':h' + sj + '2'); }
  }
  const bent = new Set(); // straightened pieces already asked whether they should be curves after all
  let moved = 0, before = 0, after = 0, nWin = 0, nRevert = 0;

  const fitWindow = (wn) => {
    const sMax = Math.max(...sigmas), pad = Math.ceil(3 * sMax) + 2, ext = pad + margin;
    const x0 = Math.max(0, Math.floor(wn.x0) - ext), y0 = Math.max(0, Math.floor(wn.y0) - ext), x1 = Math.min(W, Math.ceil(wn.x1) + ext), y1 = Math.min(H, Math.ceil(wn.y1) + ext);
    const w = x1 - x0, h = y1 - y0, win = { x0, y0, w, h };
    if (w < 8 || h < 8) return;
    const inWin = (x, y) => x >= wn.x0 && x < wn.x1 && y >= wn.y0 && y < wn.y1;
    const inBox = (b) => b[0] >= x0 + pad && b[2] <= x1 - pad && b[1] >= y0 + pad && b[3] <= y1 - pad;
    const col = (r) => (r >= 0 && regRGB[r * 3] >= 0 ? [regRGB[r * 3], regRGB[r * 3 + 1], regRGB[r * 3 + 2]] : null);

    // ---- what can move here ----
    const vars = [], nodeMap = new Map(), local = [];
    for (let ci = 0; ci < chains.length; ci++) {
      const f = fits[ci], b = boxes[ci];
      if (!f || !b || b[2] < x0 || b[0] > x1 || b[3] < y0 || b[1] > y1) continue;
      local.push(ci);
      const c = chains[ci], cl = col(c.left), cr = col(c.right), n = f.segs.length;
      if (!n) continue;
      const dFwd = cl && cr ? [cl[0] - cr[0], cl[1] - cr[1], cl[2] - cr[2]] : null; // left minus right, walking forward
      f._d = dFwd;
      const can = movable[ci] && dFwd, pt = (j) => (j < 0 ? [f.sx, f.sy] : [f.segs[j].x, f.segs[j].y]);
      const segOk = (j) => curves || f.segs[j].t === 0;
      if (can) for (let j = 0; j < n - 1; j++) { // joints
        const [x, y] = pt(j);
        if (!inWin(x, y) || done.has(ci + ':' + j) || !segOk(j) || !segOk(j + 1)) continue;
        vars.push({ kind: 'v', x, y, ox: x, oy: y, refs: [[ci, j]], inc: [[ci, j, 1], [ci, j + 1, 0]] });
      }
      for (const [j, sj, end] of [[-1, 0, 0], [n - 1, n - 1, 1]]) { // ends -> junction nodes
        const [x, y] = pt(j), key = Math.round(x * 16) + ':' + Math.round(y * 16);
        let nd = nodeMap.get(key);
        if (!nd) { nd = { kind: 'v', x, y, ox: x, oy: y, refs: [], inc: [], ok: true }; nodeMap.set(key, nd); }
        if (!can || !inWin(x, y) || !segOk(sj) || done.has(ci + ':' + j)) nd.ok = false;
        nd.refs.push([ci, j]); nd.inc.push([ci, sj, end]);
      }
      if (can && curves) for (let j = 0; j < n; j++) { // handle lengths
        const g = f.segs[j];
        if (g.t !== 1) continue;
        const [ax, ay] = pt(j - 1);
        for (const which of [1, 2]) {
          const qx = which === 1 ? ax : g.x, qy = which === 1 ? ay : g.y, hx = which === 1 ? g.x1 : g.x2, hy = which === 1 ? g.y1 : g.y2, len = Math.hypot(hx - qx, hy - qy);
          if (len < 0.75 || !inWin(qx, qy) || done.has(ci + ':h' + j + which)) continue;
          vars.push({ kind: 'h', ci, sj: j, which, ux: (hx - qx) / len, uy: (hy - qy) / len, len, olen: len });
        }
      }
    }
    for (const nd of nodeMap.values()) if (nd.ok && nd.inc.length >= 2) vars.push(nd);
    // every segment a variable touches must lie inside the rendered area, or its effect cannot be measured
    const usable = vars.filter((v) => {
      const inc = v.kind === 'h' ? [[v.ci, v.sj]] : v.inc;
      for (const [ci, sj] of inc) if (!inBox(boxOf(segPoly(fits[ci], sj)))) return false;
      return true;
    });
    if (!usable.length) return;

    // ---- render what is there ----
    const ringsOf = new Map();
    for (let r = 0; r < nReg; r++) {
      if (!rings[r] || regRGB[r * 3] < 0) continue;
      let hit = false;
      for (const ring of rings[r]) { for (const hE of ring) { const b = boxes[hChain[hE]]; if (b && b[2] >= x0 && b[0] <= x1 && b[3] >= y0 && b[1] <= y1) { hit = true; break; } } if (hit) break; }
      if (hit) ringsOf.set(r, rings[r].map((ring) => ring.map((hE) => [hChain[hE], hRev[hE]])));
    }
    const S = new Float32Array(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = ((y0 + y) * W + x0 + x) * 4, q = (y * w + x) * 3; S[q] = src[o]; S[q + 1] = src[o + 1]; S[q + 2] = src[o + 2]; }
    // Second reference: the picture as it was given. Its pixels are the only ones that were
    // measured; the enlarged copy above is an interpolation of them (smooth, good for guiding small
    // moves, but it carries the enlarger's and the denoiser's own touch). A rendering is brought
    // down to that grid by a small blur and the average over each original pixel's f x f block.
    const lf = low ? low.f : 0;
    const cx0 = low ? Math.ceil((x0 + pad) / lf) : 0, cy0 = low ? Math.ceil((y0 + pad) / lf) : 0, cx1 = low ? Math.floor((x1 - pad) / lf) : 0, cy1 = low ? Math.floor((y1 - pad) / lf) : 0;
    const nlx = cx1 - cx0, nly = cy1 - cy0, hasLow = !!low && nlx > 0 && nly > 0, wl = hasLow ? lowWeight * lf * lf : 0; // weight: one original pixel counts as the f x f enlarged ones it covers
    const O = hasLow ? new Float32Array(nlx * nly * 3) : null;
    if (hasLow) for (let cy = 0; cy < nly; cy++) for (let cx = 0; cx < nlx; cx++) { const o = ((cy0 + cy) * low.w + cx0 + cx) * 4, q = (cy * nlx + cx) * 3; O[q] = low.data[o]; O[q + 1] = low.data[o + 1]; O[q + 2] = low.data[o + 2]; }
    const toLow = (Rb) => { // block averages of a blurred w x h rendering
      const A = new Float32Array(nlx * nly * 3), inv = 1 / (lf * lf);
      for (let cy = 0; cy < nly; cy++) for (let cx = 0; cx < nlx; cx++) {
        let a = 0, b = 0, c = 0;
        const bx = (cx0 + cx) * lf - x0, by = (cy0 + cy) * lf - y0;
        for (let j = 0; j < lf; j++) for (let i = 0; i < lf; i++) { const o = ((by + j) * w + bx + i) * 3; a += Rb[o]; b += Rb[o + 1]; c += Rb[o + 2]; }
        const q = (cy * nlx + cx) * 3; A[q] = a * inv; A[q + 1] = b * inv; A[q + 2] = c * inv;
      }
      return A;
    };
    const lowErr = (A) => { let e = 0; for (let i = 0; i < A.length; i++) { const d = A[i] - O[i]; e += d * d; } return e; };
    const mine = new Set();
    for (const ci of local) for (const g of fits[ci].segs) mine.add(g);
    const reflatten = () => { for (const ci of local) { polys[ci] = flatten(fits[ci]); boxes[ci] = boxOf(polys[ci]); } };
    const C0 = renderWindow(win, polys, ringsOf, regRGB, src, W);
    let sigma = sigmas[0], best = Infinity;
    for (const sg of sigmas) { const e = sqErr(blur3(C0, w, h, sg), S, w, h, pad); if (e < best) { best = e; sigma = sg; } }
    let sigmaLow = lowSigmas[0];
    if (hasLow) { let bl = Infinity; for (const sg of lowSigmas) { const e = lowErr(toLow(blur3(C0, w, h, sg))); if (e < bl) { bl = e; sigmaLow = sg; } } }
    const { k: kern, r: rad } = gaussKernel(sigma);
    const { k: kernL, r: radL } = gaussKernel(Math.max(sigmaLow, 0.05));
    // squared difference to both references (the low one weighted so a pixel of it counts as the area it covers)
    const evalFull = (C) => sqErr(blur3(C, w, h, sigma), S, w, h, pad) + (hasLow ? wl * lowErr(toLow(blur3(C, w, h, sigmaLow))) : 0);
    // reference: the window as fitted so far, with any converted curves still curves
    let eRef = -1;
    const conv = undo.filter((u) => mine.has(u[0]) && u[0].t === 0);
    if (conv.length) {
      for (const [g, a, b, c, d] of conv) { g.t = 1; g.x1 = a; g.y1 = b; g.x2 = c; g.y2 = d; }
      reflatten();
      eRef = evalFull(renderWindow(win, polys, ringsOf, regRGB, src, W));
      for (const [g] of conv) g.t = 0;
      reflatten();
    }
    const Rimg = blur3(C0, w, h, sigma), Alow = hasLow ? toLow(blur3(C0, w, h, sigmaLow)) : null;
    const eHi0 = sqErr(Rimg, S, w, h, pad), eLo0 = hasLow ? lowErr(Alow) : 0, e0 = eHi0 + wl * eLo0, ref = eRef >= 0 ? eRef : e0;
    const snap = local.map((ci) => ({ sx: fits[ci].sx, sy: fits[ci].sy, segs: fits[ci].segs.map((g) => ({ ...g })) }));
    const putBack = () => {
      local.forEach((ci, i) => { const f = fits[ci], sv = snap[i]; f.sx = sv.sx; f.sy = sv.sy; f.segs.forEach((g, q) => Object.assign(g, sv.segs[q])); });
      for (const [g, a, b, c, d] of conv) { g.t = 1; g.x1 = a; g.y1 = b; g.x2 = c; g.y2 = d; }
      reflatten();
    };

    // ---- moving things ----
    const setV = (v, nx, ny) => {
      const dx = nx - v.x, dy = ny - v.y;
      for (const [ci, j] of v.refs) { const f = fits[ci]; if (j < 0) { f.sx = nx; f.sy = ny; } else { f.segs[j].x = nx; f.segs[j].y = ny; } }
      // a curve's handle travels with its anchor, so the direction it leaves in is kept
      for (const [ci, sj, end] of v.inc) { const g = fits[ci].segs[sj]; if (g.t !== 1) continue; if (end === 0) { g.x1 += dx; g.y1 += dy; } else { g.x2 += dx; g.y2 += dy; } }
      v.x = nx; v.y = ny;
    };
    const setH = (v, len) => {
      const f = fits[v.ci], g = f.segs[v.sj];
      if (v.which === 1) { const ax = v.sj === 0 ? f.sx : f.segs[v.sj - 1].x, ay = v.sj === 0 ? f.sy : f.segs[v.sj - 1].y; g.x1 = ax + v.ux * len; g.y1 = ay + v.uy * len; } else { g.x2 = g.x + v.ux * len; g.y2 = g.y + v.uy * len; }
      v.len = len;
    };
    // The pixels between a segment's old and new course change sides of it. With the old course
    // walked forward and the new one back, the winding number of that loop times (left - right)
    // is the color change (tracer convention: left of a forward step is the side with negative
    // cross product, y down; a loop with positive shoelace area winds +1).
    const cr = [];
    const trial = (segsAff, mutate, revert) => {
      const olds = segsAff.map(([ci, sj]) => segPoly(fits[ci], sj));
      mutate();
      const loops = segsAff.map(([ci, sj], i) => { const nw = segPoly(fits[ci], sj), lp = olds[i].slice(); for (let q = nw.length - 2; q >= 0; q -= 2) lp.push(nw[q], nw[q + 1]); return lp; });
      revert();
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const lp of loops) for (let i = 0; i < lp.length; i += 2) { if (lp[i] < bx0) bx0 = lp[i]; if (lp[i] > bx1) bx1 = lp[i]; if (lp[i + 1] < by0) by0 = lp[i + 1]; if (lp[i + 1] > by1) by1 = lp[i + 1]; }
      const tx0 = Math.max(0, Math.floor(bx0) - x0), ty0 = Math.max(0, Math.floor(by0) - y0), tx1 = Math.min(w - 1, Math.ceil(bx1) - x0), ty1 = Math.min(h - 1, Math.ceil(by1) - y0);
      if (tx1 < tx0 || ty1 < ty0) return null;
      const px0 = Math.max(0, tx0 - rad), py0 = Math.max(0, ty0 - rad), px1 = Math.min(w - 1, tx1 + rad), py1 = Math.min(h - 1, ty1 + rad), pw = px1 - px0 + 1, ph = py1 - py0 + 1;
      const dC = new Float32Array(pw * ph * 3);
      // A move changes a sliver of pixels along the piece, a small part of the box around it, and
      // the blur of the rest is exactly zero. So the first and last changed pixel of each row are
      // noted, and the blurs below only visit what lies within their reach of one: each row from
      // its first changed pixel to its last (widened by the reach), then each row over the widest
      // of the rows within reach of it. The sums are the same ones, term for term; only pixels
      // whose result is zero are left out. (On the test logos a patch has about 3,800 pixels of
      // which 46 change; this takes the rooster from 43 s to 20 s with every number unchanged.)
      const rowA = new Int32Array(ph).fill(pw), rowB = new Int32Array(ph).fill(-1);
      const spanOf = (y, reach) => {
        let a = pw, b = -1;
        for (let j = Math.max(0, y - reach), e = Math.min(ph - 1, y + reach); j <= e; j++) { if (rowA[j] < a) a = rowA[j]; if (rowB[j] > b) b = rowB[j]; }
        return b < a ? null : [Math.max(0, a - reach), Math.min(pw - 1, b + reach)];
      };
      let any = false;
      for (let li = 0; li < loops.length; li++) {
        const lp = loops[li], d = fits[segsAff[li][0]]._d, n = lp.length / 2;
        let ly0 = Infinity, ly1 = -Infinity;
        for (let i = 1; i < lp.length; i += 2) { if (lp[i] < ly0) ly0 = lp[i]; if (lp[i] > ly1) ly1 = lp[i]; }
        const sy0 = Math.max(ty0 * SS, Math.floor((ly0 - y0) * SS)), sy1 = Math.min((ty1 + 1) * SS - 1, Math.ceil((ly1 - y0) * SS));
        for (let sy = sy0; sy <= sy1; sy++) {
          const y = y0 + (sy + 0.5) / SS;
          cr.length = 0;
          for (let i = 0; i < n; i++) {
            const k2 = (i + 1) % n, ay = lp[2 * i + 1], by = lp[2 * k2 + 1];
            if ((ay <= y) === (by <= y)) continue;
            cr.push([lp[2 * i] + ((y - ay) / (by - ay)) * (lp[2 * k2] - lp[2 * i]), by < ay ? 1 : -1]);
          }
          if (cr.length < 2) continue;
          cr.sort((a, b) => a[0] - b[0]);
          const ry = ((sy / SS) | 0) - py0, row = ry * pw;
          let wn2 = 0;
          for (let i = 0; i + 1 < cr.length; i++) {
            wn2 += cr[i][1];
            if (!wn2) continue;
            let sa = Math.ceil((cr[i][0] - x0) * SS - 0.5), sb = Math.ceil((cr[i + 1][0] - x0) * SS - 0.5) - 1;
            if (sa < tx0 * SS) sa = tx0 * SS; if (sb > (tx1 + 1) * SS - 1) sb = (tx1 + 1) * SS - 1;
            const f = wn2 / (SS * SS);
            if (sb >= sa) { const xa = ((sa / SS) | 0) - px0, xb = ((sb / SS) | 0) - px0; if (xa < rowA[ry]) rowA[ry] = xa; if (xb > rowB[ry]) rowB[ry] = xb; }
            for (let sx = sa; sx <= sb; sx++) { const o = (row + ((sx / SS) | 0) - px0) * 3; dC[o] += f * d[0]; dC[o + 1] += f * d[1]; dC[o + 2] += f * d[2]; any = true; }
          }
        }
      }
      if (!any) return null;
      const tmp = new Float32Array(pw * ph * 3), dR = new Float32Array(pw * ph * 3);
      for (let y = 0; y < ph; y++) {
        if (rowB[y] < rowA[y]) continue;
        for (let x = Math.max(0, rowA[y] - rad), xe = Math.min(pw - 1, rowB[y] + rad); x <= xe; x++) {
          let a = 0, b = 0, c = 0;
          for (let i = -rad; i <= rad; i++) { const xx = x + i; if (xx < 0 || xx >= pw) continue; const o = (y * pw + xx) * 3, kv = kern[i + rad]; a += dC[o] * kv; b += dC[o + 1] * kv; c += dC[o + 2] * kv; }
          const o = (y * pw + x) * 3; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c;
        }
      }
      let dE = 0;
      for (let y = 0; y < ph; y++) {
        const span = spanOf(y, rad);
        if (!span) continue;
        for (let x = span[0]; x <= span[1]; x++) {
          let a = 0, b = 0, c = 0;
          for (let i = -rad; i <= rad; i++) { const yy = y + i; if (yy < 0 || yy >= ph) continue; const o = (yy * pw + x) * 3, kv = kern[i + rad]; a += tmp[o] * kv; b += tmp[o + 1] * kv; c += tmp[o + 2] * kv; }
          const o = (y * pw + x) * 3; dR[o] = a; dR[o + 1] = b; dR[o + 2] = c;
          const gx = px0 + x, gy = py0 + y;
          if (gx < pad || gy < pad || gx >= w - pad || gy >= h - pad) continue;
          const q = (gy * w + gx) * 3;
          dE += a * (2 * (Rimg[q] - S[q]) + a) + b * (2 * (Rimg[q + 1] - S[q + 1]) + b) + c * (2 * (Rimg[q + 2] - S[q + 2]) + c);
        }
      }
      let lowIdx = null, lowVal = null;
      if (hasLow) {
        // the same patch through the low reference's blur, averaged into the original pixels it touches
        const t2 = new Float32Array(pw * ph * 3);
        for (let y = 0; y < ph; y++) {
          if (rowB[y] < rowA[y]) continue;
          for (let x = Math.max(0, rowA[y] - radL), xe = Math.min(pw - 1, rowB[y] + radL); x <= xe; x++) {
            let a = 0, b = 0, c = 0;
            for (let i = -radL; i <= radL; i++) { const xx = x + i; if (xx < 0 || xx >= pw) continue; const o = (y * pw + xx) * 3, kv = kernL[i + radL]; a += dC[o] * kv; b += dC[o + 1] * kv; c += dC[o + 2] * kv; }
            const o = (y * pw + x) * 3; t2[o] = a; t2[o + 1] = b; t2[o + 2] = c;
          }
        }
        const ca0 = Math.max(0, Math.floor((x0 + px0) / lf) - cx0), ca1 = Math.min(nlx - 1, Math.floor((x0 + px1) / lf) - cx0), cb0 = Math.max(0, Math.floor((y0 + py0) / lf) - cy0), cb1 = Math.min(nly - 1, Math.floor((y0 + py1) / lf) - cy0);
        if (ca1 >= ca0 && cb1 >= cb0) {
          const cw = ca1 - ca0 + 1, chh = cb1 - cb0 + 1, dA = new Float32Array(cw * chh * 3), inv = 1 / (lf * lf);
          for (let y = 0; y < ph; y++) {
            const cy = Math.floor((y0 + py0 + y) / lf) - cy0 - cb0;
            if (cy < 0 || cy >= chh) continue;
            const span = spanOf(y, radL);
            if (!span) continue;
            for (let x = span[0]; x <= span[1]; x++) {
              const cx = Math.floor((x0 + px0 + x) / lf) - cx0 - ca0;
              if (cx < 0 || cx >= cw) continue;
              let a = 0, b = 0, c = 0;
              for (let i = -radL; i <= radL; i++) { const yy = y + i; if (yy < 0 || yy >= ph) continue; const o = (yy * pw + x) * 3, kv = kernL[i + radL]; a += t2[o] * kv; b += t2[o + 1] * kv; c += t2[o + 2] * kv; }
              const q = (cy * cw + cx) * 3; dA[q] += a * inv; dA[q + 1] += b * inv; dA[q + 2] += c * inv;
            }
          }
          lowIdx = []; lowVal = dA;
          let dL = 0;
          for (let cy = 0; cy < chh; cy++) for (let cx = 0; cx < cw; cx++) {
            const q = (cy * cw + cx) * 3, g = ((cb0 + cy) * nlx + ca0 + cx) * 3;
            lowIdx.push(g);
            for (let k3 = 0; k3 < 3; k3++) { const d = dA[q + k3]; if (d !== 0) dL += d * (2 * (Alow[g + k3] - O[g + k3]) + d); }
          }
          dE += wl * dL;
        }
      }
      return { dE, dR, px0, py0, pw, ph, lowIdx, lowVal };
    };
    const addLow = (t) => { if (!t.lowIdx) return; for (let i = 0; i < t.lowIdx.length; i++) { const g = t.lowIdx[i]; Alow[g] += t.lowVal[i * 3]; Alow[g + 1] += t.lowVal[i * 3 + 1]; Alow[g + 2] += t.lowVal[i * 3 + 2]; } };
    const addPatch = (t) => { for (let y = 0; y < t.ph; y++) for (let x = 0; x < t.pw; x++) { const q = ((t.py0 + y) * w + t.px0 + x) * 3, o = (y * t.pw + x) * 3; Rimg[q] += t.dR[o]; Rimg[q + 1] += t.dR[o + 1]; Rimg[q + 2] += t.dR[o + 2]; } };
    // directions a point may try: a smooth joint only across its curve, anything else all round
    const all = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7071, 0.7071], [-0.7071, 0.7071], [0.7071, -0.7071], [-0.7071, -0.7071]];
    const dirsOf = (v) => {
      if (v.inc.length !== 2 || v.refs.length !== 1) return all;
      const [ci, j] = v.refs[0], f = fits[ci], a = f.segs[j], b = f.segs[j + 1], px = j === 0 ? f.sx : f.segs[j - 1].x, py = j === 0 ? f.sy : f.segs[j - 1].y;
      let ix = a.t === 1 ? a.x - a.x2 : a.x - px, iy = a.t === 1 ? a.y - a.y2 : a.y - py, ox = b.t === 1 ? b.x1 - a.x : b.x - a.x, oy = b.t === 1 ? b.y1 - a.y : b.y - a.y;
      const il = Math.hypot(ix, iy), ol = Math.hypot(ox, oy);
      if (il < 1e-6 || ol < 1e-6) return all;
      ix /= il; iy /= il; ox /= ol; oy /= ol;
      if (ix * ox + iy * oy < 0.94) return all; // a corner (more than about 20 degrees)
      const nx = -(iy + oy), ny = ix + ox, nl = Math.hypot(nx, ny) || 1;
      return [[nx / nl, ny / nl], [-nx / nl, -ny / nl]];
    };
    let winMoved = 0;
    for (let sw = 0; sw < sweeps; sw++) {
      let improved = 0;
      for (const st of steps) for (const v of usable) {
        let bestT = null, bestSet = null;
        if (v.kind === 'h') {
          const aff = [[v.ci, v.sj]], cur = v.len;
          for (const dl of [st, -st]) {
            const nl = cur + dl;
            if (nl < 0.5 * v.olen || nl > 2 * v.olen || nl < 0.5) continue;
            const t = trial(aff, () => setH(v, nl), () => setH(v, cur));
            if (t && t.dE < -minGain && (!bestT || t.dE < bestT.dE)) { bestT = t; bestSet = () => setH(v, nl); }
          }
        } else {
          const aff = v.inc.map(([ci, sj]) => [ci, sj]), cx = v.x, cy = v.y;
          // a move may not swing a segment through more than a fraction of its own length
          let short = false;
          for (const [ci, sj] of aff) { const p = segPoly(fits[ci], sj); if (Math.hypot(p[p.length - 2] - p[0], p[p.length - 1] - p[1]) < swing * st) { short = true; break; } }
          if (short) continue;
          for (const [ux, uy] of dirsOf(v)) {
            const nx = cx + ux * st, ny = cy + uy * st;
            if (Math.hypot(nx - v.ox, ny - v.oy) > maxMove) continue;
            const t = trial(aff, () => setV(v, nx, ny), () => setV(v, cx, cy));
            if (t && t.dE < -minGain && (!bestT || t.dE < bestT.dE)) { bestT = t; bestSet = () => setV(v, nx, ny); }
          }
        }
        if (bestT) { bestSet(); addPatch(bestT); addLow(bestT); improved++; }
      }
      winMoved += improved;
      if (!improved) break;
    }
    // One corner or two? Where two long straight sides of a straight-sided shape meet, the pixels
    // of the corner are a blur, and the fit often bridges it with a short extra piece: a small
    // chamfer, a spike, a step. The simpler reading is tried: the two long sides carried on to
    // where they cross. It is kept unless the rendering then matches the picture clearly worse,
    // so a chamfer that was really drawn stays.
    if (mitre > 0) {
      for (const ci of local) {
        const f = fits[ci];
        if (movable[ci] !== 2 || !f._d || f.arc) continue;
        const n = f.segs.length, P = (j) => (j < 0 ? [f.sx, f.sy] : [f.segs[j].x, f.segs[j].y]);
        const d2 = f._d[0] * f._d[0] + f._d[1] * f._d[1] + f._d[2] * f._d[2];
        const isLine = (j) => j >= 0 && j < n && f.segs[j].t === 0;
        const len = (j) => { const a = P(j - 1), b = P(j); return Math.hypot(b[0] - a[0], b[1] - a[1]); };
        for (let j = 1; j < n - 1; j++) {
          // a run of one to three short straight pieces between two long straight sides
          if (!isLine(j) || !isLine(j - 1) || len(j - 1) < mitreSide) continue;
          let k = 0, L = 0;
          while (j + k < n - 1 && isLine(j + k) && k < 3 && L + len(j + k) <= mitre && len(j + k) < mitreSide) { L += len(j + k); k++; }
          if (!k || L < 1e-6 || !isLine(j + k) || len(j + k) < mitreSide || len(j - 1) < 2 * L || len(j + k) < 2 * L) continue;
          const a = P(j - 1), b = P(j + k - 1), p0 = P(j - 2), p3 = P(j + k);
          if (!inWin((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)) continue;
          // the two long sides, carried on to where they cross
          const ux = a[0] - p0[0], uy = a[1] - p0[1], vx = b[0] - p3[0], vy = b[1] - p3[1], den = ux * vy - uy * vx;
          if (Math.abs(den) < 1e-6) continue;
          const t = ((p3[0] - p0[0]) * vy - (p3[1] - p0[1]) * vx) / den, t2 = ((p3[0] - p0[0]) * uy - (p3[1] - p0[1]) * ux) / den, X = [p0[0] + t * ux, p0[1] + t * uy];
          if (t < 0.5 || t2 < 0.5 || Math.hypot(X[0] - a[0], X[1] - a[1]) > mitre || Math.hypot(X[0] - b[0], X[1] - b[1]) > mitre) continue;
          const aff = [], olds = [];
          for (let q = j - 1; q <= j + k; q++) aff.push([ci, q]);
          for (let q = j - 1; q <= j + k - 1; q++) olds.push([f.segs[q].x, f.segs[q].y]);
          const mutate = () => { for (let q = j - 1; q <= j + k - 1; q++) { f.segs[q].x = X[0]; f.segs[q].y = X[1]; } };
          const revert = () => { for (let q = j - 1; q <= j + k - 1; q++) { f.segs[q].x = olds[q - j + 1][0]; f.segs[q].y = olds[q - j + 1][1]; } };
          if (aff.some(([c2, sj]) => !inBox(boxOf(segPoly(fits[c2], sj))))) continue;
          const tr = trial(aff, mutate, revert);
          if (!tr) continue;
          const loss = tr.dE / (L * d2), keep = loss <= mitreLoss;
          if (mitreLog) mitreLog({ x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, L, kind: 'corner', pieces: k, loss, keep });
          if (keep) { mutate(); addPatch(tr); addLow(tr); winMoved++; j += k; }
        }
      }
    }
    // Curve or straight? The sides of a straight-sided shape were fitted as straight lines within
    // a pixel, and every short curved piece on it was made straight before the fit, because most
    // of that is wobble. Some of it is drawn: a shadow that swells under an arm, a rounded corner.
    // Now that the ends are placed, each straight piece of such a shape is offered a
    // bend: its two handles pushed off the chord by a range of amounts. The bend is kept only if
    // the rendering then matches the picture better by a clear margin for its length and contrast;
    // a straight piece that the pixels do not contradict stays straight.
    if (bendGain > 0) {
      const cands = [];
      for (const ci of local) if (movable[ci] === 2 && fits[ci]._d) fits[ci].segs.forEach((g, j) => { if (g.t === 0) cands.push([g, ci, j]); });
      const grid = [-9, -6, -4, -3, -2, -1, 0, 1, 2, 3, 4, 6, 9].map((q) => q * bendStep);
      for (const [g, ci, sj] of cands) {
        if (g.t !== 0 || bent.has(g)) continue;
        const f = fits[ci];
        const ax = sj === 0 ? f.sx : f.segs[sj - 1].x, ay = sj === 0 ? f.sy : f.segs[sj - 1].y, L = Math.hypot(g.x - ax, g.y - ay);
        if (L < 4 * bendStep || !inWin((ax + g.x) / 2, (ay + g.y) / 2)) continue;
        const nx = -(g.y - ay) / L, ny = (g.x - ax) / L, lim = 0.35 * L;
        const bb = [Math.min(ax, g.x) - lim, Math.min(ay, g.y) - lim, Math.max(ax, g.x) + lim, Math.max(ay, g.y) + lim];
        if (!inBox(bb)) continue;
        bent.add(g);
        const setC = (b1, b2) => { g.t = 1; g.x1 = ax + (g.x - ax) / 3 + nx * b1; g.y1 = ay + (g.y - ay) / 3 + ny * b1; g.x2 = ax + (2 * (g.x - ax)) / 3 + nx * b2; g.y2 = ay + (2 * (g.y - ay)) / 3 + ny * b2; };
        const setL = () => { g.t = 0; };
        let bestB = null;
        for (const b1 of grid) for (const b2 of grid) {
          if ((!b1 && !b2) || b1 * b2 < 0 || Math.max(Math.abs(b1), Math.abs(b2)) > lim) continue;
          const t = trial([[ci, sj]], () => setC(b1, b2), setL);
          if (t && (!bestB || t.dE < bestB.t.dE)) bestB = { t, b1, b2 };
        }
        const d2 = f._d[0] * f._d[0] + f._d[1] * f._d[1] + f._d[2] * f._d[2], need = bendGain * L * d2;
        // (and only a bend one can see: the curve must leave the chord by `bendMin` somewhere)
        const sag = bestB ? Math.max(...[0.25, 0.5, 0.75].map((t) => Math.abs(3 * (1 - t) * (1 - t) * t * bestB.b1 + 3 * (1 - t) * t * t * bestB.b2))) : 0;
        const keep = !!bestB && -bestB.t.dE >= need && sag >= bendMin;
        if (bendLog) bendLog({ x: (ax + g.x) / 2, y: (ay + g.y) / 2, L, b1: bestB ? bestB.b1 : 0, b2: bestB ? bestB.b2 : 0, gain: bestB ? -bestB.t.dE / (L * d2) : 0, keep });
        if (keep) { setC(bestB.b1, bestB.b2); addPatch(bestB.t); addLow(bestB.t); winMoved++; }
      }
    }
    for (const v of usable) { if (v.kind === 'h') done.add(v.ci + ':h' + v.sj + v.which); else for (const [ci, j] of v.refs) done.add(ci + ':' + j); }
    nWin++;
    before += ref;
    // resync with a true rendering: the patches assume no outline crossed another
    reflatten();
    const e1 = winMoved ? evalFull(renderWindow(win, polys, ringsOf, regRGB, src, W)) : e0;
    if (e1 > ref) { // no closer to the image than before: put every point (and curve) back
      putBack();
      after += ref; nRevert++;
      if (log) log(`window ${x0},${y0} ${w}x${h}: ${usable.length} points PUT BACK (error ${ref.toFixed(0)} -> ${e1.toFixed(0)})`);
    } else {
      after += e1; moved += winMoved;
      if (log && winMoved) log(`window ${x0},${y0} ${w}x${h}: blur ${sigma.toFixed(1)}${hasLow ? ' low ' + sigmaLow.toFixed(1) : ' (no low reference)'} points ${usable.length} moves ${winMoved} error ${ref.toFixed(0)} -> ${e1.toFixed(0)} (${(100 * (1 - e1 / ref)).toFixed(1)}% lower)`);
    }
  };

  for (const wn of windows) fitWindow(wn);
  if (tile > 0) {
    // the rest of the picture, tile by tile, wherever a movable outline passes
    let ax0 = Infinity, ay0 = Infinity, ax1 = -Infinity, ay1 = -Infinity;
    for (let ci = 0; ci < fits.length; ci++) { const b = boxes[ci]; if (!b || !movable[ci]) continue; if (b[0] < ax0) ax0 = b[0]; if (b[1] < ay0) ay0 = b[1]; if (b[2] > ax1) ax1 = b[2]; if (b[3] > ay1) ay1 = b[3]; }
    const rows = Math.max(1, Math.ceil((ay1 + 1 - Math.floor(ay0)) / tile));
    let row = 0;
    for (let ty = Math.floor(ay0); ty < ay1 + 1; ty += tile) {
      for (let tx = Math.floor(ax0); tx < ax1 + 1; tx += tile) fitWindow({ x0: tx, y0: ty, x1: tx + tile, y1: ty + tile });
      if (onProgress) onProgress(++row / rows);
    }
  }
  // pieces that a corner was folded into have no length left: drop them
  for (const f of fits) {
    if (!f || f.segs.length < 2) continue;
    let px = f.sx, py = f.sy;
    const keep = [];
    for (const g of f.segs) { if (g.t === 0 && Math.hypot(g.x - px, g.y - py) < 1e-6) continue; keep.push(g); px = g.x; py = g.y; }
    if (keep.length && keep.length < f.segs.length) f.segs = keep;
  }
  for (const f of fits) if (f) delete f._d;
  return { moved, before, after, windows: nWin, reverted: nRevert };
}

/**
 * Where the drawing and the picture disagree. The fitted shapes are rendered, brought down to
 * the grid of the picture as it was given (a small blur, then the average over each original
 * pixel), and compared with it pixel by pixel. After the fit above, what is left is small along
 * well-placed edges and large only where the drawing is wrong in kind: a shape that is missing,
 * one that should not be there, a wrong color, or a surface that is not one flat color.
 *
 * Returns { width, height, data (Uint8Array, RMS color difference per original pixel, 0..255),
 * rms (whole picture), hotspots: [{ x, y, w, h, area, mean, peak, source, drawn, kind }] } with
 * hotspots sorted by how much difference they hold. `kind` is 'line' for a thin streak (an edge
 * a little off, or a hairline) and 'area' for anything with body.
 */
export function differenceMap(chains, fits, rings, hChain, hRev, regRGB, src, W, H, low, { sigmas = [0.01, 0.75, 1.2, 1.8], tile = 240, threshold = 40, minArea = 3, maxSpots = 200 } = {}) {
  const f = low.f, lw = low.w, lh = low.h, nReg = rings.length;
  const polys = fits.map((ft) => (ft ? flatten(ft) : null)), boxes = polys.map((p) => (p ? boxOf(p) : null));
  const data = new Uint8Array(lw * lh), drawn = new Uint8ClampedArray(lw * lh * 3);
  const sMax = Math.max(...sigmas), pad = Math.ceil(3 * sMax) + 2, tc = Math.max(8, Math.round(tile / f));
  let sum2 = 0;
  for (let ty = 0; ty < lh; ty += tc) for (let tx = 0; tx < lw; tx += tc) {
    const cw = Math.min(tc, lw - tx), ch = Math.min(tc, lh - ty);
    const x0 = Math.max(0, tx * f - pad), y0 = Math.max(0, ty * f - pad), x1 = Math.min(W, (tx + cw) * f + pad), y1 = Math.min(H, (ty + ch) * f + pad), w = x1 - x0, h = y1 - y0, win = { x0, y0, w, h };
    const ringsOf = new Map();
    for (let r = 0; r < nReg; r++) {
      if (!rings[r] || regRGB[r * 3] < 0) continue;
      let hit = false;
      for (const ring of rings[r]) { for (const hE of ring) { const b = boxes[hChain[hE]]; if (b && b[2] >= x0 && b[0] <= x1 && b[3] >= y0 && b[1] <= y1) { hit = true; break; } } if (hit) break; }
      if (hit) ringsOf.set(r, rings[r].map((ring) => ring.map((hE) => [hChain[hE], hRev[hE]])));
    }
    const C = renderWindow(win, polys, ringsOf, regRGB, src, W);
    let bestA = null, bestE = Infinity;
    for (const sg of sigmas) {
      const Rb = blur3(C, w, h, sg), A = new Float32Array(cw * ch * 3), inv = 1 / (f * f);
      let e = 0;
      for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
        let a = 0, b = 0, c = 0;
        const bx = (tx + cx) * f - x0, by = (ty + cy) * f - y0;
        for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) { const o = ((by + j) * w + bx + i) * 3; a += Rb[o]; b += Rb[o + 1]; c += Rb[o + 2]; }
        const q = (cy * cw + cx) * 3, o2 = ((ty + cy) * lw + tx + cx) * 4;
        A[q] = a * inv; A[q + 1] = b * inv; A[q + 2] = c * inv;
        e += (A[q] - low.data[o2]) ** 2 + (A[q + 1] - low.data[o2 + 1]) ** 2 + (A[q + 2] - low.data[o2 + 2]) ** 2;
      }
      if (e < bestE) { bestE = e; bestA = A; }
    }
    sum2 += bestE;
    for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
      const q = (cy * cw + cx) * 3, g = (ty + cy) * lw + tx + cx, o2 = g * 4;
      const dr = bestA[q] - low.data[o2], dg = bestA[q + 1] - low.data[o2 + 1], db = bestA[q + 2] - low.data[o2 + 2];
      data[g] = Math.min(255, Math.round(Math.sqrt((dr * dr + dg * dg + db * db) / 3)));
      drawn[g * 3] = bestA[q]; drawn[g * 3 + 1] = bestA[q + 1]; drawn[g * 3 + 2] = bestA[q + 2];
    }
  }
  // hotspots: connected pixels above the threshold
  const seen = new Uint8Array(lw * lh), spots = [], stack = [];
  const hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  for (let s0 = 0; s0 < lw * lh; s0++) {
    if (seen[s0] || data[s0] < threshold) continue;
    let area = 0, tot = 0, peak = 0, bx0 = lw, by0 = lh, bx1 = 0, by1 = 0, sr = 0, sg = 0, sb = 0, dr = 0, dg = 0, db = 0;
    seen[s0] = 1; stack.push(s0);
    while (stack.length) {
      const p = stack.pop(), y = (p / lw) | 0, x = p - y * lw;
      area++; tot += data[p]; if (data[p] > peak) peak = data[p];
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
      sr += low.data[p * 4]; sg += low.data[p * 4 + 1]; sb += low.data[p * 4 + 2]; dr += drawn[p * 3]; dg += drawn[p * 3 + 1]; db += drawn[p * 3 + 2];
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const xx = x + i, yy = y + j;
        if (xx < 0 || yy < 0 || xx >= lw || yy >= lh) continue;
        const q = yy * lw + xx;
        if (!seen[q] && data[q] >= threshold) { seen[q] = 1; stack.push(q); }
      }
    }
    if (area < minArea) continue;
    const bw = bx1 - bx0 + 1, bh = by1 - by0 + 1, len = Math.max(bw, bh);
    spots.push({ x: bx0, y: by0, w: bw, h: bh, area, mean: Math.round(tot / area), peak, source: hex(sr / area, sg / area, sb / area), drawn: hex(dr / area, dg / area, db / area), kind: area / len <= 1.6 ? 'line' : 'area', energy: tot });
  }
  spots.sort((a, b) => b.energy - a.energy);
  return { width: lw, height: lh, data, rms: Math.sqrt(sum2 / (lw * lh * 3)), hotspots: spots.slice(0, maxSpots), total: spots.length };
}

/**
 * Smooth passage through junctions. Outlines are fitted one stretch at a time, from one meeting
 * point of three colors to the next, so a round outline that passes several such points (a disc
 * with a shadow on one side and a strap on the other) gets a small kink at each of them. Where two
 * of the stretches meeting at a point already run nearly straight through it (within `maxAngle`
 * degrees), their handles are turned onto one common line, so the outline's direction is
 * continuous there. A straight segment keeps its direction and the curve beside it follows; a real
 * corner (a larger angle) is left alone. Returns the number of junctions smoothed.
 */
export function smoothJunctions(fits, { maxAngle = 30, minHandle = 0.75 } = {}) {
  const nodes = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const n = f.segs.length, e = f.segs[n - 1];
    const add = (x, y, end) => { const key = Math.round(x * 16) + ':' + Math.round(y * 16); let nd = nodes.get(key); if (!nd) { nd = { x, y, ends: [] }; nodes.set(key, nd); } nd.ends.push({ ci, end }); };
    add(f.sx, f.sy, 0); add(e.x, e.y, 1);
  }
  // direction from the node into the chain, with what it is made of
  const dirOf = (nd, { ci, end }) => {
    const f = fits[ci], n = f.segs.length, g = end === 0 ? f.segs[0] : f.segs[n - 1];
    let tx, ty;
    const isCurve = g.t === 1, curve = isCurve && !f.arc; // an arc keeps its direction, like a straight segment
    if (end === 0) { tx = (isCurve ? g.x1 : g.x) - f.sx; ty = (isCurve ? g.y1 : g.y) - f.sy; } else { const px = n > 1 ? f.segs[n - 2].x : f.sx, py = n > 1 ? f.segs[n - 2].y : f.sy; tx = (isCurve ? g.x2 : px) - g.x; ty = (isCurve ? g.y2 : py) - g.y; }
    const len = Math.hypot(tx, ty);
    return len < minHandle ? null : { ux: tx / len, uy: ty / len, len, curve, g, end, f };
  };
  const setDir = (nd, d, ux, uy) => { if (d.end === 0) { d.g.x1 = d.f.sx + ux * d.len; d.g.y1 = d.f.sy + uy * d.len; } else { d.g.x2 = d.g.x + ux * d.len; d.g.y2 = d.g.y + uy * d.len; } };
  const cosMax = Math.cos((maxAngle * Math.PI) / 180);
  let count = 0;
  for (const nd of nodes.values()) {
    if (nd.ends.length < 2) continue;
    const ds = nd.ends.map((en) => dirOf(nd, en));
    let bi = -1, bj = -1, best = cosMax;
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) {
      const a = ds[i], b = ds[j];
      if (!a || !b || (!a.curve && !b.curve)) continue;
      const c = -(a.ux * b.ux + a.uy * b.uy); // 1 = exactly straight through
      if (c > best) { best = c; bi = i; bj = j; }
    }
    if (bi < 0 || best > 0.99995) continue;
    const a = ds[bi], b = ds[bj];
    let ax, ay;
    if (!a.curve) { ax = a.ux; ay = a.uy; } else if (!b.curve) { ax = -b.ux; ay = -b.uy; } else { ax = a.ux - b.ux; ay = a.uy - b.uy; const l = Math.hypot(ax, ay) || 1; ax /= l; ay /= l; }
    if (a.curve) setDir(nd, a, ax, ay);
    if (b.curve) setDir(nd, b, -ax, -ay);
    count++;
  }
  return count;
}

/**
 * Arcs. A smooth run of curves that follows one circle to within `tol`, over a sweep of at least
 * `minSweep` degrees, was drawn with a compass (a button, a ring, a badge), and what keeps the
 * fitted curve from being round is pixel evidence. The run is replaced by the arc of the
 * least-squares circle, moved onto the run's two end points so that nothing else has to change,
 * as one cubic per quarter turn. Short or shallow curves are not touched: every gentle curve is
 * close to some circle, so the sweep requirement is what makes this a finding and not a guess.
 * Returns the number of runs replaced.
 */
export function snapArcs(fits, { tol = 0.9, minSweep = 50, minRadius = 6, maxRadius = 6000, joint = 20, movable = null } = {}) {
  const cosJoint = Math.cos((joint * Math.PI) / 180);
  let count = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length || (movable && !movable[ci])) continue;
    const n = f.segs.length, P = (j) => (j < 0 ? [f.sx, f.sy] : [f.segs[j].x, f.segs[j].y]);
    // direction leaving joint j (into seg j+1) and arriving at joint j (from seg j)
    const out = (j) => { const g = f.segs[j + 1], p = P(j); const x = (g.t === 1 ? g.x1 : g.x) - p[0], y = (g.t === 1 ? g.y1 : g.y) - p[1], l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
    const inn = (j) => { const g = f.segs[j], p = P(j - 1); const x = g.x - (g.t === 1 ? g.x2 : p[0]), y = g.y - (g.t === 1 ? g.y2 : p[1]), l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
    // maximal runs of curve segments joined smoothly
    const runs = [];
    let a = -1;
    for (let j = 0; j <= n; j++) {
      const isCurve = j < n && f.segs[j].t === 1;
      let smooth = false;
      if (isCurve && a >= 0 && j > a) { const u = inn(j - 1), v = out(j - 1); smooth = u[0] * v[0] + u[1] * v[1] >= cosJoint; }
      if (a >= 0 && (!isCurve || !smooth)) { runs.push([a, j - 1]); a = -1; }
      if (isCurve && a < 0) a = j;
    }
    for (let r = runs.length - 1; r >= 0; r--) { // back to front: splicing keeps earlier indices valid
      const [ja, jb] = runs[r], pts = [];
      for (let j = ja; j <= jb; j++) { const p = segPoly(f, j); for (let i = j === ja ? 0 : 2; i < p.length; i += 2) pts.push([p[i], p[i + 1]]); }
      const m = pts.length;
      if (m < 8) continue;
      // least-squares circle (Kasa)
      let sx = 0, sy = 0;
      for (const [x, y] of pts) { sx += x; sy += y; }
      const mx = sx / m, my = sy / m;
      let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
      for (const [x, y] of pts) { const u = x - mx, v = y - my; suu += u * u; suv += u * v; svv += v * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u; }
      const det = suu * svv - suv * suv;
      if (Math.abs(det) < 1e-9) continue;
      const uc = (0.5 * (suuu + suvv) * svv - 0.5 * (svvv + svuu) * suv) / det, vc = (0.5 * (svvv + svuu) * suu - 0.5 * (suuu + suvv) * suv) / det;
      let cx = mx + uc, cy = my + vc;
      const S = pts[0], E = pts[m - 1], closedRun = Math.hypot(S[0] - E[0], S[1] - E[1]) < 1e-6;
      if (!closedRun) { // onto the perpendicular bisector of the end points, so the arc passes through both
        const bx = (S[0] + E[0]) / 2, by = (S[1] + E[1]) / 2, dx = E[0] - S[0], dy = E[1] - S[1], dl = Math.hypot(dx, dy) || 1, nx = -dy / dl, ny = dx / dl, t = (cx - bx) * nx + (cy - by) * ny;
        cx = bx + nx * t; cy = by + ny * t;
      }
      const R = closedRun ? Math.sqrt(uc * uc + vc * vc + (suu + svv) / m) : Math.hypot(S[0] - cx, S[1] - cy);
      if (!(R >= minRadius && R <= maxRadius)) continue;
      // deviation and sweep (the angle must keep turning one way)
      let dev = 0, sweep = 0, okTurn = true, prev = Math.atan2(pts[0][1] - cy, pts[0][0] - cx), sign = 0;
      for (let i = 0; i < m; i++) {
        const d = Math.abs(Math.hypot(pts[i][0] - cx, pts[i][1] - cy) - R);
        if (d > dev) dev = d;
        if (i > 0) { const an = Math.atan2(pts[i][1] - cy, pts[i][0] - cx); let da = an - prev; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; if (Math.abs(da) > 1e-4) { const sg = da > 0 ? 1 : -1; if (sign === 0) sign = sg; else if (sg !== sign && Math.abs(da) > 0.02) okTurn = false; } sweep += da; prev = an; }
      }
      if (!okTurn || dev > tol || Math.abs(sweep) < (minSweep * Math.PI) / 180) continue;
      // the arc as cubics
      const a0 = Math.atan2(S[1] - cy, S[0] - cx), pieces = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-6)), step = sweep / pieces, k = (4 / 3) * Math.tan(step / 4), segs = [];
      for (let q = 0; q < pieces; q++) {
        const t0 = a0 + q * step, t1 = t0 + step, c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
        const ex = q === pieces - 1 ? E[0] : cx + R * c1, ey = q === pieces - 1 ? E[1] : cy + R * s1;
        segs.push({ t: 1, x1: cx + R * (c0 - k * s0), y1: cy + R * (s0 + k * c0), x2: cx + R * (c1 + k * s1), y2: cy + R * (s1 - k * c1), x: ex, y: ey });
      }
      if (closedRun && ja === 0 && jb === n - 1) { f.sx = cx + R * Math.cos(a0); f.sy = cy + R * Math.sin(a0); segs[segs.length - 1].x = f.sx; segs[segs.length - 1].y = f.sy; }
      f.segs.splice(ja, jb - ja + 1, ...segs);
      f.arc = true; // found to be an arc: the fit by rendering leaves it alone
      count++;
    }
  }
  return count;
}

/**
 * Arcs across junctions. The edge of a disc is seldom one stretch of outline: a shadow on one
 * side and a strap on the other cut it into several, each ending at a meeting point of three
 * colors. Stretches that run straight through such a point (within `link` degrees) are chained
 * into one path; if the whole path follows one circle to within `tol` over at least `minSweep`
 * degrees, every stretch on it becomes an arc of that circle and the meeting points move onto it
 * (taking the third outline's end with them). This is what makes a button round rather than a
 * string of nearly-round pieces. Returns the number of paths replaced.
 */
/** Signed angle a chain's own fitted outline turns through around (cx, cy), start to end. */
function measuredSweep(f, cx, cy) {
  const p = flatten(f);
  let sw = 0, prev = Math.atan2(p[1] - cy, p[0] - cx);
  for (let q = 2; q < p.length; q += 2) { const an = Math.atan2(p[q + 1] - cy, p[q] - cx); let da = an - prev; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; sw += da; prev = an; }
  return sw;
}

/** The turn from angle a0 to a1 that is closest to what was measured (never the long way round by mistake). */
function turnNear(a0, a1, measured) {
  let d = a1 - a0;
  while (d - measured > Math.PI) d -= 2 * Math.PI;
  while (d - measured < -Math.PI) d += 2 * Math.PI;
  return d;
}

/** Area between a chain's outline before (polyline `old`) and after (its current fit). */
function sweptArea(old, f) {
  const nw = flatten(f), loop = old.slice();
  for (let q = nw.length - 2; q >= 0; q -= 2) loop.push(nw[q], nw[q + 1]);
  // unsigned area by triangle fan is wrong for self-crossing loops; sum |cross| of thin quads instead
  let a = 0;
  const n = loop.length / 2;
  for (let q = 0; q < n; q++) { const k = (q + 1) % n; a += loop[2 * q] * loop[2 * k + 1] - loop[2 * k] * loop[2 * q + 1]; }
  return Math.abs(a) / 2;
}
const polyLen = (p) => { let l = 0; for (let q = 2; q < p.length; q += 2) l += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]); return l; };
const snapshotFit = (f) => ({ sx: f.sx, sy: f.sy, arc: f.arc, segs: f.segs.map((g) => ({ ...g })) });
const restoreFit = (f, sv) => { f.sx = sv.sx; f.sy = sv.sy; f.segs = sv.segs; if (sv.arc) f.arc = true; else delete f.arc; };

export function snapPathArcs(fits, { tol = 1.2, minSweep = 120, minRadius = 6, maxRadius = 3000, link = 40, completeTol = 2.4, completeSweep = 180, circles = null, log = null } = {}) {
  const nodes = new Map(), endNode = new Array(fits.length * 2).fill(null);
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const n = f.segs.length, e = f.segs[n - 1];
    for (const [x, y, end] of [[f.sx, f.sy, 0], [e.x, e.y, 1]]) { const key = Math.round(x * 16) + ':' + Math.round(y * 16); let nd = nodes.get(key); if (!nd) { nd = { x, y, ends: [] }; nodes.set(key, nd); } nd.ends.push(ci * 2 + end); endNode[ci * 2 + end] = nd; }
  }
  const dirOf = (h) => { // unit direction from the node into the chain
    const f = fits[h >> 1], end = h & 1, n = f.segs.length, g = end === 0 ? f.segs[0] : f.segs[n - 1];
    let tx, ty;
    if (end === 0) { tx = (g.t === 1 ? g.x1 : g.x) - f.sx; ty = (g.t === 1 ? g.y1 : g.y) - f.sy; } else { const px = n > 1 ? f.segs[n - 2].x : f.sx, py = n > 1 ? f.segs[n - 2].y : f.sy; tx = (g.t === 1 ? g.x2 : px) - g.x; ty = (g.t === 1 ? g.y2 : py) - g.y; }
    const l = Math.hypot(tx, ty);
    return l < 1e-6 ? null : [tx / l, ty / l];
  };
  // straight-through links between chain ends, best first at each node
  const linkOf = new Int32Array(fits.length * 2).fill(-1), cosMax = Math.cos((link * Math.PI) / 180);
  for (const nd of nodes.values()) {
    if (nd.ends.length < 2) continue;
    const ds = nd.ends.map(dirOf), cand = [];
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) { if (!ds[i] || !ds[j] || (nd.ends[i] >> 1) === (nd.ends[j] >> 1)) continue; const c = -(ds[i][0] * ds[j][0] + ds[i][1] * ds[j][1]); if (c >= cosMax) cand.push([c, nd.ends[i], nd.ends[j]]); }
    cand.sort((a, b) => b[0] - a[0]);
    for (const [, a, b] of cand) if (linkOf[a] < 0 && linkOf[b] < 0) { linkOf[a] = b; linkOf[b] = a; }
  }
  const used = new Uint8Array(fits.length);
  let count = 0;
  for (let c0 = 0; c0 < fits.length; c0++) {
    if (used[c0] || !fits[c0] || !fits[c0].segs.length || (linkOf[c0 * 2] < 0 && linkOf[c0 * 2 + 1] < 0)) continue;
    // walk back to the start of the path (or once round a loop), then forward
    let h = c0 * 2, guard = 0, loop = false; // h = the half-edge we enter the chain by
    while (linkOf[h] >= 0 && guard++ < fits.length) { const prev = linkOf[h] ^ 1; if ((prev >> 1) === c0) { loop = true; break; } h = prev; }
    const path = [];
    let cur = h;
    for (guard = 0; guard <= fits.length; guard++) {
      const ci = cur >> 1;
      if (used[ci]) break;
      used[ci] = 1; path.push([ci, (cur & 1) === 1]); // entered by its end: walked backwards
      const exit = cur ^ 1, nx = linkOf[exit];
      if (nx < 0) break;
      cur = nx;
    }
    if (path.length < 2) continue;
    // A path usually runs on past the disc into other outlines, so every consecutive part of it is
    // tested and the part with the widest sweep that does follow one circle is taken (then what is
    // left on either side is tried again).
    const polyOf = path.map(([ci, rev]) => { const p = flatten(fits[ci]), out = []; if (!rev) for (let i = 0; i < p.length; i += 2) out.push([p[i], p[i + 1]]); else for (let i = p.length - 2; i >= 0; i -= 2) out.push([p[i], p[i + 1]]); return out; });
    const test = (ia, ib) => {
      const pts = [];
      for (let q = ia; q <= ib; q++) for (const pt of polyOf[q]) pts.push(pt);
      const m = pts.length;
      if (m < 12) return null;
      let sx = 0, sy = 0;
      for (const [x, y] of pts) { sx += x; sy += y; }
      const mx = sx / m, my = sy / m;
      let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
      for (const [x, y] of pts) { const u = x - mx, v = y - my; suu += u * u; suv += u * v; svv += v * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u; }
      const det = suu * svv - suv * suv;
      if (Math.abs(det) < 1e-9) return null;
      const uc = (0.5 * (suuu + suvv) * svv - 0.5 * (svvv + svuu) * suv) / det, vc = (0.5 * (svvv + svuu) * suu - 0.5 * (suuu + suvv) * suv) / det;
      const cx = mx + uc, cy = my + vc, R = Math.sqrt(uc * uc + vc * vc + (suu + svv) / m);
      if (!(R >= minRadius && R <= maxRadius)) return null;
      let dev = 0, sweep = 0, ok = true, prev = Math.atan2(pts[0][1] - cy, pts[0][0] - cx), sign = 0;
      for (let q = 0; q < m; q++) {
        const d = Math.abs(Math.hypot(pts[q][0] - cx, pts[q][1] - cy) - R);
        if (d > dev) dev = d;
        if (q > 0) { const an = Math.atan2(pts[q][1] - cy, pts[q][0] - cx); let da = an - prev; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; if (Math.abs(da) > 1e-4) { const sg = da > 0 ? 1 : -1; if (sign === 0) sign = sg; else if (sg !== sign && Math.abs(da) > 0.03) ok = false; } sweep += da; prev = an; }
      }
      if (log && ib - ia + 1 >= 2) log({ chains: ib - ia + 1, cx, cy, R, dev, sweep: (sweep * 180) / Math.PI, monotone: ok });
      if (!ok || dev > tol || Math.abs(sweep) < (minSweep * Math.PI) / 180 || Math.abs(sweep) > 2 * Math.PI + 0.2) return null;
      return { cx, cy, R, sweep };
    };
    const apply = (ia, ib, { cx, cy, R, sweep }) => {
      const part = path.slice(ia, ib + 1), moved = new Set(), own = new Map();
      // everything this may touch: the part's chains and whatever else ends at their nodes
      const saved = new Map(), olds = new Map(), nodePos = new Map();
      for (const [ci] of part) for (const end of [0, 1]) { const nd = endNode[ci * 2 + end]; if (!nd) continue; if (!nodePos.has(nd)) nodePos.set(nd, [nd.x, nd.y]); for (const hh of nd.ends) if (!saved.has(hh >> 1)) saved.set(hh >> 1, snapshotFit(fits[hh >> 1])); }
      for (const [ci] of part) olds.set(ci, flatten(fits[ci]));
      for (const [ci] of part) own.set(ci, measuredSweep(fits[ci], cx, cy)); // before anything moves
      // move every node on this part onto the circle (with whatever else ends there)
      for (const [ci] of part) for (const end of [0, 1]) {
        const nd = endNode[ci * 2 + end];
        if (!nd || moved.has(nd)) continue;
        moved.add(nd);
        const dx = nd.x - cx, dy = nd.y - cy, dl = Math.hypot(dx, dy) || 1, nx = cx + (dx / dl) * R, ny = cy + (dy / dl) * R, sxm = nx - nd.x, sym = ny - nd.y;
        for (const hh of nd.ends) { const f = fits[hh >> 1], n = f.segs.length; if ((hh & 1) === 0) { f.sx = nx; f.sy = ny; if (f.segs[0].t === 1) { f.segs[0].x1 += sxm; f.segs[0].y1 += sym; } } else { const g = f.segs[n - 1]; g.x = nx; g.y = ny; if (g.t === 1) { g.x2 += sxm; g.y2 += sym; } } }
        nd.x = nx; nd.y = ny;
      }
      // each chain: the arc from its start to its end, turning the way the path turns
      for (const [ci] of part) {
        const f = fits[ci], n = f.segs.length, ex = f.segs[n - 1].x, ey = f.segs[n - 1].y;
        const a0 = Math.atan2(f.sy - cy, f.sx - cx), a1 = Math.atan2(ey - cy, ex - cx);
        let d = turnNear(a0, a1, own.get(ci));
        if (Math.abs(d) < 1e-4) d = (own.get(ci) >= 0 ? 1 : -1) * 1e-4;
        const pieces = Math.max(1, Math.ceil(Math.abs(d) / (Math.PI / 2) - 1e-6)), step = d / pieces, k = (4 / 3) * Math.tan(step / 4), segs = [];
        for (let q = 0; q < pieces; q++) {
          const t0 = a0 + q * step, t1 = t0 + step, c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
          segs.push({ t: 1, x1: cx + R * (c0 - k * s0), y1: cy + R * (s0 + k * c0), x2: cx + R * (c1 + k * s1), y2: cy + R * (s1 - k * c1), x: q === pieces - 1 ? ex : cx + R * c1, y: q === pieces - 1 ? ey : cy + R * s1 });
        }
        f.segs = segs; f.arc = true;
      }
      // A redrawn stretch stays within the tolerance of where it was, so the area between old and
      // new is at most about tolerance x length. Anything far beyond that means an arc went the
      // wrong way round or a node dragged an outline across another: undo the whole part.
      let bad = false;
      for (const [ci] of part) { const o = olds.get(ci); if (sweptArea(o, fits[ci]) > 1.5 * tol * (polyLen(o) + 2 * tol) + tol * tol) { bad = true; break; } }
      if (bad) { for (const [ci, sv] of saved) restoreFit(fits[ci], sv); for (const [nd, [x, y]] of nodePos) { nd.x = x; nd.y = y; } return; }
      count++;
      const found = { cx, cy, R, chains: new Set(part.map(([ci]) => ci)) };
      if (circles) circles.push(found);
      // Completion. A circle established over half a turn or more is a finding about the picture:
      // any other stretch of outline that lies on it from end to end (within a looser tolerance)
      // is part of the same disc, cut off from the path only by a sharper junction or its own wobble.
      if (Math.abs(sweep) < (completeSweep * Math.PI) / 180) return;
      const inPart = new Set(part.map(([ci]) => ci));
      for (let cj = 0; cj < fits.length; cj++) {
        const f = fits[cj];
        if (!f || !f.segs.length || inPart.has(cj)) continue;
        const n = f.segs.length, e = f.segs[n - 1];
        if (Math.abs(Math.hypot(f.sx - cx, f.sy - cy) - R) > completeTol || Math.abs(Math.hypot(e.x - cx, e.y - cy) - R) > completeTol) continue;
        const p = flatten(f);
        let ok = true, sw = 0, prevA = Math.atan2(p[1] - cy, p[0] - cx), len = 0;
        for (let q = 0; q < p.length && ok; q += 2) {
          if (Math.abs(Math.hypot(p[q] - cx, p[q + 1] - cy) - R) > completeTol) ok = false;
          if (q > 0) { const an = Math.atan2(p[q + 1] - cy, p[q] - cx); let da = an - prevA; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; sw += da; prevA = an; len += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]); }
        }
        // it must run along the circle (arc length close to what its sweep implies), not across it
        if (!ok || Math.abs(sw) < 0.25 || len > 1.25 * Math.abs(sw) * R + completeTol) continue;
        for (const end of [0, 1]) {
          const nd = endNode[cj * 2 + end];
          if (!nd || moved.has(nd)) continue;
          moved.add(nd);
          const dx = nd.x - cx, dy = nd.y - cy, dl = Math.hypot(dx, dy) || 1, nx = cx + (dx / dl) * R, ny = cy + (dy / dl) * R, sxm = nx - nd.x, sym = ny - nd.y;
          for (const hh of nd.ends) { const g2 = fits[hh >> 1], n2 = g2.segs.length; if ((hh & 1) === 0) { g2.sx = nx; g2.sy = ny; if (g2.segs[0].t === 1) { g2.segs[0].x1 += sxm; g2.segs[0].y1 += sym; } } else { const g = g2.segs[n2 - 1]; g.x = nx; g.y = ny; if (g.t === 1) { g.x2 += sxm; g.y2 += sym; } } }
          nd.x = nx; nd.y = ny;
        }
        const oldC = p, snapC = snapshotFit(f); // (taken before its nodes moved: `p` was flattened above; the snapshot is of the fit with nodes already on the circle, which is fine to return to)
        const ex = f.segs[f.segs.length - 1].x, ey = f.segs[f.segs.length - 1].y, a0 = Math.atan2(f.sy - cy, f.sx - cx), a1 = Math.atan2(ey - cy, ex - cx);
        const d = turnNear(a0, a1, sw);
        if (Math.abs(d) < 1e-4 || Math.abs(d - sw) > 1) continue; // the ends do not agree with the way it runs
        const pieces = Math.max(1, Math.ceil(Math.abs(d) / (Math.PI / 2) - 1e-6)), step = d / pieces, k = (4 / 3) * Math.tan(step / 4), segs = [];
        for (let q = 0; q < pieces; q++) {
          const t0 = a0 + q * step, t1 = t0 + step, c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
          segs.push({ t: 1, x1: cx + R * (c0 - k * s0), y1: cy + R * (s0 + k * c0), x2: cx + R * (c1 + k * s1), y2: cy + R * (s1 - k * c1), x: q === pieces - 1 ? ex : cx + R * c1, y: q === pieces - 1 ? ey : cy + R * s1 });
        }
        const before = snapC;
        f.segs = segs; f.arc = true; used[cj] = 1;
        if (sweptArea(oldC, f) > 1.5 * completeTol * (polyLen(oldC) + 2 * completeTol) + completeTol * completeTol) { restoreFit(f, before); used[cj] = 0; } else found.chains.add(cj);
      }
    };
    const solve = (lo, hi) => {
      if (hi - lo + 1 < 2) return;
      let best = null, bi = -1, bj = -1;
      for (let ia = lo; ia < hi; ia++) for (let ib = ia + 1; ib <= hi; ib++) { const r = test(ia, ib); if (r && (!best || Math.abs(r.sweep) > Math.abs(best.sweep))) { best = r; bi = ia; bj = ib; } }
      if (!best) return;
      apply(bi, bj, best);
      solve(lo, bi - 1); solve(bj + 1, hi);
    };
    solve(0, Math.min(path.length, 24) - 1);
  }
  return count;
}

/** Cubic segments for the arc of circle (cx, cy, R) from angle a0 turning by d, ending exactly at (ex, ey). */
function arcSegs(cx, cy, R, a0, d, ex, ey) {
  const pieces = Math.max(1, Math.ceil(Math.abs(d) / (Math.PI / 2) - 1e-6)), step = d / pieces, k = (4 / 3) * Math.tan(step / 4), segs = [];
  for (let q = 0; q < pieces; q++) {
    const t0 = a0 + q * step, t1 = t0 + step, c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
    segs.push({ t: 1, x1: cx + R * (c0 - k * s0), y1: cy + R * (s0 + k * c0), x2: cx + R * (c1 + k * s1), y2: cy + R * (s1 - k * c1), x: q === pieces - 1 ? ex : cx + R * c1, y: q === pieces - 1 ? ey : cy + R * s1 });
  }
  return segs;
}

/** Points along a polyline [x0, y0, ...] about `step` apart (corners included). */
function resample(p, step) {
  const out = [[p[0], p[1]]];
  for (let q = 2; q < p.length; q += 2) {
    const dx = p[q] - p[q - 2], dy = p[q + 1] - p[q - 1], l = Math.hypot(dx, dy), n = Math.max(1, Math.ceil(l / step));
    for (let i = 1; i <= n; i++) out.push([p[q - 2] + (dx * i) / n, p[q - 1] + (dy * i) / n]);
  }
  return out;
}

/** Least-squares circle through points [[x, y], ...] (Kasa); null if degenerate. */
function kasa(pts) {
  const m = pts.length;
  if (m < 3) return null;
  let sx = 0, sy = 0;
  for (const [x, y] of pts) { sx += x; sy += y; }
  const mx = sx / m, my = sy / m;
  let suu = 0, suv = 0, svv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const [x, y] of pts) { const u = x - mx, v = y - my; suu += u * u; suv += u * v; svv += v * v; suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u; }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-9) return null;
  const uc = (0.5 * (suuu + suvv) * svv - 0.5 * (svvv + svuu) * suv) / det, vc = (0.5 * (svvv + svuu) * suu - 0.5 * (suuu + suvv) * suv) / det;
  return { cx: mx + uc, cy: my + vc, R: Math.sqrt(uc * uc + vc * vc + (suu + svv) / m) };
}

/**
 * Outlines that hug a disc. A button drawn with a dark outline or a drop shadow has a second
 * circle around it: the outline's outer edge. That edge is rarely found as an arc on its own,
 * because it is short, cut by whatever else touches the outline, and ends in two thin tips that
 * the pixels cannot show (the outline narrows to nothing where the two circles cross).
 * Once the disc's own circle is established, the outlines that start at meeting points on it are
 * examined together: if their points in a ring just outside the disc agree on one circle over at
 * least `minSweep` degrees, the stretches on it become arcs of that circle, and each end that
 * reaches the disc within a short distance is carried on along the circle to the point where the
 * two circles cross (the meeting point slides along the disc's edge to it). The result is the
 * crescent the artist drew: two circles. Returns the number of discs given such an outline.
 */
export function snapRings(fits, circles, { tol = 1.8, looseTol = 3.9, minThick = 0.75, inner = 0.9, maxRatio = 1.6, minSweep = 150, minRun = 15, maxTab = 0.6, maxSlide = 60, step = 1.5, sides = null, colorOf = null, recolor = null, log = null } = {}) {
  let count = 0;
  const regChains = new Map(); // region -> its outlines
  if (sides) for (let ci = 0; ci < fits.length; ci++) { if (!fits[ci] || !fits[ci].segs.length) continue; for (const r of sides(ci)) if (r >= 0) (regChains.get(r) || regChains.set(r, []).get(r)).push(ci); }
  for (const C of circles) {
    const { cx, cy, R } = C, onC = C.chains;
    const nodes = new Map(), endNode = new Array(fits.length * 2).fill(null);
    for (let ci = 0; ci < fits.length; ci++) {
      const f = fits[ci];
      if (!f || !f.segs.length) continue;
      const e = f.segs[f.segs.length - 1];
      for (const [x, y, end] of [[f.sx, f.sy, 0], [e.x, e.y, 1]]) { const key = Math.round(x * 16) + ':' + Math.round(y * 16); let nd = nodes.get(key); if (!nd) { nd = { x, y, ends: [] }; nodes.set(key, nd); } nd.ends.push(ci * 2 + end); endNode[ci * 2 + end] = nd; }
    }
    const onDisc = (nd) => nd && nd.ends.some((hh) => onC.has(hh >> 1));
    const cand = new Set();
    for (const ci of onC) for (const end of [0, 1]) { const nd = endNode[ci * 2 + end]; if (nd) for (const hh of nd.ends) if (!onC.has(hh >> 1) && !fits[hh >> 1].arc) cand.add(hh >> 1); }
    if (!cand.size) continue;
    // ...and the outlines that carry on from those at their far ends (the outline's edge is often
    // cut once more, where a fold or seam of the background meets it)
    for (const cj of [...cand]) for (const end of [0, 1]) { const nd = endNode[cj * 2 + end]; if (nd && !onDisc(nd)) for (const hh of nd.ends) if (!onC.has(hh >> 1) && !fits[hh >> 1].arc) cand.add(hh >> 1); }
    // the candidates' points in the ring just outside the disc
    let pts = [];
    for (const cj of cand) for (const [x, y] of resample(flatten(fits[cj]), step)) { const d = Math.hypot(x - cx, y - cy); if (d > R + inner && d < maxRatio * R) pts.push([x, y]); }
    if (pts.length < 20) continue;
    // one circle through most of them: fit, drop what lies off it, fit again
    let ring = { cx, cy, R: R + inner }, lim = 0.25 * R;
    for (let it = 0; it < 8 && ring; it++) {
      const keep = pts.filter(([x, y]) => Math.abs(Math.hypot(x - ring.cx, y - ring.cy) - ring.R) <= lim);
      ring = keep.length >= 12 ? kasa(keep) : null;
      lim = Math.max(tol, lim * 0.55);
    }
    if (!ring || !(ring.R > R + inner && ring.R <= maxRatio * R)) continue;
    const dcc = Math.hypot(ring.cx - cx, ring.cy - cy);
    if (dcc >= ring.R) continue; // the outline's circle must go round the disc's centre
    const bins = new Uint8Array(36);
    for (const [x, y] of pts) if (Math.abs(Math.hypot(x - ring.cx, y - ring.cy) - ring.R) <= tol) bins[Math.min(35, Math.floor(((Math.atan2(y - ring.cy, x - ring.cx) + Math.PI) / (2 * Math.PI)) * 36))] = 1;
    const cover = bins.reduce((a, b) => a + b, 0) * 10;
    if (log) log({ cx: ring.cx, cy: ring.cy, R: ring.R, disc: R, discX: cx, discY: cy, apart: dcc, cover, candidates: cand.size, points: pts.length });
    if (cover < minSweep) continue;
    // Where the outline ends. It narrows as the two circles approach, and below `minThick` it is
    // no longer drawn: the ends are the two points on the disc where the gap has shrunk to that.
    // The outline's circle is then the one through those two points and its own far side (it
    // moves by less than `minThick` anywhere), so the outline closes on the disc in two clean tips.
    const cross = [];
    if (dcc > 0.02 * R) {
      const ux = (ring.cx - cx) / dcc, uy = (ring.cy - cy) / dcc, cosP = (R * R + dcc * dcc - (ring.R - minThick) ** 2) / (2 * R * dcc);
      if (cosP > -0.999 && cosP < 0.5) {
        const sinP = Math.sqrt(1 - cosP * cosP);
        const T1 = [cx + R * (cosP * ux - sinP * uy), cy + R * (cosP * uy + sinP * ux)], T2 = [cx + R * (cosP * ux + sinP * uy), cy + R * (cosP * uy - sinP * ux)], F = [ring.cx + ring.R * ux, ring.cy + ring.R * uy];
        // circle through T1, T2, F
        const ax = T1[0], ay = T1[1], bx = T2[0], by = T2[1], qx = F[0], qy = F[1], dd = 2 * (ax * (by - qy) + bx * (qy - ay) + qx * (ay - by));
        if (Math.abs(dd) > 1e-9) {
          const ox = ((ax * ax + ay * ay) * (by - qy) + (bx * bx + by * by) * (qy - ay) + (qx * qx + qy * qy) * (ay - by)) / dd, oy = ((ax * ax + ay * ay) * (qx - bx) + (bx * bx + by * by) * (ax - qx) + (qx * qx + qy * qy) * (bx - ax)) / dd;
          ring = { cx: ox, cy: oy, R: Math.hypot(ax - ox, ay - oy) };
          cross.push(T1, T2);
        }
      }
    }
    const tolOn = tol + (cross.length ? 0.5 * minThick : 0); // the circle moved by up to minThick when it was closed onto the disc
    const onRing = (x, y) => Math.abs(Math.hypot(x - ring.cx, y - ring.cy) - ring.R) <= tolOn;
    const proj = (x, y) => { const dx = x - ring.cx, dy = y - ring.cy, l = Math.hypot(dx, dy) || 1; return [ring.cx + (dx / l) * ring.R, ring.cy + (dy / l) * ring.R]; };
    let changed = false;
    const nearDisc = new Map(); // an outline that lies on the disc's circle without having been made an arc of it
    const isDisc = (ch) => { if (onC.has(ch)) return true; let v = nearDisc.get(ch); if (v === undefined) { v = resample(flatten(fits[ch]), step).every(([x, y]) => Math.abs(Math.hypot(x - cx, y - cy) - R) <= tol); nearDisc.set(ch, v); } return v; };
    const classify = (cj) => {
      const f = fits[cj], n = f.segs.length, polys = [], on = [];
      for (let j = 0; j < n; j++) { const sp = resample(segPoly(f, j), step); polys.push(sp); on.push(sp.every(([x, y]) => onRing(x, y))); }
      // an outline that starts on the disc and keeps close to the circle all the way is on it throughout
      if ((onDisc(endNode[cj * 2]) || onDisc(endNode[cj * 2 + 1])) && polys.every((sp) => sp.every(([x, y]) => Math.abs(Math.hypot(x - ring.cx, y - ring.cy) - ring.R) <= looseTol))) on.fill(true);
      // the longest run of segments on the ring's circle
      let ja = -1, jb = -1, bestLen = 0;
      for (let j = 0; j < n; j++) {
        if (!on[j]) continue;
        let k2 = j, len = 0;
        while (k2 < n && on[k2]) { len += polyLen(polys[k2].flat()); k2++; }
        if (len > bestLen) { bestLen = len; ja = j; jb = k2 - 1; }
        j = k2;
      }
      let ms = 0, prevA = null;
      if (ja >= 0) for (let j = ja; j <= jb; j++) for (const [x, y] of polys[j]) { const an = Math.atan2(y - ring.cy, x - ring.cx); if (prevA !== null) { let da = an - prevA; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; ms += da; } prevA = an; }
      return { polys, on, ja, jb, ms };
    };
    // The outline's own shape: the region that the stretches on its circle have in common. A sliver
    // squeezed between the disc and that circle is the outline's thin end in a diluted color (a
    // black outline under a pixel wide reads as dark blue on blue): it takes the outline's color.
    let ringColor = null;
    const slivers = [];
    if (sides && colorOf) {
      const tally = new Map();
      for (const cj of cand) { if (isDisc(cj)) continue; const q = classify(cj); if (q.ja < 0 || Math.abs(q.ms) < (minRun * Math.PI) / 180) continue; for (const r of sides(cj)) if (r >= 0) tally.set(r, (tally.get(r) || 0) + Math.abs(q.ms)); }
      let ringReg = -1, bestT = 0;
      for (const [r, t] of tally) { const inward = (regChains.get(r) || []).some((ch) => onC.has(ch)); if (inward && t > bestT) { bestT = t; ringReg = r; } }
      if (ringReg < 0) { if (log) log({ noOutline: 'no shape lies between the disc and the circle' }); continue; }
      ringColor = colorOf(ringReg);
      if (recolor) {
        const seen = new Set();
        for (const ci of [...cand, ...onC]) for (const r of sides(ci)) {
          if (r < 0 || r === ringReg || seen.has(r)) continue;
          seen.add(r);
          if (colorOf(r) === ringColor) continue;
          // (the disc itself, when it is a single shape, has nothing but the disc's edge around it)
          const inBand = (regChains.get(r) || []).some((ch) => !isDisc(ch)) && (regChains.get(r) || []).every((ch) => resample(flatten(fits[ch]), step).every(([x, y]) => Math.hypot(x - cx, y - cy) >= R - tol && Math.hypot(x - ring.cx, y - ring.cy) <= ring.R + looseTol));
          if (inBand) { recolor(r, ringColor); slivers.push(r); if (log) log({ sliver: r, takes: ringColor }); }
        }
      }
    }
    for (const cj of cand) {
      if (isDisc(cj)) continue;
      if (sides && colorOf) { const [l, r] = sides(cj); const cl = l >= 0 ? colorOf(l) : -1, cr = r >= 0 ? colorOf(r) : -1; if (cl === cr || (cl !== ringColor && cr !== ringColor)) continue; } // not an edge of the outline
      const f = fits[cj], n = f.segs.length;
      const { polys, on, ja, jb, ms } = classify(cj);
      if (log) log({ chain: cj, segs: n, on: on.map((v) => (v ? 1 : 0)).join(''), worst: polys.map((sp) => Math.max(...sp.map(([x, y]) => Math.abs(Math.hypot(x - ring.cx, y - ring.cy) - ring.R))).toFixed(1)).join(' ') });
      if (ja < 0) continue;
      if (Math.abs(ms) < (minRun * Math.PI) / 180) continue;
      const lenOf = (j0, j1) => { let l = 0; for (let j = j0; j <= j1; j++) l += polyLen(polys[j].flat()); return l; };
      // an end that reaches the disc within a short distance is a tip: it goes on to the crossing
      const tipAt = (end) => {
        const nd = endNode[cj * 2 + end], why = (w) => { if (log) log({ chain: cj, end, noTip: w }); return null; };
        if (!cross.length || !onDisc(nd)) return null;
        const tab = end === 0 ? lenOf(0, ja - 1) : lenOf(jb + 1, n - 1);
        if (tab > maxTab * R) return why('far from the disc: ' + (tab / R).toFixed(2));
        if (nd.ends.some((hh) => (hh >> 1) !== cj && !isDisc(hh >> 1))) return why('another outline ends here: ' + nd.ends.map((hh) => (hh >> 1) + (onC.has(hh >> 1) ? 'd' : '')).join(' ') + ' at ' + (nd.x / 3).toFixed(1) + ',' + (nd.y / 3).toFixed(1));
        const I = cross.reduce((u, v) => (Math.hypot(v[0] - nd.x, v[1] - nd.y) < Math.hypot(u[0] - nd.x, u[1] - nd.y) ? v : u));
        let slide = Math.atan2(I[1] - cy, I[0] - cx) - Math.atan2(nd.y - cy, nd.x - cx);
        while (slide > Math.PI) slide -= 2 * Math.PI;
        while (slide < -Math.PI) slide += 2 * Math.PI;
        if (Math.abs(slide) > (maxSlide * Math.PI) / 180) return why('crossing too far along: ' + ((slide * 180) / Math.PI).toFixed(0));
        // the disc's own arcs that end here: one grows, one shrinks; neither may turn round
        const plan = [];
        for (const hh of nd.ends) {
          const ch = hh >> 1;
          if (ch === cj) continue;
          const g = fits[ch], m = measuredSweep(g, cx, cy), ge = g.segs[g.segs.length - 1];
          const O = (hh & 1) === 1 ? [g.sx, g.sy] : [ge.x, ge.y];
          const a0 = (hh & 1) === 1 ? Math.atan2(O[1] - cy, O[0] - cx) : Math.atan2(I[1] - cy, I[0] - cx), a1 = (hh & 1) === 1 ? Math.atan2(I[1] - cy, I[0] - cx) : Math.atan2(O[1] - cy, O[0] - cx);
          const d = turnNear(a0, a1, m);
          if (Math.abs(d) < 0.05 || d * m <= 0 || Math.abs(d - m) > Math.abs(slide) + 0.1) return why('a disc arc would turn round: ' + ((m * 180) / Math.PI).toFixed(0) + ' to ' + ((d * 180) / Math.PI).toFixed(0));
          plan.push({ ch, end: hh & 1, a0, d, O });
        }
        return { nd, I, plan };
      };
      const t0 = tipAt(0), t1 = tipAt(1);
      const saved = new Map([[cj, snapshotFit(f)]]), old = flatten(f), nodePos = [];
      for (const t of [t0, t1]) if (t) { nodePos.push([t.nd, t.nd.x, t.nd.y]); for (const q of t.plan) if (!saved.has(q.ch)) saved.set(q.ch, snapshotFit(fits[q.ch])); }
      // An end of the run that is the outline's own end, at a meeting point away from the disc,
      // moves onto the circle and takes whatever else ends there with it (the next stretch of the
      // outline, a seam): otherwise two arcs of one circle would meet in a small step.
      const others = [];
      const carry = (end) => {
        const nd = endNode[cj * 2 + end];
        if (!nd || onDisc(nd)) return null;
        const q = proj(nd.x, nd.y);
        if (Math.hypot(q[0] - nd.x, q[1] - nd.y) > looseTol) return null;
        for (const hh of nd.ends) if ((hh >> 1) !== cj && !saved0.has(hh >> 1)) saved0.set(hh >> 1, snapshotFit(fits[hh >> 1]));
        others.push([nd, nd.x, nd.y, q]);
        return q;
      };
      const saved0 = new Map();
      const lastPt = polys[jb][polys[jb].length - 1];
      const cA = !t0 && ja === 0 ? carry(0) : null, cB = !t1 && jb === n - 1 ? carry(1) : null;
      const A = t0 ? t0.I : ja === 0 ? cA || [f.sx, f.sy] : proj(polys[ja][0][0], polys[ja][0][1]);
      const B = t1 ? t1.I : jb === n - 1 ? cB || [lastPt[0], lastPt[1]] : proj(lastPt[0], lastPt[1]);
      const a0 = Math.atan2(A[1] - ring.cy, A[0] - ring.cx), a1 = Math.atan2(B[1] - ring.cy, B[0] - ring.cx);
      const d = turnNear(a0, a1, ms);
      if (Math.abs(d) < 0.05 || d * ms <= 0) continue;
      const head = t0 ? [] : f.segs.slice(0, ja).map((g) => ({ ...g })), tail = t1 ? [] : f.segs.slice(jb + 1).map((g) => ({ ...g }));
      if (head.length) { const g = head[head.length - 1]; if (g.t === 1) { g.x2 += A[0] - g.x; g.y2 += A[1] - g.y; } g.x = A[0]; g.y = A[1]; }
      if (tail.length && tail[0].t === 1) { tail[0].x1 += B[0] - lastPt[0]; tail[0].y1 += B[1] - lastPt[1]; }
      if (!head.length) { f.sx = A[0]; f.sy = A[1]; }
      f.segs = [...head, ...arcSegs(ring.cx, ring.cy, ring.R, a0, d, B[0], B[1]), ...tail];
      f.arc = true;
      for (const [nd, , , q] of others) {
        const sxm = q[0] - nd.x, sym = q[1] - nd.y;
        for (const hh of nd.ends) { if ((hh >> 1) === cj) continue; const g2 = fits[hh >> 1], n2 = g2.segs.length; if ((hh & 1) === 0) { g2.sx = q[0]; g2.sy = q[1]; if (g2.segs[0].t === 1) { g2.segs[0].x1 += sxm; g2.segs[0].y1 += sym; } } else { const g = g2.segs[n2 - 1]; g.x = q[0]; g.y = q[1]; if (g.t === 1) { g.x2 += sxm; g.y2 += sym; } } }
        nd.x = q[0]; nd.y = q[1];
      }
      for (const [ci, sv] of saved0) if (!saved.has(ci)) saved.set(ci, sv);
      for (const [nd, x, y] of others) nodePos.push([nd, x, y]);
      for (const t of [t0, t1]) if (t) {
        for (const q of t.plan) {
          const g = fits[q.ch];
          if (q.end === 1) g.segs = arcSegs(cx, cy, R, q.a0, q.d, t.I[0], t.I[1]);
          else { g.sx = t.I[0]; g.sy = t.I[1]; g.segs = arcSegs(cx, cy, R, q.a0, q.d, q.O[0], q.O[1]); }
          g.arc = true;
        }
        t.nd.x = t.I[0]; t.nd.y = t.I[1];
      }
      // the redrawn outline stays close to where it was, apart from the two thin tips
      const area = sweptArea(old, f), allow = 1.5 * tol * (polyLen(old) + 2 * tol) + (t0 ? 1 : 0) * 0.5 * maxTab * R * (ring.R - R + dcc) + (t1 ? 1 : 0) * 0.5 * maxTab * R * (ring.R - R + dcc);
      if (log) log({ chain: cj, from: ja, to: jb, of: n, sweep: (d * 180) / Math.PI, tips: (t0 ? 1 : 0) + (t1 ? 1 : 0), area, allow });
      if (area > allow) { for (const [ci, sv] of saved) restoreFit(fits[ci], sv); for (const [nd, x, y] of nodePos) { nd.x = x; nd.y = y; } continue; }
      changed = true;
    }
    // what used to separate a sliver from the outline is now a seam inside one color: a plain line
    for (const r of slivers) for (const ch of regChains.get(r) || []) {
      const [l, rr] = sides(ch);
      if (l < 0 || rr < 0 || colorOf(l) !== colorOf(rr) || isDisc(ch)) continue;
      const g = fits[ch], e = g.segs[g.segs.length - 1];
      g.segs = [{ t: 0, x: e.x, y: e.y }];
    }
    if (changed) count++;
  }
  return count;
}

/**
 * Shading inside a disc. A button's inner shadow or highlight is drawn with the same compass as
 * the button: a band or crescent whose edges are arcs. Being thin, its fitted edges wobble by more
 * than the tight tolerance at which arcs are recognised elsewhere. For outlines that lie wholly
 * inside an established disc the roundness is expected, so a looser tolerance is fair: on each
 * such outline the longest stretch of consecutive pieces that follows one circle (within `tol`,
 * turning one way, over at least `minSweep` degrees, radius between `minR` and `maxR` times the
 * disc's) becomes the arc of that circle through the stretch's two end points. What is left of
 * the outline on either side (a tapering tip) keeps its shape, with its handle turned to leave
 * the arc smoothly. Returns the number of outlines changed.
 */
export function snapInnerArcs(fits, circles, { tol = 1.5, minSweep = 50, minR = 0.35, maxR = 1.6, inset = 1, step = 1.5, joint = 35, log = null } = {}) {
  let count = 0;
  const cosJoint = Math.cos((joint * Math.PI) / 180);
  for (const C of circles) {
    const { cx, cy, R } = C;
    for (let ci = 0; ci < fits.length; ci++) {
      const f = fits[ci];
      if (!f || !f.segs.length || f.arc || C.chains.has(ci)) continue;
      // wholly inside the disc (its ends may sit on the edge)
      const e = f.segs[f.segs.length - 1];
      if (Math.hypot(f.sx - cx, f.sy - cy) > R + inset || Math.hypot(e.x - cx, e.y - cy) > R + inset) continue;
      let inside = true, deep = false;
      for (let j = 0; j < f.segs.length && inside; j++) for (const [x, y] of resample(segPoly(f, j), step)) { const d = Math.hypot(x - cx, y - cy); if (d > R + inset) { inside = false; break; } if (d < R - 2 * inset) deep = true; }
      if (!inside || !deep) continue;
      // one arc, then again on what is left (a band has two edges on one outline), a few times at most
      const locked = new Set();
      let changed = false;
      for (let round = 0; round < 3; round++) {
        const n = f.segs.length, polys = [];
        for (let j = 0; j < n; j++) polys.push(resample(segPoly(f, j), step));
        let best = null;
        for (let ia = 0; ia < n; ia++) for (let ib = ia; ib < n; ib++) {
          if (locked.has(f.segs[ib])) break;
          const pts = [];
          for (let j = ia; j <= ib; j++) for (let q = j === ia ? 0 : 1; q < polys[j].length; q++) pts.push(polys[j][q]);
          if (pts.length < 8) continue;
          const k0 = kasa(pts);
          if (!k0) continue;
          // through both end points: centre onto their perpendicular bisector
          const S = pts[0], E = pts[pts.length - 1], bx = (S[0] + E[0]) / 2, by = (S[1] + E[1]) / 2, dx = E[0] - S[0], dy = E[1] - S[1], dl = Math.hypot(dx, dy);
          if (dl < 1e-6) continue;
          const nx = -dy / dl, ny = dx / dl, tt = (k0.cx - bx) * nx + (k0.cy - by) * ny, ox = bx + nx * tt, oy = by + ny * tt, r = Math.hypot(S[0] - ox, S[1] - oy);
          if (!(r >= minR * R && r <= maxR * R)) continue;
          let dev = 0, sweep = 0, ok = true, prev = Math.atan2(S[1] - oy, S[0] - ox), sign = 0;
          for (let q = 0; q < pts.length && ok; q++) {
            const d = Math.abs(Math.hypot(pts[q][0] - ox, pts[q][1] - oy) - r);
            if (d > dev) dev = d;
            if (d > tol) ok = false;
            if (q > 0) { const an = Math.atan2(pts[q][1] - oy, pts[q][0] - ox); let da = an - prev; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; if (Math.abs(da) > 1e-4) { const sg = da > 0 ? 1 : -1; if (sign === 0) sign = sg; else if (sg !== sign && Math.abs(da) > 0.03) ok = false; } sweep += da; prev = an; }
          }
          if (!ok || Math.abs(sweep) < (minSweep * Math.PI) / 180 || Math.abs(sweep) > 1.9 * Math.PI) continue;
          const score = Math.abs(sweep) * r;
          if (!best || score > best.score) best = { ia, ib, ox, oy, r, sweep, dev, score, S, E };
        }
        if (!best) break;
        const { ia, ib, ox, oy, r, sweep, S, E } = best;
        const a0 = Math.atan2(S[1] - oy, S[0] - ox);
        const arc = arcSegs(ox, oy, r, a0, sweep, E[0], E[1]);
        const head = f.segs.slice(0, ia), tail = f.segs.slice(ib + 1);
        // the pieces next to the arc leave it in its direction where they nearly did already
        const sg = sweep > 0 ? 1 : -1;
        if (head.length) { const g = head[head.length - 1]; if (g.t === 1 && !locked.has(g)) { const tx = -Math.sin(a0) * sg, ty = Math.cos(a0) * sg, hx = g.x - g.x2, hy = g.y - g.y2, hl = Math.hypot(hx, hy); if (hl > 1e-6 && (hx * tx + hy * ty) / hl >= cosJoint) { g.x2 = g.x - tx * hl; g.y2 = g.y - ty * hl; } } }
        if (tail.length) { const g = tail[0]; if (g.t === 1 && !locked.has(g)) { const a1 = a0 + sweep, tx = -Math.sin(a1) * sg, ty = Math.cos(a1) * sg, hx = g.x1 - E[0], hy = g.y1 - E[1], hl = Math.hypot(hx, hy); if (hl > 1e-6 && (hx * tx + hy * ty) / hl >= cosJoint) { g.x1 = E[0] + tx * hl; g.y1 = E[1] + ty * hl; } } }
        for (const g of arc) locked.add(g);
        f.segs = [...head, ...arc, ...tail];
        changed = true;
        if (log) log({ chain: ci, from: ia, to: ib, of: n, r, disc: R, sweep: (sweep * 180) / Math.PI, dev: best.dev });
      }
      // A single piece left between an arc and a tip sometimes still snakes (bends one way, then
      // the other). It becomes one plain bend that leaves the arc in the arc's direction, if that
      // stays within the tolerance of where the piece ran.
      if (changed) for (let j = 0; j < f.segs.length; j++) {
        const g = f.segs[j];
        if (g.t !== 1 || locked.has(g)) continue;
        const before = j > 0 && locked.has(f.segs[j - 1]), after = j < f.segs.length - 1 && locked.has(f.segs[j + 1]);
        if (before === after) continue; // (between two arcs, or next to none: leave it)
        const p0 = j === 0 ? [f.sx, f.sy] : [f.segs[j - 1].x, f.segs[j - 1].y], p3 = [g.x, g.y], chx = p3[0] - p0[0], chy = p3[1] - p0[1], ch = Math.hypot(chx, chy);
        if (ch < 1e-6) continue;
        const s1 = (g.x1 - p0[0]) * chy - (g.y1 - p0[1]) * chx, s2 = (g.x2 - p0[0]) * chy - (g.y2 - p0[1]) * chx;
        if (s1 * s2 >= 0) continue; // already one bend
        let tx, ty, Q;
        if (before) { const a = f.segs[j - 1]; tx = a.x - a.x2; ty = a.y - a.y2; const tl = Math.hypot(tx, ty) || 1; Q = [p0[0] + (tx / tl) * 0.5 * ch, p0[1] + (ty / tl) * 0.5 * ch]; }
        else { const b = f.segs[j + 1]; tx = b.x1 - p3[0]; ty = b.y1 - p3[1]; const tl = Math.hypot(tx, ty) || 1; Q = [p3[0] - (tx / tl) * 0.5 * ch, p3[1] - (ty / tl) * 0.5 * ch]; }
        const n1 = [p0[0] + (2 / 3) * (Q[0] - p0[0]), p0[1] + (2 / 3) * (Q[1] - p0[1])], n2 = [p3[0] + (2 / 3) * (Q[0] - p3[0]), p3[1] + (2 / 3) * (Q[1] - p3[1])];
        let dev = 0;
        for (let q = 1; q < 12; q++) {
          const t = q / 12, u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
          const ox = a * p0[0] + b * g.x1 + c * g.x2 + d * p3[0], oy = a * p0[1] + b * g.y1 + c * g.y2 + d * p3[1];
          // distance from the old curve's point to the new curve (nearest of a fine sampling)
          let md = Infinity;
          for (let w = 0; w <= 24; w++) { const t2 = w / 24, u2 = 1 - t2, a2 = u2 * u2 * u2, b2 = 3 * u2 * u2 * t2, c2 = 3 * u2 * t2 * t2, d2 = t2 * t2 * t2; const dd = Math.hypot(a2 * p0[0] + b2 * n1[0] + c2 * n2[0] + d2 * p3[0] - ox, a2 * p0[1] + b2 * n1[1] + c2 * n2[1] + d2 * p3[1] - oy); if (dd < md) md = dd; }
          if (md > dev) dev = md;
        }
        if (dev > 1.5 * tol) continue;
        g.x1 = n1[0]; g.y1 = n1[1]; g.x2 = n2[0]; g.y2 = n2[1];
        if (log) log({ chain: ci, plain: j, dev });
      }
      if (changed) { f.arc = true; count++; }
    }
  }
  return count;
}

/**
 * Sharp tips. Blur rounds the point of a feather, a flame or a claw. The traced outline still
 * ends within a pixel of where the point was drawn, but its last pixel or two is the blur's
 * shape, not the artist's: a blunt end, a small bulge, a hook. The fitted curves a little way
 * back from the tip are sound, so the tip is rebuilt from them: on each side, the point `back`
 * along the outline from the corner and the direction the outline has there; the two directions
 * are carried on until they cross, and the outline is cut at those two points and joined to the
 * crossing by straight lines. Only where the two sides enclose less than `maxAngle`, the crossing
 * lies ahead of both, and it is no further from the fitted corner than blur can explain for a
 * tip of that angle (`reach`, plus more for a narrow taper, up to `reachMax`). Corners where
 * three colors meet are left alone (they belong to other outlines too). With `shown` given, a
 * point is carried on only if the picture shows its color somewhere beyond the traced end (at
 * least `minShown` of it). A tip that cannot be carried on is made a point where it is, if that
 * shaves off no more than `shave`. `only(ci)` limits the step to some outlines. Returns tips rebuilt.
 */
export function sharpenTips(fits, { maxAngle = 75, back = 7.5, reach = 4.5, thin = 0, reachMax = 15, nub = 4.5, minSide = 0.6, shown = null, minShown = 0, shave = 0, only = null, debug = false, log = null } = {}) {
  let count = 0;
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  // split segment j of f at parameter t: [first part, second part] as segments (the first ends at the split point)
  const split = (f, j, t) => {
    const g = f.segs[j], p0 = j === 0 ? [f.sx, f.sy] : [f.segs[j - 1].x, f.segs[j - 1].y];
    if (g.t === 0) { const q = lerp(p0, [g.x, g.y], t); return [{ t: 0, x: q[0], y: q[1] }, { t: 0, x: g.x, y: g.y }, q]; }
    const p1 = [g.x1, g.y1], p2 = [g.x2, g.y2], p3 = [g.x, g.y];
    const a = lerp(p0, p1, t), b = lerp(p1, p2, t), c = lerp(p2, p3, t), d = lerp(a, b, t), e = lerp(b, c, t), q = lerp(d, e, t);
    return [{ t: 1, x1: a[0], y1: a[1], x2: d[0], y2: d[1], x: q[0], y: q[1] }, { t: 1, x1: e[0], y1: e[1], x2: c[0], y2: c[1], x: p3[0], y: p3[1] }, q];
  };
  // the point `dist` along the outline from joint j (dir -1: back through segments j, j-1, ...; +1: on through j+1, ...)
  const walk = (f, j, dir, dist) => {
    let left = dist, sj = dir < 0 ? j : j + 1;
    const n = f.segs.length;
    while (sj >= 0 && sj < n) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m; q++) {
        const k = dir < 0 ? m - q : q, k2 = dir < 0 ? k - 1 : k + 1; // from sample k to k2
        const dx = p[2 * k2] - p[2 * k], dy = p[2 * k2 + 1] - p[2 * k + 1], l = Math.hypot(dx, dy);
        if (l >= left && l > 1e-9) { const u = left / l, t = (k + (k2 - k) * u) / m; return { sj, t, x: p[2 * k] + dx * u, y: p[2 * k + 1] + dy * u, ux: -dx / l, uy: -dy / l, got: dist }; } // (ux, uy) points back toward the joint
        left -= l;
      }
      sj += dir;
    }
    return null;
  };
  const dirIn = (f, j) => { const g = f.segs[j], p = j === 0 ? [f.sx, f.sy] : [f.segs[j - 1].x, f.segs[j - 1].y]; let x = g.x - (g.t === 1 ? g.x2 : p[0]), y = g.y - (g.t === 1 ? g.y2 : p[1]); if (Math.hypot(x, y) < 1e-6) { x = g.x - p[0]; y = g.y - p[1]; } const l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
  const dirOut = (f, j) => { const g = f.segs[j], p = j === 0 ? [f.sx, f.sy] : [f.segs[j - 1].x, f.segs[j - 1].y]; let x = (g.t === 1 ? g.x1 : g.x) - p[0], y = (g.t === 1 ? g.y1 : g.y) - p[1]; if (Math.hypot(x, y) < 1e-6) { x = g.x - p[0]; y = g.y - p[1]; } const l = Math.hypot(x, y) || 1; return [x / l, y / l]; };
  const segLen = (f, j) => polyLen(segPoly(f, j));
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || f.segs.length < 2 || (only && !only(ci))) continue;
    // A closed outline starts wherever its first corner was found, often a tip. Its start is
    // moved to its smoothest joint, so that every corner lies inside the outline.
    const last = f.segs[f.segs.length - 1];
    if (Math.hypot(last.x - f.sx, last.y - f.sy) < 1e-6 && f.segs.length >= 3) {
      let bj = -1, bc = -2;
      for (let j = 0; j < f.segs.length - 1; j++) { const u = dirIn(f, j), v = dirOut(f, j + 1), c = u[0] * v[0] + u[1] * v[1]; if (c > bc) { bc = c; bj = j; } }
      const u0 = dirIn(f, f.segs.length - 1), v0 = dirOut(f, 0);
      if (bj >= 0 && bc > u0[0] * v0[0] + u0[1] * v0[1] + 1e-6) { const g = f.segs[bj]; f.sx = g.x; f.sy = g.y; f.segs = [...f.segs.slice(bj + 1), ...f.segs.slice(0, bj + 1)]; }
    }
    const seen = new Set();
    for (let guard = 0; guard < 40; guard++) {
      let did = false;
      for (let j = 0; j < f.segs.length - 1 && !did; j++) {
        const P = [f.segs[j].x, f.segs[j].y], key = Math.round(P[0] * 8) + ':' + Math.round(P[1] * 8);
        if (seen.has(key)) continue;
        seen.add(key);
        const why = (w) => { if (log) log({ x: P[0], y: P[1], skip: w }); };
        // the tip may be a short flat end: this joint and the next one or two, if they lie within `nub`
        let jl = j, span = 0;
        while (jl < f.segs.length - 2 && jl - j < 2 && span + segLen(f, jl + 1) <= nub) { span += segLen(f, jl + 1); jl++; }
        for (let je = jl; je >= j && !did; je--) {
          const Q = [f.segs[je].x, f.segs[je].y];
          let A = walk(f, j, -1, back), B = walk(f, je, 1, back);
          if (!A) A = walk(f, j, -1, minSide * back);
          if (!B) B = walk(f, je, 1, minSide * back);
          if (!A || !B) { if (je === j || debug) why('no room'); continue; }
          // a tip: the two sides, each followed toward it, run nearly the same way
          const inner = Math.acos(Math.max(-1, Math.min(1, A.ux * B.ux + A.uy * B.uy)));
          if (inner > (maxAngle * Math.PI) / 180) { if (debug) why('angle ' + ((inner * 180) / Math.PI).toFixed(0) + ' chain ' + ci + ' joint ' + j + '/' + f.segs.length); continue; }
          // nothing else sharp on the way (each stretch must be one side of the tip, not a zigzag)
          const al = Math.hypot(A.x - P[0], A.y - P[1]), bl = Math.hypot(B.x - Q[0], B.y - Q[1]);
          if (al < 0.8 * A.got || bl < 0.8 * B.got) { if (je === j || debug) why('zigzag ' + (al / A.got).toFixed(2) + ' ' + (bl / B.got).toFixed(2)); continue; }
          const den = A.ux * B.uy - A.uy * B.ux;
          if (Math.abs(den) < 0.05) { if (je === j || debug) why('parallel'); continue; }
          const ta = ((B.x - A.x) * B.uy - (B.y - A.y) * B.ux) / den, tb = ((B.x - A.x) * A.uy - (B.y - A.y) * A.ux) / den;
          if (ta <= 0 || tb <= 0 || ta > 2.5 * A.got + reachMax || tb > 2.5 * B.got + reachMax) { if (je === j || debug) why('crossing off: ' + (ta / A.got).toFixed(2) + ' ' + (tb / B.got).toFixed(2) + ' angle ' + ((inner * 180) / Math.PI).toFixed(0)); continue; }
          let X = [A.x + A.ux * ta, A.y + A.uy * ta], move = Math.min(Math.hypot(X[0] - P[0], X[1] - P[1]), Math.hypot(X[0] - Q[0], X[1] - Q[1]));
          // A point in place. A tip that cannot be carried on (the crossing is too far, or the
          // picture shows nothing beyond the traced end) may still end in a foot: one side
          // swings round the blunt end and the corner sits at its far edge. The end is then
          // made a point where it is: the place on the traced end furthest along the tip, joined
          // to both sides by straight lines, if that shaves off no more than `shave` (and at
          // least a fifth of it: otherwise it is a point already).
          let placed = false;
          const inPlace = () => {
            if (!(shave > 0)) return false;
            const al = Math.hypot(A.ux + B.ux, A.uy + B.uy);
            if (al < 1e-6) return false;
            const axx = (A.ux + B.ux) / al, axy = (A.uy + B.uy) / al, pts = [];
            for (let sj = A.sj; sj <= B.sj; sj++) { const pp = segPoly(f, sj), m = pp.length / 2 - 1; for (let q = 0; q <= m; q++) { const tt = q / m; if ((sj === A.sj && tt < A.t) || (sj === B.sj && tt > B.t)) continue; pts.push(pp[2 * q], pp[2 * q + 1]); } }
            // A side that is one straight piece up to the corner already ends where it should:
            // the point is its end, and only the other side is cut (moving the end of a long
            // straight side even a little would swing all of it).
            const sA = A.sj === j && f.segs[j].t === 0, sB = B.sj === je + 1 && f.segs[je + 1].t === 0;
            if (sA && sB) return false;
            let T = sA ? [P[0], P[1]] : sB ? [Q[0], Q[1]] : null, best = -Infinity;
            if (!T) for (let q = 0; q < pts.length; q += 2) { const dd = (pts[q] - A.x) * axx + (pts[q + 1] - A.y) * axy; if (dd > best) { best = dd; T = [pts[q], pts[q + 1]]; } }
            if (!T) return false;
            // (the corner in question must be at that end: a joint a little way back along one
            // side, with the real tip further on, is not the tip)
            if (Math.min(Math.hypot(T[0] - P[0], T[1] - P[1]), Math.hypot(T[0] - Q[0], T[1] - Q[1])) > nub) return false;
            const dseg = (x, y, x0, y0, x1, y1) => { const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy, w = l2 > 0 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) : 0; return Math.hypot(x - x0 - w * dx, y - y0 - w * dy); };
            let off = 0;
            for (let q = 0; q < pts.length; q += 2) { const dd = Math.min(dseg(pts[q], pts[q + 1], A.x, A.y, T[0], T[1]), dseg(pts[q], pts[q + 1], T[0], T[1], B.x, B.y)); if (dd > off) off = dd; }
            if (off > shave || off < 0.2 * shave) return false;
            X = T; move = 0; placed = true;
            return true;
          };
          // How far a tip may move depends on how sharp it is: a stroke stops being traced where it
          // gets thinner than about `thin`, and for a narrow taper that is a long way before its
          // point (thin / 2 / tan(half the angle)); a blunt tip loses only its last fraction of a pixel.
          const allow = Math.min(reachMax, reach + thin / 2 / Math.tan(Math.max(0.03, inner / 2)));
          // (only where the picture agrees that the end is where it was traced: none of the
          // tip's color shows beyond it. A tip whose color does run on is cut short by something
          // else, and keeps its fitted end.)
          const beyond = () => {
            if (!shown || !(minShown > 0)) return true;
            const Mx = (P[0] + Q[0]) / 2, My = (P[1] + Q[1]) / 2, Ix = (A.x + B.x + 2 * Mx) / 4, Iy = (A.y + B.y + 2 * My) / 4, L = Math.hypot(X[0] - Mx, X[1] - My) || 1, far = Math.min(L, 2 * reach);
            for (let dd = far; dd > 0.19 * far; dd -= 0.2 * far) if (shown(ci, Mx + ((X[0] - Mx) * dd) / L, My + ((X[1] - My) * dd) / L, Ix, Iy) >= minShown) return true;
            return false;
          };
          if (move > allow && (beyond() || !inPlace())) { if (je === j || debug) why('too far ' + move.toFixed(1) + ' > ' + allow.toFixed(1) + ' angle ' + ((inner * 180) / Math.PI).toFixed(0)); continue; }
          // A side that is already one straight piece up to the corner needs no extra point: its
          // end simply moves to the crossing (an extra point there would only be something for
          // the later fit to bend). A curved or broken side is cut at A / B and joined by a line.
          const straightA = A.sj === j && f.segs[j].t === 0, straightB = B.sj === je + 1 && f.segs[je + 1].t === 0;
          if (straightA && straightB && je === j && move < 0.02 * back && !placed) continue; // two straight sides meeting in a point already
          // The point is carried on only where the picture shows it. Beyond a blunt traced end
          // the pixels still hold some of the shape's color (that is why the end is blunt: under
          // half is not traced). If they hold none anywhere between the traced end and the
          // crossing, the outline ended where it was traced (a short inlet between two round
          // shapes, not a wedge cut short), and it is left as fitted. `shown(ci, x, y, ix, iy)`
          // gives the share of the color found at (ix, iy), a point inside the tip, in the
          // picture at (x, y). (Only yes or no: putting the point where the color runs out,
          // short of the crossing, bends both sides and made the difference map worse.)
          if (shown && minShown > 0 && move > 0.1 * back) {
            const Mx = (P[0] + Q[0]) / 2, My = (P[1] + Q[1]) / 2, Ix = (A.x + B.x + 2 * Mx) / 4, Iy = (A.y + B.y + 2 * My) / 4;
            let any = false;
            for (const u of [1, 0.8, 0.6, 0.4, 0.2]) if (shown(ci, Mx + (X[0] - Mx) * u, My + (X[1] - My) * u, Ix, Iy) >= minShown) { any = true; break; }
            if (!any && !inPlace()) { if (log) log({ x: P[0], y: P[1], skip: 'nothing shown beyond the traced end' }); continue; }
          }
          const [a1] = split(f, A.sj, A.t), [, b2] = split(f, B.sj, B.t);
          const headPart = straightA ? [...f.segs.slice(0, j), { t: 0, x: X[0], y: X[1] }] : [...f.segs.slice(0, A.sj), a1, { t: 0, x: X[0], y: X[1] }];
          const tailPart = straightB ? f.segs.slice(je + 1) : [{ t: 0, x: B.x, y: B.y }, b2, ...f.segs.slice(B.sj + 1)];
          f.segs = [...headPart, ...tailPart];
          seen.add(Math.round(X[0] * 8) + ':' + Math.round(X[1] * 8));
          count++; did = true;
          if (log) log({ x: X[0], y: X[1], angle: (inner * 180) / Math.PI, move, joints: je - j + 1, placed });
        }
      }
      if (!did) break;
    }
  }
  return count;
}

/**
 * Wobble. A fitted outline follows the pixels closely enough to pick up their unevenness: a gentle
 * edge comes out as a string of slight curves that bend one way, then the other, or as a single
 * piece with an S in it. None of those changes of side was drawn. Along each smooth run (from one
 * corner to the next), a stretch that changes side is replaced by ONE curve that leaves and
 * arrives in the directions the stretch has at its two ends and bends to one side only, or by a
 * straight line if the stretch is straight to within `straight`, whenever that stays within `tol`
 * of the stretch as fitted. A real S (its two end directions call for a change of side) cannot be
 * drawn that way and is left as it is, as are corners, and arcs of snapped circles. Returns the
 * number of stretches replaced.
 */
export function unwobble(fits, { tol = 0.6, straight = 0.3, waver = 0.75, balance = 0.3, minLine = 12, turn = 0.45, smooth = 12, maxSegs = 8, shortS = true, log = null } = {}) {
  const P0 = (f, k) => (k === 0 ? [f.sx, f.sy] : [f.segs[k - 1].x, f.segs[k - 1].y]);
  const at = (px, py, g, t) => {
    if (g.t === 0) return [px + (g.x - px) * t, py + (g.y - py) * t];
    const u = 1 - t;
    return [u * u * u * px + 3 * u * u * t * g.x1 + 3 * u * t * t * g.x2 + t * t * t * g.x, u * u * u * py + 3 * u * u * t * g.y1 + 3 * u * t * t * g.y2 + t * t * t * g.y];
  };
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const tanStart = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x1 - px, g.y1 - py) || unit(g.x2 - px, g.y2 - py))) || unit(g.x - px, g.y - py); };
  const tanEnd = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x - g.x2, g.y - g.y2) || unit(g.x - g.x1, g.y - g.y1))) || unit(g.x - px, g.y - py); };
  // which side a piece bends to: 1, -1, 0 (straight) or 2 (both: an S)
  const bend = (f, k) => {
    const g = f.segs[k];
    if (g.t === 0) return 0;
    const [px, py] = P0(f, k), cx = g.x - px, cy = g.y - py, L = Math.hypot(cx, cy) || 1, eps = 0.02 * L;
    const a = ((g.x1 - px) * cy - (g.y1 - py) * cx) / L, b = ((g.x2 - px) * cy - (g.y2 - py) * cx) / L;
    const sa = Math.abs(a) < eps ? 0 : Math.sign(a), sb = Math.abs(b) < eps ? 0 : Math.sign(b);
    return sa && sb && sa !== sb ? 2 : sa || sb;
  };
  const cosS = Math.cos((smooth * Math.PI) / 180);
  let count = 0;
  for (const f of fits) {
    if (!f || f.arc || !f.segs.length) continue;
    let i = 0;
    while (i < f.segs.length) {
      // the smooth run from piece i
      let end = i;
      while (end + 1 < f.segs.length) { const a = tanEnd(f, end), b = tanStart(f, end + 1); if (!a || !b || a[0] * b[0] + a[1] * b[1] < cosS) break; end++; }
      let k = i;
      while (k <= end) {
        let done = false;
        for (let j = Math.min(end, k + maxSegs - 1); j >= k && !done; j--) {
          // does the stretch k..j change side?
          let sign = 0, flips = false;
          for (let q = k; q <= j; q++) { const b = bend(f, q); if (b === 2) flips = true; else if (b) { if (sign && b !== sign) flips = true; sign = b; } }
          if (!flips) continue;
          const [ax, ay] = P0(f, k), g1 = f.segs[j], bx = g1.x, by = g1.y, tA = tanStart(f, k), tB = tanEnd(f, j);
          const cx = bx - ax, cy = by - ay, L = Math.hypot(cx, cy);
          if (!tA || !tB || L < 1e-6) continue;
          const pts = [];
          for (let q = k; q <= j; q++) { const [px, py] = P0(f, q), g = f.segs[q], m = g.t === 0 ? 2 : 8; for (let u = 1; u <= m; u++) pts.push(at(px, py, g, u / m)); }
          // how far the stretch strays from the straight line between its ends, to either side
          let off = 0, left = 0, right = 0;
          for (const [x, y] of pts) { const d = ((x - ax) * cy - (y - ay) * cx) / L; if (d > left) left = d; if (-d > right) right = -d; }
          off = Math.max(left, right);
          let seg = null;
          // Straight: within `straight`, or within the wider `waver` when it strays to BOTH sides by
          // comparable amounts. A gentle arc stays on one side of its chord; an edge that crosses
          // its chord back and forth is a ruled line with the pixels' unevenness on it.
          // (and a short S that fills a whole run, from one corner, tip or meeting point to the
          // next: nobody draws an S a few pixels long, and with a corner at each end there is no
          // neighbouring curve whose direction it has to keep. Its two end directions were read
          // from a pixel or two each, and the fit by rendering then stretches its handles into a
          // wiggle. It becomes the line between its ends.)
          const sA = (cx * tA[1] - cy * tA[0]) / L, sB = -(cx * tB[1] - cy * tB[0]) / L, dead0 = 0.03;
          const isS = (sA > dead0 && sB < -dead0) || (sA < -dead0 && sB > dead0);
          if (off <= straight || (off <= waver && L >= minLine && Math.min(left, right) >= balance * off) || (shortS && isS && k === i && j === end && L < minLine && off <= waver)) seg = { t: 0, x: bx, y: by };
          else {
            // one curve, bending to one side: its two end directions must lean to the same side of the chord
            const s1 = sA, s2 = sB, dead = dead0;
            if ((s1 > dead && s2 < -dead) || (s1 < -dead && s2 > dead)) continue;
            if (tA[0] * cx + tA[1] * cy <= 0 || tB[0] * cx + tB[1] * cy <= 0) continue;
            // handle lengths by least squares over the stretch's points (chord-length parameters)
            const us = [0]; let acc = 0, qx = ax, qy = ay;
            const all = [[ax, ay], ...pts];
            for (let u = 1; u < all.length; u++) { acc += Math.hypot(all[u][0] - qx, all[u][1] - qy); us.push(acc); qx = all[u][0]; qy = all[u][1]; }
            let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
            for (let u = 0; u < all.length; u++) {
              const t = us[u] / (acc || 1), v = 1 - t, b0 = v * v * v, b1 = 3 * v * v * t, b2 = 3 * v * t * t, b3 = t * t * t;
              const a1x = tA[0] * b1, a1y = tA[1] * b1, a2x = -tB[0] * b2, a2y = -tB[1] * b2;
              const rx = all[u][0] - (ax * (b0 + b1) + bx * (b2 + b3)), ry = all[u][1] - (ay * (b0 + b1) + by * (b2 + b3));
              c00 += a1x * a1x + a1y * a1y; c01 += a1x * a2x + a1y * a2y; c11 += a2x * a2x + a2y * a2y; x0 += a1x * rx + a1y * ry; x1 += a2x * rx + a2y * ry;
            }
            const det = c00 * c11 - c01 * c01;
            let al = Math.abs(det) > 1e-9 ? (x0 * c11 - x1 * c01) / det : L / 3, be = Math.abs(det) > 1e-9 ? (c00 * x1 - c01 * x0) / det : L / 3;
            if (!(al > 0.05 * L) || !(be > 0.05 * L) || al > L || be > L) { al = L / 3; be = L / 3; }
            const c = { t: 1, x1: ax + tA[0] * al, y1: ay + tA[1] * al, x2: bx - tB[0] * be, y2: by - tB[1] * be, x: bx, y: by };
            // how far the stretch lies from that curve
            const poly = []; for (let u = 0; u <= 40; u++) poly.push(at(ax, ay, c, u / 40));
            let worst = 0;
            for (const [x, y] of pts) {
              let best = Infinity;
              for (let u = 0; u < 40; u++) { const [x0p, y0p] = poly[u], dx = poly[u + 1][0] - x0p, dy = poly[u + 1][1] - y0p, l2 = dx * dx + dy * dy, w = l2 > 0 ? Math.max(0, Math.min(1, ((x - x0p) * dx + (y - y0p) * dy) / l2)) : 0, d = Math.hypot(x - x0p - w * dx, y - y0p - w * dy); if (d < best) best = d; }
              if (best > worst) worst = best;
              if (worst > tol) break;
            }
            if (worst > tol) continue;
            seg = c;
          }
          if (log) log({ x: ax, y: ay, pieces: j - k + 1, line: seg.t === 0, off });
          f.segs.splice(k, j - k + 1, seg);
          if (seg.t === 0) {
            // the curves on either side of a new line leave it in its direction, where that moves
            // their handle by no more than `turn` (a long handle swung through a few degrees moves the curve)
            const ux = cx / L, uy = cy / L, pv = k > 0 ? f.segs[k - 1] : null, nx = k + 1 < f.segs.length ? f.segs[k + 1] : null;
            if (pv && pv.t === 1) { const hx = pv.x - pv.x2, hy = pv.y - pv.y2, hl = Math.hypot(hx, hy); if (hl > 1e-6 && (hx * ux + hy * uy) / hl >= cosS && Math.abs(hx * uy - hy * ux) <= turn) { pv.x2 = pv.x - ux * hl; pv.y2 = pv.y - uy * hl; } }
            if (nx && nx.t === 1) { const hx = nx.x1 - bx, hy = nx.y1 - by, hl = Math.hypot(hx, hy); if (hl > 1e-6 && (hx * ux + hy * uy) / hl >= cosS && Math.abs(hx * uy - hy * ux) <= turn) { nx.x1 = bx + ux * hl; nx.y1 = by + uy * hl; } }
          }
          end -= j - k;
          count++; done = true;
        }
        k++;
      }
      i = end + 1;
    }
  }
  return count;
}

/**
 * Smooth runs. The first fit keeps within a small fraction of a pixel of the traced outline,
 * which is right for corners and tips and too faithful for a gentle curve: the outline of a small
 * blurred shape (an ear, a highlight) comes out as many short curves that follow each pixel's
 * unevenness. Each smooth run of curves (from one corner, long straight piece or end of the
 * stretch to the next) is drawn again with as few curves as stay within `tol` of the run as
 * fitted: one curve if it fits, else split at the worst point and each half tried again, the
 * joints between the new curves smooth. Where the run meets a straight piece or the end of the
 * stretch it keeps the direction it had there; at a corner the direction is read from the run
 * itself over `base` of its length, not from its last short piece. The new drawing replaces the
 * old only if it is simpler: fewer curves or fewer changes of side, and no more of either. Long
 * straight pieces, corners and arcs of snapped circles are not touched. Returns the count.
 */
export function smoothRuns(fits, { tol = 0.75, minLine = 12, smooth = 12, base = 4.5, thin = 0, soft = null, softTol = 0.9, softLine = 24, tipTurn = 135, blobLen = 180, shortLen = 75, endLen = 0, kinkLine = 0, kinkTurn = 8, kinkAll = false, kinkLocal = false, softFlips = false, toneTip = 90, endFree = 1, log = null } = {}) {
  const P0 = (f, k) => (k === 0 ? [f.sx, f.sy] : [f.segs[k - 1].x, f.segs[k - 1].y]);
  const at = (px, py, g, t) => {
    if (g.t === 0) return [px + (g.x - px) * t, py + (g.y - py) * t];
    const u = 1 - t;
    return [u * u * u * px + 3 * u * u * t * g.x1 + 3 * u * t * t * g.x2 + t * t * t * g.x, u * u * u * py + 3 * u * u * t * g.y1 + 3 * u * t * t * g.y2 + t * t * t * g.y];
  };
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const tanStart = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x1 - px, g.y1 - py) || unit(g.x2 - px, g.y2 - py))) || unit(g.x - px, g.y - py); };
  const tanEnd = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x - g.x2, g.y - g.y2) || unit(g.x - g.x1, g.y - g.y1))) || unit(g.x - px, g.y - py); };
  const lenOf = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; if (g.t === 0) return Math.hypot(g.x - px, g.y - py); let L = 0, qx = px, qy = py; for (let i = 1; i <= 8; i++) { const [x, y] = at(px, py, g, i / 8); L += Math.hypot(x - qx, y - qy); qx = x; qy = y; } return L; };
  const bendOf = (px, py, g) => {
    if (g.t === 0) return 0;
    const cx = g.x - px, cy = g.y - py, L = Math.hypot(cx, cy) || 1, eps = 0.02 * L;
    const a = ((g.x1 - px) * cy - (g.y1 - py) * cx) / L, b = ((g.x2 - px) * cy - (g.y2 - py) * cx) / L;
    const sa = Math.abs(a) < eps ? 0 : Math.sign(a), sb = Math.abs(b) < eps ? 0 : Math.sign(b);
    return sa && sb && sa !== sb ? 2 : sa || sb;
  };
  const flipsOf = (sx, sy, segs) => { let n = 0, sign = 0, px = sx, py = sy; for (const g of segs) { const b = bendOf(px, py, g); if (b === 2) n++; else if (b) { if (sign && b !== sign) n++; sign = b; } px = g.x; py = g.y; } return n; };
  // one curve through pts, leaving along tA and arriving along tB: the curve, how far the points lie from it, and where it is worst
  const one = (pts, tA, tB) => {
    const n = pts.length, [ax, ay] = pts[0], [bx, by] = pts[n - 1], L = Math.hypot(bx - ax, by - ay);
    const us = [0]; let acc = 0;
    for (let u = 1; u < n; u++) { acc += Math.hypot(pts[u][0] - pts[u - 1][0], pts[u][1] - pts[u - 1][1]); us.push(acc); }
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let u = 0; u < n; u++) {
      const t = us[u] / (acc || 1), v = 1 - t, b0 = v * v * v, b1 = 3 * v * v * t, b2 = 3 * v * t * t, b3 = t * t * t;
      const a1x = tA[0] * b1, a1y = tA[1] * b1, a2x = -tB[0] * b2, a2y = -tB[1] * b2;
      const rx = pts[u][0] - (ax * (b0 + b1) + bx * (b2 + b3)), ry = pts[u][1] - (ay * (b0 + b1) + by * (b2 + b3));
      c00 += a1x * a1x + a1y * a1y; c01 += a1x * a2x + a1y * a2y; c11 += a2x * a2x + a2y * a2y; x0 += a1x * rx + a1y * ry; x1 += a2x * rx + a2y * ry;
    }
    const det = c00 * c11 - c01 * c01, third = acc / 3;
    let al = Math.abs(det) > 1e-9 ? (x0 * c11 - x1 * c01) / det : third, be = Math.abs(det) > 1e-9 ? (c00 * x1 - c01 * x0) / det : third;
    if (!(al > 0.05 * acc) || !(be > 0.05 * acc) || al > acc || be > acc) { al = third; be = third; }
    const seg = { t: 1, x1: ax + tA[0] * al, y1: ay + tA[1] * al, x2: bx - tB[0] * be, y2: by - tB[1] * be, x: bx, y: by };
    const M = Math.max(16, Math.min(64, Math.ceil(acc / 2))), poly = [];
    for (let u = 0; u <= M; u++) poly.push(at(ax, ay, seg, u / M));
    let err = 0, worst = n >> 1;
    for (let q = 1; q < n - 1; q++) {
      const [x, y] = pts[q]; let best = Infinity;
      for (let u = 0; u < M; u++) { const [xa, ya] = poly[u], dx = poly[u + 1][0] - xa, dy = poly[u + 1][1] - ya, l2 = dx * dx + dy * dy, w = l2 > 0 ? Math.max(0, Math.min(1, ((x - xa) * dx + (y - ya) * dy) / l2)) : 0, d = Math.hypot(x - xa - w * dx, y - ya - w * dy); if (d < best) best = d; }
      if (best > err) { err = best; worst = q; }
    }
    return { seg, err, worst, L };
  };
  const draw = (pts, tA, tB, depth, lim = tol) => {
    const r = one(pts, tA, tB);
    if (r.err <= lim) return [r.seg];
    if (depth >= 5 || pts.length < 9) return null;
    const i = Math.max(4, Math.min(pts.length - 5, r.worst)), w = Math.min(3, i, pts.length - 1 - i);
    const tm = unit(pts[i + w][0] - pts[i - w][0], pts[i + w][1] - pts[i - w][1]);
    if (!tm) return null;
    const a = draw(pts.slice(0, i + 1), tA, tm, depth + 1, lim), b = a && draw(pts.slice(i), tm, tB, depth + 1, lim);
    return a && b ? a.concat(b) : null;
  };
  const cosS = Math.cos((smooth * Math.PI) / 180), cosTip = Math.cos((tipTurn * Math.PI) / 180), cosK = Math.cos((kinkTurn * Math.PI) / 180), cosTone = Math.cos((toneTip * Math.PI) / 180);
  // Thin things are left exactly as fitted: where another outline (or a far part of the same one)
  // passes within `thin` of a run, the two bound a line or a gap about that wide, and a quarter
  // of a pixel on each side is a large part of it. All outlines are sampled into a grid for this.
  const cell = Math.max(1, thin), grid = new Map(), total = [];
  if (thin > 0) for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    let arc = 0;
    for (let k = 0; k < f.segs.length; k++) {
      const [px, py] = P0(f, k), g = f.segs[k], L = lenOf(f, k), m = Math.max(1, Math.ceil(L / (0.5 * cell)));
      for (let u = 0; u <= m; u++) { const [x, y] = at(px, py, g, u / m), key = Math.floor(x / cell) + ':' + Math.floor(y / cell); let c = grid.get(key); if (!c) grid.set(key, (c = [])); c.push(x, y, ci, arc + (L * u) / m); }
      arc += L;
    }
    total[ci] = arc;
  }
  const ends = (f) => { const e = f.segs[f.segs.length - 1]; return [f.sx, f.sy, e.x, e.y]; };
  // do two outlines end at a common point (they bound the same small shape between them)?
  const meets = (ci, cj) => { const a = ends(fits[ci]), b = ends(fits[cj]), near = (x0, y0, x1, y1) => Math.hypot(x0 - x1, y0 - y1) < 1e-3; return near(a[0], a[1], b[0], b[1]) || near(a[0], a[1], b[2], b[3]) || near(a[2], a[3], b[0], b[1]) || near(a[2], a[3], b[2], b[3]); };
  const crowded = (ci, pts, arc0, others = 0) => {
    const f = fits[ci], [e0x, e0y, e1x, e1y] = ends(f), closed = Math.hypot(e0x - e1x, e0y - e1y) < 1e-6;
    let acc = arc0;
    for (let q = 0; q < pts.length; q++) {
      const [x, y] = pts[q];
      if (q) acc += Math.hypot(x - pts[q - 1][0], y - pts[q - 1][1]);
      // beside a meeting point every outline that ends there is close: that is not thinness
      if (Math.hypot(x - e0x, y - e0y) < 1.5 * thin || Math.hypot(x - e1x, y - e1y) < 1.5 * thin) continue;
      const gx = Math.floor(x / cell), gy = Math.floor(y / cell);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const c = grid.get(gx + dx + ':' + (gy + dy));
        if (!c) continue;
        for (let u = 0; u < c.length; u += 4) {
          if (Math.hypot(c[u] - x, c[u + 1] - y) >= thin) continue;
          if (c[u + 2] !== ci) { if (others === 2 && meets(ci, c[u + 2])) continue; return true; }
          if (others) continue;
          let d = Math.abs(c[u + 3] - acc); if (closed) d = Math.min(d, total[ci] - d);
          if (d > 4 * thin) return true;
        }
      }
    }
    return false;
  };
  const closed0f = (f) => { const e = f.segs[f.segs.length - 1]; return Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6; };
  // is piece k the first or last piece of an open outline?
  const nearEndSeg = (f, k) => k === 0 || k === f.segs.length - 1;
  let count = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || !f.segs.length) continue;
    // a piece that runs close beside another outline stays as fitted, and ends the run on either side of it
    const busyOf = new Map();
    const busy = (k) => {
      if (!(thin > 0)) return false;
      const g = f.segs[k];
      if (!busyOf.has(g)) { let arc0 = 0; for (let q = 0; q < k; q++) arc0 += lenOf(f, q); const [px, py] = P0(f, k), m = Math.max(3, Math.ceil(lenOf(f, k) / 1.5)), pp = []; for (let u = 0; u <= m; u++) pp.push(at(px, py, g, u / m)); busyOf.set(g, crowded(ci, pp, arc0, loose)); }
      return busyOf.get(g);
    };
    // A straight piece that a curve runs into at a shallow angle (more than a tangent join, less
    // than a corner) is part of the same sweep: the kink between them is pixel-made, and the two
    // are drawn again together. A straight piece between real corners stays ruler-straight.
    const turnAt = (k) => { const p = tanEnd(f, k), q = tanStart(f, k + 1); return p && q ? p[0] * q[0] + p[1] * q[1] : 1; };
    const kinked = (k) => f.segs[k].t === 0 && lenOf(f, k) <= kinkLine && ((k > 0 && f.segs[k - 1].t === 1 && turnAt(k - 1) < cosK && turnAt(k - 1) >= cosS) || (k + 1 < f.segs.length && f.segs[k + 1].t === 1 && turnAt(k) < cosK && turnAt(k) >= cosS));
    const inRun = (k) => (f.segs[k].t === 1 || lenOf(f, k) < minLine || kinked(k) || (endLen > 0 && !closed0f(f) && lenOf(f, k) <= endLen && nearEndSeg(f, k))) && !busy(k);
    // Shading: the outline of a small closed shape, a short stretch, or a boundary between two
    // close tones (a highlight on skin). Blur leaves no telling a corner from a tight curve at
    // that size, and shading is drawn with curves. So here a joint is a corner only where it is a
    // real tip (it turns by more than `tipTurn`) or where a ruler-straight side at least `minLine`
    // long runs into it (the end of a slot, the corner of a facet); every other joint is part of
    // the run, which is drawn again within `softTol`.
    let total0 = 0; for (let k = 0; k < f.segs.length; k++) total0 += lenOf(f, k);
    const e0 = f.segs[f.segs.length - 1], closed0 = Math.hypot(e0.x - f.sx, e0.y - f.sy) < 1e-6;
    const B = (closed0 && total0 <= blobLen) || (!closed0 && total0 <= shortLen) || (!!soft && soft(ci));
    // (soft only because it lies between two close tones, not because it is small: there a
    // corner sharper than `toneTip` is a drawn tip and stays one; a blob's 135 degrees would round it)
    const toneOnly = !(closed0 && total0 <= blobLen) && !(!closed0 && total0 <= shortLen) && !!soft && soft(ci);
    // (a small shape's own far side, or the outline it shares its two ends with, is not a thin thing beside it)
    const loose = B && closed0 && total0 <= blobLen ? 1 : B && !closed0 && total0 <= shortLen ? 2 : 0;
    const longLine = (k) => f.segs[k].t === 0 && lenOf(f, k) >= (B ? softLine : minLine);
    // The piece that leads into the short cut an outline ends in may be held as thin only for
    // where it begins, well away from that end. Its last stretch is then free to be read together
    // with the cut: the piece is divided there (its shape is unchanged) and the free part can
    // join the run at the end.
    if (!closed0 && endLen > 0 && endFree > 0 && thin > 0) for (const last of [false, true]) {
      const n = f.segs.length;
      if (n < 2) break;
      const ke = last ? n - 1 : 0, kb = last ? n - 2 : 1, g = f.segs[kb], L = lenOf(f, kb), want = endFree * endLen;
      if (g.t !== 1 || lenOf(f, ke) > endLen || L < 1.25 * want || !inRun(ke) || !busy(kb)) continue;
      const [px, py] = P0(f, kb), N = 48;
      let acc = 0, t = -1, qx = last ? g.x : px, qy = last ? g.y : py;
      for (let i = 1; i < N && t < 0; i++) { const u = last ? 1 - i / N : i / N, [x, y] = at(px, py, g, u); acc += Math.hypot(x - qx, y - qy); qx = x; qy = y; if (acc >= want) t = u; }
      if (t < 0) continue;
      const parts = segParts(f, kb, t), free = last ? parts[1] : parts[0], fx = last ? parts[2][0] : px, fy = last ? parts[2][1] : py;
      let arc0 = last ? L - want : 0; for (let q = 0; q < kb; q++) arc0 += lenOf(f, q);
      const pp = []; for (let u = 0; u <= 8; u++) pp.push(at(fx, fy, free, u / 8));
      if (crowded(ci, pp, arc0, loose)) continue;
      f.segs.splice(kb, 1, parts[0], parts[1]);
      if (log) log({ x: fx, y: fy, from: 1, to: 2, flipsFrom: 0, flipsTo: 0, skip: 'free end divided off', ex: free.x, ey: free.y });
    }
    // The last few pixels before a meeting point are read the same way: a highlight band that ends
    // against an outline ends in a short hook or cut, and the joint where that begins is as
    // uncertain as any on a small shape.
    // (measured afresh each time: a run drawn again earlier on the outline changes the count of pieces)
    const nearEnd = (k) => { if (closed0 || !(endLen > 0)) return false; let u = 0, all = 0; for (let q = 0; q < f.segs.length; q++) { const l = lenOf(f, q); all += l; if (q <= k) u += l; } return u <= endLen || all - u <= endLen; };
    // (beside a meeting point a straight piece only vouches for a corner if it is longer than the
    // end stretch itself: the short cut a highlight band ends in is part of what is uncertain)
    const endLine = (k) => f.segs[k].t === 0 && lenOf(f, k) > endLen;
    const soften = (k) => (B && !longLine(k) && !longLine(k + 1)) || (nearEnd(k) && !endLine(k) && !endLine(k + 1));
    const joined = (k) => { const a = tanEnd(f, k), b = tanStart(f, k + 1); if (!a || !b) return false; const c = a[0] * b[0] + a[1] * b[1]; return soften(k) ? c >= (toneOnly && B && !longLine(k) && !longLine(k + 1) ? cosTone : cosTip) : c >= cosS; };
    let a = 0;
    while (a < f.segs.length) {
      if (!inRun(a)) { a++; continue; }
      let b = a;
      while (b + 1 < f.segs.length && inRun(b + 1) && joined(b)) b++;
      const n = f.segs.length, [sx, sy] = P0(f, a), old = f.segs.slice(a, b + 1), oldFlips = flipsOf(sx, sy, old);
      if (old.length > 1 || oldFlips > 0) {
        const pts = [[sx, sy]];
        for (let k = a; k <= b; k++) { const [px, py] = P0(f, k), g = f.segs[k], m = Math.max(3, Math.ceil(lenOf(f, k) / 1.5)); for (let u = 1; u <= m; u++) pts.push(at(px, py, g, u / m)); }
        // directions at the two ends
        const read = (fromEnd) => { let acc = 0, i = fromEnd ? pts.length - 1 : 0; const o = pts[i]; while (acc < base && (fromEnd ? i > 0 : i < pts.length - 1)) { const j = fromEnd ? i - 1 : i + 1; acc += Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]); i = j; } return fromEnd ? unit(o[0] - pts[i][0], o[1] - pts[i][1]) : unit(pts[i][0] - o[0], pts[i][1] - o[1]); };
        const loop = a === 0 && b === n - 1 && Math.hypot(f.segs[b].x - f.sx, f.segs[b].y - f.sy) < 1e-6;
        let tA, tB;
        if (loop && (() => { const p = tanEnd(f, b), q = tanStart(f, 0); return p && q && p[0] * q[0] + p[1] * q[1] >= (B ? cosTip : cosS); })()) { const p = tanEnd(f, b), q = tanStart(f, 0); tA = tB = unit(p[0] + q[0], p[1] + q[1]); }
        else {
          tA = a === 0 ? tanStart(f, 0) : (!inRun(a - 1) && joined(a - 1) ? tanEnd(f, a - 1) : read(false));
          tB = b === n - 1 ? tanEnd(f, b) : (!inRun(b + 1) && joined(b) ? tanStart(f, b + 1) : read(true));
        }
        // does the run pass a joint that only the looser reading lets it pass?
        let softRun = B;
        for (let k = a; k < b && !softRun; k++) { const p = tanEnd(f, k), q = tanStart(f, k + 1); if (p && q && p[0] * q[0] + p[1] * q[1] < cosS) softRun = true; }
        // (a straight piece taken into the run across a shallow kink counts too: following the kink
        // closely is exactly what keeps it)
        if (kinkAll || !(closed0 && total0 <= 2 * blobLen)) for (let k = a; k <= b && !softRun; k++) if (kinked(k)) softRun = true; // (not on a small closed shape: a small circle keeps the tight reading)
        // a shading run may stray a little further if that is what it takes to be drawn with fewer curves
        let neu = null;
        if (tA && tB && pts.length >= 5) {
          if (!softRun) neu = draw(pts, tA, tB, 0, tol);
          else for (const m of [1, 1.5, 2]) { neu = draw(pts, tA, tB, 0, softTol * m); if (neu && neu.length < old.length) break; }
        }
        if (log && !neu) log({ x: sx, y: sy, from: old.length, to: 0, flipsFrom: oldFlips, flipsTo: 0, skip: 'no fit', ex: f.segs[b].x, ey: f.segs[b].y });
        if (neu) {
          const newFlips = flipsOf(sx, sy, neu);
          if ((neu.length < old.length && newFlips <= oldFlips) || (newFlips < oldFlips && neu.length <= old.length) || (softRun && old.length > 1 && neu.length <= old.length && (softFlips || newFlips <= oldFlips))) {
            if (log) log({ x: sx, y: sy, from: old.length, to: neu.length, flipsFrom: oldFlips, flipsTo: newFlips, closed: closed0, total: total0, soft: softRun });
            f.segs.splice(a, old.length, ...neu);
            b = a + neu.length - 1;
            count++;
          } else if (log) log({ x: sx, y: sy, from: old.length, to: neu.length, flipsFrom: oldFlips, flipsTo: newFlips, skip: 'not simpler', ex: f.segs[b].x, ey: f.segs[b].y });
        }
        // The run as a whole was left as it was (a long sweep can take more curves drawn afresh
        // than it had). A shallow kink between a curve and a straight piece inside it can still be
        // taken out on its own: just those two pieces are drawn again as one sweep.
        if (kinkLocal && f.segs.slice(a, b + 1).some((g, q) => g === old[q]) && f.segs.length >= b + 1 && f.segs[a] === old[0]) {
          for (let k = a; k <= b; k++) {
            if (!kinked(k)) continue;
            const lo = k > a && f.segs[k - 1].t === 1 && turnAt(k - 1) < cosK && turnAt(k - 1) >= cosS ? k - 1 : k, hi = lo === k ? k + 1 : k;
            if (hi > b || lo < a || f.segs[lo].t === f.segs[hi].t) continue;
            const [qx, qy] = P0(f, lo), pp = [[qx, qy]];
            for (let q = lo; q <= hi; q++) { const [px, py] = P0(f, q), g = f.segs[q], m = Math.max(3, Math.ceil(lenOf(f, q) / 1.5)); for (let u = 1; u <= m; u++) pp.push(at(px, py, g, u / m)); }
            const t0 = tanStart(f, lo), t1 = tanEnd(f, hi);
            if (!t0 || !t1 || pp.length < 9) continue;
            let got = null;
            for (const m of [1, 1.5, 2]) { const r = draw(pp, t0, t1, 0, softTol * m); if (r && r.length <= 2) { got = r; break; } }
            if (!got) continue;
            if (log) log({ x: qx, y: qy, from: 2, to: got.length, flipsFrom: 0, flipsTo: 0, closed: closed0, total: total0, soft: true });
            f.segs.splice(lo, 2, ...got);
            b += got.length - 2; k = lo + got.length - 1;
            count++;
          }
        }
      }
      a = b + 1;
    }
  }
  return count;
}

/**
 * Ellipses. A closed outline that keeps within `tol` of one ellipse all the way round was drawn
 * as an oval: a highlight, an eye, a button seen at an angle. The ellipse is read from the
 * outline's own area, centre and second moments (no search), the outline is checked against it,
 * and if it fits, the outline becomes that ellipse exactly: four quarter arcs, each carrying its
 * radii and rotation so that it can be written out as a true elliptical arc. Small outlines (up
 * to `smallLen` around) may stray further (`tolSmall`), because blur and pixels leave a small
 * oval with flats and pixel-made points. Outlines already snapped to circles are left alone.
 * `closed(ci)` says whether outline ci is a loop with no meeting points. Returns the count.
 */
export function snapEllipses(fits, { closed = null, tol = 0.75, tolSmall = 1.35, smallLen = 180, minAxis = 3, maxRatio = 6, log = null } = {}) {
  let count = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || f.segs.length < 2 || (closed && !closed(ci))) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) > 1e-6) continue;
    const pts = [];
    let px = f.sx, py = f.sy;
    for (const g of f.segs) {
      if (g.t === 0) pts.push([g.x, g.y]);
      else for (let u = 1; u <= 8; u++) { const t = u / 8, v = 1 - t; pts.push([v * v * v * px + 3 * v * v * t * g.x1 + 3 * v * t * t * g.x2 + t * t * t * g.x, v * v * v * py + 3 * v * v * t * g.y1 + 3 * v * t * t * g.y2 + t * t * t * g.y]); }
      px = g.x; py = g.y;
    }
    // area, centre and second moments of the polygon (about a local origin, for precision)
    const ox = pts[0][0], oy = pts[0][1];
    let A2 = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, L = 0;
    for (let i = 0; i < pts.length; i++) {
      const x0 = pts[i][0] - ox, y0 = pts[i][1] - oy, q = pts[(i + 1) % pts.length], x1 = q[0] - ox, y1 = q[1] - oy, a = x0 * y1 - x1 * y0;
      A2 += a; sx += (x0 + x1) * a; sy += (y0 + y1) * a;
      sxx += (x0 * x0 + x0 * x1 + x1 * x1) * a; syy += (y0 * y0 + y0 * y1 + y1 * y1) * a; sxy += (x0 * y1 + 2 * x0 * y0 + 2 * x1 * y1 + x1 * y0) * a;
      L += Math.hypot(x1 - x0, y1 - y0);
    }
    const A = A2 / 2;
    if (Math.abs(A) < 1e-6) continue;
    const cx = sx / (6 * A), cy = sy / (6 * A), mxx = sxx / (12 * A) - cx * cx, myy = syy / (12 * A) - cy * cy, mxy = sxy / (24 * A) - cx * cy;
    const h = (mxx + myy) / 2, d = Math.sqrt(((mxx - myy) / 2) ** 2 + mxy * mxy), l1 = h + d, l2 = h - d;
    if (!(l2 > 0)) continue;
    const ra = 2 * Math.sqrt(l1), rb = 2 * Math.sqrt(l2), th = 0.5 * Math.atan2(2 * mxy, mxx - myy), ct = Math.cos(th), st = Math.sin(th);
    if (rb < minAxis || ra > maxRatio * rb) continue;
    const lim = L <= smallLen ? tolSmall : tol;
    let worst = 0;
    for (const [x, y] of pts) {
      const dx = x - ox - cx, dy = y - oy - cy, u = dx * ct + dy * st, v = -dx * st + dy * ct, rho = Math.hypot(u / ra, v / rb);
      const dev = rho > 1e-9 ? Math.abs(Math.hypot(u, v) * (1 - 1 / rho)) : rb;
      if (dev > worst) worst = dev;
      if (worst > lim) break;
    }
    if (log) log({ x: ox + cx, y: oy + cy, ra, rb, worst, around: L, snapped: worst <= lim && worst <= 0.3 * rb });
    if (worst > lim || worst > 0.3 * rb) continue;
    // the ellipse, from the point nearest the old start, the way round the outline ran
    const dir = A > 0 ? 1 : -1, u0 = (f.sx - ox - cx) * ct + (f.sy - oy - cy) * st, v0 = -(f.sx - ox - cx) * st + (f.sy - oy - cy) * ct;
    const p0 = Math.atan2(v0 / rb, u0 / ra), step = (dir * Math.PI) / 2, k = (4 / 3) * Math.tan(step / 4);
    const P = (a) => [ox + cx + ra * Math.cos(a) * ct - rb * Math.sin(a) * st, oy + cy + ra * Math.cos(a) * st + rb * Math.sin(a) * ct];
    const T = (a) => [-ra * Math.sin(a) * ct - rb * Math.cos(a) * st, -ra * Math.sin(a) * st + rb * Math.cos(a) * ct];
    const start = P(p0), segs = [];
    for (let q = 0; q < 4; q++) {
      const a0 = p0 + q * step, a1 = a0 + step, A0 = P(a0), A1 = q === 3 ? start : P(a1), t0 = T(a0), t1 = T(a1);
      segs.push({ t: 1, x1: A0[0] + k * t0[0], y1: A0[1] + k * t0[1], x2: A1[0] - k * t1[0], y2: A1[1] - k * t1[1], x: A1[0], y: A1[1], el: { rx: ra, ry: rb, rot: (th * 180) / Math.PI, sweep: dir > 0 ? 1 : 0 } });
    }
    f.sx = start[0]; f.sy = start[1]; f.segs = segs; f.arc = true; f.ellipse = true;
    count++;
  }
  return count;
}

/**
 * Quadratics. A curve with one control point bends to one side only and is the simplest curve
 * there is; a cubic whose two handles aim at one common point is such a curve written the long
 * way. Wherever a cubic lies within `tol` of the quadratic that has the same two ends and the
 * same two end directions, it becomes that quadratic (kept in cubic form for everything that
 * reads the outline, with the single control point noted so it can be written as one). A cubic
 * with an S in it, or with handles that never meet, stays a cubic. Returns the count.
 */
export function preferQuadratics(fits, { tol = 0.25 } = {}) {
  let count = 0;
  for (const f of fits) {
    if (!f || f.arc) continue;
    let px = f.sx, py = f.sy;
    for (const g of f.segs) {
      const ax = px, ay = py;
      px = g.x; py = g.y;
      if (g.t !== 1 || g.el) continue;
      const d0x = g.x1 - ax, d0y = g.y1 - ay, d1x = g.x - g.x2, d1y = g.y - g.y2, l0 = Math.hypot(d0x, d0y), l1 = Math.hypot(d1x, d1y);
      if (l0 < 1e-6 || l1 < 1e-6) continue;
      const den = d0x * d1y - d0y * d1x;
      if (Math.abs(den) < 0.02 * l0 * l1) continue; // handles (nearly) parallel: a straight piece or an S
      // ax + s d0 = g.x - u d1
      const ex = g.x - ax, ey = g.y - ay, s = (ex * d1y - ey * d1x) / den, u = (d0x * ey - d0y * ex) / den;
      if (!(s > 0) || !(u > 0)) continue; // the handles do not meet ahead of both ends
      const qx = ax + s * d0x, qy = ay + s * d0y;
      const n1x = ax + (2 / 3) * (qx - ax), n1y = ay + (2 / 3) * (qy - ay), n2x = g.x + (2 / 3) * (qx - g.x), n2y = g.y + (2 / 3) * (qy - g.y);
      let worst = 0;
      for (let i = 1; i < 12; i++) {
        const t = i / 12, v = 1 - t, b1 = 3 * v * v * t, b2 = 3 * v * t * t;
        // same ends, so the two curves differ by the handle offsets only
        const dev = Math.hypot(b1 * (n1x - g.x1) + b2 * (n2x - g.x2), b1 * (n1y - g.y1) + b2 * (n2y - g.y2));
        if (dev > worst) worst = dev;
      }
      if (worst > tol) continue;
      g.x1 = n1x; g.y1 = n1y; g.x2 = n2x; g.y2 = n2y; g.q = [qx, qy];
      count++;
    }
  }
  return count;
}


/**
 * Where a curve runs into a straight piece almost, but not quite, in the straight piece's
 * direction, the outline has a faint kink that nobody drew: the curve was meant to leave the line
 * smoothly. The curve's handle at that joint is turned onto the line's direction when the turn is
 * under `maxTurn` degrees and that moves the handle's end by no more than `maxShift` (a long
 * handle swung through a few degrees moves the curve). Snapped arcs are left alone. Returns the
 * number of joints smoothed.
 */
export function smoothLineJoints(fits, { maxTurn = 15, maxShift = 0.9 } = {}) {
  const cosT = Math.cos((maxTurn * Math.PI) / 180);
  let count = 0;
  for (const f of fits) {
    if (!f || f.arc) continue;
    for (let k = 0; k + 1 < f.segs.length; k++) {
      const a = f.segs[k], b = f.segs[k + 1];
      if (a.t === b.t || a.el || b.el) continue;
      const px = k === 0 ? f.sx : f.segs[k - 1].x, py = k === 0 ? f.sy : f.segs[k - 1].y;
      if (a.t === 0) { // line, then curve: the curve's first handle
        const ux = a.x - px, uy = a.y - py, ul = Math.hypot(ux, uy), hx = b.x1 - a.x, hy = b.y1 - a.y, hl = Math.hypot(hx, hy);
        if (ul < 1e-6 || hl < 1e-6) continue;
        const c = (ux * hx + uy * hy) / (ul * hl), sh = Math.abs(ux * hy - uy * hx) / ul;
        if (c >= cosT && c < 0.99995 && sh <= maxShift) { b.x1 = a.x + (ux / ul) * hl; b.y1 = a.y + (uy / ul) * hl; delete b.q; count++; }
      } else { // curve, then line: the curve's last handle
        const ux = b.x - a.x, uy = b.y - a.y, ul = Math.hypot(ux, uy), hx = a.x - a.x2, hy = a.y - a.y2, hl = Math.hypot(hx, hy);
        if (ul < 1e-6 || hl < 1e-6) continue;
        const c = (ux * hx + uy * hy) / (ul * hl), sh = Math.abs(ux * hy - uy * hx) / ul;
        if (c >= cosT && c < 0.99995 && sh <= maxShift) { a.x2 = a.x - (ux / ul) * hl; a.y2 = a.y - (uy / ul) * hl; delete a.q; count++; }
      }
    }
  }
  return count;
}

/**
 * Straight, or the tail of a curve? Decided from the pixels themselves. The first fit calls a
 * stretch straight when its traced pixels keep within a tolerance of a ruler line, and a gentle
 * curve's last few pixels always do. The traced pixel sequence tells the two apart: along a true
 * straight edge the pixels step to either side of the ruler line evenly, so their mean offset
 * from it is nil; along the tail of a curve they all lie to one side, the side the curve bends
 * to. The rule, for a straight piece that a curve runs into at a shallow angle (between `minTurn`
 * and `maxTurn`: more than a tangent join, less than a corner): if the middle of the piece's
 * traced pixels lies off the ruler line by at least `bow`, to the same side as the neighbouring
 * curve bends, the piece is that curve's tail and is drawn as a curve that leaves the neighbour
 * smoothly and arrives in the direction the pixels have at its far end; otherwise it stays a
 * ruler-straight line and the joint stays a corner. `pixels(ci)` gives outline ci's traced
 * points [x0, y0, x1, y1, ...]. Returns the number of pieces turned into curves.
 */
export function curveTails(fits, pixels, { minTurn = 5, maxTurn = 30, maxLen = 60, bow = 0.3, tol = 1.5, base = 4.5, log = null } = {}) {
  const cosLo = Math.cos((minTurn * Math.PI) / 180), cosHi = Math.cos((maxTurn * Math.PI) / 180);
  let count = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || f.segs.length < 2) continue;
    let pts = null;
    const nearest = (x, y) => { let bi = 0, bd = Infinity; for (let i = 0; i < pts.length; i += 2) { const d = (pts[i] - x) ** 2 + (pts[i + 1] - y) ** 2; if (d < bd) { bd = d; bi = i; } } return bi; };
    for (let k = 0; k < f.segs.length; k++) {
      const g = f.segs[k];
      if (g.t !== 0) continue;
      const ax = k === 0 ? f.sx : f.segs[k - 1].x, ay = k === 0 ? f.sy : f.segs[k - 1].y, cx = g.x - ax, cy = g.y - ay, L = Math.hypot(cx, cy);
      if (L < 1e-6 || L > maxLen) continue;
      // the curve it leaves (before) or runs into (after), and the turn between them
      const prev = k > 0 && f.segs[k - 1].t === 1 ? f.segs[k - 1] : null, next = k + 1 < f.segs.length && f.segs[k + 1].t === 1 ? f.segs[k + 1] : null;
      let side = 0, tin = null, tout = null; // side the neighbour bends to; tangents to keep at the shared ends
      if (prev) {
        const px = k > 1 ? f.segs[k - 2].x : f.sx, py = k > 1 ? f.segs[k - 2].y : f.sy, hx = prev.x - prev.x2, hy = prev.y - prev.y2, hl = Math.hypot(hx, hy);
        if (hl > 1e-6) { const c = (hx * cx + hy * cy) / (hl * L); if (c < cosLo && c >= cosHi) { tin = [hx / hl, hy / hl]; side = Math.sign((prev.x - px) * (prev.y2 - py) - (prev.y - py) * (prev.x2 - px)); } }
      }
      if (next) {
        const hx = next.x1 - g.x, hy = next.y1 - g.y, hl = Math.hypot(hx, hy);
        if (hl > 1e-6) { const c = (hx * cx + hy * cy) / (hl * L); if (c < cosLo && c >= cosHi) { tout = [hx / hl, hy / hl]; if (!side) side = Math.sign((next.x - g.x) * (next.y1 - g.y) - (next.y - g.y) * (next.x1 - g.x)); } }
      }
      if (!tin && !tout) continue;
      if (!pts) { pts = pixels(ci); if (!pts || pts.length < 12) break; }
      const i0 = nearest(ax, ay), i1 = nearest(g.x, g.y);
      if (i1 - i0 < 12) continue;
      // mean signed offset of the middle half of the traced pixels from the ruler line
      let sum = 0, n = 0, worst = 0;
      for (let i = i0 + ((i1 - i0) >> 3 << 1); i <= i1 - ((i1 - i0) >> 3 << 1); i += 2) { sum += ((pts[i] - ax) * cy - (pts[i + 1] - ay) * cx) / L; n++; }
      const off = n ? sum / n : 0;
      // (cross of chord with offset: positive on one side; the neighbour's bend was measured the same way)
      const same = side !== 0 && Math.sign(-off) === side;
      if (log) log({ x: ax, y: ay, len: L, off, side, same, turned: Math.abs(off) >= bow && same });
      if (Math.abs(off) < bow || !same) continue;
      // the direction the pixels themselves have at an end that is not shared with a curve
      const dirAt = (i, fwd) => { let j = i, acc = 0; while (acc < base && (fwd ? j + 2 <= i1 : j - 2 >= i0)) { const q = fwd ? j + 2 : j - 2; acc += Math.hypot(pts[q] - pts[j], pts[q + 1] - pts[j + 1]); j = q; } const dx = fwd ? pts[j] - pts[i] : pts[i] - pts[j], dy = fwd ? pts[j + 1] - pts[i + 1] : pts[i + 1] - pts[j + 1], l = Math.hypot(dx, dy); return l > 1e-6 ? [dx / l, dy / l] : [cx / L, cy / L]; };
      const t0 = tin || dirAt(i0, true), t1 = tout || dirAt(i1, false), h = L / 3;
      const c = { t: 1, x1: ax + t0[0] * h, y1: ay + t0[1] * h, x2: g.x - t1[0] * h, y2: g.y - t1[1] * h, x: g.x, y: g.y };
      // the traced pixels must lie along that curve
      const poly = []; for (let u = 0; u <= 24; u++) { const t = u / 24, v = 1 - t; poly.push([v * v * v * ax + 3 * v * v * t * c.x1 + 3 * v * t * t * c.x2 + t * t * t * c.x, v * v * v * ay + 3 * v * v * t * c.y1 + 3 * v * t * t * c.y2 + t * t * t * c.y]); }
      for (let i = i0; i <= i1 && worst <= tol; i += 2) { let best = Infinity; for (let u = 0; u < 24; u++) { const [x0, y0] = poly[u], dx = poly[u + 1][0] - x0, dy = poly[u + 1][1] - y0, l2 = dx * dx + dy * dy, w = l2 > 0 ? Math.max(0, Math.min(1, ((pts[i] - x0) * dx + (pts[i + 1] - y0) * dy) / l2)) : 0, d = Math.hypot(pts[i] - x0 - w * dx, pts[i + 1] - y0 - w * dy); if (d < best) best = d; } if (best > worst) worst = best; }
      if (worst > tol) continue;
      f.segs[k] = c;
      count++;
    }
  }
  return count;
}

/**
 * Ruler-straight edges and crisp corners, by the same pixel rule read the other way. A curve at
 * least `minLen` long whose traced pixels step evenly to either side of the straight line between
 * its ends (the mean offset of each third of them under `bow`, none further off than `maxOff`)
 * was drawn with a ruler, and becomes that line. Then, where two straight pieces are joined by a
 * short curve (up to `cornerLen`) and their lines cross within `cornerOff` of it, the short curve
 * was a corner that blur rounded: both lines run on to the crossing point. A curve whose pixels
 * lie to one side keeps bending and is left alone, as are snapped arcs and ellipses.
 * Returns [lines made, corners made].
 */
export function straightEdges(fits, pixels, { minLen = 12, bow = 0.3, maxOff = 0.9, cornerLen = 9, cornerOff = 1.5, log = null } = {}) {
  let lines = 0, corners = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || !f.segs.length) continue;
    let pts = null;
    const nearest = (x, y) => { let bi = 0, bd = Infinity; for (let i = 0; i < pts.length; i += 2) { const d = (pts[i] - x) ** 2 + (pts[i + 1] - y) ** 2; if (d < bd) { bd = d; bi = i; } } return bi; };
    for (let k = 0; k < f.segs.length; k++) {
      const g = f.segs[k];
      if (g.t !== 1 || g.el) continue;
      const ax = k === 0 ? f.sx : f.segs[k - 1].x, ay = k === 0 ? f.sy : f.segs[k - 1].y, cx = g.x - ax, cy = g.y - ay, L = Math.hypot(cx, cy);
      if (L < minLen) continue;
      // the curve itself must already be nearly straight (its handles close to the chord)
      const h1 = Math.abs((g.x1 - ax) * cy - (g.y1 - ay) * cx) / L, h2 = Math.abs((g.x2 - ax) * cy - (g.y2 - ay) * cx) / L;
      if (h1 > 2 * maxOff || h2 > 2 * maxOff) continue;
      if (!pts) { pts = pixels(ci); if (!pts || pts.length < 12) break; }
      const i0 = nearest(ax, ay), i1 = nearest(g.x, g.y);
      if (i1 - i0 < 18) continue;
      const n = (i1 - i0) / 2 + 1, sum = [0, 0, 0], cnt = [0, 0, 0];
      let worst = 0;
      for (let i = i0, q = 0; i <= i1; i += 2, q++) { const d = ((pts[i] - ax) * cy - (pts[i + 1] - ay) * cx) / L, third = Math.min(2, Math.floor((3 * q) / n)); sum[third] += d; cnt[third]++; if (Math.abs(d) > worst) worst = Math.abs(d); }
      const m = sum.map((v, q) => (cnt[q] ? v / cnt[q] : 0));
      const straight = worst <= maxOff && Math.abs(m[0]) < bow && Math.abs(m[1]) < bow && Math.abs(m[2]) < bow;
      if (log) log({ x: ax, y: ay, len: L, worst, mid: m[1], straight });
      if (!straight) continue;
      f.segs[k] = { t: 0, x: g.x, y: g.y };
      lines++;
    }
    // corners: straight, short curve, straight
    for (let k = 1; k + 1 < f.segs.length; k++) {
      const a = f.segs[k - 1], c = f.segs[k], b = f.segs[k + 1];
      if (a.t !== 0 || b.t !== 0 || c.t !== 1 || c.el) continue;
      const ax = k > 1 ? f.segs[k - 2].x : f.sx, ay = k > 1 ? f.segs[k - 2].y : f.sy;
      if (Math.hypot(c.x - a.x, c.y - a.y) > cornerLen) continue;
      const ux = a.x - ax, uy = a.y - ay, vx = b.x - c.x, vy = b.y - c.y, den = ux * vy - uy * vx, lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
      if (lu < 1e-6 || lv < 1e-6 || Math.abs(den) < 0.17 * lu * lv) continue; // (nearly parallel: no corner to find)
      const s = ((c.x - ax) * vy - (c.y - ay) * vx) / den, X = [ax + s * ux, ay + s * uy];
      const mx = (a.x + c.x) / 2, my = (a.y + c.y) / 2;
      if (!(s > 0.5) || Math.hypot(X[0] - mx, X[1] - my) > cornerOff) continue;
      a.x = X[0]; a.y = X[1];
      f.segs.splice(k, 1);
      corners++; k--;
    }
  }
  return [lines, corners];
}

/**
 * Curve kinds read from the pixels. Each curved piece's traced pixels are tested, simplest kind
 * first. A circular arc: one circle fits the pixels within `tol`, the arc of that radius through
 * the piece's two ends sweeps at least `minSweep` degrees, and it leaves and arrives within
 * `tanTol` degrees of the directions the piece has now (so its joints with its neighbours stay as
 * smooth as they were). Such a piece becomes that arc exactly and is written as an arc. A piece
 * that is no arc is left to the quadratic test that follows (one-sided curves) and otherwise
 * stays a cubic; straight pieces and corners are decided before this (see curveTails and
 * straightEdges). `pixels(ci)` gives outline ci's traced points. Returns the number of arcs made.
 */
export function classifyCurves(fits, pixels, { tol = 0.75, minSweep = 20, maxSweep = 170, maxR = 3000, minLen = 9, tanTol = 6, log = null } = {}) {
  const cosT = Math.cos((tanTol * Math.PI) / 180);
  let arcs = 0;
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || f.arc || !f.segs.length) continue;
    let pts = null;
    const nearest = (x, y) => { let bi = 0, bd = Infinity; for (let i = 0; i < pts.length; i += 2) { const d = (pts[i] - x) ** 2 + (pts[i + 1] - y) ** 2; if (d < bd) { bd = d; bi = i; } } return bi; };
    for (let k = 0; k < f.segs.length; k++) {
      const g = f.segs[k];
      if (g.t !== 1 || g.el) continue;
      const ax = k === 0 ? f.sx : f.segs[k - 1].x, ay = k === 0 ? f.sy : f.segs[k - 1].y, bx = g.x - ax, by = g.y - ay, L = Math.hypot(bx, by);
      if (L < minLen) continue;
      if (!pts) { pts = pixels(ci); if (!pts || pts.length < 16) break; }
      const i0 = nearest(ax, ay), i1 = nearest(g.x, g.y), n = (i1 - i0) / 2 + 1;
      if (n < 8) continue;
      // least-squares circle through the traced pixels (about the piece's start, for precision)
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
      for (let i = i0; i <= i1; i += 2) { const x = pts[i] - ax, y = pts[i + 1] - ay, z = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z; }
      const a11 = sxx - (sx * sx) / n, a12 = sxy - (sx * sy) / n, a22 = syy - (sy * sy) / n, b1 = 0.5 * (sxz - (sx * sz) / n), b2 = 0.5 * (syz - (sy * sz) / n), det = a11 * a22 - a12 * a12;
      if (Math.abs(det) < 1e-9) continue;
      const ux = (b1 * a22 - b2 * a12) / det, uy = (a11 * b2 - a12 * b1) / det, R = Math.sqrt(Math.max(0, (sz - 2 * ux * sx - 2 * uy * sy) / n + ux * ux + uy * uy));
      if (!(R > 0.51 * L) || R > maxR) continue;
      // the arc of that radius through the two ends, on the side the fitted centre lies
      const side = Math.sign(bx * uy - by * ux) || 1, hh = Math.sqrt(R * R - (L * L) / 4), cx = bx / 2 - (side * by * hh) / L, cy = by / 2 + (side * bx * hh) / L;
      const a0 = Math.atan2(-cy, -cx), a1 = Math.atan2(by - cy, bx - cx);
      let d = a1 - a0; while (d > Math.PI) d -= 2 * Math.PI; while (d <= -Math.PI) d += 2 * Math.PI;
      const sweep = (Math.abs(d) * 180) / Math.PI;
      if (sweep < minSweep || sweep > maxSweep) continue;
      // (the traced pixels are a staircase that sits up to a third of a pixel off any smooth curve, so
      // the test is on their root-mean-square distance from the arc, with a looser limit on the worst one)
      let worst = 0, sq = 0;
      for (let i = i0; i <= i1; i += 2) { const e = Math.abs(Math.hypot(pts[i] - ax - cx, pts[i + 1] - ay - cy) - R); sq += e * e; if (e > worst) worst = e; }
      const rms = Math.sqrt(sq / n);
      const sg = Math.sign(d), t0 = [-sg * Math.sin(a0), sg * Math.cos(a0)], t1 = [-sg * Math.sin(a1), sg * Math.cos(a1)];
      const h0x = g.x1 - ax, h0y = g.y1 - ay, l0 = Math.hypot(h0x, h0y), h1x = g.x - g.x2, h1y = g.y - g.y2, l1 = Math.hypot(h1x, h1y);
      const smooth = l0 > 1e-6 && l1 > 1e-6 && (t0[0] * h0x + t0[1] * h0y) / l0 >= cosT && (t1[0] * h1x + t1[1] * h1y) / l1 >= cosT;
      if (log) log({ x: ax, y: ay, R, sweep, worst: rms, arc: rms <= tol && worst <= 3 * tol && smooth });
      if (rms > tol || worst > 3 * tol || !smooth) continue;
      const pieces = Math.abs(d) > Math.PI / 2 ? 2 : 1, step = d / pieces, kk = (4 / 3) * Math.tan(step / 4), out = [];
      for (let q = 0; q < pieces; q++) {
        const u0 = a0 + q * step, u1 = u0 + step, c0 = Math.cos(u0), s0 = Math.sin(u0), c1 = Math.cos(u1), s1 = Math.sin(u1), last = q === pieces - 1;
        out.push({ t: 1, x1: ax + cx + R * (c0 - kk * s0), y1: ay + cy + R * (s0 + kk * c0), x2: ax + cx + R * (c1 + kk * s1), y2: ay + cy + R * (s1 - kk * c1), x: last ? g.x : ax + cx + R * c1, y: last ? g.y : ay + cy + R * s1, el: { rx: R, ry: R, rot: 0, sweep: d > 0 ? 1 : 0 } });
      }
      f.segs.splice(k, 1, ...out);
      k += out.length - 1; arcs++;
    }
  }
  return arcs;
}

/**
 * Outlines never cross. Every outline is fitted on its own, so a step that moves one (a tip
 * carried on to where its two sides meet, a point moved by the fit by rendering) cannot see the
 * outline next to it: the point of a shape that lies against another outline can end up beyond
 * that outline, and shows as a nub on the color behind it. In the traced pixels no two outlines
 * cross, so where two fitted ones cross each other twice, the stretch between the crossings is
 * where one of them ran over. The one that strays further from the straight line between the two
 * crossings is the one that overran (a snapped circle never is); its stretch takes the other's
 * course, so the shape ends exactly at the outline, cut by it, as a shape lying under an outline
 * is. Only short stretches (`maxArc`) that run over by at least `minBy` (and no more than
 * `maxBy`: no step moves a point further), away from the ends of both outlines, only pairs that
 * cross exactly twice, and never two outlines between the same two colors (`colors(ci)` gives
 * an outline's two colors): there the overlap is of two shapes of one color and cannot be seen. Runs last, after everything that moves a point. Returns stretches redrawn.
 */
export function trimOverruns(fits, { maxArc = 18, minBy = 0.15, maxBy = 4.5, endGuard = 0.05, rounds = 2, colors = null, log = null } = {}) {
  let count = 0;
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const startOf = (f, j) => (j === 0 ? [f.sx, f.sy] : [f.segs[j - 1].x, f.segs[j - 1].y]);
  // the part of segment g (starting at p0) from parameter t0 to t1, as a segment of its own
  const part = (p0, g, t0, t1) => {
    if (g.t === 0) { const e = lerp(p0, [g.x, g.y], t1); return { t: 0, x: e[0], y: e[1] }; }
    const at = (t) => { const p1 = [g.x1, g.y1], p2 = [g.x2, g.y2], p3 = [g.x, g.y], a = lerp(p0, p1, t), b = lerp(p1, p2, t), c = lerp(p2, p3, t), d = lerp(a, b, t), e = lerp(b, c, t); return { a, c, d, e, q: lerp(d, e, t) }; };
    // cut off the head at t0, then the tail at t1 (re-expressed on what is left)
    let q0 = p0, c1 = [g.x1, g.y1], c2 = [g.x2, g.y2];
    const q3 = [g.x, g.y];
    if (t0 > 0) { const s = at(t0); q0 = s.q; c1 = s.e; c2 = s.c; }
    const u = t0 >= 1 ? 1 : (t1 - t0) / (1 - t0);
    const a = lerp(q0, c1, u), b = lerp(c1, c2, u), c = lerp(c2, q3, u), d = lerp(a, b, u), e = lerp(b, c, u), q = lerp(d, e, u);
    void e;
    return { t: 1, x1: a[0], y1: a[1], x2: d[0], y2: d[1], x: q[0], y: q[1] };
  };
  // the stretch of f from position pa to pb (segment index + parameter, pa < pb), as segments
  const stretch = (f, pa, pb) => {
    const out = [], ja = Math.min(f.segs.length - 1, Math.floor(pa)), jb = Math.min(f.segs.length - 1, Math.floor(pb));
    for (let j = ja; j <= jb; j++) {
      const t0 = j === ja ? pa - ja : 0, t1 = j === jb ? pb - jb : 1;
      if (t1 - t0 < 1e-9) continue;
      out.push(t0 <= 0 && t1 >= 1 ? { t: f.segs[j].t, x1: f.segs[j].x1, y1: f.segs[j].y1, x2: f.segs[j].x2, y2: f.segs[j].y2, x: f.segs[j].x, y: f.segs[j].y } : part(startOf(f, j), f.segs[j], t0, t1));
    }
    return out;
  };
  const pointAt = (f, p) => { const j = Math.min(f.segs.length - 1, Math.floor(p)), g = part(startOf(f, j), f.segs[j], 0, Math.min(1, p - j)); return [g.x, g.y]; };
  // the same segments run the other way; `from` is where the forward run started
  const reversed = (segs, from) => {
    const out = [];
    for (let i = segs.length - 1; i >= 0; i--) {
      const g = segs[i], e = i > 0 ? [segs[i - 1].x, segs[i - 1].y] : from;
      out.push(g.t === 0 ? { t: 0, x: e[0], y: e[1] } : { t: 1, x1: g.x2, y1: g.y2, x2: g.x1, y2: g.y1, x: e[0], y: e[1] });
    }
    return out;
  };
  const polyOf = (from, segs) => { const out = [from[0], from[1]]; let px = from[0], py = from[1]; for (const g of segs) { const p = segPoly({ sx: px, sy: py, segs: [g] }, 0); for (let i = 2; i < p.length; i++) out.push(p[i]); px = g.x; py = g.y; } return out; };
  const bulge = (p) => { const ax = p[0], ay = p[1], bx = p[p.length - 2] - ax, by = p[p.length - 1] - ay, l = Math.hypot(bx, by); let m = 0; for (let i = 2; i < p.length - 2; i += 2) { const d = l < 1e-9 ? Math.hypot(p[i] - ax, p[i + 1] - ay) : Math.abs((p[i] - ax) * by - (p[i + 1] - ay) * bx) / l; if (d > m) m = d; } return m; };
  for (let round = 0; round < rounds; round++) {
    // every outline as short straight edges, each knowing its place along the outline
    const E = [], cell = 8, grid = new Map(), closed = new Uint8Array(fits.length);
    for (let ci = 0; ci < fits.length; ci++) {
      const f = fits[ci];
      if (!f || !f.segs.length) continue;
      const last = f.segs[f.segs.length - 1];
      closed[ci] = Math.hypot(last.x - f.sx, last.y - f.sy) < 1e-6 ? 1 : 0;
      for (let j = 0; j < f.segs.length; j++) {
        const p = segPoly(f, j), m = p.length / 2 - 1;
        for (let q = 0; q < m; q++) {
          const id = E.length / 7;
          E.push(p[2 * q], p[2 * q + 1], p[2 * q + 2], p[2 * q + 3], ci, j + q / m, j + (q + 1) / m);
          const x0 = Math.floor(Math.min(p[2 * q], p[2 * q + 2]) / cell), x1 = Math.floor(Math.max(p[2 * q], p[2 * q + 2]) / cell), y0 = Math.floor(Math.min(p[2 * q + 1], p[2 * q + 3]) / cell), y1 = Math.floor(Math.max(p[2 * q + 1], p[2 * q + 3]) / cell);
          for (let gy = y0; gy <= y1; gy++) for (let gx = x0; gx <= x1; gx++) { const k = gy * 65536 + gx; let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push(id); }
        }
      }
    }
    const nearEnd = (ci, x, y) => { const f = fits[ci], l = f.segs[f.segs.length - 1]; return Math.hypot(x - f.sx, y - f.sy) < endGuard || Math.hypot(x - l.x, y - l.y) < endGuard; };
    const pairs = new Map(), done = new Set();
    for (const list of grid.values()) for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
      const ea = list[a] * 7, eb = list[b] * 7, ca = E[ea + 4], cb = E[eb + 4];
      if (ca === cb) continue;
      const key = list[a] < list[b] ? list[a] * 4194304 + list[b] : list[b] * 4194304 + list[a];
      if (done.has(key)) continue;
      const ax = E[ea], ay = E[ea + 1], bx = E[ea + 2] - ax, by = E[ea + 3] - ay, cx = E[eb], cy = E[eb + 1], dx = E[eb + 2] - cx, dy = E[eb + 3] - cy, den = bx * dy - by * dx;
      if (Math.abs(den) < 1e-12) continue;
      const t = ((cx - ax) * dy - (cy - ay) * dx) / den, u = ((cx - ax) * by - (cy - ay) * bx) / den;
      if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
      done.add(key);
      const x = ax + bx * t, y = ay + by * t;
      if (nearEnd(ca, x, y) || nearEnd(cb, x, y)) continue; // where outlines meet they share a point; that is no crossing
      const lo = Math.min(ca, cb), hi = Math.max(ca, cb), pk = lo * 65536 + hi;
      const pa = E[ea + 5] + (E[ea + 6] - E[ea + 5]) * t, pb = E[eb + 5] + (E[eb + 6] - E[eb + 5]) * u;
      let l = pairs.get(pk); if (!l) pairs.set(pk, (l = []));
      l.push(ca === lo ? [pa, pb, x, y] : [pb, pa, x, y]);
    }
    const dirty = new Set();
    let did = 0;
    for (const [pk, xs] of pairs) {
      if (xs.length !== 2) continue;
      const lo = Math.floor(pk / 65536), hi = pk - lo * 65536;
      if (dirty.has(lo) || dirty.has(hi)) continue;
      // Two outlines between the same two colors: what overlaps there is two shapes of one color,
      // which cannot be seen (and pulling them apart can open a gap that the overlap was hiding).
      if (colors) { const ka = colors(lo), kb = colors(hi); if (ka && kb && ((ka[0] === kb[0] && ka[1] === kb[1]) || (ka[0] === kb[1] && ka[1] === kb[0]))) continue; }
      // the stretch between the two crossings on each outline: the direct one, or on a closed
      // outline the one through its start if that is shorter
      const arcOf = (ci, p1, p2) => {
        const f = fits[ci], a = Math.min(p1, p2), b = Math.max(p1, p2), n = f.segs.length;
        const inner = stretch(f, a, b), from = pointAt(f, a), to = pointAt(f, b);
        const li = polyLen(polyOf(from, inner));
        if (closed[ci]) {
          const outer = [...stretch(f, b, n), ...stretch(f, 0, a)], lo2 = polyLen(polyOf(to, outer));
          if (lo2 < li) return { segs: outer, from: to, to: from, len: lo2, wrap: true, a, b };
        }
        return { segs: inner, from, to, len: li, wrap: false, a, b };
      };
      const A = arcOf(lo, xs[0][0], xs[1][0]), B = arcOf(hi, xs[0][1], xs[1][1]);
      if (A.len > maxArc || B.len > maxArc || A.len < 1e-6 || B.len < 1e-6) continue;
      const fa = fits[lo], fb = fits[hi];
      if (fa.arc && fb.arc) continue;
      const ba = bulge(polyOf(A.from, A.segs)), bb = bulge(polyOf(B.from, B.segs));
      // which one overran: the one that strays further from the line between the crossings
      const aOver = fa.arc ? false : fb.arc ? true : ba >= bb;
      if ((aOver ? ba : bb) < minBy || (aOver ? ba : bb) > maxBy) continue; // too little to see; or more than any step moves a point
      const [fo, O, K] = aOver ? [fa, A, B] : [fb, B, A];
      // the other's course, run in the overrunning outline's direction (matched by end points)
      const same = Math.hypot(O.from[0] - K.from[0], O.from[1] - K.from[1]) + Math.hypot(O.to[0] - K.to[0], O.to[1] - K.to[1]) <= Math.hypot(O.from[0] - K.to[0], O.from[1] - K.to[1]) + Math.hypot(O.to[0] - K.from[0], O.to[1] - K.from[1]);
      const course = (same ? K.segs.map((g) => ({ ...g })) : reversed(K.segs, K.from));
      if (!course.length) continue;
      course[course.length - 1].x = O.to[0]; course[course.length - 1].y = O.to[1];
      const n = fo.segs.length;
      if (O.wrap) { // the stretch runs through the outline's start: the outline now starts where the stretch ended
        const keep = stretch(fo, O.a, O.b);
        fo.sx = O.to[0]; fo.sy = O.to[1];
        fo.segs = [...keep, ...course];
        const l = fo.segs[fo.segs.length - 1]; l.x = fo.sx; l.y = fo.sy;
      } else fo.segs = [...stretch(fo, 0, O.a), ...course, ...stretch(fo, O.b, n)];
      dirty.add(lo); dirty.add(hi);
      count++; did++;
      if (log) log({ x: (xs[0][2] + xs[1][2]) / 2, y: (xs[0][3] + xs[1][3]) / 2, over: aOver ? lo : hi, other: aOver ? hi : lo, len: O.len, by: aOver ? ba : bb, otherBy: aOver ? bb : ba });
    }
    if (!did) break;
  }
  return count;
}

/**
 * Band ends that stand off their outline. Where a thin band along an outline (a highlight along
 * the edge of a shape) thins to less than a pixel, the mixed pixels between it and the shape
 * beyond can take the color of the shape on the band's other side. The band's last pixels are
 * then traced standing a hairline off the outline: its inner edge runs on past the meeting
 * point, folds back at a tip and returns to the meeting point along that hairline. Drawn, the
 * band lies against the outline to its end. So at a meeting point of three outlines where two
 * pass straight through (within `straight` degrees) and the third leaves beside one of the two
 * (within `beside` degrees), comes to a tip within `maxSide` (it folds back there by more than
 * `fold` degrees), has stayed within `maxGap` of that outline all the way, and past the tip runs
 * back beside the other of the two (within `maxWidth` of it, `mid` further on: a band, not the
 * corner of a shape), the hairline is closed. The meeting point moves along the outline to the
 * point nearest the tip; the outline on the band's side takes over the stretch between, drawn as
 * one curve with the first part of the piece it leads into (nothing is moved if one curve cannot
 * follow both within `maxOff`: a joint there would show as a bend); and the third outline ends
 * in the short cut from its tip to the new meeting point, which the band-end and wedge steps
 * then thin out. `done` collects the ends moved ('<outline>:s' or ':e'). Lengths in working
 * pixels. Returns the number of meeting points moved.
 */
export function dockEnds(fits, { straight = 30, beside = 45, fold = 135, maxSide = 12, maxGap = 3, near = 3, mid = 7.5, maxWidth = 4.5, maxOff = 0.9, taper = 1.5, slant = 6, curve = true, shoulder = 2.25, maxDev = 2.7, minGap = 0.75, done = null, log = null } = {}) {
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const P0 = (f, k) => (k === 0 ? [f.sx, f.sy] : [f.segs[k - 1].x, f.segs[k - 1].y]);
  const tanStart = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x1 - px, g.y1 - py) || unit(g.x2 - px, g.y2 - py))) || unit(g.x - px, g.y - py); };
  const tanEnd = (f, k) => { const [px, py] = P0(f, k), g = f.segs[k]; return (g.t === 1 && (unit(g.x - g.x2, g.y - g.y2) || unit(g.x - g.x1, g.y - g.y1))) || unit(g.x - px, g.y - py); };
  const lenOf = (f, k) => { const p = segPoly(f, k); let l = 0; for (let u = 2; u < p.length; u += 2) l += Math.hypot(p[u] - p[u - 2], p[u + 1] - p[u - 1]); return l; };
  // the point of f nearest to (x, y) within the first `reach` of its length: { sj, t, x, y, d, arc }
  const nearest = (f, x, y, reach) => {
    let best = null, arc = 0;
    for (let sj = 0; sj < f.segs.length && arc < reach; sj++) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m; q++) {
        const ax = p[2 * q], ay = p[2 * q + 1], dx = p[2 * q + 2] - ax, dy = p[2 * q + 3] - ay, l2 = dx * dx + dy * dy, l = Math.sqrt(l2);
        const u = l2 > 1e-12 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0, cx = ax + dx * u, cy = ay + dy * u, d = Math.hypot(x - cx, y - cy);
        if (!best || d < best.d) best = { sj, t: (q + u) / m, x: cx, y: cy, d, arc: arc + l * u };
        arc += l;
      }
    }
    return best;
  };
  const walk = (f, dist) => { let left = dist; for (let sj = 0; sj < f.segs.length; sj++) { const p = segPoly(f, sj), m = p.length / 2 - 1; for (let q = 0; q < m; q++) { const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], l = Math.hypot(dx, dy); if (l >= left && l > 1e-9) return [p[2 * q] + (dx * left) / l, p[2 * q + 1] + (dy * left) / l]; left -= l; } } return null; };
  const ends = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6) continue;
    for (const [x, y, atStart] of [[f.sx, f.sy, true], [e.x, e.y, false]]) { const k = Math.round(x * 16) + ':' + Math.round(y * 16); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push({ ci, atStart, x, y }); }
  }
  const cosStraight = Math.cos((straight * Math.PI) / 180), cosBeside = Math.cos((beside * Math.PI) / 180), cosFold = Math.cos((fold * Math.PI) / 180);
  let count = 0;
  for (const list of ends.values()) {
    if (list.length !== 3 || list.some((e) => fits[e.ci].arc)) continue;
    // (an outline changed at its other end no longer starts where the list says)
    if (list.some((e) => { const f = fits[e.ci], g = f.segs[f.segs.length - 1]; return Math.hypot((e.atStart ? f.sx : g.x) - e.x, (e.atStart ? f.sy : g.y) - e.y) > 1e-6; })) continue;
    const J = [list[0].x, list[0].y];
    const view = list.map((e) => (e.atStart ? fits[e.ci] : reversedFit(fits[e.ci])));
    for (let k = 0; k < 3; k++) {
      const fk = view[k], a = (k + 1) % 3, b = (k + 2) % 3;
      // the other two pass straight through
      const da = walk(view[a], mid), db = walk(view[b], mid);
      if (!da || !db) continue;
      const ua = unit(da[0] - J[0], da[1] - J[1]), ub = unit(db[0] - J[0], db[1] - J[1]);
      if (!ua || !ub || ua[0] * ub[0] + ua[1] * ub[1] > -cosStraight) continue;
      // the third comes to a tip within `maxSide`: the first joint where it folds back
      let j = -1, side = 0;
      for (let q = 0; q + 1 < fk.segs.length; q++) {
        side += lenOf(fk, q);
        if (side > maxSide) break;
        // (the fold is read over `near` on either side of the joint: at the very tip of a thin
        // band the curve handles point every way)
        const tp = [fk.segs[q].x, fk.segs[q].y], pb = side > near ? walk(fk, side - near) : J, pa = walk(fk, side + near);
        const p = pb && unit(tp[0] - pb[0], tp[1] - pb[1]), n = pa && unit(pa[0] - tp[0], pa[1] - tp[1]);
        if (p && n && p[0] * n[0] + p[1] * n[1] <= cosFold) { j = q; break; }
      }
      if (j < 0) continue;
      const T = [fk.segs[j].x, fk.segs[j].y], dT = unit(T[0] - J[0], T[1] - J[1]);
      if (!dT) continue;
      // the outline it has run beside, and how far off it
      const o = dT[0] * ua[0] + dT[1] * ua[1] >= dT[0] * ub[0] + dT[1] * ub[1] ? a : b, m = o === a ? b : a, fo = view[o], uo = o === a ? ua : ub;
      const no = walk(fo, near), un = no && unit(no[0] - J[0], no[1] - J[1]);
      if (!un || dT[0] * un[0] + dT[1] * un[1] < cosBeside) continue;
      // a band: past its tip the third runs back beside the other of the two, no further than `maxWidth` from it
      // (beside either of them: after a long overshoot it is still beside the stretch it ran past)
      const Q = walk(fk, side + mid), wm = Q && nearest(view[m], Q[0], Q[1], 4 * maxSide), wo = Q && nearest(fo, Q[0], Q[1], 4 * maxSide), wq = wm && wo ? (wm.d <= wo.d ? wm : wo) : wm || wo;
      if (!wq || wq.d > maxWidth) { if (log) log({ x: J[0], y: J[1], tx: T[0], ty: T[1], gap: 0, left: 'not a band along the outline' }); continue; }
      let gap = 0;
      for (let q = 0; q <= j; q++) { const p = segPoly(fk, q); for (let u = 0; u < p.length; u += 2) { const c = nearest(fo, p[u], p[u + 1], 2 * maxSide); if (c && c.d > gap) gap = c.d; } }
      const X = nearest(fo, T[0], T[1], 2 * maxSide);
      if (!X || gap > maxGap || gap < minGap || X.d < 1e-3 || X.arc < 1e-3) { if (log && X) log({ x: J[0], y: J[1], tx: T[0], ty: T[1], gap, left: gap > maxGap ? 'too far off the outline' : 'nothing to close' }); continue; }
      // the outline is divided at the new meeting point
      const sj = X.sj, t = Math.max(0.02, Math.min(0.98, X.t)), parts = segParts(fo, sj, t), M = parts[2];
      const stretch = reversedFit({ sx: J[0], sy: J[1], segs: [...fo.segs.slice(0, sj).map((g) => ({ ...g })), parts[0]] });
      const nv = [];
      // (of the piece the stretch leads into, only a first part a few times as long as the
      // stretch is drawn again with it; the rest keeps its shape)
      const fm = { sx: view[m].sx, sy: view[m].sy, segs: view[m].segs.map((g) => ({ ...g })) };
      { const want = Math.max(3 * X.arc, 2 * maxSide), pp = segPoly(fm, 0), mm = pp.length / 2 - 1; let acc = 0, tt = -1;
        for (let q = 0; q < mm && tt < 0; q++) { const l = Math.hypot(pp[2 * q + 2] - pp[2 * q], pp[2 * q + 3] - pp[2 * q + 1]); if (acc + l >= want && l > 1e-9) tt = (q + (want - acc) / l) / mm; acc += l; }
        if (tt > 0.02 && tt < 0.8) { const two = segParts(fm, 0, tt); fm.segs.splice(0, 1, two[0], two[1]); } }
      nv[m] = { sx: M[0], sy: M[1], segs: [...stretch.segs, ...fm.segs] };
      // The stretch and the piece it now leads into are drawn as one curve: the two were fitted
      // apart, each to its own pair of colors, and a joint between them would show as a bend in
      // the outline. Where one curve cannot follow both within `maxOff`, nothing is moved.
      { const q = stretch.segs.length - 1, f2 = { sx: M[0], sy: M[1], segs: [...nv[m].segs.slice(0, q + 2)] }, tA = tanStart(f2, 0), tB = tanEnd(f2, q + 1), pts = [];
        // (points evenly spaced along the two, so that neither counts for more than its length)
        { const flat = []; for (let u = 0; u < f2.segs.length; u++) { const pp = segPoly(f2, u); for (let v = u ? 2 : 0; v < pp.length; v += 2) flat.push(pp[v], pp[v + 1]); }
          let acc = 0, next = 0; pts.push([flat[0], flat[1]]);
          for (let v = 2; v < flat.length; v += 2) { const ax = flat[v - 2], ay = flat[v - 1], dx = flat[v] - ax, dy = flat[v + 1] - ay, l = Math.hypot(dx, dy); while (next + 1.5 <= acc + l) { next += 1.5; pts.push([ax + (dx * (next - acc)) / l, ay + (dy * (next - acc)) / l]); } acc += l; }
          pts.push([flat[flat.length - 2], flat[flat.length - 1]]); }
        const c = tA && tB && pts.length >= 4 ? oneCurve(pts, tA, tB) : null;
        if (!c || c.err > maxOff) { if (log) log({ x: J[0], y: J[1], tx: T[0], ty: T[1], gap, left: 'the outline cannot take the stretch over as one curve (off by ' + (c ? c.err.toFixed(2) : '?') + ')' }); continue; }
        nv[m].segs.splice(0, q + 2, c.seg); }
      nv[o] = { sx: M[0], sy: M[1], segs: [parts[1], ...fo.segs.slice(sj + 1).map((g) => ({ ...g }))] };
      // The band's inner edge runs to the new meeting point in one curve from a little way back:
      // `taper` times the length of the stretch it had run past the old one, and at least `slant`
      // times as far as it stood off the outline. The curve leaves the edge in the edge's own
      // direction there and bends one way only, so the band thins out evenly: no joint where it
      // begins, none at the old tip. Where a wide band turns into a thin tail, the edge still
      // bulges toward the tail further back, and a curve that began before the bulge would wave.
      // So the curve begins as far back as it can (up to 1 + `shoulder` times that length) while
      // it stays within `maxDev` of the edge as it was traced. (Where the outline is too short for any of this,
      // it ends in the short cut from its tip.)
      { const cum = []; { let acc = 0; for (let q = 0; q < fk.segs.length; q++) { acc += lenOf(fk, q); cum.push(acc); } }
        const base = Math.max(taper * side, slant * gap);
        const old = []; // the edge as traced, from the tip on
        for (let q = j + 1; q < fk.segs.length && (q === j + 1 || cum[q - 1] <= side + (2 + shoulder) * base); q++) { const pp = segPoly(fk, q); for (let u = 0; u < pp.length; u += 2) old.push(pp[u], pp[u + 1]); }
        const build = (want) => {
          let left = want, at = null;
          for (let q = 0; q < fk.segs.length && !at; q++) { const pp = segPoly(fk, q), mm = pp.length / 2 - 1; for (let u = 0; u < mm; u++) { const dx = pp[2 * u + 2] - pp[2 * u], dy = pp[2 * u + 3] - pp[2 * u + 1], l = Math.hypot(dx, dy); if (l >= left && l > 1e-9) { at = { sj: q, t: (u + left / l) / mm }; break; } left -= l; } }
          if (!at || at.sj <= j) return null;
          let K, tail;
          if (at.t >= 0.98) { if (at.sj + 1 >= fk.segs.length) return null; K = [fk.segs[at.sj].x, fk.segs[at.sj].y]; tail = fk.segs.slice(at.sj + 1).map((g) => ({ ...g })); }
          else if (at.t <= 0.02) { if (at.sj <= j + 1) return null; K = [fk.segs[at.sj - 1].x, fk.segs[at.sj - 1].y]; tail = fk.segs.slice(at.sj).map((g) => ({ ...g })); }
          else { const [, rest, Kp] = segParts(fk, at.sj, at.t); K = Kp; tail = [rest, ...fk.segs.slice(at.sj + 1).map((g) => ({ ...g }))]; }
          const tk = tanStart({ sx: K[0], sy: K[1], segs: tail }, 0), span = Math.hypot(K[0] - M[0], K[1] - M[1]);
          // (the control point lies back along the edge's direction at K, on the meeting point's side)
          const C = tk && [K[0] - tk[0] * span * 0.5, K[1] - tk[1] * span * 0.5];
          const seg = curve && C && (M[0] - K[0]) * -tk[0] + (M[1] - K[1]) * -tk[1] > 0.5 * span
            ? { t: 1, x1: M[0] + (2 / 3) * (C[0] - M[0]), y1: M[1] + (2 / 3) * (C[1] - M[1]), x2: K[0] + (2 / 3) * (C[0] - K[0]), y2: K[1] + (2 / 3) * (C[1] - K[1]), x: K[0], y: K[1] }
            : { t: 0, x: K[0], y: K[1] };
          // how far the new end strays from the edge as traced
          let dev = 0;
          const np = segPoly({ sx: M[0], sy: M[1], segs: [seg] }, 0);
          for (let u = 2; u + 2 < np.length; u += 2) { let best = Infinity; for (let v = 0; v + 3 < old.length; v += 2) { const ax = old[v], ay = old[v + 1], dx = old[v + 2] - ax, dy = old[v + 3] - ay, l2 = dx * dx + dy * dy, w = l2 > 1e-12 ? Math.max(0, Math.min(1, ((np[u] - ax) * dx + (np[u + 1] - ay) * dy) / l2)) : 0, d = Math.hypot(np[u] - ax - dx * w, np[u + 1] - ay - dy * w); if (d < best) best = d; } const dm = Math.hypot(np[u] - M[0], np[u + 1] - M[1]); if (Math.min(best, dm) > dev) dev = Math.min(best, dm); }
          return { segs: [seg, ...tail], dev };
        };
        let made = null;
        if (taper > 0) {
          // the longest of a few lengths that keeps to the traced edge
          made = build(side + base);
          if (shoulder > 0) for (let f = 1 + shoulder / 3; made && f <= 1 + shoulder + 1e-9; f += shoulder / 3) { const longer = build(side + f * base); if (!longer) break; if (longer.dev <= maxDev) { made = longer; if (log) log({ x: J[0], y: J[1], tx: T[0], ty: T[1], gap, left: 'the taper starts ' + ((f * base) / 3).toFixed(1) + ' px back from the tip (strays ' + (longer.dev / 3).toFixed(2) + ' px from the traced edge)' }); } }
        }
        nv[k] = { sx: M[0], sy: M[1], segs: made ? made.segs : [{ t: 0, x: T[0], y: T[1] }, ...fk.segs.slice(j + 1).map((g) => ({ ...g }))] }; }
      for (const i of [m, o, k]) { const out = list[i].atStart ? nv[i] : reversedFit(nv[i]), f = fits[list[i].ci]; f.sx = out.sx; f.sy = out.sy; f.segs = out.segs; }
      if (done) done.add(list[k].ci + (list[k].atStart ? ':s' : ':e'));
      count++;
      if (log) log({ x: J[0], y: J[1], tx: T[0], ty: T[1], gap, mx: M[0], my: M[1], along: X.arc });
      break;
    }
  }
  return count;
}

/**
 * Rims end in a point. A thin band that lies along an outline (a highlight along the edge of a
 * shape) or a narrow wedge between two shapes ends where its inner edge runs into that outline.
 * Thinner than a pixel there, its end is traced as a blunt cap: the inner edge turns sharply and
 * crosses to the outline in a short cut, leaving a step where the band stops. Drawn, such a band
 * thins out until its inner edge joins the outline. So at a meeting point of three outlines where
 * two of them pass straight through (within `straight` degrees: the outline the band lies along)
 * and the third is the inner edge of a thin band beside one of the two (a little way back it
 * runs their way, within `along` degrees, and no further than `maxWidth` from them, there and
 * further back: a band about as wide all along, not the side of a shape) but arrives
 * at the meeting point across them (more than `blunt` degrees off), the third is drawn again
 * over its last stretch (three times the band's width, at least `mid`, at most `maxBack`): one
 * curve that leaves the inner edge in its own direction and joins the outline in the outline's.
 * The meeting point does not move, and nothing is changed if the new curve would cross the
 * outline, or if the picture shows the band at more than `maxShown` of full strength where the
 * cap is (`shown(ci, x, y, ix, iy)`: that band was drawn with a blunt end). Lengths in working pixels. Returns the number of ends redrawn.
 */
export function taperCaps(fits, { straight = 30, along = 12, blunt = 30, near = 3, mid = 7.5, far = 13.5, maxWidth = 4.5, maxBack = 18, shown = null, maxShown = 0.6, log = null } = {}) {
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const rev = (f) => {
    const segs = [], n = f.segs.length;
    for (let i = n - 1; i >= 0; i--) { const g = f.segs[i], px = i > 0 ? f.segs[i - 1].x : f.sx, py = i > 0 ? f.segs[i - 1].y : f.sy; segs.push(g.t === 0 ? { t: 0, x: px, y: py } : { t: 1, x1: g.x2, y1: g.y2, x2: g.x1, y2: g.y1, x: px, y: py }); }
    const e = f.segs[n - 1];
    return { sx: e.x, sy: e.y, segs };
  };
  // the point at arc distance `dist` from the start of f, with the direction of travel there
  const walk = (f, dist) => {
    let left = dist;
    for (let sj = 0; sj < f.segs.length; sj++) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m; q++) {
        const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], l = Math.hypot(dx, dy);
        if (l >= left && l > 1e-9) { const u = left / l; return { sj, t: (q + u) / m, x: p[2 * q] + dx * u, y: p[2 * q + 1] + dy * u, ux: dx / l, uy: dy / l }; }
        left -= l;
      }
    }
    return null;
  };
  const tail = (f, sj, t) => { // segment sj of f from parameter t to its end
    const g = f.segs[sj], p0 = sj === 0 ? [f.sx, f.sy] : [f.segs[sj - 1].x, f.segs[sj - 1].y];
    if (g.t === 0) return { t: 0, x: g.x, y: g.y };
    const L = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const p1 = [g.x1, g.y1], p2 = [g.x2, g.y2], p3 = [g.x, g.y], b = L(p1, p2), c = L(p2, p3), e = L(b, c);
    return { t: 1, x1: e[0], y1: e[1], x2: c[0], y2: c[1], x: p3[0], y: p3[1] };
  };
  const ends = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6) continue; // a closed outline meets nothing
    for (const [x, y, atStart] of [[f.sx, f.sy, true], [e.x, e.y, false]]) { const k = Math.round(x * 16) + ':' + Math.round(y * 16); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push({ ci, atStart, x, y }); }
  }
  const cosStraight = Math.cos((straight * Math.PI) / 180), cosAlong = Math.cos((along * Math.PI) / 180), cosBlunt = Math.cos((blunt * Math.PI) / 180);
  let count = 0;
  for (const list of ends.values()) {
    if (list.length !== 3) continue;
    const J = [list[0].x, list[0].y];
    const view = list.map((e) => (e.atStart ? fits[e.ci] : rev(fits[e.ci])));
    const at = view.map((v) => [walk(v, near), walk(v, mid)]);
    if (at.some((a) => !a[0])) continue;
    const dNear = at.map((a) => unit(a[0].x - J[0], a[0].y - J[1])), dMid = at.map((a, i) => (a[1] ? unit(a[1].x - J[0], a[1].y - J[1]) : dNear[i]));
    if (dNear.some((d) => !d) || dMid.some((d) => !d)) continue;
    // the two that pass straight through, and the third
    let bi = -1, bj = -1, bd = 2;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) { const d = dMid[i][0] * dMid[j][0] + dMid[i][1] * dMid[j][1]; if (d < bd) { bd = d; bi = i; bj = j; } }
    if (bd > -cosStraight) continue;
    const k = 3 - bi - bj, fk = view[k];
    if (fits[list[k].ci].arc) continue;
    const kMid = at[k][1], kFar = walk(fk, far);
    if (!kMid || !kFar) continue;
    const dFar = unit(kFar.x - kMid.x, kFar.y - kMid.y);
    if (!dFar) continue;
    for (const m of [bi, bj]) {
      const dm = dMid[m], dmJ = dNear[m];
      if (dFar[0] * dm[0] + dFar[1] * dm[1] < cosAlong) continue; // the third does not run beside this one
      if (dNear[k][0] * dmJ[0] + dNear[k][1] * dmJ[1] >= cosBlunt) continue; // it already joins it at a slant: a point
      const side = (x, y) => (x - J[0]) * dmJ[1] - (y - J[1]) * dmJ[0];
      const w = Math.abs(side(kMid.x, kMid.y));
      if (w > maxWidth || w < 1e-3) continue;
      // a band, not the side of a shape that happens to meet the outline at a slant: further back it is about as wide
      const wFar = side(kFar.x, kFar.y) * Math.sign(side(kMid.x, kMid.y));
      if (wFar > maxWidth || wFar < 0.5 * w) continue;
      let total = 0; for (let q = 0; q < fk.segs.length; q++) { const p = segPoly(fk, q); for (let u = 2; u < p.length; u += 2) total += Math.hypot(p[u] - p[u - 2], p[u + 1] - p[u - 1]); }
      const back = Math.min(maxBack, Math.max(mid, 3 * w), 0.45 * total);
      if (back < mid) continue;
      const K = walk(fk, back);
      if (!K) continue;
      const span = Math.hypot(K.x - J[0], K.y - J[1]), h = span / 3;
      const c = { t: 1, x1: J[0] + dmJ[0] * h, y1: J[1] + dmJ[1] * h, x2: K.x - K.ux * h, y2: K.y - K.uy * h, x: K.x, y: K.y };
      // the new curve keeps to the band's side of the outline and within the band's width
      const s0 = Math.sign(side(K.x, K.y)), wK = Math.abs(side(K.x, K.y));
      let ok = s0 !== 0;
      for (let u = 1; u < 12 && ok; u++) { const t = u / 12, v = 1 - t, x = v * v * v * J[0] + 3 * v * v * t * c.x1 + 3 * v * t * t * c.x2 + t * t * t * c.x, y = v * v * v * J[1] + 3 * v * v * t * c.y1 + 3 * v * t * t * c.y2 + t * t * t * c.y, d = side(x, y) * s0; if (d < -1e-6 || d > wK + 0.5) ok = false; }
      if (!ok) continue;
      // A band that is still at full strength where the cap is was drawn with a blunt end. Only a
      // band whose color has all but run out there is thinning: the picture is asked, half way
      // between the cap and the new curve, how much of the band's color it shows (`shown`, as
      // for tips; the band's color is read at a point inside the band further back).
      if (shown && maxShown < 1) {
        const o = walk(fk, 0.5 * back), nx = 0.125 * J[0] + 0.375 * c.x1 + 0.375 * c.x2 + 0.125 * c.x, ny = 0.125 * J[1] + 0.375 * c.y1 + 0.375 * c.y2 + 0.125 * c.y;
        const along2 = (kFar.x - J[0]) * dmJ[0] + (kFar.y - J[1]) * dmJ[1], ix = (kFar.x + J[0] + dmJ[0] * along2) / 2, iy = (kFar.y + J[1] + dmJ[1] * along2) / 2;
        const sh = o ? shown(list[k].ci, (o.x + nx) / 2, (o.y + ny) / 2, ix, iy) : 0;
        if (sh > maxShown) { if (log) log({ x: J[0], y: J[1], width: w, back, kept: sh }); continue; }
      }
      const nv = { sx: fk.sx, sy: fk.sy, segs: [c, ...(K.t < 1 - 1e-9 ? [tail(fk, K.sj, K.t)] : []), ...fk.segs.slice(K.sj + 1).map((g) => ({ ...g }))] };
      const out = list[k].atStart ? nv : rev(nv), f = fits[list[k].ci];
      f.sx = out.sx; f.sy = out.sy; f.segs = out.segs;
      count++;
      if (log) log({ x: J[0], y: J[1], width: w, back, wFar: Math.abs(side(kFar.x, kFar.y)), ang: (Math.acos(Math.max(-1, Math.min(1, dFar[0] * dm[0] + dFar[1] * dm[1]))) * 180) / Math.PI });
      break;
    }
  }
  return count;
}

// A fit run the other way; the point at an arc distance along a fit; the two parts of a segment.
/**
 * One cubic through `pts` ([[x, y], ...]) that leaves the first point along tA and arrives at the
 * last along tB (unit vectors): the handle lengths by least squares over chord-length positions.
 * Returns { seg, err } with the largest distance from a point to the curve.
 */
function oneCurve(pts, tA, tB) {
  const n = pts.length, P0 = pts[0], P3 = pts[n - 1], u = [0];
  for (let i = 1; i < n; i++) u.push(u[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = u[n - 1];
  if (!(total > 1e-9)) return null;
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < n; i++) {
    const t = u[i] / total, v = 1 - t, b0 = v * v * v, b1 = 3 * v * v * t, b2 = 3 * v * t * t, b3 = t * t * t;
    const a1x = tA[0] * b1, a1y = tA[1] * b1, a2x = -tB[0] * b2, a2y = -tB[1] * b2;
    const rx = pts[i][0] - (P0[0] * (b0 + b1) + P3[0] * (b2 + b3)), ry = pts[i][1] - (P0[1] * (b0 + b1) + P3[1] * (b2 + b3));
    c00 += a1x * a1x + a1y * a1y; c01 += a1x * a2x + a1y * a2y; c11 += a2x * a2x + a2y * a2y; x0 += a1x * rx + a1y * ry; x1 += a2x * rx + a2y * ry;
  }
  const det = c00 * c11 - c01 * c01;
  let h1 = Math.abs(det) > 1e-9 ? (x0 * c11 - x1 * c01) / det : total / 3, h2 = Math.abs(det) > 1e-9 ? (c00 * x1 - c01 * x0) / det : total / 3;
  if (!(h1 > 1e-3 * total) || !(h2 > 1e-3 * total)) h1 = h2 = total / 3;
  const seg = { t: 1, x1: P0[0] + tA[0] * h1, y1: P0[1] + tA[1] * h1, x2: P3[0] - tB[0] * h2, y2: P3[1] - tB[1] * h2, x: P3[0], y: P3[1] };
  const poly = segPoly({ sx: P0[0], sy: P0[1], segs: [seg] }, 0);
  let err = 0;
  for (const q of pts) { let best = Infinity; for (let v = 0; v + 3 < poly.length; v += 2) { const ax = poly[v], ay = poly[v + 1], dx = poly[v + 2] - ax, dy = poly[v + 3] - ay, l2 = dx * dx + dy * dy, w = l2 > 1e-12 ? Math.max(0, Math.min(1, ((q[0] - ax) * dx + (q[1] - ay) * dy) / l2)) : 0, d = Math.hypot(q[0] - ax - dx * w, q[1] - ay - dy * w); if (d < best) best = d; } if (best > err) err = best; }
  return { seg, err };
}
function reversedFit(f) {
  const segs = [], n = f.segs.length;
  for (let i = n - 1; i >= 0; i--) { const g = f.segs[i], px = i > 0 ? f.segs[i - 1].x : f.sx, py = i > 0 ? f.segs[i - 1].y : f.sy; segs.push(g.t === 0 ? { t: 0, x: px, y: py } : { t: 1, x1: g.x2, y1: g.y2, x2: g.x1, y2: g.y1, x: px, y: py }); }
  const e = f.segs[n - 1];
  return { sx: e.x, sy: e.y, segs };
}
function segParts(f, sj, t) { // [segment sj up to parameter t, segment sj from t on, the point]
  const g = f.segs[sj], p0 = sj === 0 ? [f.sx, f.sy] : [f.segs[sj - 1].x, f.segs[sj - 1].y];
  const L = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  if (g.t === 0) { const q = L(p0, [g.x, g.y]); return [{ t: 0, x: q[0], y: q[1] }, { t: 0, x: g.x, y: g.y }, q]; }
  const p1 = [g.x1, g.y1], p2 = [g.x2, g.y2], p3 = [g.x, g.y], a = L(p0, p1), b = L(p1, p2), c = L(p2, p3), d = L(a, b), e = L(b, c), q = L(d, e);
  return [{ t: 1, x1: a[0], y1: a[1], x2: d[0], y2: d[1], x: q[0], y: q[1] }, { t: 1, x1: e[0], y1: e[1], x2: c[0], y2: c[1], x: p3[0], y: p3[1] }, q];
}

/**
 * Wedges that start at a meeting point. A shape that narrows to a point between two others (a
 * shadow beside an outline, a sliver of highlight) is traced only as far as it is about half a
 * pixel wide. There its two edges and the outline beyond meet, and the wedge begins with a
 * rounded shoulder or a hook where it should flow out of the outline. Drawn, its inner edge runs
 * on straight until it meets the outline, a little further back. So at a meeting point of three
 * outlines where two pass straight through (within `straight` degrees) and the third leaves
 * beside one of them at a slant (between `minAngle` and `maxAngle`, read `back` along it), the
 * third is carried on from there in the direction it has, back past the meeting point, until it
 * meets the through outline on the far side (no further than `reach` along it, and only while
 * that outline has not turned by more than `maxTurn` degrees). The meeting point
 * moves there: the outline it was carried onto ends at the new point, the other through outline
 * takes over the stretch between (the same course, now with the wedge on its other side), and
 * the third runs straight from the new point to where it was read. If it meets the outline at the
 * meeting point itself, only its hook is straightened. `mix(x, y, rWedge, rOther, rThird)` gives
 * the share of the wedge's color in the picture and `canTell(rWedge, rOther, rThird)` whether
 * that color can be told from a blend of the other two: where it can, the wedge is carried back
 * (up to `reachSeen`) only as far as the
 * middle of the new sliver still shows `minShown` of it (the third then joins its course in one
 * curve), and a hook whose inside the picture shows at more than `maxKeep` of its
 * present color is the shape itself and stays. `regions(ci)` gives the two regions outline ci
 * separates. Returns the count.
 */
export function sharpenWedges(fits, { straight = 30, minAngle = 8, maxAngle = 45, near = 3, back = 7.5, reach = 9, minMove = 1, minHook = 0.6, keepHook = 0, step = 1, maxTurn = 20, maxChord = 65, maxBlunt = 50, maxCap = 3.6, beyond = 4.5, arcRadius = 0, logAll = false, reachSeen = 0, regions = null, mix = null, canTell = null, done = null, minShown = 0.2, maxKeep = 0.6, log = null } = {}) {
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const walk = (f, dist) => {
    let left = dist;
    for (let sj = 0; sj < f.segs.length; sj++) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m; q++) {
        const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], l = Math.hypot(dx, dy);
        if (l >= left && l > 1e-9) { const u = left / l; return { sj, t: (q + u) / m, x: p[2 * q] + dx * u, y: p[2 * q + 1] + dy * u, ux: dx / l, uy: dy / l }; }
        left -= l;
      }
    }
    return null;
  };
  // where the ray from (ox, oy) along (wx, wy) first meets the course of f within `lim` of its start
  const hit = (f, ox, oy, wx, wy, lim) => {
    let acc = 0;
    for (let sj = 0; sj < f.segs.length && acc < lim; sj++) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m && acc < lim; q++) {
        const ax = p[2 * q], ay = p[2 * q + 1], dx = p[2 * q + 2] - ax, dy = p[2 * q + 3] - ay, l = Math.hypot(dx, dy), den = wx * dy - wy * dx;
        if (Math.abs(den) > 1e-12) {
          const s = ((ax - ox) * dy - (ay - oy) * dx) / den, u = ((ax - ox) * wy - (ay - oy) * wx) / den;
          if (s > 1e-6 && u >= 0 && u <= 1 && acc + u * l <= lim) return { sj, t: (q + u) / m, x: ax + dx * u, y: ay + dy * u, s, arc: acc + u * l, ux: l > 1e-9 ? dx / l : 0, uy: l > 1e-9 ? dy / l : 0 };
        }
        acc += l;
      }
    }
    return null;
  };
  const ends = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6) continue;
    for (const [x, y, atStart] of [[f.sx, f.sy, true], [e.x, e.y, false]]) { const k = Math.round(x * 16) + ':' + Math.round(y * 16); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push({ ci, atStart, x, y }); }
  }
  const cosTurn = Math.cos((maxTurn * Math.PI) / 180), cosStraight = Math.cos((straight * Math.PI) / 180), cosMin = Math.cos((minAngle * Math.PI) / 180), cosMax = Math.cos((maxAngle * Math.PI) / 180), cosChord = Math.cos((maxChord * Math.PI) / 180), cosBlunt = Math.cos((maxBlunt * Math.PI) / 180);
  const touched = new Set();
  let count = 0;
  for (const list of ends.values()) {
    if (list.length !== 3 || list.some((e) => touched.has(e.ci + (e.atStart ? ':s' : ':e')))) continue;
    if (new Set(list.map((e) => e.ci)).size !== 3) continue;
    const J = [list[0].x, list[0].y];
    const view = list.map((e) => (e.atStart ? fits[e.ci] : reversedFit(fits[e.ci])));
    const mid = view.map((v) => walk(v, back));
    if (mid.some((m) => !m)) continue;
    if (view.some((v) => !walk(v, 2 * (back + reach)))) continue; // too short an outline: what is done at one end would reach the other
    const d = mid.map((m) => unit(m.x - J[0], m.y - J[1]));
    if (d.some((u) => !u)) continue;
    let bi = -1, bj = -1, bd = 2;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) { const c = d[i][0] * d[j][0] + d[i][1] * d[j][1]; if (c < bd) { bd = c; bi = i; bj = j; } }
    if (bd > -cosStraight) continue;
    const k = 3 - bi - bj, cb = d[k][0] * d[bi][0] + d[k][1] * d[bi][1], cj = d[k][0] * d[bj][0] + d[k][1] * d[bj][1];
    // The third may be part of a snapped circle. A real circle (a button's outline) keeps its
    // course; a small arc (radius under `arcRadius`) is a rounded start that happened to fit a
    // circle, and is treated like any other outline.
    if (fits[list[k].ci].arc) {
      // (its radius, from how far the stretch up to where it is read bows off its chord)
      const h = walk(view[k], back / 2), e = mid[k];
      const ch = Math.hypot(e.x - J[0], e.y - J[1]), sag = h ? Math.abs((h.x - J[0]) * (e.y - J[1]) - (h.y - J[1]) * (e.x - J[0])) / (ch || 1) : 0, R = sag > 1e-6 ? (ch * ch) / (8 * sag) + sag / 2 : Infinity;
      if (!(R < arcRadius)) continue;
    }
    const b = cb >= cj ? bi : bj, a = b === bi ? bj : bi, cosW = Math.max(cb, cj);
    const K = mid[k], wx = -K.ux, wy = -K.uy; // from where the third is read, back toward the meeting point
    // The wedge's opening is read where the third is read, not across its start: the chord from
    // the meeting point takes in the hook, and a narrow wedge with a blunt start looks wide by
    // it. But the start may only be so blunt: a wedge stops being traced when it is under a
    // pixel wide, so the third's course passes the meeting point within about a pixel (`maxCap`).
    // A course that passes further off belongs to a shape with a rounded end, which stays round.
    const cosT = K.ux * d[b][0] + K.uy * d[b][1], cap = Math.abs((J[0] - K.x) * K.uy - (J[1] - K.y) * K.ux);
    const deg = (c) => (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
    // which outline passes straight through? If the outline beyond continues the third almost
    // as well as it continues the other edge (within 10 degrees), the wedge points straight into
    // it and neither edge is "the" third: nothing is carried back (a hook is still straightened).
    const off1 = 180 - deg(bd), off2 = 180 - deg(d[a][0] * d[k][0] + d[a][1] * d[k][1]), unsure = off2 < off1 + 10;
    const info = { x: J[0], y: J[1], off1, off2, chord: deg(cosW), angle: deg(cosT), cap, arc: !!fits[list[k].ci].arc };
    // a wedge: across its start it opens between `minAngle` and `maxAngle`; or it looks wider
    // there (up to `maxChord`) only because its start is blunt, and where it is read it is narrow
    const plain = cosW <= cosMin && cosW >= cosMax, bluntStart = !plain && cosW <= cosMin && cosW >= cosChord && cosT <= cosMin && cosT >= cosBlunt && cap <= maxCap;
    // (an arc is read where it is read only: across its start a circle that meets another at a
    // slant always looks like a wedge, and where it is read it runs beside it, like a band)
    if (fits[list[k].ci].arc && !(cosT <= cosMin && cosT >= cosBlunt && cap <= maxCap)) { if (log && logAll) log({ ...info, not: 'arc' }); continue; }
    if (!plain && !bluntStart) { if (log && logAll) log({ ...info, not: cosW > cosMin ? 'band' : cap > maxCap ? 'cap' : 'angle' }); continue; } // a band (the band-end step's), a rounded end, or no wedge at all
    // the third's own side of the through outline: its line must come from there
    const sideOf = (x, y) => (x - J[0]) * d[b][1] - (y - J[1]) * d[b][0];
    if (Math.abs(sideOf(K.x, K.y)) < 1e-6) continue;
    // it must not run through the wedge's other edge on the way
    const viaB = hit(view[b], K.x, K.y, wx, wy, back + reach), toJ = Math.hypot(K.x - J[0], K.y - J[1]);
    // the three regions round the point: the wedge's, the one on the third's other side, the one across the through outline
    let rW, rO, rT;
    if (mix && regions) {
      const ra = regions(list[a].ci), rb = regions(list[b].ci), rc = regions(list[k].ci);
      const common = (p, q) => (p && q ? p.find((r) => r >= 0 && q.includes(r)) : undefined);
      rW = common(rb, rc); rO = common(ra, rc); rT = common(ra, rb);
    }
    // Can the picture tell the wedge's color from a blend of the other two? (A dark red between
    // red and black cannot be told from the red's own edge against the black.) Where it can,
    // the picture decides how far the wedge runs, and it may run further (`reachSeen`); where
    // it cannot, the third's own direction decides, within `reach`.
    const known = rW !== undefined && rO !== undefined && rT !== undefined && (!canTell || canTell(rW, rO, rT));
    let X = unsure ? null : hit(view[a], K.x, K.y, wx, wy, known ? Math.max(reach, reachSeen) : reach);
    // The wedge runs along the outline, so the outline must run on straight that far. If it has
    // turned by then (the point of another shape lies just there), the wedge would be carried
    // round that turn: it is not carried back at all.
    if (X) { const n0 = walk(view[a], Math.min(near, X.arc)), n1 = walk(view[a], X.arc + beyond); if (!n0 || !n1 || n0.ux * X.ux + n0.uy * X.uy < cosTurn || n0.ux * n1.ux + n0.uy * n1.uy < cosTurn) X = null; } // (straight up to the new point and a little beyond: a point of the outline just past it would lose its own sharpening)
    let move = X ? X.arc : 0;
    if (X && viaB && viaB.s < X.s - 1e-6) continue;
    // How far back does the picture show the wedge? Step by step along the outline from the
    // meeting point, the middle of the new sliver (between the outline and the third's line) is
    // read as a mixture of the three colors round the point; the wedge runs as far as its own
    // color still shows there (`minShown`), and no further than its line allows.
    let shownBy = 1, Xp = X;
    if (X && move >= minMove && known) {
      const ex = K.x - X.x, ey = K.y - X.y, el2 = ex * ex + ey * ey || 1;
      let far = 0, sum = 0, n = 0;
      for (let dd = step; dd < move; dd += step) {
        const pa = walk(view[a], dd);
        if (!pa) break;
        const tt = ((pa.x - X.x) * ex + (pa.y - X.y) * ey) / el2, sh = mix((pa.x + X.x + ex * tt) / 2, (pa.y + X.y + ey * tt) / 2, rW, rO, rT);
        if (!(sh >= minShown)) break; // (also when the picture cannot say: no telling, no carrying back)
        far = dd; sum += sh; n++;
      }
      shownBy = n ? sum / n : 0;
      if (far + step < move) { // the color runs out before the line meets the outline: the point is where it runs out
        move = far > 0 ? far + step / 2 : 0;
        Xp = move >= minMove ? walk(view[a], move) : null;
        if (Xp) Xp.arc = move;
      }
    }
    if (!Xp || move < minMove) {
      // it meets the outline at the meeting point (or would miss it): only a hook to straighten
      if (viaB && viaB.arc > minMove) continue;
      let worst = 0, acc = 0, hx = 0, hy = 0, hs = 0;
      const lx = K.x - J[0], ly = K.y - J[1];
      for (let sj = 0; sj <= K.sj; sj++) { const p = segPoly(view[k], sj); for (let q = 2; q < p.length; q += 2) { acc += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]); if (acc > back) break; const sd = ((p[q] - J[0]) * ly - (p[q + 1] - J[1]) * lx) / (toJ || 1), dd = Math.abs(sd); if (dd > worst) { worst = dd; hx = p[q]; hy = p[q + 1]; hs = sd; } } }
      if (worst < minHook) continue;
      // What lies between the hook and the straight line changes hands. If the picture shows its
      // present owner there at full strength (over `maxKeep`), the hook is the shape: a shape
      // drawn with a blunt start.
      // (a hook smaller than `keepHook` is too small to have been drawn: it goes whatever the picture shows)
      if (known && worst >= keepHook) {
        const sB = (mid[b].x - J[0]) * ly - (mid[b].y - J[1]) * lx; // the wedge lies on this side of the line
        const fx = hx - (hs * ly) / (toJ || 1) / 2, fy = hy + (hs * lx) / (toJ || 1) / 2; // half way from the hook to the line
        const share = mix(fx, fy, rW, rO, rT), owner = Math.sign(hs) === Math.sign(sB) ? 1 - share : share;
        // (when the picture cannot say, the hook goes: it is under a pixel either way)
        if (owner > maxKeep) { if (log) log({ ...info, move: 0, kept: owner }); continue; }
      }
      const [, rest] = segParts(view[k], K.sj, K.t);
      const nv = { sx: J[0], sy: J[1], segs: [{ t: 0, x: K.x, y: K.y }, ...(K.t < 1 - 1e-9 ? [rest] : []), ...view[k].segs.slice(K.sj + 1).map((g) => ({ ...g }))] };
      const out = list[k].atStart ? nv : reversedFit(nv), f = fits[list[k].ci];
      f.sx = out.sx; f.sy = out.sy; f.segs = out.segs;
      touched.add(list[k].ci + (list[k].atStart ? ':s' : ':e')); count++;
      if (log) log({ ...info, move: 0, hook: worst });
      continue;
    }
    const short = Xp !== X; // stopped where the color ran out, short of where the third's line meets the outline
    const [aHead, aTail] = segParts(view[a], Xp.sj, Xp.t), P = [Xp.x, Xp.y];
    const headA = { sx: J[0], sy: J[1], segs: [...view[a].segs.slice(0, Xp.sj).map((g) => ({ ...g })), ...(Xp.t > 1e-9 ? [{ ...aHead, x: P[0], y: P[1] }] : [])] };
    if (!headA.segs.length) continue;
    const nA = { sx: P[0], sy: P[1], segs: [...(Xp.t < 1 - 1e-9 ? [aTail] : []), ...view[a].segs.slice(Xp.sj + 1).map((g) => ({ ...g }))] };
    if (!nA.segs.length) continue;
    const backA = reversedFit(headA); // from the new point to the old one, along the outline
    backA.segs[backA.segs.length - 1].x = J[0]; backA.segs[backA.segs.length - 1].y = J[1];
    const nB = { sx: P[0], sy: P[1], segs: [...backA.segs, ...view[b].segs.map((g) => ({ ...g }))] };
    const [, cRest] = segParts(view[k], K.sj, K.t);
    // the third: straight from the new point if that is its own line, else one curve that joins its course smoothly
    const sp = Math.hypot(K.x - P[0], K.y - P[1]), c2x = K.x - K.ux * (sp / 3), c2y = K.y - K.uy * (sp / 3), c1 = unit(c2x - P[0], c2y - P[1]) || [K.ux, K.uy];
    const first = short ? { t: 1, x1: P[0] + c1[0] * (sp / 3), y1: P[1] + c1[1] * (sp / 3), x2: c2x, y2: c2y, x: K.x, y: K.y } : { t: 0, x: K.x, y: K.y };
    const nC = { sx: P[0], sy: P[1], segs: [first, ...(K.t < 1 - 1e-9 ? [cRest] : []), ...view[k].segs.slice(K.sj + 1).map((g) => ({ ...g }))] };
    for (const [i, nv] of [[a, nA], [b, nB], [k, nC]]) { const out = list[i].atStart ? nv : reversedFit(nv), f = fits[list[i].ci]; f.sx = out.sx; f.sy = out.sy; f.segs = out.segs; touched.add(list[i].ci + (list[i].atStart ? ':s' : ':e')); }
    count++;
    if (log) log({ ...info, move, shown: shownBy, nx: P[0], ny: P[1] });
  }
  if (done) for (const key of touched) done.add(key);
  return count;
}

/**
 * Points that share a tip. Where two pointed shapes end in the same point on a third (two
 * feathers side by side, the gap between them running down to where they meet the body), three
 * outlines leave the meeting point within a narrow fan and none runs straight through it. Each
 * of the shapes ends there in a point; traced, the narrowest of them is a pixel or two wide at
 * its end, and its outline starts with a hook, across to its side and then along it, so the
 * point comes out with a rounded bottom. At such a meeting point (no two of the three outlines
 * within `straight` degrees of running through), an outline whose course further on is straight
 * (from `near` along it to as far as `backs` reach, within `tol` of a line) and that is the side
 * of a narrow point (another of the three leaves within `maxWedge` degrees of it) starts on that
 * course: its first stretch becomes the straight line from the meeting point to where the
 * straight course ends, if the old stretch stood between `minHook` and `maxOff` off that line,
 * and furthest off it near its start (within `hookAt` of the way: a hook, not the round end of a
 * shape, which stands furthest off half way along).
 * `done` collects the ends redrawn ('<outline>:s' or ':e'). Lengths in working pixels. Returns
 * the number of ends redrawn.
 */
export function pointMeetings(fits, { straight = 30, near = 3, mid = 7.5, backs = [7.5, 12, 18], tol = 1, minHook = 0.6, maxOff = 4.5, maxWedge = 40, hookAt = 0.35, done = null, skip = null, log = null } = {}) {
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  // the point at arc distance `dist` from the start of f: { sj, t, x, y }
  const walk = (f, dist) => { let left = dist; for (let sj = 0; sj < f.segs.length; sj++) { const p = segPoly(f, sj), m = p.length / 2 - 1; for (let q = 0; q < m; q++) { const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], l = Math.hypot(dx, dy); if (l >= left && l > 1e-9) { const u = left / l; return { sj, t: (q + u) / m, x: p[2 * q] + dx * u, y: p[2 * q + 1] + dy * u }; } left -= l; } } return null; };
  // the points of f from arc `from` to arc `to`
  const stretch = (f, from, to) => { const out = []; let acc = 0; for (let sj = 0; sj < f.segs.length && acc <= to; sj++) { const p = segPoly(f, sj); for (let q = sj ? 2 : 0; q < p.length; q += 2) { if (q) acc += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]); else if (sj) acc += 0; if (acc >= from && acc <= to) out.push([p[q], p[q + 1], acc]); } } return out; };
  const off = (pts, ax, ay, bx, by) => { const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy) || 1; let w = 0; for (const q of pts) w = Math.max(w, Math.abs((q[0] - ax) * dy - (q[1] - ay) * dx) / l); return w; };
  const ends = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6) continue;
    for (const [x, y, atStart] of [[f.sx, f.sy, true], [e.x, e.y, false]]) { const k = Math.round(x * 16) + ':' + Math.round(y * 16); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push({ ci, atStart, x, y }); }
  }
  const cosStraight = Math.cos((straight * Math.PI) / 180), cosWedge = Math.cos((maxWedge * Math.PI) / 180);
  let count = 0;
  for (const list of ends.values()) {
    if (list.length !== 3) continue;
    const J = [list[0].x, list[0].y];
    const view = list.map((e) => (e.atStart ? fits[e.ci] : reversedFit(fits[e.ci])));
    const dir = view.map((v) => { const m = walk(v, mid); return m && unit(m.x - J[0], m.y - J[1]); });
    if (dir.some((d) => !d)) continue;
    // one of them runs through: not a shared tip (the wedge and bump steps look after those)
    let through = false;
    for (let a = 0; a < 3; a++) for (let b = a + 1; b < 3; b++) if (dir[a][0] * dir[b][0] + dir[a][1] * dir[b][1] <= -cosStraight) through = true;
    if (through) continue;
    // each outline's course once it has left the point (from `near` to the first reach)
    const course = view.map((v) => { const a = walk(v, near), b = walk(v, backs[0]); return a && b ? unit(b.x - a.x, b.y - a.y) : null; });
    for (let k = 0; k < 3; k++) {
      const f0 = fits[list[k].ci], fk = view[k];
      if (f0.arc || (skip && skip(list[k].ci, list[k].atStart))) continue;
      // only the side of a narrow point: a shape that ends wide may well end round
      if (!course[k] || !course.some((c, i) => i !== k && c && c[0] * course[k][0] + c[1] * course[k][1] >= cosWedge)) continue;
      const N = walk(fk, near);
      if (!N) continue;
      // the furthest reach over which the course beyond the first stretch is straight
      let K = null, kb = 0;
      for (const b of backs) { const P = walk(fk, b); if (!P) break; if (off(stretch(fk, near, b), N.x, N.y, P.x, P.y) > tol) break; K = P; kb = b; }
      if (!K) continue;
      const first = stretch(fk, 0, kb), hookBy = off(first, J[0], J[1], K.x, K.y);
      // a hook sits at the start; an outline that stands furthest off the line half way along is the round end of a shape
      { const dx = K.x - J[0], dy = K.y - J[1], l = Math.hypot(dx, dy) || 1; let at = 0, w = -1; for (const q of first) { const d = Math.abs((q[0] - J[0]) * dy - (q[1] - J[1]) * dx) / l; if (d > w) { w = d; at = q[2]; } } if (at > Math.max(1.5 * near, hookAt * kb)) continue; }
      if (hookBy < minHook || hookBy > maxOff) { if (log && hookBy > maxOff) log({ x: J[0], y: J[1], hook: hookBy, left: true }); continue; }
      const rest = K.t < 1 - 1e-9 ? [segParts(fk, K.sj, K.t)[1]] : [];
      const nv = { sx: J[0], sy: J[1], segs: [{ t: 0, x: K.x, y: K.y }, ...rest, ...fk.segs.slice(K.sj + 1).map((g) => ({ ...g }))] };
      const out = list[k].atStart ? nv : reversedFit(nv);
      f0.sx = out.sx; f0.sy = out.sy; f0.segs = out.segs;
      view[k] = nv;
      if (done) done.add(list[k].ci + (list[k].atStart ? ':s' : ':e'));
      count++;
      if (log) log({ x: J[0], y: J[1], hook: hookBy, back: kb });
    }
  }
  return count;
}

/**
 * Bumps beside a meeting point. Where a thin sliver fades out along an outline, its last faint
 * pixels are read now as one color, now as the other, and the outline that carries on beyond
 * the meeting point starts with a bump or two: it leaves the point sideways and swings back.
 * The outline as a whole passes the point nearly straight (the two that run through it are
 * within `straight` degrees over `back`), so its first stretch is drawn again as one curve that
 * leaves the meeting point in the direction of the outline coming in and joins its own course
 * `back` along it. Only where the old stretch wavers (it starts more than `hook` degrees off its
 * own course, or changes side) and lies within `maxOff` of the new curve; stretches already
 * redrawn by the wedge step (`skip(ci, atStart)`) are left alone.
 * Returns the number of ends redrawn.
 */
export function smoothMeetings(fits, { straight = 30, hook = 20, back = 7.5, maxOff = 1.5, skip = null, log = null } = {}) {
  const unit = (x, y) => { const l = Math.hypot(x, y); return l > 1e-9 ? [x / l, y / l] : null; };
  const walk = (f, dist) => {
    let left = dist;
    for (let sj = 0; sj < f.segs.length; sj++) {
      const p = segPoly(f, sj), m = p.length / 2 - 1;
      for (let q = 0; q < m; q++) {
        const dx = p[2 * q + 2] - p[2 * q], dy = p[2 * q + 3] - p[2 * q + 1], l = Math.hypot(dx, dy);
        if (l >= left && l > 1e-9) { const u = left / l; return { sj, t: (q + u) / m, x: p[2 * q] + dx * u, y: p[2 * q + 1] + dy * u, ux: dx / l, uy: dy / l }; }
        left -= l;
      }
    }
    return null;
  };
  const ends = new Map();
  for (let ci = 0; ci < fits.length; ci++) {
    const f = fits[ci];
    if (!f || !f.segs.length) continue;
    const e = f.segs[f.segs.length - 1];
    if (Math.hypot(e.x - f.sx, e.y - f.sy) < 1e-6) continue;
    for (const [x, y, atStart] of [[f.sx, f.sy, true], [e.x, e.y, false]]) { const k = Math.round(x * 16) + ':' + Math.round(y * 16); let l = ends.get(k); if (!l) ends.set(k, (l = [])); l.push({ ci, atStart, x, y }); }
  }
  const cosStraight = Math.cos((straight * Math.PI) / 180), cosHook = Math.cos((hook * Math.PI) / 180);
  let count = 0;
  for (const list of ends.values()) {
    if (list.length !== 3 || new Set(list.map((e) => e.ci)).size !== 3) continue;
    const J = [list[0].x, list[0].y];
    const view = list.map((e) => (e.atStart ? fits[e.ci] : reversedFit(fits[e.ci])));
    const mid = view.map((v) => walk(v, back));
    if (mid.some((m) => !m) || view.some((v) => !walk(v, 3 * back))) continue;
    const d = mid.map((m) => unit(m.x - J[0], m.y - J[1]));
    if (d.some((u) => !u)) continue;
    let bi = -1, bj = -1, bd = 2;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) { const c = d[i][0] * d[j][0] + d[i][1] * d[j][1]; if (c < bd) { bd = c; bi = i; bj = j; } }
    if (bd > -cosStraight) continue;
    // the direction the outline has through the point: along the two courses, taken together
    const thr = unit(d[bi][0] - d[bj][0], d[bi][1] - d[bj][1]);
    if (!thr) continue;
    for (const [i, sgn] of [[bi, 1], [bj, -1]]) {
      const f = fits[list[i].ci], v = view[i], K = mid[i];
      if (skip && skip(list[i].ci, list[i].atStart)) continue; // (an outline partly on a snapped circle is not skipped: a true arc does not waver and is left by the test below)
      const g0 = v.segs[0], t0 = g0.t === 1 ? unit(g0.x1 - J[0], g0.y1 - J[1]) || unit(g0.x - J[0], g0.y - J[1]) : unit(g0.x - J[0], g0.y - J[1]);
      if (!t0) continue;
      // does it waver? a start well off its own course, or a change of side along the stretch
      let pos = 0, neg = 0, acc = 0;
      const lx = K.x - J[0], ly = K.y - J[1], ll = Math.hypot(lx, ly) || 1, old = [];
      for (let sj = 0; sj <= K.sj; sj++) { const p = segPoly(v, sj); for (let q = 2; q < p.length; q += 2) { acc += Math.hypot(p[q] - p[q - 2], p[q + 1] - p[q - 1]); if (acc > back) break; old.push(p[q], p[q + 1]); const sd = ((p[q] - J[0]) * ly - (p[q + 1] - J[1]) * lx) / ll; if (sd > pos) pos = sd; if (-sd > neg) neg = -sd; } }
      const wavers = t0[0] * d[i][0] + t0[1] * d[i][1] < cosHook || (pos > 0.15 && neg > 0.15);
      if (!wavers) continue;
      const tx = thr[0] * sgn, ty = thr[1] * sgn, h = ll / 3;
      const c = { t: 1, x1: J[0] + tx * h, y1: J[1] + ty * h, x2: K.x - K.ux * h, y2: K.y - K.uy * h, x: K.x, y: K.y };
      // how far the old stretch lies from the new curve
      const poly = []; for (let u = 0; u <= 24; u++) { const tt = u / 24, w = 1 - tt; poly.push(w * w * w * J[0] + 3 * w * w * tt * c.x1 + 3 * w * tt * tt * c.x2 + tt * tt * tt * c.x, w * w * w * J[1] + 3 * w * w * tt * c.y1 + 3 * w * tt * tt * c.y2 + tt * tt * tt * c.y); }
      let worst = 0;
      for (let q = 0; q < old.length; q += 2) { let best = Infinity; for (let u = 0; u < 24; u++) { const ax = poly[2 * u], ay = poly[2 * u + 1], dx = poly[2 * u + 2] - ax, dy = poly[2 * u + 3] - ay, l2 = dx * dx + dy * dy, w = l2 > 0 ? Math.max(0, Math.min(1, ((old[q] - ax) * dx + (old[q + 1] - ay) * dy) / l2)) : 0, dd = Math.hypot(old[q] - ax - w * dx, old[q + 1] - ay - w * dy); if (dd < best) best = dd; } if (best > worst) worst = best; }
      if (worst > maxOff) continue;
      const [, rest] = segParts(v, K.sj, K.t);
      const nv = { sx: J[0], sy: J[1], segs: [c, ...(K.t < 1 - 1e-9 ? [rest] : []), ...v.segs.slice(K.sj + 1).map((g) => ({ ...g }))] };
      const out = list[i].atStart ? nv : reversedFit(nv);
      f.sx = out.sx; f.sy = out.sy; f.segs = out.segs;
      view[i] = nv;
      count++;
      if (log) log({ x: J[0], y: J[1], off: worst });
    }
  }
  return count;
}
