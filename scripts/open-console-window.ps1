<#
.SYNOPSIS
  Open the WorkBuddy Dispatcher Control Console in a standalone, Chrome-isolated Edge App window.
.EXAMPLE
  .\scripts\open-console-window.ps1 -Url "http://127.0.0.1:18765/#k=<your-key>"
#>
param(
  [string]$Url = "",
  [int]$Port = 18765,
  [string]$Key = ""
)

if (-not $Url) {
  if (-not $Key -or $Key -notmatch '^[0-9a-fA-F]{16,}$') {
    Write-Error "Missing or invalid console access key (#k=...). Call MCP tool 'open_workbuddy_console' first and pass -Url `"http://127.0.0.1:18765/#k=...`" (or a hex -Key)."
    exit 1
  }
  $Url = "http://127.0.0.1:${Port}/#k=${Key}"
} elseif ($Url -notmatch '^http://(127\.0\.0\.1|localhost):\d+/[A-Za-z0-9/?#&=_.-]*[#&]k=[0-9a-fA-F]{16,}(?:&[A-Za-z0-9=_.-]*)?$') {
  Write-Error "Provided -Url must be a local loopback URL with a valid #k=... access key fragment from 'open_workbuddy_console'."
  exit 1
}

$profileDir = Join-Path $env:USERPROFILE ".workbuddy-dispatcher\edge-console-profile"
$edgeCandidates = @(
  (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
  (Join-Path ${env:ProgramFiles} "Microsoft\Edge\Application\msedge.exe")
)
$edge = $edgeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

if ($edge) {
  Start-Process -FilePath $edge -ArgumentList @(
    "--app=$Url",
    "--user-data-dir=`"$profileDir`"",
    "--window-size=980,760"
  )
} else {
  Start-Process $Url
}
