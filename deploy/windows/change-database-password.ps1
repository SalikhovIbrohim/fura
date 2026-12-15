#Requires -Version 5.1
<#
.SYNOPSIS
  Gives a database role of Trucknote a new password and writes it into the settings file that names the role.

.DESCRIPTION
  The role changes its own password (no PostgreSQL administrator is needed), the file that holds its connection
  is rewritten (the file as it was is kept beside it as <name>.<time>.bak), and the service is restarted and
  must answer. deploy\database-roles.mjs does the work; the password itself is printed nowhere.

    powershell -ExecutionPolicy Bypass -File deploy\windows\change-database-password.ps1 -Which app

.PARAMETER Which
  "app": the role the application connects as (DATABASE_URL of safar.env). "owner": the role that owns the tables
  (MIGRATION_DATABASE_URL of safar-owner.env; with one role only, the same as "app").

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Service
  The name of the Windows service. Default SafarApp.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet('app', 'owner')][string]$Which,
    [string]$Root,
    [string]$Service = 'SafarApp'
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Settings -Layout $layout

    Write-Step (T 'password.changing' $Which)
    & node ([IO.Path]::Combine($layout.App, 'deploy', 'database-roles.mjs')) '--settings' $layout.Settings '--new-password' $Which | Out-Host
    if ($LASTEXITCODE -ne 0) { throw (T 'password.failed') }

    if (Get-Service -Name $layout.Service -ErrorAction SilentlyContinue) {
        Write-Step (T 'harden.restarting' $layout.Service)
        Restart-Service -Name $layout.Service -Force
        if (-not (Wait-Application -Layout $layout)) { throw (T 'password.silent' $layout.Logs $layout.Service) }
    }
    Write-Host ''
    Write-Host (T 'password.done') -ForegroundColor Green
}
