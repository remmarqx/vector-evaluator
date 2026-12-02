#!/bin/bash
# Vector Evaluator: serves this folder and opens it in your browser. Ctrl+C (or close this window) stops it.
cd "$(dirname "$0")" || exit 1
PORT=8765
(sleep 1 && open "http://localhost:$PORT/") &
exec python3 -m http.server "$PORT" --bind 127.0.0.1
