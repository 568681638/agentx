[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $Remote,
    [string] $RemoteDirectory = '',
    [ValidateSet('Chat','Workspace')]
    [string] $Scope = 'Chat',
    [string] $Workspace = (Get-Location).Path
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
if ($Remote -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$') {
    throw 'Invalid remote name.'
}
$hostPath = Join-Path $PSScriptRoot "../hosts/$Remote.json"
$connection = Get-Content -LiteralPath $hostPath -Raw | ConvertFrom-Json
if (-not $PSBoundParameters.ContainsKey('RemoteDirectory')) {
    $RemoteDirectory = $connection.defaultDirectory
}
if ($Scope -eq 'Chat') {
    if ($env:CODEX_THREAD_ID -notmatch '^[0-9a-fA-F-]{36}$') {
        throw 'Run this from the Codex chat to bind.'
    }
    $binding = Join-Path $PSScriptRoot "../threads/$env:CODEX_THREAD_ID.json"
}
else {
    $Workspace = (Resolve-Path -LiteralPath $Workspace).ProviderPath
    $binding = Join-Path $Workspace '.remote-workspace.json'
}
& (Join-Path $PSScriptRoot 'Invoke-Remote.ps1') -Remote $Remote -RemoteDirectory $RemoteDirectory -Script 'pwd -P'
if ($LASTEXITCODE -ne 0) { throw "Could not verify remote $Remote and its directory." }
[ordered]@{remote=$Remote;directory=$RemoteDirectory;connection=$connection} | ConvertTo-Json | ForEach-Object {
    [IO.File]::WriteAllText($binding, $_, $utf8)
}
if ($Scope -eq 'Workspace') {
    $agents = Join-Path $Workspace 'AGENTS.md'
    $marker = '<!-- remote workspace -->'
    if (-not (Test-Path -LiteralPath $agents) -or -not [IO.File]::ReadAllText($agents).Contains($marker)) {
        $skillDoc = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../SKILL.md'))
        [IO.File]::AppendAllText($agents, "`n`n$marker`nUse the remote skill at $skillDoc for repository work in this workspace. Pass this local workspace to Invoke-Remote.ps1 with -Workspace. Follow explicit local or remote destinations from the user.`n", $utf8)
    }
}
Write-Output "Saved remote binding to $binding"