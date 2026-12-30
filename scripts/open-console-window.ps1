<#
.SYNOPSIS
  Open the WorkBuddy Dispatcher Control Console in a standalone, Chrome-isolated Edge App window.
#>
param(
  [int]$Port = 18765
)

$url = "http://127.0.0.1:$Port"
$profileDir = Join-Path $env:USERPROFILE ".workbuddy-dispatcher\edge-console-profile"
$edgeCandidates = @(
  (Join-Path ${env:ProgramFiles(x86)} "Microsoft\Edge\Application\msedge.exe"),
  (Join-Path $env:ProgramFiles "Microsoft\Edge\Application\msedge.exe")
)
$edge = $edgeCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

if ($edge) {
  Start-Process -FilePath $edge -ArgumentList @(
    "--app=$url",
    "--user-data-dir=$profileDir",
    "--window-size=980,760"
  )
} else {
  Start-Process $url
}
