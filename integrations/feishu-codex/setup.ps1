[CmdletBinding()]
param(
    [Parameter(Mandatory)] [ValidatePattern('^ou_[A-Za-z0-9_]+$')] [string] $Owner,
    [Parameter(Mandatory)] [string] $Profile,
    [string] $CodexExecutable,
    [string] $CodexDirectory = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }),
    [string] $LocalProject = (Get-Location).Path,
    [switch] $RegisterAtLogon
)

$ErrorActionPreference = 'Stop'
$configPath = Join-Path $PSScriptRoot 'config.json'
if (Test-Path -LiteralPath $configPath) {
    throw "Config already exists at $configPath. Edit it directly or move it before running setup again."
}
if (-not $CodexExecutable) {
    $CodexExecutable = (Get-Command codex.exe -CommandType Application | Select-Object -First 1).Source
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
& $node -e "require('node:sqlite').DatabaseSync"
if ($LASTEXITCODE -ne 0) { throw 'Install Node.js 24 with node:sqlite support.' }
$npmRoot = & npm root --global
if ($LASTEXITCODE -ne 0) { throw 'Could not locate the global npm package directory.' }
$larkRunner = Join-Path $npmRoot '@larksuite/cli/scripts/run.js'
if (-not (Test-Path -LiteralPath $larkRunner -PathType Leaf)) {
    throw 'Install the Lark CLI with npm install -g @larksuite/cli@1.0.100.'
}
$config = [ordered] @{
    owner = $Owner
    profile = $Profile
    codex = (Resolve-Path -LiteralPath $CodexExecutable).ProviderPath
    larkRunner = $larkRunner
    codexHome = (Resolve-Path -LiteralPath $CodexDirectory).ProviderPath
    localProject = (Resolve-Path -LiteralPath $LocalProject).ProviderPath
}
$config | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding UTF8
Write-Output "Created $configPath"

if ($RegisterAtLogon) {
    & (Join-Path $PSScriptRoot 'register-task.ps1')
}
