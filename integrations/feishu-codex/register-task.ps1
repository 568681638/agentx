[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$taskName = 'Codex Feishu Bridge'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    throw "A scheduled task named '$taskName' already exists. Update it in Task Scheduler after checking the current instance."
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'config.json') -PathType Leaf)) {
    throw 'Run setup.ps1 or create config.json before registering the task.'
}
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$bridge = Join-Path $PSScriptRoot 'bridge.mjs'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $bridge + '"') -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Write-Output "Registered '$taskName' for $user."
