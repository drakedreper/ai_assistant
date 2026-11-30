@echo off
rem Started at logon by the Task Scheduler task "Athena daemon" (scripts\autostart.ps1), through scripts\autostart-hidden.vbs.
rem The same steps as start.cmd without the install, the build and the browser. Nothing is printed or saved from the console:
rem the daemon writes its own redacted log (LOG_FILE=1: DATA_DIR\logs\mira.log) and the one-time sign-in link, which only
rem goes to the console, is thrown away. You sign in with the app password.
setlocal
cd /d "%~dp0.."
set OPEN_BROWSER=0
set LOG_FILE=1
call pnpm --filter @ai-assistant/daemon start >nul 2>&1
exit /b %errorlevel%
