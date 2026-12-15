#Requires -Version 5.1
<#
.SYNOPSIS
  Updates Trucknote on this machine to the newest version of the branch, with a way back.

.DESCRIPTION
  Run in PowerShell as administrator, from the checkout:

    cd C:\safar\app; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1

  (the "git pull" may be left out: the script pulls by itself, and starts itself again when it brought a newer
  copy of itself).

  What it does, in this order:
    1. finds out which version is running (the commit the last update wrote down; on the first run, the commit the
       checkout was at when the application was last built), and on the first run writes it down before anything is
       touched, so that a run that is cut off does not leave the next one guessing;
    2. asks the database which migrations it has (if it cannot, the copy could not be made either: it stops here,
       with the service still running), stops the service and makes a copy of the database (deploy\backup.mjs,
       label "before-update");
    3. installs the packages unless "npm ci" is known to have finished for this package-lock.json, builds, applies
       the migrations as the owner of the tables;
    4. starts the service and waits until the application answers.

  If the new version fails or does not answer:
    - the database has no migration the old version does not know: the checkout goes back to the version that ran,
      it is built and started again;
    - a migration was applied (by this run, or by an update that failed before it): the old version would refuse to
      start on the changed database, so nothing is started blindly. The service is stopped and disabled (Windows
      would otherwise start a service whose program failed again by itself), and the script prints the command that
      puts the copy of the database and the old version back (restore.ps1), and the other way out (update again
      once a fixed version is published). Both enable the service again. The copy that goes with the old version is
      the one made before the first try; it is written down in config\way-back.txt and named again by later tries.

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

# What the last update wrote down as the version that runs, or nothing when there is no such note that can be used.
function Get-WrittenCommit {
    param($Layout)
    if (-not (Test-Path -LiteralPath $Layout.StateFile)) { return $null }
    $written = ([IO.File]::ReadAllText($Layout.StateFile)).Trim()
    if ($written -notmatch '^[0-9a-f]{40}$') { return $null }
    & git rev-parse --verify --quiet ($written + '^{commit}') | Out-Null
    if ($LASTEXITCODE -ne 0) { return $null }
    return $written
}

# The version that is running: what the last update wrote down; else the commit the checkout was at when the
# application was last built (the reflog of git knows it, also after a "git pull" made by hand); else what is here.
function Get-RunningCommit {
    param($Layout)
    $written = Get-WrittenCommit -Layout $Layout
    if ($written) { return $written }
    $built = [IO.Path]::Combine($Layout.App, 'server', 'dist', 'main.js')
    if (Test-Path -LiteralPath $built) {
        # The digits and the separators of no particular country: git reads the date, not a person.
        $when = (Get-Item -LiteralPath $built).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
        $found = @(& git rev-parse --verify --quiet ('HEAD@{' + $when + '}'))
        if (($LASTEXITCODE -eq 0) -and ($found.Count -gt 0) -and (([string]$found[0]).Trim() -match '^[0-9a-f]{40}$')) {
            return ([string]$found[0]).Trim()
        }
    }
    return (Get-Git -Arguments @('rev-parse', 'HEAD'))
}

# The migrations a version of the code has a file for, or $null when that cannot be found out.
function Get-KnownMigrations {
    param([string]$Commit)
    & git rev-parse --verify --quiet ($Commit + ':server/migrations') | Out-Null
    if ($LASTEXITCODE -ne 0) { return $null }
    $listed = @(& git ls-tree --name-only ($Commit + ':server/migrations'))
    if ($LASTEXITCODE -ne 0) { return $null }
    $names = @()
    foreach ($line in $listed) {
        $name = ([string]$line).Trim()
        if ($name -like '*.sql') { $names += $name }
    }
    return , $names
}

# The names of $Applied (migrations the database has) that are not among $Known (the ones a version has a file
# for); $null when either is not known.
function Get-MigrationsAhead {
    param($Applied, $Known)
    if (($null -eq $Applied) -or ($null -eq $Known)) { return $null }
    $ahead = @()
    foreach ($name in $Applied) {
        if ($Known -notcontains $name) { $ahead += $name }
    }
    return , $ahead
}

