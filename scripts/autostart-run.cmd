@echo off
rem Started at logon by the Task Scheduler task "Athena daemon" (scripts\autostart.ps1), through scripts\autostart-hidden.vbs.
rem The same steps as start.cmd without the install, the build and the browser. Nothing is printed or saved from the console:
rem the daemon writes its own redacted log (LOG_FILE=1: DATA_DIR\logs\mira.log) and the one-time sign-in link, which only
rem goes to the console, is thrown away. You sign in with the app password.
setlocal
cd /d "%~dp0.."
set OPEN_BROWSER=0
set LOG_FILE=1
set tries=0
:run
call pnpm --filter @ai-assistant/daemon start >nul 2>&1
set code=%errorlevel%
rem A clean exit (0) ends it. Any other exit (a crash, a busy port) is retried: 3 more tries, 60 seconds apart, then it gives up.
rem (The Task Scheduler's restart-on-failure only covers a task that fails to launch, so the retry lives here.)
if "%code%"=="0" exit /b 0
set /a tries+=1
if %tries% geq 4 exit /b %code%
ping -n 61 127.0.0.1 >nul
goto run
