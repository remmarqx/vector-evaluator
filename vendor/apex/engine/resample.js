// Preprocessing: edge-preserving denoise + sharp bicubic upsampling.
//
// Compressed sources (JPEG/WebP) carry block and ringing noise that turns
// into ragged color boundaries. A bilateral filter at source resolution
// smooths flat areas while leaving edges and 1-px lines intact (neighbours of
// a different color get ~zero weight). Upsampling then gives anti-aliased
// edges sub-pixel resolution for the tracer.

/** Bilateral filter on RGB (alpha untouched). radius 2 → 5×5 window. */
export function bilateral(data, w, h, { radius = 2, sigmaS = 1.4, sigmaR = 18 } = {}) {
  const out = new Uint8ClampedArray(data.length);
  const R = radius, size = 2 * R + 1;
  const sw = new Float32Array(size * size);
  for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) sw[(j + R) * size + i + R] = Math.exp(-(i * i + j * j) / (2 * sigmaS * sigmaS));
  // range weight LUT over squared RGB distance (quantized by 4)
  const maxD = 3 * 255 * 255;
  const lut = new Float32Array((maxD >> 2) + 1);
  const k = 1 / (2 * sigmaR * sigmaR * 3); // per-channel sigma
  for (let i = 0; i < lut.length; i++) lut[i] = Math.exp(-(i << 2) * k);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const r0 = data[o], g0 = data[o + 1], b0 = data[o + 2];
      let sr = 0, sg = 0, sb = 0, ws = 0;
      for (let j = -R; j <= R; j++) {
        const yy = y + j;
        if (yy < 0 || yy >= h) continue;
        for (let i = -R; i <= R; i++) {
          const xx = x + i;
          if (xx < 0 || xx >= w) continue;
          const q = (yy * w + xx) * 4;
          if (data[q + 3] < 128 !== data[o + 3] < 128) continue;
          const dr = data[q] - r0, dg = data[q + 1] - g0, db = data[q + 2] - b0;
          const wt = sw[(j + R) * size + i + R] * lut[(dr * dr + dg * dg + db * db) >> 2];
          sr += data[q] * wt; sg += data[q + 1] * wt; sb += data[q + 2] * wt; ws += wt;
        }
      }
      out[o] = sr / ws; out[o + 1] = sg / ws; out[o + 2] = sb / ws; out[o + 3] = data[o + 3];
    }
  }
  return out;
}

function lanczos(x, a) {
  if (x === 0) return 1;
  if (x <= -a || x >= a) return 0;
  const px = Math.PI * x;
  return (a * Math.sin(px) * Math.sin(px / a)) / (px * px);
}

/**
 * "Preserve details" enlargement: Lanczos-3 resampling (keeps fine texture
 * and thin lines crisp) with anti-ringing — every output value is clamped to
 * the range of the 2×2 source pixels around it, so sharp edges get no halos.
 * Premultiplied alpha.
 */
