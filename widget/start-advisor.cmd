@echo off
setlocal EnableExtensions DisableDelayedExpansion
if not exist "%~dp0standalone.mjs" goto missing
for %%I in (node.exe) do set "ADVISOR_NODE=%%~$PATH:I"
if not defined ADVISOR_NODE goto node
"%ADVISOR_NODE%" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22 || (a===22 && b>=16) ? 0 : 1)"
if errorlevel 1 goto node
"%ADVISOR_NODE%" "%~dp0standalone.mjs"
if errorlevel 1 goto failed
exit /b 0

:node
echo Advisor requires x64 Node.js 22.16 or newer on PATH. Install Node.js and try again.
goto failed
:missing
echo Missing standalone.mjs. Restore the complete Advisor package and try again.
:failed
pause
exit /b 1
