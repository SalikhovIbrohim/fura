#Requires -Version 5.1
<#
.SYNOPSIS
  Lets only the administrators, the system and the service read the files with secrets.

.DESCRIPTION
  The folder <Root>\config (the settings with the database passwords and the token of the bot, the owner's
  connection, the key of the Google service account, the rclone configuration) and the folder with the copies of
  the database (<Root>\backups) stop inheriting permissions and are given to the system account and the
  administrators only. A folder for the copies named in BACKUP_DIR is not touched: it may hold other things.
  A service that runs as another account than the system is given read access to exactly what it reads: the
  settings file and the key file, never the owner's file. A key file kept outside the config folder is protected
  the same way. Safe to run again.

    powershell -ExecutionPolicy Bypass -File deploy\windows\protect-secrets.ps1

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Service
  The name of the Windows service. Default SafarApp.
#>
[CmdletBinding()]
param(
    [string]$Root,
    [string]$Service = 'SafarApp'
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Settings -Layout $layout

    $systemFull = $script:SidSystem + ':(OI)(CI)F'
    $administratorsFull = $script:SidAdministrators + ':(OI)(CI)F'

    # The account of the service, when it is not the system itself (which is granted everything below).
    $account = Get-ServiceAccount -Name $layout.Service
    $serviceReads = $false
    if ($account -and ($account -ne 'LocalSystem') -and ($account -notmatch '^NT AUTHORITY\\(SYSTEM|LocalSystem)$')) { $serviceReads = $true }

    $folders = @($layout.Config)
    if (Test-Path -LiteralPath $layout.Backups) { $folders += $layout.Backups }

    foreach ($folder in $folders) {
        if (-not (Test-Path -LiteralPath $folder)) { continue }
        Write-Step (T 'protect.folder' $folder)
        # The folder: no inherited permissions, the system and the administrators only.
        Invoke-Native -File 'icacls.exe' -Arguments @($folder, '/inheritance:r', '/grant:r', $systemFull, $administratorsFull)
        # What is in it: only what the folder gives, whatever was granted to a file by hand before.
        if (@(Get-ChildItem -LiteralPath $folder -Force).Count -gt 0) {
            Invoke-Native -File 'icacls.exe' -Arguments @(([IO.Path]::Combine($folder, '*')), '/reset', '/T', '/C', '/Q')
        }
    }

    # A folder for the copies that the admin named himself (BACKUP_DIR) may hold other things: it is not touched.
    $custom = Get-State -Layout $layout -Question 'backup-folder'
    if ($null -ne $custom -and $custom.Count -gt 0) {
        Write-Host ''
        Write-Host (T 'protect.custom-backups' ([string]$custom[0])) -ForegroundColor Yellow
    }

    $keyFile = $null
    $answer = Get-State -Layout $layout -Question 'key-file'
    if ($null -ne $answer -and $answer.Count -gt 0) { $keyFile = [string]$answer[0] }
    if ($keyFile -and (Test-Path -LiteralPath $keyFile)) {
        $inside = ([IO.Path]::GetFullPath($keyFile)).StartsWith($layout.Config + '\', [StringComparison]::OrdinalIgnoreCase)
        if (-not $inside) {
            Write-Step (T 'protect.file' $keyFile)
            Invoke-Native -File 'icacls.exe' -Arguments @($keyFile, '/inheritance:r', '/grant:r', ($script:SidSystem + ':F'), ($script:SidAdministrators + ':F'))
        }
    }

    if ($serviceReads) {
        Write-Step (T 'protect.service' $account)
        # Into the folder, and the two files the application reads. Not the owner's file.
        Invoke-Native -File 'icacls.exe' -Arguments @($layout.Config, '/grant', ($account + ':(RX)'))
        Invoke-Native -File 'icacls.exe' -Arguments @($layout.Settings, '/grant', ($account + ':(R)'))
        if ($keyFile -and (Test-Path -LiteralPath $keyFile)) {
            Invoke-Native -File 'icacls.exe' -Arguments @($keyFile, '/grant', ($account + ':(R)'))
        }
    }

    Write-Host ''
    Write-Host (T 'protect.done') -ForegroundColor Green
}
