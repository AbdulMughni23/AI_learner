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
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Write-Host 'Stopped old server'; Start-Sleep -Seconds 2 } }"
pause
