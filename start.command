#!/bin/bash
# Vector Evaluator: serves this folder and opens it in your browser, and starts Vexel (../vexel) if it isn't running.
# Ctrl+C (or close this window) stops both.
cd "$(dirname "$0")" || exit 1
PORT=8765
# the AI Assisted page uses two free tools on this computer; say so if one is missing (the app still runs)
command -v claude >/dev/null || [ -x "$HOME/.local/bin/claude" ] || echo "Note: Claude Code isn't installed, so the AI review won't run. Install: curl -fsSL https://claude.ai/install.sh | bash  then run  claude  once to sign in."
command -v tesseract >/dev/null || echo "Note: Tesseract isn't installed, so the text check won't run. Install: brew install tesseract"
(sleep 1 && open "http://localhost:$PORT/") &
exec python3 serve.py "$PORT"
