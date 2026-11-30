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
  $m = [regex]::Match([string]$argText, '"[^"]+"\s+"([^"]+)"\s+"([^"]+)"\s*$')
  $pn = $null; $nd = $null; if ($m.Success) { $pn = $m.Groups[1].Value; $nd = $m.Groups[2].Value }
  . (Join-Path $repo 'scripts\autostart-lib.ps1')
  Check 'action passes pnpm as a full .cmd/.exe path outside the repo' ($pn -and ($null -eq (Test-LauncherPath $pn $repo)) -and (Test-Path -LiteralPath $pn)) $argText
  $nodeExe = $null; if ($nd) { $nodeExe = Join-Path $nd 'node.exe' }
  Check 'action passes the folder of a checked node.exe (outside the repo) for the launcher''s PATH' ($nd -and ($null -eq (Test-NodePath $nodeExe $repo)) -and (Test-Path -LiteralPath $nodeExe)) $argText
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
Check 'launcher: refuses to run without the node folder' ($run -match '(?m)^if "%~2"=="" exit /b 2\s*$')
$pathIdx = $run.IndexOf('set "PATH=%~2;%PATH%"')
Check 'launcher: the checked node folder goes first on PATH, before pnpm is called' (($pathIdx -ge 0) -and ($pathIdx -lt $run.IndexOf('call ')))
$ndIdx = $run.IndexOf('set NoDefaultCurrentDirectoryInExePath=1')
Check 'launcher: no program from the current folder, set before cd and any program' (($ndIdx -ge 0) -and ($ndIdx -lt $run.IndexOf('cd /d')) -and ($ndIdx -lt $run.IndexOf('call ')) -and ($ndIdx -lt $run.IndexOf('ping ')))
Check 'launcher: no install, build or other redirect' (-not ($run -match 'pnpm install|web build|check-native') -and -not ((($run -replace '>nul 2>&1', '') -replace '>nul', '') -match '>'))
Check 'launcher: bounded retry loop (4 tries, stops on exit 0, delay between)' ($run -match '(?m)^if "%code%"=="0" exit /b 0\s*$' -and $run -match '(?m)^if %tries% geq 4 exit /b %code%\s*$' -and $run -match '(?m)^ping -n 61 127\.0\.0\.1 >nul\s*$' -and $run -match '(?m)^goto run\s*$')
Check 'hidden launcher: window style 0, waits for the exit code' ($vbsText -match ', 0, True\)' -and $vbsText -match 'WScript\.Quit')
Check 'hidden launcher: cmd.exe by its full path, pnpm and the node folder passed on' ($vbsText -match '\\System32\\cmd\.exe"' -and $vbsText -match 'WScript\.Arguments\(0\)' -and $vbsText -match 'WScript\.Arguments\(1\)' -and -not ($vbsText -match 'sh\.Run\("cmd\.exe'))

