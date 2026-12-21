/* The new engine (./engine/, vendored from the Vectorizer project) behind DTP.Vectorize.trace's result shape.
 * Pure: no DOM, so it runs in the module worker (./engine-worker.js) and in Node (tests/test_engine_adapter.mjs).
 *
 *   runEngine({ data, width, height, background }, opts, progress) -> { layers, stats }
 *     data: RGBA at the size given; pixels with alpha < 128 are not traced (see-through stays see-through)
 *     background: null, or 1 per pixel that is background (erased by the customer, or the color all round the border:
 *       found by vectorize.js). The engine traces the picture as it is - the background too, so the cut between it and
 *       the art falls where the picture puts it - and the shapes lying mostly on the background are left out.
 *     opts: colors (a number: at most that many, enforced | "auto": as many as the engine finds, its own limit),
 *       palette ([{key, hex}]: exactly those colors),
 *       bgColor ([r, g, b]: the background's color: a shape within `tolerance` of it (Lab, default 20) that touches the
 *       background, or is small (a letter's counter), is background too; a large one inside the art stays a color),
 *       factor (traced pixels per given pixel: the result is written in DTP.Vectorize's traced pixels),
 *       upscale, budget (working pixels), engine (extra engine options): by default the Vectorizer's own (presets.js:
 *       its Auto preset, or Pixel art for a small picture with few colors)
 *     progress(fraction 0..1, stage text)
 *   layers: [{ key, hex, rgb, share, d }], largest first; d absolute M / L / C / Z only (the engine's arcs and
 *     quadratics are kept as the cubics it carries for them), each color's shapes in the cut-out form: the colors
 *     tile the art edge to edge, a hole wound against its outline (nonzero fill).
 *
 *   The one place that knows the engine: tracing on a shared Vectorizer API server instead (POST /api/v1/vectorize,
 *   cut-outs grouped by color, cubics only) would change runEngine here and nothing that calls DTP.Vectorize.
 */
import { prepareImage, vectorize } from "./engine/index.js";
import { AUTO, PIXEL, BUDGET, VERSION, looksLikePixelArt } from "./presets.js";

/** the upscale factor: `upscale`, lowered so the working image stays within `budget` pixels (as the Vectorizer does) */
export function prepScale(w, h, { upscale = AUTO.upscale, budget = BUDGET } = {}) {
  let s = upscale;
  if (w * h * s * s > budget) s = Math.max(1, Math.floor(Math.sqrt(budget / (w * h)) * 4) / 4);
  return s;
}

const num = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
};

/** an engine ring ([x0, y0, then 0, x, y (a line) | 1, x1, y1, x2, y2, x, y (a cubic)]) -> "M… L… C… Z" */
export function ringToD(p, k = 1) {
  const f = (v) => num(v * k);
  let d = `M${f(p[0])} ${f(p[1])}`;
  for (let i = 2; i < p.length; ) {
    if (p[i] === 0) {
      d += `L${f(p[i + 1])} ${f(p[i + 2])}`;
      i += 3;
    } else if (p[i] === 1) {
      d += `C${f(p[i + 1])} ${f(p[i + 2])} ${f(p[i + 3])} ${f(p[i + 4])} ${f(p[i + 5])} ${f(p[i + 6])}`;
      i += 7;
    } else throw new Error(`unknown ring segment ${p[i]}`);
  }
  return d + "Z";
}

