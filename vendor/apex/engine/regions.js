// Region-level cleanup on the color label map: connected components,
// anti-alias blend dissolving, and speckle merging.

import { mixPaths, pathDist2 } from './color.js';

/** 4-connected components of equal labels. */
export function components(labels, W, H) {
  const N = W * H;
  const comp = new Int32Array(N).fill(-1);
  const stack = new Int32Array(N);
  const area = [], lab = [];
  let n = 0;
  for (let s = 0; s < N; s++) {
    if (comp[s] !== -1) continue;
    const L = labels[s];
    comp[s] = n;
    let sp = 0, a = 0;
    stack[sp++] = s;
    while (sp > 0) {
      const p = stack[--sp];
      a++;
      const y = (p / W) | 0, x = p - y * W;
      let q;
      if (x > 0 && comp[(q = p - 1)] === -1 && labels[q] === L) { comp[q] = n; stack[sp++] = q; }
      if (x < W - 1 && comp[(q = p + 1)] === -1 && labels[q] === L) { comp[q] = n; stack[sp++] = q; }
      if (y > 0 && comp[(q = p - W)] === -1 && labels[q] === L) { comp[q] = n; stack[sp++] = q; }
      if (y < H - 1 && comp[(q = p + W)] === -1 && labels[q] === L) { comp[q] = n; stack[sp++] = q; }
    }
    area.push(a); lab.push(L); n++;
  }
  return { comp, n, area: Int32Array.from(area), label: Int32Array.from(lab) };
}

function pixelLists(comp, n, N) {
  const start = new Int32Array(n + 1);
  for (let p = 0; p < N; p++) start[comp[p] + 1]++;
  for (let c = 0; c < n; c++) start[c + 1] += start[c];
  const fill = start.slice(0, n);
  const pix = new Int32Array(N);
  for (let p = 0; p < N; p++) pix[fill[comp[p]]++] = p;
  return { start, pix };
}

function forNeighbors(p, W, H, fn) {
  const y = (p / W) | 0, x = p - y * W;
  if (x > 0) fn(p - 1);
  if (x < W - 1) fn(p + 1);
  if (y > 0) fn(p - W);
  if (y < H - 1) fn(p + W);
}

function cdist(P, a, b) {
  if (a === b) return 0;
  if (a < 0 || b < 0) return a < 0 && b < 0 ? 0 : 10;
  const x = P[a * 3] - P[b * 3], y = P[a * 3 + 1] - P[b * 3 + 1], z = P[a * 3 + 2] - P[b * 3 + 2];
  return Math.sqrt(x * x + y * y + z * z);
}

/** Is color c (approximately) a mix of colors a and b? */
function isBlend(P, c, a, b) {
  const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
  const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
  const len2 = ux * ux + uy * uy + uz * uz;
  if (len2 < 1e-6) return false;
  const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
  const t = (vx * ux + vy * uy + vz * uz) / len2;
  if (t < 0.02 || t > 0.98) return false;
  const dx = vx - t * ux, dy = vy - t * uy, dz = vz - t * uz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz) < 0.04 + 0.2 * Math.sqrt(len2);
}

/**
 * Anti-aliasing produces thin strips of in-between colors along edges.
 * Find thin components whose color is a blend of the colors around them and
 * reassign each of their pixels to the nearest surrounding color — effectively
 * thresholding the edge at its midpoint (sub-pixel accurate on upscaled input).
 */
export function dissolveBlends(labels, lab, W, H, P, thinThr, smallArea = 0) {
  const N = W * H;
  const { comp, n, area, label } = components(labels, W, H);
  const per = new Int32Array(n);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const p = row + x, c = comp[p];
      if (x < W - 1 && comp[p + 1] !== c) { per[c]++; per[comp[p + 1]]++; }
      if (y < H - 1 && comp[p + W] !== c) { per[c]++; per[comp[p + W]]++; }
    }
  }
  const thin = new Uint8Array(n);
  let anyThin = false;
  for (let c = 0; c < n; c++) {
    // thin strips, or small blobs (e.g. where fringes pool at sharp tips)
    if (label[c] >= 0 && per[c] > 0 && ((2 * area[c]) / per[c] < thinThr || area[c] < smallArea)) { thin[c] = 1; anyThin = true; }
  }
  if (!anyThin) return 0;
  const { start, pix } = pixelLists(comp, n, N);
  const mark = new Int32Array(n).fill(-1);
  const direct = new Array(n), thinNb = new Array(n);
  for (let c = 0; c < n; c++) {
    if (!thin[c]) continue;
    const dl = [], tn = [];
    for (let k = start[c]; k < start[c + 1]; k++) {
      forNeighbors(pix[k], W, H, (q) => {
        const d = comp[q];
        if (d === c || mark[d] === c) return;
        mark[d] = c;
        if (thin[d]) tn.push(d);
        else if (label[d] >= 0 && !dl.includes(label[d])) dl.push(label[d]);
      });
    }
    direct[c] = dl; thinNb[c] = tn;
  }
  // Gradients are often split into several stacked thin bands, so group
  // touching thin components into zones and use the solid colors around the
  // whole zone as candidates.
  const zone = new Int32Array(n);
  for (let c = 0; c < n; c++) zone[c] = c;
  const find = (c) => { while (zone[c] !== c) { zone[c] = zone[zone[c]]; c = zone[c]; } return c; };
  for (let c = 0; c < n; c++) if (thin[c]) for (const t of thinNb[c]) { const a = find(c), b = find(t); if (a !== b) zone[a] = b; }
  const zoneS = new Map();
  for (let c = 0; c < n; c++) {
    if (!thin[c]) continue;
    const z = find(c);
    let S = zoneS.get(z);
    if (!S) zoneS.set(z, (S = []));
    for (const l of direct[c]) if (!S.includes(l)) S.push(l);
  }
  // Candidate colors per zone: the solid colors around it, plus "core" colors
  // of thin features (a hairline is thin all the way through, so its own
  // color never appears as a solid neighbour). Cores are picked greedily as
  // the most extreme member colors that are not a mix of existing candidates.
  const members = new Map();
  for (let c = 0; c < n; c++) {
    if (!thin[c]) continue;
    const z = find(c);
    (members.get(z) || members.set(z, []).get(z)).push(c);
  }
  const explains = (cand, l) => {
    if (cand.includes(l)) return true;
    for (let i = 0; i < cand.length; i++)
      for (let j = i + 1; j < cand.length; j++) if (isBlend(P, l, cand[i], cand[j])) return true;
    return false;
  };
  const zoneCand = new Map();
  for (const [z, list] of members) {
    const cand = zoneS.get(z).slice();
    const U = [];
    for (const c of list) if (!U.includes(label[c])) U.push(label[c]);
    for (let it = 0; it < 6; it++) {
      let pick = -1, pd = -1;
      for (const l of U) {
        if (explains(cand, l)) continue;
        let d = cand.length ? Infinity : 0;
        for (const q of cand) d = Math.min(d, cdist(P, l, q));
        if (!cand.length) for (const q of U) d = Math.max(d, cdist(P, l, q));
        if (d > pd) { pd = d; pick = l; }
      }
      if (pick < 0) break;
      cand.push(pick);
    }
    zoneCand.set(z, cand);
  }

  let dissolved = 0;
  for (let c = 0; c < n; c++) {
    if (!thin[c]) continue;
    const S = zoneCand.get(find(c));
    if (S.length < 2 || S.includes(label[c]) || !explains(S, label[c])) continue;
    dissolved++;
    for (let k = start[c]; k < start[c + 1]; k++) {
      const p = pix[k], o = p * 3;
      let best = S[0], bd = Infinity;
      for (const l of S) {
        const x = lab[o] - P[l * 3], y = lab[o + 1] - P[l * 3 + 1], z = lab[o + 2] - P[l * 3 + 2];
        const d = x * x + y * y + z * z;
        if (d < bd) { bd = d; best = l; }
      }
      labels[p] = best;
    }
  }
  return dissolved;
}

/** Merge components smaller than minArea into their most similar neighbor. */
export function despeckle(labels, W, H, P, minArea) {
  if (minArea <= 1) return 0;
  const N = W * H;
  const { comp, n, area, label } = components(labels, W, H);
  const order = [];
  for (let c = 0; c < n; c++) if (area[c] < minArea) order.push(c);
  if (!order.length) return 0;
  order.sort((a, b) => area[a] - area[b]);
  const { start, pix } = pixelLists(comp, n, N);
  const parent = new Int32Array(n);
  for (let c = 0; c < n; c++) parent[c] = c;
  const ar = Int32Array.from(area);
  const next = new Int32Array(n).fill(-1);
  const tail = Int32Array.from(parent);
  const find = (c) => { while (parent[c] !== c) { parent[c] = parent[parent[c]]; c = parent[c]; } return c; };
  const mark = new Int32Array(n).fill(-1), cnt = new Int32Array(n);
  let stamp = 0, merged = 0;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const c of order) {
      if (parent[c] !== c || ar[c] >= minArea) continue;
      const st = ++stamp, cands = [];
      for (let m = c; m !== -1; m = next[m]) {
        for (let k = start[m]; k < start[m + 1]; k++) {
          forNeighbors(pix[k], W, H, (q) => {
            const r = find(comp[q]);
            if (r === c) return;
            if (mark[r] !== st) { mark[r] = st; cnt[r] = 0; cands.push(r); }
            cnt[r]++;
          });
        }
      }
      if (!cands.length) continue;
      let best = -1, bd = Infinity, bc = 0;
      for (const r of cands) {
        const d = cdist(P, label[c], label[r]);
        if (d < bd - 1e-9 || (Math.abs(d - bd) <= 1e-9 && cnt[r] > bc)) { best = r; bd = d; bc = cnt[r]; }
      }
      parent[c] = best;
      ar[best] += ar[c];
      next[tail[best]] = c;
      tail[best] = tail[c];
      changed = true;
      merged++;
    }
    if (!changed) break;
  }
  for (let p = 0; p < N; p++) labels[p] = label[find(comp[p])];
  return merged;
}

/**
 * Palette consolidation. A minor color that is a blend of two larger colors
 * AND borders both of them is a transition fringe (anti-aliasing, compression,
 * upsampling), not a real ink: its pixels are split between the two colors at
 * the 50% point. A thin real line — e.g. a watermark outline over black — is
 * also a "blend" but only touches one side, so it is kept. Minor colors that
 * are near-duplicates of a neighbour they mostly touch are merged into it.
 * Returns the number of colors removed.
 */
