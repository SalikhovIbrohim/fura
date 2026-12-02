#Requires -Version 5.1
<#
.SYNOPSIS
  Updates Safar on this machine to the newest version of the branch, with a way back.

.DESCRIPTION
  Run in PowerShell as administrator, from the checkout:

    cd C:\safar\app; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1

  (the "git pull" may be left out: the script pulls by itself, and starts itself again when it brought a newer
  copy of itself).

  What it does, in this order:
    1. finds out which version is running (the commit the last update wrote down; on the first run, the commit the
       checkout was at when the application was last built);
    2. stops the service and makes a copy of the database (deploy\backup.mjs, label "before-update");
    3. installs the packages if they changed, builds, applies the migrations as the owner of the tables;
    4. starts the service and waits until the application answers.

  If the new version fails or does not answer:
    - no new migration was applied: the checkout goes back to the version that ran, it is built and started again;
    - a migration was applied: the old version would refuse to start on the changed database, so nothing is started
      blindly. The service is stopped, and the script prints the command that puts the copy of the database and the
      old version back (restore.ps1), and the other way out (update again once a fixed version is published).

  Nothing optional is needed: an installation with one database role, no backup task and the old settings file is
  updated the same way. At the end the script lists the optional hardening steps that are still open.

  The last line says "updated from A to B", or "not updated" and why.

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Service
  The name of the Windows service. Default SafarApp.

.PARAMETER NoPull
  Do not run "git pull": update to what the checkout has now.

.PARAMETER SkipBackup
  Do not make the copy of the database first. Only for the case when the copy cannot be made and the update is
  needed all the same; there is then no way back for the data.

.PARAMETER Force
  Build and start again even when the version that runs is the newest.

.PARAMETER Resume
  Set by the script itself when it starts the newer copy of itself after "git pull".

.PARAMETER From
  Set by the script itself with -Resume: the version that was running before "git pull".
#>
[CmdletBinding()]
param(
    [string]$Root,
    [string]$Service = 'SafarApp',
    [switch]$NoPull,
    [switch]$SkipBackup,
    [switch]$Force,
    [switch]$Resume,
    [string]$From
)

. "$PSScriptRoot\common.ps1"

