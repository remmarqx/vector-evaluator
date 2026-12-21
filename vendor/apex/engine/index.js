// Vectorization pipeline (no machine learning — classical image processing + geometry).
//
//   RGBA ──► OKLab ──► k-means palette ──► label map
//        ──► anti-alias dissolve ──► speckle merge ──► regions
//        ──► shared boundary graph ──► corner detection + Bézier fitting
//        ──► rings per region ──► shapes

import { imageToOklab, opaqueMask, oklabToRgb, rgbToOklab, toHex } from './color.js';
import { buildPalette, buildPaletteModes, assignLabels, recomputeCenters } from './quantize.js';
import { components, dissolveBlends, despeckle, consolidatePalette, smoothSoftBoundaries, rebalanceFlatBoundaries, absorbTwinPatches, recolorPieces, splitTones, mergeSoftPieces, mergeSameSurface, mergeCloseInks, rebalanceThinBands, absorbHaloPieces, absorbEdgeBlends, mergeDominated, evenBands, simplifySmall, detachIslands } from './regions.js';
import { traceChains, buildRings, chainShoelace } from './trace.js';
import { refineByRendering, differenceMap, smoothJunctions, snapArcs, snapPathArcs, snapRings, snapInnerArcs, sharpenTips, unwobble, smoothRuns, snapEllipses, preferQuadratics, smoothLineJoints, curveTails, straightEdges, classifyCurves, trimOverruns, taperCaps, dockEnds, sharpenWedges, smoothMeetings, pointMeetings } from './refine.js';
import { fitChain } from './fit.js';
import { fieldPlacer } from './field.js';
import { bilateral, resizeBicubic, resizePreserveDetails, maskedBlur, shockSharpen } from './resample.js';
import { edgeMask, resolveEdges, bridgeBands, relaxBoundaries, directedRelax, adoptBands, chooseReading, majorityFilter, lineResidual, lineCoreMask, exactMatches, ridgeLines, joinLineEnds, extendTapers, keepRim, straightenStrokes } from './edges.js';

/**
 * Build the working image from source pixels: optional denoise, then
 * upsample by `scale` (working pixels per source pixel, >= 1).
 */
// Gentle edge-preserving denoise: removes compression grain but keeps faint 1-px lines.
export const GENTLE_DENOISE = { radius: 1, sigmaS: 1, sigmaR: 10 };

export function prepareImage(src, { scale = 1, denoise = true, method = 'details', sharpen = true } = {}) {
  const { width: w, height: h } = src;
  let data = src.data;
  if (denoise) data = bilateral(data, w, h, typeof denoise === 'object' ? denoise : GENTLE_DENOISE);
  const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
  if (W !== w || H !== h) data = method === 'bicubic' ? resizeBicubic(data, w, h, W, H) : resizePreserveDetails(data, w, h, W, H);
  let sharp = null;
  if (sharpen && W > w) {
    const f = W / w, so = typeof sharpen === 'object' ? sharpen : {};
    // sparse: only the pixels the filter changed ({ idx, rgb })
    sharp = shockSharpen(data, W, H, { sigma: (so.sigma ?? 0.5) * f, iters: Math.round((so.reach ?? 1.5) * f), minGrad: so.minGrad ?? 2.5, sparse: true });
  }
  // scale is relative to the original image (the source may already be reduced)
  const ow = src.origWidth || w, oh = src.origHeight || h;
  // `sharp` (if any) decides which colors are where; `data` keeps the soft edges that place boundaries
  // `low` is the picture as it was given: the only pixels that were actually measured (see refine.js)
  return { data, sharp, width: W, height: H, scale: W / ow, origWidth: ow, origHeight: oh, low: { data: src.data, width: w, height: h } };
}

/** Pick the upsampling factor: aim for ~2000 px on the long side, cap total pixels. */
export function autoScale(w, h, { target = 2000, maxPixels = 6e6, maxScale = 4 } = {}) {
  let s = Math.min(maxScale, Math.max(1, target / Math.max(w, h)));
  if (w * h * s * s > maxPixels) s = Math.max(1, Math.sqrt(maxPixels / (w * h)));
  return Math.round(s * 4) / 4;
}

export const DEFAULTS = {
  maxColors: 24,
  mergeThreshold: 0.05, // OKLab distance
  minArea: 6, // px² in source pixels
  tolerance: 0.15, // px in source pixels
  cornerAngle: 60, // degrees
  snapCorners: false, // sharpen corners beyond the traced shape (off = faithful)
  simplifySmall: false, // remove spurs and notches from small shapes (stylization, off = faithful)
  curveMode: 'bezier', // 'bezier' | 'polygon' | 'pixel'
  antialias: true,
  palette: null, // optional fixed palette [[r,g,b], ...]
  edgeThreshold: 0.054, // OKLab step between neighbours that marks an edge pixel; gentle gradients stay "flat"
  lineThreshold: 0.04, // OKLab: edge pixels this far from any mix of nearby solids are line cores
  edgePenalty: 0.02, // OKLab cost for explaining an edge pixel with a color not present nearby
};

/**
 * @param {{data: Uint8ClampedArray, width: number, height: number, scale?: number, origWidth?: number, origHeight?: number}} img
 *        working image; `scale` = working pixels per source pixel
 */
