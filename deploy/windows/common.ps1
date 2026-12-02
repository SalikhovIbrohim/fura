#Requires -Version 5.1
# Shared by the other scripts in this folder: . "$PSScriptRoot\common.ps1"
#
# Written for Windows PowerShell 5.1, the one every Windows 10 has: no "&&", no "??", no ternary operator.
# This file and the scripts beside it are plain ASCII: PowerShell 5.1 reads a script without a byte order mark in
# the code page of the machine, which would garble Russian. Everything a person reads in Russian is in
# messages.ru.json (UTF-8), read here with its encoding named, or is printed by the Node scripts of deploy\.
#
# The scripts are thin on purpose: what can be decided in Node is decided there (deploy\*.mjs) and tested against a
# real PostgreSQL. Here is only what is Windows: the service, the Task Scheduler, who may read a file, the ports.

$ErrorActionPreference = 'Stop'

# A script that ends before it ran any program would otherwise leave this unset.
$global:LASTEXITCODE = 0

# Accounts are named by SID where a SID exists: "Administrators" is another word on a Windows in another language.
$script:SidSystem = '*S-1-5-18'
$script:SidAdministrators = '*S-1-5-32-544'
# Everyone, Authenticated Users, Users, INTERACTIVE: when one of these may read a file, every user of the machine may.
$script:BroadSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-4')

$script:Messages = $null

# The Russian text for a key of messages.ru.json, with {0}, {1}... replaced by the further arguments.
function T {
    param(
        [Parameter(Mandatory = $true, Position = 0)][string]$Key,
        [Parameter(ValueFromRemainingArguments = $true)][object[]]$Rest
    )
    if ($null -eq $script:Messages) {
        $path = [IO.Path]::Combine($PSScriptRoot, 'messages.ru.json')
        $script:Messages = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8))
    }
    $property = $script:Messages.PSObject.Properties[$Key]
    if ($null -eq $property) { return $Key }
    $template = [string]$property.Value
    if ($null -eq $Rest -or $Rest.Count -eq 0) { return $template }
    return [string]::Format($template, [object[]]$Rest)
}

# Where everything of an installation lives. The root is the folder that holds "app" (this checkout), "config",
# "logs", "service" and "backups": C:\safar on the first server. Without -Root it is the folder above the checkout.
function Get-SafarLayout {
    param([string]$Root, [string]$Service = 'SafarApp')
    $app = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..')).TrimEnd('\', '/')
    if (-not $Root) { $Root = [IO.Path]::GetDirectoryName($app) }
    if (-not [IO.Path]::IsPathRooted($Root)) {
        $Root = [IO.Path]::GetFullPath([IO.Path]::Combine((Get-Location).ProviderPath, $Root))
    }
    $Root = $Root.TrimEnd('\', '/')
    $config = [IO.Path]::Combine($Root, 'config')
    [pscustomobject]@{
        Root          = $Root
        App           = $app
        Config        = $config
        Settings      = [IO.Path]::Combine($config, 'safar.env')
        OwnerSettings = [IO.Path]::Combine($config, 'safar-owner.env')
        StateFile     = [IO.Path]::Combine($config, 'deployed-commit.txt')
        Logs          = [IO.Path]::Combine($Root, 'logs')
        ServiceFolder = [IO.Path]::Combine($Root, 'service')
        Tools         = [IO.Path]::Combine($Root, 'tools')
        Backups       = [IO.Path]::Combine($Root, 'backups')
        Caddyfile     = [IO.Path]::Combine($config, 'Caddyfile')
        CaddyData     = [IO.Path]::Combine($Root, 'caddy')
        Service       = $Service
        ProxyService  = 'SafarProxy'
        BackupTask    = 'Safar backup'
    }
}

function Assert-Administrator {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw (T 'common.not-administrator')
    }
}

function Assert-Tool {
    param([Parameter(Mandatory = $true)][string]$Name, [Parameter(Mandatory = $true)][string]$HintKey)
    if (-not (Get-Command -Name $Name -ErrorAction SilentlyContinue)) {
        throw (T $HintKey)
    }
}

# Node.js 22.12 or newer: package.json asks for it, and the scripts of deploy\ use what came with it.
function Assert-Node {
    Assert-Tool -Name 'node' -HintKey 'common.no-node'
    $version = ([string](& node --version)).Trim().TrimStart('v')
    if ($LASTEXITCODE -ne 0) { throw (T 'common.no-node') }
    $parts = $version.Split('.')
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    if (($major -lt 22) -or ($major -eq 22 -and $minor -lt 12)) {
        throw (T 'common.old-node' $version)
    }
}

