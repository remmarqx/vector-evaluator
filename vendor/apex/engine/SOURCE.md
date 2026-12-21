# The new engine (vendored)

A copy of `src/engine/*.js` from the Vectorizer project, unchanged, and its default settings (`../presets.js`, from
its `src/api/job.mjs`: the Auto preset, and the Pixel art preset for small pictures with few colors, as in the
`PRESETS` of its `src/app.js`). Run in a module Web Worker by `../engine-worker.js`; its result is mapped onto
`DTP.Vectorize.trace`'s shape by `../engine-adapter.js`. Do not edit these files here: change the Vectorizer, then
copy everything again in one step (Windows or Mac):

```bash
node packages/vectorize/sync_engine.mjs
```

(It looks for the Vectorizer folder next to the APEX folder; give its path otherwise.)

- Copied: 2026-12-07, from Vectorizer `package.json` version 0.1.0. That folder is not a Git repository, so
  there is no commit to name: the files are identified by their SHA-256 below.

```
fbc3700e23dadfd542e9c13caf4a95287ce81717e9cd3ef954e133930412a3cd  color.js
12de320addcc9e4f613453e7a11dee210470e25ec9ce206ae93242897ee29e5a  edges.js
5ff6d41ed6af3a12d69e71e2deb3fed0ced1f531406db1be26988352769910c0  field.js
b89a9497116ccd38cba2b78235f52d9a34d39dfdd5a4a02645815c84deb47c5c  fit.js
7fa2a8d7f91d0590151005017f32b6c4497dda6d5854c2bf401cd5c7327760bb  index.js
ed0df924e1d7747cb49a2d0c0d5082e58786e9afa265894f733b73e4c570d382  quantize.js
8f7720314f2ce1f000cbc8da50df3b99982342240e172341f3384b635f70013f  refine.js
1737e0498d09a8f6667b4e192b80fd27fd940f678fae254cc707723e477193bd  regions.js
e84da321f3f6bdac7fdde82dfe6cf028f7a82662cb1109b3ca7fbcbdba3a816b  resample.js
3b69e71766af4631a5a495b0acf5ac8d885d0443c96bb3533ad08f2b834bbae8  trace.js
50f78dc09794351651d26ff122fc748cec0f61d240622e4734f01d0cdd4e332b  (src/api/job.mjs: the presets)
```
