#Requires -Version 5.1
<#
.SYNOPSIS
  Makes the daily copy of the database a task of the Windows Task Scheduler.

.DESCRIPTION
  Registers the task "Safar backup": every day at the time given (03:00 unless said) it runs backup.ps1 as the
  system account, whether anybody is signed in or not. Safe to run again: the task is replaced by the same task.
  Then it makes one copy at once, so that a mistake in the settings shows now and not tomorrow at night.

    powershell -ExecutionPolicy Bypass -File deploy\windows\schedule-backup.ps1

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER At
  The time of day, as HH:mm. Default 03:00.

.PARAMETER NoRun
  Do not make a copy now.
#>
[CmdletBinding()]
param(
    [string]$Root,
    [string]$At = '03:00',
    [switch]$NoRun
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root
    Assert-Node
    Assert-Settings -Layout $layout
    if ($At -notmatch '^([01]\d|2[0-3]):[0-5]\d$') { throw (T 'schedule.bad-time' $At) }

    $wrapper = [IO.Path]::Combine($PSScriptRoot, 'backup.ps1')
    $argument = '-NoProfile -ExecutionPolicy Bypass -File "' + $wrapper + '" -Root "' + $layout.Root + '"'
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument -WorkingDirectory $layout.App
    $trigger = New-ScheduledTaskTrigger -Daily -At ([datetime]::ParseExact($At, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture))
    # As the system account: it may read the settings, and needs no password that could run out.
    $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
    # A machine that was off at the time makes the copy when it is on again; a copy that hangs is stopped.
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $layout.BackupTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Safar: the daily copy of the database (deploy\windows\backup.ps1).' -Force | Out-Null
    Write-Host (T 'schedule.done' $layout.BackupTask $At) -ForegroundColor Green

    if (-not $NoRun) {
        Write-Step (T 'schedule.first-copy')
        $arguments = @([IO.Path]::Combine($layout.App, 'deploy', 'backup.mjs'), '--settings', $layout.Settings, '--default-folder', $layout.Backups, '--log', [IO.Path]::Combine($layout.Logs, 'backup.log'))
        & node @arguments | Out-Host
        $exitCode = $LASTEXITCODE
        if ($exitCode -eq 1) { throw (T 'schedule.copy-failed') }
        if ($exitCode -ne 0) { Write-Host (T 'schedule.copy-not-sent') -ForegroundColor Yellow }
    }
}
