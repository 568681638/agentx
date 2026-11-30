$ErrorActionPreference = 'Stop'

$appId = 'ClaudeCodeSidebar'
$registration = "HKCU:\Software\Classes\AppUserModelId\$appId"
if (!(Test-Path -LiteralPath $registration)) {
    New-Item -Path $registration -Force | Out-Null
    New-ItemProperty -LiteralPath $registration -Name DisplayName -Value 'Claude Code' -PropertyType String -Force | Out-Null
}
$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]
$document = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime]::new()
$document.LoadXml(@'
<toast activationType="protocol" launch="codex://plugins/claude-code-sidebar@ai-agent-local/app/open_claude_code">
  <visual>
    <binding template="ToastGeneric">
      <text/>
      <text/>
    </binding>
  </visual>
</toast>
'@)
if ($env:CC_NOTIFICATION_LINK) {
    $document.DocumentElement.SetAttribute('launch', $env:CC_NOTIFICATION_LINK)
}
$text = $document.GetElementsByTagName('text')
[void]$text.Item(0).AppendChild($document.CreateTextNode($env:CC_NOTIFICATION_TITLE))
[void]$text.Item(1).AppendChild($document.CreateTextNode($env:CC_NOTIFICATION_BODY))
$notification = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($document)
$notification.Group = 'ClaudeSidebar'
$notification.ExpirationTime = [DateTimeOffset]::Now.AddHours(1)
$manager::CreateToastNotifier($appId).Show($notification)
