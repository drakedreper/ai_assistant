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

# SID -> account name, looked up once per SID (Get-InfoProblems).
$script:SidNames = @{}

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

# Not pure, but reads only: one file or folder's ACL (a FileSystemInfo) in the rule shape Find-AclProblems takes, then
# its problems. A hard link shares one ACL with every other name of the file, so this reads what the store gave it.
function Get-InfoProblems($Info, [string[]]$Allowed) {
  $path = $Info.FullName
  $sidType = [System.Security.Principal.SecurityIdentifier]
  try {
    $acl = $Info.GetAccessControl([System.Security.AccessControl.AccessControlSections]'Access,Owner')
    $ownerSid = $acl.GetOwner($sidType).Value
    $rules = @()
    foreach ($r in $acl.GetAccessRules($true, $true, $sidType)) {
      # Only Allow rules of other principals can be problems: the rest is skipped before any object is built (a walk
      # reads tens of thousands of entries). Find-AclProblems still makes the decision on what is kept.
      if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
      $sid = $r.IdentityReference.Value
      if ($Allowed -contains $sid) { continue }
      $rights = [int64][int]$r.FileSystemRights
      if ((($rights -band [int64]4294967295) -band $WriteRightsMask) -eq 0) { continue }
      if (-not $script:SidNames.ContainsKey($sid)) {
        $script:SidNames[$sid] = $sid
        try { $script:SidNames[$sid] = $r.IdentityReference.Translate([System.Security.Principal.NTAccount]).Value } catch { }
      }
      $rules += [pscustomobject]@{ Sid = $sid; Name = $script:SidNames[$sid]; Allow = $true; Rights = $rights }
    }
    $ownerName = $ownerSid
    if ($Allowed -notcontains $ownerSid) { try { $ownerName = $acl.GetOwner([System.Security.Principal.NTAccount]).Value } catch { } }
  } catch {
    return ($path + ': its access rules could not be read (' + $_.Exception.Message + ')')
  }
  return (Find-AclProblems $path $ownerSid $ownerName $rules $Allowed)
}

# Not pure, but reads only: one path's problems.
function Get-PathProblems([string]$Path, [string[]]$Allowed) {
  if (-not (Test-Path -LiteralPath $Path)) { return ($Path + ': missing') }
  return (Get-InfoProblems (Get-Item -LiteralPath $Path -Force) $Allowed)
}

