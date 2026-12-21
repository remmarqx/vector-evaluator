/* APEX Builder - background eraser: the customer decides what of an uploaded logo is background (left out: the
 * fabric shows) before it is traced. Like Photoshop's selection: a magic wand (by color, contiguous or everywhere,
 * add with Shift, take away with Alt), then Delete; or a brush that erases or restores. Undo / redo.
 *
 *   DTP.BackgroundEraser.open({ image, name, mask }) -> Promise<{ canvas, mask, scale } | null>
 *     canvas: the picture drawn at the size it is traced at (DTP.Vectorize.workSize); mask: 1 per erased pixel;
 *     null when cancelled. It opens with the background it can tell (the color all round the border) erased.
 */
(function (DTP) {
  "use strict";
  const el = DTP.el;

  /** the color all round the border, flooded in from the edges: a first guess the customer can change */
  function autoMask(data, w, h, tol = 32) {
    const mask = new Uint8Array(w * h);
    const border = [];
    for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y++) border.push(y * w, y * w + w - 1);
    const opaque = border.filter((i) => data[4 * i + 3] > 128);
    if (opaque.length < border.length * 0.5) return mask; // (see-through already: nothing to guess)
    // the border's most common color (coarse)
    const count = new Map();
    let best = null,
      bc = 0;
    for (const i of opaque) {
      const k = ((data[4 * i] >> 4) << 8) | ((data[4 * i + 1] >> 4) << 4) | (data[4 * i + 2] >> 4);
      const c = (count.get(k) || 0) + 1;
      count.set(k, c);
      if (c > bc) (bc = c), (best = i);
    }
    const ref = [data[4 * best], data[4 * best + 1], data[4 * best + 2]];
    const near = (i) =>
      data[4 * i + 3] > 128 &&
      Math.abs(data[4 * i] - ref[0]) <= tol &&
      Math.abs(data[4 * i + 1] - ref[1]) <= tol &&
      Math.abs(data[4 * i + 2] - ref[2]) <= tol;
    const st = opaque.filter(near);
    st.forEach((i) => (mask[i] = 1));
    while (st.length) {
      const i = st.pop(),
        x = i % w,
        y = (i / w) | 0;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
        if (j >= 0 && !mask[j] && near(j)) (mask[j] = 1), st.push(j);
    }
    return mask;
  }

  /** the magic wand: pixels like the clicked one (each channel within `tol`), touching it or anywhere */
  function wand(data, w, h, x0, y0, tol, contiguous) {
    const sel = new Uint8Array(w * h);
    const i0 = y0 * w + x0;
    const ref = [data[4 * i0], data[4 * i0 + 1], data[4 * i0 + 2], data[4 * i0 + 3]];
    const like = (i) =>
      ref[3] < 128
        ? data[4 * i + 3] < 128
        : data[4 * i + 3] >= 128 &&
          Math.abs(data[4 * i] - ref[0]) <= tol &&
          Math.abs(data[4 * i + 1] - ref[1]) <= tol &&
          Math.abs(data[4 * i + 2] - ref[2]) <= tol;
    if (!contiguous) {
      for (let i = 0; i < w * h; i++) if (like(i)) sel[i] = 1;
      return sel;
    }
    const st = [i0];
    sel[i0] = 1;
    while (st.length) {
      const i = st.pop(),
        x = i % w,
        y = (i / w) | 0;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
        if (j >= 0 && !sel[j] && like(j)) (sel[j] = 1), st.push(j);
    }
    return sel;
  }

  const BackgroundEraser = {
    autoMask,
    wand,
    open({ image, name = "Logo", mask = null }) {
      const iw = image.naturalWidth || image.width,
        ih = image.naturalHeight || image.height;
      const { w, h, k } = DTP.Vectorize.workSize(iw, ih);
      const src = document.createElement("canvas");
      src.width = w;
      src.height = h;
      const sg = src.getContext("2d", { willReadFrequently: true });
      sg.imageSmoothingQuality = "high";
      sg.drawImage(image, 0, 0, w, h);
      const data = sg.getImageData(0, 0, w, h).data;
      let erased = mask && mask.length === w * h ? mask.slice() : autoMask(data, w, h);
      let sel = null; // the current selection (magic wand)
      const undo = [],
        redo = [];
      const remember = () => {
        undo.push(erased.slice());
        if (undo.length > 30) undo.shift();
        redo.length = 0;
      };
      const state = { tool: "wand", tol: 32, contiguous: true, size: 24 };

      return new Promise((resolve) => {
        const view = el("canvas", { class: "eraser-canvas", width: w, height: h, id: "eraser-canvas", "aria-label": `${name}: click to select, then erase` });
        const vg = view.getContext("2d");
        const out = vg.createImageData(w, h);
        const cursor = el("div", { class: "eraser-cursor", "aria-hidden": "true" });
        // the picture in a scrolling viewport: zoomed (its own pixels shown sharp past 200%), panned with the
        // scrollbars, the wheel, or Space + drag; the brush ring sits on the picture itself
        const pad = el("div", { class: "eraser-pad" }, view, cursor);
        const stage = el("div", { class: "eraser-stage", id: "eraser-stage" }, pad);
        let zoom = 1; // 1 = the whole picture fits
        const zoomOut = el("output", { class: "eraser-zoom-value", id: "eraser-zoom-value" }, "");
        const fitScale = () => {
          const r = stage.getBoundingClientRect();
          // (room round the picture, and under it for the zoom bar)
          return Math.max(0.01, Math.min((r.width - 48) / w, (r.height - 104) / h));
        };
        const applyZoom = (z, ax, ay) => {
          // ax, ay: the point (client px) to keep still while zooming; default the viewport's middle
          const sr = stage.getBoundingClientRect();
          ax = ax ?? sr.left + sr.width / 2;
          ay = ay ?? sr.top + sr.height / 2;
          const vr = view.getBoundingClientRect();
          const fx = (ax - vr.left) / vr.width,
            fy = (ay - vr.top) / vr.height;
          zoom = Math.max(0.25, Math.min(40, z));
          const px = fitScale() * zoom; // screen px per picture px
          view.style.width = `${Math.round(w * px)}px`;
          view.style.height = `${Math.round(h * px)}px`;
          view.classList.toggle("is-pixels", px >= 2);
          zoomOut.textContent = `${Math.round(px * 100)}%`;
          const nr = view.getBoundingClientRect();
          stage.scrollLeft += nr.left + fx * nr.width - ax;
          stage.scrollTop += nr.top + fy * nr.height - ay;
        };
        stage.addEventListener(
          "wheel",
          (e) => {
            // the wheel zooms about the pointer (a trackpad pinch too); pan with the scrollbars, Space + drag or the middle button
            e.preventDefault();
            const dy = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
            applyZoom(zoom * Math.exp(-Math.max(-200, Math.min(200, dy)) * 0.0015), e.clientX, e.clientY);
          },
          { passive: false },
        );
        // pan: hold the right button (or the middle one, or Space) and drag
        let space = false,
          pan = null;
        stage.addEventListener("pointerdown", (e) => {
          if (!(space || e.button === 1 || e.button === 2)) return; // Space + drag, the middle or the right button
          e.preventDefault();
          e.stopPropagation();
          pan = { x: e.clientX, y: e.clientY, l: stage.scrollLeft, t: stage.scrollTop };
          stage.setPointerCapture(e.pointerId);
          stage.classList.add("is-panning");
        }, true);
        stage.addEventListener("contextmenu", (e) => e.preventDefault()); // (the right button moves the picture)
        stage.addEventListener("pointermove", (e) => {
          if (!pan) return;
          stage.scrollLeft = pan.l - (e.clientX - pan.x);
          stage.scrollTop = pan.t - (e.clientY - pan.y);
        });
        stage.addEventListener("pointerup", () => {
          pan = null;
          stage.classList.remove("is-panning");
        });
        const zbtn = (id, label, title, fn, cls = "") =>
          el("button", { type: "button", class: "eraser-zoom-btn" + cls, id, title, "aria-label": title, onclick: fn }, label);
        // centered over the picture
        const zoomBar = el(
          "div",
          { class: "eraser-zoom", role: "group", "aria-label": "Zoom" },
          zbtn("eraser-zoom-out", "\u2212", "Zoom out (wheel, Ctrl \u2212)", () => applyZoom(zoom / 1.5), " is-icon"),
          zoomOut,
          zbtn("eraser-zoom-in", "+", "Zoom in (wheel, Ctrl +)", () => applyZoom(zoom * 1.5), " is-icon"),
          el("span", { class: "eraser-zoom-sep", "aria-hidden": "true" }),
          zbtn("eraser-zoom-fit", "Fit", "Fit the picture (Ctrl 0)", () => applyZoom(1)),
          zbtn("eraser-zoom-100", "1:1", "Actual pixels (Ctrl 1)", () => applyZoom(1 / fitScale())),
        );
        const info = el("span", { class: "eraser-info", id: "eraser-info" });
        const draw = () => {
          const o = out.data;
          let n = 0;
          for (let i = 0; i < w * h; i++) {
            const e = erased[i];
            if (e) n++;
            let r = data[4 * i],
              g = data[4 * i + 1],
              b = data[4 * i + 2],
              a = e ? 0 : data[4 * i + 3];
            if (sel && sel[i]) {
              // selected: tinted (and shown even where erased, to restore)
              r = (r * 0.5 + 0 * 0.5) | 0;
              g = (g * 0.5 + 150 * 0.5) | 0;
              b = (b * 0.5 + 255 * 0.5) | 0;
              a = Math.max(a, 170);
            }
            o[4 * i] = r;
            o[4 * i + 1] = g;
            o[4 * i + 2] = b;
            o[4 * i + 3] = a;
          }
          vg.putImageData(out, 0, 0);
          const s = sel ? sel.reduce((t, v) => t + v, 0) : 0;
          info.textContent = `${Math.round((100 * n) / (w * h))}% erased` + (s ? ` · ${s.toLocaleString()} px selected` : "");
          btns.erase.disabled = !s;
          btns.restoreSel.disabled = !s;
          btns.invert.disabled = !s;
          btns.deselect.disabled = !s;
          btns.undo.disabled = !undo.length;
          btns.redo.disabled = !redo.length;
        };
        const at = (e) => {
          const r = view.getBoundingClientRect();
          return [Math.floor(((e.clientX - r.left) / r.width) * w), Math.floor(((e.clientY - r.top) / r.height) * h), r.width / w];
        };
        // ---- tools
        const ICON = {
          wand: '<path d="M4 20 14 10"/><path d="M15 3v2.5M15 12.5V15M19.5 7.5H22M8 7.5h2.5M18.2 4.3l-1.6 1.6M18.2 10.7l-1.6-1.6M11.8 4.3l1.6 1.6"/>',
          erase: '<path d="M8 20h12"/><path d="m4.5 15.5 9-9 5 5-6.5 6.5H7.5z"/><path d="m9.5 10.5 5 5"/>',
          restore: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/>',
        };
        const svgIcon = (k) => {
          const s = el("span", { class: "eraser-tool-icon", "aria-hidden": "true" });
          s.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square">${ICON[k]}</svg>`;
          return s;
        };
        const toolBtn = (key, label, hint) =>
          el(
            "button",
            {
              type: "button",
              class: "eraser-tool" + (state.tool === key ? " is-on" : ""),
              id: `eraser-tool-${key}`,
              "aria-pressed": String(state.tool === key),
              title: hint,
              onclick: () => {
                state.tool = key;
                tools.querySelectorAll(".eraser-tool").forEach((b) => {
                  const on = b.id === `eraser-tool-${key}`;
                  b.classList.toggle("is-on", on);
                  b.setAttribute("aria-pressed", String(on));
                });
                wandOpts.hidden = key !== "wand";
                brushOpts.hidden = key === "wand";
                stage.dataset.tool = key;
              },
            },
            svgIcon(key),
            el("span", {}, label),
          );
        const tools = el(
          "div",
          { class: "eraser-toolset", role: "group", "aria-label": "Tool" },
          toolBtn("wand", "Wand", "Magic wand: click a color to select it (Shift: add, Alt: take away)"),
          toolBtn("erase", "Erase", "Erase brush: paint to erase"),
          toolBtn("restore", "Restore", "Restore brush: paint to bring back"),
        );
        const range = (id, label, min, max, value, unit, oninput) => {
          const o = el("output", { for: id }, `${value}${unit}`);
          return el(
            "label",
            { class: "eraser-field" },
            el("span", { class: "eraser-field-head" }, el("span", {}, label), o),
            el("input", { type: "range", id, min: String(min), max: String(max), value: String(value), class: "pz-range", oninput: (e) => (oninput(Number(e.target.value)), (o.textContent = `${e.target.value}${unit}`)) }),
          );
        };
        const wandOpts = el(
          "div",
          { class: "eraser-opts" },
          range("eraser-tol", "Tolerance", 0, 128, state.tol, "", (v) => (state.tol = v)),
          el(
            "label",
            { class: "check eraser-check" },
            el("input", { type: "checkbox", id: "eraser-contiguous", checked: true, onchange: (e) => (state.contiguous = e.target.checked) }),
            el("span", {}, "Contiguous only"),
          ),
        );
        const brushOpts = el(
          "div",
          { class: "eraser-opts", hidden: true },
          range("eraser-size", "Brush size", 2, 120, state.size, " px", (v) => (state.size = v)),
        );
        const act = (fn) => () => {
          fn();
          draw();
        };
        const b = (id, label, title, fn) => el("button", { type: "button", class: "btn", id, title, onclick: act(fn) }, label);
        const btns = {
          erase: b("eraser-erase", "Erase", "Erase the selection (Delete)", () => { remember(); for (let i = 0; i < w * h; i++) if (sel[i]) erased[i] = 1; sel = null; }),
          restoreSel: b("eraser-restore-sel", "Restore", "Bring the selection back", () => { remember(); for (let i = 0; i < w * h; i++) if (sel[i]) erased[i] = 0; sel = null; }),
          invert: b("eraser-invert", "Invert", "Select inverse (Ctrl Shift I)", () => (sel = sel.map((v) => 1 - v))),
          deselect: b("eraser-deselect", "Deselect", "Deselect (Ctrl D)", () => (sel = null)),
          undo: b("eraser-undo", "Undo", "Undo (Ctrl Z)", () => { if (undo.length) { redo.push(erased); erased = undo.pop(); } }),
          redo: b("eraser-redo", "Redo", "Redo (Ctrl Shift Z)", () => { if (redo.length) { undo.push(erased); erased = redo.pop(); } }),
          auto: b("eraser-auto", "Auto erase", "Erase the color all round the border", () => { remember(); erased = autoMask(data, w, h); sel = null; }),
          none: b("eraser-none", "Restore all", "Bring the whole picture back", () => { remember(); erased = new Uint8Array(w * h); sel = null; }),
        };
        // ---- painting
        let painting = false;
        const paint = (e) => {
          const [x, y, s] = at(e);
          const r = Math.max(1, state.size / 2 / s); // (brush size in screen pixels)
          const v = state.tool === "erase" ? 1 : 0;
          for (let yy = Math.max(0, Math.floor(y - r)); yy <= Math.min(h - 1, Math.ceil(y + r)); yy++)
            for (let xx = Math.max(0, Math.floor(x - r)); xx <= Math.min(w - 1, Math.ceil(x + r)); xx++)
              if ((xx - x) ** 2 + (yy - y) ** 2 <= r * r) erased[yy * w + xx] = v;
          draw();
        };
        view.addEventListener("pointerdown", (e) => {
          const [x, y] = at(e);
          if (x < 0 || y < 0 || x >= w || y >= h) return;
          if (state.tool === "wand") {
            const s = wand(data, w, h, x, y, state.tol, state.contiguous);
            if (e.shiftKey && sel) for (let i = 0; i < w * h; i++) sel[i] = sel[i] | s[i];
            else if (e.altKey && sel) for (let i = 0; i < w * h; i++) sel[i] = sel[i] & !s[i] ? 1 : 0;
            else sel = s;
            draw();
            return;
          }
          remember();
          painting = true;
          view.setPointerCapture(e.pointerId);
          paint(e);
        });
        view.addEventListener("pointermove", (e) => {
          // (the ring on the picture: its pad is the picture's own box, so it lands under the pointer at any zoom)
          const r = view.getBoundingClientRect();
          cursor.style.width = cursor.style.height = `${state.size}px`;
          cursor.style.left = `${e.clientX - r.left}px`;
          cursor.style.top = `${e.clientY - r.top}px`;
          if (painting) paint(e);
        });
        view.addEventListener("pointerleave", () => cursor.classList.remove("is-on"));
        view.addEventListener("pointerenter", () => cursor.classList.add("is-on"));
        view.addEventListener("pointerup", () => (painting = false));
        // ---- the dialog
        const done = (result) => {
          dlg.close();
          dlg.remove();
          resolve(result);
        };
        const group = (title, ...kids) => el("section", { class: "eraser-group" }, el("h3", { class: "eraser-group-title" }, title), ...kids);
        const pair = (...kids) => el("div", { class: "eraser-pair" }, ...kids);
        const dlg = el(
          "dialog",
          { class: "eraser", id: "eraser", "aria-labelledby": "eraser-title" },
          el(
            "header",
            { class: "eraser-head" },
            el(
              "div",
              {},
              el("h2", { id: "eraser-title" }, "Erase background"),
              el("p", {}, "What you erase is left out: the fabric shows there."),
            ),
            el("button", { type: "button", class: "eraser-close", id: "eraser-close", title: "Close (Esc)", "aria-label": "Close", onclick: () => done(null) }, "\u00d7"),
          ),
          el(
            "div",
            { class: "eraser-body" },
            el("div", { class: "eraser-view" }, stage, zoomBar),
            el(
              "aside",
              { class: "eraser-side" },
              group("Tool", tools, wandOpts, brushOpts),
              group("Selection", pair(btns.erase, btns.restoreSel), pair(btns.invert, btns.deselect)),
              group("History", pair(btns.undo, btns.redo)),
              group("Start over", pair(btns.auto, btns.none)),
              el("p", { class: "eraser-hint" }, "Wheel to zoom \u00b7 right-drag to move \u00b7 Shift-click adds to a selection, Alt-click takes away"),
            ),
          ),
          el(
            "footer",
            { class: "eraser-foot" },
            info,
            el("button", { type: "button", class: "btn", id: "eraser-cancel", onclick: () => done(null) }, "Cancel"),
            el("button", { type: "button", class: "btn primary", id: "eraser-apply", onclick: () => done({ canvas: src, mask: erased, scale: k }) }, "Use this"),
          ),
        );
        dlg.addEventListener("cancel", (e) => (e.preventDefault(), done(null)));
        dlg.addEventListener("keydown", (e) => {
          const mod = e.ctrlKey || e.metaKey;
          if ((e.key === "Delete" || e.key === "Backspace") && sel) (e.preventDefault(), btns.erase.click());
          else if (mod && e.key.toLowerCase() === "z") (e.preventDefault(), (e.shiftKey ? btns.redo : btns.undo).click());
          else if (mod && e.key.toLowerCase() === "d") (e.preventDefault(), btns.deselect.click());
          else if (mod && e.shiftKey && e.key.toLowerCase() === "i" && sel) (e.preventDefault(), btns.invert.click());
          else if (mod && (e.key === "=" || e.key === "+")) (e.preventDefault(), applyZoom(zoom * 1.5));
          else if (mod && e.key === "-") (e.preventDefault(), applyZoom(zoom / 1.5));
          else if (mod && e.key === "0") (e.preventDefault(), applyZoom(1));
          else if (mod && e.key === "1") (e.preventDefault(), applyZoom(1 / fitScale()));
          else if (e.key === " " && !space) (e.preventDefault(), (space = true), stage.classList.add("is-pan"));
        });
        dlg.addEventListener("keyup", (e) => {
          if (e.key === " ") (space = false), stage.classList.remove("is-pan");
        });
        stage.dataset.tool = state.tool;
        document.body.append(dlg);
        dlg.showModal();
        draw();
        applyZoom(1);
        const onResize = () => applyZoom(zoom);
        window.addEventListener("resize", onResize);
        dlg.addEventListener("close", () => window.removeEventListener("resize", onResize));
      });
    },
  };

  DTP.BackgroundEraser = BackgroundEraser;
})(window.DTP);
