#Requires -Version 5.1
<#
.SYNOPSIS
  Puts a copy of the database back, or only checks that a copy can be put back.

.DESCRIPTION
  A thin wrapper around deploy\restore.mjs (see there). The copy is never restored into the live database: it goes
  into a new one, which is compared with what the migrations make (tables, constraints, unique indexes, triggers,
  functions), the rules of the journal are tried in it, and the application role is given its rights there.

  -Check    The application is also started on the restored copy; then the scratch database is deleted again.
            Nothing that is in use is touched, the service keeps running.

              powershell -ExecutionPolicy Bypass -File deploy\windows\restore.ps1 -From "C:\safar\backups\safar-20261202-030000.dump" -Check

  -Replace  The service is stopped, the checked copy takes the place of the live database (which is kept under
            the name <database>_before_restore_<time>), and the service is started and must answer. With -Commit
            the code goes back to that version first and is built: the way back after an update that changed the
            database. Migrations the copy lacks (a copy older than the code) are applied by the owner before the
            service starts. If the restore fails, the live database is as it was and the service is started again.

              powershell -ExecutionPolicy Bypass -File deploy\windows\restore.ps1 -From "<copy>" -Replace

  <copy> is a .dump made by backup.ps1, the encrypted .dump.enc that left the machine (the passphrase is
  BACKUP_PASSPHRASE of the settings file), or any one of the parts a big copy was sent in through Telegram.

  Asks for the password of the PostgreSQL administrator ("postgres"): a database is to be created.

.PARAMETER From
  The copy to restore.

.PARAMETER Commit
  With -Replace: the version of the code (a commit) to go back to before the service is started.

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Service
  The name of the Windows service. Default SafarApp.

.PARAMETER NoService
  With -Replace: neither stop nor start a service (a machine that has none yet).

.PARAMETER Yes
  With -Replace: do not ask for the confirmation.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$From,
    [switch]$Check,
    [switch]$Replace,
    [string]$Commit,
    [string]$Root,
    [string]$Service = 'SafarApp',
    [switch]$NoService,
    [switch]$Yes
)