# Pure: a junction or symbolic link is not followed by the walk, so its target must lie inside Inside (the clone, where
# the walk reads it anyway). Target: what the link holds (relative targets count from the link's folder). $null = fine.
function Test-LinkTarget([string]$LinkPath, [string]$Target, [string]$Inside) {
  if (-not $Target) { return ($LinkPath + ': a link whose target could not be read') }
  $full = $Target
  if ($full.StartsWith('\\?\')) { $full = $full.Substring(4) }
  try {
    if (-not [System.IO.Path]::IsPathRooted($full)) { $full = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($LinkPath), $full) }
    $full = [System.IO.Path]::GetFullPath($full)
  } catch { return ($LinkPath + ': a link with a target that is not a path (' + $Target + ')') }
  if (Test-UnderFolder $full $Inside) { return $null }
  return ($LinkPath + ': a link to ' + $full + ', outside ' + $Inside + ' (not checked, so refused)')
}

# Not pure, but reads only: a folder and everything under it. Junctions and symbolic links are checked themselves but
# not followed (pnpm's node_modules\<name> junctions point into node_modules\.pnpm, which is walked where it lives);
# one that points outside Inside is a problem. Every file is read, because one with its own entries or a foreign
# owner, or a hard link into a pnpm store other accounts can write, does not inherit from the private folder above it.
# Stops at the first entry that fails.
function Find-TreeProblems([string]$Root, [string[]]$Allowed, [string]$Inside) {
  $first = @(Get-PathProblems $Root $Allowed)
  if ($first.Count -gt 0) { return $first }
  $item = Get-Item -LiteralPath $Root -Force
  $reparse = [System.IO.FileAttributes]::ReparsePoint
  if (-not ($item -is [System.IO.DirectoryInfo])) { return @() }
  if (($item.Attributes -band $reparse) -ne 0) {
    $rootTarget = $null
    try { $rootTarget = @($item.Target)[0] } catch { }
    $whyRoot = Test-LinkTarget $item.FullName ([string]$rootTarget) $Inside
    if ($whyRoot) { return $whyRoot }
    return @()
  }
  $stack = New-Object System.Collections.Stack
  $stack.Push($item)
  while ($stack.Count -gt 0) {
    $d = $stack.Pop()
    try { $entries = @($d.GetFileSystemInfos()) } catch { return ($d.FullName + ': could not be listed (' + $_.Exception.Message + ')') }
    foreach ($e in $entries) {
      $p = @(Get-InfoProblems $e $Allowed)
      if ($p.Count -gt 0) { return $p }
      if (($e.Attributes -band $reparse) -ne 0) {
        $target = $null
        try { $target = @($e.Target)[0] } catch { }
        $why = Test-LinkTarget $e.FullName ([string]$target) $Inside
        if ($why) { return $why }
        continue
      }
      if ($e -is [System.IO.DirectoryInfo]) { $stack.Push($e) }
    }
  }
  return @()
}

# Pure: what the folder check reads. Recurse = the whole tree under it; Optional = skipped when missing; Nearest = when
# missing, the nearest folder above it that exists (where pnpm would create it, so it gets that folder's rights).
# The daemon runs node, which loads the repo's root files, apps, packages and node_modules (whose files are hard links
# into pnpm's store, so the store must be private too: every later pnpm install adds files there). The launchers live in
# scripts. pnpm.cmd from npm runs node from PATH and loads its own package next to it.
function New-PlanItem([string]$Path, [bool]$Recurse, [bool]$Optional, [bool]$Nearest, [string]$Inside) {
  [pscustomobject]@{ Path = $Path; Recurse = $Recurse; Optional = $Optional; Nearest = $Nearest; Inside = $Inside }
}
function Get-CheckPlan([string]$Repo, [string]$Pnpm, [string]$Node, [string]$Store) {
  $plan = @()
  $plan += New-PlanItem $Repo $false $false $false $Repo
  foreach ($d in 'scripts', 'apps', 'packages', 'node_modules') {
    $plan += New-PlanItem ([System.IO.Path]::Combine($Repo, $d)) $true $false $false $Repo
  }
  foreach ($f in 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', '.npmrc') {
    $plan += New-PlanItem ([System.IO.Path]::Combine($Repo, $f)) $false $true $false $Repo
  }
  if ($Pnpm) {
    $pd = [System.IO.Path]::GetDirectoryName($Pnpm)
    $pkg = [System.IO.Path]::Combine([System.IO.Path]::Combine($pd, 'node_modules'), 'pnpm')
    $plan += New-PlanItem $Pnpm $false $false $false $pd
    $plan += New-PlanItem $pd $false $false $false $pd
    $plan += New-PlanItem $pkg $true $true $false $pkg
  }
  if ($Node) {
    $plan += New-PlanItem $Node $false $false $false ''
    $plan += New-PlanItem ([System.IO.Path]::GetDirectoryName($Node)) $false $false $false ''
  }
  if ($Store) { $plan += New-PlanItem $Store $false $false $true '' }
  return $plan
}

# Not pure, but reads only: runs a plan from Get-CheckPlan. Returns one line per problem.
function Invoke-FolderCheck([object[]]$Plan, [string[]]$Allowed) {
  $all = @()
  foreach ($i in $Plan) {
    $p = $i.Path
    if (-not (Test-Path -LiteralPath $p)) {
      if ($i.Optional) { continue }
      if ($i.Nearest) {
        $up = $p
        while ($up -and -not (Test-Path -LiteralPath $up)) { $up = [System.IO.Path]::GetDirectoryName($up) }
        if (-not $up) { $all += ($p + ': missing, and no folder above it exists'); continue }
        $p = $up
      }
    }
    if ($i.Recurse) { $all += @(Find-TreeProblems $p $Allowed $i.Inside) } else { $all += @(Get-PathProblems $p $Allowed) }
  }
  return $all
}

# Pure: the store folder from the output of `pnpm store path` (the last line that is a local absolute path; pnpm may
# print an update notice around it). $null when there is none.
function Select-StorePath([string[]]$Lines) {
  $found = $null
  foreach ($l in $Lines) {
    $t = ([string]$l).Trim()
    if (($t -match '^[A-Za-z]:\\') -and ($t.IndexOfAny([System.IO.Path]::GetInvalidPathChars()) -lt 0)) { $found = $t }
  }
  return $found
}

# Pure: whether Path is Folder or inside it (case-insensitive, whole folder names only).
function Test-UnderFolder([string]$Path, [string]$Folder) {
  if ((-not $Path) -or (-not $Folder)) { return $false }
  $p = [System.IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
  $f = [System.IO.Path]::GetFullPath($Folder).TrimEnd('\') + '\'
  return $p.StartsWith($f, [System.StringComparison]::OrdinalIgnoreCase)
}

# The pnpm the launcher calls: an absolute .cmd or .exe outside the repo folder (a pnpm.cmd dropped in the repo root is
# never used). Returns $null when it is fine, else the reason.
function Test-LauncherPath([string]$Path, [string]$Repo, [string]$What = 'pnpm') {
  if (-not $Path) { return ($What + ' was not found on PATH (run start.cmd once first)') }
  if (-not [System.IO.Path]::IsPathRooted($Path) -or $Path.StartsWith('\\')) { return ($What + ' path is not a local absolute path: ' + $Path) }
  $full = [System.IO.Path]::GetFullPath($Path)
  $ext = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
  if (($ext -ne '.cmd') -and ($ext -ne '.exe')) { return ($What + ' path is not a .cmd or .exe: ' + $full) }
  $root = [System.IO.Path]::GetFullPath($Repo).TrimEnd('\') + '\'
  if ($full.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { return ($What + ' resolves inside the repo folder: ' + $full) }
  return $null
}

# The node.exe the launcher puts first on PATH (so the node checked at install is the node that runs the daemon and
# pnpm.cmd): the same rule as pnpm, an .exe, and not at a drive root (its folder goes on PATH). $null when fine.
function Test-NodePath([string]$Path, [string]$Repo) {
  $why = Test-LauncherPath $Path $Repo 'node'
  if ($why) { return $why }
  $full = [System.IO.Path]::GetFullPath($Path)
  if ([System.IO.Path]::GetExtension($full).ToLowerInvariant() -ne '.exe') { return ('node path is not an .exe: ' + $full) }
  if ([System.IO.Path]::GetDirectoryName($full).EndsWith('\')) { return ('node.exe is at a drive root: ' + $full) }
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

# What to tell the owner when the folder check fails. Store: pnpm's store folder (or $null); UserProfile: %USERPROFILE%.
function Get-AclFixHint([string]$Repo, [string]$Store, [string]$UserProfile) {
  $out = @(
    'Another account on this PC can change files the task would run as you at every logon, so install refuses.',
    'Easiest fix: move the clone under your profile with migrate.cmd (%USERPROFILE%\Mira) and run start.cmd there once;',
    'only you, SYSTEM and Administrators can write there, and pnpm keeps its store under your profile too.',
    'To keep the clone where it is (as yourself, no admin needed when you own the folders), then run install again:'
  )
  $n = 1
  if ($Store -and -not (Test-UnderFolder $Store $UserProfile) -and -not (Test-UnderFolder $Store $Repo)) {
    $out += @(
      ('  ' + $n + '. pnpm''s store (' + $Store + ') is outside your profile. The files in node_modules are hard links into it'),
      '     and share its rights, and every pnpm install (start.cmd runs one) adds new ones, so the icacls lines below are',
      '     not enough on their own. Give pnpm a private store, then delete node_modules and run start.cmd:',
      '       pnpm config set store-dir "%LOCALAPPDATA%\pnpm\store"'
    )
    $n++
  }
  $out += @(
    ('  ' + $n + '. icacls "' + $Repo + '" /inheritance:d'),
    ('     icacls "' + $Repo + '" /remove:g *S-1-5-11 *S-1-5-32-545 *S-1-1-0 *S-1-5-4'),
    '     (the first copies the inherited entries onto the folder, the second removes Authenticated Users, Users,',
    '     Everyone and INTERACTIVE; a big node_modules takes a minute).',
    'A path outside the clone (node, pnpm, the store) that still fails needs the same two icacls lines, or a reinstall',
    'of that tool under your profile or Program Files.'
  )
  return $out
}

# The task definition as XML (the Task Scheduler 1.2 schema).
function Get-TaskXml([string]$User, [string]$Wscript, [string]$Vbs, [string]$Pnpm, [string]$NodeDir, [string]$WorkDir) {
  $u = Esc $User
  $cmd = Esc $Wscript
  $taskArgs = Esc ('//B //Nologo "' + $Vbs + '" "' + $Pnpm + '" "' + $NodeDir + '"')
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
