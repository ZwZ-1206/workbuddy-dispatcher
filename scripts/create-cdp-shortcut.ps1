<#
.SYNOPSIS
  Create / update Desktop and Start Menu shortcuts for WorkBuddy with --remote-debugging-port=9222.
.DESCRIPTION
  Zero hardcoded user paths: automatically locates WorkBuddy.exe via Windows Uninstall registry
  or standard install directories (can also be overridden via -ExePath or WORKBUDDY_EXE_PATH).
#>
param(
  [string]$ExePath = $env:WORKBUDDY_EXE_PATH,
  [int]$Port = 9222,
  [ValidateSet("cn", "ai")]
  [string]$Edition = "cn"
)

$ErrorActionPreference = "Stop"

function Resolve-WorkBuddyExe([string]$ed) {
  $roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  $items = Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match "WorkBuddy" }
  foreach ($it in $items) {
    $name = [string]$it.DisplayName
    $isAi = $name -match "WorkBuddy\s*AI"
    if (($ed -eq "ai" -and -not $isAi) -or ($ed -ne "ai" -and $isAi)) { continue }
    if ($it.DisplayIcon) {
      $p = ([string]$it.DisplayIcon).Split(",")[0].Trim('"').Trim()
      if ($p -and (Test-Path -LiteralPath $p)) { return $p }
    }
    if ($it.InstallLocation) {
      $exeName = if ($isAi) { "WorkBuddyAI.exe" } else { "WorkBuddy.exe" }
      $p = Join-Path ([string]$it.InstallLocation).Trim('"') $exeName
      if (Test-Path -LiteralPath $p) { return $p }
    }
  }

  $candidates = if ($ed -eq "ai") {
    @(
      (Join-Path $env:LOCALAPPDATA "Programs\WorkBuddyAI\WorkBuddyAI.exe"),
      (Join-Path $env:LOCALAPPDATA "Programs\WorkBuddy AI\WorkBuddyAI.exe"),
      (Join-Path $env:ProgramFiles "WorkBuddyAI\WorkBuddyAI.exe")
    )
  } else {
    @(
      (Join-Path $env:LOCALAPPDATA "Programs\WorkBuddy\WorkBuddy.exe"),
      (Join-Path $env:ProgramFiles "WorkBuddy\WorkBuddy.exe"),
      (Join-Path $env:USERPROFILE "WorkBuddy\WorkBuddy.exe")
    )
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  return $null
}

if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
  $ExePath = Resolve-WorkBuddyExe $Edition
}
if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath)) {
  throw "Could not auto-detect WorkBuddy executable. Pass -ExePath or set WORKBUDDY_EXE_PATH."
}

$cdpFlag = "--remote-debugging-port=$Port"
$workDir = Split-Path -Parent $ExePath
$shell = New-Object -ComObject WScript.Shell
$results = @()

function Set-CdpShortcut([string]$lnkPath) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = $ExePath
  $sc.WorkingDirectory = $workDir
  $sc.IconLocation = "$ExePath,0"
  $existingArgs = [string]$sc.Arguments
  if ($existingArgs -notmatch "--remote-debugging-port=") {
    $sc.Arguments = ($existingArgs.Trim() + " " + $cdpFlag).Trim()
  } else {
    $sc.Arguments = [regex]::Replace($existingArgs, "--remote-debugging-port=\d+", $cdpFlag)
  }
  $sc.Save()
  return $lnkPath
}

# 1. Desktop shortcut
$desktop = [Environment]::GetFolderPath("Desktop")
$desktopName = if ($Edition -eq "ai") { "WorkBuddy AI (CDP).lnk" } else { "WorkBuddy (CDP).lnk" }
$desktopLnk = Join-Path $desktop $desktopName
$results += [PSCustomObject]@{ Scope = "Desktop"; Path = (Set-CdpShortcut $desktopLnk); Status = "Created/Updated" }

# 2. User Start Menu shortcut (always writable without UAC)
$userStartMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$startName = if ($Edition -eq "ai") { "WorkBuddy AI.lnk" } else { "WorkBuddy.lnk" }
$userStartLnk = Join-Path $userStartMenu $startName
$results += [PSCustomObject]@{ Scope = "UserStartMenu"; Path = (Set-CdpShortcut $userStartLnk); Status = "Created/Updated" }

# 3. Also update existing All-Users Start Menu shortcut if writable
$commonStartLnk = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\$startName"
if (Test-Path -LiteralPath $commonStartLnk) {
  try {
    $results += [PSCustomObject]@{ Scope = "CommonStartMenu"; Path = (Set-CdpShortcut $commonStartLnk); Status = "Updated" }
  } catch {
    $results += [PSCustomObject]@{ Scope = "CommonStartMenu"; Path = $commonStartLnk; Status = "Skipped (requires Admin; User Start Menu shortcut created instead)" }
  }
}

Write-Host "WorkBuddy Exe: $ExePath"
Write-Host "CDP Argument : $cdpFlag"
$results | Format-Table -AutoSize