export function consolidatePalette(labels, lab, W, H, P, k, { minorFrac = 0.015, tinyFrac = 0.0025, maxResidual = 0.05, touchFrac = 0.25, dupDist = 0.12, maxWidth = 5, protect = null, radius = 6, changed = null, aliveOut = null, interleave = null, dilution = 0.3, origin = null, targets = null, flatSpread = 0, flatArea = 72, flatWidth = 6, flatLog = null } = {}) {
  const N = W * H;
  const alive = new Uint8Array(k).fill(1);
  let removed = 0, pieceTo = null;
  const cd = (a, b) => {
    const x = P[a * 3] - P[b * 3], y = P[a * 3 + 1] - P[b * 3 + 1], z = P[a * 3 + 2] - P[b * 3 + 2];
    // near-blacks read as one, as in palette merging
    const f = Math.min(1, Math.max(0.3, (P[a * 3] + P[b * 3]) / 2 / 0.35));
    return f * Math.sqrt(x * x + 4 * (y * y + z * z));
  };
  for (let iter = 0; iter < 24; iter++) {
    const area = new Float64Array(k), per = new Float64Array(k), adj = new Float64Array(k * k);
    const msum = new Float64Array(k * 3); // mean color of ALL pixels of each label (cores and diluted flanks)
    let total = 0;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const p = row + x, a = labels[p];
        if (a < 0) continue;
        area[a]++; total++;
        msum[a * 3] += lab[p * 3]; msum[a * 3 + 1] += lab[p * 3 + 1]; msum[a * 3 + 2] += lab[p * 3 + 2];
        if (x < W - 1) { const b = labels[p + 1]; if (b !== a && b >= 0) { adj[a * k + b]++; adj[b * k + a]++; per[a]++; per[b]++; } }
        if (y < H - 1) { const b = labels[p + W]; if (b !== a && b >= 0) { adj[a * k + b]++; adj[b * k + a]++; per[a]++; per[b]++; } }
      }
    }
    // smallest minor color first
    const order = [];
    for (let c = 0; c < k; c++) if (alive[c] && area[c] > 0 && area[c] < minorFrac * total) order.push(c);
    order.sort((a, b) => area[a] - area[b]);
    let action = null;
    for (const c of order) {
      if (!per[c]) continue;
      const prot = !!(protect && protect[c]); // detected thin-line color
      // transition fringe: thin on average (real inks, e.g. a darker shade
      // band, are wider), lying between two larger colors and touching both
      const thin = (2 * area[c]) / per[c] < maxWidth;
      let best = null, bs = maxResidual;
      for (let a = 0; a < k; a++) {
        if (a === c || !alive[a] || area[a] <= area[c] || adj[c * k + a] < touchFrac * per[c]) continue;
        for (let b = a + 1; b < k; b++) {
          if (b === c || !alive[b] || area[b] <= area[c] || adj[c * k + b] < touchFrac * per[c]) continue;
          const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
          const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
          const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
          const L2 = ux * ux + uy * uy + uz * uz;
          const t = L2 > 1e-12 ? (vx * ux + vy * uy + vz * uz) / L2 : 0;
          if (t < 0.05 || t > 0.95) continue;
          const r = Math.hypot(vx - t * ux, vy - t * uy, vz - t * uz);
          if (r < bs) { bs = r; best = [a, b]; }
        }
      }
      if (best && thin) { action = { c, to: best }; break; }
      // Diluted twin: a narrow band never shows its full color, blur mixes in
      // its neighbours. If c is an existing color A with at most ~30% of a color
      // B that c borders mixed in, it is A (a dark rim around a letter is the
      // same dark red as the shadow elsewhere), even though c never touches A.
      if ((2 * area[c]) / per[c] < 2 * maxWidth) {
        let da = -1, dr = 0.03;
        for (let a = 0; a < k; a++) {
          // c cannot be the very color that surrounds it (it would be invisible)
          if (a === c || !alive[a] || area[a] <= area[c] || adj[c * k + a] >= touchFrac * per[c]) continue;
          // a neutral grey is not a diluted blue-grey (tint is a different ink among light near-neutrals)
          if (P[c * 3] > 0.45 && P[a * 3] > 0.45 && Math.hypot(P[c * 3 + 1], P[c * 3 + 2]) < 0.06 && Math.hypot(P[a * 3 + 1], P[a * 3 + 2]) < 0.06 && Math.hypot(P[c * 3 + 1] - P[a * 3 + 1], P[c * 3 + 2] - P[a * 3 + 2]) > 0.01) continue;
          for (let b = 0; b < k; b++) {
            if (b === c || b === a || !alive[b] || adj[c * k + b] < touchFrac * per[c]) continue;
            // only a band squeezed BETWEEN two colors; a line lying on a single background
            // (a faint watermark stroke) keeps its own color, which is how it looks
            if (adj[c * k + b] > 0.7 * per[c]) continue;
            const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
            const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
            // how diluted the band really is: its typical pixel, not its cleanest core
            const vx = msum[c * 3] / area[c] - ax, vy = msum[c * 3 + 1] / area[c] - ay, vz = msum[c * 3 + 2] / area[c] - az;
            const L2 = ux * ux + uy * uy + uz * uz;
            if (L2 < 1e-6) continue;
            const t = (vx * ux + vy * uy + vz * uz) / L2;
            if (t < 0.02 || t > dilution) continue;
            const r = Math.hypot(vx - t * ux, 2 * (vy - t * uy), 2 * (vz - t * uz));
            if (r < dr) { dr = r; da = a; }
          }
        }
        if (da >= 0) { action = { c, to: [da] }; break; }
      }
      // near-duplicate of a color it mostly touches
      // wide areas (e.g. a dark-blue shading band) are only merged when truly
      // close; the looser limit is for thin features like a hairline's core
      let nd = -1, nb = thin ? dupDist : Math.min(dupDist, 0.09);
      for (let d = 0; d < k; d++) {
        if (d === c || !alive[d] || area[d] <= area[c]) continue;
        const dd = cd(c, d);
        // among light near-neutrals a tint is a different ink (neutral grey metal vs
        // blue-grey cloth): equal lightness does not make them duplicates
        const ha = P[c * 3 + 1] - P[d * 3 + 1], hb = P[c * 3 + 2] - P[d * 3 + 2];
        if (Math.hypot(ha, hb) > 0.01 && P[c * 3] > 0.45 && P[d * 3] > 0.45 && Math.hypot(P[c * 3 + 1], P[c * 3 + 2]) < 0.06 && Math.hypot(P[d * 3 + 1], P[d * 3 + 2]) < 0.06) continue;
        // very close tones interleaved as patches in one gradient need less shared border
        if (adj[c * k + d] < (dd < 0.08 ? (interleave ?? 0.3) : 0.3) * per[c]) continue;
        if (dd < nb) { nb = dd; nd = d; }
      }
      if (nd >= 0) { action = { c, to: [nd] }; break; }
      // tiny thin color that is neither a detected line nor a real area:
      // split it among the colors it borders
      if (thin && area[c] < (prot ? tinyFrac * 0.2 : tinyFrac) * total) {
        // a fringe is sandwiched between different colors; a real thin line
        // (e.g. a watermark outline) lies mostly on a single background
        let maxTouch = 0;
        for (let d = 0; d < k; d++) if (d !== c) maxTouch = Math.max(maxTouch, adj[c * k + d] / per[c]);
        const to = [];
        for (let d = 0; d < k; d++) if (d !== c && alive[d] && adj[c * k + d] >= 0.1 * per[c]) to.push(d);
        // sub-pixel thin (< ~0.6 source px on average) is always a fringe
        const subPixel = (2 * area[c]) / per[c] < maxWidth * 0.4;
        if (to.length && (maxTouch < 0.5 || subPixel)) { action = { c, to }; break; }
      }
    }
    if (!action) break;
    const { c } = action;
    let { to } = action;
    // The nearest remaining color, if close, is always an option: a removed
    // light grey should become the near-identical light blue-grey, not jump
    // to a far blend endpoint like mid grey.
    let twin = -1, tb = 0.1;
    for (let d = 0; d < k; d++) if (d !== c && alive[d]) { const dd = cd(c, d); if (dd < tb) { tb = dd; twin = d; } }
    if (twin >= 0 && to.length > 1 && !to.includes(twin)) to = [...to, twin];
    // Each pixel only considers colors actually present around it: the color
    // being removed may border orange somewhere else in the image, but a pixel
    // of a pink line over black must become pink or black, never orange.
    const snap = to.length === 1 ? null : Int32Array.from(labels);
    const found = new Int32Array(16);
    if (targets) targets[c] = to;
    // One piece, one color. Splitting at the half-way point is right for a fringe, whose pixels
    // run from one color to the other across its width. A piece of the removed color that is
    // flat (a shape painted in a tone half way between two inks) has no such run: its pixels all
    // sit at the same place between the two, and deciding them one by one hands them out by
    // noise, specks of one color in the other. Where the middle half of a piece's pixels lie
    // within `flatSpread` of the way between the two colors, the whole piece takes the color its
    // median pixel is nearer to. Only surfaces: a piece of at least `flatArea` pixels whose mean
    // width is at least `flatWidth`.
    if (to.length === 2 && flatSpread > 0) {
      if (!pieceTo) pieceTo = new Int32Array(N);
      const [ca, cb] = to, ux = P[cb * 3] - P[ca * 3], uy = 2 * (P[cb * 3 + 1] - P[ca * 3 + 1]), uz = 2 * (P[cb * 3 + 2] - P[ca * 3 + 2]), L2 = ux * ux + uy * uy + uz * uz;
      const stack = [], ts = [];
      for (let p0 = 0; p0 < N; p0++) {
        if (labels[p0] !== c || pieceTo[p0] !== 0) continue;
        const list = [p0]; pieceTo[p0] = -1; stack.push(p0);
        let rim = 0;
        while (stack.length) {
          const p = stack.pop(), y = (p / W) | 0, x = p - y * W;
          for (const q of [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1]) { if (q < 0 || labels[q] !== c) { rim++; continue; } if (pieceTo[q] === 0) { pieceTo[q] = -1; list.push(q); stack.push(q); } }
        }
        // (a surface: big enough and wide enough to show its own color; a thin strip never does,
        // blur mixes its neighbours in, and it stays with the pixel-by-pixel split)
        if (list.length < flatArea || (2 * list.length) / Math.max(1, rim) < flatWidth || !(L2 > 1e-9)) continue;
        ts.length = 0;
        for (const p of list) ts.push(((lab[p * 3] - P[ca * 3]) * ux + 2 * (lab[p * 3 + 1] - P[ca * 3 + 1]) * uy + 2 * (lab[p * 3 + 2] - P[ca * 3 + 2]) * uz) / L2);
        const sorted = Float64Array.from(ts).sort(), n = sorted.length, q1 = sorted[(n * 0.25) | 0], q2 = sorted[(n * 0.5) | 0], q3 = sorted[(n * 0.75) | 0];
        if (q3 - q1 > flatSpread) continue;
        const one = (q2 < 0.5 ? ca : cb) + 1;
        for (const p of list) pieceTo[p] = one;
        if (flatLog) { const p = list[0]; flatLog({ x: p % W, y: (p / W) | 0, area: n, at: q2, spread: q3 - q1, from: c, to: one - 1 }); }
      }
    }
    for (let p = 0; p < N; p++) {
      if (labels[p] !== c) continue;
      if (origin) origin[p] = c;
      if (pieceTo && pieceTo[p] > 0) { labels[p] = pieceTo[p] - 1; pieceTo[p] = 0; if (changed) changed[p] = 1; continue; }
      if (pieceTo) pieceTo[p] = 0;
      if (to.length === 1) { labels[p] = to[0]; if (changed) changed[p] = 1; continue; }
      const y = (p / W) | 0, x = p - y * W, o = p * 3;
      let nf = 0;
      for (let r = 1; r <= radius && nf === 0; r++) {
        for (let j = -r; j <= r; j++) {
          const yy = y + j;
          if (yy < 0 || yy >= H) continue;
          const step = j === -r || j === r ? 1 : 2 * r;
          for (let i = -r; i <= r; i += step) {
            const xx = x + i;
            if (xx < 0 || xx >= W) continue;
            const l = snap[yy * W + xx];
            if (l < 0 || l === c || !alive[l]) continue;
            let seen = false;
            for (let q = 0; q < nf; q++) if (found[q] === l) { seen = true; break; }
            if (!seen && nf < 16) found[nf++] = l;
          }
        }
      }
      // prefer colors that are both nearby and among those it borders
      let cands = to;
      if (nf) {
        const both = [];
        for (let q = 0; q < nf; q++) if (to.includes(found[q])) both.push(found[q]);
        if (twin >= 0 && !both.includes(twin)) both.push(twin);
        cands = both.length ? both : to;
      }
      if (changed) changed[p] = 1;
      let bl = cands[0], bd = Infinity;
      for (const l of cands) {
        const dx = lab[o] - P[l * 3], dy = lab[o + 1] - P[l * 3 + 1], dz = lab[o + 2] - P[l * 3 + 2];
        const d = dx * dx + 4 * (dy * dy + dz * dz);
        if (d < bd) { bd = d; bl = l; }
      }
      labels[p] = bl;
    }
    alive[c] = 0;
    removed++;
  }
  if (aliveOut) aliveOut.set(alive);
  return removed;
}

/**
 * Smooth boundaries inside soft gradients. Where two neighbouring labels are
 * similar tones (OKLab distance < thr), the pixel-by-pixel decision follows
 * noise and zigzags. Re-decide those boundary pixels from a blurred copy of the
 * image (blurred over solid pixels only, so hard edges never bleed in): the
 * contour of a smooth field is a smooth curve. High-contrast edges are untouched.
 */
export function smoothSoftBoundaries(labels, lab, solid, W, H, P, k, { radius = 3, thr = 0.15, iterations = 3 } = {}) {
  const N = W * H;
  // normalized box blur (3 passes ≈ Gaussian) of lab over solid pixels
  let val = new Float32Array(N * 3), wt = new Float32Array(N);
  for (let p = 0; p < N; p++) if (solid[p]) { wt[p] = 1; val[p * 3] = lab[p * 3]; val[p * 3 + 1] = lab[p * 3 + 1]; val[p * 3 + 2] = lab[p * 3 + 2]; }
  const blur1 = (src, ch, horiz) => {
    const out = new Float32Array(src.length), r = radius;
    const len = horiz ? W : H, lines = horiz ? H : W;
    for (let l = 0; l < lines; l++) {
      for (let c = 0; c < ch; c++) {
        let acc = 0;
        const at = (i) => (horiz ? (l * W + i) : (i * W + l)) * ch + c;
        for (let i = -r; i <= r; i++) if (i >= 0 && i < len) acc += src[at(i)];
        for (let i = 0; i < len; i++) {
          out[at(i)] = acc;
          const add = i + r + 1, rem = i - r;
          if (add < len) acc += src[at(add)];
          if (rem >= 0) acc -= src[at(rem)];
        }
      }
    }
    return out;
  };
  for (let pass = 0; pass < 3; pass++) {
    val = blur1(blur1(val, 3, true), 3, false);
    wt = blur1(blur1(wt, 1, true), 1, false);
  }
  const contrast = new Float32Array(k * k);
  for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) {
    contrast[a * k + b] = Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
  }
  let cur = labels, changed = 0;
  const cand = new Int32Array(9);
  for (let it = 0; it < iterations; it++) {
    const next = Int32Array.from(cur);
    let ch = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const p = y * W + x, L = cur[p];
      if (L < 0 || wt[p] < 1e-6) continue;
      let nc = 0;
      for (const q of [p - 1, p + 1, p - W, p + W]) {
        const M = cur[q];
        if (M < 0 || M === L || contrast[L * k + M] >= thr) continue;
        let seen = false;
        for (let i = 0; i < nc; i++) if (cand[i] === M) seen = true;
        if (!seen) cand[nc++] = M;
      }
      if (!nc) continue;
      cand[nc++] = L;
      const w = wt[p], bx = val[p * 3] / w, by = val[p * 3 + 1] / w, bz = val[p * 3 + 2] / w;
      let best = L, bd = Infinity;
      for (let i = 0; i < nc; i++) {
        const c = cand[i];
        const dx = bx - P[c * 3], dy = by - P[c * 3 + 1], dz = bz - P[c * 3 + 2];
        const d = dx * dx + 4 * (dy * dy + dz * dz);
        if (d < bd) { bd = d; best = c; }
      }
      if (best !== L) { next[p] = best; ch++; }
    }
    cur = next; changed += ch;
    if (!ch) break;
  }
  labels.set(cur);
  return changed;
}

/**
 * Halfway cuts in gentle gradients. Where two colors meet in a flat (non-edge)
 * area, each boundary pixel is re-decided by where it sits between those two
 * specific colors in sRGB (the space the image was blended in): below 50% it
 * belongs to one, above to the other. Nearest-color matching with chroma
 * weighting would otherwise hand every in-between pixel to the less saturated
 * color, widening soft highlights (a white flame streak grows into its pale
 * halo). Repeats so boundaries can move more than one pixel.
 */
export function rebalanceFlatBoundaries(labels, rgb, edge, W, H, PR, { iterations = 4, maxContrast = 0.35, P = null, k = 0 } = {}) {
  let moved = 0;
  for (let it = 0; it < iterations; it++) {
    const next = Int32Array.from(labels);
    let ch = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const p = y * W + x, A = labels[p];
      if (A < 0 || (edge && edge[p])) continue;
      const q4 = rgb ? p * 4 : 0;
      let best = A, bestGain = 0;
      for (const q of [p - 1, p + 1, p - W, p + W]) {
        const B = labels[q];
        if (B < 0 || B === A) continue;
        if (P) {
          const dl = P[A * 3] - P[B * 3], da = P[A * 3 + 1] - P[B * 3 + 1], db = P[A * 3 + 2] - P[B * 3 + 2];
          if (Math.sqrt(dl * dl + da * da + db * db) > maxContrast) continue;
        }
        const ar = PR[A * 3], ag = PR[A * 3 + 1], ab = PR[A * 3 + 2];
        const dr = PR[B * 3] - ar, dg = PR[B * 3 + 1] - ag, dbb = PR[B * 3 + 2] - ab;
        const l2 = dr * dr + dg * dg + dbb * dbb;
        if (l2 < 1) continue;
        const t = ((rgb[q4] - ar) * dr + (rgb[q4 + 1] - ag) * dg + (rgb[q4 + 2] - ab) * dbb) / l2;
        if (t > 0.5 && t - 0.5 > bestGain) { bestGain = t - 0.5; best = B; }
      }
      if (best !== A) { next[p] = best; ch++; }
    }
    labels.set(next);
    moved += ch;
    if (!ch) break;
  }
  return moved;
}