function Assert-Settings {
    param([Parameter(Mandatory = $true)]$Layout)
    if (-not (Test-Path -LiteralPath $Layout.Settings)) {
        throw (T 'common.no-settings' $Layout.Settings)
    }
}

function Write-Step {
    param([string]$Text)
    Write-Host ''
    Write-Host ('== ' + $Text) -ForegroundColor Cyan
}

# Runs a program and stops the script if it fails: PowerShell does not do that by itself. What the program prints
# goes to the window (Out-Host), not into the result of the function that called this.
function Invoke-Native {
    param([Parameter(Mandatory = $true)][string]$File, [string[]]$Arguments = @())
    & $File @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw (T 'common.program-failed' ($File + ' ' + ($Arguments -join ' ')) $LASTEXITCODE)
    }
}

# npm is npm.cmd on Windows. Plain "npm" finds npm.ps1 first, which the default execution policy refuses.
function Invoke-Npm {
    param([string[]]$Arguments = @())
    Invoke-Native -File 'npm.cmd' -Arguments $Arguments
}

# git, with its answer as one string. A git that fails must not turn into an empty answer.
function Get-Git {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    $output = @(& git @Arguments)
    if ($LASTEXITCODE -ne 0) {
        throw (T 'common.program-failed' ('git ' + ($Arguments -join ' ')) $LASTEXITCODE)
    }
    return (($output | Out-String).Trim())
}

# A commit as people write it: its first characters.
function Get-ShortCommit {
    param([string]$Commit)
    if (-not $Commit) { return '?' }
    $short = @(& git rev-parse --short $Commit)
    if ($LASTEXITCODE -ne 0 -or $short.Count -eq 0) { return $Commit }
    return ([string]$short[0]).Trim()
}

# Appends a line with the time to a log file (UTF-8 without a byte order mark).
function Add-LogLine {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$Text)
    try {
        $folder = [IO.Path]::GetDirectoryName($Path)
        if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Force -Path $folder | Out-Null }
        $line = ('{0:yyyy-MM-dd HH:mm:ss}  {1}{2}' -f (Get-Date), $Text, [Environment]::NewLine)
        [IO.File]::AppendAllText($Path, $line, (New-Object Text.UTF8Encoding($false)))
    }
    catch {
        Write-Host (T 'common.log-failed' $Path $_.Exception.Message) -ForegroundColor Yellow
    }
}

# Text files that Node or a service reads must not start with a byte order mark.
function Write-Utf8File {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$Text)
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}

# One answer of deploy\state.mjs (see there), as an array of lines; $null when it could not answer.
function Get-State {
    param([Parameter(Mandatory = $true)]$Layout, [Parameter(Mandatory = $true)][string]$Question)
    $program = [IO.Path]::Combine($Layout.App, 'deploy', 'state.mjs')
    $lines = @(& node $program $Question '--settings' $Layout.Settings)
    if ($LASTEXITCODE -ne 0) { return $null }
    $result = @()
    foreach ($line in $lines) {
        $text = ([string]$line).Trim()
        if ($text) { $result += $text }
    }
    # The comma keeps an array of one line an array.
    return , $result
}

# Where the application answers on this machine (http://127.0.0.1:3100), from HOST and PORT of the settings file.
function Get-AppAddress {
    param([Parameter(Mandatory = $true)]$Layout)
    $answer = Get-State -Layout $Layout -Question 'address'
    if ($null -eq $answer -or $answer.Count -eq 0) { throw (T 'common.settings-unreadable' $Layout.Settings) }
    return [string]$answer[0]
}

# Waits until the application says that it is up and its database is: $true or $false, and nothing else.
# A script that moves the checkout to another version asks for the address first and passes it here: after going
# back to a version from before these scripts, deploy\state.mjs and deploy\check.mjs are not in the checkout, and
# the application is then asked by PowerShell itself.
function Wait-Application {
    param([Parameter(Mandatory = $true)]$Layout, [int]$Seconds = 120, [string]$Address)
    if (-not $Address) { $Address = Get-AppAddress -Layout $Layout }
    $program = [IO.Path]::Combine($Layout.App, 'deploy', 'check.mjs')
    if (Test-Path -LiteralPath $program) {
        & node $program '--wait' $Address '--seconds' ([string]$Seconds) | Out-Host
        return ($LASTEXITCODE -eq 0)
    }
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $answer = Invoke-RestMethod -Uri ($Address + '/api/health') -TimeoutSec 5
            if (([string]$answer.status -eq 'ok') -and ([string]$answer.database -eq 'up')) { return $true }
        }
        catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

