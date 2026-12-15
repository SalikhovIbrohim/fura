#Requires -Version 5.1
<#
.SYNOPSIS
  Installs Trucknote on this machine, or completes an installation that is there. Safe to run again.

.DESCRIPTION
  Run in PowerShell as administrator, from the checkout (C:\safar\app):

    powershell -ExecutionPolicy Bypass -File deploy\windows\install.ps1 -Domain safar.example.uz

  It needs PostgreSQL 16 or newer (installed and running, any version folder), Node.js 22.12 or newer, and Git.
  Each step is done only when its result is not there yet; nothing that exists is dropped or overwritten:

    folders          <Root>\config, logs, service, tools, backups
    packages, build  only when node_modules or the built application is missing (an update is update.ps1's work)
    database         deploy\setup-database.mjs: the role that owns the tables, the restricted application role,
                     the database, and the two settings files. A settings file that is there is kept to the byte,
                     and so are the database and the roles it names.
    secrets          protect-secrets.ps1: only administrators, the system and the service read the settings
    migrations       applied as the owner, when the service is not installed yet
    service          SafarApp, by WinSW. A service of that name that exists is not touched.
    proxy            When something already listens on port 80 or 443 (the proxy of another project), nothing is
                     installed, replaced or restarted: the lines to add to that proxy are printed. On a machine
                     with no proxy and with -Domain, Caddy is set up as the service SafarProxy.
    backup task      schedule-backup.ps1, when the task is not there yet
    report           verify.ps1

  Asks for the password of the PostgreSQL administrator ("postgres") only when a role or a database is to be made.

.PARAMETER Root
  The folder that holds app, config, logs. Default: the folder above this checkout (C:\safar).

.PARAMETER Domain
  The name people open, without https:// (safar.example.uz). Written to the new settings file as PUBLIC_ORIGIN.

.PARAMETER Port
  The port of the application on this machine, for a new settings file. Default 3100.

.PARAMETER Service
  The name of the Windows service. Default SafarApp.

.PARAMETER PostgresService
  The name of the PostgreSQL service, when the machine has several.

.PARAMETER WinSW
  A WinSW executable to use (else <Root>\tools\WinSW-x64.exe, else it is downloaded and its checksum compared).

.PARAMETER SingleRole
  One database role for everything, as older installations have it. Not recommended.

.PARAMETER NoProxy
  Do nothing about the proxy at all.

.PARAMETER NoBackupTask
  Do not register the daily copy.
#>
[CmdletBinding()]
param(
    [string]$Root,
    [string]$Domain,
    [int]$Port = 3100,
    [string]$Service = 'SafarApp',
    [string]$PostgresService,
    [string]$WinSW,
    [switch]$SingleRole,
    [switch]$NoProxy,
    [switch]$NoBackupTask
)

. "$PSScriptRoot\common.ps1"

# Pinned versions of the two tools a clean machine needs, with the SHA-256 of each file as published (both were
# downloaded and compared when this was written).
$script:WinSwUrl = 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe'
$script:WinSwSha256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da'
$script:CaddyUrl = 'https://github.com/caddyserver/caddy/releases/download/v2.11.4/caddy_2.11.4_windows_amd64.zip'
$script:CaddySha256 = '1708333f79e274c7697285afe6d592ab39314e0b131e9ec6bea08ad27df62ebf'

# Downloads a file and keeps it only when its SHA-256 is the one expected.
function Get-Download {
    param([string]$Url, [string]$Target, [string]$Sha256)
    Write-Host (T 'install.downloading' $Url)
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $partial = $Target + '.download'
    $previous = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try { Invoke-WebRequest -Uri $Url -OutFile $partial -UseBasicParsing }
    finally { $ProgressPreference = $previous }
    $hash = [string](Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash
    if ($hash -ne $Sha256) {
        Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
        throw (T 'install.bad-checksum' $Url)
    }
    Move-Item -LiteralPath $partial -Destination $Target -Force
}

# A template of this folder with its __NAMES__ filled in; -Xml escapes the values for an XML file.
function Get-Filled {
    param([string]$Template, [hashtable]$Values, [switch]$Xml)
    $text = [IO.File]::ReadAllText([IO.Path]::Combine($PSScriptRoot, $Template))
    foreach ($key in $Values.Keys) {
        $value = [string]$Values[$key]
        if ($Xml) { $value = [Security.SecurityElement]::Escape($value) }
        $text = $text.Replace('__' + $key + '__', $value)
    }
    return $text
}

# Another script of this folder, in a process of its own: its exit code is the answer.
function Invoke-Script {
    param([string]$Name, [string[]]$Arguments = @())
    $all = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', [IO.Path]::Combine($PSScriptRoot, $Name)) + $Arguments
    & powershell.exe @all | Out-Host
    return $LASTEXITCODE
}

Invoke-Main {
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Tool -Name 'git' -HintKey 'common.no-git'
    if ($Domain -and ($Domain -notmatch '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$')) { throw (T 'install.bad-domain' $Domain) }
    if (($Port -lt 1) -or ($Port -gt 65535)) { throw (T 'install.bad-port' $Port) }

    Write-Step (T 'install.folders' $layout.Root)
    foreach ($folder in @($layout.Config, $layout.Logs, $layout.ServiceFolder, $layout.Tools, $layout.Backups)) {
        if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Force -Path $folder | Out-Null }
    }

    # PostgreSQL: found by its service, whatever its version. Its tools are found by the Node scripts the same way.
    $postgres = Get-PostgresServiceName -Name $PostgresService
    if (-not $postgres) { throw (T 'install.no-postgres') }
    $database = Get-Service -Name $postgres -ErrorAction SilentlyContinue
    if (-not $database) { throw (T 'install.no-postgres') }
    if ([string]$database.Status -ne 'Running') { throw (T 'install.postgres-stopped' $postgres) }
    Write-Host (T 'install.postgres-found' $postgres)

    # The packages and the build, only when they are missing: a running installation is updated by update.ps1.
    $needPackages = -not (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'node_modules')))
    $built = (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'server', 'dist', 'main.js'))) -and (Test-Path -LiteralPath ([IO.Path]::Combine($layout.App, 'web', 'dist', 'index.html')))
    if ($needPackages -or (-not $built)) { Invoke-Build -Layout $layout -Install $needPackages }
    else { Write-Host (T 'install.built-already') }

    # The database, its two roles and the settings files.
    Write-Step (T 'install.database')
    $hadSettings = Test-Path -LiteralPath $layout.Settings
    $setup = @([IO.Path]::Combine($layout.App, 'deploy', 'setup-database.mjs'), '--settings', $layout.Settings, '--port', ([string]$Port))
    if ($Domain) { $setup += @('--origin', ('https://' + $Domain)) }
    if ($SingleRole) { $setup += '--single-role' }
    $asked = $false
    try {
        if (-not $hadSettings) { $asked = Request-PostgresPassword }
        & node @setup | Out-Host
        if (($LASTEXITCODE -ne 0) -and $hadSettings -and (-not $env:PGPASSWORD)) {
            # The settings file is there, but something it names is not: making it needs the administrator.
            $asked = Request-PostgresPassword
            & node @setup | Out-Host
        }
        if ($LASTEXITCODE -ne 0) { throw (T 'install.database-failed') }
    }
    finally {
        if ($asked) { Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue }
    }

    Write-Step (T 'install.secrets')
    if ((Invoke-Script -Name 'protect-secrets.ps1' -Arguments @('-Root', $layout.Root, '-Service', $layout.Service)) -ne 0) { throw (T 'install.secrets-failed') }

    # The service.
    $address = Get-AppAddress -Layout $layout
    if (Get-Service -Name $layout.Service -ErrorAction SilentlyContinue) {
        Write-Step (T 'install.service-kept' $layout.Service)
    }
    else {
        Write-Step (T 'update.migrating')
        if ((Invoke-AdminCli -Layout $layout -Arguments @('migrate') -AsOwner) -ne 0) { throw (T 'update.migrate-failed' $LASTEXITCODE) }

        Write-Step (T 'install.service' $layout.Service)
        $node = [string](Get-Command -Name 'node').Source
        if ($node.StartsWith(($env:SystemDrive + '\Users\'), [StringComparison]::OrdinalIgnoreCase)) { throw (T 'install.node-in-profile' $node) }
        $winswSource = $WinSW
        if (-not $winswSource) { $winswSource = [IO.Path]::Combine($layout.Tools, 'WinSW-x64.exe') }
        if (-not (Test-Path -LiteralPath $winswSource)) {
            if ($WinSW) { throw (T 'install.no-winsw' $WinSW) }
            Get-Download -Url $script:WinSwUrl -Target $winswSource -Sha256 $script:WinSwSha256
        }
        $exe = [IO.Path]::Combine($layout.ServiceFolder, ($layout.Service + '.exe'))
        Copy-Item -LiteralPath $winswSource -Destination $exe -Force
        $xml = Get-Filled -Template 'SafarApp.xml.template' -Xml -Values @{ ID = $layout.Service; NODE = $node; SETTINGS = $layout.Settings; APP = $layout.App; POSTGRES = $postgres; LOGS = $layout.Logs }
        Write-Utf8File -Path ([IO.Path]::Combine($layout.ServiceFolder, ($layout.Service + '.xml'))) -Text $xml
        Invoke-Native -File $exe -Arguments @('install')
        Start-Service -Name $layout.Service
        if (-not (Wait-Application -Layout $layout)) { throw (T 'install.silent' $layout.Logs $layout.Service) }
        Write-Utf8File -Path $layout.StateFile -Text (Get-Git -Arguments @('-C', $layout.App, 'rev-parse', 'HEAD'))
    }

    # The proxy. One that is there, ours or another project's, is never installed over, replaced or restarted.
    if (-not $NoProxy) {
        Write-Step (T 'install.proxy')
        $appPort = ([Uri]$address).Port
        $site = $Domain
        if (-not $site) { $site = 'safar.example.uz' }
        $listening = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { ($_.LocalPort -eq 80) -or ($_.LocalPort -eq 443) })
        if (Get-Service -Name $layout.ProxyService -ErrorAction SilentlyContinue) {
            Write-Host (T 'install.proxy-kept' $layout.ProxyService)
        }
        elseif ($listening.Count -gt 0) {
            # Somebody else's proxy serves this machine: say whose, and what to add to it by hand.
            $programs = @()
            foreach ($id in @($listening | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique)) {
                $process = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($process) {
                    $program = [string]$process.Path
                    if (-not $program) { $program = [string]$process.ProcessName }
                    if ($programs -notcontains $program) { $programs += $program }
                }
            }
            Write-Host (T 'install.proxy-foreign' ($programs -join ', '))
            Write-Host (T 'install.proxy-lines')
            Write-Host ''
            Write-Host ('    ' + $site + ' {')
            Write-Host ('        reverse_proxy 127.0.0.1:' + $appPort)
            Write-Host '    }'
            Write-Host ''
            Write-Host (T 'install.proxy-reload')
            Write-Host '    .\caddy.exe reload --config Caddyfile --adapter caddyfile'
        }
        elseif (-not $Domain) {
            Write-Host (T 'install.proxy-no-domain')
        }
        else {
            # A clean machine: Caddy of our own, as a service.
            $caddy = [IO.Path]::Combine($layout.Tools, 'caddy.exe')
            if (-not (Test-Path -LiteralPath $caddy)) {
                $zip = [IO.Path]::Combine($layout.Tools, 'caddy.zip')
                Get-Download -Url $script:CaddyUrl -Target $zip -Sha256 $script:CaddySha256
                $unpacked = [IO.Path]::Combine($layout.Tools, 'caddy-unpacked')
                if (Test-Path -LiteralPath $unpacked) { Remove-Item -LiteralPath $unpacked -Recurse -Force }
                Expand-Archive -LiteralPath $zip -DestinationPath $unpacked -Force
                Copy-Item -LiteralPath ([IO.Path]::Combine($unpacked, 'caddy.exe')) -Destination $caddy -Force
                Remove-Item -LiteralPath $unpacked -Recurse -Force
                Remove-Item -LiteralPath $zip -Force
            }
            if (-not (Test-Path -LiteralPath $layout.Caddyfile)) {
                Write-Utf8File -Path $layout.Caddyfile -Text (Get-Filled -Template 'Caddyfile.template' -Values @{ DOMAIN = $Domain; PORT = ([string]$appPort) })
            }
            if (-not (Test-Path -LiteralPath $layout.CaddyData)) { New-Item -ItemType Directory -Force -Path $layout.CaddyData | Out-Null }
            $winswSource = $WinSW
            if (-not $winswSource) { $winswSource = [IO.Path]::Combine($layout.Tools, 'WinSW-x64.exe') }
            if (-not (Test-Path -LiteralPath $winswSource)) {
                if ($WinSW) { throw (T 'install.no-winsw' $WinSW) }
                Get-Download -Url $script:WinSwUrl -Target $winswSource -Sha256 $script:WinSwSha256
            }
            $proxyExe = [IO.Path]::Combine($layout.ServiceFolder, ($layout.ProxyService + '.exe'))
            Copy-Item -LiteralPath $winswSource -Destination $proxyExe -Force
            $proxyXml = Get-Filled -Template 'SafarProxy.xml.template' -Xml -Values @{ ID = $layout.ProxyService; CADDY = $caddy; CADDYFILE = $layout.Caddyfile; CADDYDATA = $layout.CaddyData; LOGS = $layout.Logs }
            Write-Utf8File -Path ([IO.Path]::Combine($layout.ServiceFolder, ($layout.ProxyService + '.xml'))) -Text $proxyXml
            Invoke-Native -File $proxyExe -Arguments @('install')
            foreach ($rule in @(@{ Name = 'Safar HTTP (certificate and redirect)'; Port = 80 }, @{ Name = 'Safar HTTPS'; Port = 443 })) {
                if (-not (Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue)) {
                    New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP -LocalPort $rule.Port -Action Allow -Profile Any | Out-Null
                }
            }
            Start-Service -Name $layout.ProxyService
            Write-Host (T 'install.proxy-installed' $layout.ProxyService $Domain)
        }
    }

    if (-not $NoBackupTask) {
        if (Get-ScheduledTask -TaskName $layout.BackupTask -ErrorAction SilentlyContinue) {
            Write-Step (T 'install.task-kept' $layout.BackupTask)
        }
        else {
            Write-Step (T 'install.task')
            if ((Invoke-Script -Name 'schedule-backup.ps1' -Arguments @('-Root', $layout.Root)) -ne 0) {
                Write-Host (T 'install.task-failed') -ForegroundColor Yellow
            }
        }
    }

    Write-Step (T 'install.report')
    $verifyCode = Invoke-Script -Name 'verify.ps1' -Arguments @('-Root', $layout.Root, '-Service', $layout.Service)
    Write-Host ''
    if ($verifyCode -eq 0) { Write-Host (T 'install.done') -ForegroundColor Green }
    else { Write-Host (T 'install.done-with-problems') -ForegroundColor Yellow }
    Write-Host (T 'install.next')
}
