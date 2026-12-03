using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

// Double-click launcher for the frozen uni-agent package.
// It reads desktop.json next to the exe, starts server.mjs --desktop with the packaged
// environment, and shows the error stream in a message box if the service cannot start.
internal static class Program
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBoxW(IntPtr owner, string text, string caption, uint type);

    private static void Fail(string message)
    {
        MessageBoxW(IntPtr.Zero, message, "uni-agent", 0x10);
        Environment.Exit(1);
    }

    private static void RegisterProtocol(string executable)
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(@"Software\Classes\uni-agent"))
            {
                key.SetValue("", "URL:uni-agent");
                key.SetValue("URL Protocol", "");
                using (RegistryKey icon = key.CreateSubKey(@"DefaultIcon"))
                    icon.SetValue("", "\"" + executable + "\",0");
                using (RegistryKey command = key.CreateSubKey(@"shell\open\command"))
                    command.SetValue("", "\"" + executable + "\" \"%1\"");
            }
        }
        catch
        {
            // Notifications still work as plain toasts if the registry is read-only.
        }
    }

    // Keep the default window comfortably inside the current work area and center it.
    // The configured size is an upper bound, so smaller screens and display scaling
    // cannot push part of the interface off screen.
    private static int[] WindowGeometry(string configured)
    {
        Rectangle area;
        try { area = Screen.PrimaryScreen.WorkingArea; }
        catch { area = new Rectangle(0, 0, 1280, 800); }
        int width = 1280, height = 800, parsed;
        string[] parts = (configured ?? "").Split(',');
        if (parts.Length == 2 && int.TryParse(parts[0].Trim(), out parsed) && parsed >= 640) width = parsed;
        if (parts.Length == 2 && int.TryParse(parts[1].Trim(), out parsed) && parsed >= 480) height = parsed;
        width = Math.Min(width, Math.Max(640, (int)(area.Width * 0.92)));
        height = Math.Min(height, Math.Max(480, (int)(area.Height * 0.92)));
        int x = area.Left + Math.Max(0, (area.Width - width) / 2);
        int y = area.Top + Math.Max(0, (area.Height - height) / 2);
        return new int[] { width, height, x, y };
    }

    // A notification click launches uni-agent://session/<id>. Only accept the
    // session IDs the app creates and turn the URI into the app's query string.
    private static string SessionId(string[] args)
    {
        foreach (string arg in args)
        {
            Uri uri;
            if (string.IsNullOrWhiteSpace(arg) || !Uri.TryCreate(arg, UriKind.Absolute, out uri)) continue;
            if (!uri.Scheme.Equals("uni-agent", StringComparison.OrdinalIgnoreCase)) continue;
            string id = "";
            if (uri.Host.Equals("session", StringComparison.OrdinalIgnoreCase))
            {
                id = uri.AbsolutePath.Trim('/');
            }
            else
            {
                foreach (string part in uri.Query.TrimStart('?').Split('&'))
                {
                    int equals = part.IndexOf('=');
                    if (equals > 0 && part.Substring(0, equals) == "session")
                        id = Uri.UnescapeDataString(part.Substring(equals + 1));
                }
            }
            id = id.Trim();
            if (id.Length == 0 || id.Length > 128) continue;
            bool valid = true;
            foreach (char c in id)
            {
                if (!char.IsLetterOrDigit(c) && c != '-' && c != '_' && c != '.') { valid = false; break; }
            }
            if (valid) return id;
        }
        return "";
    }

    private static string FindOnPath(string name)
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string raw in path.Split(Path.PathSeparator))
        {
            string dir = raw.Trim().Trim('"');
            if (dir.Length == 0) continue;
            string candidate = Path.Combine(dir, name);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    [STAThread]
    private static void Main(string[] args)
    {
        try
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            RegisterProtocol(Process.GetCurrentProcess().MainModule.FileName);
            string configPath = Path.Combine(baseDir, "desktop.json");
            if (!File.Exists(configPath))
            {
                Fail("缺少 desktop.json。\n\n" + configPath);
                return;
            }

            var config = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(configPath));
            Func<string, string> get = delegate(string key)
            {
                object value;
                return config != null && config.TryGetValue(key, out value) && value != null ? Convert.ToString(value) : "";
            };

            string appRoot = Path.GetFullPath(Path.Combine(baseDir, get("appRoot").Length > 0 ? get("appRoot") : "app"));
            string server = Path.Combine(appRoot, "server.mjs");
            if (!File.Exists(server))
            {
                Fail("应用文件不完整，找不到：\n" + server + "\n\n请重新运行 Build-Desktop.ps1。");
                return;
            }

            string node = Environment.ExpandEnvironmentVariables(get("node"));
            if (node.Length == 0 || !File.Exists(node)) node = FindOnPath("node.exe");
            if (node == null || !File.Exists(node))
            {
                Fail("找不到 Node.js。\n\n请安装 Node.js，或在 desktop.json 的 node 字段填写 node.exe 的完整路径。");
                return;
            }

            string dataRoot = Environment.ExpandEnvironmentVariables(get("dataRoot"));
            if (dataRoot.Length == 0) dataRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ClaudeCodeSidebar-dev");

            var start = new ProcessStartInfo(node);
            start.Arguments = "\"" + server + "\" --desktop";
            start.WorkingDirectory = appRoot;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardOutput = true;
            start.RedirectStandardError = true;
            start.EnvironmentVariables["CC_SIDEBAR_HOME"] = dataRoot;
            string port = get("port");
            if (port.Length > 0) start.EnvironmentVariables["CC_SIDEBAR_PORT"] = port;
            string project = Environment.ExpandEnvironmentVariables(get("defaultProject"));
            if (project.Length > 0) start.EnvironmentVariables["CC_SIDEBAR_DEFAULT_PROJECT"] = project;
            string edge = Environment.ExpandEnvironmentVariables(get("edge"));
            if (edge.Length > 0) start.EnvironmentVariables["CC_SIDEBAR_EDGE"] = edge;
            int[] geometry = WindowGeometry(get("windowSize"));
            start.EnvironmentVariables["CC_SIDEBAR_WINDOW_SIZE"] = geometry[0] + "," + geometry[1];
            start.EnvironmentVariables["CC_SIDEBAR_WINDOW_POSITION"] = geometry[2] + "," + geometry[3];
            start.EnvironmentVariables["CC_SIDEBAR_DESKTOP"] = "1";
            string sessionId = SessionId(args);
            if (sessionId.Length > 0) start.EnvironmentVariables["CC_SIDEBAR_START_SESSION"] = sessionId;

            string output = "";
            string errorText = "";
            using (Process process = Process.Start(start))
            {
                if (process == null)
                {
                    Fail("无法启动 Node.js。");
                    return;
                }
                Thread outputThread = new Thread(delegate() { try { output = process.StandardOutput.ReadToEnd(); } catch { } });
                Thread errorThread = new Thread(delegate() { try { errorText = process.StandardError.ReadToEnd(); } catch { } });
                outputThread.Start();
                errorThread.Start();
                if (!process.WaitForExit(60000))
                {
                    try { process.Kill(); } catch { }
                    Fail("启动超时。请查看日志：\n" + Path.Combine(dataRoot, "local-server.log"));
                    return;
                }
                outputThread.Join(3000);
                errorThread.Join(3000);
                if (process.ExitCode != 0)
                {
                    string detail = (errorText + "\n" + output).Trim();
                    if (detail.Length > 4000) detail = detail.Substring(detail.Length - 4000);
                    Fail("uni-agent 启动失败。\n\n" + (detail.Length > 0 ? detail : "退出码 " + process.ExitCode));
                    return;
                }
            }
        }
        catch (Exception error)
        {
            Fail("uni-agent 启动失败。\n\n" + error.Message);
        }
    }
}