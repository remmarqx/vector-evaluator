// Scores a vectorized result against its source image, per the Vectorized Image Evaluation Standard
// (https://claude.ai/artifact/XC3wafUwuxE3DK9zMJYMKN, rev 23): 9 criteria scored 1-5 from a measured metric, weighted
// by profile, floors, hard fails, verdict bands. Each output mode is scored on its own. Measured at native resolution.
// Not measured here (marked N/A, weight shared out as the standard says): Typography (needs OCR), Thin Geometry
// (needs line tracing). Also not measured: detail retention %, corner retention and angle, wobble, halo width, the
// reviewer's visual check and the 4x render.
"use strict";

const Eval = (() => {
  const CRITERIA = [
    ["edge", "Edge & Detail Fidelity"],
    ["curve", "Curve & Corner Fidelity"],
    ["color", "Color & Tone Accuracy"],
    ["structure", "Structural Integrity"],
    ["noise", "Artifact & Noise Handling"],
    ["type", "Typography & Micro-Text"],
    ["alpha", "Transparency & Soft Transitions"],
    ["thin", "Thin Geometry & Patterns"],
    ["aspect", "Aspect Ratio Extremes"],
  ];
  const WEIGHTS = {
    logo: { edge: 15, curve: 15, color: 15, structure: 10, noise: 10, type: 10, alpha: 10, thin: 10, aspect: 5 },
    text: { edge: 10, curve: 15, color: 5, structure: 15, noise: 10, type: 20, alpha: 5, thin: 15, aspect: 5 },
  };

  // ------------------------------------------------------------ color
  const lab = (r, g, b) => DTP.Vectorize.rgb2lab(r, g, b); // Apex's own sRGB -> Lab (D65)
  const labCache = new Map();
  const labOf = (r, g, b) => {
    const k = (r << 16) | (g << 8) | b;
    let v = labCache.get(k);
    if (!v) labCache.set(k, (v = lab(r, g, b)));
    return v;
  };
  const de76 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  function de2000([L1, a1, b1], [L2, a2, b2]) {
    const rad = Math.PI / 180;
    const C1 = Math.hypot(a1, b1), C2 = Math.hypot(a2, b2), Cm = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(Cm ** 7 / (Cm ** 7 + 25 ** 7)));
    const a1p = (1 + G) * a1, a2p = (1 + G) * a2;
    const C1p = Math.hypot(a1p, b1), C2p = Math.hypot(a2p, b2);
    const h1p = (Math.atan2(b1, a1p) / rad + 360) % 360, h2p = (Math.atan2(b2, a2p) / rad + 360) % 360;
    let dhp = 0;
    if (C1p * C2p) {
      dhp = h2p - h1p;
      if (dhp > 180) dhp -= 360;
      else if (dhp < -180) dhp += 360;
    }
    const dLp = L2 - L1, dCp = C2p - C1p, dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);
    const Lpm = (L1 + L2) / 2, Cpm = (C1p + C2p) / 2;
    let hpm = h1p + h2p;
    if (C1p * C2p) hpm = (Math.abs(h1p - h2p) > 180 ? hpm + (hpm < 360 ? 360 : -360) : hpm) / 2;
    const T = 1 - 0.17 * Math.cos((hpm - 30) * rad) + 0.24 * Math.cos(2 * hpm * rad) +
      0.32 * Math.cos((3 * hpm + 6) * rad) - 0.2 * Math.cos((4 * hpm - 63) * rad);
    const dTh = 30 * Math.exp(-(((hpm - 275) / 25) ** 2));
    const Rc = 2 * Math.sqrt(Cpm ** 7 / (Cpm ** 7 + 25 ** 7));
    const Sl = 1 + (0.015 * (Lpm - 50) ** 2) / Math.sqrt(20 + (Lpm - 50) ** 2), Sc = 1 + 0.045 * Cpm, Sh = 1 + 0.015 * Cpm * T;
    const Rt = -Math.sin(2 * dTh * rad) * Rc;
    return Math.sqrt((dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh));
  }
  // (Sharma, Wu & Dalal's reference pair)
  console.assert(Math.abs(de2000([50, 2.6772, -79.7751], [50, 0, -82.7485]) - 2.0425) < 1e-3, "ΔE2000 is off");

  const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

  // ------------------------------------------------------------ pixels
  function rgbaOf(img, w, h) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(img, 0, 0, w, h);
    return g.getImageData(0, 0, w, h).data;
  }
  async function rasterize(svg, w, h) {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    try {
      const im = new Image();
      await new Promise((ok, bad) => ((im.onload = ok), (im.onerror = () => bad(new Error("the SVG doesn't render"))), (im.src = url)));
      return rgbaOf(im, w, h);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  /** RGBA over a solid color -> RGB */
  function over(px, bg) {
    const n = px.length / 4, out = new Uint8ClampedArray(n * 3);
    for (let i = 0; i < n; i++) {
      const a = px[4 * i + 3] / 255;
      for (let c = 0; c < 3; c++) out[3 * i + c] = px[4 * i + c] * a + bg[c] * (1 - a);
    }
    return out;
  }
  /** edge pixels: the strongest Sobel response over R, G, B above T */
  function edges(rgb, w, h, T = 96) {
    const e = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        let m = 0;
        for (let c = 0; c < 3; c++) {
          const p = (dx, dy) => rgb[3 * (i + dy * w + dx) + c];
          const gx = p(1, -1) + 2 * p(1, 0) + p(1, 1) - p(-1, -1) - 2 * p(-1, 0) - p(-1, 1);
          const gy = p(-1, 1) + 2 * p(0, 1) + p(1, 1) - p(-1, -1) - 2 * p(0, -1) - p(1, -1);
          m = Math.max(m, Math.hypot(gx, gy));
        }
        if (m > T) e[i] = 1;
      }
    return e;
  }
  /** the mean of a over the (2r+1)² window around each pixel (clamped at the image's edge) */
  function boxAvg(a, w, h, r) {
    const W = w + 1, I = new Float64Array(W * (h + 1)), o = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0, row = 0; x < w; x++) (row += a[y * w + x]), (I[(y + 1) * W + x + 1] = I[y * W + x + 1] + row);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
        o[y * w + x] = (I[y1 * W + x1] - I[y0 * W + x1] - I[y1 * W + x0] + I[y0 * W + x0]) / ((x1 - x0) * (y1 - y0));
      }
    return o;
  }
  /** smooth ramps (gradient, fade, shadow): over a 9x9 window the color keeps changing the same way, at least 0.1
   *  level per px. Grain and JPEG noise change as much but in every direction, so their mean change cancels out.
   *  shortcut: per channel, sRGB levels; upgrade to Lab if a ramp that only shifts hue at even lightness is missed */
  function ramps(rgb, w, h) {
    const n = w * h, out = new Uint8Array(n);
    const gx = new Float32Array(n), gy = new Float32Array(n), ga = new Float32Array(n);
    for (let c = 0; c < 3; c++) {
      for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          gx[i] = (rgb[3 * (i + 1) + c] - rgb[3 * (i - 1) + c]) / 2;
          gy[i] = (rgb[3 * (i + w) + c] - rgb[3 * (i - w) + c]) / 2;
          ga[i] = Math.hypot(gx[i], gy[i]);
        }
      const mx = boxAvg(gx, w, h, 4), my = boxAvg(gy, w, h, 4), ma = boxAvg(ga, w, h, 4);
      for (let i = 0; i < n; i++) {
        const m = Math.hypot(mx[i], my[i]);
        if (m >= 0.1 && m >= 0.7 * ma[i]) out[i] = 1;
      }
    }
    return out;
  }
  {
    // a shallow left-to-right ramp is one; noise of the same strength isn't
    const w = 40, ramp = new Uint8ClampedArray(w * w * 3), noise = new Uint8ClampedArray(w * w * 3);
    for (let i = 0; i < w * w; i++) for (let c = 0; c < 3; c++) (ramp[3 * i + c] = 100 + (i % w) * 0.3), (noise[3 * i + c] = 100 + ((i * 7919) % 13) * 3);
    console.assert(ramps(ramp, w, w)[20 * w + 20] === 1 && ramps(noise, w, w)[20 * w + 20] === 0, "ramps() is off");
  }
  /** each pixel's distance to the nearest set pixel (chamfer 1 / √2) */
  function distance(mask, w, h) {
    const d = new Float32Array(w * h), S = Math.SQRT2;
    for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : 1e9;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let v = d[i];
        if (x > 0) v = Math.min(v, d[i - 1] + 1);
        if (y > 0) {
          v = Math.min(v, d[i - w] + 1);
          if (x > 0) v = Math.min(v, d[i - w - 1] + S);
          if (x < w - 1) v = Math.min(v, d[i - w + 1] + S);
        }
        d[i] = v;
      }
    for (let y = h - 1; y >= 0; y--)
      for (let x = w - 1; x >= 0; x--) {
        const i = y * w + x;
        let v = d[i];
        if (x < w - 1) v = Math.min(v, d[i + 1] + 1);
        if (y < h - 1) {
          v = Math.min(v, d[i + w] + 1);
          if (x < w - 1) v = Math.min(v, d[i + w + 1] + S);
          if (x > 0) v = Math.min(v, d[i + w - 1] + S);
        }
        d[i] = v;
      }
    return d;
  }
  /** connected groups of set pixels (8-neighbours) -> [{ n: size, at: [x, y] of its first pixel }] */
  function components(mask, w, h) {
    const seen = new Uint8Array(w * h), sizes = [], st = [];
    for (let i0 = 0; i0 < mask.length; i0++) {
      if (!mask[i0] || seen[i0]) continue;
      let n = 0;
      seen[i0] = 1;
      st.push(i0);
      while (st.length) {
        const i = st.pop(), x = i % w, y = (i / w) | 0;
        n++;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy, j = yy * w + xx;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h && mask[j] && !seen[j]) (seen[j] = 1), st.push(j);
          }
      }
      sizes.push({ n, at: [i0 % w, (i0 / w) | 0] });
    }
    return sizes;
  }
  /** holes: areas outside the ink that don't reach the image's edge (a letter's counter, a ring's middle)
   *  -> [{ n, at: [x, y], px: [pixel indexes] }] */
  function holes(ink, w, h, minSize) {
    const out = new Uint8Array(w * h), st = [];
    const push = (i) => !ink[i] && !out[i] && ((out[i] = 1), st.push(i));
    for (let x = 0; x < w; x++) push(x), push((h - 1) * w + x);
    for (let y = 0; y < h; y++) push(y * w), push(y * w + w - 1);
    while (st.length) {
      const i = st.pop(), x = i % w, y = (i / w) | 0;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (y > 0) push(i - w);
      if (y < h - 1) push(i + w);
    }
    const list = [];
    for (let i0 = 0; i0 < out.length; i0++) {
      if (ink[i0] || out[i0]) continue;
      const px = [i0];
      out[i0] = 1;
      for (let k = 0; k < px.length; k++) {
        const i = px[k], x = i % w, y = (i / w) | 0;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
          if (j >= 0 && !ink[j] && !out[j]) (out[j] = 1), px.push(j);
      }
      if (px.length >= minSize) {
        let sx = 0, sy = 0;
        px.forEach((i) => ((sx += i % w), (sy += (i / w) | 0)));
        list.push({ n: px.length, at: [Math.round(sx / px.length), Math.round(sy / px.length)], px });
      }
    }
    return list;
  }
  /** the median of a binary mask over a (2r+1)² window: its majority */
  const median = (m, w, h, r) => boxAvg(m, w, h, r).map((v) => (v > 0.5 ? 1 : 0));
  /** a mask's outline length in px: the summed gradient of the mask after a 3x3 box blur (coarea formula), which,
   *  unlike counting pixel steps, gets shorter when a corner is rounded and longer when an edge wobbles */
  function outline(m, w, h) {
    const u = new Float32Array(w * h);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let k = 0;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h) k += m[yy * w + xx];
          }
        u[y * w + x] = k / 9;
      }
    let L = 0;
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        L += Math.hypot(u[i + 1] - u[i - 1], u[i + w] - u[i - w]) / 2;
      }
    return L;
  }
  {
    // a 40 px square's outline is about 160 px; cutting its corners shortens it
    const sq = new Uint8Array(64 * 64);
    for (let y = 12; y < 52; y++) for (let x = 12; x < 52; x++) sq[y * 64 + x] = 1;
    const L = outline(sq, 64, 64);
    console.assert(Math.abs(L / 160 - 1) < 0.03, "outline() is off", L);
  }
  /** a path as Apex writes it (absolute M / L / C / Z) -> its contours: [{area (shoelace over its points), nodes}] */
  function contours(d) {
    const out = [];
    let cur = null;
    const t = d.match(/[MLCZ]|-?\d*\.?\d+(?:e-?\d+)?/gi) || [];
    for (let i = 0, cmd = null; i < t.length; ) {
      if (/^[MLCZ]$/i.test(t[i])) {
        cmd = t[i++].toUpperCase();
        if (cmd === "Z" && cur) out.push(cur), (cur = null);
        continue;
      }
      const k = cmd === "C" ? 6 : 2;
      const v = t.slice(i, i + k).map(Number);
      i += k;
      if (cmd === "M" || !cur) {
        if (cur) out.push(cur);
        cur = { pts: [], nodes: 0 };
        if (cmd === "M") cmd = "L"; // (more pairs after a move are lines)
      }
      for (let j = 0; j < v.length; j += 2) cur.pts.push([v[j], v[j + 1]]);
      cur.nodes++;
    }
    if (cur) out.push(cur);
    return out.map(({ pts, nodes }) => {
      let a = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x0, y0] = pts[i], [x1, y1] = pts[(i + 1) % pts.length];
        a += x0 * y1 - x1 * y0;
      }
      const cx = pts.reduce((t, p) => t + p[0], 0) / pts.length, cy = pts.reduce((t, p) => t + p[1], 0) / pts.length;
      return { area: Math.abs(a) / 2, nodes, at: [cx, cy] }; // (at: the mean of its points, for vm.js)
    });
  }

  // ------------------------------------------------------------ measuring
  /**
   * src: { img, w, h } at native size. out: { v (the tracer's result), own (its SVG), frame (tracer pixels) }.
   * mode: "removed" | "preserved". bg: the source's background "#hex" or null.
   */
  /** a layer as SVG: a filled shape (with a stroke in its own color, Vexel's seam closer), or an outline (line: true:
   *  a stroke of its own color, no fill); f: the color to draw it in (the editability test recolors) */
  const pathOf = (L, f = L.hex) => L.line
    ? `<path d="${L.d}" fill="none" stroke="${f}" stroke-width="${L.stroke}"${L.cap ? ` stroke-linecap="${L.cap}"` : ""}${L.join ? ` stroke-linejoin="${L.join}"` : ""}/>`
    : `<path d="${L.d}" fill="${f}"${L.rule ? ` fill-rule="${L.rule}"` : ""}${L.stroke ? ` stroke="${f}" stroke-width="${L.stroke}"` : ""}/>`;

  async function measure(src, out, mode, bg) {
    const { w, h } = src;
    const n = w * h;
    const small = Math.min(w, h) < 256; // (the standard: double the px tolerances)
    const px = src.px || (src.px = rgbaOf(src.img, w, h));
    let transparent = 0;
    for (let i = 0; i < n; i++) if (px[4 * i + 3] < 128) transparent++;
    const alphaSrc = transparent > n * 0.001;
    const bgRgb = bg && !alphaSrc ? hexRgb(bg) : [255, 255, 255];
    const bgLab = bg && !alphaSrc ? lab(...bgRgb) : null;
    const hardFails = [];

    // validate the file
    const doc = new DOMParser().parseFromString(out.own, "image/svg+xml");
    const valid = !doc.querySelector("parsererror") && doc.documentElement.nodeName === "svg";
    if (!valid) hardFails.push("Invalid or unparseable SVG.");
    if (/<image\b|data:image/i.test(out.own)) hardFails.push("Embedded raster inside the vector.");

    // render in the source's frame, at its native size
    const { v, frame } = out;
    const [cx, cy] = v.crop || [0, 0];
    const paths = v.layers.map((L) => pathOf(L)).join("");
    // an imported SVG (out.exact) is measured as the file itself, drawn by the browser: every feature exactly as it shows
    const ex = out.exact ? new DOMParser().parseFromString(out.exact, "image/svg+xml").documentElement : null;
    const svgAt = ex
      ? (W, H) => (ex.setAttribute("width", W), ex.setAttribute("height", H), new XMLSerializer().serializeToString(ex)) // (its own aspect, as the import drew it)
      : (W, H) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${-cx} ${-cy} ${frame.w} ${frame.h}" preserveAspectRatio="none">${paths}</svg>`;
    const r = await rasterize(svgAt(w, h), w, h);
    const S = over(px, bgRgb), R = over(r, bgRgb);

    // ink: what isn't background, in the source and in the render. Background kept: any background-colored pixel
    // (a letter's counter is a hole). Background removed: only the background reaching the edges, as Apex's eraser
    // takes it (a white star inside a badge is the logo's own white)
    const srcInk = new Uint8Array(n), outInk = new Uint8Array(n);
    const bgLike = (C, i) => !!bgLab && de76(labOf(C[3 * i], C[3 * i + 1], C[3 * i + 2]), bgLab) <= 10;
    for (let i = 0; i < n; i++) {
      srcInk[i] = alphaSrc ? (px[4 * i + 3] >= 128 ? 1 : 0) : bgLike(S, i) ? 0 : 1;
      outInk[i] = r[4 * i + 3] >= 128 && (mode === "removed" || !bgLike(R, i)) ? 1 : 0;
    }
    if (mode === "removed" && !alphaSrc && bgLab) {
      const edgeBg = new Uint8Array(n), st = [];
      const push = (i) => !srcInk[i] && !edgeBg[i] && ((edgeBg[i] = 1), st.push(i));
      for (let x = 0; x < w; x++) push(x), push((h - 1) * w + x);
      for (let y = 0; y < h; y++) push(y * w), push(y * w + w - 1);
      while (st.length) {
        const i = st.pop(), x = i % w, y = (i / w) | 0;
        if (x > 0) push(i - 1);
        if (x < w - 1) push(i + 1);
        if (y > 0) push(i - w);
        if (y < h - 1) push(i + w);
      }
      for (let i = 0; i < n; i++) srcInk[i] = edgeBg[i] ? 0 : 1;
    }

    // Edge & Detail: mean distance between the two edge maps, both ways
    const eS = edges(S, w, h), eR = edges(R, w, h);
    const dS = distance(eS, w, h), dR = distance(eR, w, h);
    // transition areas (gradient, fade, shadow): the source changes smoothly there, away from its edges. A vector's
    // band steps there are graded under Color & Tone, not as misplaced edges.
    const ramp = ramps(S, w, h);
    let rampN = 0;
    for (let i = 0; i < n; i++) ramp[i] = ramp[i] && dS[i] > 3 && (mode === "preserved" || srcInk[i]) ? (rampN++, 1) : 0;
    let sumA = 0, nA = 0, sumB = 0, nB = 0;
    for (let i = 0; i < n; i++) {
      if (eR[i] && !ramp[i]) (sumA += Math.min(dS[i], 50)), nA++;
      if (eS[i]) (sumB += Math.min(dR[i], 50)), nB++;
    }
    const edgeDev = nA && nB ? (sumA / nA + sumB / nB) / 2 : nA || nB ? 50 : 0;

    // Curve & Corner: outline length, vector against the source's, each after a 3 px median.
    // shortcut: the art's outline against the background only, not the borders between its colors; corners and
    // wobble aren't measured on their own, upgrade with contour tracing if the ratio misses them
    // (the vector's mask gets the median too: anti-aliased seams between its adjacent fills are inside the art)
    // shortcut: heavy JPEG blocking survives a 3x3 median and lengthens the source's outline (q15: about 5%, so a
    // clean vector reads as "rounded"); a wider median erases hairlines. Upgrade: denoise the source image, not the mask
    const lenS = outline(median(srcInk, w, h, 1), w, h), lenO = outline(median(outInk, w, h, 1), w, h);
    const lenRatio = lenS > 0 ? lenO / lenS : null;

    // Color & Tone: each traced color's region (its solid inside) against the source pixels under it
    const keyOf = new Map(v.layers.map((L) => [hexRgb(L.hex).join(","), L.hex]));
    const region = new Map();
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (r[4 * i + 3] < 255 || ramp[i] || (mode === "removed" && !srcInk[i])) continue;
        const k = `${r[4 * i]},${r[4 * i + 1]},${r[4 * i + 2]}`;
        const hex = keyOf.get(k);
        if (!hex) continue;
        let inside = true;
        for (const j of [i - 1, i + 1, i - w, i + w])
          if (r[4 * j + 3] < 255 || `${r[4 * j]},${r[4 * j + 1]},${r[4 * j + 2]}` !== k) inside = false;
        if (!inside) continue;
        const e = de2000(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), labOf(r[4 * i], r[4 * i + 1], r[4 * i + 2]));
        const g = region.get(hex) || { sum: 0, n: 0 };
        g.sum += e;
        g.n++;
        region.set(hex, g);
      }
    const regions = [...region].map(([hex, g]) => ({ hex, mean: g.sum / g.n, n: g.n })).sort((a, b) => b.mean - a.mean);
    const colorPx = regions.reduce((t, g) => t + g.n, 0);
    const colorMean = colorPx ? regions.reduce((t, g) => t + g.mean * g.n, 0) / colorPx : null;
    const colorMax = regions.length ? regions[0].mean : null;
    // transitions: mean and p95 ΔE2000 over the transition area, when it's more than 1% of the image
    let trans = null;
    if (rampN > n * 0.01) {
      const es = [];
      for (let i = 0; i < n; i++)
        if (ramp[i]) es.push(de2000(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), labOf(R[3 * i], R[3 * i + 1], R[3 * i + 2])));
      es.sort((a, b) => a - b);
      trans = { mean: es.reduce((t, e) => t + e, 0) / es.length, p95: es[Math.floor(es.length * 0.95)], pct: (rampN / n) * 100 };
    }

    // Artifact & Noise: stray paths under 4 px² (source px), per megapixel; nodes
    const s2 = (w / frame.w) * (h / frame.h);
    const cs = v.layers.flatMap((L) => contours(L.d));
    const strays = cs.filter((c) => c.area * s2 < 4 * (small ? 2 : 1)).length;
    const nodes = cs.reduce((t, c) => t + c.nodes, 0);
    const perMP = strays / (n / 1e6);
    if (nodes > 50000) hardFails.push(`${nodes.toLocaleString()} nodes: over 50,000 for a logo.`);

    // Structural: hairline gaps (see-through where the source has ink, with fill on both sides within 2 px), holes
    const gapMask = new Uint8Array(n);
    let gapPx = 0;
    const filled = (x, y) => x >= 0 && y >= 0 && x < w && y < h && r[4 * (y * w + x) + 3] >= 192;
    const sides = (x, y, dx, dy) => (filled(x - dx, y - dy) || filled(x - 2 * dx, y - 2 * dy)) && (filled(x + dx, y + dy) || filled(x + 2 * dx, y + 2 * dy));
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (r[4 * i + 3] >= 64 || !srcInk[i]) continue;
        // (only where the source is clearly the art's color: a narrow channel of background between two shapes has
        //  soft, off-white edge pixels that the eraser rightly takes as background)
        if (alphaSrc ? px[4 * i + 3] < 250 : bgLab && de76(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), bgLab) <= 25) continue;
        if (sides(x, y, 1, 0) || sides(x, y, 0, 1)) (gapMask[i] = 1), gapPx++;
      }
    // a gap sits inside the art: a few see-through pixels at the tip of a background channel are that channel's
    // edge (Edge & Detail measures it), not a gap between fills - dropped when they touch it more than they run
    const open = (j) => r[4 * j + 3] < 64 && !gapMask[j];
    const gapList = components(gapMask, w, h).filter(({ at: [x0, y0] }) => {
      const st = [y0 * w + x0], seen = new Set(st);
      let size = 0, touch = 0;
      while (st.length) {
        const i = st.pop(), x = i % w, y = (i / w) | 0;
        size++;
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx, yy = y + dy, j = yy * w + xx;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h || seen.has(j)) continue;
            if (gapMask[j]) seen.add(j), st.push(j);
            else if (open(j)) seen.add(j), touch++;
          }
      }
      return touch <= size / 2;
    });
    const gaps = gapList.length;
    gapPx = gapList.reduce((t, c) => t + c.n, 0);
    const gapAt = gapList.sort((a, b) => b.n - a.n).slice(0, 3).map((c) => c.at);
    const minHole = Math.max(4, Math.round(n * 0.00002)) * (small ? 2 : 1);
    const hS = holes(srcInk, w, h, minHole), hO = holes(outInk, w, h, minHole);
    // a hole of one with no pixel in a hole of the other: missing (filled in) or extra (opened up)
    const inAny = (list) => { const m = new Uint8Array(n); list.forEach((c) => c.px.forEach((i) => (m[i] = 1))); return m; };
    const mS = inAny(hS), mO = inAny(hO);
    const missing = hS.filter((c) => !c.px.some((i) => mO[i])).map((c) => c.at);
    const extra = hO.filter((c) => !c.px.some((i) => mS[i])).map((c) => c.at);
    const holesSrc = hS.length, holesOut = hO.length;

    // Transparency: soft IoU of the render's alpha against what the mode should keep: the source's alpha; removing an
    // opaque background, its foreground; keeping it, the whole frame
    const want = (i) => (alphaSrc ? px[4 * i + 3] / 255 : mode === "removed" ? srcInk[i] : 1);
    let lo = 0, hi = 0, partial = 0, seen = 0, bgN = 0, bgWrong = 0;
    const alphaBad = new Uint8Array(n); // (where it's mostly see-through on one side only: for the spotlight)
    for (let i = 0; i < n; i++) {
      // (an opaque source has no soft alpha to match: both sides at their 50% contour)
      const a = want(i), b = alphaSrc ? r[4 * i + 3] / 255 : r[4 * i + 3] >= 128 ? 1 : 0;
      if (Math.abs(a - b) > 0.5) alphaBad[i] = 1;
      lo += Math.min(a, b);
      hi += Math.max(a, b);
      if (alphaSrc && px[4 * i + 3] > 0) seen++, px[4 * i + 3] < 248 && partial++;
      // the background as the mode wants it: see-through (transparent source, or removed), else the source's color
      if (alphaSrc ? px[4 * i + 3] < 8 : mode === "removed" ? !srcInk[i] : bgLike(S, i)) {
        bgN++;
        if (alphaSrc || mode === "removed" ? r[4 * i + 3] >= 250 : r[4 * i + 3] < 128 || !bgLike(R, i)) bgWrong++;
      }
    }
    const iou = hi ? lo / hi : 1;
    // shortcut: "soft" = over 5% of the visible pixels partly transparent (feather, shadow, glow), not just
    // anti-aliasing; upgrade to per-region detection if mixed hard / soft art scores wrong
    const soft = alphaSrc && partial > seen * 0.05;
    const alphaWhat = alphaSrc ? "source alpha" : mode === "removed" ? "source foreground" : "full frame (background kept)";
    const wrongBg = bgN > 0 && bgWrong > bgN * 0.5;
    if (wrongBg)
      hardFails.push(
        alphaSrc
          ? "Wrong background for the mode: the source's transparent background came out opaque."
          : mode === "removed"
            ? "Wrong background for the mode: an opaque background fill left in the background-removed output."
            : "Wrong background for the mode: the background is missing or replaced in the background-preserved output.",
      );

    // Aspect: the vector's frame against the source's; anything outside it is clipped
    // (an imported SVG is measured as the file itself, in its own frame: nothing stretched or clipped)
    const ratioErr = out.exact ? 0 : Math.abs(frame.w / frame.h / (w / h) - 1);
    const clipped = !out.exact && (cx < -0.5 || cy < -0.5 || cx + v.w > frame.w + 0.5 || cy + v.h > frame.h + 0.5);
    if (ratioErr > 0.01) hardFails.push(`Aspect ratio off by ${(ratioErr * 100).toFixed(2)}% (over 1%).`);
    if (clipped) hardFails.push("Content falls outside the viewBox (clipped).");

    // the difference map: where they differ (ΔE76 > 10), colored by what kind of difference it is
    const dc = document.createElement("canvas");
    dc.width = w;
    dc.height = h;
    const dg = dc.getContext("2d");
    const di = dg.createImageData(w, h);
    // an outline shifted by a pixel or less: the original's color is within 1 px in the vector, and the vector's color within
    // 1 px in the original (a filled-in hole or a lost line has no such neighbor, so it stays missing / extra)
    const near = (A, B, i) => { // is B's color at i within 1 px of i in A?
      const x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy, j = yy * w + xx;
          if (xx >= 0 && yy >= 0 && xx < w && yy < h &&
            Math.abs(A[3 * j] - B[3 * i]) + Math.abs(A[3 * j + 1] - B[3 * i + 1]) + Math.abs(A[3 * j + 2] - B[3 * i + 2]) < 45) return true;
        }
      return false;
    };
    const nearEdge = (i) => near(R, S, i) && near(S, R, i);
    const KIND = { missing: [37, 99, 235], extra: [219, 39, 119], color: [245, 158, 11], edge: [100, 116, 139] };
    const parts = { missing: 0, extra: 0, color: 0, edge: 0 };
    let off = 0;
    for (let i = 0; i < n; i++) {
      const e = de76(labOf(S[3 * i], S[3 * i + 1], S[3 * i + 2]), labOf(R[3 * i], R[3 * i + 1], R[3 * i + 2]));
      if (e <= 10) continue;
      off++;
      const k = nearEdge(i) ? "edge" : srcInk[i] && !outInk[i] ? "missing" : !srcInk[i] && outInk[i] ? "extra" : "color";
      parts[k]++;
      di.data.set(KIND[k], 4 * i);
      di.data[4 * i + 3] = k === "edge" ? 110 : 235;
    }
    dg.putImageData(di, 0, 0);
    for (const k in parts) parts[k] = (parts[k] / n) * 100;

    return {
      small, alphaSrc, valid, hardFails,
      edge: { dev: edgeDev },
      color: { mean: colorMean, max: colorMax, regions, count: new Set(v.layers.map((L) => L.hex)).size, trans },
      noise: { strays, perMP, nodes },
      structure: { closed: 100, gaps, gapPx, gapAt, holesSrc, holesOut, missing, extra },
      curve: { ratio: lenRatio, lenS, lenO },
      alpha: { iou, what: alphaWhat, soft, wrongBg },
      aspect: { err: ratioErr, clipped },
      diff: { url: dc.toDataURL(), pct: (off / n) * 100, parts }, // (parts: % of the picture of each kind)
      raw: { px, r, S, R, srcInk, outInk, bgRgb, bgLab, svgAt, ramp, alphaBad, gapAt: gapList.map((c) => c.at) }, // (for vm.js)
    };
  }

  // ------------------------------------------------------------ scoring
  const band = (x, steps) => { // steps: [limit for 5, 4, 3, 2]; past the last: 1
    for (let k = 0; k < steps.length; k++) if (x <= steps[k]) return 5 - k;
    return 1;
  };
  const f = (x, d = 1) => (x == null ? "—" : x.toFixed(d));

  function score(m, profile = "logo") {
    const t = m.small ? 2 : 1;
    const rows = {
      edge: {
        score: band(m.edge.dev, [0.5 * t, 1 * t, 1.5 * t, 3 * t]),
        value: `Mean edge deviation ${f(m.edge.dev, 2)} px` + (m.small ? " (tolerance doubled: small source)" : ""),
        limit: `≤ ${0.5 * t} px is 5, ≤ ${1.5 * t} px is 3. Detail retention % not measured.`,
      },
      curve:
        m.curve.ratio == null
          ? { score: null, value: "No outline to compare", limit: "" }
          : {
              score: band(Math.abs(m.curve.ratio - 1), [0.02, 0.035, 0.05, 0.1]),
              value: `Outline length ratio ${f(m.curve.ratio, 3)} (${Math.round(m.curve.lenO)} vs source ${Math.round(m.curve.lenS)} px)` +
                (m.curve.ratio < 0.95 ? ": shorter, corners rounded or curves flattened" : m.curve.ratio > 1.05 ? ": longer, jagged or wobbly" : ""),
              limit: "0.98–1.02 is 5, 0.95–1.05 is 3, under 0.90 or over 1.10 is 1. Corners and wobble not measured.",
            },
      color: (() => {
        const c = m.color, tr = c.trans;
        const flat = c.mean == null ? null : c.mean <= 2 && c.max <= 5 ? 5 : c.mean <= 3.5 && c.max <= 7.5 ? 4 : c.mean <= 5 && c.max <= 10 ? 3 : c.mean <= 8 ? 2 : 1;
        const soft = !tr ? null : tr.mean <= 1 && tr.p95 <= 3 ? 5 : tr.mean <= 3 ? 4 : tr.mean <= 5 ? 3 : tr.mean <= 8 ? 2 : 1;
        if (flat == null && soft == null) return { score: null, value: "No solid regions to compare", limit: "" };
        return {
          score: Math.min(flat ?? 5, soft ?? 5),
          value: [
            flat != null && `Flat: ΔE2000 mean ${f(c.mean)}, worst region ${f(c.max)} (${c.regions[0].hex}); ${c.count} colors`,
            tr && `transitions (${f(tr.pct)}% of the image): mean ${f(tr.mean)}, p95 ${f(tr.p95)}` + (tr.mean > 8 ? ": flattened" : ""),
          ].filter(Boolean).join("; "),
          limit: "Flat: mean ≤ 2 & max ≤ 5 is 5, mean ≤ 5 & max ≤ 10 is 3. Transitions: mean ≤ 1 & p95 ≤ 3 is 5, mean ≤ 5 is 3. The lower counts.",
        };
      })(),
      structure: (() => {
        const st = m.structure;
        const holesOk = st.holesSrc === st.holesOut && !st.missing.length && !st.extra.length;
        const at = (l) => l.slice(0, 3).map(([x, y]) => `${x},${y}`).join("; ");
        const s = !m.valid || !holesOk ? 1 : band(m.structure.gaps, [0, 1, 2, 5]);
        return {
          score: s,
          value: `${m.valid ? "Valid SVG" : "Invalid SVG"}, ${m.structure.closed}% closed paths, ${m.structure.gaps} gap${m.structure.gaps === 1 ? "" : "s"} (${m.structure.gapPx} px${m.structure.gaps ? `, at ${m.structure.gapAt.map(([x, y]) => `${x},${y}`).join("; ")}` : ""}), holes ${st.holesOut} vs source ${st.holesSrc}` +
            (st.missing.length ? `, filled in at ${at(st.missing)}` : "") +
            (st.extra.length ? `, extra at ${at(st.extra)}` : ""),
          limit: "Holes must match; 0 gaps is 5, ≤ 2 hairline gaps is 3.",
        };
      })(),
      noise: {
        score: band(m.noise.perMP, [0, 2, 5, 10]),
        value: `${m.noise.strays} stray path${m.noise.strays === 1 ? "" : "s"} < 4 px² (${f(m.noise.perMP)} per MP); ${m.noise.nodes.toLocaleString()} nodes`,
        limit: "0 strays is 5, ≤ 5 is 3. No reference vector: node ratio not scored.",
      },
      type: { score: null, value: "Not measured: needs OCR", limit: "" },
      alpha: {
        score: m.alpha.wrongBg ? 1 : band(1 - m.alpha.iou, m.alpha.soft ? [0.02, 0.045, 0.07, 0.1] : [0.03, 0.04, 0.05, 0.1]),
        value: `Soft IoU ${f(m.alpha.iou, 3)} vs ${m.alpha.what}; ${m.alpha.soft ? "soft" : "hard"} alpha` + (m.alpha.wrongBg ? "; wrong background for the mode" : ""),
        limit: m.alpha.soft
          ? "Soft alpha: IoU ≥ 0.98 is 5, ≥ 0.93 is 3. Halo width not measured."
          : "Hard alpha: IoU ≥ 0.97 is 5, ≥ 0.95 is 3. Halo width not measured.",
      },
      thin: { score: null, value: "Not measured: needs line tracing", limit: "" },
      aspect: {
        score: m.aspect.clipped ? 1 : band(m.aspect.err * 100, [0.1, 0.3, 0.5, 1]),
        value: `Ratio error ${(m.aspect.err * 100).toFixed(3)}%, ${m.aspect.clipped ? "content clipped" : "nothing clipped"}`,
        limit: "≤ 0.1% is 5, ≤ 0.5% is 3; over 1% fails.",
      },
    };
    const W = WEIGHTS[profile];
    const list = CRITERIA.map(([id, name]) => ({ id, name, weight: W[id], ...rows[id] }));
    const on = list.filter((c) => c.score != null);
    const wSum = on.reduce((s, c) => s + c.weight, 0);
    on.forEach((c) => (c.share = (c.weight / wSum) * 100)); // (N/A weight shared out proportionally)
    const total = Math.round(on.reduce((s, c) => s + (c.share * c.score) / 5, 0));
    const floor = on.some((c) => c.score < 3);
    const verdict =
      m.hardFails.length || floor || total < 70 ? "Fail" : total < 80 ? "Conditional" : total < 90 ? "Pass with notes" : "Pass";
    return { rows: list, total, verdict, floor, hardFails: m.hardFails };
  }
  console.assert(band(0.4, [0.5, 1, 1.5, 3]) === 5 && band(2, [0.5, 1, 1.5, 3]) === 2 && band(9, [0.5, 1, 1.5, 3]) === 1, "band() is off");

  return {
    measure, score, CRITERIA, WEIGHTS,
    lib: { de2000, de76, labOf, rgbaOf, rasterize, distance, holes, contours, hexRgb, outline, median, pathOf },
  };
})();
