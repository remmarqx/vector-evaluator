// SVG editability (the Ranking Criterias sheet, 20%), automatic: the sheet's edit task, done the same way for every SVG.
// The task: take the original's largest single-color area (its background left out), select the output's shapes of
// that color and recolor them, then check the whole area changed and nothing around it did. Scored 0-100 on the
// sheet's anchors (100 no issues, 80 minor, 50 major, 0 unusable), also marked down when the area comes in many
// pieces (more to select and clean up). Measured at up to 400 px: enough for areas, quick for every output.
const Edit = (() => {
  const MAX = 400; // (px, the longer side the check works at)
  const NEAR = 60; // (RGB distance: "the same color", allowing for anti-aliasing and small shade shifts)
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

  async function pixels(draw, w, h) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    await draw(g);
    return g.getImageData(0, 0, w, h).data;
  }
  const svgPixels = (svg, w, h) => pixels((g) => new Promise((ok, no) => {
    const im = new Image(), url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    im.onload = () => { g.drawImage(im, 0, 0, w, h); URL.revokeObjectURL(url); ok(); };
    im.onerror = () => { URL.revokeObjectURL(url); no(new Error("the SVG doesn't render")); };
    im.src = url;
  }), w, h);

  /** the original's area to recolor (computed once per image): { w, h, color, mask, size, parts } or null (none) */
  async function region(src) {
    if (src.editRegion !== undefined) return src.editRegion;
    const k = Math.min(1, MAX / Math.max(src.w, src.h)), w = Math.max(1, Math.round(src.w * k)), h = Math.max(1, Math.round(src.h * k));
    const px = await pixels((g) => g.drawImage(src.img, 0, 0, w, h), w, h);
    // coarse colors (8 levels a channel), each with its pixel count, mean color and share of the border
    const bins = new Map(), key = (i) => (px[i] >> 5) * 64 + (px[i + 1] >> 5) * 8 + (px[i + 2] >> 5);
    const binOf = (i) => { const b = key(i); let v = bins.get(b); if (!v) bins.set(b, (v = { n: 0, sum: [0, 0, 0], edge: 0 })); return v; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = 4 * (y * w + x);
      if (px[i + 3] < 128) continue; // (see-through: background)
      const v = binOf(i);
      v.n++;
      for (let c = 0; c < 3; c++) v.sum[c] += px[i + c];
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) v.edge++;
    }
    const border = 2 * (w + h);
    // the background: the color covering most of the border (if it covers a third of it); left out
    const cands = [...bins.values()].filter((v) => v.edge < border / 3).sort((a, b) => b.n - a.n);
    if (!cands.length) return (src.editRegion = null);
    const color = cands[0].sum.map((s) => Math.round(s / cands[0].n));
    const mask = new Uint8Array(w * h);
    let size = 0;
    for (let p = 0; p < w * h; p++) if (px[4 * p + 3] >= 128 && dist([px[4 * p], px[4 * p + 1], px[4 * p + 2]], color) < NEAR) (mask[p] = 1), size++;
    return (src.editRegion = size < 16 ? null : { w, h, color, mask, size, parts: parts(mask, w, h) });
  }

  /** separate pieces of a mask (4-connected, 4 px or more) */
  function parts(mask, w, h) {
    const seen = new Uint8Array(w * h), stack = [];
    let n = 0;
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || seen[s]) continue;
      let count = 0;
      stack.push(s);
      seen[s] = 1;
      while (stack.length) {
        const p = stack.pop(), x = p % w;
        count++;
        for (const q of [p - w, p + w, x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1])
          if (q >= 0 && q < w * h && mask[q] && !seen[q]) (seen[q] = 1), stack.push(q);
      }
      if (count >= 4) n++;
    }
    return Math.max(1, n);
  }

  /** between anchor points [x, score], straight lines; outside them the end scores */
  function along(x, pts) {
    if (x <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++)
      if (x <= pts[i][0]) return Math.round(pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * (x - pts[i - 1][0])) / (pts[i][0] - pts[i - 1][0]));
    return pts[pts.length - 1][1];
  }
  /** coverage: share of the area that changed; spill: changes outside it, as a share of its size; pieces: shapes
   *  selected per piece of the area -> 0-100 on the sheet's anchors (100 clean, 80 minor, 50 major, 0 unusable) */
  function score(coverage, spill, pieces) {
    const s = Math.min(along(coverage, [[0.4, 0], [0.7, 50], [0.9, 80], [0.97, 100]]),
      along(spill, [[0.02, 100], [0.05, 80], [0.15, 50], [0.4, 0]]));
    return Math.min(s, pieces > 10 ? 50 : pieces > 3 ? 80 : 100); // (many fragments: more to select and clean up)
  }

  /** out: { v (the tracer's layers, crop), frame } -> { score, coverage, spill, shapes, parts, color, note } or null (no area) */
  async function check(src, out) {
    const reg = await region(src);
    if (!reg) return null;
    const { w, h, mask, color } = reg;
    const hex = "#" + color.map((c) => c.toString(16).padStart(2, "0")).join("");
    // that color's shapes, but not the page: the shape seen at all four corners is the background, which a designer
    // recoloring the artwork wouldn't select even when it's the same color (a stacked SVG's full-page shapes under it
    // are artwork, and stay selectable)
    const [cx0, cy0] = out.v.crop || [0, 0], g = document.createElement("canvas").getContext("2d");
    const corners = [[0.5, 0.5], [out.frame.w - 0.5, 0.5], [0.5, out.frame.h - 0.5], [out.frame.w - 0.5, out.frame.h - 0.5]].map(([x, y]) => [x - cx0, y - cy0]);
    const has = (L, [x, y]) => g.isPointInPath((L.p2d ||= new Path2D(L.d)), x, y, L.rule === "evenodd" ? "evenodd" : "nonzero");
    const tops = corners.map((pt) => out.v.layers.findLastIndex((L) => has(L, pt)));
    const pageAt = tops.every((t) => t >= 0 && t === tops[0]) ? tops[0] : -1;
    const picked = out.v.layers.filter((L, i) => dist(rgbOf(L.hex), color) < NEAR && i !== pageAt);
    if (!picked.length) return { score: 0, coverage: 0, spill: 0, shapes: 0, parts: reg.parts, color: hex, note: `no shape in ${hex}: the edit can't be made` };
    const [cx, cy] = out.v.crop || [0, 0];
    const svg = (recolor) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${-cx} ${-cy} ${out.frame.w} ${out.frame.h}" preserveAspectRatio="none">${
      out.v.layers.map((L) => { const f = recolor && picked.includes(L) ? "#ff00ff" : L.hex;
        return `<path d="${L.d}" fill="${f}"${L.rule ? ` fill-rule="${L.rule}"` : ""}${L.stroke ? ` stroke="${f}" stroke-width="${L.stroke}"` : ""}/>`; }).join("")}</svg>`;
    const [a, b] = await Promise.all([svgPixels(svg(false), w, h), svgPixels(svg(true), w, h)]);
    // the area grown by 1 px: an anti-aliased edge changing isn't spill
    const near = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) if (mask[p]) for (const q of [p, p - 1, p + 1, p - w, p + w]) if (q >= 0 && q < w * h) near[q] = 1;
    let hit = 0, spill = 0;
    for (let p = 0; p < w * h; p++) {
      const i = 4 * p;
      if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) <= 40) continue;
      if (mask[p]) hit++;
      else if (!near[p]) spill++;
    }
    const shapes = picked.reduce((n, L) => n + (L.d.match(/[Mm]/g) || []).length, 0);
    const coverage = hit / reg.size, spillShare = spill / reg.size;
    return { score: score(coverage, spillShare, shapes / reg.parts), coverage, spill: spillShare, shapes, parts: reg.parts, color: hex,
      note: `${hex} recolored: ${Math.round(coverage * 100)}% of the area changed, ${Math.round(spillShare * 100)}% spilled outside it, ${shapes} shape${shapes === 1 ? "" : "s"} for ${reg.parts} piece${reg.parts === 1 ? "" : "s"}` };
  }

  // self-check of the scoring rules (runs once on load; a failure shows in the console)
  console.assert(score(1, 0, 1) === 100 && score(0.9, 0, 1) === 80 && score(0.7, 0, 1) === 50 && score(0.3, 0, 1) === 0, "edit.js: coverage anchors");
  console.assert(score(1, 0.05, 1) === 80 && score(1, 0.15, 1) === 50 && score(1, 0.5, 1) === 0, "edit.js: spill anchors");
  console.assert(score(1, 0, 5) === 80 && score(1, 0, 20) === 50, "edit.js: fragments");
  return { check, score };
})();