const hex2rgb = (h) => {
  const n = parseInt(String(h).replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
/** CIE Lab (D65), as vectorize.js's rgb2lab */
function lab(r, g, b) {
  const lin = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const R = lin(r),
    G = lin(g),
    B = lin(b);
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const x = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047),
    y = f(R * 0.2126 + G * 0.7152 + B * 0.0722),
    z = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const rgbHex = (r, g, b) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

/** the engine's result -> layers (one per color, every shape of it, holes included: the cut-out form).
 *  shapes: the ones kept (default: all); shares are of the kept shapes' area */
export function toLayers(result, { factor = 1, palette = null, shapes = result.shapes } = {}) {
  const byColor = new Map(),
    areaOf = new Map();
  for (const sh of shapes) {
    const d = sh.rings.map((r) => ringToD(r.p, factor)).join("");
    byColor.set(sh.c, (byColor.get(sh.c) || "") + d);
    areaOf.set(sh.c, (areaOf.get(sh.c) || 0) + (sh.area || 0));
  }
  const total = [...areaOf.values()].reduce((s, a) => s + a, 0) || 1;
  const keyOf = (c) => {
    if (!palette) return null;
    const hit = palette.find((e) => {
      const [r, g, b] = hex2rgb(e.hex);
      return r === c.r && g === c.g && b === c.b;
    });
    return hit ? hit.key : null;
  };
  return [...byColor.keys()]
    .sort((a, b) => areaOf.get(b) - areaOf.get(a))
    .map((i, n) => {
      const c = result.palette[i];
      return {
        key: keyOf(c) || `c${n}`,
        hex: rgbHex(c.r, c.g, c.b),
        rgb: [c.r, c.g, c.b].map(Math.round),
        share: Math.round((areaOf.get(i) / total) * 1000) / 1000,
        d: byColor.get(i),
      };
    });
}

/** how much of a shape lies on the marked pixels (mask: 1 per pixel, W x H, the shape's own units) -> 0..1.
 *  Its rings filled (nonzero) at the pixel centers, scanline by scanline; cubics flattened. */
export function shareOn(shape, mask, W, H) {
  const edges = [];
  for (const { p } of shape.rings) {
    let x0 = p[0],
      y0 = p[1];
    const sx = x0,
      sy = y0;
    const put = (x, y) => {
      if (y !== y0) edges.push([x0, y0, x, y]);
      x0 = x;
      y0 = y;
    };
    for (let i = 2; i < p.length; ) {
      if (p[i] === 0) {
        put(p[i + 1], p[i + 2]);
        i += 3;
      } else {
        const [ax, ay, x1, y1, x2, y2, x, y] = [x0, y0, ...p.slice(i + 1, i + 7)];
        for (let k = 1; k <= 8; k++) {
          const t = k / 8,
            u = 1 - t;
          put(u * u * u * ax + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x, u * u * u * ay + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y);
        }
        i += 7;
      }
    }
    put(sx, sy);
  }
  if (!edges.length) return 0;
  let y0 = Infinity,
    y1 = -Infinity;
  for (const e of edges) (y0 = Math.min(y0, e[1], e[3])), (y1 = Math.max(y1, e[1], e[3]));
  let on = 0,
    all = 0;
  const xs = [];
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(H - 1, Math.ceil(y1)); y++) {
    const cy = y + 0.5;
    xs.length = 0;
    for (const [ax, ay, bx, by] of edges)
      if ((ay <= cy && by > cy) || (by <= cy && ay > cy)) xs.push([ax + ((cy - ay) / (by - ay)) * (bx - ax), by > ay ? 1 : -1]);
    xs.sort((a, b) => a[0] - b[0]);
    let wind = 0;
    for (let k = 0; k < xs.length - 1; k++) {
      wind += xs[k][1];
      if (!wind) continue;
      // pixels whose centers lie between the two crossings
      const from = Math.max(0, Math.ceil(xs[k][0] - 0.5)),
        to = Math.min(W - 1, Math.ceil(xs[k + 1][0] - 0.5) - 1);
      for (let x = from; x <= to; x++) {
        all++;
        on += mask[y * W + x];
      }
    }
  }
  return all ? on / all : 0;
}

/** whether a shape's outline runs along marked pixels (within a pixel and a half of one of its points) */
export function touches(shape, mask, W, H) {
  for (const { p } of shape.rings)
    for (let i = 0; i < p.length; ) {
      const x = i === 0 ? p[0] : p[i] === 0 ? p[i + 1] : p[i + 5],
        y = i === 0 ? p[1] : p[i] === 0 ? p[i + 2] : p[i + 6];
      i += i === 0 ? 2 : p[i] === 0 ? 3 : 7;
      for (let dy = -1.5; dy <= 1.5; dy += 1.5)
        for (let dx = -1.5; dx <= 1.5; dx += 1.5) {
          const X = Math.floor(x + dx),
            Y = Math.floor(y + dy);
          if (X >= 0 && Y >= 0 && X < W && Y < H && mask[Y * W + X]) return true;
        }
    }
  return false;
}

/** the colors of a result's shapes, largest first -> [index into result.palette] */
const colorsBy = (shapes) => {
  const a = new Map();
  for (const sh of shapes) a.set(sh.c, (a.get(sh.c) || 0) + (sh.area || 0));
  return [...a.keys()].sort((x, y) => a.get(y) - a.get(x));
};

/** trace with the new engine -> { layers, stats } (see the top of the file) */
export function runEngine(image, opts = {}, progress = () => {}) {
  const t0 = Date.now();
  const { width: w, height: h } = image;
  const bgMask = image.background && image.background.some((v) => v) ? image.background : null;
  const pal = opts.palette && opts.palette.length ? opts.palette : null;
  const auto = !(Number(opts.colors) > 0);
  // the Vectorizer's own settings: Auto, or Pixel art (traced along its pixel edges) for a small picture of few colors;
  // the customer's count (when they pick one) is enforced over the preset's own limit
  const pixel = looksLikePixelArt(image);
  const preset = pixel ? PIXEL : AUTO;
  const want = pal ? pal.length : auto ? null : Math.max(1, Math.min(12, Number(opts.colors)));
  const scale = prepScale(w, h, { upscale: opts.upscale ?? preset.upscale, budget: opts.budget ?? BUDGET });
  progress(0.01, "Preparing the image");
  const prepared = prepareImage({ data: image.data, width: w, height: h, origWidth: w, origHeight: h }, { scale, denoise: preset.denoise, method: "details" });
  const base = { ...preset.engine, ...(opts.engine || {}), difference: false };
  const step = (lo, hi) => (stage, f) => progress(lo + (hi - lo) * Math.max(0, Math.min(1, f)), stage);
  // the art's shapes: those not lying mostly on the background
  // and, in the background's own color, those that touch it (the background reaching in where the flood stopped)
  // or are small (a letter's counter); a large area of it inside the art (a white box, stripes) stays a color
  const bgLab = opts.bgColor ? lab(...opts.bgColor) : null,
    tol2 = (opts.tolerance || 20) ** 2;
  const split = (res) => {
    if (!bgMask && !bgLab) return { art: res.shapes, bg: [] };
    const isBgColor = res.palette.map((c) => !!bgLab && lab(c.r, c.g, c.b).reduce((s, v, k) => s + (v - bgLab[k]) ** 2, 0) < tol2);
    const art = [],
      bg = [];
    for (const sh of res.shapes) (bgMask && shareOn(sh, bgMask, w, h) > 0.5 ? bg : art).push(sh);
    const artArea = art.reduce((s, sh) => s + (sh.area || 0), 0);
    const seen = art.filter((sh) => isBgColor[sh.c] && ((sh.area || 0) < artArea * 0.02 || (bgMask && touches(sh, bgMask, w, h))));
    return { art: art.filter((sh) => !seen.includes(sh)), bg: bg.concat(seen) };
  };
  // the background is traced too: a fixed palette gets its colors added (as found), a count one more color
  const bgColors = (res, parts) => colorsBy(parts.bg).map((i) => [res.palette[i].r, res.palette[i].g, res.palette[i].b]);
  const span = auto || pal ? 1 : 0.6; // (room for a second run: only when the first found more than allowed)
  let runs = 1;
  let result, parts;
  if (pal && bgMask) {
    // a fixed palette over a background: the background's colors found first (a quick count run), then the palette
    result = vectorize(prepared, { ...base, maxColors: want + 1, palette: null }, step(0.02, 0.5));
    parts = split(result);
    const extra = bgColors(result, parts).slice(0, 2);
    result = vectorize(prepared, { ...base, palette: [...pal.map((e) => hex2rgb(e.hex)), ...extra] }, step(0.5, 1));
    parts = split(result);
    runs = 2;
  } else {
    const count = want ? { maxColors: want + (bgMask ? 1 : 0) } : {};
    result = vectorize(prepared, { ...base, ...count, palette: pal ? pal.map((e) => hex2rgb(e.hex)) : null }, step(0.02, span));
    parts = split(result);
  }
  const found = colorsBy(parts.art).length;
  if (want && !pal && found > want) {
    // more colors than allowed (the engine's count is a target, not a limit): again with the main ones only
    progress(span, `Keeping the ${want} main colors`);
    const main = colorsBy(parts.art).slice(0, want).map((i) => [result.palette[i].r, result.palette[i].g, result.palette[i].b]);
    result = vectorize(prepared, { ...base, palette: [...main, ...bgColors(result, parts).slice(0, 2)] }, step(span, 1));
    parts = split(result);
    runs++;
  }
  // still more (an art shape took a background color): the smallest colors go to their nearest kept one
  let art = parts.art;
  const order = colorsBy(art);
  if (want && !pal && order.length > want) {
    const kept = order.slice(0, want),
      P = result.palette,
      d2 = (a, b) => (P[a].r - P[b].r) ** 2 + (P[a].g - P[b].g) ** 2 + (P[a].b - P[b].b) ** 2;
    const to = new Map(order.slice(want).map((c) => [c, kept.reduce((b, k) => (d2(c, k) < d2(c, b) ? k : b), kept[0])]));
    art = art.map((sh) => (to.has(sh.c) ? { ...sh, c: to.get(sh.c) } : sh));
  }
  progress(1, "Done");
  const layers = toLayers(result, { factor: opts.factor || 1, palette: pal, shapes: art });
  return {
    layers,
    stats: { engine: "new", version: VERSION.version, copied: VERSION.copied, preset: pixel ? "pixel" : "auto", ms: Date.now() - t0, runs, found, colors: layers.length, scale, workW: prepared.width, workH: prepared.height, shapes: art.length, nodes: result.stats.nodes },
  };
}
