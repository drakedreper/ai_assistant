#Requires -Version 5.1
<#
.SYNOPSIS
  Start the Athena daemon at Windows logon: opt-in, current user only (docs/PC-BRINGUP.md, "Autostart").

.DESCRIPTION
  install     Register the Task Scheduler task "Athena daemon": trigger At logon of THIS user, least privileges (no
              "highest"), no stored password (interactive token), hidden window, restart on failure (backstop; the retry is in the launcher) (3 times, 1 minute
              apart), no time limit. The action is scripts\autostart-hidden.vbs, which runs scripts\autostart-run.cmd,
              which calls pnpm by the full path resolved here (outside the repo, so a pnpm.cmd dropped there is never used).
              Refuses (no override) unless the repo folder, scripts, apps, node_modules, the two launchers and pnpm can be
              changed only by you, SYSTEM and Administrators, and refuses to replace a task of the same name that runs
              another clone's launcher.
  uninstall   Remove that one task (\Athena daemon, only when it runs this clone's launcher). Nothing else.
  status      Say whether the task exists and whether the daemon answers on 127.0.0.1 (GET /api/auth/state, a public route),
              and the result of the same folder check install makes.

  -DryRun     With install or uninstall: print what would be done (install prints the task XML) and change nothing.

  The task runs in the user's logon session, so it gets that user's environment (HKCU\Environment plus the machine's),
  where VOICE_TTS_URL, VOICE_STT_URL and ATLAS_HOME live. Set them with setx or System Properties, sign out and in once.
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)][ValidateSet('install', 'uninstall', 'status')][string]$Action = 'status',
  [switch]$DryRun
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. ([System.IO.Path]::Combine($here, 'autostart-lib.ps1'))
$repo = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($here, '..'))
$vbs = [System.IO.Path]::Combine($here, 'autostart-hidden.vbs')
$runCmd = [System.IO.Path]::Combine($here, 'autostart-run.cmd')
# Full path, so a wscript.exe in the task's working directory (the repo) is never the one started.
$wscript = [System.IO.Path]::Combine([Environment]::GetFolderPath('System'), 'wscript.exe')

