# Reinstall the local plugin and reconnect its worker without closing Codex.
$ErrorActionPreference = 'Stop'

$pluginRoot = $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $pluginRoot '.codex-plugin/plugin.json') -Raw | ConvertFrom-Json
$serverPath = (Resolve-Path -LiteralPath (Join-Path $pluginRoot 'server.mjs')).Path
$serverArgument = '(?:\s|^)(?:"{0}"|{0})(?=\s|$)' -f [regex]::Escape($serverPath)
$installer = (Resolve-Path -LiteralPath (Join-Path $pluginRoot '../../install.py')).Path
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME '.codex' }

function Get-ClaudeSidebarWorkers {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Replace('/', '\') -match $serverArgument }
}

function Assert-ClaudeSidebarIdle($workers) {
    foreach ($worker in $workers) {
        $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($worker.ProcessId)" |
            Where-Object Name -ne 'conhost.exe'
        if ($children) {
            throw 'Claude Code has an active child process. Wait for the CC operation to finish and run this script again.'
        }
    }
}

Assert-ClaudeSidebarIdle @(Get-ClaudeSidebarWorkers)

& python $installer --plugin-only
if ($LASTEXITCODE -ne 0) { throw 'Codex could not install the Claude Code plugin.' }

$installedRoot = Join-Path $codexHome "plugins/cache/ai-agent-local/claude-code-sidebar/$($manifest.version)"
foreach ($file in @('server.mjs', 'chat.html', 'assets/claude-code.png', 'Show-ReplyNotification.ps1', 'Pick-ProjectFolder.ps1', '.mcp.json', '.codex-plugin/plugin.json')) {
    $sourceHash = (Get-FileHash -LiteralPath (Join-Path $pluginRoot $file)).Hash
    $installedHash = (Get-FileHash -LiteralPath (Join-Path $installedRoot $file)).Hash
    if ($sourceHash -ne $installedHash) { throw "Installed copy of $file differs from the source." }
}

$workers = @(Get-ClaudeSidebarWorkers)
Assert-ClaudeSidebarIdle $workers
foreach ($worker in $workers) {
    Stop-Process -Id $worker.ProcessId
}

$reloadToken = [uri]::EscapeDataString('/?reload=' + [Guid]::NewGuid().ToString('N'))
Start-Process "codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code?path=$reloadToken"

for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if (Get-ClaudeSidebarWorkers) {
        Write-Host 'Installed files verified and CC plugin worker started. Codex was not restarted.'
        return
    }
    Start-Sleep -Milliseconds 500
}

throw 'The installed files are current, but no CC worker started. Open Claude Code from the Codex sidebar and check the plugin.'