# How Windows starts a service ("Auto", "Manual", "Disabled"), or nothing when it cannot be asked.
function Get-ServiceStartMode {
    param([Parameter(Mandatory = $true)][string]$Name)
    try {
        $found = @(Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $Name + "'") -ErrorAction Stop)
        if ($found.Count -gt 0) { return [string]$found[0].StartMode }
    }
    catch { }
    return $null
}

# Stops a service so that it stays stopped. When the program of a service ends by itself (a new version that fails
# as soon as it starts), Windows starts the service again a little later ("onfailure restart" of the service), and
# Stop-Service does not call that off: at that moment there is nothing to stop. It would start whatever is in the
# checkout just then: a half built version, or the new code on a database that was just put back. A disabled
# service is started by nobody. Start-SafarService enables it again.
function Stop-SafarService {
    param([Parameter(Mandatory = $true)][string]$Name)
    try { Set-Service -Name $Name -StartupType Disabled }
    catch { Write-Host (T 'common.disable-failed' $Name $_.Exception.Message) -ForegroundColor Yellow }
    Stop-Service -Name $Name -Force
}

# Lets Windows start a service again by itself, after Stop-SafarService.
function Enable-SafarService {
    param([Parameter(Mandatory = $true)][string]$Name)
    Set-Service -Name $Name -StartupType Automatic
    # The service was installed as "Automatic (Delayed Start)", which Set-Service of PowerShell 5.1 cannot say.
    # If this does not work the service is automatic without the delay, which is good enough.
    try {
        & sc.exe config $Name start= delayed-auto | Out-Null
        if ($LASTEXITCODE -ne 0) { $global:LASTEXITCODE = 0 }
    }
    catch { }
}

# Starts a service, also one that Stop-SafarService disabled (in this run, or in an update that failed before).
function Start-SafarService {
    param([Parameter(Mandatory = $true)][string]$Name)
    if ((Get-ServiceStartMode -Name $Name) -eq 'Disabled') { Enable-SafarService -Name $Name }
    try { Start-Service -Name $Name }
    catch {
        # Disabled after all (when the start type could not be asked above)? Enabled, and once more.
        Enable-SafarService -Name $Name
        Start-Service -Name $Name
    }
}

# The last lines of the error log of the service (WinSW writes <logs>\<service>.err.log), for the person who has to
# tell somebody why a version did not start. Says nothing when there is no such file.
function Show-ServiceLogTail {
    param([Parameter(Mandatory = $true)]$Layout, [int]$Lines = 15)
    try {
        $file = [IO.Path]::Combine($Layout.Logs, ($Layout.Service + '.err.log'))
        if (-not (Test-Path -LiteralPath $file)) { return }
        $tail = @(Get-Content -LiteralPath $file -Tail $Lines -Encoding UTF8)
        if ($tail.Count -eq 0) { return }
        Write-Host ''
        Write-Host (T 'common.log-tail' $file) -ForegroundColor Yellow
        foreach ($line in $tail) { Write-Host ('  ' + [string]$line) }
    }
    catch { }
}

# The PostgreSQL service of this machine, whatever its version: postgresql-x64-16, postgresql-x64-18...
# Nothing when there is none; the newest when there are several.
function Get-PostgresServiceName {
    param([string]$Name)
    if ($Name) { return $Name }
    $found = @(Get-Service -Name 'postgresql*' -ErrorAction SilentlyContinue | Sort-Object -Property Name -Descending)
    if ($found.Count -eq 0) { return $null }
    return [string]$found[0].Name
}

# The password of the PostgreSQL administrator, into PGPASSWORD for the programs this script starts. Not asked when
# the variable is set already. Returns $true when it asked: the caller then removes the variable when it is done.
function Request-PostgresPassword {
    if ($env:PGPASSWORD) { return $false }
    $secret = Read-Host -AsSecureString (T 'common.ask-postgres-password')
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try { $env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    if (-not $env:PGPASSWORD) { throw (T 'common.no-postgres-password') }
    return $true
}

# The account a service runs as ("LocalSystem", "NT SERVICE\SafarApp"...), or nothing when there is no such service.
function Get-ServiceAccount {
    param([Parameter(Mandatory = $true)][string]$Name)
    $found = @(Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $Name + "'") -ErrorAction SilentlyContinue)
    if ($found.Count -eq 0) { return $null }
    return [string]$found[0].StartName
}

# Whether a port is among the ports of a firewall rule: they are written as 3100, or as a range, 3000-3200.
function Test-PortListed {
    param($Values, [int]$Port)
    foreach ($value in @($Values)) {
        $text = [string]$value
        if ($text -match '^(\d+)$') {
            if ([int]$Matches[1] -eq $Port) { return $true }
        }
        elseif ($text -match '^(\d+)-(\d+)$') {
            if (([int]$Matches[1] -le $Port) -and ($Port -le [int]$Matches[2])) { return $true }
        }
    }
    return $false
}

