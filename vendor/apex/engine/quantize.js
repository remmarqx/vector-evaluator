// Palette extraction: k-means++ in OKLab on a pixel sample, then merge near-duplicates.

function rng(seed) {
  return function () {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function d2(a, i, b, j) {
  const x = a[i] - b[j], y = a[i + 1] - b[j + 1], z = a[i + 2] - b[j + 2];
  return x * x + y * y + z * z;
}

/**
 * @returns {{centers: Float32Array, k: number}}
 */
export function buildPalette(lab, opaque, n, maxK, mergeThr) {
  const rand = rng(1234567);
  const maxSamples = 60000;
  const step = Math.max(1, n / maxSamples);
  const idx = [];
  for (let pos = rand() * step; pos < n; pos += step * (0.5 + rand())) {
    const i = pos | 0;
    if (!opaque || opaque[i]) idx.push(i);
  }
  const m = idx.length;
  if (m === 0) return { centers: new Float32Array(0), k: 0 };
  const S = new Float32Array(m * 3);
  for (let i = 0; i < m; i++) {
    const o = idx[i] * 3;
    S[i * 3] = lab[o]; S[i * 3 + 1] = lab[o + 1]; S[i * 3 + 2] = lab[o + 2];
  }

  // k-means++ seeding
  const C = [];
  let first = (rand() * m) | 0;
  C.push(S[first * 3], S[first * 3 + 1], S[first * 3 + 2]);
  const dist = new Float64Array(m);
  for (let i = 0; i < m; i++) dist[i] = d2(S, i * 3, C, 0);
  while (C.length / 3 < maxK) {
    let sum = 0;
    for (let i = 0; i < m; i++) sum += dist[i];
    if (sum <= 1e-9) break;
    let r = rand() * sum, pick = m - 1;
    for (let i = 0; i < m; i++) { r -= dist[i]; if (r <= 0) { pick = i; break; } }
    const co = C.length;
    C.push(S[pick * 3], S[pick * 3 + 1], S[pick * 3 + 2]);
    for (let i = 0; i < m; i++) { const d = d2(S, i * 3, C, co); if (d < dist[i]) dist[i] = d; }
  }
  let k = C.length / 3;
  let centers = Float32Array.from(C);

  // Lloyd iterations on the sample
  const assign = new Int32Array(m);
  let counts = new Float64Array(k);
  for (let it = 0; it < 16; it++) {
    const sums = new Float64Array(k * 3);
    counts = new Float64Array(k);
    let moved = 0;
    for (let i = 0; i < m; i++) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < k; c++) { const d = d2(S, i * 3, centers, c * 3); if (d < bd) { bd = d; best = c; } }
      if (assign[i] !== best) moved++;
      assign[i] = best; counts[best]++;
      sums[best * 3] += S[i * 3]; sums[best * 3 + 1] += S[i * 3 + 1]; sums[best * 3 + 2] += S[i * 3 + 2];
    }
    for (let c = 0; c < k; c++) if (counts[c] > 0) {
      centers[c * 3] = sums[c * 3] / counts[c];
      centers[c * 3 + 1] = sums[c * 3 + 1] / counts[c];
      centers[c * 3 + 2] = sums[c * 3 + 2] / counts[c];
    }
    if (it > 0 && moved === 0) break;
  }

  // Merge clusters closer than the threshold (weighted by population)
  let list = [];
  for (let c = 0; c < k; c++) if (counts[c] > 0) list.push({ l: centers[c * 3], a: centers[c * 3 + 1], b: centers[c * 3 + 2], w: counts[c] });
  const thr2 = mergeThr * mergeThr;
  for (;;) {
    let bi = -1, bj = -1, bd = thr2;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const p = list[i], q = list[j];
      // OKLab stretches near-black colors apart; in artwork they read as one black
      const f = Math.min(1, Math.max(0.3, (p.l + q.l) / 2 / 0.35));
      const d = ((p.l - q.l) ** 2 + (p.a - q.a) ** 2 + (p.b - q.b) ** 2) * f * f;
      if (d < bd) { bd = d; bi = i; bj = j; }
    }
    if (bi < 0) break;
    const p = list[bi], q = list[bj], w = p.w + q.w;
    list[bi] = { l: (p.l * p.w + q.l * q.w) / w, a: (p.a * p.w + q.a * q.w) / w, b: (p.b * p.w + q.b * q.w) / w, w };
    list.splice(bj, 1);
  }
  k = list.length;
  centers = new Float32Array(k * 3);
  list.forEach((c, i) => { centers[i * 3] = c.l; centers[i * 3 + 1] = c.a; centers[i * 3 + 2] = c.b; });
  return { centers, k };
}