/**
 * Piece-level near-twin cleanup. A connected piece of color A that is mostly
 * bordered by a larger piece of a near-identical color B (a patch inside one
 * soft gradient, e.g. neutral grey flecks in a blue-grey glove) joins B. A
 * piece of A surrounded by other colors (a neutral-grey wrench handle) is its
 * own shape and keeps its color, so the palette keeps both tones.
 */
export function absorbTwinPatches(labels, W, H, P, k, { twinDist = 0.08, borderFrac = 0.4, passes = 2, areaRatio = 0.3 } = {}) {
  const cd = (a, b) => {
    const x = P[a * 3] - P[b * 3], y = P[a * 3 + 1] - P[b * 3 + 1], z = P[a * 3 + 2] - P[b * 3 + 2];
    return Math.sqrt(x * x + 4 * (y * y + z * z));
  };
  let total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const cc = components(labels, W, H);
    const { comp, n, area, label } = cc;
    const per = new Float64Array(n);
    const nb = new Map(); // key c*n+d -> shared edges
    const add = (a, b) => { per[a]++; const key = a * n + b; nb.set(key, (nb.get(key) || 0) + 1); };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, a = comp[p];
      if (x < W - 1) { const b = comp[p + 1]; if (b !== a) { add(a, b); add(b, a); } }
      if (y < H - 1) { const b = comp[p + W]; if (b !== a) { add(a, b); add(b, a); } }
    }
    const target = new Int32Array(n).fill(-1);
    for (const [key, cnt] of nb) {
      const a = Math.floor(key / n), b = key - a * n;
      const la = label[a], lb = label[b];
      // only genuine patches: much smaller than the piece they sit in
      if (la < 0 || lb < 0 || la === lb || area[a] > areaRatio * area[b]) continue;
      if (cnt < borderFrac * per[a] || cd(la, lb) >= twinDist) continue;
      if (target[a] < 0 || cnt > (nb.get(a * n + target[a]) || 0)) target[a] = b;
    }
    let ch = 0;
    for (let p = 0; p < W * H; p++) { const t = target[comp[p]]; if (t >= 0) { labels[p] = label[t]; ch++; } }
    total += ch;
    if (!ch) break;
  }
  return total;
}

/**
 * Recolor check, per shape. Geometry decides where a shape is; the source
 * decides its color. For each connected piece, the mean OKLab of its flat
 * (non-edge) source pixels is compared with its own palette color and with the
 * colors of the pieces it touches. If the source under the piece is clearly
 * closer to a neighbour's color, the piece takes that color (a patch that only
 * won its label by a hair inside a soft gradient). A piece whose pixels really
 * are its own color keeps it.
 */
export function recolorPieces(labels, lab, edge, W, H, P, k, { margin = 0.75, enclosedMargin = 1.0, enclosedFrac = 0.5, passes = 2, minFlat = 4, CW = 4, inset = 2, minWidth = 0 } = {}) {
  const N = W * H;
  let Q = P;
  const dist = (l, a, b, c) => {
    const x = l - Q[c * 3], y = a - Q[c * 3 + 1], z = b - Q[c * 3 + 2];
    return Math.sqrt(x * x + CW * (y * y + z * z));
  };
  let total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n, label, area } = components(labels, W, H);
    const sum = new Float64Array(n * 3), cnt = new Int32Array(n);
    // measured on flat pixels; a piece inside a soft gradient may be all "edge",
    // then its interior (pixels at least `inset` away from its border) is used
    const isum = new Float64Array(n * 3), icnt = new Int32Array(n);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, r = comp[p]; if (label[r] < 0) continue;
      if (!edge || !edge[p]) { sum[r * 3] += lab[p * 3]; sum[r * 3 + 1] += lab[p * 3 + 1]; sum[r * 3 + 2] += lab[p * 3 + 2]; cnt[r]++; }
      if (x < inset || y < inset || x >= W - inset || y >= H - inset) continue;
      if (comp[p - inset] !== r || comp[p + inset] !== r || comp[p - inset * W] !== r || comp[p + inset * W] !== r) continue;
      isum[r * 3] += lab[p * 3]; isum[r * 3 + 1] += lab[p * 3 + 1]; isum[r * 3 + 2] += lab[p * 3 + 2]; icnt[r]++;
    }
    for (let r = 0; r < n; r++) if (cnt[r] < minFlat || cnt[r] < 0.25 * icnt[r]) { cnt[r] = icnt[r]; sum[r * 3] = isum[r * 3]; sum[r * 3 + 1] = isum[r * 3 + 1]; sum[r * 3 + 2] = isum[r * 3 + 2]; }
    // compare against what each color will actually be painted with: the mean of its own pixels
    Q = Float64Array.from(P.subarray ? P.subarray(0, k * 3) : P.slice(0, k * 3)); const qn = new Float64Array(k);
    const acc = new Float64Array(k * 3);
    for (let r = 0; r < n; r++) { const c = label[r]; if (c < 0) continue; acc[c * 3] += sum[r * 3]; acc[c * 3 + 1] += sum[r * 3 + 1]; acc[c * 3 + 2] += sum[r * 3 + 2]; qn[c] += cnt[r]; }
    for (let c = 0; c < k; c++) if (qn[c] > 0) { Q[c * 3] = acc[c * 3] / qn[c]; Q[c * 3 + 1] = acc[c * 3 + 1] / qn[c]; Q[c * 3 + 2] = acc[c * 3 + 2] / qn[c]; }
    const seen = new Map(), per = new Float64Array(n);
    const add = (a, b) => { per[a]++; const key = a * n + b; seen.set(key, (seen.get(key) || 0) + 1); };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, a = comp[p];
      if (x < W - 1 && comp[p + 1] !== a) { add(a, comp[p + 1]); add(comp[p + 1], a); }
      if (y < H - 1 && comp[p + W] !== a) { add(a, comp[p + W]); add(comp[p + W], a); }
    }
    // a band narrower than the blur shows a diluted color: its mean says nothing about its ink
    const thin = (a) => per[a] > 0 && (2 * area[a]) / per[a] < minWidth;
    const target = new Int32Array(n).fill(-1), best = new Float64Array(n).fill(Infinity);
    for (const [key, shared] of seen) {
      const a = Math.floor(key / n), b = key - a * n;
      const la = label[a], lb = label[b];
      if (la < 0 || lb < 0 || la === lb || cnt[a] < minFlat || thin(a)) continue;
      const l = sum[a * 3] / cnt[a], u = sum[a * 3 + 1] / cnt[a], v = sum[a * 3 + 2] / cnt[a];
      const dOwn = dist(l, u, v, la), dNb = dist(l, u, v, lb);
      // a piece mostly enclosed by one neighbour needs only to be closer to it
      const m = shared >= enclosedFrac * per[a] && area[a] < area[b] ? enclosedMargin : margin;
      if (dNb < m * dOwn && dNb < best[a]) { best[a] = dNb; target[a] = lb; }
    }
    // any palette color clearly closer to the source under the piece (hue counts: a blue-grey
    // glove is not painted neutral grey just because the lightness matches)
    const used = new Uint8Array(k);
    for (let a = 0; a < n; a++) if (label[a] >= 0) used[label[a]] = 1;
    for (let a = 0; a < n; a++) {
      const la = label[a];
      if (la < 0 || cnt[a] < minFlat || thin(a)) continue;
      const l = sum[a * 3] / cnt[a], u = sum[a * 3 + 1] / cnt[a], v = sum[a * 3 + 2] / cnt[a];
      const dOwn = dist(l, u, v, la);
      for (let c = 0; c < k; c++) {
        if (c === la || !used[c]) continue;
        const d = dist(l, u, v, c);
        if (d < margin * dOwn && d < best[a]) { best[a] = d; target[a] = c; }
      }
    }
    let ch = 0;
    for (let p = 0; p < N; p++) { const t = target[comp[p]]; if (t >= 0) { labels[p] = t; ch++; } }
    total += ch;
    if (!ch) break;
  }
  return total;
}

/** Mean OKLab per connected piece: flat pixels, or interior pixels for all-edge pieces. */
function pieceMeans(labels, lab, edge, W, H, { minFlat = 4, inset = 2 } = {}) {
  const cc = components(labels, W, H), { comp, n, label } = cc;
  const sum = new Float64Array(n * 3), cnt = new Int32Array(n), isum = new Float64Array(n * 3), icnt = new Int32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, r = comp[p]; if (label[r] < 0) continue;
    if (!edge || !edge[p]) { sum[r * 3] += lab[p * 3]; sum[r * 3 + 1] += lab[p * 3 + 1]; sum[r * 3 + 2] += lab[p * 3 + 2]; cnt[r]++; }
    if (x < inset || y < inset || x >= W - inset || y >= H - inset) continue;
    if (comp[p - inset] !== r || comp[p + inset] !== r || comp[p - inset * W] !== r || comp[p + inset * W] !== r) continue;
    isum[r * 3] += lab[p * 3]; isum[r * 3 + 1] += lab[p * 3 + 1]; isum[r * 3 + 2] += lab[p * 3 + 2]; icnt[r]++;
  }
  for (let r = 0; r < n; r++) if (cnt[r] < minFlat || cnt[r] < 0.25 * icnt[r]) { cnt[r] = icnt[r]; sum[r * 3] = isum[r * 3]; sum[r * 3 + 1] = isum[r * 3 + 1]; sum[r * 3 + 2] = isum[r * 3 + 2]; }
  return { ...cc, sum, cnt };
}

/**
 * Tone split ("recolor"). One palette color can end up covering two different
 * inks in different places (a neutral-grey wrench handle and the blue-grey
 * shade of a glove), and its single fill is then wrong for one of them. The
 * pieces of each color are grouped by their own source color (2-means, hue
 * weighted); if the two groups are clearly different tones and both are
 * substantial, the second group becomes its own palette color.
 * Returns { centers, k } (unchanged when nothing splits).
 */
export function splitTones(labels, lab, edge, W, H, P, k, { CW = 16, splitDist = 0.045, minWeight = 400, minFlat = 4, inset = 2, maxNew = 4, minL = 0.45, maxChroma = 0.06, minWidth = 0 } = {}) {
  const { comp, n, label, sum, cnt, area } = pieceMeans(labels, lab, edge, W, H, { minFlat, inset });
  // thin pieces show blur-diluted colors: they say nothing about the ink and must not seed a split
  const per = new Float64Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, a = comp[p];
    if (x < W - 1 && comp[p + 1] !== a) { per[a]++; per[comp[p + 1]]++; }
    if (y < H - 1 && comp[p + W] !== a) { per[a]++; per[comp[p + W]]++; }
  }
  const d = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + CW * ((a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2));
  const byColor = Array.from({ length: k }, () => []);
  for (let r = 0; r < n; r++) if (label[r] >= 0 && cnt[r] >= minFlat && !(per[r] > 0 && (2 * area[r]) / per[r] < minWidth)) byColor[label[r]].push(r);
  const newC = [], moveTo = new Int32Array(n).fill(-1);
  const cands = [];
  for (let c = 0; c < k; c++) {
    const ps = byColor[c]; if (ps.length < 2) continue;
    // only light, near-neutral colors: there a tint (neutral vs blue-grey) is a different ink;
    // in saturated colors and near-blacks the same spread is shading and compression noise
    if (P[c * 3] < minL || Math.hypot(P[c * 3 + 1], P[c * 3 + 2]) > maxChroma) continue;
    const m = (r) => [sum[r * 3] / cnt[r], sum[r * 3 + 1] / cnt[r], sum[r * 3 + 2] / cnt[r]];
    // init: heaviest piece, then the piece farthest from it
    let a = ps[0]; for (const r of ps) if (cnt[r] > cnt[a]) a = r;
    let A = m(a), b = a, bd = -1;
    for (const r of ps) { const dd = d(m(r), A); if (dd > bd) { bd = dd; b = r; } }
    if (bd < splitDist) continue;
    let B = m(b), grp = new Uint8Array(ps.length);
    for (let it = 0; it < 8; it++) {
      const sA = [0, 0, 0, 0], sB = [0, 0, 0, 0];
      ps.forEach((r, i) => { const v = m(r); grp[i] = d(v, B) < d(v, A) ? 1 : 0; const s = grp[i] ? sB : sA; s[0] += sum[r * 3]; s[1] += sum[r * 3 + 1]; s[2] += sum[r * 3 + 2]; s[3] += cnt[r]; });
      if (!sA[3] || !sB[3]) break;
      A = [sA[0] / sA[3], sA[1] / sA[3], sA[2] / sA[3]]; B = [sB[0] / sB[3], sB[1] / sB[3], sB[2] / sB[3]];
      var wA = sA[3], wB = sB[3];
    }
    if (!wA || !wB || Math.min(wA, wB) < minWeight || d(A, B) < splitDist || Math.hypot(A[1], A[2]) > maxChroma || Math.hypot(B[1], B[2]) > maxChroma) continue;
    // the smaller group becomes the new color
    const small = wB <= wA ? 1 : 0;
    cands.push({ c, sep: d(A, B), center: small ? B : A, pieces: ps.filter((r, i) => grp[i] === small) });
  }
  cands.sort((x, y) => y.sep - x.sep);
  for (const cd of cands.slice(0, maxNew)) {
    const idx = k + newC.length / 3;
    newC.push(...cd.center);
    for (const r of cd.pieces) moveTo[r] = idx;
  }
  if (!newC.length) return { centers: P, k, split: 0 };
  for (let p = 0; p < W * H; p++) { const t = moveTo[comp[p]]; if (t >= 0) labels[p] = t; }
  const out = new Float32Array((k + newC.length / 3) * 3);
  out.set(P.subarray ? P.subarray(0, k * 3) : P.slice(0, k * 3));
  out.set(newC, k * 3);
  return { centers: out, k: k + newC.length / 3, split: newC.length / 3 };
}

/**
 * Soft-boundary merge. Two near-identical tones that meet in a soft fade (a
 * gradient that happened to straddle two palette colors) have no real edge
 * between them: any cut is arbitrary and comes out ragged. Such a piece joins
 * its larger neighbour. Two similar tones separated by a crisp, designed edge
 * (the step across the boundary is about the full color difference) stay.
 * Softness = image step across the boundary over ~1.5 source px, relative to
 * the difference between the two palette colors.
 */
