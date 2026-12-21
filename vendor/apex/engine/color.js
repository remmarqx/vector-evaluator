// Color utilities: sRGB <-> OKLab (perceptual space used for clustering).

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function rgbToOklab(r, g, b) {
  const lr = LIN[r], lg = LIN[g], lb = LIN[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function toSrgb(x) {
  const v = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

export function oklabToRgb(L, a, b) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    toSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    toSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    toSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Convert RGBA pixel data to a packed Float32Array of OKLab triples. */
export function imageToOklab(data, n) {
  const out = new Float32Array(n * 3);
  let pr = -1, pg = -1, pb = -1, L = 0, A = 0, B = 0;
  for (let i = 0, j = 0, o = 0; i < n; i++, j += 4, o += 3) {
    const r = data[j], g = data[j + 1], b = data[j + 2];
    if (r !== pr || g !== pg || b !== pb) {
      [L, A, B] = rgbToOklab(r, g, b);
      pr = r; pg = g; pb = b;
    }
    out[o] = L; out[o + 1] = A; out[o + 2] = B;
  }
  return out;
}

/** Alpha mask (1 = opaque enough to trace) or null when the image is fully opaque. */
export function opaqueMask(data, n) {
  let any = false;
  const mask = new Uint8Array(n);
  for (let i = 0, j = 3; i < n; i++, j += 4) {
    if (data[j] >= 128) mask[i] = 1; else any = true;
  }
  return any ? mask : null;
}

export function toHex(r, g, b) {
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

const linOf = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const encOf = (x) => Math.max(0, Math.min(1, x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055));

/**
 * The colors a mixture of two colors passes through, as the picture makes it. Anti-aliasing,
 * resampling and compression all average the stored sRGB values, and such an average does not
 * travel along the straight line between the two colors in OKLab: between two different hues
 * it sags towards grey (halfway between a yellow and a blue it lies 0.06 off that line, between
 * a red and a green 0.10; between a color and white, black or a grey, hardly at all). Returns
 * that path as `n + 1` OKLab points from the first color to the second (a packed Float32Array).
 */
export function mixPath(aL, aA, aB, bL, bA, bB, n = 8) {
  const srgb = (L, A, B) => {
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3, m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3, s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
    return [encOf(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), encOf(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), encOf(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
  };
  const oklab = (r, g, b) => {
    const lr = linOf(r), lg = linOf(g), lb = linOf(b);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb), m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb), s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
  };
  const a = [aL, aA, aB], b = [bL, bA, bB], ra = srgb(aL, aA, aB), rb = srgb(bL, bA, bB);
  // (a color outside the sRGB range does not survive the round trip; what it lost is put back,
  // so the path still starts and ends exactly on the two colors)
  const ea = oklab(ra[0], ra[1], ra[2]), eb = oklab(rb[0], rb[1], rb[2]);
  const out = new Float32Array((n + 1) * 3);
  for (let i = 0; i <= n; i++) {
    const t = i / n, m = oklab(ra[0] + t * (rb[0] - ra[0]), ra[1] + t * (rb[1] - ra[1]), ra[2] + t * (rb[2] - ra[2]));
    for (let j = 0; j < 3; j++) out[i * 3 + j] = m[j] + (1 - t) * (a[j] - ea[j]) + t * (b[j] - eb[j]);
  }
  return out;
}

/** Squared distance from a color to a path made by `mixPath`; `cw` is the weight of the two chroma axes. */
export function pathDist2(px, py, pz, path, cw = 1) {
  let best = Infinity;
  for (let i = 0; i + 5 < path.length; i += 3) {
    const ax = path[i], ay = path[i + 1], az = path[i + 2], ux = path[i + 3] - ax, uy = path[i + 4] - ay, uz = path[i + 5] - az;
    const vx = px - ax, vy = py - ay, vz = pz - az, L2 = ux * ux + cw * (uy * uy + uz * uz);
    let t = L2 > 1e-12 ? (vx * ux + cw * (vy * uy + vz * uz)) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const rx = vx - t * ux, ry = vy - t * uy, rz = vz - t * uz, d = rx * rx + cw * (ry * ry + rz * rz);
    if (d < best) best = d;
  }
  return best;
}

/**
 * The mixing paths between the colors of a palette (packed OKLab triples), each made when first
 * asked for. `get(a, b)` is the path from color a to color b; `sag(a, b)` is how far that path
 * strays from the straight line between the two at most, measured with chroma weight `cw`.
 */
export function mixPaths(P, cw = 1, n = 8) {
  const k = P.length / 3, paths = new Map(), sags = new Map();
  const get = (a, b) => {
    const key = a * k + b;
    let p = paths.get(key);
    if (!p) {
      p = mixPath(P[a * 3], P[a * 3 + 1], P[a * 3 + 2], P[b * 3], P[b * 3 + 1], P[b * 3 + 2], n);
      const line = Float32Array.of(p[0], p[1], p[2], p[n * 3], p[n * 3 + 1], p[n * 3 + 2]);
      let s = 0;
      for (let i = 3; i < n * 3; i += 3) s = Math.max(s, pathDist2(p[i], p[i + 1], p[i + 2], line, cw));
      paths.set(key, p); sags.set(key, Math.sqrt(s));
    }
    return p;
  };
  return { get, sag: (a, b) => { get(a, b); return sags.get(a * k + b); } };
}