function Get-CurrentUser { [System.Security.Principal.WindowsIdentity]::GetCurrent().Name }
function Get-CurrentSid { [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value }

function Get-TaskOrNull {
  try { Get-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -ErrorAction Stop } catch { $null }
}

# The pnpm on PATH, as a .cmd or .exe (never pnpm.ps1), resolved now and written into the task.
function Resolve-Pnpm {
  $c = @(Get-Command pnpm -CommandType Application -All -ErrorAction SilentlyContinue | Where-Object {
      ($_.Extension -eq '.cmd') -or ($_.Extension -eq '.exe') })
  if ($c.Count -eq 0) { return $null }
  return $c[0].Source
}

# The folders and files the task runs must be writable only by you, SYSTEM and Administrators.
function Get-FolderProblems([string]$Pnpm) {
  $allowed = @($TrustedSids) + @(Get-CurrentSid)
  $paths = @($repo, $here, $vbs, $runCmd,
    [System.IO.Path]::Combine($repo, 'node_modules'), [System.IO.Path]::Combine($repo, 'apps'))
  if ($Pnpm) { $paths += $Pnpm }
  $all = @()
  foreach ($p in $paths) { $all += @(Get-PathProblems $p $allowed) }
  return $all
}

function Test-DaemonAnswers {
  $port = $env:DAEMON_PORT
  if (-not $port) { $port = '7421' }
  $url = 'http://127.0.0.1:' + $port + '/api/auth/state'
  try {
    $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3
    return ('answers (HTTP ' + [int]$r.StatusCode + ' on ' + $url + ')')
  } catch {
    if ($_.Exception.Response) { return ('answers (HTTP ' + [int]$_.Exception.Response.StatusCode + ' on ' + $url + ')') }
    return ('does not answer on ' + $url)
  }
}

switch ($Action) {
  'install' {
    $pnpm = Resolve-Pnpm
    $why = Test-LauncherPath $pnpm $repo
    if ($why) { Write-Output ('Refused: ' + $why); exit 1 }
    $xml = Get-TaskXml (Get-CurrentUser) $wscript $vbs $pnpm $repo
    if ($DryRun) { Write-Output $xml; break }
    if (-not (Test-Path -LiteralPath $vbs)) { throw "Missing $vbs" }
    $problems = @(Get-FolderProblems $pnpm)
    if ($problems.Count -gt 0) {
      Write-Output 'Refused: the folder check failed.'
      foreach ($p in $problems) { Write-Output ('  ' + $p) }
      foreach ($l in (Get-AclFixHint $repo)) { Write-Output $l }
      exit 1
    }
    $foreign = Get-ForeignTaskMessage (Get-TaskOrNull) $vbs
    if ($foreign) { Write-Output ('Refused: ' + $foreign); exit 1 }
    Register-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Xml $xml -Force | Out-Null
    Write-Output "Registered the task '$TaskName' for $(Get-CurrentUser): it starts the daemon at your next logon."
    Write-Output ('It calls pnpm by its full path: ' + $pnpm)
    Write-Output 'Start it now with: schtasks /Run /TN "Athena daemon"   Undo with: autostart.cmd uninstall'
    Write-Output 'If the daemon is already running (start.cmd), the launcher finds the port busy and gives up after 3 retries.'
  }
  'uninstall' {
    $t = Get-TaskOrNull
    $foreign = Get-ForeignTaskMessage $t $vbs
    if ($foreign) { Write-Output ('Refused: ' + $foreign); exit 1 }
    if ($DryRun) { Write-Output "Would remove the task '$TaskName' (only that task)."; break }
    if ($t) {
      Unregister-ScheduledTask -TaskName $TaskName -TaskPath $TaskPath -Confirm:$false
      Write-Output "Removed the task '$TaskName'."
    } else {
      Write-Output "The task '$TaskName' is not registered. Nothing to remove."
    }
  }
  'status' {
    $t = Get-TaskOrNull
    if ($t) {
      $info = Get-ScheduledTaskInfo -TaskName $TaskName -TaskPath $TaskPath
      Write-Output "Task '$TaskName': registered, state $($t.State), last result $($info.LastTaskResult), last run $($info.LastRunTime)"
      $foreign = Get-ForeignTaskMessage $t $vbs
      if ($foreign) { Write-Output ('Warning: ' + $foreign) }
    } else {
      Write-Output "Task '$TaskName': not registered"
    }
    Write-Output ('Daemon: ' + (Test-DaemonAnswers))
    $pnpm = Resolve-Pnpm
    $why = Test-LauncherPath $pnpm $repo
    if ($why) { Write-Output ('pnpm: ' + $why) } else { Write-Output ('pnpm: ' + $pnpm) }
    $problems = @(Get-FolderProblems $pnpm)
    if ($problems.Count -eq 0) {
      Write-Output 'Folder check: ok (only you, SYSTEM and Administrators can change what the task runs)'
    } else {
      Write-Output ('Folder check: FAILED (' + $problems.Count + ' problems; install refuses until fixed)')
      foreach ($p in $problems) { Write-Output ('  ' + $p) }
      foreach ($l in (Get-AclFixHint $repo)) { Write-Output $l }
    }
    # Names only, never values: which of the variables the daemon's features need are in this user's environment.
    foreach ($n in 'VOICE_TTS_URL', 'VOICE_STT_URL', 'ATLAS_HOME') {
      $state = 'not set'
      if ([Environment]::GetEnvironmentVariable($n, 'User')) { $state = 'set (user)' }
      elseif ([Environment]::GetEnvironmentVariable($n, 'Machine')) { $state = 'set (machine)' }
      Write-Output "Environment ${n}: $state"
    }
  }
}
