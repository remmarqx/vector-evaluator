// Boundary placement from a smoothed distance field.
//
// A boundary traced along pixel edges is a staircase. Where the picture itself places the edge
// well (a strong contrast), the staircase is corrected from the picture. Between two close tones
// the picture's step is only a few levels and placing by it is noisy; there the shape of the two
// regions is the better guide. Each region gets a signed distance to its own border (positive
// inside), smoothed a little; the boundary between two regions is where their two distances are
// equal. That line runs through the staircase without its steps.
//
// The field is only ever needed within a pixel or two of a boundary, so it is built in tiles,
// on demand, for the regions asked about, and thrown away with the placer.

// squared distance to the nearest pixel where `on` is set (Felzenszwalb and Huttenlocher's exact transform)
function squaredDistance(on, w, h) {
  const INF = 1e20, n = Math.max(w, h), f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = on[i] ? 0 : INF;
  const pass = (len, get, set) => {
    for (let q = 0; q < len; q++) f[q] = get(q);
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s;
      for (;;) { const p = v[k]; s = (f[q] + q * q - (f[p] + p * p)) / (2 * q - 2 * p); if (s <= z[k] && k > 0) k--; else break; }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; const p = v[k]; set(q, (q - p) * (q - p) + f[p]); }
  };
  for (let x = 0; x < w; x++) { pass(h, (y) => g[y * w + x], (y, val) => { d[y] = val; }); for (let y = 0; y < h; y++) g[y * w + x] = d[y]; }
  for (let y = 0; y < h; y++) { pass(w, (x) => g[y * w + x], (x, val) => { d[x] = val; }); for (let x = 0; x < w; x++) g[y * w + x] = d[x]; }
  return g;
}

function gaussian(a, w, h, sigma) {
  if (!(sigma > 0.05)) return a;
  const r = Math.max(1, Math.ceil(3 * sigma)), k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + r]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const t = new Float32Array(w * h), o = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i; s += a[y * w + xx] * k[i + r]; } t[y * w + x] = s; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i; s += t[yy * w + x] * k[i + r]; } o[y * w + x] = s; }
  return o;
}

/**
 * Returns `place(left, right)`: for two neighbouring regions of the region map R (W x H), a
 * function `(mx, my, dx, dy) => offset` in the form the curve fit takes for sub-pixel placement:
 * how far to move the midpoint of the pixel edge (dx, dy) along its normal (-dy, dx), toward
 * `right`, to reach the line where the two regions' smoothed signed distances are equal.
 * `sigma` is the smoothing in pixels; distances are followed out to `clamp` pixels; the offset
 * is looked for within `reach` pixels (0 where no such line passes).
 */
export function fieldPlacer(R, W, H, { sigma = 1.5, clamp = 6, reach = 1.5, tile = 128 } = {}) {
  const M = Math.ceil(3 * sigma) + Math.ceil(clamp) + 2, tiles = new Map(), tw = Math.ceil(W / tile);
  // the smoothed signed distance of region r on one tile (with a margin wide enough for it to be exact there)
  const tileOf = (r, tx, ty) => {
    const key = (ty * tw + tx) + ':' + r;
    let t = tiles.get(key);
    if (t) return t;
    const x0 = Math.max(0, tx * tile - M), y0 = Math.max(0, ty * tile - M), x1 = Math.min(W - 1, (tx + 1) * tile - 1 + M), y1 = Math.min(H - 1, (ty + 1) * tile - 1 + M), w = x1 - x0 + 1, h = y1 - y0 + 1;
    const inside = new Uint8Array(w * h), outside = new Uint8Array(w * h);
    let any = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = R[(y0 + y) * W + x0 + x] === r ? 1 : 0; inside[y * w + x] = v; outside[y * w + x] = 1 - v; any += v; }
    const s = new Float32Array(w * h);
    if (any === 0) s.fill(-clamp);
    else if (any === w * h) s.fill(clamp);
    else {
      const dIn = squaredDistance(outside, w, h), dOut = squaredDistance(inside, w, h);
      // (pixel centres: the border between an inside and an outside pixel lies half a pixel from each)
      for (let i = 0; i < w * h; i++) { const v = inside[i] ? Math.sqrt(dIn[i]) - 0.5 : 0.5 - Math.sqrt(dOut[i]); s[i] = v > clamp ? clamp : v < -clamp ? -clamp : v; }
    }
    t = { x0, y0, w, h, s: gaussian(s, w, h, sigma) };
    tiles.set(key, t);
    return t;
  };
  const value = (r, px, py) => { // at image position (px, py); pixel centres are at +0.5
    const cx = Math.min(W - 1, Math.max(0, Math.floor(px))), cy = Math.min(H - 1, Math.max(0, Math.floor(py)));
    const t = tileOf(r, (cx / tile) | 0, (cy / tile) | 0);
    const x = Math.min(t.w - 1, Math.max(0, px - 0.5 - t.x0)), y = Math.min(t.h - 1, Math.max(0, py - 0.5 - t.y0));
    const ix = Math.min(t.w - 2, Math.floor(x)), iy = Math.min(t.h - 2, Math.floor(y)), fx = x - ix, fy = y - iy, i = iy * t.w + ix;
    return (t.s[i] * (1 - fx) + t.s[i + 1] * fx) * (1 - fy) + (t.s[i + t.w] * (1 - fx) + t.s[i + t.w + 1] * fx) * fy;
  };
  return (left, right) => (mx, my, dx, dy) => {
    const nx = -dy, ny = dx, at = (t) => value(left, mx + nx * t, my + ny * t) - value(right, mx + nx * t, my + ny * t);
    let best = null, a = at(-reach);
    for (let t = -reach; t < reach - 1e-9; t += 0.5) {
      const b = at(t + 0.5);
      if (a > 0 && b <= 0) { const zero = t + (0.5 * a) / (a - b); if (best === null || Math.abs(zero) < Math.abs(best)) best = zero; }
      a = b;
    }
    return best === null ? 0 : best;
  };
}
