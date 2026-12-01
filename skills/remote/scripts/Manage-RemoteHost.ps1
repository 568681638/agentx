[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('List','Add','Remove')]
    [string] $Action,

    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$')]
    [string] $Remote,

    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string] $SshHost,

    [ValidatePattern('^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$')]
    [string] $User,

    [ValidateRange(1,65535)]
    [int] $Port,

    [ValidatePattern('^/[^\x00\r\n]*$')]
    [string] $DefaultDirectory
)
$ErrorActionPreference = 'Stop'
$hostDir = Join-Path $PSScriptRoot '../hosts'
if ($Action -eq 'List') {
    Get-ChildItem -LiteralPath $hostDir -Filter '*.json' -File | ForEach-Object {
        $entry = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json
        [pscustomobject]@{ Alias = $_.BaseName; SshHost = $entry.sshHost; User = $entry.user; Port = $entry.port; DefaultDirectory = $entry.defaultDirectory }
    }
    return
}
if (-not $Remote) { throw 'Specify -Remote.' }
$entryPath = Join-Path $hostDir "$Remote.json"
if ($Action -eq 'Remove') {
    Remove-Item -LiteralPath $entryPath
    return
}
if (-not $SshHost) { throw 'Specify -SshHost.' }
if (Test-Path -LiteralPath $entryPath) { throw "Alias already exists: $Remote" }
$entry = [ordered]@{ sshHost = $SshHost }
if ($User) { $entry.user = $User }
if ($Port) { $entry.port = $Port }
if ($DefaultDirectory) { $entry.defaultDirectory = $DefaultDirectory }
[IO.File]::WriteAllText($entryPath, ($entry | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
