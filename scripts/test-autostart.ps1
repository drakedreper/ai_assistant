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

$ps1s = @('scripts\autostart.ps1', 'scripts\autostart-lib.ps1', 'scripts\test-autostart.ps1')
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
  $wsFull = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
  Check 'action is wscript.exe by its full path (no console window, never one in the repo)' ((& $q '//t:Exec/t:Command') -eq $wsFull) (& $q '//t:Exec/t:Command')
  $vbsPath = Join-Path $repo 'scripts\autostart-hidden.vbs'
  $argText = & $q '//t:Exec/t:Arguments'
  Check 'action runs this clone''s hidden launcher' ($argText -like ('*"' + $vbsPath + '"*')) $argText
  $m = [regex]::Match([string]$argText, '"[^"]+"\s+"([^"]+)"\s*$')
  $pn = $null; if ($m.Success) { $pn = $m.Groups[1].Value }
  . (Join-Path $repo 'scripts\autostart-lib.ps1')
  Check 'action passes pnpm as a full .cmd/.exe path outside the repo' ($pn -and ($null -eq (Test-LauncherPath $pn $repo)) -and (Test-Path -LiteralPath $pn)) $argText
  Check 'action launcher exists' (Test-Path -LiteralPath $vbsPath)
  Check 'working directory is the repo root' ((& $q '//t:Exec/t:WorkingDirectory') -eq $repo)
}

# --- the launchers
$run = [System.IO.File]::ReadAllText((Join-Path $repo 'scripts\autostart-run.cmd'))
$vbsText = [System.IO.File]::ReadAllText((Join-Path $repo 'scripts\autostart-hidden.vbs'))
Check 'launcher: no browser' ($run -match '(?m)^set OPEN_BROWSER=0\s*$')
Check 'launcher: own log file on' ($run -match '(?m)^set LOG_FILE=1\s*$')
Check 'launcher: calls pnpm by the full path it is given, console thrown away' ($run -match '(?m)^call "%~1" --filter @ai-assistant/daemon start >nul 2>&1\s*$')
Check 'launcher: never a bare pnpm (a pnpm.cmd in the repo root would win)' (-not ($run -match '(?im)^\s*(call\s+)?pnpm\b'))
Check 'launcher: refuses to run without the pnpm path' ($run -match '(?m)^if "%~1"=="" exit /b 2\s*$')
$ndIdx = $run.IndexOf('set NoDefaultCurrentDirectoryInExePath=1')
Check 'launcher: no program from the current folder, set before cd and any program' (($ndIdx -ge 0) -and ($ndIdx -lt $run.IndexOf('cd /d')) -and ($ndIdx -lt $run.IndexOf('call ')) -and ($ndIdx -lt $run.IndexOf('ping ')))
Check 'launcher: no install, build or other redirect' (-not ($run -match 'pnpm install|web build|check-native') -and -not ((($run -replace '>nul 2>&1', '') -replace '>nul', '') -match '>'))
Check 'launcher: bounded retry loop (4 tries, stops on exit 0, delay between)' ($run -match '(?m)^if "%code%"=="0" exit /b 0\s*$' -and $run -match '(?m)^if %tries% geq 4 exit /b %code%\s*$' -and $run -match '(?m)^ping -n 61 127\.0\.0\.1 >nul\s*$' -and $run -match '(?m)^goto run\s*$')
Check 'hidden launcher: window style 0, waits for the exit code' ($vbsText -match ', 0, True\)' -and $vbsText -match 'WScript\.Quit')
Check 'hidden launcher: cmd.exe by its full path, pnpm passed on' ($vbsText -match '\\System32\\cmd\.exe"' -and $vbsText -match 'WScript\.Arguments\(0\)' -and -not ($vbsText -match 'sh\.Run\("cmd\.exe'))

