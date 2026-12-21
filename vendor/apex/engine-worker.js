/* The new engine in a module Web Worker (started by DTP.Vectorize.traceAsync in vectorize.js, one per trace and
 * ended after it, so its working memory - up to about 1 GB - is given back at once).
 *   in:  { image: { data, width, height }, opts }   (see engine-adapter.js)
 *   out: { type: "progress", f, stage } ... then { type: "result", layers, stats } | { type: "error", message }
 */
import { runEngine } from "./engine-adapter.js";

self.onmessage = (e) => {
  const { image, opts } = e.data;
  try {
    const out = runEngine(image, opts, (f, stage) => self.postMessage({ type: "progress", f, stage }));
    self.postMessage({ type: "result", ...out });
  } catch (err) {
    self.postMessage({ type: "error", message: String((err && err.message) || err) });
  }
};
