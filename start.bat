@echo off
rem Vector Evaluator: serves this folder and opens it in your browser, and starts Vexel (..\vexel) if it isn't running.
rem Ctrl+C (or close this window) stops both.
cd /d "%~dp0"
rem the AI Assisted page uses two free tools on this computer; say so if one is missing (the app still runs)
where claude >nul 2>nul || if exist "%USERPROFILE%\.local\bin\claude.exe" (call ) else echo Note: Claude Code isn't installed, so the AI review won't run. Install in PowerShell: irm https://claude.ai/install.ps1 ^| iex  then run  claude  once to sign in.
where tesseract >nul 2>nul || echo Note: Tesseract isn't installed, so the text check won't run. Install it from github.com/UB-Mannheim/tesseract/wiki and tick Add to PATH.
start "" http://localhost:8765/
python serve.py 8765
