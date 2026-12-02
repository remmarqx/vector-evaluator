# Vector Evaluator

Import one image and see what each vectorizer makes of it, side by side on one page:
the original, then each vectorizer's result with the background **removed** and with it **preserved**.

| Vectorizer | Status |
|---|---|
| Apex DTP | working: `vendor/apex/` |
| Vexel v4-r1 | placeholder |
| Vexel v5 | placeholder |

## Run it

Mac: double-click `start.command` (the first time: right-click > Open). It opens http://localhost:8765/.
Or in Terminal, in this folder: `python3 -m http.server 8765`, then open that address.

Needs only Python 3 (for the local web server) and a browser. Use Chrome: Apex's customers use it, and image
decoding and resizing differ a little between browsers, which changes the traced shapes.

## Apex DTP

`vendor/apex/vectorize.js` and `vendor/apex/eraser.js` are Apex's own files, copied unchanged; the commit is in
`vendor/apex/SOURCE.txt`. Apex doesn't need to be running.

`app.js` calls them the way Apex's Builder does for a customer's PNG / JPG upload (`colors: "auto"`):

- **Background removed:** the image drawn at Apex's working size (700-2000 px on its long side); the eraser's
  automatic guess (the border's color, flooded in from the edges) accepted as is, then traced with that mask.
  An image with no background to guess (a transparent PNG) is traced as it is, as the Builder does.
- **Background preserved:** traced with no eraser, so the background is traced as one of the colors.

Not covered: a customer's hand edits in the eraser or the color slider, and SVG / PDF uploads (Apex reads their
own shapes instead of tracing a picture).