# The version that is running: what the last update wrote down; else the commit the checkout was at when the
# application was last built (the reflog of git knows it, also after a "git pull" made by hand); else what is here.
function Get-RunningCommit {
    param($Layout)
    if (Test-Path -LiteralPath $Layout.StateFile) {
        $written = ([IO.File]::ReadAllText($Layout.StateFile)).Trim()
        if ($written -match '^[0-9a-f]{40}$') {
            & git rev-parse --verify --quiet ($written + '^{commit}') | Out-Null
            if ($LASTEXITCODE -eq 0) { return $written }
        }
    }
    $built = [IO.Path]::Combine($Layout.App, 'server', 'dist', 'main.js')
    if (Test-Path -LiteralPath $built) {
        $when = (Get-Item -LiteralPath $built).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
        $found = @(& git rev-parse --verify --quiet ('HEAD@{' + $when + '}'))
        if (($LASTEXITCODE -eq 0) -and ($found.Count -gt 0) -and (([string]$found[0]).Trim() -match '^[0-9a-f]{40}$')) {
            return ([string]$found[0]).Trim()
        }
    }
    return (Get-Git -Arguments @('rev-parse', 'HEAD'))
}

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Tool -Name 'git' -HintKey 'common.no-git'
    Assert-Settings -Layout $layout
    if (-not (Get-Service -Name $layout.Service -ErrorAction SilentlyContinue)) {
        throw (T 'common.no-service' $layout.Service)
    }
    # Asked now: after going back to a version from before these scripts there is nothing in the checkout to ask.
    $address = Get-AppAddress -Layout $layout
    $updateLog = [IO.Path]::Combine($layout.Logs, 'update.log')
    $restoreScript = 'deploy\windows\restore.ps1'
    Set-Location -LiteralPath $layout.App

    $before = $From
    if (-not $before) { $before = Get-RunningCommit -Layout $layout }

    # The newest code. The application keeps running meanwhile: it does not read the sources.
    if ((-not $NoPull) -and (-not $Resume)) {
        Write-Step (T 'update.pulling')
        $headBeforePull = Get-Git -Arguments @('rev-parse', 'HEAD')
        & git pull --ff-only | Out-Host
        $pullCode = $LASTEXITCODE
        $headAfterPull = Get-Git -Arguments @('rev-parse', 'HEAD')
        if ($pullCode -ne 0) {
            if ($headAfterPull -eq $before) {
                Write-Host ''
                Write-Host (T 'update.final-not-updated' (T 'update.pull-failed') (T 'update.still-running' (Get-ShortCommit $before))) -ForegroundColor Red
                exit 1
            }
            # The code was fetched before (by hand): the update goes on with what is here.
            Write-Host (T 'update.pull-failed-continue') -ForegroundColor Yellow
        }
        elseif ($headAfterPull -ne $headBeforePull) {
            # This very script may have changed: the rest is done by the new copy of it.
            $forward = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Root', $layout.Root, '-Service', $layout.Service, '-Resume', '-From', $before)
            if ($SkipBackup) { $forward += '-SkipBackup' }
            if ($Force) { $forward += '-Force' }
            & powershell.exe @forward
            exit $LASTEXITCODE
        }
    }

    $target = Get-Git -Arguments @('rev-parse', 'HEAD')
    $beforeShort = Get-ShortCommit $before
    $targetShort = Get-ShortCommit $target

    if (($before -eq $target) -and (Test-Path -LiteralPath $layout.StateFile) -and (-not $Force)) {
        # Nothing new. The service must run all the same.
        $current = Get-Service -Name $layout.Service
        if ([string]$current.Status -ne 'Running') {
            Write-Step (T 'update.starting' $layout.Service)
            Start-Service -Name $layout.Service
        }
        $answers = Wait-Application -Layout $layout -Address $address -Seconds 60
        Write-Host ''
        try { Show-SafarChecks -Layout $layout -Steps | Out-Null }
        catch { Write-Host (T 'update.steps-failed' $_.Exception.Message) -ForegroundColor Yellow }
        Write-Host ''
        if ($answers) {
            Write-Host (T 'update.final-nothing' $targetShort) -ForegroundColor Green
            exit 0
        }
        Write-Host (T 'update.final-not-updated' (T 'update.nothing-and-silent' $targetShort) (T 'update.see-log' $layout.Logs $layout.Service)) -ForegroundColor Red
        exit 1
    }

    Write-Host (T 'update.plan' $beforeShort $targetShort)
    $packagesChange = $false
    if (-not (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'node_modules')))) { $packagesChange = $true }
    elseif ($before -ne $target) {
        $changed = Get-Git -Arguments @('diff', '--name-only', $before, $target, '--', 'package.json', 'package-lock.json', 'server/package.json', 'web/package.json')
        if ($changed) { $packagesChange = $true }
    }

    # Where the update has got to: what is safe to do about a failure depends on it.
    #   checks -> stopped -> copied -> building -> built -> migrating -> migrated -> started -> answering
    $stage = 'checks'
    $copyPath = $null
    $appliedBefore = $null
    $appliedAfter = $null
    try {
        # The names of the migrations the database has now; $null when they could not be read.
        $appliedBefore = Get-State -Layout $layout -Question 'applied'
        if ($null -eq $appliedBefore) { Write-Host (T 'update.applied-unknown') -ForegroundColor Yellow }

        if ($packagesChange) {
            # npm ci deletes the installed packages before it installs them: better to learn now, with nothing
            # changed, that the registry cannot be reached.
            Write-Step (T 'update.npm-ping')
            & npm.cmd ping | Out-Host
            if ($LASTEXITCODE -ne 0) { throw (T 'update.npm-unreachable') }
        }

        Write-Step (T 'update.stopping' $layout.Service)
        Stop-Service -Name $layout.Service -Force
        $stage = 'stopped'

        if ($SkipBackup) {
            Write-Host (T 'update.backup-skipped') -ForegroundColor Yellow
        }
        else {
            Write-Step (T 'update.copying')
            $backupArguments = @([IO.Path]::Combine($layout.App, 'deploy', 'backup.mjs'), '--settings', $layout.Settings, '--default-folder', $layout.Backups, '--label', 'before-update', '--log', [IO.Path]::Combine($layout.Logs, 'backup.log'))
            $backupLines = @(& node @backupArguments)
            $backupCode = $LASTEXITCODE
            foreach ($line in $backupLines) {
                Write-Host $line
                if (([string]$line) -match '^Copy made: (.+) \([0-9.]+ MB\)\s*$') { $copyPath = $Matches[1] }
            }
            # That line is printed only after the copy was written and read back. Exit code 3 is a complaint about
            # something after it (an old copy that could not be tidied away): it does not make this copy worse.
            if ((-not $copyPath) -or (($backupCode -ne 0) -and ($backupCode -ne 3))) { throw (T 'update.copy-failed') }
        }
        $stage = 'copied'

        $stage = 'building'
        Invoke-Build -Layout $layout -Install $packagesChange
        $stage = 'built'

        Write-Step (T 'update.migrating')
        $stage = 'migrating'
        $migrateCode = Invoke-AdminCli -Layout $layout -Arguments @('migrate') -AsOwner
        if ($migrateCode -ne 0) { throw (T 'update.migrate-failed' $migrateCode) }
        $stage = 'migrated'

        Write-Step (T 'update.starting' $layout.Service)
        Start-Service -Name $layout.Service
        $stage = 'started'
        if (-not (Wait-Application -Layout $layout -Address $address)) { throw (T 'update.silent' $targetShort) }
        $stage = 'answering'
    }
    catch {
        $reason = $_.Exception.Message
        Write-Host ''
        Write-Host ((T 'update.failed') + ' ' + $reason) -ForegroundColor Red
        Add-LogLine -Path $updateLog -Text ('FAILED at ' + $stage + ' (' + $beforeShort + ' -> ' + $targetShort + '): ' + $reason)

        # Did the new version change the database? Only then is the old version unable to run on it.
        $newMigrations = @()
        $databaseChanged = $false
        if (@('migrating', 'migrated', 'started') -contains $stage) {
            $appliedAfter = Get-State -Layout $layout -Question 'applied'
            if (($null -eq $appliedBefore) -or ($null -eq $appliedAfter)) {
                # It could not be found out: the careful answer is yes.
                $databaseChanged = $true
            }
            else {
                foreach ($name in $appliedAfter) {
                    if ($appliedBefore -notcontains $name) { $newMigrations += $name }
                }
                $databaseChanged = ($newMigrations.Count -gt 0)
            }
        }

        $outcome = ''
        if ($stage -eq 'checks') {
            # Nothing was touched: the service was never stopped.
            $outcome = T 'update.still-running' $beforeShort
        }
        elseif ($databaseChanged) {
            # The old code refuses a database that a newer version changed, and the new code does not work: nothing
            # is started blindly. The copy made a minute ago, with the service stopped, has everything.
            try { Stop-Service -Name $layout.Service -Force } catch { }
            $list = $newMigrations -join ', '
            if (-not $list) { $list = '?' }
            Write-Host ''
            Write-Host (T 'update.database-changed' $list) -ForegroundColor Yellow
            Write-Host (T 'update.way-back-restore') -ForegroundColor Yellow
            if ($copyPath) {
                Write-Host ('  powershell -ExecutionPolicy Bypass -File ' + $restoreScript + ' -From "' + $copyPath + '" -Replace -Commit ' + $before) -ForegroundColor Yellow
            }
            else {
                Write-Host ('  powershell -ExecutionPolicy Bypass -File ' + $restoreScript + ' -From "<' + (T 'update.a-copy') + '>" -Replace -Commit ' + $before) -ForegroundColor Yellow
            }
            Write-Host (T 'update.way-forward') -ForegroundColor Yellow
            Write-Host ('  cd ' + $layout.App + '; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1') -ForegroundColor Yellow
            $outcome = T 'update.stopped-on-new-schema' $layout.Service
        }
        else {
            try {
                if (@('building', 'built', 'migrating', 'migrated', 'started') -contains $stage) {
                    Write-Step (T 'update.going-back' $beforeShort)
                    # A new version that was started and crashes is started again by the service itself.
                    try { Stop-Service -Name $layout.Service -Force } catch { }
                    if ($before -ne $target) {
                        # The branch itself goes back, so that the next "git pull" brings the new version again.
                        Invoke-Native -File 'git' -Arguments @('reset', '--keep', $before)
                    }
                    Invoke-Build -Layout $layout -Install $packagesChange
                }
                Start-Service -Name $layout.Service
                if (-not (Wait-Application -Layout $layout -Address $address)) { throw (T 'update.old-silent') }
                $outcome = T 'update.went-back' $beforeShort
                Add-LogLine -Path $updateLog -Text ('Went back to ' + $beforeShort)
            }
            catch {
                $outcome = T 'update.going-back-failed' $_.Exception.Message $before
            }
        }

        if ($copyPath) {
            Write-Host ''
            Write-Host (T 'update.copy-is' $copyPath)
            # The command for the changed database is printed above already. -Commit also where the code is back at
            # that version: it then only builds it again, and is right wherever the checkout stands. Not printed
            # when the checkout went back to a version that has no restore script yet.
            if ((-not $databaseChanged) -and (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'deploy', 'windows', 'restore.ps1')))) {
                Write-Host (T 'update.copy-restore')
                Write-Host ('  powershell -ExecutionPolicy Bypass -File ' + $restoreScript + ' -From "' + $copyPath + '" -Replace -Commit ' + $before)
            }
        }
        Write-Host ''
        Write-Host (T 'update.final-not-updated' $reason $outcome) -ForegroundColor Red
        exit 1
    }

    # The version that runs from now on, for the next update to start from.
    Write-Utf8File -Path $layout.StateFile -Text $target
    Add-LogLine -Path $updateLog -Text ('Updated: ' + $beforeShort + ' -> ' + $targetShort + ' (copy of the database: ' + $copyPath + ')')

    if ($copyPath) {
        Write-Host ''
        Write-Host (T 'update.copy-is' $copyPath)
        Write-Host (T 'update.copy-restore')
        Write-Host ('  powershell -ExecutionPolicy Bypass -File ' + $restoreScript + ' -From "' + $copyPath + '" -Replace -Commit ' + $before)
    }

    # What is still open of the optional hardening. It must not turn a good update into a failed one.
    Write-Host ''
    try { Show-SafarChecks -Layout $layout -Steps | Out-Null }
    catch { Write-Host (T 'update.steps-failed' $_.Exception.Message) -ForegroundColor Yellow }

    Write-Host ''
    if ($before -eq $target) { Write-Host (T 'update.final-rebuilt' $targetShort) -ForegroundColor Green }
    else { Write-Host (T 'update.final-updated' $beforeShort $targetShort) -ForegroundColor Green }
}