export function resizePreserveDetails(data, w, h, W, H) {
  const a = 3;
  const src = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const al = data[i * 4 + 3] / 255;
    src[i * 4] = data[i * 4] * al; src[i * 4 + 1] = data[i * 4 + 1] * al; src[i * 4 + 2] = data[i * 4 + 2] * al; src[i * 4 + 3] = data[i * 4 + 3];
  }
  const taps = 2 * a;
  const weights = (n, m) => {
    const scale = n / m;
    const idx = new Int32Array(m * taps), wts = new Float32Array(m * taps);
    for (let d = 0; d < m; d++) {
      const s = (d + 0.5) * scale - 0.5, f = Math.floor(s);
      let sum = 0;
      for (let k = 0; k < taps; k++) {
        const j = f - a + 1 + k;
        const wv = lanczos(s - j, a);
        idx[d * taps + k] = Math.min(n - 1, Math.max(0, j));
        wts[d * taps + k] = wv;
        sum += wv;
      }
      for (let k = 0; k < taps; k++) wts[d * taps + k] /= sum;
    }
    return { idx, wts };
  };
  const hx = weights(w, W), vy = weights(h, H);
  const tmp = new Float32Array(W * h * 4);
  for (let y = 0; y < h; y++) for (let d = 0; d < W; d++) {
    const o = (y * W + d) * 4;
    for (let k = 0; k < taps; k++) {
      const q = (y * w + hx.idx[d * taps + k]) * 4, wt = hx.wts[d * taps + k];
      tmp[o] += src[q] * wt; tmp[o + 1] += src[q + 1] * wt; tmp[o + 2] += src[q + 2] * wt; tmp[o + 3] += src[q + 3] * wt;
    }
  }
  const out = new Uint8ClampedArray(W * H * 4);
  const acc = new Float32Array(4);
  for (let d = 0; d < H; d++) {
    const sy = (d + 0.5) * (h / H) - 0.5;
    const y0 = Math.min(h - 1, Math.max(0, Math.floor(sy))), y1 = Math.min(h - 1, y0 + 1);
    for (let x = 0; x < W; x++) {
      acc.fill(0);
      for (let k = 0; k < taps; k++) {
        const q = (vy.idx[d * taps + k] * W + x) * 4, wt = vy.wts[d * taps + k];
        acc[0] += tmp[q] * wt; acc[1] += tmp[q + 1] * wt; acc[2] += tmp[q + 2] * wt; acc[3] += tmp[q + 3] * wt;
      }
      const sx = (x + 0.5) * (w / W) - 0.5;
      const x0 = Math.min(w - 1, Math.max(0, Math.floor(sx))), x1 = Math.min(w - 1, x0 + 1);
      const n0 = (y0 * w + x0) * 4, n1 = (y0 * w + x1) * 4, n2 = (y1 * w + x0) * 4, n3 = (y1 * w + x1) * 4;
      for (let c = 0; c < 4; c++) {
        const lo = Math.min(src[n0 + c], src[n1 + c], src[n2 + c], src[n3 + c]);
        const hi = Math.max(src[n0 + c], src[n1 + c], src[n2 + c], src[n3 + c]);
        acc[c] = acc[c] < lo ? lo : acc[c] > hi ? hi : acc[c];
      }
      const o = (d * W + x) * 4;
      const al = Math.max(0, Math.min(255, acc[3]));
      out[o + 3] = al;
      if (al > 0) { const inv = 255 / al; out[o] = acc[0] * inv; out[o + 1] = acc[1] * inv; out[o + 2] = acc[2] * inv; }
    }
  }
  return out;
}

function cubicWeights(t) {
  // Catmull-Rom (sharp, little blur)
  const t2 = t * t, t3 = t2 * t;
  return [
    -0.5 * t3 + t2 - 0.5 * t,
    1.5 * t3 - 2.5 * t2 + 1,
    -1.5 * t3 + 2 * t2 + 0.5 * t,
    0.5 * t3 - 0.5 * t2,
  ];
}

/** Separable bicubic resize with premultiplied alpha. */
export function resizeBicubic(data, w, h, W, H) {
  // premultiply into float
  const src = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = data[i * 4 + 3] / 255;
    src[i * 4] = data[i * 4] * a; src[i * 4 + 1] = data[i * 4 + 1] * a; src[i * 4 + 2] = data[i * 4 + 2] * a; src[i * 4 + 3] = data[i * 4 + 3];
  }
  const pass = (inp, iw, ih, ow, horizontal) => {
    const oh = horizontal ? ih : ow, owid = horizontal ? ow : iw;
    const n = horizontal ? iw : ih, m = horizontal ? ow : ow;
    const out = new Float32Array(owid * (horizontal ? ih : ow) * 4);
    const scale = n / m;
    const idx = new Int32Array(m * 4), wts = new Float32Array(m * 4);
    for (let d = 0; d < m; d++) {
      const s = (d + 0.5) * scale - 0.5, f = Math.floor(s);
      const wv = cubicWeights(s - f);
      for (let k = 0; k < 4; k++) { idx[d * 4 + k] = Math.min(n - 1, Math.max(0, f - 1 + k)); wts[d * 4 + k] = wv[k]; }
    }
    if (horizontal) {
      for (let y = 0; y < ih; y++) for (let d = 0; d < m; d++) {
        const o = (y * m + d) * 4;
        for (let k = 0; k < 4; k++) {
          const q = (y * iw + idx[d * 4 + k]) * 4, wt = wts[d * 4 + k];
          out[o] += inp[q] * wt; out[o + 1] += inp[q + 1] * wt; out[o + 2] += inp[q + 2] * wt; out[o + 3] += inp[q + 3] * wt;
        }
      }
    } else {
      for (let d = 0; d < m; d++) for (let x = 0; x < iw; x++) {
        const o = (d * iw + x) * 4;
        for (let k = 0; k < 4; k++) {
          const q = (idx[d * 4 + k] * iw + x) * 4, wt = wts[d * 4 + k];
          out[o] += inp[q] * wt; out[o + 1] += inp[q + 1] * wt; out[o + 2] += inp[q + 2] * wt; out[o + 3] += inp[q + 3] * wt;
        }
      }
    }
    void oh;
    return out;
  };
  const tmp = pass(src, w, h, W, true); // W × h
  const res = pass(tmp, W, h, H, false); // W × H
  const out = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const a = Math.max(0, Math.min(255, res[i * 4 + 3]));
    out[i * 4 + 3] = a;
    if (a > 0) {
      const inv = 255 / a;
      out[i * 4] = res[i * 4] * inv; out[i * 4 + 1] = res[i * 4 + 1] * inv; out[i * 4 + 2] = res[i * 4 + 2] * inv;
    }
  }
  return out;
}

