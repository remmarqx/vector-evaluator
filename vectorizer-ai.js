// Vectorizer.AI, called as production calls it (Nico's production payload, Dec 16): the image goes to the
// local server (serve.py), which adds the API key and production's settings (unlimited colors, gap filler on, SVG, nothing kept
// on their side). One call (one API credit) serves both modes: the API has no background option, so "Background
// removed" drops the largest shape touching all four borders, the rule Vector Metrics sets for its benchmark.
// Vexel v4-r1 comes the same way: serve.py relays the image to a running Vexel (tracer vexel, upscale v4-r1), and its
// SVG is read by the same code; its two modes use the same rule.
"use strict";

/** an engine whose SVG comes from the local server: who (for messages), url (serve.py's relay) */
const SvgEngine = (() => {
  /** an SVG arc as cubic Béziers, ≤ 90° each (the SVG spec's endpoint-to-center conversion) -> [[x1, y1, x2, y2, x, y]] */
  function arc(x1, y1, rx, ry, phi, large, sweep, x2, y2) {
    if (!rx || !ry || (x1 === x2 && y1 === y2)) return [[x1, y1, x2, y2, x2, y2]];
    (rx = Math.abs(rx)), (ry = Math.abs(ry));
    const co = Math.cos((phi * Math.PI) / 180), si = Math.sin((phi * Math.PI) / 180);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2, xp = co * dx + si * dy, yp = -si * dx + co * dy;
    const lam = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
    if (lam > 1) (rx *= Math.sqrt(lam)), (ry *= Math.sqrt(lam));
    const den = rx * rx * yp * yp + ry * ry * xp * xp;
    let k = Math.sqrt(Math.max(0, (rx * rx * ry * ry - den) / den));
    if (large === sweep) k = -k;
    const cxp = (k * rx * yp) / ry, cyp = (-k * ry * xp) / rx;
    const cx = co * cxp - si * cyp + (x1 + x2) / 2, cy = si * cxp + co * cyp + (y1 + y2) / 2;
    const ang = (ux, uy, vx, vy) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    let t = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
    let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI;
    else if (sweep && dt < 0) dt += 2 * Math.PI;
    const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9)), h = dt / n, a = (4 / 3) * Math.tan(h / 4);
    const pt = (t) => [cx + rx * Math.cos(t) * co - ry * Math.sin(t) * si, cy + rx * Math.cos(t) * si + ry * Math.sin(t) * co];
    const dv = (t) => [-rx * Math.sin(t) * co - ry * Math.cos(t) * si, -rx * Math.sin(t) * si + ry * Math.cos(t) * co];
    const out = [];
    for (let j = 0; j < n; j++, t += h) {
      const p0 = pt(t), d0 = dv(t), p3 = pt(t + h), d3 = dv(t + h);
      out.push([p0[0] + a * d0[0], p0[1] + a * d0[1], p3[0] - a * d3[0], p3[1] - a * d3[1], p3[0], p3[1]]);
    }
    out[n - 1][4] = x2;
    out[n - 1][5] = y2;
    return out;
  }

  /** any SVG path data, through the affine matrix m = [a, b, c, d, e, f] -> { d: absolute M / L / C / Z (the commands
   *  eval.js reads), box: [x0, y0, x1, y1] over every point and control point } */
  function absPath(d, m = [1, 0, 0, 1, 0, 0]) {
    const t = d.match(/[a-df-z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) || [];
    const out = [], box = [Infinity, Infinity, -Infinity, -Infinity];
    let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0, prev = "";
    const P = (px, py) => {
      const X = m[0] * px + m[2] * py + m[4], Y = m[1] * px + m[3] * py + m[5];
      (box[0] = Math.min(box[0], X)), (box[1] = Math.min(box[1], Y)), (box[2] = Math.max(box[2], X)), (box[3] = Math.max(box[3], Y));
      return `${Math.round(X * 1000) / 1000} ${Math.round(Y * 1000) / 1000}`;
    };
    const num = () => Number(t[i++]);
    const curve = (x1, y1, x2, y2, ex, ey) => out.push(`C${P(x1, y1)} ${P(x2, y2)} ${P(ex, ey)}`);
    while (i < t.length) {
      if (/^[a-z]$/i.test(t[i])) cmd = t[i++]; // (a whole token: "-1e-4" is a number, not a command)
      else if (!cmd || /z/i.test(cmd)) { i++; continue; } // (stray number)
      const C = cmd.toUpperCase(), ox = cmd === C ? 0 : x, oy = cmd === C ? 0 : y;
      if (C === "Z") { out.push("Z"); (x = sx), (y = sy), (prev = "Z"); continue; }
      if (i >= t.length) break;
      if (C === "M") { (x = ox + num()), (y = oy + num()), (sx = x), (sy = y); out.push(`M${P(x, y)}`); cmd = cmd === C ? "L" : "l"; prev = "M"; continue; }
      if (C === "A") {
        const rx = num(), ry = num(), phi = num(), large = num(), sweep = num(), ex = ox + num(), ey = oy + num();
        for (const c of arc(x, y, rx, ry, phi, large, sweep, ex, ey)) curve(...c);
        (x = ex), (y = ey), (prev = "A");
        continue;
      }
      if (C === "L" || C === "H" || C === "V") {
        if (C === "H") x = ox + num();
        else if (C === "V") y = oy + num();
        else (x = ox + num()), (y = oy + num());
        out.push(`L${P(x, y)}`);
        prev = "L";
        continue;
      }
      let x1, y1, x2, y2;
      if (C === "C" || C === "S") {
        if (C === "C") (x1 = ox + num()), (y1 = oy + num());
        else (x1 = prev === "C" ? 2 * x - cx : x), (y1 = prev === "C" ? 2 * y - cy : y);
        (x2 = ox + num()), (y2 = oy + num());
      } else { // Q, T: the quadratic's control point, raised to a cubic
        if (C === "Q") (qx = ox + num()), (qy = oy + num());
        else (qx = prev === "Q" ? 2 * x - qx : x), (qy = prev === "Q" ? 2 * y - qy : y);
      }
      const ex = ox + num(), ey = oy + num();
      if (C === "Q" || C === "T") (x1 = x + (2 / 3) * (qx - x)), (y1 = y + (2 / 3) * (qy - y)), (x2 = ex + (2 / 3) * (qx - ex)), (y2 = ey + (2 / 3) * (qy - ey)), (prev = "Q");
      else (cx = x2), (cy = y2), (prev = "C");
      curve(x1, y1, x2, y2, ex, ey);
      (x = ex), (y = ey);
    }
    return { d: out.join(""), box };
  }
  console.assert(absPath("m10 10 h5 v5 l-5 0 z").d === "M10 10L15 10L15 15L10 15Z", "absPath() lines are off");
  console.assert(absPath("M0 0 Q10 0 10 10").d === "M0 0C6.667 0 10 3.333 10 10", "absPath() curves are off");
  console.assert(absPath("M0 0 L1 1", [2, 0, 0, 2, 5, 0]).d === "M5 0L7 2", "absPath() transforms are off");
  console.assert(absPath("m0 0 l1 1-1e-4 2 3 4").d === "M0 0L1 1L1 3L4 7", "absPath() reads 1e-4 as a command"); // (Inkscape writes tiny moves so)
  {
    // a half circle from (0,0) to (20,0), sweeping through (10,-10)
    const c = arc(0, 0, 10, 10, 0, 0, 1, 20, 0);
    console.assert(c.length === 2 && Math.hypot(c[0][4] - 10, c[0][5] + 10) < 1e-9, "arc() is off", c);
  }

  /** a shape element -> its outline as path data, in its own coordinates (null: not a filled shape) */
  function outlineOf(el) {
    const n = (a) => parseFloat(el.getAttribute(a)) || 0;
    switch (el.localName) {
      case "path": return el.getAttribute("d") || "";
      case "rect": {
        const x = n("x"), y = n("y"), w = n("width"), h = n("height");
        let rx = el.hasAttribute("rx") ? n("rx") : n("ry"), ry = el.hasAttribute("ry") ? n("ry") : rx;
        (rx = Math.min(rx, w / 2)), (ry = Math.min(ry, h / 2));
        if (!rx || !ry) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
        return `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}` +
          `H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`;
      }
      case "circle":
      case "ellipse": {
        const cx = n("cx"), cy = n("cy"), rx = el.localName === "circle" ? n("r") : n("rx"), ry = el.localName === "circle" ? n("r") : n("ry");
        return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
      }
      case "polygon":
      case "polyline": return "M" + (el.getAttribute("points") || "") + "Z"; // (a filled polyline closes too)
      case "line": return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`; // (no area: only its stroke shows)
      default: return null;
    }
  }
  /** what applies to an element from it and its parents: its fill and fill rule, and the matrix to the root's space */
  function inherited(el, root) {
    let fill = null, rule = null, stroke = null, sw = null, m = [1, 0, 0, 1, 0, 0];
    for (let e = el; e && e !== root.parentNode; e = e.parentNode) {
      fill ??= e.style?.fill || e.getAttribute("fill") || null;
      rule ??= e.style?.fillRule || e.getAttribute("fill-rule") || null;
      stroke ??= e.style?.stroke || e.getAttribute("stroke") || null;
      sw ??= e.style?.strokeWidth || e.getAttribute("stroke-width") || null;
      if (e === root) break;
      const t = e.transform?.baseVal.consolidate();
      if (t) {
        const { a, b, c, d, e: E, f } = t.matrix;
        m = [a * m[0] + c * m[1], b * m[0] + d * m[1], a * m[2] + c * m[3], b * m[2] + d * m[3], a * m[4] + c * m[5] + E, b * m[4] + d * m[5] + f];
      }
    }
    return { fill: fill ?? "#000", rule: rule || "", stroke, sw, m };
  }

  const css = document.createElement("canvas").getContext("2d");
  const hexOf = (c) => ((css.fillStyle = "#000"), (css.fillStyle = c), css.fillStyle); // (any CSS color -> #rrggbb)

  // url: serve.py's address for this engine, or a function giving it when the call goes out (Vexel API: the picked method).
  // queue: serve.py's place-in-line address for this engine (Vexel's), or none
  return (who, url, queue = null) => {
  let file = null, pending = null, ctrl = null, job = null, ran = null;
  /** the API's SVG for this image (asked once, whichever mode asks first) */
  function svg() {
    if (!pending) {
      const t0 = performance.now();
      // (an id, so the page can ask for its place in line; the controller cancels it when a new image comes)
      ctrl = new AbortController();
      job = queue ? Math.random().toString(36).slice(2) + Date.now().toString(36) : null;
      const base = typeof url === "function" ? url() : url;
      const to = job ? `${base}${base.includes("?") ? "&" : "?"}job=${job}` : base;
      ran = null;
      pending = fetch(to, { method: "POST", headers: { "Content-Type": file.type }, body: file, signal: ctrl.signal })
        .then(async (res) => {
          // (X-Elapsed-Ms: the engine's own time, even from the cache, so it counts as timed; else the round trip)
          const took = Number(res.headers.get("X-Elapsed-Ms"));
          if (res.ok) ran = res.headers.get("X-Vexel-Label"); // (what the engine says it ran, if it says)
          if (res.ok) return { text: await res.text(), ms: took || Math.round(performance.now() - t0), cached: !took && res.headers.get("X-Cache") === "hit", hit: res.headers.get("X-Cache") === "hit" };
          if (res.status === 404 || res.status === 501) throw new Error(`Start the app with start.command (Windows: start.bat) to reach ${who}.`);
          throw new Error((await res.json().catch(() => null))?.error || `${who}: HTTP ${res.status}`);
        });
    }
    return pending;
  }

  /** the SVG -> the tracer's result as Apex gives it: { layers: [{ d, hex, rule }], w, h, crop, background } */
  async function result(dropBg) {
    const { text, ms, cached, hit } = await svg();
    const doc = new DOMParser().parseFromString(text, "image/svg+xml");
    const root = doc.documentElement;
    if (doc.querySelector("parsererror") || root.nodeName !== "svg") throw new Error(`${who}'s SVG doesn't parse.`);
    const vb = (root.getAttribute("viewBox") || `0 0 ${parseFloat(root.getAttribute("width"))} ${parseFloat(root.getAttribute("height"))}`)
      .split(/[\s,]+/).map(Number);
    if (vb.length !== 4 || !(vb[2] > 0 && vb[3] > 0)) throw new Error(`${who}'s SVG has no size.`);
    if (root.querySelector("image, use, text")) throw new Error(`${who}'s SVG has images, references or text this app doesn't read yet.`);
    const shapes = [];
    for (const el of root.querySelectorAll("path, rect, circle, ellipse, polygon, polyline, line")) {
      const d = outlineOf(el);
      if (!d || el.closest("defs, clipPath, mask")) continue;
      const { fill, rule, stroke, sw, m } = inherited(el, root);
      const p = absPath(d, m), b = { x: p.box[0], y: p.box[1], width: p.box[2] - p.box[0], height: p.box[3] - p.box[1] };
      const filled = el.localName !== "line" && fill !== "none" && el.getAttribute("fill-opacity") !== "0", hex = filled ? hexOf(fill) : null;
      const sHex = stroke && stroke !== "none" && el.getAttribute("stroke-opacity") !== "0" ? hexOf(stroke) : null;
      const width = sHex ? (parseFloat(sw ?? 1) || 0) * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) : 0;
      // a stroke in the shape's own color (Vexel's, to close seams) widens the shape; a stroke of another color (an
      // outline, a line) is its own layer over it, drawn as a stroke
      if (filled) shapes.push({ d: p.d, hex, rule, stroke: sHex === hex ? width : 0, b });
      if (sHex && width && sHex !== hex) {
        const cap = el.getAttribute("stroke-linecap") || el.style?.strokeLinecap || "", join = el.getAttribute("stroke-linejoin") || el.style?.strokeLinejoin || "";
        shapes.push({ d: p.d, hex: sHex, rule: "", stroke: width, line: true, ...(cap ? { cap } : {}), ...(join ? { join } : {}),
          b: { x: b.x - width / 2, y: b.y - width / 2, width: b.width + width, height: b.height + width } });
      }
    }
    // Background removed, as Vector Metrics says (rev 42, "Vectorizer.AI benchmark"): the shape touching all four borders
    // that is the background goes. An approximation: the API has no background-removal option. The background is the
    // shape seen at the edges (the topmost one there): for shapes that don't overlap (Vectorizer.AI) that's the largest one
    // touching all four borders, as rev 42 says. A stacked SVG (VTracer) can hide another full-page shape under it, which
    // dropping the background would uncover: there's no Background removed result for that one.
    const all4 = (b) => b.x <= vb[0] + 1 && b.y <= vb[1] + 1 && b.x + b.width >= vb[0] + vb[2] - 1 && b.y + b.height >= vb[1] + vb[3] - 1;
    let bgShape = null;
    if (dropBg) {
      const [x0, y0, x1, y1] = [vb[0] + 0.5, vb[1] + 0.5, vb[0] + vb[2] - 0.5, vb[1] + vb[3] - 0.5], mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
      const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1], [mx, y0], [mx, y1], [x0, my], [x1, my]];
      const inside = (s, [x, y]) => !s.line && css.isPointInPath((s.p2d ||= new Path2D(s.d)), x, y, s.rule === "evenodd" ? "evenodd" : "nonzero");
      const tops = pts.map((pt) => shapes.findLastIndex((s) => inside(s, pt)));
      const votes = tops.filter((i) => i >= 0), bg = votes.sort((a, b) => votes.filter((v) => v === b).length - votes.filter((v) => v === a).length)[0];
      if (bg != null && all4(shapes[bg].b)) {
        if (pts.some((pt, k) => tops[k] === bg && shapes.slice(0, bg).some((s) => inside(s, pt))))
          throw new Error(`${who}'s SVG stacks its shapes: its background can't be dropped as one shape (another shape lies under it), so there's no Background removed result.`);
        bgShape = shapes[bg];
      }
    }
    const kept = bgShape ? shapes.filter((s) => s !== bgShape) : shapes;
    // shapes in the SVG's own order, a run of the same color (and fill rule) joined into one layer. Never joined across
    // other colors: stacked SVGs (VTracer, through the Vexel API) draw shapes over each other, so order is the picture
    const layers = [];
    for (const s of kept) {
      const L = layers[layers.length - 1];
      if (L && L.hex === s.hex && L.rule === s.rule && (L.stroke || 0) === s.stroke && !L.line === !s.line && L.cap === s.cap && L.join === s.join) L.d += s.d;
      else layers.push({ d: s.d, hex: s.hex, rule: s.rule, ...(s.stroke ? { stroke: s.stroke } : {}), ...(s.line ? { line: true, cap: s.cap, join: s.join } : {}) });
    }
    return { v: { layers, w: vb[2], h: vb[3], crop: [-vb[0], -vb[1]], background: bgShape ? bgShape.hex : null }, ms, cached, hit };
  }

  return {
    /** a new image: its one call goes out now */
    start(f) {
      ctrl?.abort(); // (the last image's request: serve.py drops its job if it hasn't run yet)
      file = f;
      pending = null;
      svg().catch(() => {}); // (asked now, while Apex traces; a failure shows when a mode asks)
    },
    /** an SVG already in hand (an imported SVG: the truth), used as this engine's answer; nothing is sent */
    use(text) {
      ctrl?.abort();
      file = null;
      pending = Promise.resolve({ text, ms: 0, cached: false, hit: false });
    },
    removed: () => result(true),
    preserved: () => result(false),
    /** what the engine said it ran for this image (Vexel API: tracer / preset / upscaler), or null */
    ran: () => ran,
    /** this image's place in serve.py's queue: { ahead, running: seconds or null }, or null (done, cached, not queued) */
    async place() {
      if (!queue || !job) return null;
      const res = await fetch(`${queue}?job=${job}`).catch(() => null);
      return res && res.ok ? res.json() : null;
    },
  };
};
})();
const VectorizerAI = SvgEngine("Vectorizer.AI", "/api/vectorizer-ai");
const VexelV4 = SvgEngine("Vexel v4-r1", "/api/vexel?upscale=v4-r1", "/api/vexel/queue");
// Vexel's evaluator API: the method picked on the page (state.vexelMethod, app.js), asked when the call goes out
const Truth = SvgEngine("The imported file", null); // (an SVG import: every panel shows it as it is, never vectorized)
/** one of the Vexel API's methods (their IDs come from Vexel: its top methods change) */
const VexelApiMethod = (id) => SvgEngine(`Vexel API method ${id}`, `/api/vexel-api?method=${encodeURIComponent(id)}`);