export function mergeSoftPieces(labels, lab, W, H, P, k, { twin = 0.08, soft = 0.5, h = 2, passes = 2, minShare = 0.25, mean = false } = {}) {
  const cd = (a, b) => Math.hypot(P[a * 3] - P[b * 3], 2 * (P[a * 3 + 1] - P[b * 3 + 1]), 2 * (P[a * 3 + 2] - P[b * 3 + 2]));
  let total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n, area, label } = components(labels, W, H);
    const per = new Float64Array(n), stat = new Map(); // key a*n+b (a<b) -> [count, sumRatio]
    const visit = (p, q, dp) => {
      const a = comp[p], b = comp[q];
      per[a]++; per[b]++;
      const la = label[a], lb = label[b];
      if (la < 0 || lb < 0 || la === lb) return;
      const d = cd(la, lb);
      if (d >= twin) return;
      const p2 = p - h * dp, q2 = q + h * dp;
      if (comp[p2] !== a || comp[q2] !== b) return; // too thin to measure here
      const key = a < b ? a * n + b : b * n + a;
      const s = stat.get(key) || stat.set(key, [0, 0, 0, 0, 0, d]).get(key);
      if (mean) {
        // the step between the two sides' mean colors along the border: pixel noise, which a
        // step measured pixel against pixel counts as contrast, cancels out
        const sg = a < b ? 1 : -1;
        s[0]++; s[2] += sg * (lab[p2 * 3] - lab[q2 * 3]); s[3] += sg * 2 * (lab[p2 * 3 + 1] - lab[q2 * 3 + 1]); s[4] += sg * 2 * (lab[p2 * 3 + 2] - lab[q2 * 3 + 2]);
      } else {
        const step = Math.hypot(lab[p2 * 3] - lab[q2 * 3], 2 * (lab[p2 * 3 + 1] - lab[q2 * 3 + 1]), 2 * (lab[p2 * 3 + 2] - lab[q2 * 3 + 2]));
        s[0]++; s[1] += step / Math.max(d, 1e-6);
      }
    };
    for (let y = h; y < H - h - 1; y++) for (let x = h; x < W - h - 1; x++) {
      const p = y * W + x;
      if (comp[p + 1] !== comp[p]) visit(p, p + 1, 1);
      if (comp[p + W] !== comp[p]) visit(p, p + W, W);
    }
    const target = new Int32Array(n).fill(-1), best = new Float64Array(n);
    for (const [key, st] of stat) {
      const a = Math.floor(key / n), b = key - a * n, c = st[0];
      const sum = mean ? (c * Math.hypot(st[2], st[3], st[4])) / Math.max(c, 1) / Math.max(st[5], 1e-6) : st[1];
      if (c < 6 || sum / c >= soft) continue;
      const [sm, lg] = area[a] <= area[b] ? [a, b] : [b, a];
      if (c < minShare * per[sm]) continue; // only a sliver of its outline: not the same surface
      if (c > best[sm]) { best[sm] = c; target[sm] = lg; }
    }
    let ch = 0;
    for (let p = 0; p < W * H; p++) { let t = target[comp[p]]; if (t >= 0) { while (target[t] >= 0 && target[t] !== comp[p]) t = target[t]; labels[p] = label[t]; ch++; } }
    total += ch;
    if (!ch) break;
  }
  return total;
}

/**
 * One surface, one color. A surface painted in a tone that lies between two palette colors is
 * given to them pixel by pixel, and every such decision is a coin toss: the surface comes out as
 * one color with patches of the other, and no edge in the picture between them. Palette colors
 * cannot settle it (the two may be far apart); the picture can. A piece joins a larger neighbour
 * when its own color in the picture (the mean of its pixels) is within `same` of the neighbour's
 * color right beside it, and within `rel` of the distance between their two palette colors (the mean of the neighbour's pixels `h` in from their common border),
 * when, where the piece is wide enough to measure, the picture steps by less than `same` across
 * that border, and when that neighbour holds at least `minShare` of the piece's outline. Two
 * tones with a real step between them, however close, are left to `mergeSoftPieces`. Returns the
 * number of pixels that changed color.
 */
export function mergeSameSurface(labels, lab, W, H, P, { same = 0.03, rel = 0.2, h = 2, passes = 2, minShare = 0.25, deep = 4, maxLong = 12, speck = 9, log = null } = {}) {
  const dist = (ax, ay, az, bx, by, bz) => Math.hypot(ax - bx, 2 * (ay - by), 2 * (az - bz));
  let total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n, area, label } = components(labels, W, H);
    const sum = new Float64Array(n * 3), per = new Float64Array(n), first = new Int32Array(n).fill(-1);
    for (let p = 0; p < W * H; p++) { const c = comp[p]; sum[c * 3] += lab[p * 3]; sum[c * 3 + 1] += lab[p * 3 + 1]; sum[c * 3 + 2] += lab[p * 3 + 2]; if (first[c] < 0) first[c] = p; }
    // per pair of touching pieces (key a*n+b, a<b): [border count, color of a beside b (x3), color of b beside a (x3), measured count, sum of steps]
    const stat = new Map();
    const visit = (p, q, dp) => {
      const a = comp[p], b = comp[q];
      per[a]++; per[b]++;
      if (label[a] < 0 || label[b] < 0) return;
      const p2 = p - h * dp, q2 = q + h * dp, inA = p2 >= 0 && comp[p2] === a, inB = q2 < W * H && comp[q2] === b, pa = inA ? p2 : p, qb = inB ? q2 : q;
      const key = a < b ? a * n + b : b * n + a;
      const s = stat.get(key) || stat.set(key, new Float64Array(11)).get(key);
      const [lo, hi] = a < b ? [pa, qb] : [qb, pa];
      // (how often each side is still itself `deep` in from the border: a surface, or only a stroke?)
      { const p3 = p - deep * dp, q3 = q + deep * dp, dA = p3 >= 0 && comp[p3] === a ? 1 : 0, dB = q3 < W * H && comp[q3] === b ? 1 : 0; s[9] += a < b ? dA : dB; s[10] += a < b ? dB : dA; }
      s[0]++; s[1] += lab[lo * 3]; s[2] += lab[lo * 3 + 1]; s[3] += lab[lo * 3 + 2]; s[4] += lab[hi * 3]; s[5] += lab[hi * 3 + 1]; s[6] += lab[hi * 3 + 2];
      if (inA && inB) { s[7]++; s[8] += dist(lab[p2 * 3], lab[p2 * 3 + 1], lab[p2 * 3 + 2], lab[q2 * 3], lab[q2 * 3 + 1], lab[q2 * 3 + 2]); }
    };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (x < W - 1 && comp[p + 1] !== comp[p]) visit(p, p + 1, 1);
      if (y < H - 1 && comp[p + W] !== comp[p]) visit(p, p + W, W);
    }
    const target = new Int32Array(n).fill(-1), best = new Float64Array(n).fill(Infinity);
    for (const [key, s] of stat) {
      const a = Math.floor(key / n), b = key - a * n;
      const sm = area[a] <= area[b] ? a : b, lg = sm === a ? b : a, o = lg === a ? 1 : 4;
      if (s[0] < minShare * per[sm]) continue;
      // Lines are not patches: a faint line differs little from its ground and is still a line.
      // The piece that joins must not be long and thin (its length over `maxLong` times its mean
      // width, unless it is a mere speck), and the neighbour it joins must be a surface there, not a
      // stroke: along at least half of their border it is still itself `deep` further in.
      { const wS = (2 * area[sm]) / per[sm]; if (s[lg === a ? 9 : 10] < 0.5 * s[0] || (area[sm] > speck && per[sm] / 2 > maxLong * wS)) continue; }
      const d = dist(sum[sm * 3] / area[sm], sum[sm * 3 + 1] / area[sm], sum[sm * 3 + 2] / area[sm], s[o] / s[0], s[o + 1] / s[0], s[o + 2] / s[0]);
      const step = s[7] >= 6 ? s[8] / s[7] : -1;
      // (measured against what the two palette colors say the difference should be: a faint mark on
      // its ground differs from it by little, but by all there is between their two colors)
      const la = label[sm], lb = label[lg], lim = Math.min(same, rel * dist(P[la * 3], P[la * 3 + 1], P[la * 3 + 2], P[lb * 3], P[lb * 3 + 1], P[lb * 3 + 2]));
      if (log) log({ p: first[sm], area: area[sm], d, step, lim, from: la, to: lb, share: s[0] / per[sm], merged: d < lim && step < lim });
      if (d >= lim || step >= lim) continue;
      if (d < best[sm]) { best[sm] = d; target[sm] = lg; }
    }
    let ch = 0;
    for (let p = 0; p < W * H; p++) { let t = target[comp[p]]; if (t >= 0) { let guard = 0; while (target[t] >= 0 && target[t] !== comp[p] && guard++ < 64) t = target[t]; labels[p] = label[t]; ch++; } }
    total += ch;
    if (!ch) break;
  }
  return total;
}

/**
 * Almost the same color is the same ink. Merging near-duplicates while the palette is being
 * built is only safe for very close colors: once a color is gone from the palette, its pixels are
 * handed out one by one to whatever is nearest, and a thin shape in that color (the darker rim
 * of a letter) comes out as specks of two inks. So beyond that first, fine merge the setting is
 * applied here, to whole inks, after every pixel has its color. The colors are measured as they
 * will be printed: the mean of each color's own flat pixels (`edge` marks the blended ones,
 * which are left out). While any two lie within `thr` of each other (OKLab distance), the
 * closest pair is joined: the one that covers less takes the label, and with it the color, of
 * the one that covers more. A real ink keeps its color; no in-between color is made. Among
 * light near-neutrals a tint is a different ink (neutral grey metal, blue-grey cloth), as
 * everywhere else in the cleanup. Returns the number of colors removed.
 */
export function mergeCloseInks(labels, lab, edge, W, H, k, thr, { log = null } = {}) {
  if (!(thr > 0)) return 0;
  const N = W * H, sum = new Float64Array(k * 3), cnt = new Float64Array(k), all = new Float64Array(k * 3), area = new Float64Array(k);
  for (let p = 0; p < N; p++) {
    const c = labels[p];
    if (c < 0) continue;
    area[c]++; all[c * 3] += lab[p * 3]; all[c * 3 + 1] += lab[p * 3 + 1]; all[c * 3 + 2] += lab[p * 3 + 2];
    if (edge && edge[p]) continue;
    cnt[c]++; sum[c * 3] += lab[p * 3]; sum[c * 3 + 1] += lab[p * 3 + 1]; sum[c * 3 + 2] += lab[p * 3 + 2];
  }
  // (a color with hardly any flat pixel of its own, a hairline, is measured on all of its pixels)
  const col = (c) => (cnt[c] >= 0.2 * area[c] && cnt[c] >= 16 ? [sum[c * 3] / cnt[c], sum[c * 3 + 1] / cnt[c], sum[c * 3 + 2] / cnt[c]] : [all[c * 3] / area[c], all[c * 3 + 1] / area[c], all[c * 3 + 2] / area[c]]);
  const tinted = (a, b) => a[0] > 0.45 && b[0] > 0.45 && Math.hypot(a[1], a[2]) < 0.06 && Math.hypot(b[1], b[2]) < 0.06 && Math.hypot(a[1] - b[1], a[2] - b[2]) > 0.01;
  const C = [], to = new Int32Array(k);
  for (let c = 0; c < k; c++) { to[c] = c; C.push(area[c] > 0 ? col(c) : null); }
  let removed = 0;
  for (;;) {
    let ba = -1, bb = -1, bd = thr;
    for (let a = 0; a < k; a++) { if (!C[a]) continue; for (let b = a + 1; b < k; b++) { if (!C[b] || tinted(C[a], C[b])) continue; const d = Math.hypot(C[a][0] - C[b][0], C[a][1] - C[b][1], C[a][2] - C[b][2]); if (d < bd) { bd = d; ba = a; bb = b; } } }
    if (ba < 0) break;
    const [sm, lg] = area[ba] <= area[bb] ? [ba, bb] : [bb, ba];
    if (log) log({ from: sm, to: lg, d: bd, area: area[sm], into: area[lg], lab: C[sm], labTo: C[lg] });
    for (let c = 0; c < k; c++) if (to[c] === sm) to[c] = lg;
    area[lg] += area[sm]; area[sm] = 0; C[sm] = null;
    removed++;
  }
  if (removed) for (let p = 0; p < N; p++) { const c = labels[p]; if (c >= 0 && to[c] !== c) labels[p] = to[c]; }
  return removed;
}

/**
 * Area-preserving cut for thin bands. A band narrower than the blur never
 * reaches its full color, so the usual cut at 50% of full contrast makes it
 * too thin (or loses it) and puts its edge on the flat, noisy top of the
 * profile: the band comes out lumpy. Blur spreads a band's color but conserves
 * its total, so for each thin piece the coverage of its color is summed over
 * the piece and a margin around it (each pixel: how far it is from the
 * neighbouring color towards the band color, 0..1, in sRGB where the blending
 * happened). That sum is the band's true area. The cut is then placed at the
 * level that gives exactly this area: the pixels with the highest coverage.
 * The level falls on the steep flanks of the profile, so the edge is smooth.
 * Wide shapes are not touched (their symmetric edges already cut at 50%).
 */
