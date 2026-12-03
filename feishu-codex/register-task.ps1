[CmdletBinding()]
param([string] $NodeExecutable)

$ErrorActionPreference = 'Stop'
$taskName = 'Codex Feishu Bridge'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'config.json') -PathType Leaf)) {
    throw 'Run setup.ps1 or create config.json before registering the task.'
}
if (!$NodeExecutable) {
    $NodeExecutable = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
}
$bridge = Join-Path $PSScriptRoot 'bridge.mjs'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$argument = '"' + $bridge + '"'
$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing) {
    $current = @($existing.Actions)
    if ($current.Count -eq 1 -and $current[0].Execute -eq $NodeExecutable -and
        $current[0].Arguments -eq $argument -and $current[0].WorkingDirectory -eq $PSScriptRoot) {
        Write-Output "Kept existing '$taskName' scheduled task."
        return
    }
    throw "A scheduled task named '$taskName' uses a different command. Review it in Task Scheduler."
}
$action = New-ScheduledTaskAction -Execute $NodeExecutable -Argument $argument -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Write-Output "Registered '$taskName' for $user."
