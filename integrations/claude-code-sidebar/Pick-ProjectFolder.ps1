param(
    [string] $Title = 'Select project folder',
    [switch] $Check
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class ClaudeProjectFolderPicker
{
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog
    {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr filters);
        void SetFileTypeIndex(uint index);
        uint GetFileTypeIndex();
        uint Advise(IntPtr events);
        void Unadvise(uint cookie);
        void SetOptions(uint flags);
        uint GetOptions();
        void SetDefaultFolder(IShellItem folder);
        void SetFolder(IShellItem folder);
        IShellItem GetFolder();
        IShellItem GetCurrentSelection();
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        [return: MarshalAs(UnmanagedType.LPWStr)] string GetFileName();
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        IShellItem GetResult();
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        IntPtr BindToHandler(IntPtr context, ref Guid handler, ref Guid type);
        IShellItem GetParent();
        [return: MarshalAs(UnmanagedType.LPWStr)] string GetDisplayName(uint type);
    }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] private static extern bool AreDpiAwarenessContextsEqual(IntPtr first, IntPtr second);
    private static readonly IntPtr PerMonitorV2 = new IntPtr(-4);
    private const uint PickFolders = 0x20;
    private const uint ForceFileSystem = 0x40;
    private const uint FileSystemPath = 0x80058000;
    private const int Cancelled = unchecked((int)0x800704C7);

    public static string Pick(string title, bool check)
    {
        // Windows PowerShell's default UI thread is DPI-unaware. Set this
        // before creating the shell dialog so it renders at the monitor DPI.
        IntPtr previous = SetThreadDpiAwarenessContext(PerMonitorV2);
        if (previous == IntPtr.Zero) previous = SetThreadDpiAwarenessContext(new IntPtr(-3));
        try
        {
            if (check && !AreDpiAwarenessContextsEqual(GetThreadDpiAwarenessContext(), PerMonitorV2))
                throw new InvalidOperationException("The folder picker is not running in Per-Monitor V2 mode.");
            return PickFolder(title, check);
        }
        finally
        {
            if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous);
        }
    }

    private static string PickFolder(string title, bool check)
    {
        var dialogType = Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"));
        var dialog = (IFileDialog)Activator.CreateInstance(dialogType);
        try
        {
            dialog.SetOptions(dialog.GetOptions() | PickFolders | ForceFileSystem);
            dialog.SetTitle(title);
            if (check) return null;
            var owner = GetForegroundWindow();
            int processId;
            GetWindowThreadProcessId(owner, out processId);
            if (processId != 0)
            {
                using (var process = Process.GetProcessById(processId))
                {
                    if (!String.Equals(process.ProcessName, "ChatGPT", StringComparison.OrdinalIgnoreCase) &&
                        !String.Equals(process.ProcessName, "Codex", StringComparison.OrdinalIgnoreCase)) owner = IntPtr.Zero;
                }
            }
            int result = dialog.Show(owner);
            if (result == Cancelled) return null;
            Marshal.ThrowExceptionForHR(result);
            var item = dialog.GetResult();
            try { return item.GetDisplayName(FileSystemPath); }
            finally { Marshal.ReleaseComObject(item); }
        }
        finally { Marshal.ReleaseComObject(dialog); }
    }
}
'@

$folder = [ClaudeProjectFolderPicker]::Pick($Title, $Check.IsPresent)
if ($folder) { [Console]::Out.Write($folder) }