export function rebalanceThinBands(labels, rgb, W, H, PR, { maxWidth = 6, margin = 3, minArea = 4, maxGrow = 5, shrink = true } = {}) {
  const N = W * H;
  const { comp, n, area, label } = components(labels, W, H);
  const per = new Float64Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, a = comp[p];
    if (x < W - 1 && comp[p + 1] !== a) { per[a]++; per[comp[p + 1]]++; }
    if (y < H - 1 && comp[p + W] !== a) { per[a]++; per[comp[p + W]]++; }
  }
  const { start, pix } = pixelLists(comp, n, N);
  const out = Int32Array.from(labels);
  const other = new Int32Array(N).fill(-2), dist = new Int32Array(N), stamp = new Int32Array(N).fill(-1);
  let moved = 0;
  const R = [], T = [];
  for (let r = 0; r < n; r++) {
    const c = label[r];
    if (c < 0 || area[r] < minArea || !per[r] || (2 * area[r]) / per[r] >= maxWidth) continue;
    R.length = 0;
    // ring: outside pixels within `margin`, each standing for its own color
    let q0 = 0;
    const queue = [];
    for (let i = start[r]; i < start[r + 1]; i++) {
      const p = pix[i];
      forNeighbors(p, W, H, (q) => {
        if (comp[q] !== r && stamp[q] !== r && labels[q] >= 0 && labels[q] !== c) { stamp[q] = r; other[q] = labels[q]; dist[q] = 1; queue.push(q); }
      });
    }
    if (!queue.length) continue;
    const ringStart = queue.slice();
    while (q0 < queue.length) {
      const p = queue[q0++];
      R.push(p);
      if (dist[p] >= margin) continue;
      forNeighbors(p, W, H, (q) => {
        if (comp[q] !== r && stamp[q] !== r && labels[q] === other[p]) { stamp[q] = r; other[q] = labels[q]; dist[q] = dist[p] + 1; queue.push(q); }
      });
    }
    // piece pixels take the color of the nearest outside pixel
    const inq = ringStart; q0 = 0;
    while (q0 < inq.length) {
      const p = inq[q0++];
      forNeighbors(p, W, H, (q) => {
        if (comp[q] === r && stamp[q] !== r) { stamp[q] = r; other[q] = other[p]; inq.push(q); R.push(q); }
      });
    }
    // coverage of the band color in every pixel of the region
    T.length = 0;
    let S = 0;
    const cr = PR[c * 3], cg = PR[c * 3 + 1], cb = PR[c * 3 + 2];
    for (const p of R) {
      const o = other[p], or = PR[o * 3], og = PR[o * 3 + 1], ob = PR[o * 3 + 2];
      const dr = cr - or, dg = cg - og, db = cb - ob, l2 = dr * dr + dg * dg + db * db;
      let t = 0;
      if (l2 > 16) { const q = p * 4; t = ((rgb[q] - or) * dr + (rgb[q + 1] - og) * dg + (rgb[q + 2] - ob) * db) / l2; t = t < 0 ? 0 : t > 1 ? 1 : t; }
      T.push(t); S += t;
    }
    let want = Math.round(S);
    if (want < 1) continue; // nothing measurable: leave as traced
    // A band that would have to shrink is not a thin line diluted by blur: it is wide enough to be
    // traced, and merely paler than its palette color (a soft shadow beside a darker one). Its
    // width is what was drawn; only the cut is redone, at the level that keeps its area, so its
    // edge still lands on the steep flanks and comes out smooth.
    if (!shrink && want < area[r]) want = area[r];
    want = Math.min(want, Math.round(maxGrow * area[r]), R.length);
    const order = T.map((t, i) => i).sort((a, b) => T[b] - T[a]);
    const tau = T[order[want - 1]];
    if (tau <= 0.02) continue; // would spill into flat neighbours: coverage is not localized
    for (let i = 0; i < order.length; i++) {
      const p = R[order[i]], nl = i < want ? c : other[p];
      if (out[p] !== nl) { out[p] = nl; moved++; }
    }
  }
  labels.set(out);
  return moved;
}

/**
 * Halo pieces. Compression leaves a thin off-color rim along strong edges (an
 * off-white ring between an orange outline and a white background). Summed
 * over a whole logo such a color can cover too much area to be removed as a
 * "minor" color, but piece by piece it is unmistakable: a thin piece, lying
 * between a piece of A and a piece of B, whose color is A with only a little
 * of B mixed in (t < `maxT` on the A–B line, small residual). It joins A.
 * Real in-between bands (a shadow line a third of the way from skin to black)
 * sit far from both ends of the line and are never touched.
 */
export function absorbHaloPieces(labels, W, H, P, k, { maxWidth = 6, maxT = 0.2, maxResidual = 0.02, touch = 0.2, passes = 2, sliverArea = 0, sliverResidual = 0.03, sliverWidth = 4, orphanReach = 24, orphanDist = 0.3, rgb = null, PR = null, log = null } = {}) {
  let total = 0;
  for (let pass = 0; pass < passes; pass++) {
    const { comp, n, area, label } = components(labels, W, H);
    const per = new Float64Array(n), nb = new Map(); // key r*k + otherLabel -> shared edge count
    const add = (r, l) => { per[r]++; const key = r * k + l; nb.set(key, (nb.get(key) || 0) + 1); };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, a = comp[p];
      if (x < W - 1 && comp[p + 1] !== a) { if (label[comp[p + 1]] >= 0) add(a, label[comp[p + 1]]); if (label[a] >= 0) add(comp[p + 1], label[a]); }
      if (y < H - 1 && comp[p + W] !== a) { if (label[comp[p + W]] >= 0) add(a, label[comp[p + W]]); if (label[a] >= 0) add(comp[p + W], label[a]); }
    }
    const byPiece = new Map();
    for (const [key, cnt] of nb) { const r = Math.floor(key / k), l = key - r * k; (byPiece.get(r) || byPiece.set(r, []).get(r)).push([l, cnt]); }
    const target = new Int32Array(n).fill(-1), other = new Int32Array(n).fill(-1); // (other: the far end of an edge sliver's pair)
    // bounding boxes, for the orphan test
    const bx0 = new Int32Array(n).fill(W), by0 = new Int32Array(n).fill(H), bx1 = new Int32Array(n).fill(-1), by1 = new Int32Array(n).fill(-1);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const a = comp[y * W + x]; if (x < bx0[a]) bx0[a] = x; if (x > bx1[a]) bx1[a] = x; if (y < by0[a]) by0[a] = y; if (y > by1[a]) by1[a] = y; }
    // no pixel of the piece's color (other than the piece itself) within orphanReach of it
    const orphan = (r) => {
      const c = label[r], xa = Math.max(0, bx0[r] - orphanReach), xb = Math.min(W - 1, bx1[r] + orphanReach), ya = Math.max(0, by0[r] - orphanReach), yb = Math.min(H - 1, by1[r] + orphanReach);
      for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) { const p = y * W + x; if (labels[p] === c && comp[p] !== r && area[comp[p]] > area[r]) return false; }
      return true;
    };
    for (const [r, list] of byPiece) {
      const c = label[r];
      if (c < 0 || !per[r] || (2 * area[r]) / per[r] >= maxWidth) continue;
      const near = list.filter(([l, cnt]) => l !== c && cnt >= touch * per[r]);
      if (near.length < 2) continue;
      let best = -1, bt = maxT, starget = -1, sother = -1, sbest = Infinity;
      const sliver = area[r] <= sliverArea && (2 * area[r]) / per[r] < sliverWidth;
      for (const [a] of near) for (const [b] of near) {
        if (a === b) continue;
        const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
        const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az, L2 = ux * ux + uy * uy + uz * uz;
        if (L2 < 0.01) continue; // A and B must be clearly different colors
        const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
        const t = (vx * ux + vy * uy + vz * uz) / L2;
        const res = Math.hypot(vx - t * ux, vy - t * uy, vz - t * uz);
        // Edge sliver: a piece that is thin AND small, colored like a blend of its two
        // neighbours anywhere along their line, is a piece of their anti-aliased edge that
        // happened to match a palette color. It goes to the nearer end. (A real thin band
        // of that color, such as a shadow line, is long, so it is not small.)
        if (sliver && t > 0 && t <= 0.5 && res < sliverResidual && res + 0.2 * t < sbest) { sbest = res + 0.2 * t; starget = a; sother = b; }
        if (t < 0 || t >= bt) continue;
        if (res < maxResidual) { bt = t; best = a; }
      }
      if (best >= 0) target[r] = best;
      else if (starget >= 0) { target[r] = starget; other[r] = sother; }
      else if (sliver && orphanReach >= 0 && orphan(r)) {
        // Orphan sliver: thin, small, wedged between two or more colors, and nowhere near
        // any real area of its own color (edge pixels of a yellow letter that happened to
        // land nearest a skin tone used only on a face far away). It joins the neighbour
        // it is closest to in color: any neighbour it touches, not only the two it is wedged
        // between. The thin start of a shadow, where it tapers between an outline and a lighter
        // band, touches the shadow itself only at its end, and that is where it belongs.
        let on = -1, od = orphanDist;
        for (const [a, cnt] of list) {
          if (a === c || cnt < 2) continue; const d = Math.hypot(P[c * 3] - P[a * 3], 2 * (P[c * 3 + 1] - P[a * 3 + 1]), 2 * (P[c * 3 + 2] - P[a * 3 + 2])); if (d < od) { od = d; on = a; } }
        if (on >= 0) target[r] = on;
      }
      if (log && target[r] >= 0) log({ x0: bx0[r], y0: by0[r], x1: bx1[r], y1: by1[r], c, area: area[r], to: target[r], other: other[r], rule: best >= 0 ? 'halo' : starget >= 0 ? 'sliver' : 'orphan' });
    }
    let ch = 0;
    // An edge sliver is a piece of its two neighbours' anti-aliased edge, so it is not handed to
    // one of them whole: each pixel goes to the color that covers most of it. Coverage is measured
    // in sRGB, where the blending happened (a half-covered black-on-white pixel is #80, which a
    // perceptual space places nearer white: handing the whole sliver to the perceptually nearer
    // color is what broke a thin dark line wherever its ink fell across two pixel rows).
    for (let p = 0; p < W * H; p++) {
      const r = comp[p], t = target[r];
      if (t < 0) continue;
      let nl = t;
      const b = other[r];
      if (b >= 0 && rgb && PR) {
        const q = p * 4, ar = PR[t * 3], ag = PR[t * 3 + 1], ab = PR[t * 3 + 2], dr = PR[b * 3] - ar, dg = PR[b * 3 + 1] - ag, db = PR[b * 3 + 2] - ab, l2 = dr * dr + dg * dg + db * db;
        if (l2 > 1 && ((rgb[q] - ar) * dr + (rgb[q + 1] - ag) * dg + (rgb[q + 2] - ab) * db) / l2 >= 0.5) nl = b;
      }
      labels[p] = nl; ch++;
    }
    total += ch;
    if (!ch) break;
  }
  return total;
}

// How far a pixel is from being a mixture of palette colors a and b: its distance to the straight
// line between the two or, for two colors whose mixture strays from that line by more than
// `minSag` (two different hues: see mixPath in color.js), to the path the mixture really takes,
// whichever is nearer.
function offMix(lab, P, mix = null, minSag = 0) {
  return (p, a, b) => {
    const o = p * 3, x = lab[o] - P[a * 3], y = lab[o + 1] - P[a * 3 + 1], z = lab[o + 2] - P[a * 3 + 2], ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
    const t = Math.max(0, Math.min(1, (x * ux + y * uy + z * uz) / (ux * ux + uy * uy + uz * uz)));
    const d = Math.hypot(x - t * ux, y - t * uy, z - t * uz);
    return mix && mix.sag(a, b) > minSag ? Math.min(d, Math.sqrt(pathDist2(lab[o], lab[o + 1], lab[o + 2], mix.get(a, b)))) : d;
  };
}

/**
 * Edge-blend strips. Where two colors meet, the pixels of the anti-aliased edge
 * are mixtures of the two, and now and then the mixture lands nearest a third
 * palette color (pink between red and white reads as "orange"; dark red between
 * red and black). The result is a strip under a pixel wide that runs along the
 * edge. It is told apart from a real thin line by its own pixels: they spread
 * along the line between the two neighbours' colors instead of gathering at the
 * strip's color. Such a strip is the edge itself: each of its pixels goes to the
 * neighbour it is mostly made of. A real line lying between two colors (a white
 * gap, a black outline, a darker rim) is not a mixture of them: even when blur
 * has diluted it, its pixels sit clearly off the line between the two (more
 * than `maxLine`), and it is never touched; neither is a line drawn inside one
 * color, nor a strip between two thin lines. With `paths`, "the line between the
 * two colors" is, for two different hues, the path their mixture takes in the
 * picture (it sags towards grey: see `offMix`), for the pairs whose path strays
 * more than `mixMargin` × `maxLine` from the straight line. Returns pixels changed.
 */