# The copy an earlier run wrote down as the way back to the version $Commit, when the file is still there.
function Get-WayBackCopy {
    param($Layout, [string]$Commit)
    $note = [IO.Path]::Combine($Layout.Config, 'way-back.txt')
    if (-not (Test-Path -LiteralPath $note)) { return $null }
    $lines = @([IO.File]::ReadAllLines($note, [Text.Encoding]::UTF8))
    if (($lines.Count -lt 2) -or (([string]$lines[0]).Trim() -ne $Commit)) { return $null }
    $copy = ([string]$lines[1]).Trim()
    if ((-not $copy) -or (-not (Test-Path -LiteralPath $copy))) { return $null }
    return $copy
}

# What is true about the service when the update stopped before it touched anything.
function Get-UntouchedOutcome {
    param($Layout, [string]$Version)
    $current = Get-Service -Name $Layout.Service -ErrorAction SilentlyContinue
    if ($current -and ([string]$current.Status -eq 'Running')) { return (T 'update.still-running' $Version) }
    return (T 'update.was-not-running' $Layout.Service)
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
    # The commands printed for the person work from any folder: the scripts are named with their full path.
    $restoreCommand = 'powershell -ExecutionPolicy Bypass -File "' + [IO.Path]::Combine($layout.App, 'deploy', 'windows', 'restore.ps1') + '"'
    $updateCommand = 'cd "' + $layout.App + '"; git pull; powershell -ExecutionPolicy Bypass -File deploy\windows\update.ps1'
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
                Write-Host (T 'update.final-not-updated' (T 'update.pull-failed') (Get-UntouchedOutcome -Layout $layout -Version (Get-ShortCommit $before))) -ForegroundColor Red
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

    if (($before -eq $target) -and (Get-WrittenCommit -Layout $layout) -and (-not $Force)) {
        # Nothing new. The service must run all the same.
        $current = Get-Service -Name $layout.Service
        if ([string]$current.Status -ne 'Running') {
            Write-Step (T 'update.starting' $layout.Service)
            Start-SafarService -Name $layout.Service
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
        Show-ServiceLogTail -Layout $layout
        Write-Host (T 'update.rebuild-command')
        Write-Host ('  ' + $updateCommand + ' -Force')
        Write-Host ''
        Write-Host (T 'update.final-not-updated' (T 'update.nothing-and-silent' $targetShort) (T 'update.see-log' $layout.Logs $layout.Service)) -ForegroundColor Red
        exit 1
    }

    Write-Host (T 'update.plan' $beforeShort $targetShort)
    # The packages are installed when "npm ci" is not known to have finished for the package-lock.json of this
    # version: the lock file changed, this script runs for the first time, or an earlier run was cut off.
    $packagesChange = -not (Test-PackagesInstalled -Layout $layout)

    # Where the update has got to: what is safe to do about a failure depends on it.
    #   checks -> stopping -> stopped -> copied -> building -> built -> migrating -> migrated -> started -> answering
    $stage = 'checks'
    $copyPath = $null
    $appliedBefore = $null
    $knownBefore = $null
    # An update that failed after it changed the database may have been here before: then the database has
    # migrations already that the version to go back to does not know, and a copy made now is not a way back to it.
    $aheadAtStart = $false
    try {
        # The names of the migrations the database has now. Not being able to ask means that the copy cannot be
        # made either (the same tools, the same password): better to learn that with the service still running.
        $appliedBefore = Get-State -Layout $layout -Question 'applied'
        if ($null -eq $appliedBefore) {
            if (-not $SkipBackup) { throw (T 'update.database-unreadable') }
            Write-Host (T 'update.applied-unknown') -ForegroundColor Yellow
        }
        $knownBefore = Get-KnownMigrations -Commit $before
        $aheadNow = Get-MigrationsAhead -Applied $appliedBefore -Known $knownBefore
        if (($null -ne $aheadNow) -and ($aheadNow.Count -gt 0)) {
            $aheadAtStart = $true
            Write-Host (T 'update.ahead-already' $beforeShort ($aheadNow -join ', ')) -ForegroundColor Yellow
        }

        if ($packagesChange) {
            # npm ci deletes the installed packages before it installs them: better to learn now, with nothing
            # changed, that the registry cannot be reached.
            Write-Step (T 'update.npm-ping')
            & npm.cmd ping | Out-Host
            if ($LASTEXITCODE -ne 0) { throw (T 'update.npm-unreachable') }
        }

        # The version to go back to is written down before anything is touched, when no update has written one yet:
        # if this run is cut off (a closed window, the power), the next one must not take the half built new
        # version for the one that was running. A good update writes the new version at its end.
        if (-not (Get-WrittenCommit -Layout $layout)) { Write-Utf8File -Path $layout.StateFile -Text $before }

        Write-Step (T 'update.stopping' $layout.Service)
        $stage = 'stopping'
        $current = Get-Service -Name $layout.Service
        if ([string]$current.Status -eq 'Running') { Stop-Service -Name $layout.Service -Force }
        else {
            # Not running: stopped by somebody, or its program keeps ending and Windows keeps starting it again.
            # It must not come up by itself in the middle of the build.
            Stop-SafarService -Name $layout.Service
        }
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
        Start-SafarService -Name $layout.Service
        $stage = 'started'
        if (-not (Wait-Application -Layout $layout -Address $address)) { throw (T 'update.silent' $targetShort) }
        $stage = 'answering'
    }
    catch {
        $reason = $_.Exception.Message
        Write-Host ''
        Write-Host ((T 'update.failed') + ' ' + $reason) -ForegroundColor Red
        Add-LogLine -Path $updateLog -Text ('FAILED at ' + $stage + ' (' + $beforeShort + ' -> ' + $targetShort + '): ' + $reason)
        if ($stage -eq 'started') { Show-ServiceLogTail -Layout $layout }

        # Can the version to go back to run on the database as it is now? It refuses a database that has a
        # migration it has no file for: one this run applied, or one an update that failed before this one applied.
        $ahead = $null
        $databaseChanged = $false
        if ($stage -ne 'checks') {
            $appliedNow = Get-State -Layout $layout -Question 'applied'
            # Before the step of the migrations this run changed nothing in the database.
            if (($null -eq $appliedNow) -and (@('migrating', 'migrated', 'started') -notcontains $stage)) { $appliedNow = $appliedBefore }
            $known = $knownBefore
            # When the files of that version cannot be listed: at least what this run itself applied.
            if ($null -eq $known) { $known = $appliedBefore }
            $ahead = Get-MigrationsAhead -Applied $appliedNow -Known $known
            if ($null -ne $ahead) { $databaseChanged = ($ahead.Count -gt 0) }
            else {
                # It could not be found out: the careful answer is yes, once the step of the migrations began.
                $databaseChanged = (@('migrating', 'migrated', 'started') -contains $stage)
            }
        }

        # The copy that goes with the version to go back to: the one made now, unless the database was changed
        # before this run; then the one the run that changed it made and wrote down.
        $wayBackCopy = $copyPath
        if ($aheadAtStart) { $wayBackCopy = Get-WayBackCopy -Layout $layout -Commit $before }
        elseif ($databaseChanged -and $copyPath) {
            try { Write-Utf8File -Path ([IO.Path]::Combine($layout.Config, 'way-back.txt')) -Text ($before + [Environment]::NewLine + $copyPath + [Environment]::NewLine) } catch { }
        }

        $outcome = ''
        if ($stage -eq 'checks') {
            # Nothing was touched.
            $outcome = Get-UntouchedOutcome -Layout $layout -Version $beforeShort
        }
        elseif ($databaseChanged) {
            # The old code refuses a database that a newer version changed, and the new code does not work: nothing
            # is started blindly, and Windows must not start it either. The copy made a minute ago, with the
            # service stopped, has everything.
            try { Stop-SafarService -Name $layout.Service } catch { }
            $list = '?'
            if (($null -ne $ahead) -and ($ahead.Count -gt 0)) { $list = $ahead -join ', ' }
            Write-Host ''
            Write-Host (T 'update.database-changed' $list) -ForegroundColor Yellow
            Write-Host (T 'update.way-back-restore') -ForegroundColor Yellow
            if ($wayBackCopy) {
                Write-Host ('  ' + $restoreCommand + ' -From "' + $wayBackCopy + '" -Replace -Commit ' + $before) -ForegroundColor Yellow
            }
            else {
                Write-Host ('  ' + $restoreCommand + ' -From "<' + (T 'update.a-copy' $layout.Backups) + '>" -Replace -Commit ' + $before) -ForegroundColor Yellow
            }
            Write-Host (T 'update.way-forward') -ForegroundColor Yellow
            Write-Host ('  ' + $updateCommand) -ForegroundColor Yellow
            $outcome = T 'update.stopped-on-new-schema' $layout.Service
        }
        else {
            try {
                if (@('building', 'built', 'migrating', 'migrated', 'started') -contains $stage) {
                    Write-Step (T 'update.going-back' $beforeShort)
                    # A new version that was started and fails is started again by Windows: not during the build.
                    try { Stop-SafarService -Name $layout.Service } catch { }
                    if ($before -ne $target) {
                        # The branch itself goes back, so that the next "git pull" brings the new version again.
                        Invoke-Native -File 'git' -Arguments @('reset', '--keep', $before)
                    }
                    Invoke-Build -Layout $layout -Install (-not (Test-PackagesInstalled -Layout $layout))
                }
                Start-SafarService -Name $layout.Service
                if (-not (Wait-Application -Layout $layout -Address $address)) { throw (T 'update.old-silent') }
                $outcome = T 'update.went-back' $beforeShort
                Add-LogLine -Path $updateLog -Text ('Went back to ' + $beforeShort)
            }
            catch {
                Show-ServiceLogTail -Layout $layout
                Write-Host ''
                Write-Host (T 'update.again-command') -ForegroundColor Yellow
                Write-Host ('  ' + $updateCommand) -ForegroundColor Yellow
                $outcome = T 'update.going-back-failed' ([string]$_.Exception.Message).TrimEnd('.') $beforeShort
            }
        }

        if ($copyPath -and $aheadAtStart) {
            Write-Host ''
            Write-Host (T 'update.copy-is-changed' $copyPath $beforeShort)
        }
        elseif ($copyPath) {
            Write-Host ''
            Write-Host (T 'update.copy-is' $copyPath)
            # The command for the changed database is printed above already. -Commit also where the code is back at
            # that version: it then only builds it again, and is right wherever the checkout stands. Not printed
            # when the checkout went back to a version that has no restore script yet.
            if ((-not $databaseChanged) -and (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'deploy', 'windows', 'restore.ps1')))) {
                Write-Host (T 'update.copy-restore')
                Write-Host ('  ' + $restoreCommand + ' -From "' + $copyPath + '" -Replace -Commit ' + $before)
            }
        }
        Write-Host ''
        Write-Host (T 'update.final-not-updated' $reason $outcome) -ForegroundColor Red
        exit 1
    }

    # The version that runs from now on, for the next update to start from.
    Write-Utf8File -Path $layout.StateFile -Text $target
    Add-LogLine -Path $updateLog -Text ('Updated: ' + $beforeShort + ' -> ' + $targetShort + ' (copy of the database: ' + $copyPath + ')')

    if ($copyPath -and $aheadAtStart) {
        # The copy of this run was made of a database an earlier, failed update had changed already: it does not go
        # with the version that ran before. The copy that does is the one that run made.
        Write-Host ''
        Write-Host (T 'update.copy-is-changed' $copyPath $beforeShort)
        $wayBackCopy = Get-WayBackCopy -Layout $layout -Commit $before
        if ($wayBackCopy) {
            Write-Host (T 'update.copy-restore-earlier' $beforeShort)
            Write-Host ('  ' + $restoreCommand + ' -From "' + $wayBackCopy + '" -Replace -Commit ' + $before)
        }
    }
    elseif ($copyPath) {
        Write-Host ''
        Write-Host (T 'update.copy-is' $copyPath)
        Write-Host (T 'update.copy-restore')
        Write-Host ('  ' + $restoreCommand + ' -From "' + $copyPath + '" -Replace -Commit ' + $before)
    }

    # What is still open of the optional hardening. It must not turn a good update into a failed one.
    Write-Host ''
    try { Show-SafarChecks -Layout $layout -Steps | Out-Null }
    catch { Write-Host (T 'update.steps-failed' $_.Exception.Message) -ForegroundColor Yellow }

    Write-Host ''
    if ($before -eq $target) { Write-Host (T 'update.final-rebuilt' $targetShort) -ForegroundColor Green }
    else { Write-Host (T 'update.final-updated' $beforeShort $targetShort) -ForegroundColor Green }
}