/**
 * Masked Gaussian blur of RGBA data: only pixels with mask[p] = 1 contribute,
 * so flat areas are smoothed without bleeding color across real edges. Used to
 * turn noisy soft-gradient cuts into clean iso-lines (a "levels" threshold on
 * a smoothed image). Returns a new RGBA array; unmasked pixels keep their own.
 */
export function maskedBlur(data, mask, W, H, sigma) {
  const N = W * H, r = Math.max(1, Math.ceil(sigma * 2.5));
  const k = new Float32Array(2 * r + 1);
  for (let i = -r; i <= r; i++) k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  const src = new Float32Array(N * 4); // r,g,b,weight
  for (let p = 0; p < N; p++) if (mask[p]) { src[p * 4] = data[p * 4]; src[p * 4 + 1] = data[p * 4 + 1]; src[p * 4 + 2] = data[p * 4 + 2]; src[p * 4 + 3] = 1; }
  const tmp = new Float32Array(N * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let a = 0, b = 0, c = 0, w = 0;
    for (let i = -r; i <= r; i++) {
      const xx = x + i; if (xx < 0 || xx >= W) continue;
      const q = (y * W + xx) * 4, kw = k[i + r];
      a += src[q] * kw; b += src[q + 1] * kw; c += src[q + 2] * kw; w += src[q + 3] * kw;
    }
    const o = (y * W + x) * 4; tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c; tmp[o + 3] = w;
  }
  const out = Uint8ClampedArray.from(data);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x; if (!mask[p]) continue;
    let a = 0, b = 0, c = 0, w = 0;
    for (let i = -r; i <= r; i++) {
      const yy = y + i; if (yy < 0 || yy >= H) continue;
      const q = (yy * W + x) * 4, kw = k[i + r];
      a += tmp[q] * kw; b += tmp[q + 1] * kw; c += tmp[q + 2] * kw; w += tmp[q + 3] * kw;
    }
    if (w > 1e-6) { out[p * 4] = a / w; out[p * 4 + 1] = b / w; out[p * 4 + 2] = c / w; }
  }
  return out;
}

/**
 * Shock filter (Kramer–Bruckner form): un-blurs edges without ringing. Where
 * the smoothed image is concave (the bright side of a transition) a pixel
 * takes the local maximum, where it is convex (the dark side) the local
 * minimum, so every blurred ramp collapses to a clean step at its inflection
 * line — the classical edge location. A feature only a pixel wide, whose color
 * blur had diluted into a ragged slope, becomes an even plateau. Only pixels on
 * a real transition (smoothed gradient above `minGrad`) are touched, so flat
 * areas and gentle gradients stay exactly as they are. Each channel is driven
 * by the same sign map (from luma) so no color fringes appear.
 */
