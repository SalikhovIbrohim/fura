# What "powershell.exe -File <script> <parameters>" does, with the stand-ins loaded first: runs the script with its
# named parameters and ends with its exit code.
. "$PSScriptRoot/standins.ps1"
$file = [string]$args[0]
$named = @{}
$at = 1
while ($at -lt $args.Count) {
    $word = [string]$args[$at]
    if ($word -notmatch '^-([A-Za-z]+)$') { Write-Host ('runner.ps1: a value without a parameter name: ' + $word); exit 64 }
    $name = $Matches[1]
    if (($at + 1 -lt $args.Count) -and ([string]$args[$at + 1] -notmatch '^-[A-Za-z]+$')) {
        $named[$name] = $args[$at + 1]
        $at += 2
    }
    else {
        $named[$name] = $true
        $at += 1
    }
}
$global:LASTEXITCODE = 0
& $file @named
exit $LASTEXITCODE
