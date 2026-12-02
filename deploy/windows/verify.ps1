#Requires -Version 5.1
<#
.SYNOPSIS
  Says what is right and what is wrong with this installation, in Russian. Changes nothing.

.DESCRIPTION
  Looks at what only Windows knows (the service, who listens on the ports of the application and of the database,
  the firewall, who may read the settings, the backup task) and hands it to deploy\check.mjs, which looks at the
  rest: whether the application answers, whether migrations wait, which database role the application runs as, how
  old the newest copy is and whether copies leave the machine, where the bot delivers. Every line that is not "ok"
  comes with the command that puts it right.

    powershell -ExecutionPolicy Bypass -File deploy\windows\verify.ps1

  Run in PowerShell as administrator: after protect-secrets.ps1 nobody else may read the settings.

  Exit code 1 when anything failed.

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
    # Not for a change: the settings and the firewall are read, and only an administrator may read them.
    Assert-Administrator
    $layout = Get-SafarLayout -Root $Root -Service $Service
    Assert-Node
    Assert-Settings -Layout $layout
    $exitCode = Show-SafarChecks -Layout $layout
    if ($exitCode -ne 0) { exit 1 }
}