# --- the real launcher chain (wscript -> .vbs -> .cmd) with a FAKE pnpm in a temp folder: no task, no daemon, no port.
# The fake exits 0, so the launcher makes exactly one call and never reaches its retry wait.
$wsExe = Join-Path ([Environment]::GetFolderPath('System')) 'wscript.exe'
$vbsPath = Join-Path $repo 'scripts\autostart-hidden.vbs'
$fakeDir = Join-Path ([System.IO.Path]::GetTempPath()) ('athena autostart test ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fakeDir | Out-Null
try {
  $fake = Join-Path $fakeDir 'pnpm.cmd'
  $outFile = Join-Path $fakeDir 'out.txt'
  $fakeNodeDir = Join-Path $fakeDir 'node dir'
  New-Item -ItemType Directory -Path $fakeNodeDir | Out-Null
  $fakeText = "@echo off`r`n> `"%~dp0out.txt`" echo args=%*`r`n>> `"%~dp0out.txt`" echo cwd=%CD%`r`n>> `"%~dp0out.txt`" echo nodefault=%NoDefaultCurrentDirectoryInExePath%`r`n>> `"%~dp0out.txt`" echo env=%OPEN_BROWSER%,%LOG_FILE%`r`n>> `"%~dp0out.txt`" echo path=%PATH%`r`nexit /b 0`r`n"
  [System.IO.File]::WriteAllText($fake, $fakeText, (New-Object System.Text.ASCIIEncoding))
  $p = Start-Process -FilePath $wsExe -ArgumentList @('//B', '//Nologo', ('"' + $vbsPath + '"'), ('"' + $fake + '"'), ('"' + $fakeNodeDir + '"')) -WorkingDirectory $repo -Wait -PassThru
  $got = ''
  if (Test-Path -LiteralPath $outFile) { $got = [System.IO.File]::ReadAllText($outFile) }
  Check 'chain: exit code 0 comes back through wscript' ($p.ExitCode -eq 0) ('(exit ' + $p.ExitCode + ')')
  Check 'chain: the given pnpm is called with the daemon start' ($got -match '(?m)^args=--filter @ai-assistant/daemon start\s*$') $got
  Check 'chain: run in the repo root' ($got -match ('(?m)^cwd=' + [regex]::Escape($repo.TrimEnd('\')) + '\s*$')) $got
  Check 'chain: no program search in the current folder, no browser, own log' (($got -match '(?m)^nodefault=1\s*$') -and ($got -match '(?m)^env=0,1\s*$')) $got
  Check 'chain: the given node folder is first on PATH' ($got -match ('(?m)^path=' + [regex]::Escape($fakeNodeDir) + ';')) $got
  if (Test-Path -LiteralPath $outFile) { Remove-Item -LiteralPath $outFile -Force }
  $p2 = Start-Process -FilePath $wsExe -ArgumentList @('//B', '//Nologo', ('"' + $vbsPath + '"')) -WorkingDirectory $repo -Wait -PassThru
  Check 'chain: without a pnpm path it stops (exit 2) and calls nothing' (($p2.ExitCode -eq 2) -and -not (Test-Path -LiteralPath $outFile)) ('(exit ' + $p2.ExitCode + ')')
  $p3 = Start-Process -FilePath $wsExe -ArgumentList @('//B', '//Nologo', ('"' + $vbsPath + '"'), ('"' + $fake + '"')) -WorkingDirectory $repo -Wait -PassThru
  Check 'chain: without the node folder it stops (exit 2) and calls nothing' (($p3.ExitCode -eq 2) -and -not (Test-Path -LiteralPath $outFile)) ('(exit ' + $p3.ExitCode + ')')
  $runCmdPath = Join-Path $repo 'scripts\autostart-run.cmd'
  $p4 = Start-Process -FilePath (Join-Path ([Environment]::GetFolderPath('System')) 'cmd.exe') -ArgumentList @('/d', '/c', ('""' + $runCmdPath + '" "' + $fake + '""')) -WorkingDirectory $repo -Wait -PassThru -WindowStyle Hidden
  Check 'chain: the .cmd alone, without the node folder, stops (exit 2) and calls nothing' (($p4.ExitCode -eq 2) -and -not (Test-Path -LiteralPath $outFile)) ('(exit ' + $p4.ExitCode + ')')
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
$hint = (Get-AclFixHint 'D:\Some Repo' 'C:\Users\me\AppData\Local\pnpm\store\v10' 'C:\Users\me') -join "`n"
Check 'acl hint: icacls for this folder, removes Authenticated Users, Users, Everyone, INTERACTIVE; names migrate.cmd' ($hint.Contains('icacls "D:\Some Repo" /inheritance:d') -and $hint.Contains('icacls "D:\Some Repo" /remove:g *S-1-5-11 *S-1-5-32-545 *S-1-1-0 *S-1-5-4') -and $hint.Contains('migrate.cmd'))
Check 'acl hint: a store under the profile needs no store step' (-not $hint.Contains('store-dir'))
$hintD = (Get-AclFixHint 'D:\Some Repo' 'D:\.pnpm-store\v11' 'C:\Users\me') -join "`n"
Check 'acl hint: a store on D:\ says icacls is not enough and gives the private store-dir step first' ($hintD.Contains('D:\.pnpm-store\v11') -and $hintD.Contains('not enough') -and $hintD.Contains('pnpm config set store-dir') -and ($hintD.IndexOf('store-dir') -lt $hintD.IndexOf('/inheritance:d')) -and ($hintD.IndexOf('migrate.cmd') -lt $hintD.IndexOf('store-dir')))

# --- the folder check reads what actually runs (pure plan) and every file under the code trees (real temp trees)
$planT = @(Get-CheckPlan 'D:\R' 'C:\Users\me\AppData\Roaming\npm\pnpm.cmd' 'C:\Program Files\nodejs\node.exe' 'D:\.pnpm-store\v11')
function Get-PlanItem([object[]]$Plan, [string]$Path) { , @($Plan | Where-Object { $_.Path -eq $Path }) }
foreach ($d in 'scripts', 'apps', 'packages', 'node_modules') {
  $it = Get-PlanItem $planT ('D:\R\' + $d)
  Check ('plan: ' + $d + ' is walked file by file, links kept inside the clone') (($it.Count -eq 1) -and $it[0].Recurse -and -not $it[0].Optional -and ($it[0].Inside -eq 'D:\R'))
}
Check 'plan: the repo folder and its root package files are read' (((Get-PlanItem $planT 'D:\R').Count -eq 1) -and ((Get-PlanItem $planT 'D:\R\package.json').Count -eq 1) -and ((Get-PlanItem $planT 'D:\R\pnpm-workspace.yaml').Count -eq 1) -and ((Get-PlanItem $planT 'D:\R\.npmrc').Count -eq 1))
$st = Get-PlanItem $planT 'D:\.pnpm-store\v11'
Check 'plan: pnpm''s store is read (its nearest existing folder when missing)' (($st.Count -eq 1) -and $st[0].Nearest -and -not $st[0].Optional)
Check 'plan: node.exe and its folder are read' (((Get-PlanItem $planT 'C:\Program Files\nodejs\node.exe').Count -eq 1) -and ((Get-PlanItem $planT 'C:\Program Files\nodejs').Count -eq 1))
$pk = Get-PlanItem $planT 'C:\Users\me\AppData\Roaming\npm\node_modules\pnpm'
Check 'plan: pnpm, the shim''s folder and the pnpm package next to it (walked) are read' (((Get-PlanItem $planT 'C:\Users\me\AppData\Roaming\npm\pnpm.cmd').Count -eq 1) -and ((Get-PlanItem $planT 'C:\Users\me\AppData\Roaming\npm').Count -eq 1) -and ($pk.Count -eq 1) -and $pk[0].Recurse)

$mySid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$realAllowed = @($TrustedSids) + @($mySid)
function New-Rights([string]$Sid, [string]$Rights, [bool]$Inherit) {
  $flags = [System.Security.AccessControl.InheritanceFlags]'None'
  if ($Inherit) { $flags = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' }
  New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier $Sid), [System.Security.AccessControl.FileSystemRights]$Rights, $flags, [System.Security.AccessControl.PropagationFlags]'None', [System.Security.AccessControl.AccessControlType]'Allow')
}
# Only temp folders this test creates get their rights changed.
function Set-PrivateFolder([string]$Path) {
  $di = New-Object System.IO.DirectoryInfo $Path
  $acl = $di.GetAccessControl()
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($r in @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($r) }
  foreach ($s in @('S-1-5-18', 'S-1-5-32-544', $mySid)) { $acl.AddAccessRule((New-Rights $s 'FullControl' $true)) }
  $di.SetAccessControl($acl)
}
function Add-Writer([string]$Path, [bool]$Inherit) {
  $i = Get-Item -LiteralPath $Path -Force
  $acl = $i.GetAccessControl()
  $acl.AddAccessRule((New-Rights 'S-1-5-11' 'Modify' $Inherit))
  $i.SetAccessControl($acl)
}
function New-FakeRepo([string]$Root) {
  New-Item -ItemType Directory -Path $Root | Out-Null
  Set-PrivateFolder $Root
  $r = Join-Path $Root 'repo'
  foreach ($d in 'scripts', 'apps\daemon\src', 'packages\shared', 'node_modules\.pnpm\hono@4\node_modules\hono') { New-Item -ItemType Directory -Path (Join-Path $r $d) | Out-Null }
  foreach ($f in 'package.json', 'scripts\autostart-run.cmd', 'apps\daemon\src\main.ts', 'packages\shared\index.ts', 'node_modules\.pnpm\hono@4\node_modules\hono\index.js') { [System.IO.File]::WriteAllText((Join-Path $r $f), 'x') }
  New-Item -ItemType Directory -Path (Join-Path $Root 'store') | Out-Null
  return $r
}
$treeBase = Join-Path ([System.IO.Path]::GetTempPath()) ('athena acl test ' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $treeBase | Out-Null
try {
  # A: everything private (as under %USERPROFILE%): passes.
  $rA = New-FakeRepo (Join-Path $treeBase 'a')
  $pA = @(Invoke-FolderCheck (Get-CheckPlan $rA $null $null (Join-Path $treeBase 'a\store')) $realAllowed)
  Check 'tree: a private clone and store pass' ($pA.Count -eq 0) ($pA -join '; ')

  # B: one file deep in node_modules that other accounts can write, with every folder private.
  $rB = New-FakeRepo (Join-Path $treeBase 'b')
  $deep = Join-Path $rB 'node_modules\.pnpm\hono@4\node_modules\hono\index.js'
  Add-Writer $deep $false
  Check 'tree: the node_modules folder itself passes the old top-level check' (@(Get-PathProblems (Join-Path $rB 'node_modules') $realAllowed).Count -eq 0)
  $pB = @(Invoke-FolderCheck (Get-CheckPlan $rB $null $null (Join-Path $treeBase 'b\store')) $realAllowed)
  Check 'tree: a writable file under a private node_modules fails, naming the file' (($pB.Count -ge 1) -and (($pB -join "`n").Contains($deep)) -and (($pB -join "`n").Contains('S-1-5-11'))) ($pB -join '; ')

  # C: the pnpm store case: a hard link in node_modules to a store file other accounts can write.
  $rC = New-FakeRepo (Join-Path $treeBase 'c')
  $badStore = Join-Path $treeBase 'c\store'
  Add-Writer $badStore $true
  $storeFile = Join-Path $badStore 'd8-hono-package.json'
  [System.IO.File]::WriteAllText($storeFile, '{}')
  $link = Join-Path $rC 'node_modules\.pnpm\hono@4\node_modules\hono\package.json'
  New-Item -ItemType HardLink -Path $link -Target $storeFile | Out-Null
  $goodStore = Join-Path $treeBase 'c\private-store'
  New-Item -ItemType Directory -Path $goodStore | Out-Null
  $pC = @(Invoke-FolderCheck (Get-CheckPlan $rC $null $null $goodStore) $realAllowed)
  Check 'tree: a hard link into a writable store fails, though node_modules and the store checked are private' (($pC.Count -ge 1) -and (($pC -join "`n").Contains($link))) ($pC -join '; ')
  [System.IO.File]::Delete($link)
  $pC2 = @(Invoke-FolderCheck (Get-CheckPlan $rC $null $null $badStore) $realAllowed)
  Check 'tree: a store other accounts can write fails (later installs add files there)' (($pC2.Count -ge 1) -and (($pC2 -join "`n").Contains($badStore))) ($pC2 -join '; ')
  $pC3 = @(Invoke-FolderCheck (Get-CheckPlan $rC $null $null (Join-Path $badStore 'v11')) $realAllowed)
  Check 'tree: a store that does not exist yet is judged by the folder pnpm would create it in' (($pC3.Count -ge 1) -and (($pC3 -join "`n").Contains($badStore + ':'))) ($pC3 -join '; ')

  # D: the packages workspace (imported by the daemon) is walked too.
  $rD = New-FakeRepo (Join-Path $treeBase 'd')
  Add-Writer (Join-Path $rD 'packages\shared\index.ts') $false
  $pD = @(Invoke-FolderCheck (Get-CheckPlan $rD $null $null $null) $realAllowed)
  Check 'tree: a writable file under packages fails' (($pD -join "`n").Contains((Join-Path $rD 'packages\shared\index.ts'))) ($pD -join '; ')

  # E: a junction inside the code trees that leads outside the clone is refused, not followed.
  $rE = New-FakeRepo (Join-Path $treeBase 'e')
  $outside = Join-Path $treeBase 'e\outside'
  New-Item -ItemType Directory -Path $outside | Out-Null
  New-Item -ItemType Junction -Path (Join-Path $rE 'node_modules\evil') -Target $outside | Out-Null
  New-Item -ItemType Junction -Path (Join-Path $rE 'node_modules\hono') -Target (Join-Path $rE 'node_modules\.pnpm\hono@4\node_modules\hono') | Out-Null
  $pE = @(Invoke-FolderCheck (Get-CheckPlan $rE $null $null $null) $realAllowed)
  Check 'tree: a junction out of the clone fails; one inside it passes' (($pE.Count -eq 1) -and ($pE[0].Contains('node_modules\evil')) -and ($pE[0].Contains('outside'))) ($pE -join '; ')

  # F: pnpm and node outside the clone are read: a node.exe in a folder other accounts can write fails.
  $rF = New-FakeRepo (Join-Path $treeBase 'f')
  $nodeDirF = Join-Path $treeBase 'f\tools\node'
  New-Item -ItemType Directory -Path $nodeDirF | Out-Null
  Add-Writer $nodeDirF $true
  $nodeF = Join-Path $nodeDirF 'node.exe'
  [System.IO.File]::WriteAllText($nodeF, 'x')
  $pF = @(Invoke-FolderCheck (Get-CheckPlan $rF $null $nodeF $null) $realAllowed)
  Check 'tree: node.exe in a folder other accounts can write fails' (($pF -join "`n").Contains($nodeF + ':') -and ($pF -join "`n").Contains($nodeDirF + ':')) ($pF -join '; ')
  $pnpmDirF = Join-Path $treeBase 'f\npm'
  $pkgF = Join-Path $pnpmDirF 'node_modules\pnpm\bin'
  New-Item -ItemType Directory -Path $pkgF | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $pnpmDirF 'pnpm.cmd'), 'x')
  $cjs = Join-Path $pkgF 'pnpm.cjs'
  [System.IO.File]::WriteAllText($cjs, 'x')
  Add-Writer $cjs $false
  $pF2 = @(Invoke-FolderCheck (Get-CheckPlan $rF (Join-Path $pnpmDirF 'pnpm.cmd') $null $null) $realAllowed)
  Check 'tree: a writable file in the pnpm package next to the shim fails' (($pF2.Count -eq 1) -and $pF2[0].Contains($cjs)) ($pF2 -join '; ')
} finally {
  Remove-Item -LiteralPath $treeBase -Recurse -Force -ErrorAction SilentlyContinue
}

Check 'link target: inside the clone is fine, relative too' (($null -eq (Test-LinkTarget 'D:\R\node_modules\hono' 'D:\R\node_modules\.pnpm\hono' 'D:\R')) -and ($null -eq (Test-LinkTarget 'D:\R\node_modules\hono' '.pnpm\hono' 'D:\R')))
Check 'link target: outside, a sibling that starts like the clone, and no target are refused' (($null -ne (Test-LinkTarget 'D:\R\node_modules\x' 'D:\.pnpm-store\x' 'D:\R')) -and ($null -ne (Test-LinkTarget 'D:\R\node_modules\x' 'D:\R2\x' 'D:\R')) -and ($null -ne (Test-LinkTarget 'D:\R\node_modules\x' '..\..\Other' 'D:\R')) -and ($null -ne (Test-LinkTarget 'D:\R\node_modules\x' '' 'D:\R')))
Check 'store path: the last absolute path line of `pnpm store path`' (((Select-StorePath @('D:\.pnpm-store\v11')) -eq 'D:\.pnpm-store\v11') -and ((Select-StorePath @('Update available! 10 -> 11', ' C:\Users\me\AppData\Local\pnpm\store\v10 ', '')) -eq 'C:\Users\me\AppData\Local\pnpm\store\v10') -and ($null -eq (Select-StorePath @('ERR_PNPM_SOMETHING'))) -and ($null -eq (Select-StorePath @())))
Check 'under folder: whole names, any case' ((Test-UnderFolder 'c:\users\ME\x' 'C:\Users\me') -and (Test-UnderFolder 'C:\Users\me' 'C:\Users\me\') -and -not (Test-UnderFolder 'C:\Users\me2\x' 'C:\Users\me') -and -not (Test-UnderFolder 'D:\x' ''))
Check 'node path: Program Files node.exe is fine' ($null -eq (Test-NodePath 'C:\Program Files\nodejs\node.exe' 'D:\Athena 12'))
Check 'node path: missing, in the repo, not an .exe, at a drive root, relative are refused' (($null -ne (Test-NodePath '' 'D:\R')) -and ($null -ne (Test-NodePath 'D:\R\node.exe' 'D:\R')) -and ($null -ne (Test-NodePath 'C:\nodejs\node.cmd' 'D:\R')) -and ($null -ne (Test-NodePath 'C:\node.exe' 'D:\R')) -and ($null -ne (Test-NodePath 'node.exe' 'D:\R')))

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
Check 'install refuses on a bad node path before anything else' (Test-Before $installBlock @('$whyNode = Test-NodePath $node $repo', "if (`$whyNode) { Write-Output ('Refused: ' + `$whyNode); exit 1 }") 'Get-TaskXml')
Check 'install reads pnpm''s store and checks pnpm, node and the store before registering' (Test-Before $installBlock @('$store = Get-PnpmStorePath $pnpm', '$problems = @(Get-FolderProblems $pnpm $node $store)', 'if ($problems.Count -gt 0) {', 'exit 1') 'Register-ScheduledTask')
$folderFn = Get-Block $auto 'function Get-FolderProblems' 'function Test-DaemonAnswers'
Check 'the folder check runs the plan and refuses when the store is unknown' ($folderFn.Contains('Invoke-FolderCheck (Get-CheckPlan $repo $Pnpm $Node $Store) $allowed') -and $folderFn.Contains('if ($Pnpm -and -not $Store)'))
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
Check 'status reports the node.exe and pnpm store it checks' (($st.Text -match '(?m)^node: ') -and ($st.Text -match '(?m)^pnpm store: '))
Check 'status names the environment variables, not their values' ($st.Text -match 'Environment ATLAS_HOME: (set|not set)' -and $st.Text -match 'Environment VOICE_TTS_URL: ')

$un = Run-Auto @('uninstall', '-DryRun')
Check 'uninstall -DryRun names only the one task' ($un.Code -eq 0 -and $un.Text -match "Would remove the task 'Athena daemon' \(only that task\)")

Write-Host ''
Write-Host "$script:passes passed, $script:fails failed"
if ($script:fails -gt 0) { exit 1 }
exit 0
