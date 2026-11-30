#Requires -Version 5.1
<#
.SYNOPSIS
  Test of scripts/autostart.ps1 and its launchers. Registers NOTHING: it reads the -DryRun output and the files.

.DESCRIPTION
  Checks the task definition (user, trigger, run level, hidden, no password, restart, action path), the hidden launcher
  (no browser, no install or build, console thrown away, own log on), that every new script parses on the PowerShell that
  runs this file and is pure ASCII, and that status reads without changing anything. Prints PASS/FAIL lines and exits
  non-zero when a check fails.

  powershell -ExecutionPolicy Bypass -File scripts\test-autostart.ps1      (Windows PowerShell 5.1 or pwsh)
#>
Set-StrictMode -Version 2.0
# Windows only (Task Scheduler, WindowsIdentity, backslash paths): elsewhere this is a skip, not a failure.
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) { Write-Host 'SKIP  test-autostart.ps1 (not Windows)'; exit 0 }
$ErrorActionPreference = 'Stop'

$repo = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($PSScriptRoot, '..'))
$shell = (Get-Process -Id $PID).Path
$script:fails = 0
$script:passes = 0

function Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
  if ($Ok) { $script:passes++; Write-Host "PASS  $Name" -ForegroundColor Green }
  else { $script:fails++; Write-Host "FAIL  $Name $Detail" -ForegroundColor Red }
}

function Run-Auto([string[]]$ScriptArgs) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    $out = @(& $shell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'scripts\autostart.ps1') @ScriptArgs 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $prev }
  [pscustomobject]@{ Text = ($out -join "`n"); Code = $code }
}

$ps1s = @('scripts\autostart.ps1', 'scripts\test-autostart.ps1')
$allNew = $ps1s + @('autostart.cmd', 'scripts\autostart-run.cmd', 'scripts\autostart-hidden.vbs')

# --- every new file: pure ASCII (5.1 reads a BOM-less file as ANSI)
foreach ($f in $allNew) {
  $bytes = [System.IO.File]::ReadAllBytes((Join-Path $repo $f))
  $bad = @($bytes | Where-Object { $_ -gt 127 -or ($_ -lt 32 -and $_ -ne 10 -and $_ -ne 13 -and $_ -ne 9) }).Count
  Check "ascii: $f" ($bad -eq 0) "($bad bytes outside ASCII)"
}