export function absorbEdgeBlends(labels, lab, W, H, P, k, { maxWidth = 3.3, touch = 0.15, ratio = 0.6, maxLine = 0.05, minSep = 0.12, bodyWidth = 2, bodyArea = 20, rgb = null, PR = null, reach = 0, offshoots = true, spurArea = 0, paths = false, mixMargin = 0.75, log = null } = {}) {
  const off = offMix(lab, P, paths ? mixPaths(P) : null, mixMargin * maxLine);
  const { comp, n, area, label } = components(labels, W, H);
  const per = new Float64Array(n), first = new Int32Array(n).fill(-1), nb = new Map(); // piece -> Map(neighbour piece -> shared edge)
  const add = (r, q) => { per[r]++; let m = nb.get(r); if (!m) nb.set(r, (m = new Map())); m.set(q, (m.get(q) || 0) + 1); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, a = comp[p];
    if (first[a] < 0) first[a] = p;
    if (x < W - 1 && comp[p + 1] !== a) { add(a, comp[p + 1]); add(comp[p + 1], a); }
    if (y < H - 1 && comp[p + W] !== a) { add(a, comp[p + W]); add(comp[p + W], a); }
  }
  const width = (r) => (2 * area[r]) / per[r];
  const body = (q) => area[q] >= bodyArea && width(q) >= bodyWidth * maxWidth;
  const cand = new Map();
  for (const [r, m] of nb) {
    const c = label[r];
    if (c < 0 || width(r) >= maxWidth) continue;
    // the shapes it lies between; at least one of each pair must be a full shape, much wider
    // than the strip (a rim between a highlight line and an outline is a line among lines)
    const near = [...m].filter(([q, cnt]) => label[q] >= 0 && label[q] !== c && cnt >= touch * per[r]).sort((u, v) => v[1] - u[1]).slice(0, 4);
    const pairs = [];
    for (let i = 0; i < near.length; i++) for (let j = i + 1; j < near.length; j++) {
      const qa = near[i][0], qb = near[j][0], a = label[qa], b = label[qb];
      if (a === b || (!body(qa) && !body(qb))) continue;
      if (Math.hypot(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]) < minSep) continue;
      pairs.push({ a, b, dSeg: 0 });
    }
    if (pairs.length) cand.set(r, { pairs, n: 0, dC: 0 });
  }
  if (!cand.size && reach <= 0) return offshoots ? absorbBlendOffshoots(labels, lab, W, H, P, { maxWidth, touch, ratio, maxLine, minSep, rgb, PR, spurArea, off, log }) : 0;
  const tOf = (p, a, b) => {
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2], ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    return ((lab[p * 3] - ax) * ux + (lab[p * 3 + 1] - ay) * uy + (lab[p * 3 + 2] - az) * uz) / (ux * ux + uy * uy + uz * uz);
  };
  for (let p = 0; p < W * H; p++) {
    const e = cand.get(comp[p]);
    if (!e) continue;
    const c = label[comp[p]];
    for (const pr of e.pairs) {
      pr.dSeg += off(p, pr.a, pr.b);
    }
    e.dC += Math.hypot(lab[p * 3] - P[c * 3], lab[p * 3 + 1] - P[c * 3 + 1], lab[p * 3 + 2] - P[c * 3 + 2]);
    e.n++;
  }
  let total = 0;
  for (const [r, e] of cand) {
    const best = e.pairs.reduce((u, v) => (v.dSeg < u.dSeg ? v : u));
    e.a = best.a; e.b = best.b; e.ok = best.dSeg < ratio * e.dC && best.dSeg <= maxLine * e.n; // on the line itself: a real line, however diluted, pulls its pixels off it
    if (log) log({ x: first[r] % W, y: (first[r] / W) | 0, c: label[r], a: e.a, b: e.b, area: area[r], width: width(r), toLine: best.dSeg / e.n, toColor: e.dC / e.n, removed: e.ok });
  }
  for (let p = 0; p < W * H; p++) {
    const e = cand.get(comp[p]);
    if (!e || !e.ok) continue;
    let tc = tOf(p, e.a, e.b);
    if (rgb && PR) { // coverage, measured where the blending happened
      const q = p * 4, a = e.a, b = e.b, ar = PR[a * 3], ag = PR[a * 3 + 1], ab = PR[a * 3 + 2], dr = PR[b * 3] - ar, dg = PR[b * 3 + 1] - ag, db = PR[b * 3 + 2] - ab, l2 = dr * dr + dg * dg + db * db;
      if (l2 > 1) tc = ((rgb[q] - ar) * dr + (rgb[q + 1] - ag) * dg + (rgb[q + 2] - ab) * db) / l2;
    }
    labels[p] = tc < 0.5 ? e.a : e.b;
    total++;
  }
  // The same blend can hang on a real line instead of forming a piece of its own: a wart or a
  // thin tongue of a highlight's color that leaves the highlight and runs along the shape's outer
  // edge. It is found pixel by pixel: a pixel with one color a short step to one side and a
  // different color the same step to the other side, neither of them its own, whose color lies on
  // the line between those two (by the same measures as above). A highlight's own pixels have the
  // shape's color on both sides and are never candidates.
  if (reach > 0) {
    // Only for a piece that otherwise lies inside one color (a line drawn on a shape): there, the
    // part that touches a second color is the wart. A band that separates two colors along its
    // whole length is a real band even where it narrows to nothing, and is left alone.
    const dom = new Int32Array(n).fill(-1);
    for (const [r, m] of nb) {
      if (label[r] < 0 || !per[r]) continue;
      const by = new Map();
      for (const [q, cnt] of m) if (label[q] >= 0) by.set(label[q], (by.get(label[q]) || 0) + cnt);
      for (const [l, cnt] of by) if (cnt >= 0.65 * per[r]) dom[r] = l;
    }
    const out = labels.slice(), dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    const seek = (x, y, dx, dy, c) => { for (let k = 1; k <= 2; k++) { const xx = x + dx * reach * k, yy = y + dy * reach * k; if (xx < 0 || yy < 0 || xx >= W || yy >= H) return -1; const l = labels[yy * W + xx]; if (l !== c) return l; } return -1; };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, c = labels[p];
      if (c < 0) continue;
      const e0 = cand.get(comp[p]);
      if (e0 && e0.ok) continue; // already handled as a piece
      for (const [dx, dy] of dirs) {
        const a = seek(x, y, dx, dy, c), b = seek(x, y, -dx, -dy, c);
        if (a < 0 || b < 0 || a === b || (a !== dom[comp[p]] && b !== dom[comp[p]])) continue;
        if (Math.hypot(P[b * 3] - P[a * 3], P[b * 3 + 1] - P[a * 3 + 1], P[b * 3 + 2] - P[a * 3 + 2]) < minSep) continue;
        const dSeg = off(p, a, b);
        const dC = Math.hypot(lab[p * 3] - P[c * 3], lab[p * 3 + 1] - P[c * 3 + 1], lab[p * 3 + 2] - P[c * 3 + 2]);
        if (!(dSeg < ratio * dC && dSeg <= maxLine)) continue;
        let tc = tOf(p, a, b);
        if (rgb && PR) { const q = p * 4, ar = PR[a * 3], ag = PR[a * 3 + 1], ab = PR[a * 3 + 2], dr = PR[b * 3] - ar, dg = PR[b * 3 + 1] - ag, db = PR[b * 3 + 2] - ab, l2 = dr * dr + dg * dg + db * db; if (l2 > 1) tc = ((rgb[q] - ar) * dr + (rgb[q + 1] - ag) * dg + (rgb[q + 2] - ab) * db) / l2; }
        out[p] = tc < 0.5 ? a : b; total++;
        break;
      }
    }
    labels.set(out);
  }
  if (offshoots) total += absorbBlendOffshoots(labels, lab, W, H, P, { maxWidth, touch, ratio, maxLine, minSep, rgb, PR, spurArea, off, log });
  return total;
}
// The same blend can hang on a real line instead of forming a piece of its own: a thin tongue of
// a highlight's color that leaves the highlight and runs along the shape's outer edge, between
// the shape and what lies outside it. The tongue is found by shape first: what is left of a piece
// once everything as wide as its body is taken away (an opening). Each leftover part is then
// judged exactly like a strip: it must lie between two other colors, its own color must be one
// that lies between those two, and its pixels must sit on the line between them. A real line that
// thins out keeps its own color and is not on that line; a rim of the shape's own color is an end
// of the line, not a point between its ends.
function absorbBlendOffshoots(labels, lab, W, H, P, { maxWidth, touch, ratio, maxLine, minSep, rgb, PR, minArea = 3, slack = 0, minOut = 2, bodyDepth = 2, root = 5, maxBody = 0.05, spurArea = 0, spurRoot = 0.3, off = offMix(lab, P), log = null }) {
  const N = W * H, INF = 1e9, D1 = 1, D2 = Math.SQRT2;
  const sweep = (d) => { // distances carried only through pixels of the same color
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, c = labels[p]; let v = d[p];
      if (x > 0 && labels[p - 1] === c && d[p - 1] + D1 < v) v = d[p - 1] + D1;
      if (y > 0) {
        if (labels[p - W] === c && d[p - W] + D1 < v) v = d[p - W] + D1;
        if (x > 0 && labels[p - W - 1] === c && d[p - W - 1] + D2 < v) v = d[p - W - 1] + D2;
        if (x < W - 1 && labels[p - W + 1] === c && d[p - W + 1] + D2 < v) v = d[p - W + 1] + D2;
      }
      d[p] = v;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const p = y * W + x, c = labels[p]; let v = d[p];
      if (x < W - 1 && labels[p + 1] === c && d[p + 1] + D1 < v) v = d[p + 1] + D1;
      if (y < H - 1) {
        if (labels[p + W] === c && d[p + W] + D1 < v) v = d[p + W] + D1;
        if (x < W - 1 && labels[p + W + 1] === c && d[p + W + 1] + D2 < v) v = d[p + W + 1] + D2;
        if (x > 0 && labels[p + W - 1] === c && d[p + W - 1] + D2 < v) v = d[p + W - 1] + D2;
      }
      d[p] = v;
    }
  };
  // depth: how far inside its own color each pixel is
  const depth = new Float32Array(N).fill(INF);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, c = labels[p];
    if ((x > 0 && labels[p - 1] !== c) || (x < W - 1 && labels[p + 1] !== c) || (y > 0 && labels[p - W] !== c) || (y < H - 1 && labels[p + W] !== c)) depth[p] = 1;
  }
  sweep(depth); sweep(depth);
  // a full shape: one that is somewhere several strips deep. The two colors a tongue lies between
  // must include one (the outside of the shape it runs along); a rim between a highlight line and
  // an outline lies between two lines, and its color is often between theirs as well
  const { comp, n } = components(labels, W, H), deep = new Float32Array(n);
  for (let p = 0; p < N; p++) if (depth[p] < INF && depth[p] > deep[comp[p]]) deep[comp[p]] = depth[p];
  const full = bodyDepth * maxWidth;
  // from: how far each pixel is from the nearest part of its color that is wider than a strip
  const thr = (maxWidth + 1) / 2, from = new Float32Array(N).fill(INF);
  let any = false;
  for (let p = 0; p < N; p++) if (depth[p] > thr) from[p] = 0; else if (deep[comp[p]] > thr) any = true;
  if (!any) return 0;
  sweep(from); sweep(from);
  const part = new Int32Array(N).fill(-1), stack = [];
  const tOf = (p, a, b) => {
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2], ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    return ((lab[p * 3] - ax) * ux + (lab[p * 3 + 1] - ay) * uy + (lab[p * 3 + 2] - az) * uz) / (ux * ux + uy * uy + uz * uz);
  };
  const out = labels.slice();
  const cands = [];
  let total = 0, id = 0;
  for (let s0 = 0; s0 < N; s0++) {
    const c = labels[s0];
    // a tongue hangs on a body: pieces with no body at all are strips, judged as whole pieces
    // ... and on a line or a band, not on a full shape: a full shape's thin rim along its own edge is
    // the shape itself showing between a highlight and the outside
    if (c < 0 || part[s0] >= 0 || !(from[s0] > thr + slack) || from[s0] >= INF) continue;
    const isFull = deep[comp[s0]] >= full;
    const px = [], by = new Map(), solid = new Set();
    let far = 0, per = 0;
    part[s0] = id; stack.push(s0);
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      px.push(p); if (from[p] > far) far = from[p];
      const visit = (q) => {
        const l = labels[q];
        if (l !== c) { if (l >= 0) { by.set(l, (by.get(l) || 0) + 1); per++; if (deep[comp[q]] >= full) solid.add(l); } return; }
        if (part[q] < 0 && from[q] > thr + slack && from[q] < INF) { part[q] = id; stack.push(q); }
      };
      if (x > 0) visit(p - 1); if (x < W - 1) visit(p + 1); if (y > 0) visit(p - W); if (y < H - 1) visit(p + W);
    }
    id++;
    if (px.length < minArea || far < thr + minOut) continue;
    const near = [...by].filter(([, cnt]) => cnt >= touch * per).sort((u, v) => v[1] - u[1]);
    // A hairline spur: a short stub, under a pixel wide, sticking out of a shape's side into ONE
    // other color (the diluted end of a dark crevice that reads as the neighbouring shape's color).
    // It is told from a real tip by where it is rooted: a tip is the narrow end of a wedge, so
    // little of its color lies around its root; a spur hangs off a broad edge, with the shape
    // filling a good part of the circle around its root. The spur goes to the color around it.
    if (near.length === 1 && spurArea > 0 && px.length <= spurArea) {
      let root = px[0];
      for (const p of px) if (from[p] < from[root]) root = p;
      const rx = root % W, ry = (root / W) | 0, rr = Math.ceil(2 * thr) + 3;
      let own = 0, all = 0;
      for (let dy = -rr; dy <= rr; dy++) for (let dx = -rr; dx <= rr; dx++) {
        if (dx * dx + dy * dy > rr * rr) continue;
        const xx = rx + dx, yy = ry + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        all++; if (labels[yy * W + xx] === c && part[yy * W + xx] !== id - 1) own++;
      }
      if (own >= spurRoot * all) { for (const p of px) out[p] = near[0][0]; total += px.length; if (log) log({ offshoot: true, x: s0 % W, y: (s0 / W) | 0, c, a: near[0][0], b: near[0][0], area: px.length, far, between: 0, toLine: 0, toColor: 0, removed: true }); }
      continue;
    }
    if (near.length < 2 || isFull) continue;
    const a = near[0][0], b = near[1][0];
    if (!solid.has(a) && !solid.has(b)) continue;
    const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2], l2 = ux * ux + uy * uy + uz * uz;
    if (Math.sqrt(l2) < minSep) continue;
    const tc0 = ((P[c * 3] - P[a * 3]) * ux + (P[c * 3 + 1] - P[a * 3 + 1]) * uy + (P[c * 3 + 2] - P[a * 3 + 2]) * uz) / l2;
    let dSeg = 0, dC = 0;
    for (const p of px) {
      dSeg += off(p, a, b);
      dC += Math.hypot(lab[p * 3] - P[c * 3], lab[p * 3 + 1] - P[c * 3 + 1], lab[p * 3 + 2] - P[c * 3 + 2]);
    }
    const ok = tc0 > 0.05 && tc0 < 0.95 && dSeg < ratio * dC && dSeg <= maxLine * px.length;
    const info = log ? { offshoot: true, x: s0 % W, y: (s0 / W) | 0, c, a, b, area: px.length, far, between: tc0, toLine: dSeg / px.length, toColor: dC / px.length, removed: false } : null;
    if (ok) cands.push({ id: id - 1, piece: comp[s0], c, a, b, px, solid, info }); else if (log) log(info);
  }
  if (!cands.length) return 0;
  // What the line itself touches, tongues aside. A tongue is the line's color where the line does
  // not belong: outside the rim of the shape the line is drawn on. So the outside must be a color
  // the line otherwise keeps clear of. A shadow that lies against an outline along its whole length
  // also thins out along that outline, and that thin end is the shadow's own tip.
  const touchOf = new Map();
  for (const cd of cands) if (!touchOf.has(cd.piece)) touchOf.set(cd.piece, { per: 0, by: new Map() });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, m = touchOf.get(comp[p]);
    if (!m || from[p] > thr + slack) continue;
    const c = labels[p];
    const cnt = (q) => { const l = labels[q]; if (l !== c && l >= 0) { m.per++; m.by.set(l, (m.by.get(l) || 0) + 1); } };
    if (x > 0) cnt(p - 1); if (x < W - 1) cnt(p + 1); if (y > 0) cnt(p - W); if (y < H - 1) cnt(p + W);
  }
  for (const cd of cands) {
    const { c, a, b, px, solid } = cd, m = touchOf.get(cd.piece);
    let outside = -1, least = maxBody * m.per;
    for (const l of [a, b]) { const t = m.by.get(l) || 0; if (solid.has(l) && t <= least) { least = t; outside = l; } }
    if (log) { cd.info.removed = outside >= 0; log(cd.info); }
    if (outside < 0) continue;
    const side = (p) => {
      let tc = tOf(p, a, b);
      if (rgb && PR) {
        const q = p * 4, ar = PR[a * 3], ag = PR[a * 3 + 1], ab = PR[a * 3 + 2], dr = PR[b * 3] - ar, dg = PR[b * 3 + 1] - ag, db = PR[b * 3 + 2] - ab, m2 = dr * dr + dg * dg + db * db;
        if (m2 > 1) tc = ((rgb[q] - ar) * dr + (rgb[q + 1] - ag) * dg + (rgb[q + 2] - ab) * db) / m2;
      }
      return tc < 0.5 ? a : b;
    };
    for (const p of px) { out[p] = side(p); total++; }
    // The tongue's root: where it left the line it crossed the shape's rim, and the last pixel or
    // two of that crossing are too close to the line to count as tongue. They still touch the
    // outside; those pixels are split the same way, so the rim closes behind the tongue.
    const win = [], seen = new Set();
    let front = px;
    for (let step = 0; step < root && front.length; step++) {
      const next = [];
      for (const p of front) {
        const x = p % W, y = (p / W) | 0;
        const go = (q) => { if (labels[q] === c && part[q] !== cd.id && !seen.has(q)) { seen.add(q); win.push(q); next.push(q); } };
        if (x > 0) go(p - 1); if (x < W - 1) go(p + 1); if (y > 0) go(p - W); if (y < H - 1) go(p + W);
      }
      front = next;
    }
    for (let pass = 0; pass < 3; pass++) {
      const hit = [];
      for (const p of win) {
        if (out[p] !== c) continue;
        const x = p % W, y = (p / W) | 0;
        let t = false;
        for (let dy = -1; dy <= 1 && !t; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < W && yy < H && out[yy * W + xx] === outside) { t = true; break; }
        }
        if (t) hit.push(p);
      }
      if (!hit.length) break;
      for (const p of hit) { out[p] = side(p); total++; }
    }
  }
  if (total) labels.set(out);
  return total;
}