/**
 * Nearest-center label per pixel; -1 for transparent pixels. Chroma counts
 * double: in flat artwork a hue cast (light grey turning cream) is far more
 * visible than a small lightness shift.
 */
export function assignLabels(lab, opaque, n, centers, k, out, CW = 4) {
  const labels = out || new Int32Array(n);
  let pl = NaN, pa = NaN, pb = NaN, plab = -1;
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    if (opaque && !opaque[i]) { labels[i] = -1; continue; }
    const L = lab[o], A = lab[o + 1], B = lab[o + 2];
    if (L === pl && A === pa && B === pb) { labels[i] = plab; continue; }
    let best = 0, bd = Infinity;
    for (let c = 0, co = 0; c < k; c++, co += 3) {
      const x = L - centers[co], y = A - centers[co + 1], z = B - centers[co + 2];
      const d = x * x + CW * (y * y + z * z);
      if (d < bd) { bd = d; best = c; }
    }
    labels[i] = best; pl = L; pa = A; pb = B; plab = best;
  }
  return labels;
}

/** Recompute centers as the mean of their assigned pixels (empty clusters keep their center). */
export function recomputeCenters(lab, labels, n, centers, k) {
  const sums = new Float64Array(k * 3), cnt = new Float64Array(k);
  for (let i = 0, o = 0; i < n; i++, o += 3) {
    const c = labels[i];
    if (c < 0) continue;
    cnt[c]++; sums[c * 3] += lab[o]; sums[c * 3 + 1] += lab[o + 1]; sums[c * 3 + 2] += lab[o + 2];
  }
  const out = Float32Array.from(centers);
  for (let c = 0; c < k; c++) if (cnt[c] > 0) {
    out[c * 3] = sums[c * 3] / cnt[c]; out[c * 3 + 1] = sums[c * 3 + 1] / cnt[c]; out[c * 3 + 2] = sums[c * 3 + 2] / cnt[c];
  }
  return out;
}

/**
 * Palette by mode finding: every local peak of the color histogram (OKLab,
 * 0.025 bins, solid pixels only) with enough pixels behind it is an ink —
 * however small its share of the image. Unlike k-means, which spends its
 * clusters on large areas, this keeps small but distinct colors such as a
 * pale highlight band. Peaks closer than mergeThr are merged; if more than maxK
 * remain, the most similar are merged until maxK are left.
 */
