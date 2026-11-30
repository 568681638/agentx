[CmdletBinding(DefaultParameterSetName = 'Argument')]
param(
    [Parameter(Mandatory = $true, ParameterSetName = 'Argument')]
    [string] $Script,

    [Parameter(Mandatory = $true, ParameterSetName = 'Stdin')]
    [switch] $ReadScriptFromStdin,

    [string] $RemoteDirectory,

    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$')]
    [string] $Remote,

    [string] $Workspace = (Get-Location).Path
)

$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
if ($ReadScriptFromStdin) {
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
    try {
        $Script = $reader.ReadToEnd()
    }
    finally {
        $reader.Dispose()
    }
}
$body = $Script.Replace("`r`n", "`n")
$binding = $null
if ($env:CODEX_THREAD_ID -match '^[0-9a-fA-F-]{36}$') {
    $threadPath = Join-Path $PSScriptRoot "../threads/$env:CODEX_THREAD_ID.json"
    if (Test-Path -LiteralPath $threadPath) {
        $binding = Get-Content -LiteralPath $threadPath -Raw | ConvertFrom-Json
    }
}
if (-not $binding) {
    $workspacePath = Join-Path $Workspace '.remote-workspace.json'
    $legacyPath = Join-Path $Workspace '.dsw-workspace'
    if (Test-Path -LiteralPath $workspacePath) {
        $binding = Get-Content -LiteralPath $workspacePath -Raw | ConvertFrom-Json
    }
    elseif (Test-Path -LiteralPath $legacyPath) {
        $binding = @{ remote = 'dsw'; directory = [IO.File]::ReadAllText($legacyPath).TrimEnd([char]13,[char]10) }
    }
}
$useSavedConnection = -not $Remote -and $null -ne $binding.connection
if (-not $Remote) { $Remote = $binding.remote }
if (-not $Remote -or $Remote -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$') {
    throw 'Specify a registered -Remote alias or bind this chat/workspace.'
}
if (-not $PSBoundParameters.ContainsKey('RemoteDirectory') -and $Remote -eq $binding.remote) {
    $RemoteDirectory = $binding.directory
}
$hostPath = Join-Path $PSScriptRoot "../hosts/$Remote.json"
if (-not (Test-Path -LiteralPath $hostPath)) { throw "Unknown remote alias: $Remote" }
$registeredHost = Get-Content -LiteralPath $hostPath -Raw | ConvertFrom-Json
$connection = if ($useSavedConnection) {
    $binding.connection
}
else {
    $registeredHost
}
if ($connection.sshHost -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]*$' -or
    ($connection.user -and $connection.user -notmatch '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$') -or
    ($connection.port -and ($connection.port -notmatch '^\d{1,5}$' -or [int]$connection.port -lt 1 -or [int]$connection.port -gt 65535))) {
    throw "Invalid SSH configuration for $Remote"
}
$target = $connection.sshHost
if ($connection.user) { $target = "$($connection.user)@$target" }
$portOption = ''
if ($connection.port) { $portOption = "-p $($connection.port) " }
if (-not $PSBoundParameters.ContainsKey('RemoteDirectory') -and -not $RemoteDirectory) {
    $RemoteDirectory = $registeredHost.defaultDirectory
}
if ($RemoteDirectory) {
    if (-not $RemoteDirectory.StartsWith('/') -or $RemoteDirectory -match '[\x00\r\n]') {
        throw 'RemoteDirectory must be an absolute Linux path on one line.'
    }
    $quotedDirectory = "'" + $RemoteDirectory.Replace("'", "'\" + "'" + "'") + "'"
    $body = "cd -- $quotedDirectory || exit`n$body"
}
$payload = $utf8.GetBytes("$body`n")

$startInfo = [System.Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = (Get-Command ssh.exe -CommandType Application | Select-Object -First 1).Source
$startInfo.Arguments = '-T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 ' + $portOption + $target + ' bash -s'
$startInfo.UseShellExecute = $false
$startInfo.RedirectStandardInput = $true

$process = [System.Diagnostics.Process]::Start($startInfo)
try {
    try {
        $process.StandardInput.BaseStream.Write($payload, 0, $payload.Length)
    }
    catch [System.IO.IOException] {
        # SSH can close stdin before accepting the script on connection failure.
    }
    finally {
        $process.StandardInput.Close()
    }
    $process.WaitForExit()
    exit $process.ExitCode
}
finally {
    $process.Dispose()
}