# --- the real launcher chain (wscript -> .vbs -> .cmd) with a FAKE pnpm in a temp folder: no task, no daemon, no port.
# The fake exits 0, so the launcher makes exactly one call and never reaches its retry wait.
$wsExe = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$vbsPath = Join-Path $repo 'scripts\autostart-hidden.vbs'
$fakeDir = Join-Path ([System.IO.Path]::GetTempPath()) ('athena autostart test ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fakeDir | Out-Null
try {
  $fake = Join-Path $fakeDir 'pnpm.cmd'
  $outFile = Join-Path $fakeDir 'out.txt'
  $fakeText = "@echo off`r`n> `"%~dp0out.txt`" echo args=%*`r`n>> `"%~dp0out.txt`" echo cwd=%CD%`r`n>> `"%~dp0out.txt`" echo nodefault=%NoDefaultCurrentDirectoryInExePath%`r`n>> `"%~dp0out.txt`" echo env=%OPEN_BROWSER%,%LOG_FILE%`r`nexit /b 0`r`n"
  [System.IO.File]::WriteAllText($fake, $fakeText, (New-Object System.Text.ASCIIEncoding))
  $p = Start-Process -FilePath $wsExe -ArgumentList @('//B', '//Nologo', ('"' + $vbsPath + '"'), ('"' + $fake + '"')) -WorkingDirectory $repo -Wait -PassThru
  $got = ''
  if (Test-Path -LiteralPath $outFile) { $got = [System.IO.File]::ReadAllText($outFile) }
  Check 'chain: exit code 0 comes back through wscript' ($p.ExitCode -eq 0) ('(exit ' + $p.ExitCode + ')')
  Check 'chain: the given pnpm is called with the daemon start' ($got -match '(?m)^args=--filter @ai-assistant/daemon start\s*$') $got
  Check 'chain: run in the repo root' ($got -match ('(?m)^cwd=' + [regex]::Escape($repo.TrimEnd('\')) + '\s*$')) $got
  Check 'chain: no program search in the current folder, no browser, own log' (($got -match '(?m)^nodefault=1\s*$') -and ($got -match '(?m)^env=0,1\s*$')) $got
  $p2 = Start-Process -FilePath $wsExe -ArgumentList @('//B', '//Nologo', ('"' + $vbsPath + '"')) -WorkingDirectory $repo -Wait -PassThru
  Check 'chain: without a pnpm path it stops (exit 2) and calls nothing' ($p2.ExitCode -eq 2) ('(exit ' + $p2.ExitCode + ')')
} finally {
  Remove-Item -LiteralPath $fakeDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- pure functions (fake ACL rules and fake task actions: no ACL, no task is read or changed)
. (Join-Path $repo 'scripts\autostart-lib.ps1')
$me = 'S-1-5-21-1-2-3-1001'
$allowed = @($TrustedSids) + @($me)
function New-Rule([string]$Sid, [int64]$Rights, [bool]$Allow = $true) { [pscustomobject]@{ Sid = $Sid; Name = $Sid; Allow = $Allow; Rights = $Rights } }
$profileLike = @((New-Rule 'S-1-5-18' 0x1F01FF), (New-Rule 'S-1-5-32-544' 0x1F01FF), (New-Rule $me 0x1F01FF), (New-Rule 'S-1-5-32-545' 0x1200A9), (New-Rule 'S-1-5-32-545' -1610612736), (New-Rule 'S-1-3-0' 268435456))
Check 'acl: owner + SYSTEM + Administrators + read-only Users passes' (@(Find-AclProblems 'X' $me 'me' $profileLike $allowed).Count -eq 0)
$cases = @(
  @('Authenticated Users Modify (the D:\ default)', (New-Rule 'S-1-5-11' 0x1301BF)),
  @('Authenticated Users GENERIC_WRITE (inherit-only form)', (New-Rule 'S-1-5-11' -536805376)),
  @('Users FullControl', (New-Rule 'S-1-5-32-545' 0x1F01FF)),
  @('Everyone Write', (New-Rule 'S-1-1-0' 0x116)),
  @('INTERACTIVE WriteData', (New-Rule 'S-1-5-4' 0x2)),
  @('another user AppendData', (New-Rule 'S-1-5-21-1-2-3-1002' 0x4)),
  @('another user ChangePermissions', (New-Rule 'S-1-5-21-1-2-3-1002' 0x40000)),
  @('another user TakeOwnership', (New-Rule 'S-1-5-21-1-2-3-1002' 0x80000)),
  @('another user GENERIC_ALL', (New-Rule 'S-1-5-21-1-2-3-1002' 268435456))
)
foreach ($c in $cases) {
  $r = @(Find-AclProblems 'X' $me 'me' (@($profileLike) + @($c[1])) $allowed)
  Check ('acl: fails on ' + $c[0]) (($r.Count -eq 1) -and ($r[0] -match [regex]::Escape($c[1].Sid))) ($r -join '; ')
}
Check 'acl: a negative (generic) rights value is shown as 32 bits' ((@(Find-AclProblems 'X' $me 'me' @(New-Rule 'S-1-5-11' -536805376) $allowed) -join '').Contains('rights 0xE0010000'))
Check 'acl: a Deny rule is not a problem' (@(Find-AclProblems 'X' $me 'me' (@($profileLike) + @(New-Rule 'S-1-1-0' 0x1F01FF $false)) $allowed).Count -eq 0)
Check 'acl: owned by another account fails' (@(Find-AclProblems 'X' 'S-1-5-21-1-2-3-1002' 'other' $profileLike $allowed).Count -eq 1)
Check 'acl (read only): System32\wscript.exe passes' (@(Get-PathProblems (Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe') $allowed).Count -eq 0)
Check 'acl (read only): ProgramData (Users may create files) fails' (@(Get-PathProblems $env:ProgramData $allowed).Count -gt 0)
$hint = (Get-AclFixHint 'D:\Some Repo') -join "`n"
Check 'acl hint: icacls for this folder, removes Authenticated Users, Users, Everyone, INTERACTIVE; names migrate.cmd' ($hint.Contains('icacls "D:\Some Repo" /inheritance:d') -and $hint.Contains('icacls "D:\Some Repo" /remove:g *S-1-5-11 *S-1-5-32-545 *S-1-1-0 *S-1-5-4') -and $hint.Contains('migrate.cmd'))

Check 'pnpm path: outside the repo is fine' ($null -eq (Test-LauncherPath 'C:\Users\me\AppData\Roaming\npm\pnpm.cmd' 'D:\Athena 12'))
Check 'pnpm path: a folder that only starts like the repo is fine' ($null -eq (Test-LauncherPath 'D:\Athena 12x\pnpm.cmd' 'D:\Athena 12'))
Check 'pnpm path: pnpm.cmd in the repo root is refused' ($null -ne (Test-LauncherPath 'D:\Athena 12\pnpm.cmd' 'D:\Athena 12'))
Check 'pnpm path: inside the repo in another case is refused' ($null -ne (Test-LauncherPath 'd:\athena 12\node_modules\.bin\pnpm.exe' 'D:\Athena 12\'))
Check 'pnpm path: a .. path that lands in the repo is refused' ($null -ne (Test-LauncherPath 'D:\Other\..\Athena 12\pnpm.cmd' 'D:\Athena 12'))
Check 'pnpm path: relative, UNC, .ps1 and missing are refused' (($null -ne (Test-LauncherPath 'pnpm.cmd' 'D:\R')) -and ($null -ne (Test-LauncherPath '\\host\share\pnpm.cmd' 'D:\R')) -and ($null -ne (Test-LauncherPath 'C:\npm\pnpm.ps1' 'D:\R')) -and ($null -ne (Test-LauncherPath '' 'D:\R')))

$myVbs = 'D:\Athena 12\scripts\autostart-hidden.vbs'
$ours = @([pscustomobject]@{ Execute = 'C:\Windows\System32\wscript.exe'; Arguments = '//B //Nologo "D:\Athena 12\scripts\autostart-hidden.vbs" "C:\npm\pnpm.cmd"' })
$theirs = @([pscustomobject]@{ Execute = 'wscript.exe'; Arguments = '//B //Nologo "C:\Users\me\Mira\ai_assistant\scripts\autostart-hidden.vbs"' })
Check 'task match: this clone''s launcher is ours' (Test-TaskPointsHere $ours $myVbs)
Check 'task match: same path in another case is ours' (Test-TaskPointsHere $ours $myVbs.ToLowerInvariant())
Check 'task match: another clone''s launcher is not ours' (-not (Test-TaskPointsHere $theirs $myVbs))
Check 'task match: a longer path that starts with ours is not ours' (-not (Test-TaskPointsHere @([pscustomobject]@{ Execute = 'x'; Arguments = '"D:\Athena 12\scripts\autostart-hidden.vbs.evil"' }) $myVbs))
Check 'task match: no actions is not ours' (-not (Test-TaskPointsHere @() $myVbs))
Check 'foreign task: none, or ours, gives no refusal' (($null -eq (Get-ForeignTaskMessage $null $myVbs)) -and ($null -eq (Get-ForeignTaskMessage ([pscustomobject]@{ Actions = $ours }) $myVbs)))
$fm = Get-ForeignTaskMessage ([pscustomobject]@{ Actions = $theirs }) $myVbs
Check 'foreign task: another clone''s task is refused, naming what it runs' (($null -ne $fm) -and $fm.Contains('C:\Users\me\Mira\ai_assistant\scripts\autostart-hidden.vbs') -and $fm.Contains($myVbs)) ([string]$fm)
Check 'task match: the refusal names what it runs' ((Format-TaskActions $theirs).Contains('C:\Users\me\Mira\ai_assistant\scripts\autostart-hidden.vbs'))
$auto = [System.IO.File]::ReadAllText((Join-Path $repo 'scripts\autostart.ps1'))
$taskCalls = @([regex]::Matches($auto, '(Get|Register|Unregister)-ScheduledTask(Info)?\s[^\r\n]*'))
Check 'every task cmdlet names -TaskPath (no name-only match)' (($taskCalls.Count -ge 4) -and (@($taskCalls | Where-Object { $_.Value -notmatch '-TaskPath \$TaskPath' }).Count -eq 0)) (($taskCalls | ForEach-Object { $_.Value }) -join ' | ')
# The real install and uninstall are never run here (they would change a real task), so their wiring is read from the
# source: each refusal is computed and ends in exit 1 before the one call that changes something.
function Get-Block([string]$Text, [string]$From, [string]$To) {
  $i = $Text.IndexOf($From); $j = $Text.IndexOf($To)
  if (($i -lt 0) -or ($j -le $i)) { return '' }
  return $Text.Substring($i, $j - $i)
}
function Test-Before([string]$Block, [string[]]$First, [string]$Then) {
  $t = $Block.IndexOf($Then)
  if ($t -lt 0) { return $false }
  foreach ($f in $First) { $k = $Block.IndexOf($f); if (($k -lt 0) -or ($k -gt $t)) { return $false } }
  return $true
}
$installBlock = Get-Block $auto "  'install' {" "  'uninstall' {"
$uninstallBlock = Get-Block $auto "  'uninstall' {" "  'status' {"
Check 'install refuses on a bad pnpm path before anything else' (Test-Before $installBlock @('$why = Test-LauncherPath $pnpm $repo', "if (`$why) { Write-Output ('Refused: ' + `$why); exit 1 }") 'Get-TaskXml')
Check 'install refuses on a failed folder check before registering' (Test-Before $installBlock @('$problems = @(Get-FolderProblems $pnpm)', 'if ($problems.Count -gt 0) {', 'exit 1') 'Register-ScheduledTask')
Check 'install refuses to replace another clone''s task before registering' (Test-Before $installBlock @('$foreign = Get-ForeignTaskMessage (Get-TaskOrNull) $vbs', "if (`$foreign) { Write-Output ('Refused: ' + `$foreign); exit 1 }") 'Register-ScheduledTask')
Check 'uninstall refuses to remove another clone''s task before removing' (Test-Before $uninstallBlock @('$t = Get-TaskOrNull', '$foreign = Get-ForeignTaskMessage $t $vbs', "if (`$foreign) { Write-Output ('Refused: ' + `$foreign); exit 1 }") 'Unregister-ScheduledTask')
Check 'no override flag on install' (-not ($auto -match '\[switch\]\$(Force|Override|SkipAclCheck|NoCheck)'))

# --- status reads only (a free port, so it never touches a real daemon)
$old = $env:DAEMON_PORT
$env:DAEMON_PORT = '1'
try { $st = Run-Auto @('status') } finally { if ($null -eq $old) { Remove-Item Env:DAEMON_PORT } else { $env:DAEMON_PORT = $old } }
Check 'status exits 0' ($st.Code -eq 0) $st.Text
Check 'status says whether the task exists' ($st.Text -match "Task 'Athena daemon': (registered|not registered)")
Check 'status says the daemon does not answer on a free port' ($st.Text -match 'Daemon: does not answer')
Check 'status reports the folder check' ($st.Text -match 'Folder check: (ok|FAILED)')
Check 'status reports the pnpm path it would use' ($st.Text -match 'pnpm: ')
Check 'status names the environment variables, not their values' ($st.Text -match 'Environment ATLAS_HOME: (set|not set)' -and $st.Text -match 'Environment VOICE_TTS_URL: ')

$un = Run-Auto @('uninstall', '-DryRun')
Check 'uninstall -DryRun names only the one task' ($un.Code -eq 0 -and $un.Text -match "Would remove the task 'Athena daemon' \(only that task\)")

Write-Host ''
Write-Host "$script:passes passed, $script:fails failed"
if ($script:fails -gt 0) { exit 1 }
exit 0
