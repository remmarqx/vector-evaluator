---
description: Check that the evaluator uses the latest Vector Metrics from the Vector Eval session, and update it if not
---

Check whether the Vector Metrics doc (made in the Vector Eval session) has changed since the Evaluator App last took it.

The app's version: the `// Vector Metrics rev: N` line at the top of `vm.js`, and `docs/vector-metrics.txt`, that
revision's text. The doc: https://claude.ai/artifact/PYiAmvPHN5qh4g7kNuPHCH

1. Read the doc with the claude.ai docs connector's `read` tool: the project `PYiAmvPHN5qh4g7kNuPHCH`, then its tab, then
   the tab's content node. The result is large and is saved to a file; if it comes back inline, write it to a file in
   the scratchpad first. If the connector isn't available or the read fails, stop and say so: don't guess.
2. Turn it into text: `python3 scripts/doc_text.py <that file> <scratchpad>/vector-metrics.txt` (Windows: `python`). It
   prints the doc's revision.
3. Compare: `diff docs/vector-metrics.txt <scratchpad>/vector-metrics.txt` (Windows: `fc`).
   - **No difference:** change nothing. Tell me in one line that the Evaluator App uses the latest Vector Metrics, with
     the revision (if only the revision number moved, say that too).
   - **Different:** read the whole new text, list what changed in plain words (metrics, thresholds, weights, pass rule,
     hard fails; say which changes don't affect the app, such as wording or Vexel-only sections), then update the app:
     - `vm.js`: the measurements and scores, and the `rev` line; `app.js` if what the Vector Metrics tab shows changes.
     - Keep the app's own approximations (its `shortcut:` comments) unless the doc's change makes them wrong; say which.
     - Copy the new text over `docs/vector-metrics.txt`, and update the Vector Metrics section of `README.md`.
     - Check it: start the app (`/run-app`), import a few images from `test_sets/input` (or `git show develop:test_sets/input/<name>`
       if that folder is missing), switch to the Vector Metrics tab, and confirm no console errors and sensible scores.
       Don't spend Vectorizer.AI credits for this: mock `/api/vectorizer-ai` in a headless check, or say it wasn't checked.
     - Don't commit. Tell me what changed in the doc, what changed in the app, and what you couldn't check.