# --- the PowerShell scripts parse (here: whatever runs this test), and 5.1 is asked too when it exists
foreach ($f in $ps1s) {
  $errs = $null; $tok = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $repo $f), [ref]$tok, [ref]$errs)
  Check "parses ($($PSVersionTable.PSVersion)): $f" ($errs.Count -eq 0) (($errs | ForEach-Object { $_.Message }) -join '; ')
  $text = [System.IO.File]::ReadAllText((Join-Path $repo $f))
  Check "no ??, ternary or && in $f" (-not ($text -match '\?\?|\s\?\s.+\s:\s|&&') -or $f -like '*test-autostart*')
  Check "no 3-part Join-Path in $f" (-not ($text -match 'Join-Path\s+\S+\s+\S+\s+\S+\s+\S+') -or $f -like '*test-autostart*')
}
$ps51 = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (($shell -ne $ps51) -and (Test-Path -LiteralPath $ps51)) {
  foreach ($f in $ps1s) {
    $cmd = '$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(''' + (Join-Path $repo $f) + ''',[ref]$t,[ref]$e);$e.Count'
    $r = (& $ps51 -NoProfile -Command $cmd 2>&1 | Out-String).Trim()
    Check "parses on Windows PowerShell 5.1: $f" ($r -eq '0') "($r)"
  }
}

# --- the task definition (dry run: registers nothing)
$dry = Run-Auto @('install', '-DryRun')
Check 'install -DryRun exits 0' ($dry.Code -eq 0) $dry.Text
$xml = $null
try { $xml = [xml]$dry.Text } catch { Check 'dry run prints well-formed XML' $false $_.Exception.Message }
if ($xml) {
  Check 'dry run prints well-formed XML' $true
  $ns = New-Object System.Xml.XmlNamespaceManager($xml.NameTable)
  $ns.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $q = { param($p) $n = $xml.SelectSingleNode($p, $ns); if ($n) { $n.InnerText } else { $null } }
  Check 'trigger is At logon' ($null -ne $xml.SelectSingleNode('//t:Triggers/t:LogonTrigger', $ns))
  Check 'only one trigger' ($xml.SelectNodes('//t:Triggers/*', $ns).Count -eq 1)
  Check 'trigger is for the current user only' ((& $q '//t:LogonTrigger/t:UserId') -eq $me)
  Check 'principal is the current user' ((& $q '//t:Principal/t:UserId') -eq $me)
  Check 'run level is least privileges' ((& $q '//t:Principal/t:RunLevel') -eq 'LeastPrivilege')
  Check 'interactive token (no stored password)' ((& $q '//t:Principal/t:LogonType') -eq 'InteractiveToken')
  Check 'no password element anywhere' (-not ($dry.Text -match '(?i)password|S4U'))
  Check 'task is hidden' ((& $q '//t:Settings/t:Hidden') -eq 'true')
  Check 'restart on failure, 3 times' ((& $q '//t:RestartOnFailure/t:Count') -eq '3')
  Check 'no execution time limit' ((& $q '//t:Settings/t:ExecutionTimeLimit') -eq 'PT0S')
  Check 'one action' ($xml.SelectNodes('//t:Actions/t:Exec', $ns).Count -eq 1)
  Check 'action is wscript.exe (no console window)' ((& $q '//t:Exec/t:Command') -eq 'wscript.exe')
  $vbsPath = Join-Path $repo 'scripts\autostart-hidden.vbs'
  $argText = & $q '//t:Exec/t:Arguments'
  Check 'action runs this clone''s hidden launcher' ($argText -like ('*"' + $vbsPath + '"*')) $argText
  Check 'action launcher exists' (Test-Path -LiteralPath $vbsPath)
  Check 'working directory is the repo root' ((& $q '//t:Exec/t:WorkingDirectory') -eq $repo)
}

# --- the launchers
$run = [System.IO.File]::ReadAllText((Join-Path $repo 'scripts\autostart-run.cmd'))
$vbsText = [System.IO.File]::ReadAllText((Join-Path $repo 'scripts\autostart-hidden.vbs'))
Check 'launcher: no browser' ($run -match '(?m)^set OPEN_BROWSER=0\s*$')
Check 'launcher: own log file on' ($run -match '(?m)^set LOG_FILE=1\s*$')
Check 'launcher: daemon start line throws the console away' ($run -match '(?m)^call pnpm --filter @ai-assistant/daemon start >nul 2>&1\s*$')
Check 'launcher: no install, build or other redirect' (-not ($run -match 'pnpm install|web build|check-native') -and -not ((($run -replace '>nul 2>&1', '') -replace '>nul', '') -match '>'))
Check 'launcher: bounded retry loop (4 tries, stops on exit 0, delay between)' ($run -match '(?m)^if "%code%"=="0" exit /b 0\s*$' -and $run -match '(?m)^if %tries% geq 4 exit /b %code%\s*$' -and $run -match '(?m)^ping -n 61 127\.0\.0\.1 >nul\s*$' -and $run -match '(?m)^goto run\s*$')
Check 'hidden launcher: window style 0, waits for the exit code' ($vbsText -match ', 0, True\)' -and $vbsText -match 'WScript\.Quit')

# --- status reads only (a free port, so it never touches a real daemon)
$old = $env:DAEMON_PORT
$env:DAEMON_PORT = '1'
try { $st = Run-Auto @('status') } finally { if ($null -eq $old) { Remove-Item Env:DAEMON_PORT } else { $env:DAEMON_PORT = $old } }
Check 'status exits 0' ($st.Code -eq 0) $st.Text
Check 'status says whether the task exists' ($st.Text -match "Task 'Athena daemon': (registered|not registered)")
Check 'status says the daemon does not answer on a free port' ($st.Text -match 'Daemon: does not answer')
Check 'status names the environment variables, not their values' ($st.Text -match 'Environment ATLAS_HOME: (set|not set)' -and $st.Text -match 'Environment VOICE_TTS_URL: ')

$un = Run-Auto @('uninstall', '-DryRun')
Check 'uninstall -DryRun names only the one task' ($un.Code -eq 0 -and $un.Text -match "Would remove the task 'Athena daemon' \(only that task\)")

Write-Host ''
Write-Host "$script:passes passed, $script:fails failed"
if ($script:fails -gt 0) { exit 1 }
exit 0
