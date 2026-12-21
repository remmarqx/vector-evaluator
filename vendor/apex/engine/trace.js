// Boundary graph tracing.
//
// Every boundary between two regions is traced exactly once along pixel
// edges and split into "chains" at junctions (vertices where 3+ regions
// meet). Each region's outline is then assembled from shared chains, so
// neighbouring shapes reuse identical curves and never leave gaps.
//
// Vertices live on the (W+1)x(H+1) pixel-corner grid. Directions:
// 0 = right, 1 = down, 2 = left, 3 = up (screen coordinates, y down).

const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

export function traceChains(R, W, H) {
  const W1 = W + 1;
  const hB = new Uint8Array((H + 1) * W); // horizontal edge (x,y)-(x+1,y)
  const vB = new Uint8Array(H * W1); // vertical edge (x,y)-(x,y+1)
  for (let y = 0; y <= H; y++) {
    for (let x = 0; x < W; x++) {
      const a = y > 0 ? R[(y - 1) * W + x] : -1;
      const b = y < H ? R[y * W + x] : -1;
      if (a !== b) hB[y * W + x] = 1;
    }
  }
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x <= W; x++) {
      const a = x > 0 ? R[row + x - 1] : -1;
      const b = x < W ? R[row + x] : -1;
      if (a !== b) vB[y * W1 + x] = 1;
    }
  }
  const hV = new Uint8Array(hB.length), vV = new Uint8Array(vB.length);

  const isB = (x, y, d) => {
    switch (d) {
      case 0: return x < W && hB[y * W + x] === 1;
      case 1: return y < H && vB[y * W1 + x] === 1;
      case 2: return x > 0 && hB[y * W + x - 1] === 1;
      default: return y > 0 && vB[(y - 1) * W1 + x] === 1;
    }
  };
  const isVisited = (x, y, d) => {
    switch (d) {
      case 0: return hV[y * W + x] === 1;
      case 1: return vV[y * W1 + x] === 1;
      case 2: return hV[y * W + x - 1] === 1;
      default: return vV[(y - 1) * W1 + x] === 1;
    }
  };
  const visit = (x, y, d) => {
    switch (d) {
      case 0: hV[y * W + x] = 1; break;
      case 1: vV[y * W1 + x] = 1; break;
      case 2: hV[y * W + x - 1] = 1; break;
      default: vV[(y - 1) * W1 + x] = 1;
    }
  };
  const deg = (x, y) => (isB(x, y, 0) ? 1 : 0) + (isB(x, y, 1) ? 1 : 0) + (isB(x, y, 2) ? 1 : 0) + (isB(x, y, 3) ? 1 : 0);
  const lab = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? -1 : R[y * W + x]);

  const chains = [];
  const walk = (x0, y0, d0, closed) => {
    const pts = [x0, y0];
    let x = x0, y = y0, d = d0;
    for (;;) {
      visit(x, y, d);
      x += DX[d]; y += DY[d];
      pts.push(x, y);
      if (x === x0 && y === y0) break;
      if (deg(x, y) !== 2) break;
      const l = (d + 3) & 3, r = (d + 1) & 3;
      d = isB(x, y, d) ? d : isB(x, y, l) ? l : r;
    }
    let left, right;
    switch (d0) {
      case 0: left = lab(x0, y0 - 1); right = lab(x0, y0); break;
      case 1: left = lab(x0, y0); right = lab(x0 - 1, y0); break;
      case 2: left = lab(x0 - 1, y0); right = lab(x0 - 1, y0 - 1); break;
      default: left = lab(x0 - 1, y0 - 1); right = lab(x0, y0 - 1);
    }
    chains.push({ pts: Int32Array.from(pts), left, right, closed });
  };

  // Chains that start and end at junctions
  for (let y = 0; y <= H; y++) {
    for (let x = 0; x <= W; x++) {
      if (deg(x, y) <= 2) continue;
      for (let d = 0; d < 4; d++) if (isB(x, y, d) && !isVisited(x, y, d)) walk(x, y, d, false);
    }
  }
  // Remaining boundaries are closed loops without junctions
  for (let y = 0; y <= H; y++)
    for (let x = 0; x < W; x++) if (hB[y * W + x] && !hV[y * W + x]) walk(x, y, 0, true);
  for (let y = 0; y < H; y++)
    for (let x = 0; x <= W; x++) if (vB[y * W1 + x] && !vV[y * W1 + x]) walk(x, y, 1, true);

  return chains;
}

function dirOf(dx, dy) {
  return dx > 0 ? 0 : dy > 0 ? 1 : dx < 0 ? 2 : 3;
}

/** Signed shoelace sum (2x area) of a chain's raw polyline. */
export function chainShoelace(pts) {
  let s = 0;
  for (let i = 0; i + 3 < pts.length; i += 2) s += pts[i] * pts[i + 3] - pts[i + 2] * pts[i + 1];
  return s;
}

/**
 * Assemble closed rings per region from chain half-edges, keeping the region
 * on the left. At ambiguous (checkerboard) vertices the tightest left turn is
 * taken, matching the 4-connectivity used for regions.
 */
export function buildRings(chains, emit, nRegions, W) {
  const W1 = W + 1;
  const hChain = [], hRev = [], hReg = [], hSv = [], hEv = [], hFd = [], hLd = [];
  const add = (c, rev, reg, sv, ev, fd, ld) => {
    hChain.push(c); hRev.push(rev); hReg.push(reg); hSv.push(sv); hEv.push(ev); hFd.push(fd); hLd.push(ld);
  };
  for (let i = 0; i < chains.length; i++) {
    const { pts, left, right } = chains[i];
    const n = pts.length;
    const sk = pts[1] * W1 + pts[0], ek = pts[n - 1] * W1 + pts[n - 2];
    const fd = dirOf(pts[2] - pts[0], pts[3] - pts[1]);
    const ld = dirOf(pts[n - 2] - pts[n - 4], pts[n - 1] - pts[n - 3]);
    if (left >= 0 && emit[left]) add(i, false, left, sk, ek, fd, ld);
    if (right >= 0 && emit[right]) add(i, true, right, ek, sk, (ld + 2) & 3, (fd + 2) & 3);
  }
  const H = hChain.length;
  const index = new Map();
  for (let h = 0; h < H; h++) {
    const key = hSv[h] * nRegions + hReg[h];
    const list = index.get(key);
    if (list) list.push(h); else index.set(key, [h]);
  }
  const used = new Uint8Array(H);
  const rings = new Array(nRegions);
  for (let h0 = 0; h0 < H; h0++) {
    if (used[h0]) continue;
    used[h0] = 1;
    const ring = [h0];
    const reg = hReg[h0];
    let cur = h0;
    for (let guard = 0; guard < H + 1; guard++) {
      const v = hEv[cur];
      const cands = index.get(v * nRegions + reg) || [];
      const ld = hLd[cur];
      let pick = -1;
      for (const want of [(ld + 3) & 3, ld, (ld + 1) & 3]) {
        for (const c of cands) if ((c === h0 || !used[c]) && hFd[c] === want) { pick = c; break; }
        if (pick >= 0) break;
      }
      if (pick < 0 || pick === h0) break;
      used[pick] = 1;
      ring.push(pick);
      cur = pick;
    }
    (rings[reg] || (rings[reg] = [])).push(ring);
  }
  return { rings, hChain, hRev };
}
