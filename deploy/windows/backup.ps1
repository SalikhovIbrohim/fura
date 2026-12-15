#Requires -Version 5.1
<#
.SYNOPSIS
  Makes a copy of the Trucknote database now, and sends it off the machine when the settings say where to.

.DESCRIPTION
  A thin wrapper around deploy\backup.mjs (see there for everything it does): one compressed file in
  <Root>\backups (or BACKUP_DIR of the settings file), read back before it counts, old copies deleted by
  BACKUP_KEEP_DAYS, the new one sent to BACKUP_RCLONE_REMOTE and/or BACKUP_TELEGRAM_CHAT_ID. Every run adds a line
  to <Root>\logs\backup.log. The Task Scheduler runs this once a day (schedule-backup.ps1).

    powershell -ExecutionPolicy Bypass -File deploy\windows\backup.ps1

  Exit code 0: the copy was made (and sent, when sending is set up). 1: no copy. 3: made, but not sent everywhere.

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER NoOffsite
  Only the copy on this machine: nothing is sent anywhere.

.PARAMETER Status
  Make nothing: say how old the newest copy is. Exit code 1 when there is none or it is older than two days.
#>
[CmdletBinding()]
param(
    [string]$Root,
    [switch]$NoOffsite,
    [switch]$Status
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    $layout = Get-SafarLayout -Root $Root
    Assert-Node
    Assert-Settings -Layout $layout
    $arguments = @([IO.Path]::Combine($layout.App, 'deploy', 'backup.mjs'), '--settings', $layout.Settings, '--default-folder', $layout.Backups)
    if ($Status) { $arguments += '--status' }
    else {
        $arguments += @('--log', [IO.Path]::Combine($layout.Logs, 'backup.log'))
        if ($NoOffsite) { $arguments += '--no-offsite' }
    }
    & node @arguments | Out-Host
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { exit $exitCode }
}
