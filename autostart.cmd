@echo off
rem Start the daemon at Windows logon (opt-in, this user only; docs\PC-BRINGUP.md, "Autostart").
rem   autostart.cmd install      register the task "Athena daemon"
rem   autostart.cmd status       is the task there, does the daemon answer
rem   autostart.cmd uninstall    remove that task and nothing else
rem   autostart.cmd install -DryRun   only print the task definition
setlocal
cd /d "%~dp0"
if "%~1"=="" (set "act=status") else (set "act=%~1")
shift
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\autostart.ps1" %act% %1 %2 %3 %4
set code=%errorlevel%
echo.
if "%code%"=="0" (echo Done.) else (echo Finished with exit code %code%.)
pause
exit /b %code%
