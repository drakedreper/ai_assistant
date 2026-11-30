# Functions of scripts/autostart.ps1 (dot-sourced by it and by scripts/test-autostart.ps1). All are pure except
# Get-PathProblems, which only reads an ACL: no task, no file and no ACL is ever changed here.
# Must run on Windows PowerShell 5.1 (pure ASCII, no PowerShell 7 operators).

$TaskName = 'Athena daemon'
$TaskPath = '\'

# SYSTEM, Administrators and TrustedInstaller may write anywhere; the current user is added by the caller.
$TrustedSids = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')

# Rights that let a principal change what runs: WriteData/CreateFiles 0x2, AppendData/CreateDirectories 0x4,
# DeleteSubdirectoriesAndFiles 0x40, Delete 0x10000, ChangePermissions 0x40000, TakeOwnership 0x80000,
# GENERIC_ALL 0x10000000, GENERIC_WRITE 0x40000000 (Modify, Write and FullControl all contain WriteData).
$WriteRightsMask = [int64](0x2 -bor 0x4 -bor 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000)

function Esc([string]$s) { [System.Security.SecurityElement]::Escape($s) }

# Rules: objects with Sid (string), Name (display text), Allow (bool), Rights (integer, as Get-Acl's FileSystemRights).
# Returns one line per problem (empty when only the current user, SYSTEM, Administrators or TrustedInstaller can write
# and own it). CREATOR OWNER (S-1-3-0) is skipped: on a child it becomes the creator's SID, which the child's own
# check (owner and rules) catches.
function Find-AclProblems([string]$Path, [string]$OwnerSid, [string]$OwnerName, [object[]]$Rules, [string[]]$AllowedSids) {
  $out = @()
  if ($AllowedSids -notcontains $OwnerSid) { $out += ($Path + ': owned by ' + $OwnerName + ' (' + $OwnerSid + ')') }
  foreach ($r in $Rules) {
    if (-not $r.Allow) { continue }
    if ($r.Sid -eq 'S-1-3-0') { continue }
    if ($AllowedSids -contains $r.Sid) { continue }
    $bits = ([int64]$r.Rights) -band [int64]4294967295
    if (($bits -band $WriteRightsMask) -ne 0) {
      $out += ($Path + ': ' + $r.Name + ' (' + $r.Sid + ') can write or change it (rights 0x' + $bits.ToString('X') + ')')
    }
  }
  return $out
}

# Not pure, but reads only: one path's ACL in the rule shape Find-AclProblems takes, then its problems.
function Get-PathProblems([string]$Path, [string[]]$Allowed) {
  if (-not (Test-Path -LiteralPath $Path)) { return ($Path + ': missing') }
  $acl = Get-Acl -LiteralPath $Path
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $ownerSid = $acl.GetOwner($sidType).Value
  $rules = @()
  foreach ($r in $acl.GetAccessRules($true, $true, $sidType)) {
    $name = $r.IdentityReference.Value
    try { $name = $r.IdentityReference.Translate([System.Security.Principal.NTAccount]).Value } catch { }
    $rules += [pscustomobject]@{
      Sid = $r.IdentityReference.Value; Name = $name
      Allow = ($r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow)
      Rights = [int64][int]$r.FileSystemRights
    }
  }
  $ownerName = $ownerSid
  try { $ownerName = $acl.GetOwner([System.Security.Principal.NTAccount]).Value } catch { }
  return (Find-AclProblems $Path $ownerSid $ownerName $rules $Allowed)
}

# The pnpm the launcher calls: an absolute .cmd or .exe outside the repo folder (a pnpm.cmd dropped in the repo root is
# never used). Returns $null when it is fine, else the reason.
function Test-LauncherPath([string]$Path, [string]$Repo) {
  if (-not $Path) { return 'pnpm was not found on PATH (run start.cmd once first)' }
  if (-not [System.IO.Path]::IsPathRooted($Path) -or $Path.StartsWith('\\')) { return ('pnpm path is not a local absolute path: ' + $Path) }
  $full = [System.IO.Path]::GetFullPath($Path)
  $ext = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
  if (($ext -ne '.cmd') -and ($ext -ne '.exe')) { return ('pnpm path is not a .cmd or .exe: ' + $full) }
  $root = [System.IO.Path]::GetFullPath($Repo).TrimEnd('\') + '\'
  if ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { return ('pnpm resolves inside the repo folder: ' + $full) }
  return $null
}

# Actions: objects with Execute and Arguments (as Get-ScheduledTask's Actions). True when one of them runs THIS
# clone's hidden launcher.
function Test-TaskPointsHere([object[]]$Actions, [string]$Vbs) {
  $want = '"' + $Vbs + '"'
  foreach ($a in $Actions) {
    $argText = [string]$a.Arguments
    if ($argText.IndexOf($want, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

function Format-TaskActions([object[]]$Actions) {
  $parts = @()
  foreach ($a in $Actions) { $parts += ([string]$a.Execute + ' ' + [string]$a.Arguments).Trim() }
  if ($parts.Count -eq 0) { return '(no action)' }
  return ($parts -join '; ')
}

# A task of the same name and folder that runs another clone's (or anything else's) launcher is never replaced or removed.
function Get-ForeignTaskMessage($Task, [string]$Vbs) {
  if (-not $Task) { return $null }
  if (Test-TaskPointsHere @($Task.Actions) $Vbs) { return $null }
  return ("The task '" + $TaskPath + $TaskName + "' exists but does not run this clone's launcher (" + $Vbs + "). It runs: " +
    (Format-TaskActions @($Task.Actions)) + ". Left untouched: remove it yourself (Task Scheduler) if it is yours and stale.")
}

# What to tell the owner when the folder check fails.
function Get-AclFixHint([string]$Repo) {
  @(
    'Another account on this PC can change files the task would run as you at every logon, so install refuses.',
    'Fix it (as yourself, no admin needed when you own the folder), then run install again:',
    ('  icacls "' + $Repo + '" /inheritance:d'),
    ('  icacls "' + $Repo + '" /remove:g *S-1-5-11 *S-1-5-32-545 *S-1-1-0 *S-1-5-4'),
    '(the first copies the inherited entries onto the folder, the second removes Authenticated Users, Users, Everyone',
    'and INTERACTIVE; a big node_modules takes a minute). Or move the clone under your profile with migrate.cmd',
    '(%USERPROFILE%\Mira), whose folders only you, SYSTEM and Administrators can write.'
  )
}

# The task definition as XML (the Task Scheduler 1.2 schema).
function Get-TaskXml([string]$User, [string]$Wscript, [string]$Vbs, [string]$Pnpm, [string]$WorkDir) {
  $u = Esc $User
  $cmd = Esc $Wscript
  $taskArgs = Esc ('//B //Nologo "' + $Vbs + '" "' + $Pnpm + '"')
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
      <Command>$cmd</Command>
      <Arguments>$taskArgs</Arguments>
      <WorkingDirectory>$wd</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
"@
}
