@echo off
rem Vector Evaluator: serves this folder and opens it in your browser. Ctrl+C (or close this window) stops it.
cd /d "%~dp0"
start "" http://localhost:8765/
python serve.py 8765