export function vectorize(img, options = {}, progress = () => {}) {
  const opt = { ...DEFAULTS, ...options };
  const { width: W, height: H, data } = img;
  const s = img.scale || 1;
  const N = W * H;
  const t0 = Date.now();

  progress('Reading pixels', 0.03);
  if (!img._lab) {
    img._lab = imageToOklab(data, N);
    img._opaque = opaqueMask(data, N);
    // un-blurred reading, stored only for the pixels it changes
    img._sharpLab = null;
    if (img.sharp && img.sharp.idx.length) {
      const { idx, rgb } = img.sharp, sl = new Float32Array(idx.length * 3);
      for (let i = 0; i < idx.length; i++) sl.set(rgbToOklab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]), i * 3);
      img._sharpLab = sl;
    }
  }
  const lab = img._lab, opaque = img._opaque;
  const sharpMode = opt.useSharp !== false && !!img._sharpLab && opt.curveMode !== 'pixel';
  // swap the un-blurred values into `lab` (and back out) without a second full-size copy
  const swapSharp = () => {
    const { idx } = img.sharp, sl = img._sharpLab;
    for (let i = 0; i < idx.length; i++) {
      const o = idx[i] * 3, j = i * 3;
      let t = lab[o]; lab[o] = sl[j]; sl[j] = t;
      t = lab[o + 1]; lab[o + 1] = sl[j + 1]; sl[j + 1] = t;
      t = lab[o + 2]; lab[o + 2] = sl[j + 2]; sl[j + 2] = t;
    }
  };

  // 1. palette
  // (while the palette is built only very close colors are merged; the rest of the merge setting
  // is applied to whole inks once every pixel has its color: see mergeCloseInks)
  const buildMerge = Math.min(opt.mergeThreshold, opt.paletteMerge ?? 0.04);
  progress('Finding colors', 0.08);
  let centers, k;
  const fixed = Array.isArray(opt.palette) && opt.palette.length > 0;
  if (fixed) {
    k = opt.palette.length;
    centers = new Float32Array(k * 3);
    opt.palette.forEach(([r, g, b], i) => centers.set(rgbToOklab(r, g, b), i * 3));
  }
  // Edge-aware mode: palette from flat pixels only, edge pixels resolved to nearby solid colors.
  const edgeAware = opt.antialias && opt.curveMode !== 'pixel';
  let lineRes = null;
  // a mixture of two colors is looked for along the path the picture's mixing takes, not only on the straight line between them
  const mixOpt = { paths: opt.mixPaths !== false, thr: opt.lineThreshold, margin: opt.mixMargin ?? 0.75 };
  const ridgeOpts = (extra) => ({ w: Math.round((opt.ridgeWidth ?? 1.5) * s), minDev: opt.ridgeDev ?? 0.035, drop: opt.ridgeDrop ?? 0.5, reach: Math.round((opt.ridgeReach ?? 8) * s), tMin: opt.ridgeMin ?? 0.5, maxRes: opt.ridgeRes ?? 0.6, minLen: Math.round((opt.ridgeLen ?? 4) * s), grow: Math.max(0, Math.round((opt.ridgeGrow ?? 0.34) * s)), touch: Math.round((opt.ridgeTouch ?? 1.5) * s), tLow: opt.ridgeLow ?? 0.35, thinEnds: opt.ridgeThin !== false, minLenWeak: Math.round((opt.ridgeLenWeak ?? 2) * s), touchWeak: Math.round((opt.ridgeTouchWeak ?? 3) * s), bigArea: Math.round((opt.ridgeAnchor ?? 20) * s * s), bridge: Math.round((opt.ridgeBridge ?? 3.5) * s), bridgeLean: opt.ridgeBridgeLean ?? 0.05, onBridge: opt.bridgeLog ? (e) => console.log('  hairline gap at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'to', (e.tx / s).toFixed(1), (e.ty / s).toFixed(1), 'color', e.c, 'on', e.body, 'gap', (e.gap / s).toFixed(1), e.joined ? 'JOINED' : 'left (plain background in the gap)') : null, rim: Math.round((opt.ridgeRim ?? 0.67) * s) , ...extra });
  let lineColorsFrom = Infinity; // palette indices >= this were found as thin-line colors
  let edge = null, flat = opaque;
  if (edgeAware) {
    edge = edgeMask(lab, opaque, W, H, opt.edgeThreshold / Math.max(1, s * 0.6));
    flat = new Uint8Array(N);
    let nFlat = 0;
    for (let i = 0; i < N; i++) if (!edge[i] && (!opaque || opaque[i])) { flat[i] = 1; nFlat++; }
    if (nFlat < N * 0.05) { edge = null; flat = opaque; } // almost no flat areas (photo noise): fall back
  }
  if (!fixed) {
    // More inks in the picture than colors allowed? Clustering straight to the allowed number
    // then puts centers BETWEEN inks, and an ink that lies on the border between two of them
    // comes out mottled, pixel by pixel. So the inks are counted first (peaks of the color
    // histogram); if there are too many, the palette is those inks with the most similar ones
    // merged until the count fits (see buildPaletteModes), and each surviving ink stays whole.
    const maxK = Math.max(1, opt.maxColors | 0), minCount = Math.max(16, N * 0.0002);
    let inks = null;
    if (opt.paletteMethod !== 'modes' && opt.inkCount !== false) {
      const all = buildPaletteModes(lab, flat, N, 256, buildMerge, minCount);
      if (opt.debug) console.log('inks', all.k, 'of', maxK, 'allowed');
      if (all.k > maxK) inks = buildPaletteModes(lab, flat, N, maxK, buildMerge, minCount, (opt.chromaWeight ?? 2) ** 2);
    }
    ({ centers, k } = inks || (opt.paletteMethod !== 'modes'
      ? buildPalette(lab, flat, N, maxK, buildMerge)
      : buildPaletteModes(lab, flat, N, maxK, buildMerge, minCount)));
    if (k === 0) ({ centers, k } = buildPalette(lab, opaque, N, Math.max(1, opt.maxColors | 0), buildMerge));
  }
  progress('Assigning colors', 0.2);
  let labels = new Int32Array(N);
  if (k === 0) labels.fill(-1);
  else {
    assignLabels(lab, opaque, N, centers, k, labels, (opt.chromaWeight ?? 2) ** 2);
    if (!fixed) {
      for (let r = 0; r < 2; r++) {
        let ref = labels;
        if (edge) { ref = Int32Array.from(labels); for (let i = 0; i < N; i++) if (edge[i]) ref[i] = -1; }
        centers = recomputeCenters(lab, ref, N, centers, k);
        assignLabels(lab, opaque, N, centers, k, labels, (opt.chromaWeight ?? 2) ** 2);
      }
    }
    if (edge) {
      progress('Finding fine lines', 0.25);
      const radius = Math.ceil(1.5 * Math.max(1, s)) + 1;
      const lineThr = opt.lineThreshold;
      let res = lineResidual(labels, lab, edge, W, H, centers, radius, mixOpt);
      lineRes = res;
      if (!fixed) {
        // colors of thin lines that never appear as a solid area (hairlines,
        // faint watermark outlines) become palette colors too
        const { mask, count } = lineCoreMask(res, W, H, lineThr);
        if (count > 8 * s) {
          const extra = buildPalette(lab, mask, N, Math.min(8, Math.max(2, (opt.maxColors | 0) - k + 4)), Math.max(opt.mergeThreshold, 0.05));
          const merged = Array.from(centers);
          for (let e = 0; e < extra.k; e++) {
            const c = extra.centers.subarray(e * 3, e * 3 + 3);
            let near = Infinity;
            for (let j = 0; j < merged.length; j += 3) {
              const f = Math.min(1, Math.max(0.3, (c[0] + merged[j]) / 2 / 0.35)); // near-blacks read as one
              near = Math.min(near, f * Math.hypot(c[0] - merged[j], c[1] - merged[j + 1], c[2] - merged[j + 2]));
            }
            if (near > Math.max(opt.mergeThreshold, 0.07)) merged.push(c[0], c[1], c[2]); // clearly a new color
          }
          if (merged.length > centers.length) {
            lineColorsFrom = centers.length / 3;
            centers = Float32Array.from(merged);
            k = merged.length / 3;
            assignLabels(lab, opaque, N, centers, k, labels, (opt.chromaWeight ?? 2) ** 2);
            res = lineResidual(labels, lab, edge, W, H, centers, radius, mixOpt);
            lineRes = res;
          }
        }
      }
      progress('Resolving edges', 0.3);
      const cutRgb = opt.srgbCuts === false ? null : data;
      const match = opt.thinBands !== false ? exactMatches(labels, lab, N, centers, opt.bandMatch ?? 0.03) : null;
      if (match) match.minSame = opt.bandSame ?? 10;
      const near0 = opt.bridgeBands !== false ? Int32Array.from(labels) : null;
      let LS = null;
      if (sharpMode) {
        // Second reading from the un-blurred copy (same palette). Only bands the
        // normal pass has nowhere nearby are taken from it (adoptBands).
        LS = new Int32Array(N);
        swapSharp();
        try {
          assignLabels(lab, opaque, N, centers, k, LS, (opt.chromaWeight ?? 2) ** 2);
          const resS = lineResidual(LS, lab, edge, W, H, centers, radius, mixOpt);
          LS = resolveEdges(LS, lab, edge, W, H, centers, k, radius, opt.edgePenalty, resS, lineThr, { rgb: null, px: Math.max(1, s) });
        } finally { swapSharp(); }
      }
      labels = resolveEdges(labels, lab, edge, W, H, centers, k, radius, opt.edgePenalty, res, lineThr, { match, rgb: cutRgb, px: Math.max(1, s) });
      if (LS && opt.sharpPick === 'adopt') adoptBands(labels, LS, edge, W, H, { r: Math.max(2, Math.round((opt.adoptRadius ?? 1) * s)), minCore: Math.round((opt.adoptCore ?? 1) * s * s) });
      else if (LS) {
        // where the two readings differ, keep the one that explains the pixels better
        const PRs = new Float32Array(k * 3);
        for (let c = 0; c < k; c++) PRs.set(oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]), c * 3);
        chooseReading(labels, LS, data, W, H, PRs, { tile: Math.round((opt.pickTile ?? 4) * s), sigma: (opt.pickSigma ?? 0.7) * s, margin: opt.pickMargin ?? 0.85 });
      }
      if (s >= 1.5 && opt.majority !== false) labels = majorityFilter(labels, edge, W, H, 2);
      // hairlines that sit right beside a strong edge and so look like its anti-aliasing
      if (s >= 1.5 && opt.ridgeLines !== false) { const t0 = Date.now(); const n = ridgeLines(labels, lab, W, H, centers, k, ridgeOpts()); if (opt.debug) console.log('ridgeLines', n, Date.now() - t0, 'ms'); }
      // a thin band broken where it narrows to a pixel is joined up again
      if (near0) bridgeBands(labels, near0, lab, edge, W, H, centers, { thr: opt.bridgeThr ?? 0.075, maxGap: (opt.bridgeGap ?? 12) * Math.max(1, s), minLen: Math.max(1, s), even: opt.bridgeEven !== false });
    }
  }

  // 2. cleanup
  progress('Cleaning edges', 0.32);
  let dissolved = 0;
  // edge-aware mode already resolved anti-aliasing; the blend dissolve would erase real thin lines
  if (opt.antialias && !edge && opt.curveMode !== 'pixel' && k > 2) {
    const thinThr = 1.2 * Math.max(1, s) + 0.6;
    dissolved = dissolveBlends(labels, lab, W, H, centers, thinThr, Math.round(16 * s * s));
  }
  // fringe colors (transitions between two inks) are not real colors
  let consolidated = 0;
  // A light grey covering two tints (neutral metal, blue-grey cloth) is split first, so the
  // cleanup below judges each tone on its own instead of on their misleading average.
  const kLines = k; // colors added after this are not line colors
  if (edge && !fixed && opt.splitTones !== false && opt.recolorPieces !== false && k < (opt.maxColors | 0) + 8) {
    ({ centers, k } = splitTones(labels, lab, edge, W, H, centers, k, { CW: opt.recolorChroma ?? 16, splitDist: opt.splitDist ?? 0.045, minWeight: Math.round(600 * s * s), inset: Math.max(2, Math.round(s)), minWidth: 2 * s }));
  }
  if (edge && !fixed && opt.consolidate !== false) {
    progress('Consolidating colors', 0.38);
    const protect = new Uint8Array(k);
    for (let c = lineColorsFrom; c < kLines; c++) protect[c] = 1;
    const changed = new Uint8Array(N), alive = new Uint8Array(k), origin = new Int32Array(N).fill(-1), targets = new Array(k);
    consolidated = consolidatePalette(labels, lab, W, H, centers, k, { maxWidth: (opt.fringeWidth ?? 1.0) * Math.max(1, s), protect, radius: Math.ceil(2 * Math.max(1, s)), changed, aliveOut: alive, interleave: opt.interleaveTouch, dilution: opt.twinDilution ?? 0.3, origin, targets, flatSpread: opt.flatSpread ?? 0.2, flatArea: Math.round((opt.flatArea ?? 8) * s * s), flatWidth: (opt.flatWidth ?? 2) * s, flatLog: opt.flatLog ? (e) => console.log('  flat piece of a removed color at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'area', (e.area / (s * s)).toFixed(0), 'px, at', e.at.toFixed(2), 'of the way (middle half within ' + e.spread.toFixed(2) + '): all to color', e.to) : null });
    if (consolidated) {
      // edge pixels of removed colors: cut them again between the remaining colors
      const radius = Math.ceil(1.5 * Math.max(1, s)) + 1;
      const pre = opt.keepTargets === false ? null : Int32Array.from(labels);
      labels = resolveEdges(labels, lab, edge, W, H, centers, k, radius, opt.edgePenalty, lineRes, opt.lineThreshold, { only: changed, alive, rgb: opt.srgbCuts === false ? null : data, px: Math.max(1, s) });
      // The re-cut only places the border between the colors a removed color was replaced
      // by. If it hands a pixel to some other nearby color (a thin red rim to the orange
      // line beside it), the replacement stands.
      if (pre) for (let p = 0; p < N; p++) {
        const oc = origin[p];
        if (oc < 0 || labels[p] === pre[p]) continue;
        const t = targets[oc];
        if (t && !t.includes(labels[p])) labels[p] = pre[p];
      }
    }
  }
  if (edge && opt.softBoundaries === true) {
    progress('Smoothing soft boundaries', 0.46);
    const solid = new Uint8Array(N);
    for (let p = 0; p < N; p++) solid[p] = edge[p] ? 0 : 1;
    smoothSoftBoundaries(labels, lab, solid, W, H, centers, k, { radius: Math.max(1, Math.round(0.75 * Math.max(1, s))), thr: opt.softContrast ?? 0.15 });
  }
  // islands of a near-identical color inside a larger piece (specks of halo, glow) join it
  if (edge && !fixed && opt.twinPatches !== false) absorbTwinPatches(labels, W, H, centers, k);
  // recolor check: every piece must carry the palette color its own source pixels are closest to
  // thin off-color rims along strong edges (compression halos) join the color they almost are
  const PRall = new Float32Array(k * 3);
  const hexOf = (i) => '#' + [0, 1, 2].map((j) => Math.round(PRall[i * 3 + j]).toString(16).padStart(2, '0')).join('');
  const haloLog = (when) => (opt.haloLog ? (q) => console.log('  ' + when + ' ' + q.rule + ' at', (q.x0 / s).toFixed(0) + '-' + (q.x1 / s).toFixed(0), (q.y0 / s).toFixed(0) + '-' + (q.y1 / s).toFixed(0), 'color', hexOf(q.c), 'area', (q.area / s / s).toFixed(1), 'to', hexOf(q.to), q.other >= 0 ? 'or ' + hexOf(q.other) : '') : null);
  for (let c = 0; c < k; c++) PRall.set(oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]), c * 3);
  const cov = opt.coverageSplit === false ? {} : { rgb: data, PR: PRall };
  if (edge && !fixed && opt.halos !== false) absorbHaloPieces(labels, W, H, centers, k, { maxWidth: (opt.haloWidth ?? 2) * s, sliverArea: (opt.sliverArea ?? 40) * s * s, sliverWidth: (opt.sliverWidth ?? 1.3) * s, orphanReach: opt.orphans === false ? -1 : Math.round((opt.orphanReach ?? 8) * s), ...cov, log: haloLog('early') });
  if (edge && !fixed && opt.recolorPieces !== false) {
    const inset = Math.max(2, Math.round(s));
    recolorPieces(labels, lab, edge, W, H, centers, k, { margin: opt.recolorMargin ?? 0.75, CW: opt.recolorChroma ?? 16, inset, minWidth: 2 * s });
    // one color covering two clearly different tones in different places gets split in two
    if (opt.splitTones !== false && k < (opt.maxColors | 0) + 8) {
      const k0 = k;
      ({ centers, k } = splitTones(labels, lab, edge, W, H, centers, k, { CW: opt.recolorChroma ?? 16, splitDist: opt.splitDist ?? 0.045, minWeight: Math.round(600 * s * s), inset, minWidth: 2 * s }));
      // A tone the first palette had no room for (few colors allowed) left its pixels scattered
      // over whatever colors were nearest. The split gives the tone to the large pieces; every
      // other piece is now matched again against the completed palette, so the scattered ones
      // join it too.
      if (k > k0 && opt.recolorAfterSplit !== false) recolorPieces(labels, lab, edge, W, H, centers, k, { margin: opt.recolorMargin ?? 0.75, CW: opt.recolorChroma ?? 16, inset, minWidth: 2 * s });
    }
  }
  if (edge && opt.halfwayCuts !== false) {
    // soft transitions are cut at their sRGB halfway point, not by nearest color
    const PR = new Float32Array(k * 3);
    for (let c = 0; c < k; c++) PR.set(oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]), c * 3);
    // decide on a smoothed copy of the flat areas so gradient cuts follow a clean iso-line, not noise
    const sig = (opt.cutSmooth ?? 0) * Math.max(1, s);
    let cutRGB = data;
    if (sig > 0) { const fm = new Uint8Array(N); for (let p = 0; p < N; p++) fm[p] = edge[p] ? 0 : 1; cutRGB = maskedBlur(data, fm, W, H, sig); }
    rebalanceFlatBoundaries(labels, cutRGB, edge, W, H, PR, { P: centers, k, iterations: opt.cutIterations ?? 4 });
  }
  // a close color at most a tenth the size of its relative is a local variation of it, not an ink
  if (edge && !fixed && opt.dominated !== false) mergeDominated(labels, lab, W, H, centers, k, { maxDist: opt.dominatedDist ?? 0.115, minRatio: opt.dominatedRatio ?? 10, flatWidth: opt.ownSurfaces === false ? 0 : (opt.ownWidth ?? 12) * s, flatDepth: (opt.ownDepth ?? 2) * s, flatSpread: opt.ownSpread ?? 0.25, sliverArea: (opt.sliverArea ?? 40) * s * s, sliverWidth: (opt.sliverWidth ?? 1.3) * s, log: opt.domLog ? (e) => { const hx = (i) => '#' + oklabToRgb(centers[i * 3], centers[i * 3 + 1], centers[i * 3 + 2]).map((u) => Math.max(0, Math.min(255, Math.round(u))).toString(16).padStart(2, '0')).join(''); console.log('  ' + hx(e.c), 'is', e.d.toFixed(3), 'from', hx(e.to), 'and covers', (e.area / (s * s)).toFixed(0), 'px to its', (e.into / (s * s)).toFixed(0) + (e.width === undefined ? '' : ': widest ' + (e.width / s).toFixed(1) + ' px, color varies by ' + e.spread.toFixed(4) + ' inside'), e.kept ? '-> a surface of its own, kept' : '-> a variation, merged'); } : null });
  // near-identical tones meeting in a soft fade are one surface (no ragged cut through a gradient)
  if (edge && !fixed && opt.softMerge !== false) mergeSoftPieces(labels, lab, W, H, centers, k, { twin: opt.softTwin ?? 0.1, soft: opt.softRatio ?? 0.5, mean: opt.softMean !== false, h: Math.max(1, Math.round(0.75 * s)) });
  // thin bands: cut at the level that preserves the band's true area (blur conserves it)
  if (edge && s >= 1.5 && opt.thinArea !== false && opt.curveMode !== 'pixel') {
    const PRt = new Float32Array(k * 3);
    for (let c = 0; c < k; c++) PRt.set(oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]), c * 3);
    rebalanceThinBands(labels, data, W, H, PRt, { maxWidth: (opt.thinWidth ?? 2) * s, margin: Math.round((opt.thinMargin ?? 2) * s), minArea: Math.round(s * s), shrink: opt.thinShrink === true });
  }
  // strokes drawn with one width come out thick in places: trim band-like pieces to their thin-end width
  if (edge && s >= 1.5 && opt.evenBands !== false && opt.curveMode !== 'pixel') evenBands(labels, W, H, { maxLoss: opt.evenLoss ?? 0.12, maxWidth: (opt.evenMaxWidth ?? 3) * s, minArea: Math.round(12 * s * s), quantile: opt.evenQuantile ?? 0.3, maxVar: opt.evenMaxVar ?? 5, plateau: opt.evenPlateau ?? 1.4, minSpine: Math.round((opt.evenMinLength ?? 30) * s), maxWide: (opt.evenMaxWide ?? 4.2) * s, siblings: opt.evenSiblings !== false, siblingArea: Math.round(3 * s * s), minStroke: Math.max(2, 0.7 * s) });
  // flatten notches and bumps left on boundaries by per-pixel decisions
  if (edge && s >= 1.5 && opt.relax !== false && opt.curveMode !== 'pixel') relaxBoundaries(labels, W, H, opt.relaxRadius ?? Math.max(1, Math.round(0.67 * s)), opt.relaxFrac ?? 0.65, opt.relaxPasses ?? 3);
  // smooth labels along the direction each edge runs (bumps, wavy thin stripes, broken hairlines)
  if (edge && s >= 1.5 && opt.directed === true && opt.curveMode !== 'pixel') { // experimental, off: rounds 45° corners
    directedRelax(labels, lab, W, H, { reach: Math.round((opt.directedReach ?? 1.5) * s), rho: Math.max(1, Math.round(s)), frac: opt.directedFrac ?? 0.7, minCoherence: opt.directedCoherence ?? 0.6, passes: opt.directedPasses ?? 2 });
  }
  // Second look for lines that hug an edge (a dark rim on a red shape against white). At the first
  // look such a rim still wears its own in-between color (line color diluted by the shape); the
  // palette cleanup folds that color into the shape, and only then does the rim read as "shape
  // pixels leaning toward the line color", which is what the detector looks for. It runs here,
  // after the steps that even out bands and flatten boundaries: each of them, judging a faint
  // one-pixel line by its diluted color, would hand it back to the shape.
  // a strip under a pixel wide that is only the blend of the two colors it lies between is their edge
  if (edge && !fixed && s >= 1.5 && opt.edgeBlends !== false && opt.curveMode !== 'pixel') { const n = absorbEdgeBlends(labels, lab, W, H, centers, k, { maxWidth: (opt.blendWidth ?? 1.1) * s, ratio: opt.blendRatio ?? 0.6, maxLine: opt.blendLine ?? 0.05, ...cov, reach: opt.blendPixels === true ? Math.max(1, Math.round(0.5 * s)) : 0, bodyArea: Math.round(20 * s * s), offshoots: opt.blendOffshoots !== false, paths: mixOpt.paths, mixMargin: mixOpt.margin, spurArea: opt.spurs === true ? Math.round((opt.spurArea ?? 3) * s * s) : 0, log: opt.blendLog ? (e) => console.log(e.offshoot ? '  blend tongue at' : '  blend strip at', (e.x / s).toFixed(0), (e.y / s).toFixed(0), 'color', hexOf(e.c), 'between', hexOf(e.a), hexOf(e.b), 'area', (e.area / s / s).toFixed(1), e.offshoot ? 'between ' + e.between.toFixed(2) : 'width ' + (e.width / s).toFixed(2), 'toLine', e.toLine.toFixed(3), 'toColor', e.toColor.toFixed(3), e.removed ? 'REMOVED' : 'kept') : null }); if (opt.debug) console.log('edge blends', n); }
  if (edge && !fixed && s >= 1.5 && opt.ridgeLines !== false && opt.edgeLines === true && opt.curveMode !== 'pixel') { const n = ridgeLines(labels, lab, W, H, centers, k, ridgeOpts({ edgeOnly: true, enclosedOnly: opt.edgeEnclosed !== false, ...(opt.edgeEnclosed !== false ? { tLow: opt.edgeLow ?? 0.2, tMin: opt.edgeMin ?? 0.35, minDev: opt.edgeDev ?? 0.015, edgeRes: opt.edgeRes ?? 0.45, edgeMix: opt.edgeMix ?? 0.7, minLen: Math.round((opt.edgeLen ?? 6) * s), solidAnchors: false } : {}), onAccept: opt.edgeLog ? (r) => console.log('  edge line at', (r.x / s).toFixed(0), (r.y / s).toFixed(0), 'color', r.c, 'length', (r.len / s).toFixed(1), 'px', r.px, 'strength', r.t.toFixed(2), r.strong ? 'strong' : 'faint') : null })); if (opt.debug) console.log('edge lines', n); }
  // a stroke that narrows to a point is followed past where it stops being traced
  if (edge && !fixed && s >= 1.5 && opt.tapers !== false && opt.curveMode !== 'pixel') { const n = extendTapers(labels, data, W, H, PRall, { R: Math.round(2 * s), maxSigma: (opt.taperWidth ?? 0.67) * s, reach: Math.round((opt.taperReach ?? 6) * s), minCover: opt.taperCover ?? 0.2, side: Math.round(1.34 * s), minSteps: Math.max(2, Math.round((opt.taperMin ?? 1.5) * s)), blobArea: Math.round((opt.taperBlob ?? 8) * s * s), ahead: Math.round(2 * s), two: opt.taperTwo !== false, twoBoth: opt.taperBoth !== false, log: opt.taperLog ? (q) => console.log('  taper at', (q.x / s).toFixed(1), (q.y / s).toFixed(1), 'color', q.A, q.blob ? 'blob of ' + (q.blob / s / s).toFixed(1) + ' px2 returned to the background' : 'followed ' + (q.steps / s).toFixed(1) + ' px') : null }); if (opt.debug) console.log('extendTapers', n); }
  // a thin line that ends just short of the rest of itself is one line
  if (edge && s >= 1.5 && opt.joinLines !== false && opt.curveMode !== 'pixel') { const n = joinLineEnds(labels, W, H, { maxWidth: (opt.joinWidth ?? 2.2) * s, minArea: Math.round((opt.joinArea ?? 3) * s * s), gap: (opt.joinGap ?? 3.5) * s, gapFrac: opt.joinFrac ?? 0.4, rim: Math.round((opt.joinRim ?? 0.67) * s), lab, P: centers, ...cov, evidence: opt.joinEvidence ?? 0.4, straight: opt.joinStraight ?? 0.9, log: opt.joinLog ? (x, y, c, n, mean, low, ahead) => console.log('  join at', (x / s).toFixed(0), (y / s).toFixed(0), 'color', c, 'gap px', n, 'mean lean', mean.toFixed(2), 'lowest', low.toFixed(2), mean >= (opt.joinEvidence ?? 0.4) ? 'JOINED (seen)' : ahead ? 'JOINED (straight on)' : 'left') : null }); if (opt.debug) console.log('joinLineEnds', n); }
  // experimental, off: remove a separate strand of line color that runs along an edge beside the real line
  if (edge && s >= 1.5 && opt.keepRim === true && opt.curveMode !== 'pixel') { const n = keepRim(labels, W, H, { maxWidth: (opt.rimLineWidth ?? 3) * s, minArea: Math.round(3 * s * s), rim: Math.max(1, Math.round((opt.rimWidth ?? 0.67) * s)), bodyShare: opt.rimBody ?? 0.5, maxLoss: opt.rimLoss ?? 0.6, maxTouch: opt.rimTouch ?? 1, regrow: opt.rimRegrow === true, P: centers }); if (opt.debug) console.log('keepRim', n); }
  // experimental, off: thin straight strokes are painted again as even bands with mitred corners
  if (edge && s >= 1.5 && opt.strokes === true && opt.curveMode !== 'pixel') { const n = straightenStrokes(labels, W, H, { maxWidth: (opt.strokeWidth ?? 3) * s, minArea: Math.round(6 * s * s), minLen: (opt.strokeLen ?? 5) * s, tol: (opt.strokeTol ?? 0.6) * s, minRun: (opt.strokeRun ?? 3) * s, minTurn: opt.strokeTurn ?? 25, rim: Math.max(1, Math.round((opt.rimWidth ?? 1) * s)), taper: opt.strokeTaper ?? 0.45, maxTouch: opt.strokeTouch ?? 0.25, log: opt.strokeLog ? (x, y, n, m) => { if (x / s > 722 && x / s < 818 && y / s > 362 && y / s < 454) console.log('  stroke at', Math.round(x / s), Math.round(y / s), 'area', n, m); } : null }); if (opt.debug) console.log('straightenStrokes', n); }
  // opt-in stylization: small shapes lose their spurs and notches
  if (edge && s >= 1.5 && opt.simplifySmall && opt.curveMode !== 'pixel') simplifySmall(labels, W, H, { maxArea: Math.round((opt.simplifyArea ?? 150) * s * s), minArea: Math.round(2 * s * s), r: Math.max(1, Math.round((opt.simplifyRadius ?? 0.67) * s)), maxLoss: opt.simplifyLoss ?? 0.35, close: opt.simplifyClose !== false });
  // pieces the picture shows in one and the same color are one surface, whatever palette colors they were given
  if (edge && !fixed && opt.sameSurface !== false) mergeSameSurface(labels, lab, W, H, centers, { same: opt.sameDist ?? 0.03, rel: opt.sameRel ?? 0.2, deep: Math.round((opt.sameDeep ?? 1.33) * s), speck: s * s, h: Math.max(1, Math.round(0.75 * s)), log: opt.sameLog ? (e) => { if (e.merged || (opt.sameLog === 'all' && e.d < 0.08)) console.log('  same surface? piece at', ((e.p % W) / s).toFixed(1), (((e.p / W) | 0) / s).toFixed(1), 'area', (e.area / (s * s)).toFixed(1), 'px, off its neighbour by', e.d.toFixed(3), 'step', e.step.toFixed(3), 'share', e.share.toFixed(2), 'color', e.from, '->', e.to, e.merged ? 'MERGED' : 'left'); } : null });
  // almost the same color is the same ink: no two colors closer than the merge setting are left
  if (!fixed && opt.closeInks !== false) mergeCloseInks(labels, lab, edge, W, H, k, opt.mergeThreshold, { log: opt.inkLog ? (e) => { const hx = (v) => '#' + oklabToRgb(v[0], v[1], v[2]).map((u) => Math.max(0, Math.min(255, Math.round(u))).toString(16).padStart(2, '0')).join(''); console.log('  inks', hx(e.lab), 'and', hx(e.labTo), 'are', e.d.toFixed(3), 'apart: one ink,', hx(e.labTo), '(' + (e.area / (s * s)).toFixed(0) + ' px joins ' + (e.into / (s * s)).toFixed(0) + ')'); } : null });
  // the thin-band steps above can regrow a sliver that was already too small to matter: once more
  if (edge && !fixed && opt.halos !== false && opt.lateSlivers !== false) absorbHaloPieces(labels, W, H, centers, k, { maxWidth: (opt.haloWidth ?? 2) * s, sliverArea: (opt.sliverArea ?? 40) * s * s, sliverWidth: (opt.sliverWidth ?? 1.3) * s, orphanReach: opt.orphans === false ? -1 : Math.round((opt.orphanReach ?? 8) * s), ...cov, log: haloLog('late') });
  progress('Removing speckles', 0.42);
  const minArea = Math.round(opt.minArea * s * s);
  const merged = despeckle(labels, W, H, centers, minArea);
  // a small highlight that touches the outline beyond the shape it is drawn on is made whole again
  if (edge && !fixed && s >= 1.5 && opt.islands !== false && opt.curveMode !== 'pixel') { const n = detachIslands(labels, W, H, centers, k, { maxArea: Math.round((opt.islandArea ?? 150) * s * s), gap: Math.max(1, Math.round((opt.islandGap ?? 1) * s)), minWidth: 1.5 * s, ...cov, minSeen: opt.islandSeen ?? 0.25, log: opt.islandLog ? (e) => console.log('  highlight at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'color', hexOf(e.c), 'on', hexOf(e.host), 'area', (e.area / s / s).toFixed(1), 'rim', (e.lost / s / s).toFixed(1), 'shape color seen at the contact', e.seen.toFixed(2), e.kept ? 'DETACHED' : 'left') : null }); if (opt.debug) console.log('islands', n); }

  // 3. regions
  progress('Finding regions', 0.5);
  const cc = components(labels, W, H);
  const R = cc.comp, regColor = cc.label, nReg = cc.n;
  const emit = new Uint8Array(nReg);
  for (let r = 0; r < nReg; r++) emit[r] = regColor[r] >= 0 ? 1 : 0;

  // fill colors sampled from the bitmap itself (median of each color's interior pixels)
  const sampled = !fixed && opt.sampleColors !== false ? sampleColors(data, labels, W, H, k) : null;

  // compact palette to colors actually used
  const remap = new Int32Array(k).fill(-1);
  const palette = [];
  for (let r = 0; r < nReg; r++) {
    const c = regColor[r];
    if (c < 0) continue;
    if (remap[c] < 0) {
      remap[c] = palette.length;
      let rgb;
      if (fixed) rgb = opt.palette[c].slice(0, 3);
      else if (sampled && sampled[c]) rgb = sampled[c];
      else rgb = oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]);
      palette.push({ r: rgb[0], g: rgb[1], b: rgb[2], hex: toHex(rgb[0], rgb[1], rgb[2]), area: 0 });
    }
    palette[remap[c]].area += cc.area[r] / (s * s);
  }

  // 4. boundaries
  progress('Tracing boundaries', 0.6);
  const chains = traceChains(R, W, H);
  const { rings, hChain, hRev } = buildRings(chains, emit, nReg, W);

  // 5. curves
  progress('Fitting curves', 0.72);
  const fo = {
    mode: opt.curveMode,
    tol: Math.max(0.2, opt.tolerance * s),
    ctol: opt.curveTol ? opt.curveTol * s : 0,
    ltol: (opt.lineTol ?? 0.6) * s,
    polyCorners: opt.polyCorners !== false, polyTol: opt.polyTol, polyMin: opt.polyMin, polyArc: opt.polyArc,
    // Potrace-style polygon + corner stage; merged curves stay within 0.8 × the curve tolerance
    potrace: opt.potrace !== false, ptol: opt.ptol ?? 0.15, pshift: opt.pshift, cornerUnit: opt.cornerUnit ?? 0.2, minTurn: opt.minTurn ?? 40, minSide: opt.minSide ?? 5, longSide: opt.longSide, shortSide: opt.shortSide, facets: opt.facets !== false, facetTol: opt.facetTol, facetMin: opt.facetMin, facetBow: opt.facetBow, facetShift: opt.facetShift, facetTurn: opt.facetTurn, facetContext: opt.facetContext !== false, alphaMax: opt.alphaMax, optTol: opt.optTol ?? 0.8 * opt.tolerance, longestFit: opt.longestFit !== false, smoothFrac: opt.smoothFrac, minCutoff: opt.minCutoff, endGuard: opt.endGuard, minEdge: opt.minEdge,
    K: Math.max(3, Math.min(12, Math.round(1.5 * s + 2))),
    cornerAngle: (opt.cornerAngle * Math.PI) / 180,
    px: Math.max(1, s), // working pixels per source pixel
    taubin: opt.taubin !== false,
    bowLimit: opt.bowLimit ?? 0.2,
    multiScale: opt.multiScaleCorners !== false,
    cutoff: (opt.smoothCutoff ?? 20) * Math.max(1, s), // wiggles shorter than this (source px) are noise
    snap: !!opt.snapCorners, // extend corners to the edge-line intersection (stylization, opt-in)
    caps: opt.caps !== false, // a slot's end between two parallel straight sides gets its two corners
    // binomial smoothing passes ≈ Gaussian with sigma ~0.8 source px (variance 0.5 per pass)
    // Taubin smoothing (non-shrinking) removes wiggles shorter than the cutoff
    smooth: opt.smoothPasses ?? Math.round(133 * Math.max(1, s)),
  };
  // Sub-pixel boundary placement: across each pixel edge, find where the image
  // crosses 50% between the two region colors (in sRGB, where anti-aliasing
  // blends) by interpolating between the two pixel centers.
  let subpixel = null;
  if (opt.subpixel !== false && opt.curveMode === 'bezier') {
    const colRGB = (c) => (sampled && sampled[c]) || oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]);
    subpixel = (ca, cb) => {
      const A = colRGB(ca), B = colRGB(cb);
      const dr = B[0] - A[0], dg = B[1] - A[1], db = B[2] - A[2], l2 = dr * dr + dg * dg + db * db;
      if (l2 < 300) return null; // too similar to locate reliably
      const tAt = (px, py) => {
        const x = Math.floor(px), y = Math.floor(py);
        if (x < 0 || y < 0 || x >= W || y >= H) return NaN;
        const q = (y * W + x) * 4;
        return ((data[q] - A[0]) * dr + (data[q + 1] - A[1]) * dg + (data[q + 2] - A[2]) * db) / l2;
      };
      return (mx, my, dx, dy) => {
        // left pixel (region A side) and right pixel (region B side) centers
        const nx = -dy, ny = dx;
        const tl = tAt(mx - nx * 0.5, my - ny * 0.5), tr = tAt(mx + nx * 0.5, my + ny * 0.5);
        if (!(tr - tl > 0.15)) return 0;
        const sAt = (0.5 - tl) / (tr - tl); // 0 = left center, 1 = right center
        return Math.max(-0.5, Math.min(0.5, sAt - 0.5));
      };
    };
  }
  const fits = new Array(chains.length);
  const sa = new Float64Array(chains.length);
  const fitted = (c) => (c.left >= 0 && emit[c.left]) || (c.right >= 0 && emit[c.right]);
  // Thin pieces (hairlines, highlight strokes): mean width = 2·area / perimeter. Their outlines are
  // placed by a pixel or two of evidence, so they wobble; a drawn line is straight between its
  // corners. Straight stretches of their outlines are accepted on looser terms (curved ones still
  // bow by the full tolerance and stay curves).
  let thinReg = null, widthReg = null;
  if (fo.mode === 'bezier' && s >= 1.5) {
    const per = new Int32Array(nReg);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x, r = R[p];
      if (x < W - 1 && R[p + 1] !== r) { per[r]++; per[R[p + 1]]++; }
      if (y < H - 1 && R[p + W] !== r) { per[r]++; per[R[p + W]]++; }
    }
    thinReg = new Uint8Array(nReg); widthReg = new Float32Array(nReg).fill(1e9);
    const maxW = (opt.thinFacetWidth ?? 2.2) * s;
    for (let r = 0; r < nReg; r++) if (per[r] > 0) { widthReg[r] = (2 * cc.area[r]) / per[r] / s; if (widthReg[r] * s <= maxW) thinReg[r] = 1; }
  }
  const thinFo = { facetTol: opt.thinFacetTol ?? 0.8, facetBow: opt.thinFacetBow ?? 0.25, facetMin: opt.thinFacetMin ?? 3, facetContext: false, bowLimit: opt.thinBowLimit ?? 0.3, ...(opt.thinCaps === false ? {} : { minSide: opt.thinMinSide ?? 1, shortSide: opt.thinShortSide ?? 0.8 }) };
  // Crisp or soft? Two close tones can meet in a fade (a glow on white) or in a clean drawn edge
  // (an amber band on orange). Their colors alone do not say which; the picture does: across a
  // drawn edge it steps most of the way from one color to the other within a pixel or two, across
  // a fade it barely moves. The share of a boundary's pixel edges across which the picture steps
  // by more than 15% of the way between the two colors (`crispStep`) is its crispness. (A stricter
  // step, 25%, was tried: it turns half the plumber's drawn edges into fades and adds two spots.)
  const crispMemo = new Map(), crispSeen = new Set(), crispStep = opt.crispStep ?? 0.15;
  // (such an edge is placed from the shapes of its two regions: see field.js)
  const fieldPlace = opt.crispField === false ? null : fieldPlacer(R, W, H, { sigma: (opt.crispSigma ?? 0.5) * s, clamp: Math.ceil(2 * s), reach: 1.5 });
  const crispShare = (c, a, b) => {
    let v = crispMemo.get(c);
    if (v !== undefined) return v;
    const rgbOf = (q) => (sampled && sampled[q]) || oklabToRgb(centers[q * 3], centers[q * 3 + 1], centers[q * 3 + 2]);
    const A = rgbOf(a), B = rgbOf(b), dr = B[0] - A[0], dg = B[1] - A[1], db = B[2] - A[2], l2 = dr * dr + dg * dg + db * db;
    v = 0;
    if (l2 >= 300) {
      const tAt = (px, py) => { const x = Math.floor(px), y = Math.floor(py); if (x < 0 || y < 0 || x >= W || y >= H) return NaN; const q = (y * W + x) * 4; return ((data[q] - A[0]) * dr + (data[q + 1] - A[1]) * dg + (data[q + 2] - A[2]) * db) / l2; };
      const pts = c.pts, m = pts.length / 2 - 1, stride = Math.max(1, Math.floor(m / 300));
      let n = 0, hit = 0;
      for (let i = 0; i < m; i += stride) {
        const x0 = pts[2 * i], y0 = pts[2 * i + 1], dx = pts[2 * i + 2] - x0, dy = pts[2 * i + 3] - y0, mx = x0 + dx / 2, my = y0 + dy / 2, nx = -dy, ny = dx;
        const tl = tAt(mx - nx * 0.5, my - ny * 0.5), tr = tAt(mx + nx * 0.5, my + ny * 0.5);
        if (Number.isNaN(tl) || Number.isNaN(tr)) continue;
        n++; if (tr - tl > crispStep) hit++;
      }
      v = n ? hit / n : 0;
    }
    crispMemo.set(c, v);
    return v;
  };
  const chainOpts = (c) => {
    // Low-contrast boundaries (red vs dark red) are positioned by noise far
    // more than strong ones, so they wobble. Smooth them proportionally more.
    let f = 1, crispTone = false, crispSide = false;
    if (fo.mode === 'bezier' && opt.adaptiveSmoothing !== false && c.left >= 0 && c.right >= 0 && emit[c.left] && emit[c.right]) {
      const a = regColor[c.left], b = regColor[c.right];
      const contrast = Math.hypot(centers[a * 3] - centers[b * 3], centers[a * 3 + 1] - centers[b * 3 + 1], centers[a * 3 + 2] - centers[b * 3 + 2]);
      f = Math.min(opt.adaptiveMax ?? 3, Math.max(1, (opt.adaptiveK ?? 0.4) / Math.max(contrast, 1e-3)));
      // ...unless the boundary between the two close tones is a crisp drawn edge. That one is
      // placed (from the two regions' shapes: the picture's step between close tones is too small
      // to place by) and needs only light smoothing, which keeps its tips and straight runs.
      if (subpixel && opt.crispTones !== false && s >= 1.5 && contrast < (opt.subpixelContrast ?? 0.25) && contrast >= (opt.crispContrast ?? 0.08)) {
        const share = crispShare(c, a, b);
        // (not a small shading shape: a highlight's own outline, or a short stretch, is drawn with
        // curves and keeps the full smoothing that makes it an oval; lightly smoothed, the pixels'
        // corners at its ends would come out as points)
        const len = (c.pts.length / 2 - 1) / s, small = c.closed ? len <= (opt.blobLen ?? 60) : len <= (opt.shortLen ?? 25);
        crispTone = !small && share >= (opt.crispShare ?? 0.5);
        // (an open outline no longer than a small shape's whole outline is the side of a small
        // shading shape, a highlight or a blob that shares its outline with its neighbours: placed
        // like a drawn edge, but with the full smoothing, so that its tight turns come out round)
        crispSide = crispTone && !c.closed && len <= (opt.crispSideLen ?? opt.blobLen ?? 60);
        if (opt.crispLog && !crispSeen.has(c)) { crispSeen.add(c); const e = { x: c.pts[0] / s, y: c.pts[1] / s, length: (c.pts.length / 2 - 1) / s, contrast, share, crisp: crispTone, side: crispSide }; if (typeof opt.crispLog === 'function') opt.crispLog(e); else console.log('  close tones from', e.x.toFixed(1), e.y.toFixed(1), 'length', e.length.toFixed(0), 'contrast', contrast.toFixed(2), 'crisp over', share.toFixed(2), 'of it:', crispTone ? 'DRAWN EDGE' + (crispSide ? ' (side of a small shape: full smoothing)' : '') : 'fade'); }
      }
    }
    let co = f === 1 ? fo : { ...fo, tol: fo.tol * f, ctol: fo.ctol * f, ltol: fo.ltol * f, smooth: Math.min(opt.adaptiveCap ?? 10, f * f) * fo.smooth | 0 }; // corner window stays fixed: widening it made small circles facet
    // Sub-pixel placement only on crisp, high-contrast edges: inside soft
    // gradients the pixel-to-pixel difference is mostly noise, so those
    // boundaries keep their full smoothing instead.
    if (subpixel && c.left >= 0 && c.right >= 0 && emit[c.left] && emit[c.right]) {
      const a = regColor[c.left], b = regColor[c.right];
      const con = Math.hypot(centers[a * 3] - centers[b * 3], centers[a * 3 + 1] - centers[b * 3 + 1], centers[a * 3 + 2] - centers[b * 3 + 2]);
      if (crispTone) co = { ...co, sub: fieldPlace ? fieldPlace(c.left, c.right) : subpixel(a, b), smooth: Math.max(1, Math.round(fo.smooth * (crispSide ? (opt.crispSidePasses ?? 1) : (opt.crispPasses ?? 0.25)))) };
      else if (con >= (opt.subpixelContrast ?? 0.25)) co = { ...co, sub: subpixel(a, b), smooth: Math.max(1, Math.round(co.smooth * 0.5)) };
    }
    // opt-in: the straight-sided shapes pass below does this where it belongs; applied everywhere it
    // also flattened the outlines of small round details that happen to carry a thin ring (a button)
    if (opt.thinFacets === true && thinReg && ((c.left >= 0 && thinReg[c.left]) || (c.right >= 0 && thinReg[c.right]))) co = { ...co, ...thinFo };
    return co;
  };
  for (let i = 0; i < chains.length; i++) {
    const c = chains[i];
    if (!fitted(c)) continue;
    fits[i] = fitChain(c.pts, c.closed, chainOpts(c));
    sa[i] = chainShoelace(c.pts);
  }
  // Shapes made of straight sides. Where most of a region's outline already came out as straight
  // lines (lettering, badges, anything drawn with a ruler), the rest of it was drawn that way too:
  // what still wobbles there is pixel evidence, not design. Those regions, and the pieces that sit
  // mostly against them (their highlights, shadows and openings), are fitted again with straight
  // stretches accepted on looser terms and corners placed where the sides meet. A curved stretch
  // still bows by the full tolerance and stays a curve.
  let polyStats = null;
  if (fo.mode === 'bezier' && s >= 1.5 && opt.polyShapes !== false) {
    const straight = new Float64Array(nReg), total = new Float64Array(nReg);
    const minLine = (opt.polyMinLine ?? 4) * s;
    // The question is asked of a trial fit: if straight stretches were accepted on the looser terms
    // below, how much of each region's outline would be straight? (Asked of the strict first fit,
    // a ruler-drawn letter whose edges wobble by half a pixel scores low and is never recognised.)
    // A round shape still scores near zero: every stretch of an arc bows by the full tolerance.
    const polyFo = { facetTol: opt.polyTol ?? 1.0, facetBow: opt.polyBow ?? 0.3, facetMin: opt.polyMinSide ?? 3, facetContext: false, facetShift: opt.polyShift ?? 2.5, bowLimit: opt.polyBowLimit ?? 0.35, minSide: opt.polyCornerSide ?? 2 };
    const trial = new Array(chains.length);
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!fits[i] || c.left < 0 || c.right < 0) continue; // the image border is straight for every picture
      const co = chainOpts(c);
      trial[i] = fitChain(c.pts, c.closed, { ...co, ...polyFo, ltol: Math.max(co.ltol, (opt.polyLineTol ?? 1.0) * s) });
    }
    for (let i = 0; i < chains.length; i++) {
      const f = trial[i], c = chains[i];
      if (!f) continue;
      let px = f.sx, py = f.sy, st = 0, tt = 0;
      for (const g of f.segs) {
        const len = Math.hypot(g.x - px, g.y - py);
        tt += len; if (g.t === 0 && len >= minLine) st += len;
        px = g.x; py = g.y;
      }
      if (c.left >= 0) { straight[c.left] += st; total[c.left] += tt; }
      if (c.right >= 0) { straight[c.right] += st; total[c.right] += tt; }
    }
    const poly = new Uint8Array(nReg), minPer = (opt.polyMinPerimeter ?? 40) * s, frac = opt.polyFraction ?? 0.85;
    for (let r = 0; r < nReg; r++) if (emit[r] && total[r] >= minPer && straight[r] / total[r] >= frac) poly[r] = 1;
    // pieces that sit mostly against such a shape belong to it
    for (let round = 0; round < 1; round++) {
      const shared = new Float64Array(nReg);
      for (let i = 0; i < chains.length; i++) {
        const f = trial[i], c = chains[i];
        if (!f) continue;
        let px = f.sx, py = f.sy, tt = 0;
        for (const g of f.segs) { tt += Math.hypot(g.x - px, g.y - py); px = g.x; py = g.y; }
        if (poly[c.left]) shared[c.right] += tt;
        if (poly[c.right]) shared[c.left] += tt;
      }
      const add = [];
      for (let r = 0; r < nReg; r++) if (!poly[r] && emit[r] && total[r] > 0 && shared[r] / total[r] >= (opt.polyShare ?? 0.5)) add.push(r);
      for (const r of add) poly[r] = 2;
    }
    let refit = 0;
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!trial[i] || !((c.left >= 0 && poly[c.left]) || (c.right >= 0 && poly[c.right]))) continue;
      fits[i] = trial[i];
      refit++;
    }
    polyStats = { poly, straight, total, refit };
    if (opt.debug) {
      const rows = [];
      for (let r = 0; r < nReg; r++) if (total[r] >= minPer) rows.push([cc.area[r], r, poly[r], (straight[r] / total[r]).toFixed(2), Math.round(total[r] / s)]);
      rows.sort((a, b) => b[0] - a[0]);
      console.log('polyShapes refit', refit, 'of', chains.length, '\n' + rows.filter((q) => q[3] >= 0.45).slice(0, 60).map((q) => `  area ${Math.round(q[0] / s / s)} color ${regColor[q[1]]} poly ${q[2]} straight ${q[3]} perim ${q[4]}`).join('\n'));
    }
  }

  // The edge of a disc, followed through the meeting points that cut it into stretches, becomes one circle.
  // sharp tips get their point back (before arcs and the fit by rendering, which then refine it)
  // straight piece or the tail of a curve: read from the traced pixels (see refine.js)
  if (fo.mode === 'bezier' && s >= 1.5 && opt.curveTails !== false) { const n = curveTails(fits, (ci) => chains[ci].pts, { maxLen: (opt.tailLen ?? 20) * s, bow: (opt.tailBow ?? 0.1) * s, tol: 0.5 * s, base: 1.5 * s, log: opt.tailLog ? (e) => console.log('  straight piece at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'length', (e.len / s).toFixed(1), 'pixels off the line by', (e.off / s).toFixed(2), e.turned ? 'CURVE' : 'stays straight') : null }); if (opt.debug) console.log('curve tails', n); }
  // how much of the color found at (ix, iy) the picture shows at (x, y), between the two colors outline ci separates
  const shownAt = (ci, x, y, ix, iy) => {
    const c = chains[ci], px = Math.floor(x), py = Math.floor(y), qx = Math.floor(ix), qy = Math.floor(iy);
    if (!c || c.left < 0 || c.right < 0 || px < 0 || py < 0 || px >= W || py >= H || qx < 0 || qy < 0 || qx >= W || qy >= H) return 1;
    const rin = R[qy * W + qx];
    if (rin !== c.left && rin !== c.right) return 1; // cannot tell which side is the tip's: no verdict
    const cin = regColor[rin], cout = regColor[rin === c.left ? c.right : c.left];
    if (cin < 0 || cout < 0) return 1;
    const A = (sampled && sampled[cin]) || oklabToRgb(centers[cin * 3], centers[cin * 3 + 1], centers[cin * 3 + 2]), B = (sampled && sampled[cout]) || oklabToRgb(centers[cout * 3], centers[cout * 3 + 1], centers[cout * 3 + 2]);
    const dr = A[0] - B[0], dg = A[1] - B[1], db = A[2] - B[2], l2 = dr * dr + dg * dg + db * db, o = (py * W + px) * 4;
    return l2 < 300 ? 1 : ((data[o] - B[0]) * dr + (data[o + 1] - B[1]) * dg + (data[o + 2] - B[2]) * db) / l2;
  };
  // a thin band along an outline thins out into it; it does not stop in a blunt cap
  const dockedEnds = new Set(); // outline ends whose meeting point was moved onto the outline they lie along
  if (fo.mode === 'bezier' && s >= 1.5 && opt.dockEnds !== false) { const n = dockEnds(fits, { done: dockedEnds, fold: opt.dockFold ?? 120, maxOff: (opt.dockOff ?? 0.3) * s, maxWidth: (opt.capWidth ?? 1.5) * s, maxSide: (opt.dockSide ?? 8) * s, maxGap: (opt.dockGap ?? 1) * s, near: 1 * s, mid: 2.5 * s, log: opt.dockLog ? (e) => console.log('  band end off its outline at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'tip', (e.tx / s).toFixed(1), (e.ty / s).toFixed(1), 'off by', (e.gap / s).toFixed(2), e.left ? 'left: ' + e.left : 'meeting point moved ' + (e.along / s).toFixed(1) + ' to ' + (e.mx / s).toFixed(1) + ' ' + (e.my / s).toFixed(1)) : null }); if (opt.debug) console.log('band ends docked', n); }
  if (fo.mode === 'bezier' && s >= 1.5 && opt.taperCaps !== false) { const n = taperCaps(fits, { near: 1 * s, mid: (opt.capBack ?? 2.5) * s, far: 4.5 * s, maxWidth: (opt.capWidth ?? 1.5) * s, maxBack: 6 * s, shown: shownAt, maxShown: opt.capShown ?? 0.6, log: opt.capLog ? (e) => console.log('  band end at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'width', (e.width / s).toFixed(2), e.kept !== undefined ? 'left blunt: the band shows at ' + e.kept.toFixed(2) + ' there' : 'redrawn over ' + (e.back / s).toFixed(1)) : null }); if (opt.debug) console.log('band ends', n); }
  const tips = (label, shave = 0, only = null) => sharpenTips(fits, { only, maxAngle: opt.tipAngle ?? 75, back: (opt.tipBack ?? 2.5) * s, reach: (opt.tipReach ?? 1.5) * s, thin: (opt.tipThin ?? 0) * s, reachMax: (opt.tipReachMax ?? 5) * s, nub: (opt.tipNub ?? 1.5) * s, minShown: opt.tipShown ?? 0.15, shown: shownAt, shave, debug: !!opt.tipDebug, log: opt.tipLog ? (q) => console.log('  tip' + label + ' at', (q.x / s).toFixed(1), (q.y / s).toFixed(1), q.skip ? 'skipped: ' + q.skip : 'angle ' + q.angle.toFixed(0) + (q.placed ? ' made a point where it is' : ' moved ' + (q.move / s).toFixed(2))) : null });
  if (fo.mode === 'bezier' && s >= 1.5 && opt.sharpTips !== false) { const n = tips(''); if (opt.debug) console.log('sharpenTips', n); }
  const discs = [];
  if (fo.mode === 'bezier' && s >= 1.5 && opt.arcs !== false && opt.pathArcs !== false) { const n = snapPathArcs(fits, { circles: discs, tol: (opt.pathArcTol ?? 0.6) * s, completeTol: (opt.arcCompleteTol ?? 0.8) * s, completeSweep: opt.arcCompleteSweep ?? 180, minSweep: opt.pathArcSweep ?? 120, minRadius: (opt.arcMinRadius ?? 2) * s, link: opt.pathArcLink ?? 40, log: opt.pathArcLog ? (q) => console.log('  path', q.chains, 'chains, centre', (q.cx / s).toFixed(1), (q.cy / s).toFixed(1), 'radius', (q.R / s).toFixed(1), 'off-circle', (q.dev / s).toFixed(2), 'sweep', q.sweep.toFixed(0), q.monotone ? '' : 'not one-way') : null }); if (opt.debug) console.log('snapPathArcs', n); }
  // the outline that hugs a disc is a second circle; its thin ends run on to where the two cross
  if (fo.mode === 'bezier' && s >= 1.5 && opt.arcs !== false && opt.rings !== false && discs.length) { const n = snapRings(fits, discs, { tol: (opt.ringTol ?? 0.6) * s, looseTol: (opt.ringLooseTol ?? 1.3) * s, minThick: (opt.ringThick ?? 0.25) * s, inner: (opt.ringInner ?? 0.3) * s, maxRatio: opt.ringRatio ?? 1.6, minSweep: opt.ringSweep ?? 150, maxTab: opt.ringTab ?? 0.6, maxSlide: opt.ringSlide ?? 60, step: 0.5 * s, sides: (ci) => [chains[ci].left, chains[ci].right], colorOf: (r) => regColor[r], recolor: (r, c) => { regColor[r] = c; }, log: opt.ringLog ? (q) => console.log('  ring', q.chain !== undefined ? '[' + [chains[q.chain].left, chains[q.chain].right].map((r) => (r < 0 ? '-' : r + ':' + regColor[r] + '/' + cc.area[r])).join(' | ') + ']' : '', JSON.stringify(q, (k2, v) => (typeof v === 'number' ? +(v / (['cx', 'cy', 'R', 'disc', 'discX', 'discY', 'apart'].includes(k2) ? s : 1)).toFixed(2) : v))) : null }); if (opt.debug) console.log('snapRings', n); }
  // shading inside a disc is drawn with the same compass: its edges are arcs too
  if (fo.mode === 'bezier' && s >= 1.5 && opt.arcs !== false && opt.innerArcs !== false && discs.length) { const n = snapInnerArcs(fits, discs, { tol: (opt.innerArcTol ?? 0.5) * s, minSweep: opt.innerArcSweep ?? 50, inset: 0.34 * s, step: 0.5 * s, log: opt.innerArcLog ? (q) => q.plain !== undefined ? console.log('  inner arc: chain', q.chain, 'piece', q.plain, 'made one plain bend, moved by', (q.dev / s).toFixed(2)) : console.log('  inner arc: chain', q.chain, 'pieces', q.from + '-' + q.to, 'of', q.of, 'radius', (q.r / s).toFixed(1), 'of disc', (q.disc / s).toFixed(1), 'sweep', q.sweep.toFixed(0), 'off-circle', (q.dev / s).toFixed(2)) : null }); if (opt.debug) console.log('snapInnerArcs', n); }
  // A smooth run that follows one circle over a good part of a turn becomes that arc exactly.
  if (fo.mode === 'bezier' && s >= 1.5 && opt.arcs !== false) { const n = snapArcs(fits, { tol: (opt.arcTol ?? 0.3) * s, minSweep: opt.arcSweep ?? 50, minRadius: (opt.arcMinRadius ?? 2) * s }); if (opt.debug) console.log('snapArcs', n); }
  // A closed outline that keeps to one ellipse all the way round is that ellipse (see refine.js).
  if (fo.mode === 'bezier' && s >= 1.5 && opt.ellipses !== false) { const n = snapEllipses(fits, { closed: (ci) => !!chains[ci].closed, tol: (opt.ellipseTol ?? 0.25) * s, tolSmall: (opt.ellipseTolSmall ?? 0.6) * s, smallLen: (opt.ellipseSmall ?? 60) * s, minAxis: 1 * s, log: opt.ellipseLog ? (e) => console.log('  ellipse at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'radii', (e.ra / s).toFixed(2), (e.rb / s).toFixed(2), 'off by', (e.worst / s).toFixed(2), 'around', (e.around / s).toFixed(0), e.snapped ? 'SNAPPED' : '') : null }); if (opt.debug) console.log('ellipses', n); }
  // a wedge that starts at a meeting point runs back along the outline to its point (after the
  // circle steps: an outline that is part of a snapped circle is theirs and is left alone)
  const wedgeEnds = new Set(); // outline ends the wedge step has redrawn ('<outline>:s' or ':e')
  if (fo.mode === 'bezier' && s >= 1.5 && opt.wedges !== false) {
    const colRGB = (c) => (sampled && sampled[c]) || oklabToRgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2]);
    const n = sharpenWedges(fits, {
      done: wedgeEnds, maxBlunt: opt.wedgeBlunt ?? 50,
      maxAngle: opt.wedgeAngle ?? 45, maxChord: opt.wedgeChord ?? 90, maxCap: (opt.wedgeCap ?? 1.6) * s, beyond: (opt.wedgeBeyond ?? 1.5) * s, arcRadius: (opt.wedgeArcRadius ?? 4) * s, logAll: opt.wedgeLog === 'all', near: 1 * s, back: (opt.wedgeBack ?? 2.5) * s, reach: (opt.wedgeReach ?? 3) * s, reachSeen: (opt.wedgeReachSeen ?? 5) * s, minMove: (opt.wedgeMove ?? 0.67) * s, minHook: (opt.wedgeHook ?? 0.2) * s, keepHook: (opt.wedgeKeepHook ?? 0.5) * s, step: Math.max(1, Math.round(0.34 * s)), minShown: opt.wedgeShown ?? 0.2,
      regions: (ci) => (chains[ci] ? [chains[ci].left, chains[ci].right] : null),
      // the wedge's color must stand at least 50 levels off the line between the other two colors
      canTell: (rw, ro, rt) => {
        if (regColor[rw] < 0 || regColor[ro] < 0 || regColor[rt] < 0) return false;
        const O = colRGB(regColor[ro]), A = colRGB(regColor[rw]), T = colRGB(regColor[rt]);
        const ux = A[0] - O[0], uy = A[1] - O[1], uz = A[2] - O[2], vx = T[0] - O[0], vy = T[1] - O[1], vz = T[2] - O[2], uu = ux * ux + uy * uy + uz * uz, vv = vx * vx + vy * vy + vz * vz, uv = ux * vx + uy * vy + uz * vz;
        return vv > 1 && uu - (uv * uv) / vv >= (opt.wedgeTell ?? 50) ** 2;
      },
      // the share of region rw's color in the picture at (x, y), read as a mixture of three regions' colors
      mix: (x, y, rw, ro, rt) => {
        const px = Math.floor(x), py = Math.floor(y);
        if (px < 0 || py < 0 || px >= W || py >= H || regColor[rw] < 0 || regColor[ro] < 0 || regColor[rt] < 0) return 1;
        const O = colRGB(regColor[ro]), A = colRGB(regColor[rw]), T = colRGB(regColor[rt]), o = (py * W + px) * 4;
        const ux = A[0] - O[0], uy = A[1] - O[1], uz = A[2] - O[2], vx = T[0] - O[0], vy = T[1] - O[1], vz = T[2] - O[2], ex = data[o] - O[0], ey = data[o + 1] - O[1], ez = data[o + 2] - O[2];
        const uu = ux * ux + uy * uy + uz * uz, vv = vx * vx + vy * vy + vz * vz, uv = ux * vx + uy * vy + uz * vz, det = uu * vv - uv * uv;
        if (uu < 300) return 1;
        if (det < 0.02 * uu * vv) return (ex * ux + ey * uy + ez * uz) / uu; // the three colors lie on one line: two-color reading
        return ((ex * ux + ey * uy + ez * uz) * vv - (ex * vx + ey * vy + ez * vz) * uv) / det;
      },
      log: opt.wedgeLog ? (e) => console.log('  wedge at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'opening', e.angle.toFixed(0), '(across its start ' + e.chord.toFixed(0) + ')', 'start', (e.cap / s).toFixed(2), 'px wide, through', e.off1.toFixed(0), 'vs', e.off2.toFixed(0), e.arc ? 'arc' : '', '|', e.not ? 'not a wedge: ' + e.not : e.kept !== undefined ? 'left: its start shows at ' + e.kept.toFixed(2) + ' of its color' : e.move ? 'carried back ' + (e.move / s).toFixed(2) + ' px to ' + (e.nx / s).toFixed(1) + ' ' + (e.ny / s).toFixed(1) + ', shown ' + e.shown.toFixed(2) : 'hook of ' + (e.hook / s).toFixed(2) + ' px straightened') : null,
    });
    if (opt.debug) console.log('wedges', n);
  }
  // an outline that leaves a meeting point with a bump before it settles on its course starts straight
  if (fo.mode === 'bezier' && s >= 1.5 && opt.meetings !== false) { const n = smoothMeetings(fits, { back: (opt.meetingBack ?? 4) * s, maxOff: (opt.meetingOff ?? 0.8) * s, hook: opt.meetingHook ?? 20, skip: (ci, atStart) => wedgeEnds.has(ci + (atStart ? ':s' : ':e')), log: opt.meetingLog ? (e) => console.log('  bump at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'off by', (e.off / s).toFixed(2)) : null }); if (opt.debug) console.log('meeting bumps', n); }
  // two points that end in one: each outline leaves the shared tip on its own straight course
  if (fo.mode === 'bezier' && s >= 1.5 && opt.pointMeetings !== false) { const n = pointMeetings(fits, { near: 1 * s, mid: 2.5 * s, backs: [2.5 * s, 4 * s, 6 * s], tol: (opt.pointTol ?? 0.35) * s, minHook: (opt.pointHook ?? 0.2) * s, maxOff: (opt.pointOff ?? 1.5) * s, maxWedge: opt.pointWedge ?? 40, done: wedgeEnds, skip: (ci, atStart) => wedgeEnds.has(ci + (atStart ? ':s' : ':e')), log: opt.pointLog ? (e) => console.log('  shared tip at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'hook of', (e.hook / s).toFixed(2), 'px', e.left ? 'left: too large to be pixel-made' : 'straightened over ' + (e.back / s).toFixed(1) + ' px') : null }); if (opt.debug) console.log('shared tips', n); }
  // Tips once more, on the outlines the wedge step has redrawn: a side that ends in a tip has
  // been straightened, and a tip that was passed over because that side still carried a hook is
  // read again. Here a tip that cannot be carried on is made a point where it is.
  if (fo.mode === 'bezier' && s >= 1.5 && opt.sharpTips !== false && opt.tipsAgain !== false) { const n = tips(' (second look)', (opt.tipShave ?? 0.5) * s, (ci) => wedgeEnds.has(ci + ':s') || wedgeEnds.has(ci + ':e')); if (opt.debug) console.log('sharpenTips again', n); }
  // An outline that runs nearly straight through a meeting point of three colors passes it smoothly.
  if (fo.mode === 'bezier' && opt.smoothJunctions !== false) { const n = smoothJunctions(fits, { maxAngle: opt.junctionAngle ?? 30, minHandle: 0.25 * s }); if (opt.debug) console.log('smoothJunctions', n); }
  // Smooth runs: each run of curves between corners is drawn again with as few curves as stay
  // within a fifth of a pixel of it (see refine.js). Before the fit by rendering, which then
  // moves the simpler curves' points to where they reproduce the picture best.
  if (fo.mode === 'bezier' && s >= 1.5 && opt.smoothRuns !== false) {
    const n = smoothRuns(fits, { soft: opt.softTones === false ? null : (ci) => { const c = chains[ci]; if (!c || c.left < 0 || c.right < 0) return false; const a = regColor[c.left], b = regColor[c.right]; return a >= 0 && b >= 0 && Math.hypot(centers[a * 3] - centers[b * 3], centers[a * 3 + 1] - centers[b * 3 + 1], centers[a * 3 + 2] - centers[b * 3 + 2]) < (opt.softDist ?? 0.22); }, softTol: (opt.softTol ?? 0.3) * s, softLine: (opt.softLine ?? 4) * s, endLen: opt.softCurves === false ? 0 : (opt.softEnd ?? 6) * s, kinkLine: opt.softCurves === false ? 0 : (opt.kinkLine ?? 20) * s, kinkAll: opt.kinkAll === true, softFlips: opt.softFlips === true, toneTip: opt.toneTip ?? 90, endFree: opt.endFree ?? 1, kinkLocal: opt.kinkLocal === true, blobLen: opt.softCurves === false ? 0 : (opt.blobLen ?? 60) * s, shortLen: opt.softCurves === false ? 0 : (opt.shortLen ?? 25) * s, tol: (opt.runTol ?? 0.2) * s, thin: (opt.runThin ?? 2) * s, minLine: (opt.wobbleMinLine ?? 4) * s, smooth: opt.runSmooth ?? 30, base: 1.5 * s, log: opt.runLog ? (e) => console.log('  run at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), e.from, '->', e.to, 'curves, changes of side', e.flipsFrom, '->', e.flipsTo, e.total ? (e.closed ? 'closed ' : 'open ') + (e.total / s).toFixed(0) + (e.soft ? ' soft' : '') : '', e.skip ? 'LEFT (' + e.skip + ') to ' + (e.ex / s).toFixed(1) + ' ' + (e.ey / s).toFixed(1) : '') : null });
    if (opt.debug) console.log('runs redrawn', n);
  }
  // Fit by rendering: the corner points of straight-sided shapes move to where a blurred rendering
  // of the shapes best reproduces the prepared image (see refine.js).
  if (opt.renderFit !== false && fo.mode === 'bezier' && s >= 1.5) {
    const polyOf = polyStats ? polyStats.poly : new Uint8Array(nReg);
    progress('Fitting outlines to the pixels', 0.86);
    const regRGB = new Float32Array(nReg * 3).fill(-1);
    for (let r = 0; r < nReg; r++) if (emit[r] && regColor[r] >= 0 && remap[regColor[r]] >= 0) { const q = palette[remap[regColor[r]]]; regRGB[r * 3] = q.r; regRGB[r * 3 + 1] = q.g; regRGB[r * 3 + 2] = q.b; }
    // What may move: outlines of straight-sided shapes (2), and any outline between two clearly
    // different colors (1). A boundary inside a soft gradient is where two tones of one surface
    // happen to be cut; no flat-color rendering explains it, so it stays where the fit put it.
    const movable = new Uint8Array(chains.length), box = new Map();
    const crisp = opt.renderContrast ?? 0.2, whole = opt.renderFit !== 'straight';
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!fits[i] || fits[i].arc || c.left < 0 || c.right < 0 || !emit[c.left] || !emit[c.right]) continue; // arcs were found, not fitted: they stay
      const pl = polyOf[c.left], pr = polyOf[c.right];
      if (pl || pr) movable[i] = 2;
      else if (whole) {
        const a = regColor[c.left], b2 = regColor[c.right];
        if (Math.hypot(centers[a * 3] - centers[b2 * 3], centers[a * 3 + 1] - centers[b2 * 3 + 1], centers[a * 3 + 2] - centers[b2 * 3 + 2]) >= crisp) movable[i] = 1;
      }
      for (const r of [pl === 1 ? c.left : -1, pr === 1 ? c.right : -1]) {
        if (r < 0) continue;
        let b = box.get(r);
        if (!b) { b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }; box.set(r, b); }
        for (let j = 0; j < c.pts.length; j += 2) { const x = c.pts[j], y = c.pts[j + 1]; if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x + 1; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y + 1; }
      }
    }
    const t0 = Date.now();
    // Passes: a point may travel one pixel per pass (so no single step can run away), and a pass is
    // only worth repeating while it still brings the rendering noticeably closer to the picture.
    const passes = Math.max(1, opt.renderPasses ?? 1), rf = { moved: 0, windows: 0, reverted: 0, before: 0, after: 0, passes: 0 };
    for (let pass = 0; pass < passes; pass++) {
      const one = refineByRendering(chains, fits, rings, hChain, hRev, regRGB, data, W, H, movable, [...box.values()], {
      sigmas: (opt.renderSigmas ?? [0.35, 0.5, 0.7, 0.9]).map((v) => v * s), steps: (opt.renderSteps ?? [0.33, 0.17, 0.08]).map((v) => v * s), sweeps: opt.renderSweeps ?? 3,
      maxMove: (opt.renderMaxMove ?? 1) * s, shortCurve: pass === 0 ? (opt.renderShortCurve ?? 9) * s : 0, mitre: pass === 0 ? (opt.renderMitre ?? 3.5) * s : 0, mitreSide: (opt.renderMitreSide ?? 4) * s, mitreLoss: opt.renderMitreLoss ?? 0.03, mitreLog: opt.mitreLog ? (q) => console.log('  ' + q.kind + ' at', (q.x / s).toFixed(1), (q.y / s).toFixed(1), 'length', (q.L / s).toFixed(2), 'pieces', q.pieces, 'loss', q.loss.toFixed(4), q.keep ? 'SHARPENED' : 'left') : null, bendGain: opt.renderBend ?? 0, bendStep: 0.17 * s, bendMin: (opt.renderBendMin ?? 0.25) * s, bendLog: opt.bendLog ? (q) => console.log('  bend at', (q.x / s).toFixed(1), (q.y / s).toFixed(1), 'length', (q.L / s).toFixed(1), 'handles', (q.b1 / s).toFixed(2), (q.b2 / s).toFixed(2), 'gain', q.gain.toFixed(4), q.keep ? 'CURVE' : 'straight') : null, curves: opt.renderCurves !== false, tile: whole ? Math.round((opt.renderTile ?? 80) * s) : 0, margin: Math.round((opt.renderMargin ?? 12) * s), tipTurn: pass === 0 ? (opt.renderTipTurn ?? 140) : 0, tipGap: (opt.renderTipGap ?? 0.5) * s, pinEnds: dockedEnds, pinLen: (opt.dockPin ?? 3) * s, swing: opt.renderSwing ?? 1.5,
      low: opt.renderLow !== false && img.low && W % img.low.width === 0 && H % img.low.height === 0 && W / img.low.width === H / img.low.height && W / img.low.width >= 2 ? { data: img.low.data, w: img.low.width, h: img.low.height, f: W / img.low.width } : null,
      lowWeight: opt.renderLowWeight ?? 1, lowSigmas: (opt.renderLowSigmas ?? [0.01, 0.25, 0.4, 0.6]).map((v) => v * s),
      log: opt.debug ? (m) => console.log('  renderFit', m) : null, onProgress: (f) => progress(passes > 1 ? `Fitting outlines to the pixels (pass ${pass + 1})` : 'Fitting outlines to the pixels', 0.86 + (0.06 * (pass + f)) / passes),
    });
      if (pass === 0) rf.before = one.before;
      rf.after = one.after; rf.moved += one.moved; rf.windows = one.windows; rf.reverted += one.reverted; rf.passes++;
      if (opt.debug) console.log('  renderFit pass', pass + 1, one.moved, 'moves, error', Math.round(one.before), '->', Math.round(one.after));
      if (!one.moved || one.before - one.after < (opt.renderPassGain ?? 0.005) * one.before) break;
    }
    if (opt.debug) console.log('renderFit', rf.passes, 'passes,', rf.moved, 'moves in', rf.windows, 'windows (' + rf.reverted + ' put back), error', Math.round(rf.before), '->', Math.round(rf.after), Date.now() - t0, 'ms');
  }

  // No wobble: a stretch that bends one way and then the other for no reason becomes one plain
  // curve or a straight line (see refine.js). Last, so that nothing moves the points again.
  if (fo.mode === 'bezier' && s >= 1.5 && opt.unwobble !== false) {
    const n = unwobble(fits, { tol: (opt.wobbleTol ?? 0.12) * s, straight: (opt.wobbleStraight ?? 0.1) * s, waver: (opt.wobbleWaver ?? 0.25) * s, minLine: (opt.wobbleMinLine ?? 4) * s, turn: 0.15 * s, smooth: opt.wobbleSmooth ?? 12, shortS: opt.wobbleShortS !== false, log: opt.wobbleLog ? (e) => console.log('  wobble at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), e.pieces, 'pieces ->', e.line ? 'line' : 'curve', 'off', (e.off / s).toFixed(2)) : null });
    if (opt.debug) console.log('wobbles removed', n);
  }

  // ruler-straight edges and crisp corners, by the pixel rule read the other way (see refine.js)
  if (fo.mode === 'bezier' && s >= 1.5 && opt.straightEdges === true) { const r = straightEdges(fits, (ci) => chains[ci].pts, { minLen: (opt.edgeMinLen ?? 4) * s, bow: (opt.tailBow ?? 0.1) * s, maxOff: (opt.edgeMaxOff ?? 0.3) * s, cornerLen: (opt.cornerLen ?? 3) * s, cornerOff: (opt.cornerOff ?? 0.5) * s, log: opt.edgeLog ? (e) => console.log('  curve at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'length', (e.len / s).toFixed(1), 'pixels within', (e.worst / s).toFixed(2), 'mean', (e.mid / s).toFixed(2), e.straight ? 'LINE' : '') : null }); if (opt.debug) console.log('straight edges', r[0], 'corners', r[1]); }
  // the same pixel rule once more, for straight pieces the wobble step has made since
  if (fo.mode === 'bezier' && s >= 1.5 && opt.curveTails !== false) { const n = curveTails(fits, (ci) => chains[ci].pts, { maxLen: (opt.tailLen ?? 20) * s, bow: (opt.tailBow ?? 0.1) * s, tol: 0.5 * s, base: 1.5 * s, log: opt.tailLog ? (e) => console.log('  straight piece (late) at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'length', (e.len / s).toFixed(1), 'pixels off the line by', (e.off / s).toFixed(2), e.turned ? 'CURVE' : 'stays straight') : null }); if (opt.debug) console.log('curve tails (late)', n); }
  // curve kinds read from the pixels: a piece whose pixels follow one circle is that arc
  if (fo.mode === 'bezier' && s >= 1.5 && opt.classify !== false) { const n = classifyCurves(fits, (ci) => chains[ci].pts, { tol: (opt.classTol ?? 0.18) * s, minSweep: opt.classSweep ?? 20, minLen: 3 * s, tanTol: opt.classTan ?? 8, log: opt.classLog ? (e) => console.log('  curve at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'radius', (e.R / s).toFixed(1), 'sweep', e.sweep.toFixed(0), 'pixels within', (e.worst / s).toFixed(2), e.arc ? 'ARC' : '') : null }); if (opt.debug) console.log('arcs from pixels', n); }
  // a curve that meets a straight piece a few degrees off its direction leaves it smoothly
  if (fo.mode === 'bezier' && s >= 1.5 && opt.lineJoints !== false) { const n = smoothLineJoints(fits, { maxTurn: opt.lineJointTurn ?? 15, maxShift: 0.3 * s }); if (opt.debug) console.log('line joints', n); }
  // A cubic that is really a one-sided curve with a single control point is written as that.
  if (fo.mode === 'bezier' && s >= 1.5 && opt.quadratics !== false) { const n = preferQuadratics(fits, { tol: (opt.quadTol ?? 0.12) * s }); if (opt.debug) console.log('quadratics', n); }

  // outlines never cross: a shape's point that ran over the outline it lies against ends at that outline
  if (fo.mode === 'bezier' && s >= 1.5 && opt.overruns !== false) { const n = trimOverruns(fits, { maxArc: (opt.overrunArc ?? 6) * s, minBy: (opt.overrunMin ?? 0.05) * s, maxBy: 1.5 * s, colors: (ci) => { const c = chains[ci]; return c && c.left >= 0 && c.right >= 0 ? [regColor[c.left], regColor[c.right]] : null; }, log: opt.overrunLog ? (e) => console.log('  overrun at', (e.x / s).toFixed(1), (e.y / s).toFixed(1), 'length', (e.len / s).toFixed(2), 'beyond the other outline by', (e.by / s).toFixed(2), '(the other bows', (e.otherBy / s).toFixed(2) + ')') : null }); if (opt.debug) console.log('overruns trimmed', n); }

  // Difference map (on request): where the finished drawing and the picture as given disagree.
  // The map is no part of the drawing, so `difference: 'later'` does not make the caller wait for it:
  // the result comes back with `differenceLater`, a function that makes the same map when called.
  let difference = null, differenceLater = null;
  if (opt.difference && fo.mode !== 'pixel' && img.low && W % img.low.width === 0 && H % img.low.height === 0 && W / img.low.width === H / img.low.height) {
    const regRGB2 = new Float32Array(nReg * 3).fill(-1);
    for (let r = 0; r < nReg; r++) if (emit[r] && regColor[r] >= 0 && remap[regColor[r]] >= 0) { const q = palette[remap[regColor[r]]]; regRGB2[r * 3] = q.r; regRGB2[r * 3 + 1] = q.g; regRGB2[r * 3 + 2] = q.b; }
    const make = () => differenceMap(chains, fits, rings, hChain, hRev, regRGB2, data, W, H, { data: img.low.data, w: img.low.width, h: img.low.height, f: W / img.low.width }, { sigmas: (opt.renderLowSigmas ?? [0.01, 0.25, 0.4, 0.6]).map((v) => v * s), tile: Math.round(80 * s), threshold: opt.differenceThreshold ?? 40 });
    if (opt.difference === 'later') differenceLater = make;
    else {
      progress('Comparing with the picture', 0.93);
      const t0 = Date.now();
      difference = make();
      if (opt.debug) console.log('difference map', difference.total, 'spots, rms', difference.rms.toFixed(2), Date.now() - t0, 'ms');
    }
  }

  // 6. shapes
  progress('Building shapes', 0.92);
  const inv = 1 / s;
  const shapes = [];
  const halfHole = new Uint8Array(chains.length * 2);
  let nodes = 0;
  for (let r = 0; r < nReg; r++) {
    if (!emit[r] || !rings[r]) continue;
    const out = [];
    let enclosed = 0;
    for (const ring of rings[r]) {
      const p = [], hh = [];
      let area2 = 0, open = false;
      for (let i = 0; i < ring.length; i++) {
        const h = ring[i], ci = hChain[h], rev = hRev[h];
        const f = fits[ci], ch = chains[ci];
        area2 += rev ? -sa[ci] : sa[ci];
        const other = rev ? ch.left : ch.right;
        if (other < 0 || !emit[other]) open = true;
        nodes += appendFit(p, f, rev, inv, i === 0, hh);
      }
      const hole = area2 > 0;
      if (!hole) enclosed += -area2 / 2;
      for (const h of ring) halfHole[hChain[h] * 2 + (hRev[h] ? 1 : 0)] = hole ? 1 : 0;
      out.push({ p, hole, open, h: hh });
    }
    shapes.push({ region: r, c: remap[regColor[r]], area: cc.area[r] * inv * inv, enclosed: enclosed * inv * inv, rings: out });
  }
  shapes.sort((a, b) => b.enclosed - a.enclosed);
  const shapeOf = new Int32Array(nReg).fill(-1);
  shapes.forEach((sh, i) => { shapeOf[sh.region] = i; delete sh.region; });

  // Shared boundaries between two visible shapes, used for seam-hiding strokes.
  const seams = [];
  for (let i = 0; i < chains.length; i++) {
    const c = chains[i];
    if (c.left < 0 || c.right < 0 || !emit[c.left] || !emit[c.right]) continue;
    const p = [];
    appendFit(p, fits[i], false, inv, true);
    const sa = shapeOf[c.left], sb = shapeOf[c.right];
    // stacked paint order: the earlier (larger) shape is filled solid through
    // its holes, so a seam on one of its hole rings is already covered
    const under = sa < sb ? halfHole[i * 2] : halfHole[i * 2 + 1];
    seams.push({ a: remap[regColor[c.left]], b: remap[regColor[c.right]], sa, sb, stacked: !under, p });
  }

  // optional: final per-pixel palette index (for measuring fidelity)
  let labelMap = null;
  if (opt.returnLabels) {
    labelMap = new Int16Array(N);
    for (let p = 0; p < N; p++) { const c = regColor[R[p]]; labelMap[p] = c < 0 ? -1 : remap[c]; }
  }

  progress('Done', 1);
  return {
    labelMap,
    difference,
    ...(differenceLater ? { differenceLater } : {}),
    width: img.origWidth || W,
    height: img.origHeight || H,
    palette,
    shapes,
    seams,
    stats: {
      colors: palette.length,
      shapes: shapes.length,
      nodes,
      chains: chains.length,
      dissolved,
      consolidated,
      merged,
      workW: W,
      workH: H,
      scale: s,
      curveMode: opt.curveMode,
      ms: Date.now() - t0,
    },
  };
}

/**
 * True color of each palette entry, read from the bitmap: the per-channel
 * median of the pixels it covers, using only interior pixels (all 4
 * neighbours share the label) so anti-aliased edges don't tint the result.
 * Falls back to every pixel of the color when it has almost no interior.
 */
function sampleColors(data, labels, W, H, k) {
  const hist = new Uint32Array(k * 3 * 256), all = new Uint32Array(k * 3 * 256);
  const nIn = new Uint32Array(k), nAll = new Uint32Array(k);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x, l = labels[p];
      if (l < 0) continue;
      const o = p * 4, b = l * 768;
      all[b + data[o]]++; all[b + 256 + data[o + 1]]++; all[b + 512 + data[o + 2]]++; nAll[l]++;
      if (x > 0 && x < W - 1 && y > 0 && y < H - 1 && labels[p - 1] === l && labels[p + 1] === l && labels[p - W] === l && labels[p + W] === l) {
        hist[b + data[o]]++; hist[b + 256 + data[o + 1]]++; hist[b + 512 + data[o + 2]]++; nIn[l]++;
      }
    }
  }
  const out = new Array(k).fill(null);
  for (let l = 0; l < k; l++) {
    const useIn = nIn[l] >= 8;
    const h = useIn ? hist : all, n = useIn ? nIn[l] : nAll[l];
    if (!n) continue;
    const rgb = [];
    for (let ch = 0; ch < 3; ch++) {
      const base = l * 768 + ch * 256;
      let acc = 0, v = 0;
      for (; v < 256; v++) { acc += h[base + v]; if (acc * 2 >= n) break; }
      rgb.push(v);
    }
    out[l] = rgb;
  }
  return out;
}

/** Append a fitted chain (optionally reversed) to a ring command array. Returns segments added. */
// The curve kinds a segment can be written as, beside the cubic every reader understands: a
// quadratic (one control point), an elliptical arc (an ellipse's quarter) or a circular arc (a
// snapped circle's piece, recognised from the cubic itself so that a piece moved since is not
// claimed). `hints`, when given, receives one entry per segment appended: null, ['Q', x, y] or
// ['A', rx, ry, rotation, sweep].
function hintOf(f, g, px, py, rev, inv) {
  if (g.t !== 1) return null;
  if (g.el) return ['A', g.el.rx * inv, g.el.ry * inv, g.el.rot, rev ? 1 - g.el.sweep : g.el.sweep];
  if (g.q) return ['Q', g.q[0] * inv, g.q[1] * inv];
  if (!f.arc) return null;
  const at = (t) => { const v = 1 - t; return [v * v * v * px + 3 * v * v * t * g.x1 + 3 * v * t * t * g.x2 + t * t * t * g.x, v * v * v * py + 3 * v * v * t * g.y1 + 3 * v * t * t * g.y2 + t * t * t * g.y]; };
  const [mx, my] = at(0.5), bx = mx - px, by = my - py, cx = g.x - px, cy = g.y - py, d = 2 * (bx * cy - by * cx);
  if (Math.abs(d) < 1e-9) return null;
  const ux = (cy * (bx * bx + by * by) - by * (cx * cx + cy * cy)) / d, uy = (bx * (cx * cx + cy * cy) - cx * (bx * bx + by * by)) / d, R = Math.hypot(ux, uy);
  if (!(R < 1e5)) return null;
  for (const t of [0.25, 0.75]) { const [x, y] = at(t); if (Math.abs(Math.hypot(x - px - ux, y - py - uy) - R) > 0.03) return null; }
  const sweep = d > 0 ? 1 : 0;
  return ['A', R * inv, R * inv, 0, rev ? 1 - sweep : sweep];
}

function appendFit(p, f, rev, inv, withStart, hints = null) {
  const segs = f.segs;
  if (!rev) {
    if (withStart) p.push(f.sx * inv, f.sy * inv);
    let px = f.sx, py = f.sy;
    for (const g of segs) {
      if (g.t === 0) p.push(0, g.x * inv, g.y * inv);
      else p.push(1, g.x1 * inv, g.y1 * inv, g.x2 * inv, g.y2 * inv, g.x * inv, g.y * inv);
      if (hints) hints.push(hintOf(f, g, px, py, false, inv));
      px = g.x; py = g.y;
    }
  } else {
    const n = segs.length;
    if (withStart) {
      const e = n ? segs[n - 1] : { x: f.sx, y: f.sy };
      p.push(e.x * inv, e.y * inv);
    }
    for (let i = n - 1; i >= 0; i--) {
      const g = segs[i];
      const px = i > 0 ? segs[i - 1].x : f.sx, py = i > 0 ? segs[i - 1].y : f.sy;
      if (g.t === 0) p.push(0, px * inv, py * inv);
      else p.push(1, g.x2 * inv, g.y2 * inv, g.x1 * inv, g.y1 * inv, px * inv, py * inv);
      if (hints) hints.push(hintOf(f, g, px, py, true, inv));
    }
  }
  return segs.length;
}
