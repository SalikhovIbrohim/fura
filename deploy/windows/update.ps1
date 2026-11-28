<#
.SYNOPSIS
  Updates Safar on this machine to the newest version of the main branch.

.DESCRIPTION
  Stops the service, takes the new code, installs the packages, builds, starts the service again and waits
  until the application answers. The database is brought up to date by the application itself when it starts.
  Run in PowerShell as administrator:

    powershell -ExecutionPolicy Bypass -File C:\safar\app\deploy\windows\update.ps1

  The service is started again even when a step fails, so that a failed update does not leave the
  application switched off without anybody noticing; the message then says which step failed.
#>
param(
    [string]$App = 'C:\safar\app',
    [string]$Service = 'SafarApp',
    [string]$Health = 'http://127.0.0.1:3100/api/health'
)

function Invoke-Step {
    param([string]$Name, [scriptblock]$Action)
    Write-Host ""
    Write-Host "== $Name" -ForegroundColor Cyan
    & $Action
    if ($LASTEXITCODE -ne 0) { throw "The step '$Name' failed (exit code $LASTEXITCODE)." }
}

if (-not (Test-Path -LiteralPath (Join-Path $App 'package.json'))) {
    Write-Host "Safar is not in $App. Pass the folder with -App." -ForegroundColor Red
    exit 1
}

Set-Location -LiteralPath $App
$failed = $null
$before = (& git rev-parse --short HEAD)

Write-Host "== Stopping the service $Service" -ForegroundColor Cyan
Stop-Service -Name $Service -ErrorAction SilentlyContinue

try {
    Invoke-Step 'Taking the new code' { git pull --ff-only }
    Invoke-Step 'Installing the packages' { npm ci }
    Invoke-Step 'Building' { npm run build }
}
catch {
    $failed = $_.Exception.Message
}

Write-Host ""
Write-Host "== Starting the service $Service" -ForegroundColor Cyan
Start-Service -Name $Service

$answer = $null
for ($try = 1; $try -le 30; $try++) {
    Start-Sleep -Seconds 2
    try {
        $answer = Invoke-RestMethod -Uri $Health -TimeoutSec 5
        if ($answer.status -eq 'ok') { break }
    }
    catch { $answer = $null }
}

$after = (& git rev-parse --short HEAD)
Write-Host ""
if ($failed) {
    Write-Host "NOT UPDATED: $failed" -ForegroundColor Red
    Write-Host "The service was started again. Send the text above to the developer." -ForegroundColor Red
    exit 1
}
if (-not $answer -or $answer.status -ne 'ok') {
    Write-Host "The new version ($after) was built, but the application does not answer at $Health." -ForegroundColor Red
    Write-Host "Look at the newest file in C:\safar\logs and send its last lines to the developer." -ForegroundColor Red
    exit 1
}
Write-Host "Updated: $before -> $after. The application answers, the database is up." -ForegroundColor Green
