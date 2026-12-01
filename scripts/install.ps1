[CmdletBinding()]
param([ValidateSet('gui', 'install', 'uninstall', 'status')] [string]$Action = 'gui')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
$exe = Join-Path $root "release/PixelTrace-$version-Setup.exe"
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw 'Build the Windows setup first with npm run release.'
}
if ($Action -eq 'gui') {
    $child = Start-Process -FilePath $exe -PassThru -Wait
    exit $child.ExitCode
} else {
    & $exe "--$Action" | Out-Host
    exit $LASTEXITCODE
}