export function shockSharpen(data, W, H, { sigma = 1.5, iters = 4, minGrad = 2.5, sparse = false } = {}) {
  const N = W * H;
  const r = Math.max(1, Math.ceil(sigma * 2.5)), kern = new Float32Array(2 * r + 1);
  let ks = 0;
  for (let i = -r; i <= r; i++) ks += kern[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < kern.length; i++) kern[i] /= ks;
  // smoothed luma
  const lum = new Float32Array(N), tmp = new Float32Array(N);
  for (let p = 0; p < N; p++) lum[p] = 0.299 * data[p * 4] + 0.587 * data[p * 4 + 1] + 0.114 * data[p * 4 + 2];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let a = 0;
    for (let i = -r; i <= r; i++) { const xx = x + i < 0 ? 0 : x + i >= W ? W - 1 : x + i; a += lum[y * W + xx] * kern[i + r]; }
    tmp[y * W + x] = a;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let a = 0;
    for (let i = -r; i <= r; i++) { const yy = y + i < 0 ? 0 : y + i >= H ? H - 1 : y + i; a += tmp[yy * W + x] * kern[i + r]; }
    lum[y * W + x] = a;
  }
  // sign of the second derivative along the gradient; 0 away from transitions
  const sign = new Int8Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const p = y * W + x;
    const gx = (lum[p + 1] - lum[p - 1]) / 2, gy = (lum[p + W] - lum[p - W]) / 2, g2 = gx * gx + gy * gy;
    if (g2 < minGrad * minGrad) continue;
    const uxx = lum[p + 1] - 2 * lum[p] + lum[p - 1], uyy = lum[p + W] - 2 * lum[p] + lum[p - W];
    const uxy = (lum[p + W + 1] - lum[p + W - 1] - lum[p - W + 1] + lum[p - W - 1]) / 4;
    const d2 = (gx * gx * uxx + 2 * gx * gy * uxy + gy * gy * uyy) / g2;
    sign[p] = d2 < 0 ? -1 : d2 > 0 ? 1 : 0;
  }
  // morphological shock, all channels follow the luma ordering of their neighbours.
  // Only pixels on a transition are visited; the result is returned sparsely.
  let n = 0;
  for (let p = 0; p < N; p++) if (sign[p]) n++;
  const act = new Int32Array(n);
  for (let p = 0, i = 0; p < N; p++) if (sign[p]) act[i++] = p;
  const cur = Uint8ClampedArray.from(data), pick = new Int32Array(n);
  const L = (q) => 0.299 * cur[q] + 0.587 * cur[q + 1] + 0.114 * cur[q + 2];
  for (let it = 0; it < iters; it++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      const p = act[i], s = sign[p];
      let best = p, bl = L(p * 4);
      for (const q of [p - 1, p + 1, p - W, p + W]) {
        const l = L(q * 4);
        if (s < 0 ? l > bl : l < bl) { bl = l; best = q; }
      }
      pick[i] = best;
      if (best !== p) changed++;
    }
    if (!changed) break;
    // read all sources before writing any (pick values first, then apply)
    const vals = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) { const q = pick[i] * 4; vals[i * 3] = cur[q]; vals[i * 3 + 1] = cur[q + 1]; vals[i * 3 + 2] = cur[q + 2]; }
    for (let i = 0; i < n; i++) { const o = act[i] * 4; cur[o] = vals[i * 3]; cur[o + 1] = vals[i * 3 + 1]; cur[o + 2] = vals[i * 3 + 2]; }
  }
  if (!sparse) return cur;
  let m = 0;
  for (let i = 0; i < n; i++) { const o = act[i] * 4; if (cur[o] !== data[o] || cur[o + 1] !== data[o + 1] || cur[o + 2] !== data[o + 2]) m++; }
  const idx = new Int32Array(m), rgb = new Uint8Array(m * 3);
  for (let i = 0, j = 0; i < n; i++) {
    const o = act[i] * 4;
    if (cur[o] !== data[o] || cur[o + 1] !== data[o + 1] || cur[o + 2] !== data[o + 2]) { idx[j] = act[i]; rgb[j * 3] = cur[o]; rgb[j * 3 + 1] = cur[o + 1]; rgb[j * 3 + 2] = cur[o + 2]; j++; }
  }
  return { idx, rgb };
}
