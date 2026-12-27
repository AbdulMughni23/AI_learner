@echo off
cd /d "%~dp0"

if not exist study-service\.venv\Scripts\python.exe (
 echo The Python environment is missing: study-service\.venv
 pause
 exit /b 1
)

echo Stopping any old servers...
powershell -NoProfile -Command "foreach ($port in 3001,8001) { Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -in 'node','python') { Stop-Process -Id $p.Id -Force; Write-Host ('Stopped old ' + $p.ProcessName + ' on port ' + $port) } } }; Start-Sleep -Seconds 2"

study-service\.venv\Scripts\python study-service\preflight.py
if errorlevel 1 (
 echo.
 echo Fix the problems above, then run this again.
 pause
 exit /b 1
)

echo.
echo Starting the study service...
start "Study service" /D study-service cmd /k ".venv\Scripts\python -m uvicorn main:app --host 127.0.0.1 --port 8001"
powershell -NoProfile -Command "for ($i = 0; $i -lt 60; $i++) { try { Invoke-RestMethod http://127.0.0.1:8001/health -TimeoutSec 2 | Out-Null; Write-Host 'Study service is up'; exit 0 } catch { Start-Sleep -Seconds 1 } }; Write-Host 'Study service did not start - check its window'; exit 1"
if errorlevel 1 (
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
echo Starting the web app...
call npm start
pause