export function buildPaletteModes(lab, mask, n, maxK, mergeThr, minCount, CW = 1) {
  const STEP = 0.025, NA = 29, NL = 41, OFF = 0.35;
  const NB = NL * NA * NA;
  const cnt = new Float64Array(NB), sl = new Float64Array(NB), sa = new Float64Array(NB), sb = new Float64Array(NB);
  const binOf = (L, A, B) => {
    const i = Math.min(NL - 1, Math.max(0, Math.round(L / STEP)));
    const j = Math.min(NA - 1, Math.max(0, Math.round((A + OFF) / STEP)));
    const k = Math.min(NA - 1, Math.max(0, Math.round((B + OFF) / STEP)));
    return (i * NA + j) * NA + k;
  };
  for (let p = 0, o = 0; p < n; p++, o += 3) {
    if (mask && !mask[p]) continue;
    const b = binOf(lab[o], lab[o + 1], lab[o + 2]);
    cnt[b]++; sl[b] += lab[o]; sa[b] += lab[o + 1]; sb[b] += lab[o + 2];
  }
  const peaks = [];
  for (let i = 0; i < NL; i++) for (let j = 0; j < NA; j++) for (let k = 0; k < NA; k++) {
    const b = (i * NA + j) * NA + k, c = cnt[b];
    if (!c) continue;
    let isPeak = true, nc = 0, nl = 0, na = 0, nbb = 0;
    for (let di = -1; di <= 1 && isPeak; di++) for (let dj = -1; dj <= 1 && isPeak; dj++) for (let dk = -1; dk <= 1; dk++) {
      const ii = i + di, jj = j + dj, kk = k + dk;
      if (ii < 0 || jj < 0 || kk < 0 || ii >= NL || jj >= NA || kk >= NA) continue;
      const q = (ii * NA + jj) * NA + kk;
      // strict on one side, non-strict on the other, so plateaus yield one peak
      if (q < b ? cnt[q] >= c : cnt[q] > c) { isPeak = false; break; }
      nc += cnt[q]; nl += sl[q]; na += sa[q]; nbb += sb[q];
    }
    if (isPeak && nc >= minCount) peaks.push({ l: nl / nc, a: na / nc, b: nbb / nc, w: nc });
  }
  peaks.sort((x, y) => y.w - x.w);
  // merge near-duplicates (near-blacks read as one, as in buildPalette)
  const list = [];
  for (const p of peaks) {
    let merged = false;
    for (const q of list) {
      const f = Math.min(1, Math.max(0.3, (p.l + q.l) / 2 / 0.35));
      // near-duplicates by plain distance (one ink's noise makes two peaks); with CW > 1 a pair that
      // differs clearly in hue is kept apart (skin and a gold button are not one color)
      const d = Math.sqrt((p.l - q.l) ** 2 + (p.a - q.a) ** 2 + (p.b - q.b) ** 2) * f;
      if (CW > 1 && Math.sqrt((p.l - q.l) ** 2 + CW * ((p.a - q.a) ** 2 + (p.b - q.b) ** 2)) * f >= 1.5 * mergeThr) continue;
      if (d < mergeThr) { const w = p.w + q.w; q.l = (q.l * q.w + p.l * p.w) / w; q.a = (q.a * q.w + p.a * p.w) / w; q.b = (q.b * q.w + p.b * p.w) / w; q.w = w; merged = true; break; }
    }
    if (!merged) list.push({ ...p });
  }
  // More inks than colors allowed: the most similar two are merged, again and again, until the
  // count fits. Keeping the best supported ones instead drops a small but distinct ink (a skin
  // shadow) while near-identical large ones (three light greys) all stay, and the dropped ink's
  // pixels then scatter over whatever unrelated colors are nearest. With CW > 1 a difference in
  // hue counts for more than one in lightness (a light blue is not a light grey). Size counts only a little:
  // of two equally similar pairs, the one with the smaller member goes first.
  const keep = list.map((c) => ({ ...c }));
  while (keep.length > Math.max(1, maxK)) {
    let bi = -1, bj = -1, best = Infinity;
    for (let i = 0; i < keep.length; i++) for (let j = i + 1; j < keep.length; j++) {
      const p = keep[i], q = keep[j], f = Math.min(1, Math.max(0.3, (p.l + q.l) / 2 / 0.35));
      const cost = Math.sqrt((p.l - q.l) ** 2 + CW * ((p.a - q.a) ** 2 + (p.b - q.b) ** 2)) * f * Math.pow(Math.min(p.w, q.w), 0.2);
      if (cost < best) { best = cost; bi = i; bj = j; }
    }
    // the merged color is the larger ink's own color, not a mixture of the two: a real ink keeps
    // clean edges against its neighbours, an invented in-between color does not
    const p = keep[bi], q = keep[bj], big = p.w >= q.w ? p : q;
    p.l = big.l; p.a = big.a; p.b = big.b; p.w += q.w;
    keep.splice(bj, 1);
  }
  const centers = new Float32Array(keep.length * 3);
  keep.forEach((c, i) => { centers[i * 3] = c.l; centers[i * 3 + 1] = c.a; centers[i * 3 + 2] = c.b; });
  return { centers, k: keep.length };
}
