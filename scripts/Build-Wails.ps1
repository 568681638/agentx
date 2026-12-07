# Build the Wails desktop package: one exe with the page, vendor scripts and Go backend embedded.
#
# The app no longer needs Node.js or a separate app folder at run time.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Build-Wails.ps1 [-CreateShortcut]
param(
    [string]$OutputDir = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist/agentx'),
    [switch]$CreateShortcut
)
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$ui = Join-Path $source 'desktop-wails/ui'

if (Get-Process -Name agentx -ErrorAction SilentlyContinue) {
    throw 'agentx is running; close it before building so the exe can be replaced.'
}

# 1. Stage the files embedded into the exe (go:embed all:ui).
New-Item -ItemType Directory -Force -Path $ui | Out-Null
foreach ($file in 'chat.html', 'Show-ReplyNotification.ps1', 'Pick-ProjectFolder.ps1') {
    Copy-Item -LiteralPath (Join-Path $source $file) -Destination (Join-Path $ui $file) -Force
}
foreach ($dir in 'vendor', 'assets') {
    robocopy (Join-Path $source $dir) (Join-Path $ui $dir) /MIR /XD darwin-arm64 darwin-x64 win32-arm64 /NFL /NDL /NJH /NJS /NP | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "Copying $dir failed (robocopy exit $LASTEXITCODE)." }
}
# Page modules: desktop-wails/web is the source of truth, embedded as ui/app.
robocopy (Join-Path $source 'desktop-wails/web') (Join-Path $ui 'app') /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copying web modules failed (robocopy exit $LASTEXITCODE)." }

# 2. Build.
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$exe = Join-Path $OutputDir 'agentx.exe'
Push-Location (Join-Path $source 'desktop-wails')
try {
    go build -tags production -ldflags '-H windowsgui -s -w' -o $exe .
    if ($LASTEXITCODE -ne 0) { throw 'go build failed.' }
} finally { Pop-Location }

if ($CreateShortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'agentx.lnk'))
    $link.TargetPath = $exe
    $link.WorkingDirectory = $OutputDir
    $link.IconLocation = $exe + ',0'
    $link.Description = 'agentx'
    $link.Save()
}

$size = [math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 1)
Write-Host "agentx exe: $exe ($size MB, no Node.js needed)"
