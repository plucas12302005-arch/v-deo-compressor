@echo off
title CompactaMP4 - Compressor de Videos MP4
cd /d "%~dp0"

echo.
echo Iniciando CompactaMP4...
echo Abrindo http://127.0.0.1:3456 no navegador em instantes...
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:3456"
node server.js
pause
