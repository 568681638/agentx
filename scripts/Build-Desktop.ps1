# Build a double-click uni-agent desktop package.
#
# The package contains the app files plus a tiny C# launcher. It reuses the installed
# Node.js and Microsoft Edge instead of bundling a browser runtime, so the whole folder
# stays around 6 MB (an Electron build would add 100+ MB).
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File Build-Desktop.ps1 -CreateShortcut
param(
    [int]$Port = 47822,
    [string]$DataRoot = (Join-Path $env:LOCALAPPDATA 'ClaudeCodeSidebar-dev'),
    [string]$DefaultProject = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [string]$OutputDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist/uni-agent'),
    [string]$NodePath = '',
    [string]$EdgePath = '',
    [string]$WindowSize = '1280,800',
    [switch]$CreateShortcut,
    [switch]$NoClean
)
$ErrorActionPreference = 'Stop'

$source = Split-Path -Parent $PSScriptRoot

if (-not $NodePath) {
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { $NodePath = $command.Source }
}
if (-not $NodePath) { $NodePath = Join-Path $env:ProgramFiles 'nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $NodePath)) {
    throw "Node.js was not found. Install it or pass -NodePath."
}
$NodePath = (Resolve-Path -LiteralPath $NodePath).Path

if (-not $EdgePath) {
    foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, $env:LOCALAPPDATA)) {
        if (-not $base) { continue }
        $candidate = Join-Path $base 'Microsoft\Edge\Application\msedge.exe'
        if (Test-Path -LiteralPath $candidate) { $EdgePath = $candidate; break }
    }
}
if (-not $EdgePath) {
    throw "Microsoft Edge was not found. Pass -EdgePath or install Edge."
}
$EdgePath = (Resolve-Path -LiteralPath $EdgePath).Path

if ((Test-Path -LiteralPath $OutputDir) -and -not $NoClean) {
    Remove-Item -LiteralPath $OutputDir -Recurse -Force
}
$app = Join-Path $OutputDir 'app'
New-Item -ItemType Directory -Force -Path $app | Out-Null

function Copy-AppItem([string]$Path, [string]$Destination) {
    if (Test-Path -LiteralPath $Path -PathType Container) {
        New-Item -ItemType Directory -Force -Path $Destination | Out-Null
        foreach ($Child in Get-ChildItem -LiteralPath $Path) {
            Copy-AppItem $Child.FullName (Join-Path $Destination $Child.Name)
        }
        return
    }
    # Running terminals keep conpty.node and friends open. Skip files that already match
    # so a rebuild does not fail just because the package is in use.
    if ((Test-Path -LiteralPath $Destination -PathType Leaf) -and
        (Get-FileHash -LiteralPath $Path).Hash -eq (Get-FileHash -LiteralPath $Destination).Hash) { return }
    Copy-Item -LiteralPath $Path -Destination $Destination -Force
}

$items = @(
    'server.mjs', 'remote.mjs', 'terminal.mjs', 'chat.html',
    'Pick-ProjectFolder.ps1', 'Show-ReplyNotification.ps1',
    'assets', 'agents', 'vendor'
)
foreach ($item in $items) {
    $path = Join-Path $source $item
    if (-not (Test-Path -LiteralPath $path)) { throw "Missing app file: $path" }
    Copy-AppItem $path (Join-Path $app $item)
}

$icon = Join-Path $source 'assets\uni-agent.ico'
if (-not (Test-Path -LiteralPath $icon)) {
    throw "Missing app icon: $icon"
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) {
    $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $csc)) {
    throw "The .NET Framework compiler (csc.exe) was not found."
}

$exe = Join-Path $OutputDir 'uni-agent.exe'
$cscArgs = @(
    '-nologo', '-target:winexe', '-optimize+', '-codepage:65001',
    "-out:$exe", "-win32icon:$icon", '-r:System.Web.Extensions.dll', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
    (Join-Path $source 'desktop\DesktopLauncher.cs')
)
& $csc $cscArgs
if ($LASTEXITCODE -ne 0) { throw "Compiling DesktopLauncher.cs failed." }

$config = [ordered]@{
    appRoot        = 'app'
    port           = $Port
    dataRoot       = $DataRoot
    defaultProject = $DefaultProject
    node           = $NodePath
    edge           = $EdgePath
    windowSize     = $WindowSize
}
$json = $config | ConvertTo-Json
[System.IO.File]::WriteAllText((Join-Path $OutputDir 'desktop.json'), $json, (New-Object System.Text.UTF8Encoding($false)))

if ($CreateShortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'uni-agent.lnk'))
    $link.TargetPath = $exe
    $link.WorkingDirectory = $OutputDir
    $link.IconLocation = $exe + ',0'
    $link.Description = 'uni-agent'
    $link.Save()
}

$size = [math]::Round(((Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
Write-Host ""
Write-Host "uni-agent desktop package: $OutputDir"
Write-Host "  size:      $size MB (Node.js and Edge are shared, not bundled)"
Write-Host "  launch:    $exe"
Write-Host "  data:      $DataRoot"
Write-Host "  window:    http://127.0.0.1:$Port/"
if ($CreateShortcut) { Write-Host "  shortcut:  Desktop\uni-agent.lnk" }