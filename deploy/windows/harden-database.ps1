#Requires -Version 5.1
<#
.SYNOPSIS
  Makes the application connect to the database as a restricted role, and keeps the owner's connection apart.

.DESCRIPTION
  An installation whose one database role owns the tables and runs the application gets a second role,
  "<role>_app", that only reads and writes rows: it cannot change the schema, truncate a table, switch a trigger
  off, or delete from the journal. deploy\database-roles.mjs does the work:
    - the owner's connection moves to <Root>\config\safar-owner.env, which only the deploy scripts read;
    - the new role is made and given its rights;
    - DATABASE_URL of safar.env is pointed at it (the file as it was is kept beside it).
  Then the service is restarted and must answer. If it does not, the settings file is put back as it was and the
  service is started again as before. Safe to run again: with two roles in place it only renews the rights.

  Asks for the password of the PostgreSQL administrator ("postgres"): a role is to be made.

    powershell -ExecutionPolicy Bypass -File deploy\windows\harden-database.ps1

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Service
  The name of the Windows service. Default SafarApp.

.PARAMETER AppRole
  The name of the application role. Default: the name of the owner's role with "_app" added (safar_app).
#>
[CmdletBinding()]
param(
    [string]$Root,
    [string]$Service = 'SafarApp',
    [string]$AppRole
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Settings -Layout $layout
    if (-not (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'server', 'dist', 'admin', 'app-role.js')))) {
        throw (T 'harden.not-built')
    }
    $rolesScript = [IO.Path]::Combine($layout.App, 'deploy', 'database-roles.mjs')

    $split = Get-State -Layout $layout -Question 'split'
    $alreadySplit = ($null -ne $split -and $split.Count -gt 0 -and [string]$split[0] -eq 'yes')

    $asked = $false
    $kept = $null
    try {
        # With two roles in place nothing is made, so no administrator is needed.
        if (-not $alreadySplit) { $asked = Request-PostgresPassword }
        Write-Step (T 'harden.converting')
        $arguments = @($rolesScript, '--settings', $layout.Settings, '--convert')
        if ($AppRole) { $arguments += @('--app-role', $AppRole) }
        $lines = @(& node @arguments)
        $exitCode = $LASTEXITCODE
        foreach ($line in $lines) {
            if (([string]$line) -match '^Kept: (.+)$') { $kept = $Matches[1].Trim() }
            else { Write-Host $line }
        }
        if ($exitCode -ne 0) { throw (T 'harden.convert-failed') }
    }
    finally {
        if ($asked) { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
    }

    if (Get-Service -Name $layout.Service -ErrorAction SilentlyContinue) {
        Write-Step (T 'harden.restarting' $layout.Service)
        Restart-Service -Name $layout.Service -Force
        if (-not (Wait-Application -Layout $layout)) {
            if ($kept -and (Test-Path -LiteralPath $kept)) {
                # Back to the connection that worked: the file as it was before this run.
                Write-Host (T 'harden.putting-back') -ForegroundColor Yellow
                Copy-Item -LiteralPath $kept -Destination $layout.Settings -Force
                Restart-Service -Name $layout.Service -Force
                if (Wait-Application -Layout $layout) { throw (T 'harden.put-back' $layout.Logs $layout.Service) }
                throw (T 'harden.put-back-silent' $layout.Logs $layout.Service)
            }
            throw (T 'harden.silent' $layout.Logs $layout.Service)
        }
    }

    Write-Host ''
    & node $rolesScript '--settings' $layout.Settings '--status' | Out-Host
    $statusCode = $LASTEXITCODE
    Write-Host ''
    if ($statusCode -ne 0) { throw (T 'harden.not-restricted') }
    Write-Host (T 'harden.done') -ForegroundColor Green
    if ($kept) { Write-Host (T 'harden.kept' $kept) }
}