/**
 * Dominated near-relatives. A color that is close to another palette color
 * AND covers at most a tenth of that color's area is not an ink of its own:
 * it is a local variation of the big one (a pale glow inside white, a grey
 * darkened where a translucent watermark crosses it). It is merged into it.
 * Two close colors of comparable area (a neutral grey and a blue-grey, two
 * shading tones) are both real and are left alone; so is a small color with
 * no close relative (a pink accent, a faint watermark stroke on black).
 *
 * A variation fades into its relative or runs along it as something thin. A
 * surface of its own does neither: it is wide, and inside it is one flat
 * color, far steadier than it is distant from the relative (a darker band of
 * sky that the hills in front leave little of). Such a color is kept however
 * small its share: `flatWidth` is the width it must reach somewhere (0 turns
 * the exception off), `flatDepth` how far inside its border its color is
 * read, and `flatSpread` the most its color may vary there, as a share of the
 * distance to the relative.
 *
 * Kept apart, the two are still close, and along a strong edge compression
 * pushes a few pixels of one to the other's color: a hair of the lighter sky
 * on the darker band, right beside a hill. A piece of either color that is a
 * sliver (at most `sliverArea`, thinner than `sliverWidth`) and has most of
 * its border on the other is that kind of variation, and joins the other.
 * Returns the number of colors merged.
 */
export function mergeDominated(labels, lab, W, H, P, k, { maxDist = 0.1, minRatio = 10, flatWidth = 0, flatDepth = 2, flatSpread = 0.25, sliverArea = 0, sliverWidth = 4, log = null } = {}) {
  const N = W * H, area = new Float64Array(k), M = new Float64Array(k * 3);
  // each color as it is actually painted: the mean of all its pixels (a faint line's
  // internal center is its cleanest core, which overstates how close it is to its neighbours)
  for (let p = 0; p < N; p++) { const l = labels[p]; if (l < 0) continue; area[l]++; M[l * 3] += lab[p * 3]; M[l * 3 + 1] += lab[p * 3 + 1]; M[l * 3 + 2] += lab[p * 3 + 2]; }
  for (let c = 0; c < k; c++) if (area[c] > 0) { M[c * 3] /= area[c]; M[c * 3 + 1] /= area[c]; M[c * 3 + 2] /= area[c]; } else { M[c * 3] = P[c * 3]; M[c * 3 + 1] = P[c * 3 + 1]; M[c * 3 + 2] = P[c * 3 + 2]; }
  const cd = (a, b) => Math.hypot(M[a * 3] - M[b * 3], 2 * (M[a * 3 + 1] - M[b * 3 + 1]), 2 * (M[a * 3 + 2] - M[b * 3 + 2]));
  const to = new Int32Array(k).fill(-1);
  const order = [];
  for (let c = 0; c < k; c++) if (area[c] > 0) order.push(c);
  order.sort((a, b) => area[a] - area[b]);
  // How wide color c gets, and how much its color varies away from its border (measured as `cd`
  // measures distances). The frame of the picture is not a border: a band it cuts is as wide as it looks.
  const measure = (c) => {
    const BIG = 1 << 28, dt = new Int32Array(N);
    for (let p = 0; p < N; p++) dt[p] = labels[p] === c ? BIG : 0;
    // chamfer (3-4) distance to the nearest pixel of another color
    for (let y = 0, q = 0; y < H; y++) for (let x = 0; x < W; x++, q++) {
      let v = dt[q]; if (!v) continue;
      if (x > 0) v = Math.min(v, dt[q - 1] + 3);
      if (y > 0) { v = Math.min(v, dt[q - W] + 3); if (x > 0) v = Math.min(v, dt[q - W - 1] + 4); if (x < W - 1) v = Math.min(v, dt[q - W + 1] + 4); }
      dt[q] = v;
    }
    for (let y = H - 1, q = N - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--, q--) {
      let v = dt[q]; if (!v) continue;
      if (x < W - 1) v = Math.min(v, dt[q + 1] + 3);
      if (y < H - 1) { v = Math.min(v, dt[q + W] + 3); if (x < W - 1) v = Math.min(v, dt[q + W + 1] + 4); if (x > 0) v = Math.min(v, dt[q + W - 1] + 4); }
      dt[q] = v;
    }
    let deepest = 0, core = 0, m0 = 0, m1 = 0, m2 = 0;
    for (let p = 0; p < N; p++) {
      const v = dt[p]; if (!v) continue;
      if (v > deepest) deepest = v;
      if (v >= 3 * flatDepth) { core++; m0 += lab[p * 3]; m1 += lab[p * 3 + 1]; m2 += lab[p * 3 + 2]; }
    }
    if (deepest >= BIG) deepest = 3 * Math.max(W, H); // the whole picture
    let spread = 0;
    if (core) {
      m0 /= core; m1 /= core; m2 /= core;
      for (let p = 0; p < N; p++) if (dt[p] >= 3 * flatDepth) spread += (lab[p * 3] - m0) ** 2 + 4 * ((lab[p * 3 + 1] - m1) ** 2 + (lab[p * 3 + 2] - m2) ** 2);
      spread = Math.sqrt(spread / core);
    }
    return { width: 2 * deepest / 3, core, spread };
  };
  let merged = 0;
  const apart = []; // [color, its relative]: close, but each a surface of its own
  for (const c of order) {
    let best = -1, bd = maxDist;
    for (const d of order) {
      if (d === c || to[d] >= 0 || area[d] < minRatio * area[c]) continue;
      const dd = cd(c, d);
      if (dd < bd) { bd = dd; best = d; }
    }
    if (best < 0) continue;
    const m = flatWidth > 0 ? measure(c) : null, own = !!m && m.width >= flatWidth && m.core > 0 && m.spread <= flatSpread * bd;
    if (log) log({ c, to: best, d: bd, area: area[c], into: area[best], ...(m || {}), kept: own });
    if (own) { apart.push([c, best]); continue; }
    to[c] = best; area[best] += area[c]; area[c] = 0; merged++;
  }
  if (merged) for (let p = 0; p < N; p++) { const l = labels[p]; if (l >= 0 && to[l] >= 0) labels[p] = to[l]; }
  const pairs = apart.filter(([c, d]) => to[c] < 0 && to[d] < 0);
  if (pairs.length && sliverArea > 0) {
    const { comp, n, area: size, label } = components(labels, W, H);
    const per = new Float64Array(n), shared = new Map(); // piece * k + neighbouring color -> border length
    const add = (r, l) => { per[r]++; if (l >= 0) { const key = r * k + l; shared.set(key, (shared.get(key) || 0) + 1); } };
    for (let y = 0, p = 0; y < H; y++) for (let x = 0; x < W; x++, p++) {
      const a = comp[p];
      if (x < W - 1 && comp[p + 1] !== a) { add(a, label[comp[p + 1]]); add(comp[p + 1], label[a]); }
      if (y < H - 1 && comp[p + W] !== a) { add(a, label[comp[p + W]]); add(comp[p + W], label[a]); }
    }
    const join = new Int32Array(n).fill(-1);
    let any = false;
    for (let r = 0; r < n; r++) {
      const c = label[r];
      if (c < 0 || !per[r] || size[r] > sliverArea || (2 * size[r]) / per[r] >= sliverWidth) continue;
      for (const [a, b] of pairs) {
        const o = c === a ? b : c === b ? a : -1;
        if (o >= 0 && (shared.get(r * k + o) || 0) > 0.5 * per[r]) { join[r] = o; any = true; break; }
      }
    }
    if (any) for (let p = 0; p < N; p++) { const o = join[comp[p]]; if (o >= 0) labels[p] = o; }
  }
  return merged;
}

/**
 * Even bands. A highlight or outline stroke is drawn with one width, but blur
 * and a wider bevel on some sides make it come out thick in places and thin in
 * others. Two passes, both only for lines lying inside a single surrounding
 * piece (a highlight drawn on a shape), and both only ever shrinking a piece:
 *
 *  1. A long line whose thin end is a plateau: its spine is found (ridge of
 *     the distance to its border), the thin-end width is its stroke width
 *     (30th percentile along the spine), and it is trimmed inward from its own
 *     border wherever it is wider. A crescent or streak keeps tapering to
 *     nothing instead of having a steady thin end, and is left alone.
 *  2. A SHORT stroke of the same color on the same surrounding piece takes that
 *     stroke width too (too short to show a width of its own, so it borrows the
 *     pen of the long line beside it). A stroke long enough to be a line in its
 *     own right keeps the width it was drawn with, and so does a highlight that
 *     also borders other colors.
 */