. "$PSScriptRoot\common.ps1"

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Settings -Layout $layout
    if ([bool]$Check -eq [bool]$Replace) { throw (T 'restore.one-mode') }
    if ($Commit -and (-not $Replace)) { throw (T 'restore.commit-needs-replace') }
    if (-not (Test-Path -LiteralPath $From)) { throw (T 'restore.no-file' $From) }
    $copy = (Resolve-Path -LiteralPath $From).ProviderPath
    $restoreScript = [IO.Path]::Combine($layout.App, 'deploy', 'restore.mjs')
    # Asked now: after going back to a version from before these scripts there is nothing in the checkout to ask.
    $address = Get-AppAddress -Layout $layout
    $restoreLog = [IO.Path]::Combine($layout.Logs, 'update.log')

    $asked = $false
    try {
        if ($Check) {
            $asked = Request-PostgresPassword
            & node $restoreScript '--settings' $layout.Settings '--from' $copy '--check' | Out-Host
            if ($LASTEXITCODE -ne 0) { throw (T 'restore.check-failed') }
            Write-Host ''
            Write-Host (T 'restore.check-done') -ForegroundColor Green
            return
        }

        $hasService = $false
        if ((-not $NoService) -and (Get-Service -Name $layout.Service -ErrorAction SilentlyContinue)) { $hasService = $true }
        # Whether the version the code will be at knows the two roles and the command "migrate" (the versions
        # before these scripts do not: they apply the migrations themselves when the server starts, as one role).
        $knowsRoles = $true
        # The migrations the version to go back to has a file for: a copy that holds any other is refused by
        # restore.mjs before anything is touched (that version would not start on it).
        $knownArgument = @()
        if ($Commit) {
            Assert-Tool -Name 'git' -HintKey 'common.no-git'
            Push-Location -LiteralPath $layout.App
            try {
                & git rev-parse --verify --quiet ($Commit + '^{commit}') | Out-Null
                if ($LASTEXITCODE -ne 0) { throw (T 'restore.no-commit' $Commit) }
                $listed = Get-Git -Arguments @('ls-tree', '--name-only', $Commit, '--', 'server/src/admin/app-role.ts')
                if (-not $listed) { $knowsRoles = $false }
                $files = @(& git ls-tree --name-only ($Commit + ':server/migrations'))
                $filesCode = $LASTEXITCODE
                $names = @()
                foreach ($line in $files) {
                    if (([string]$line).Trim() -like '*.sql') { $names += ([string]$line).Trim() }
                }
                if (($filesCode -eq 0) -and ($names.Count -gt 0)) { $knownArgument = @('--known-migrations', ($names -join ',')) }
            }
            finally { Pop-Location }
            if (-not $knowsRoles) {
                # Such a version cannot run as the restricted role: said now, before anything is touched.
                $split = Get-State -Layout $layout -Question 'split'
                if (($null -eq $split) -or ($split.Count -eq 0) -or ([string]$split[0] -ne 'no')) { throw (T 'restore.commit-too-old' $Commit) }
            }
        }
        if (-not $Yes) {
            Write-Host (T 'restore.warning' $copy) -ForegroundColor Yellow
            $answer = Read-Host (T 'restore.confirm')
            if (($answer -ne 'yes') -and ($answer -ne (T 'restore.confirm-word'))) { throw (T 'restore.cancelled') }
        }
        $asked = Request-PostgresPassword

        # A service that was left disabled (an update that failed after it changed the database) stays so if the
        # copy cannot be put back: it could not run anyway.
        $wasDisabled = $false
        if ($hasService) {
            Write-Step (T 'update.stopping' $layout.Service)
            $wasDisabled = ((Get-ServiceStartMode -Name $layout.Service) -eq 'Disabled')
            # So that it stays stopped: a version that fails when it starts is started again by Windows, and here
            # that would be the newer code on the database that was just put back.
            Stop-SafarService -Name $layout.Service
        }
        Write-Step (T 'restore.restoring')
        & node $restoreScript '--settings' $layout.Settings '--from' $copy '--replace' @knownArgument | Out-Host
        if ($LASTEXITCODE -ne 0) {
            # The live database was not touched: the application goes on with it, if it was running.
            $again = T 'restore.service-left-stopped' $layout.Service
            if ($hasService -and (-not $wasDisabled)) {
                try {
                    Start-SafarService -Name $layout.Service
                    $again = T 'restore.service-started-again' $layout.Service
                }
                catch { $again = T 'restore.service-not-started' $layout.Service }
            }
            if (-not $hasService) { $again = '' }
            throw (T 'restore.replace-failed' $again)
        }
        Add-LogLine -Path $restoreLog -Text ('Restored the database from ' + $copy)
        # The administrator's password was for creating and renaming databases: the build and the programs it
        # starts (the scripts of the packages) are not given it.
        if ($asked) {
            Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
            $asked = $false
        }

        if ($Commit) {
            Write-Step (T 'restore.going-to-commit' $Commit)
            Push-Location -LiteralPath $layout.App
            try {
                $head = Get-Git -Arguments @('rev-parse', 'HEAD')
                $wanted = Get-Git -Arguments @('rev-parse', ($Commit + '^{commit}'))
                $install = $false
                if ($head -ne $wanted) {
                    $changed = Get-Git -Arguments @('diff', '--name-only', $head, $wanted, '--', 'package.json', 'package-lock.json', 'server/package.json', 'web/package.json')
                    if ($changed) { $install = $true }
                    Invoke-Native -File 'git' -Arguments @('reset', '--keep', $wanted)
                }
                # Also when an earlier "npm ci" was cut off, or the packages are of another version.
                if (-not (Test-PackagesInstalled -Layout $layout)) { $install = $true }
            }
            finally { Pop-Location }
            Invoke-Build -Layout $layout -Install $install
            Write-Utf8File -Path $layout.StateFile -Text $wanted
            Add-LogLine -Path $restoreLog -Text ('Went back to the version ' + $wanted)
        }

        # A copy made by an older version than the code that is here lacks its newer migrations, and the service
        # (the application role) could not apply them. The owner does, and gives the application role its rights.
        if ($knowsRoles -and (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'server', 'dist', 'admin', 'cli.js')))) {
            Write-Step (T 'update.migrating')
            $migrateCode = Invoke-AdminCli -Layout $layout -Arguments @('migrate') -AsOwner
            if ($migrateCode -ne 0) { throw (T 'update.migrate-failed' $migrateCode) }
        }

        if ($hasService) {
            Write-Step (T 'update.starting' $layout.Service)
            Start-SafarService -Name $layout.Service
            if (-not (Wait-Application -Layout $layout -Address $address)) {
                Show-ServiceLogTail -Layout $layout
                throw (T 'restore.silent' $layout.Logs $layout.Service)
            }
        }
        Write-Host ''
        Write-Host (T 'restore.replace-done') -ForegroundColor Green
    }
    finally {
        if ($asked) { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
    }
}
