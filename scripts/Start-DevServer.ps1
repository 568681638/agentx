# Start the development copy of uni-agent next to the installed one.
# It uses its own port and data folder, so the stable plugin and its sessions are not touched.
param(
    [int]$Port = 47822,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'ClaudeCodeSidebar-dev'),
    [switch]$CopyStableData
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot

$stable = Join-Path $env:LOCALAPPDATA 'ClaudeCodeSidebar'
if ($CopyStableData -or -not (Test-Path -LiteralPath $DataRoot)) {
    New-Item -ItemType Directory -Force -Path $DataRoot | Out-Null
    # Copy history as a snapshot. The stable token, log and trace files stay with the stable service.
    foreach ($item in @('sessions', 'uploads', 'clipboard-history', 'projects.json', 'project-names.json', 'project-layout.json')) {
        $source = Join-Path $stable $item
        if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $DataRoot -Recurse -Force }
    }
}

$env:CC_SIDEBAR_HOME = $DataRoot
$env:CC_SIDEBAR_PORT = "$Port"
if (-not $env:CC_SIDEBAR_DEFAULT_PROJECT) { $env:CC_SIDEBAR_DEFAULT_PROJECT = (Resolve-Path $root).Path }
$native = Join-Path $env:APPDATA 'npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
if (-not $env:CC_SIDEBAR_CLAUDE_EXECUTABLE -and (Test-Path -LiteralPath $native)) { $env:CC_SIDEBAR_CLAUDE_EXECUTABLE = $native }

# --open starts the service when needed, replaces an idle outdated one, and opens the browser.
& node (Join-Path $root 'server.mjs') --open
if ($LASTEXITCODE -ne 0) { throw 'The development service did not start.' }
Write-Host "uni-agent dev: http://127.0.0.1:$Port/  data: $DataRoot"
