// The new engine's settings, as the Vectorizer uses them when it isn't told otherwise. WRITTEN BY sync_engine.mjs
// from the Vectorizer's src/api/job.mjs (which mirrors PRESETS in its src/app.js: Auto, and Pixel art for small
// pictures with few colors). Don't edit here: change the Vectorizer and run sync_engine.mjs again.
// Vectorizer 0.1.0, copied 2026-12-07.

/** which engine this is: in DTP.Vectorize.versions.new and every result's stats */
export const VERSION = {"engine":"vectorizer","version":"0.1.0","copied":"2026-12-07"};

export const AUTO = { engine: {}, upscale: 3, denoise: true };
export const PIXEL = { engine: { maxColors: 64, mergeThreshold: 0.005, minArea: 0, tolerance: 0.5, cornerAngle: 50, curveMode: 'pixel', antialias: false }, upscale: 1, denoise: false };
/** the working image is kept within this many pixels (about 1 GB of working memory), as in the Vectorizer */
export const BUDGET = 18e6;

/** Small and with few colors: pixel art, traced along its pixel edges (as the app decides it). */
export function looksLikePixelArt({ data, width, height }) {
  if (Math.max(width, height) > 160) return false;
  const seen = new Set();
  for (let i = 0; i < data.length; i += 4) {
    seen.add(data[i + 3] < 128 ? -1 : (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    if (seen.size > 48) return false;
  }
  return true;
}