export function evenBands(labels, W, H, { maxWidth = 9, minArea = 100, minElong = 8, maxVar = 5, minVar = 1.25, quantile = 0.3, minStroke = 2, inside = 0.85, plateau = 1.4, minSpine = 90, maxWide = 12.6, siblings = true, siblingArea = 30, maxLoss = 1 } = {}) {
  const { comp, n, area, label } = components(labels, W, H);
  const per = new Float64Array(n), x0 = new Int32Array(n).fill(W), y0 = new Int32Array(n).fill(H), x1 = new Int32Array(n).fill(-1), y1 = new Int32Array(n).fill(-1);
  // per piece: the largest share of its border held by one neighbouring COLOR (is it inside one
  // color?), and its border shared with each neighbouring PIECE (which shape is it drawn on?)
  const colCount = new Map(), nbMax = new Float64Array(n), pieceCount = new Map();
  const tally = (a, b) => {
    const kc = a * 4096 + label[b], v = (colCount.get(kc) || 0) + 1; colCount.set(kc, v); if (label[b] >= 0 && v > nbMax[a]) nbMax[a] = v;
    const kp = a * n + b; pieceCount.set(kp, (pieceCount.get(kp) || 0) + 1);
  };
  const hosts = new Map(); // piece -> [neighbouring pieces holding >= 15% of its border]
  const hostsOf = (r) => hosts.get(r) || [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, a = comp[p];
    if (x < x0[a]) x0[a] = x; if (x > x1[a]) x1[a] = x; if (y < y0[a]) y0[a] = y; if (y > y1[a]) y1[a] = y;
    if (x < W - 1 && comp[p + 1] !== a) { per[a]++; per[comp[p + 1]]++; tally(a, comp[p + 1]); tally(comp[p + 1], a); }
    if (y < H - 1 && comp[p + W] !== a) { per[a]++; per[comp[p + W]]++; tally(a, comp[p + W]); tally(comp[p + W], a); }
  }
  for (const [k, v] of pieceCount) { const a = Math.floor(k / n), b = k - a * n; if (v >= 0.15 * per[a]) (hosts.get(a) || hosts.set(a, []).get(a)).push(b); }
  const out = Int32Array.from(labels);
  const BIG = 1 << 28;
  let moved = 0;
  // spine analysis of piece r on a local grid; returns null if the piece touches the image edge
  const analyse = (r) => {
    const gx = x0[r] - 1, gy = y0[r] - 1, gw = x1[r] - x0[r] + 3, gh = y1[r] - y0[r] + 3;
    if (gx < 0 || gy < 0 || gx + gw > W || gy + gh > H) return null;
    const inP = new Uint8Array(gw * gh), dt = new Int32Array(gw * gh);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) { const q = j * gw + i; if (comp[(gy + j) * W + gx + i] === r) { inP[q] = 1; dt[q] = BIG; } }
    // chamfer (3-4) distance to the border of the piece
    for (let j = 1; j < gh - 1; j++) for (let i = 1; i < gw - 1; i++) { const q = j * gw + i; if (inP[q]) dt[q] = Math.min(dt[q], dt[q - 1] + 3, dt[q - gw] + 3, dt[q - gw - 1] + 4, dt[q - gw + 1] + 4); }
    for (let j = gh - 2; j >= 1; j--) for (let i = gw - 2; i >= 1; i--) { const q = j * gw + i; if (inP[q]) dt[q] = Math.min(dt[q], dt[q + 1] + 3, dt[q + gw] + 3, dt[q + gw + 1] + 4, dt[q + gw - 1] + 4); }
    const ridge = [], widths = [];
    for (let j = 1; j < gh - 1; j++) for (let i = 1; i < gw - 1; i++) {
      const q = j * gw + i; if (!inP[q]) continue;
      const v = dt[q];
      if (v >= dt[q - 1] && v >= dt[q + 1] && v >= dt[q - gw] && v >= dt[q + gw] && v >= dt[q - gw - 1] && v >= dt[q - gw + 1] && v >= dt[q + gw - 1] && v >= dt[q + gw + 1]) { ridge.push(q); widths.push((2 * v) / 3 - 1); }
    }
    return { gx, gy, gw, gh, inP, dt, ridge, sorted: widths.sort((a, b) => a - b) };
  };
  // trim piece r to stroke width w, inward from its own border
  const trim = (r, g, w) => {
    const { gx, gy, gw, gh, inP, dt, ridge } = g;
    // local half-width for every pixel: the spine value of the nearest spine pixel
    const dr = new Int32Array(gw * gh).fill(BIG), hv = new Int32Array(gw * gh);
    for (const q of ridge) { dr[q] = 0; hv[q] = dt[q]; }
    for (let j = 1; j < gh - 1; j++) for (let i = 1; i < gw - 1; i++) { const q = j * gw + i; if (!inP[q]) continue; for (const [o, c] of [[q - 1, 3], [q - gw, 3], [q - gw - 1, 4], [q - gw + 1, 4]]) if (dr[o] + c < dr[q]) { dr[q] = dr[o] + c; hv[q] = hv[o]; } }
    for (let j = gh - 2; j >= 1; j--) for (let i = gw - 2; i >= 1; i--) { const q = j * gw + i; if (!inP[q]) continue; for (const [o, c] of [[q + 1, 3], [q + gw, 3], [q + gw + 1, 4], [q + gw - 1, 4]]) if (dr[o] + c < dr[q]) { dr[q] = dr[o] + c; hv[q] = hv[o]; } }
    const half = (3 * (w + 1)) / 2; // target half-width in chamfer units
    // pixels given back take the color of the nearest outside pixel
    const other = new Int32Array(gw * gh).fill(-1), queue = [];
    for (let j = 1; j < gh - 1; j++) for (let i = 1; i < gw - 1; i++) {
      const q = j * gw + i; if (!inP[q]) continue;
      for (const o of [q - 1, q + 1, q - gw, q + gw]) if (!inP[o]) { const l = labels[(gy + ((o / gw) | 0)) * W + gx + (o % gw)]; if (l >= 0) { other[q] = l; queue.push(q); break; } }
    }
    for (let h = 0; h < queue.length; h++) { const q = queue[h]; for (const o of [q - 1, q + 1, q - gw, q + gw]) if (inP[o] && other[o] < 0) { other[o] = other[q]; queue.push(o); } }
    // trimmed inward from the piece's own border by the local excess, so the new edge
    // follows the border's shape rather than the noisier spine
    const cut = [];
    let size = 0;
    for (let j = 1; j < gh - 1; j++) for (let i = 1; i < gw - 1; i++) {
      const q = j * gw + i;
      if (!inP[q]) continue;
      size++;
      if (other[q] >= 0 && hv[q] > half && dt[q] <= hv[q] - half) cut.push(q);
    }
    // Evening is for a stroke with a wart or a slightly heavy stretch. If a large share of the
    // piece would go, it is not one stroke that came out uneven: it has a part that was drawn
    // wide (the thick rounded corner of a lip, a band that ends in a hairline), and is left alone.
    if (cut.length > maxLoss * size) return;
    for (const q of cut) { out[(gy + ((q / gw) | 0)) * W + gx + (q % gw)] = other[q]; moved++; }
  };
  // pass 1: long lines with a plateau thin end set the stroke width
  const pen = new Map(), done = new Uint8Array(n); // key: surrounding piece * 4096 + color -> stroke width
  for (let r = 0; r < n; r++) {
    if (label[r] < 0 || area[r] < minArea || !per[r] || (2 * area[r]) / per[r] >= maxWidth) continue;
    // only a stroke lying inside one piece (a highlight line); a band between two different
    // colors is a rim or a shading step and is sized by the area rule instead
    if (nbMax[r] < inside * per[r]) continue;
    const g = analyse(r);
    if (!g || g.ridge.length < 8) continue;
    const sorted = g.sorted;
    const w = Math.max(minStroke, sorted[Math.floor(sorted.length * quantile)]), w90 = sorted[Math.floor(sorted.length * 0.9)];
    const w10 = Math.max(1, sorted[Math.floor(sorted.length * 0.1)]);
    // band-like: long for its width and not already even. Its thin end must be a plateau:
    // a stroke with a wide bevel on one side is steadily thin elsewhere, while a crescent or
    // streak keeps tapering to nothing (its 10th-percentile width is far below its 30th).
    if (area[r] / w < minElong * w || w90 < minVar * w || w90 > maxVar * w || w > plateau * w10) continue;
    // a line, not a shape: long, and thin even where it is widest (a flare inside a flame has
    // thin tails too, but its body is several pixels wide)
    if (g.ridge.length < minSpine || w90 > maxWide) continue;
    trim(r, g, w);
    done[r] = 1;
    for (const h of hostsOf(r)) { const key = h * 4096 + label[r]; if (!pen.has(key) || w < pen.get(key)) pen.set(key, w); }
  }
  // pass 2: the same pen for the shape's other highlight lines of that color
  if (siblings && pen.size) for (let r = 0; r < n; r++) {
    if (done[r] || label[r] < 0 || area[r] < siblingArea || !per[r] || nbMax[r] < inside * per[r]) continue;
    let w = null;
    for (const h of hostsOf(r)) { const v = pen.get(h * 4096 + label[r]); if (v != null && (w == null || v < w)) w = v; }
    if (w == null || (2 * area[r]) / per[r] >= maxWidth) continue;
    const g = analyse(r);
    if (!g || g.ridge.length < 4) continue;
    const s = g.sorted, w90 = s[Math.floor(s.length * 0.9)], w50 = s[Math.floor(s.length * 0.5)];
    // still a line (not a blob), and actually wider than the pen
    if (w90 > maxWide || w50 < minVar * w || area[r] / w50 < 4 * w50) continue;
    // only a SHORT stroke borrows the pen: one long enough to count as a line of its own
    // (minSpine) keeps the width it was drawn with
    if (area[r] / w50 >= minSpine) continue;
    trim(r, g, w);
  }
  if (moved) labels.set(out);
  return moved;
}



/**
 * Opt-in stylization: tidy small shapes. A shape only a few pixels across is
 * drawn by a handful of blurred source pixels, so its traced outline carries
 * spurs and notches that are not part of the drawing (the colored zones inside
 * small lettering). Each small piece is opened (spurs narrower than 2r go to the
 * neighbour) and then closed (notches narrower than 2r are filled). A piece
 * that would lose more than `maxLoss` of its area is a thin line, not a blob
 * with spurs, and is left as it is. Returns the number of pixels changed.
 */
export function simplifySmall(labels, W, H, { maxArea = 1500, minArea = 20, r = 2, maxLoss = 0.35, close = true } = {}) {
  const N = W * H, cc = components(labels, W, H), { start, pix } = pixelLists(cc.comp, cc.n, N);
  const offs = [];
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r + 1) offs.push([i, j]);
  const pad = 2 * r + 2;
  let total = 0;
  for (let c = 0; c < cc.n; c++) {
    const L = cc.label[c];
    if (L < 0 || cc.area[c] > maxArea || cc.area[c] < minArea) continue;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, area = 0;
    for (let q = start[c]; q < start[c + 1]; q++) {
      const p = pix[q];
      if (labels[p] !== L) continue;
      const y = (p / W) | 0, x = p - y * W;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      area++;
    }
    if (area < minArea) continue;
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, M = new Uint8Array(w * h);
    for (let q = start[c]; q < start[c + 1]; q++) {
      const p = pix[q];
      if (labels[p] !== L) continue;
      const y = (p / W) | 0, x = p - y * W;
      M[(y - y0) * w + (x - x0)] = 1;
    }
    const erode = (A) => {
      const B = new Uint8Array(w * h);
      for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
        if (!A[y * w + x]) continue;
        let ok = 1;
        for (const [i, j] of offs) if (!A[(y + j) * w + x + i]) { ok = 0; break; }
        B[y * w + x] = ok;
      }
      return B;
    };
    const dilate = (A) => {
      const B = new Uint8Array(w * h);
      for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
        if (!A[y * w + x]) continue;
        for (const [i, j] of offs) B[(y + j) * w + x + i] = 1;
      }
      return B;
    };
    const inImg = (x, y) => x + x0 >= 0 && x + x0 < W && y + y0 >= 0 && y + y0 < H;
    const O = dilate(erode(M));
    let kept = 0;
    for (let i = 0; i < w * h; i++) if (O[i] && M[i]) kept++;
    if (kept < (1 - maxLoss) * area) continue;
    // spurs: hand to the neighbouring color, outside in
    let pending = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (M[y * w + x] && !O[y * w + x]) pending.push(y * w + x);
    for (let guard = 0; pending.length && guard < 4 * r + 4; guard++) {
      const next = [], set = [];
      for (const m of pending) {
        const y = (m / w) | 0, x = m - y * w, p = (y + y0) * W + x + x0;
        let best = -1, bn = 0;
        const cand = [];
        forNeighbors(p, W, H, (q) => { if (labels[q] !== L && labels[q] >= 0) cand.push(labels[q]); });
        for (const l of cand) { let n = 0; for (const l2 of cand) if (l2 === l) n++; if (n > bn) { bn = n; best = l; } }
        if (best < 0) next.push(m); else set.push(p, best, m);
      }
      for (let i = 0; i < set.length; i += 3) { labels[set[i]] = set[i + 1]; M[set[i + 2]] = 0; total++; }
      if (next.length === pending.length) break;
      pending = next;
    }
    if (!close) continue;
    // notches: fill
    const C = erode(dilate(M));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const m = y * w + x;
      if (C[m] && !M[m] && inImg(x, y)) { const p = (y + y0) * W + x + x0; if (labels[p] >= 0) { labels[p] = L; total++; } }
    }
  }
  return total;
}

/**
 * Highlights that touch an outline. A small highlight or shade drawn ON a shape (a lighter oval
 * on skin) sits inside that shape; where it comes within a pixel of the shape's edge, the strip of
 * the shape's own color between the two falls below a pixel and is lost, and the highlight ends
 * up touching the outline beyond, cut flat where it touches. Such a piece is recognised by three
 * things: it is small; most of its border (`minShare`) is one color close to its own (`near`: the
 * shape it is a tone of); and the rest of its border is a color much further from it. Its pixels
 * within `gap` of that far color go back to the shape, so the highlight is whole again and closed.
 * A tooth against a lip or an eye against its outline is not a tone of what surrounds it and is
 * left alone. Returns the number of pixels changed.
 */
export function detachIslands(labels, W, H, P, k, { maxArea = 1350, gap = 3, minShare = 0.55, maxOther = 0.4, near = 0.25, minWidth = 4.5, keep = 0.6, rgb = null, PR = null, minSeen = 0, log = null } = {}) {
  const { comp, n, area, label } = components(labels, W, H);
  const per = new Float64Array(n), nb = new Map();
  const add = (r, l) => { per[r]++; if (l >= 0) { const key = r * k + l; nb.set(key, (nb.get(key) || 0) + 1); } };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, a = comp[p];
    if (x < W - 1 && comp[p + 1] !== a) { add(a, label[comp[p + 1]]); add(comp[p + 1], label[a]); }
    if (y < H - 1 && comp[p + W] !== a) { add(a, label[comp[p + W]]); add(comp[p + W], label[a]); }
  }
  const by = new Map();
  for (const [key, cnt] of nb) { const r = Math.floor(key / k), l = key - r * k; if (area[r] <= maxArea && label[r] >= 0 && l !== label[r]) (by.get(r) || by.set(r, []).get(r)).push([l, cnt]); }
  const dist = (a, b) => Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
  const host = new Int32Array(n).fill(-1);
  let any = false;
  for (const [r, list] of by) {
    const c = label[r];
    if (list.length < 2 || !per[r] || (2 * area[r]) / per[r] < minWidth) continue;
    list.sort((u, v) => v[1] - u[1]);
    const [D, cntD] = list[0];
    let other = 0, far = true;
    for (let i = 1; i < list.length; i++) { other += list[i][1]; if (dist(c, list[i][0]) < 1.5 * dist(c, D)) far = false; }
    if (cntD < minShare * per[r] || other > maxOther * per[r] || dist(c, D) >= near || !far) continue;
    host[r] = D; any = true;
  }
  if (!any) return 0;
  // Is the lost strip there? If a strip of the shape's color lies between the piece and the far
  // color, the pixels along the contact are mixtures of three colors and carry some of the
  // shape's. If they are plain mixtures of the piece's color and the far color, the piece ends
  // against the outline as drawn (a patch of shading that runs up to the edge of a beak), and
  // handing its rim back would wrap a band of the shape's color around its end. Each contact
  // pixel is read as piece + a (shape - piece) + b (far - piece), in the bitmap's own values,
  // and `seen` is the mean of a.
  const seenSum = new Float64Array(n), seenN = new Float64Array(n), unmix = rgb && PR && minSeen > 0;
  const out = labels.slice(), lost = new Float64Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x, r = comp[p], D = host[r];
    if (D < 0) continue;
    const c = label[r];
    let hit = false, F = -1;
    for (let dy = -gap; dy <= gap && !hit; dy++) for (let dx = -gap; dx <= gap; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const l = labels[yy * W + xx];
      if (l >= 0 && l !== c && l !== D) { hit = true; F = l; break; }
    }
    if (!hit) continue;
    out[p] = D; lost[r]++;
    if (unmix) {
      const o = p * 4, c3 = c * 3, ux = PR[D * 3] - PR[c3], uy = PR[D * 3 + 1] - PR[c3 + 1], uz = PR[D * 3 + 2] - PR[c3 + 2], vx = PR[F * 3] - PR[c3], vy = PR[F * 3 + 1] - PR[c3 + 1], vz = PR[F * 3 + 2] - PR[c3 + 2];
      const dx = rgb[o] - PR[c3], dy = rgb[o + 1] - PR[c3 + 1], dz = rgb[o + 2] - PR[c3 + 2];
      const uu = ux * ux + uy * uy + uz * uz, vv = vx * vx + vy * vy + vz * vz, uv = ux * vx + uy * vy + uz * vz, det = uu * vv - uv * uv;
      if (det > 1e-6 * uu * vv) { const a = ((dx * ux + dy * uy + dz * uz) * vv - (dx * vx + dy * vy + dz * vz) * uv) / det; seenSum[r] += Math.max(0, Math.min(1, a)); seenN[r]++; }
    }
  }
  const seen = (r) => (seenN[r] ? seenSum[r] / seenN[r] : 1);
  let total = 0;
  for (let p = 0; p < W * H; p++) {
    const r = comp[p];
    if (host[r] < 0 || out[p] === labels[p]) continue;
    if (lost[r] > (1 - keep) * area[r]) continue; // it would mostly disappear: not a highlight with a nick, leave it
    if (unmix && seen(r) < minSeen) continue; // no trace of the shape's color at the contact: the piece ends there
    labels[p] = out[p]; total++;
  }
  if (log) for (let r = 0; r < n; r++) if (host[r] >= 0 && lost[r] > 0) { let sx = 0, sy = 0, m = 0; for (let p = 0; p < W * H; p++) if (comp[p] === r) { sx += p % W; sy += (p / W) | 0; m++; } log({ r, x: sx / m, y: sy / m, c: label[r], host: host[r], area: area[r], lost: lost[r], seen: seen(r), kept: lost[r] <= (1 - keep) * area[r] && !(unmix && seen(r) < minSeen) }); }
  return total;
}