# What only Windows knows about the installation, for deploy\check.mjs --facts (deploy\lib\checks.mjs says what each
# part means). A part that cannot be found out is left out, and the check that needs it is then not made: nothing
# is guessed. Returns the path of a JSON file; the caller deletes it.
function Export-SafarFacts {
    param([Parameter(Mandatory = $true)]$Layout)
    $facts = @{}

    try {
        $found = @(Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $Layout.Service + "'") -ErrorAction Stop)
        if ($found.Count -eq 0) {
            $facts['service'] = @{ name = $Layout.Service; exists = $false }
        }
        else {
            $facts['service'] = @{
                name      = $Layout.Service
                exists    = $true
                status    = [string]$found[0].State
                startMode = [string]$found[0].StartMode
                account   = [string]$found[0].StartName
            }
        }
    }
    catch { }

    $appPort = 0
    $databasePort = 0
    $ports = Get-State -Layout $Layout -Question 'ports'
    if ($null -ne $ports -and $ports.Count -gt 0) {
        $pair = ([string]$ports[0]).Split(' ')
        if ($pair.Count -eq 2) {
            $appPort = [int]$pair[0]
            $databasePort = [int]$pair[1]
        }
    }

    if ($appPort -gt 0) {
        try {
            $listeners = @()
            foreach ($connection in @(Get-NetTCPConnection -State Listen -ErrorAction Stop)) {
                if (($connection.LocalPort -eq $appPort) -or ($connection.LocalPort -eq $databasePort)) {
                    $listeners += @{ port = [int]$connection.LocalPort; address = [string]$connection.LocalAddress }
                }
            }
            $facts['listeners'] = $listeners
        }
        catch { }

        try {
            $open = @()
            foreach ($portFilter in @(Get-NetFirewallPortFilter -ErrorAction Stop)) {
                if ([string]$portFilter.Protocol -ne 'TCP') { continue }
                if (-not ((Test-PortListed $portFilter.LocalPort $appPort) -or (Test-PortListed $portFilter.LocalPort $databasePort))) { continue }
                foreach ($rule in @(Get-NetFirewallRule -AssociatedNetFirewallPortFilter $portFilter -ErrorAction SilentlyContinue)) {
                    if (([string]$rule.Enabled -eq 'True') -and ([string]$rule.Direction -eq 'Inbound') -and ([string]$rule.Action -eq 'Allow')) {
                        $open += [string]$rule.DisplayName
                    }
                }
            }
            $facts['firewall'] = $open
        }
        catch { }
    }

    try {
        $files = @($Layout.Settings, $Layout.OwnerSettings)
        $keyFile = Get-State -Layout $Layout -Question 'key-file'
        if ($null -ne $keyFile -and $keyFile.Count -gt 0) { $files += [string]$keyFile[0] }
        $acl = @()
        foreach ($file in $files) {
            if (-not (Test-Path -LiteralPath $file)) { continue }
            $broad = @()
            $rules = (Get-Acl -LiteralPath $file).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            foreach ($rule in $rules) {
                if ([string]$rule.AccessControlType -ne 'Allow') { continue }
                $sid = [string]$rule.IdentityReference.Value
                if ($script:BroadSids -contains $sid) {
                    $name = $sid
                    try { $name = [string]$rule.IdentityReference.Translate([Security.Principal.NTAccount]).Value } catch { }
                    if ($broad -notcontains $name) { $broad += $name }
                }
            }
            $acl += @{ path = $file; broad = $broad }
        }
        $facts['acl'] = $acl
    }
    catch { }

    try {
        $task = Get-ScheduledTask -TaskName $Layout.BackupTask -ErrorAction SilentlyContinue
        if ($null -eq $task) {
            $facts['task'] = @{ name = $Layout.BackupTask; exists = $false }
        }
        else {
            $facts['task'] = @{ name = $Layout.BackupTask; exists = $true; state = [string]$task.State }
        }
    }
    catch { }

    $path = [IO.Path]::Combine([IO.Path]::GetTempPath(), ('safar-facts-' + [Guid]::NewGuid().ToString('N') + '.json'))
    Write-Utf8File -Path $path -Text (ConvertTo-Json -InputObject $facts -Depth 6)
    return $path
}

