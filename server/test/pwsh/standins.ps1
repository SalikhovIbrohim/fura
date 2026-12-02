# Stand-ins for what only Windows has, so that deploy\windows\update.ps1 and restore.ps1 can run under PowerShell 7
# on Linux or macOS in deploy-update-pwsh.test.ts. The scripts themselves are not changed for the test: these
# functions and aliases are loaded first (runner.ps1), and the scripts find them where Windows has its own.
#
#   the service      one program started by service.mjs, with the rules of Windows that the scripts lean on:
#                    a disabled service cannot be started, and stopping a stopped one is not an error
#   administrator    always, unless SAFAR_SIM_NOT_ADMIN is set
#   Read-Host        answers from <state>/answers.txt, one line a question; no answer prepared is an error
#   the waiting      as long as SAFAR_SIM_WAIT_SECONDS says, not the two minutes of the server
#
# What the scripts ask Windows about the firewall, the files and the Task Scheduler does not exist here; they leave
# out what they cannot find out, which is what they do on a Windows that refuses to answer.

$global:SimState = $env:SAFAR_SIM_STATE
$global:SimHome = $PSScriptRoot
if (-not $global:SimState) { throw 'SAFAR_SIM_STATE is not set' }

function global:Sim-Log {
    param([string]$Text)
    Add-Content -LiteralPath (Join-Path $global:SimState 'calls.log') -Value $Text
}

function global:Sim-Service {
    param([string]$Action)
    $answer = @(& node (Join-Path $global:SimHome 'service.mjs') $Action $global:SimState)
    if ($LASTEXITCODE -ne 0) { throw ('the stand-in service could not ' + $Action) }
    return (($answer -join '').Trim())
}

function global:Sim-KnownService {
    param([string]$Name)
    return ($Name -eq (Sim-Service 'name'))
}

function global:Get-Service {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Name)
    if ($Name -like '*[*]') { return }
    if (-not (Sim-KnownService $Name)) {
        Write-Error ("Cannot find any service with service name '" + $Name + "'.")
        return
    }
    [pscustomobject]@{ Name = $Name; Status = (Sim-Service 'status') }
}

function global:Start-Service {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Name)
    Sim-Log ('Start-Service ' + $Name)
    if (-not (Sim-KnownService $Name)) { throw ("Cannot find any service with service name '" + $Name + "'.") }
    if ((Sim-Service 'startmode') -eq 'Disabled') {
        throw ("Service '" + $Name + "' cannot be started due to the following error: Cannot start service " + $Name + " on computer '.'.")
    }
    $null = Sim-Service 'start'
}

function global:Stop-Service {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Name, [switch]$Force)
    Sim-Log ('Stop-Service ' + $Name)
    if (-not (Sim-KnownService $Name)) { throw ("Cannot find any service with service name '" + $Name + "'.") }
    $null = Sim-Service 'stop'
}

function global:Set-Service {
    [CmdletBinding()]
    param([Parameter(Position = 0)][string]$Name, [ValidateSet('Automatic', 'Manual', 'Disabled')][string]$StartupType)
    Sim-Log ('Set-Service ' + $Name + ' ' + $StartupType)
    if (-not (Sim-KnownService $Name)) { throw ("Cannot find any service with service name '" + $Name + "'.") }
    $null = Sim-Service ('set-' + $StartupType.ToLowerInvariant())
}

function global:Get-CimInstance {
    [CmdletBinding()]
    param([string]$ClassName, [string]$Filter)
    if ($ClassName -ne 'Win32_Service') { throw ('the stand-in knows no class ' + $ClassName) }
    if ($Filter -notmatch "^Name='([^']+)'$") { throw ('the stand-in does not read the filter ' + $Filter) }
    $name = $Matches[1]
    if (-not (Sim-KnownService $name)) { return }
    [pscustomobject]@{ Name = $name; State = (Sim-Service 'status'); StartMode = (Sim-Service 'startmode'); StartName = 'LocalSystem' }
}

function global:Read-Host {
    param([Parameter(Position = 0)][string]$Prompt, [switch]$AsSecureString)
    $file = Join-Path $global:SimState 'answers.txt'
    $lines = @()
    if (Test-Path -LiteralPath $file) { $lines = @(Get-Content -LiteralPath $file) }
    if ($lines.Count -eq 0) { throw ('Read-Host (' + $Prompt + ') would wait for a person, and no answer was prepared') }
    $rest = @()
    if ($lines.Count -gt 1) { $rest = $lines[1..($lines.Count - 1)] }
    Set-Content -LiteralPath $file -Value $rest
    Write-Host ($Prompt + ': ...')
    if ($AsSecureString) { return (ConvertTo-SecureString -String ([string]$lines[0]) -AsPlainText -Force) }
    return [string]$lines[0]
}

# An alias wins over a function of the same name, so these replace what common.ps1 defines without touching it.
function global:Sim-AssertAdministrator {
    if ($env:SAFAR_SIM_NOT_ADMIN) { throw (T 'common.not-administrator') }
}
Set-Alias -Name Assert-Administrator -Value Sim-AssertAdministrator -Scope Global

function global:Sim-WaitApplication {
    param($Layout, [int]$Seconds = 120, [string]$Address)
    $limit = [int]$env:SAFAR_SIM_WAIT_SECONDS
    if (($limit -gt 0) -and ($Seconds -gt $limit)) { $Seconds = $limit }
    $real = Get-Command -Name Wait-Application -CommandType Function
    return (& $real -Layout $Layout -Seconds $Seconds -Address $Address)
}
Set-Alias -Name Wait-Application -Value Sim-WaitApplication -Scope Global
