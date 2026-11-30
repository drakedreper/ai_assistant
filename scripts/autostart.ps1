#Requires -Version 5.1
<#
.SYNOPSIS
  Start the Athena daemon at Windows logon: opt-in, current user only (docs/PC-BRINGUP.md, "Autostart").

.DESCRIPTION
  install     Register the Task Scheduler task "Athena daemon": trigger At logon of THIS user, least privileges (no
              "highest"), no stored password (interactive token), hidden window, restart on failure (backstop; the retry is in the launcher) (3 times, 1 minute
              apart), no time limit. The action is scripts\autostart-hidden.vbs, which runs scripts\autostart-run.cmd.
  uninstall   Remove that one task. Nothing else.
  status      Say whether the task exists and whether the daemon answers on 127.0.0.1 (GET /api/auth/state, a public route).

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

$TaskName = 'Athena daemon'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($here, '..'))
$vbs = [System.IO.Path]::Combine($here, 'autostart-hidden.vbs')

function Esc([string]$s) { [System.Security.SecurityElement]::Escape($s) }

# The task definition as XML (the Task Scheduler 1.2 schema). Pure function: touches nothing.
function Get-TaskXml([string]$User, [string]$Vbs, [string]$WorkDir) {
  $u = Esc $User
  $taskArgs = Esc ('//B //Nologo "' + $Vbs + '"')
  $wd = Esc $WorkDir
  @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts the Athena daemon at logon (scripts\autostart.ps1). Remove with autostart.cmd uninstall.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$u</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$u</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>$taskArgs</Arguments>
      <WorkingDirectory>$wd</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}

function Get-CurrentUser { [System.Security.Principal.WindowsIdentity]::GetCurrent().Name }

function Get-TaskOrNull {
  try { Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { $null }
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
    $xml = Get-TaskXml (Get-CurrentUser) $vbs $repo
    if ($DryRun) { Write-Output $xml; break }
    if (-not (Test-Path -LiteralPath $vbs)) { throw "Missing $vbs" }
    Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force | Out-Null
    Write-Output "Registered the task '$TaskName' for $(Get-CurrentUser): it starts the daemon at your next logon."
    Write-Output 'Start it now with: schtasks /Run /TN "Athena daemon"   Undo with: autostart.cmd uninstall'
    Write-Output 'If the daemon is already running (start.cmd), the launcher finds the port busy and gives up after 3 retries.'
  }
  'uninstall' {
    if ($DryRun) { Write-Output "Would remove the task '$TaskName' (only that task)."; break }
    if (Get-TaskOrNull) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Output "Removed the task '$TaskName'."
    } else {
      Write-Output "The task '$TaskName' is not registered. Nothing to remove."
    }
  }
  'status' {
    $t = Get-TaskOrNull
    if ($t) {
      $info = Get-ScheduledTaskInfo -TaskName $TaskName
      Write-Output "Task '$TaskName': registered, state $($t.State), last result $($info.LastTaskResult), last run $($info.LastRunTime)"
    } else {
      Write-Output "Task '$TaskName': not registered"
    }
    Write-Output ('Daemon: ' + (Test-DaemonAnswers))
    # Names only, never values: which of the variables the daemon's features need are in this user's environment.
    foreach ($n in 'VOICE_TTS_URL', 'VOICE_STT_URL', 'ATLAS_HOME') {
      $state = 'not set'
      if ([Environment]::GetEnvironmentVariable($n, 'User')) { $state = 'set (user)' }
      elseif ([Environment]::GetEnvironmentVariable($n, 'Machine')) { $state = 'set (machine)' }
      Write-Output "Environment ${n}: $state"
    }
  }
}