# The report of deploy\check.mjs with the facts of Windows: everything, or (-Steps) only the optional steps that are
# still open. Returns the exit code of the report: 1 when something failed.
function Show-SafarChecks {
    param([Parameter(Mandatory = $true)]$Layout, [switch]$Steps)
    $facts = $null
    try {
        $facts = Export-SafarFacts -Layout $Layout
        $arguments = @([IO.Path]::Combine($Layout.App, 'deploy', 'check.mjs'), '--settings', $Layout.Settings, '--facts', $facts, '--default-folder', $Layout.Backups)
        if ($Steps) { $arguments += '--steps' }
        & node @arguments | Out-Host
        return $LASTEXITCODE
    }
    finally {
        if ($facts -and (Test-Path -LiteralPath $facts)) { Remove-Item -LiteralPath $facts -Force -ErrorAction SilentlyContinue }
    }
}

# The file in which Invoke-Build writes down which package-lock.json the installed packages are of.
function Get-PackagesMarkPath {
    param([Parameter(Mandatory = $true)]$Layout)
    return [IO.Path]::Combine($Layout.App, 'node_modules', '.safar-packages')
}

# Whether "npm ci" finished for the package-lock.json that is in the checkout now. "npm ci" deletes the packages
# before it installs them, so one that was cut off (no network, a closed window) leaves half of them; and going to
# another version changes what must be there. Without the mark (packages installed by hand, before these scripts)
# the answer is no: installing once more costs minutes, half the packages cost the evening.
function Test-PackagesInstalled {
    param([Parameter(Mandatory = $true)]$Layout)
    try {
        $mark = Get-PackagesMarkPath -Layout $Layout
        if (-not (Test-Path -LiteralPath $mark)) { return $false }
        $lock = [string](Get-FileHash -LiteralPath ([IO.Path]::Combine($Layout.App, 'package-lock.json')) -Algorithm SHA256).Hash
        return (([IO.File]::ReadAllText($mark)).Trim() -eq $lock)
    }
    catch { return $false }
}

# npm ci (when asked) and the build, in the checkout.
function Invoke-Build {
    param([Parameter(Mandatory = $true)]$Layout, [bool]$Install)
    Push-Location -LiteralPath $Layout.App
    try {
        if ($Install) {
            Write-Step (T 'build.install')
            $mark = Get-PackagesMarkPath -Layout $Layout
            if (Test-Path -LiteralPath $mark) { Remove-Item -LiteralPath $mark -Force }
            # With the packages the build itself needs, whatever NODE_ENV says in this window.
            Invoke-Npm -Arguments @('ci', '--include=dev')
            $lock = [string](Get-FileHash -LiteralPath ([IO.Path]::Combine($Layout.App, 'package-lock.json')) -Algorithm SHA256).Hash
            Write-Utf8File -Path $mark -Text $lock
        }
        Write-Step (T 'build.build')
        Invoke-Npm -Arguments @('run', 'build')
    }
    finally { Pop-Location }
}

# The admin command line of the application with the settings of this installation; with -AsOwner the owner's file
# is read too (the migrations are applied as the owner of the tables). What it prints goes to the window.
function Invoke-AdminCli {
    param([Parameter(Mandatory = $true)]$Layout, [Parameter(Mandatory = $true)][string[]]$Arguments, [switch]$AsOwner)
    $all = @('--env-file=' + $Layout.Settings)
    if ($AsOwner -and (Test-Path -LiteralPath $Layout.OwnerSettings)) { $all += ('--env-file=' + $Layout.OwnerSettings) }
    $all += [IO.Path]::Combine($Layout.App, 'server', 'dist', 'admin', 'cli.js')
    $all += $Arguments
    Push-Location -LiteralPath $Layout.App
    try {
        & node @all | Out-Host
        return $LASTEXITCODE
    }
    finally { Pop-Location }
}

# Runs the body of a script with the console in UTF-8 (the Node scripts print Russian in UTF-8, and PowerShell reads
# what they print with the encoding of the console), and turns an error into one plain line and exit code 1.
function Invoke-Main {
    param([Parameter(Mandatory = $true)][scriptblock]$Body)
    $previous = $null
    try {
        $previous = [Console]::OutputEncoding
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
    }
    catch { $previous = $null }
    $code = 0
    try {
        # The messages are read now: a script that moves the checkout to an older version would not find them later.
        $null = T 'common.error'
        & $Body
    }
    catch {
        Write-Host ''
        Write-Host ((T 'common.error') + ' ' + $_.Exception.Message) -ForegroundColor Red
        $code = 1
    }
    finally {
        if ($null -ne $previous) {
            try { [Console]::OutputEncoding = $previous } catch { }
        }
    }
    if ($code -ne 0) { exit $code }
}
