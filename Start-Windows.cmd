@echo off
cd /d "%~dp0"
node -e "process.exit(Number(process.versions.node.split('.')[0])>=24?0:1)"
if errorlevel 1 (
 echo Please install Node.js 24 or newer, then run this file again.
 pause
 exit /b 1
)
if not exist node_modules\.package-lock.json (
 call npm ci --omit=dev --no-audit --no-fund
 if errorlevel 1 (
  pause
  exit /b 1
 )
)
call npm start
pause
