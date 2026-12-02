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
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint thread, uint target, bool attach);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr window);

    // Windows only lets the process that received the last input take the foreground. The picker runs
    // in the background service, so it sends an unused key (F24) first and then raises its owner window.
    private static void TakeForeground(IntPtr window)
    {
        const byte F24 = 0x87;
        const uint KeyUp = 0x2;
        keybd_event(F24, 0, 0, UIntPtr.Zero);
        keybd_event(F24, 0, KeyUp, UIntPtr.Zero);
        int ignored;
        uint foreground = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
        uint current = GetCurrentThreadId();
        bool attached = foreground != 0 && foreground != current && AttachThreadInput(current, foreground, true);
        BringWindowToTop(window);
        SetForegroundWindow(window);
        if (attached) AttachThreadInput(current, foreground, false);
    }

    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);

    // The picker runs in the background service, so neither Codex nor the browser owns its dialog.
    // A zero-size topmost owner centered on the window the user clicked in keeps the dialog in front of it.
    private static IntPtr CreateTopmostOwner(string title)
    {
        const uint TopMost = 0x8, ToolWindow = 0x80, Popup = 0x80000000;
        Rect rect;
        int x = GetSystemMetrics(0) / 2, y = GetSystemMetrics(1) / 3;
        if (GetWindowRect(GetForegroundWindow(), out rect) && rect.Right > rect.Left)
        {
            x = (rect.Left + rect.Right) / 2;
            y = rect.Top + (rect.Bottom - rect.Top) / 3;
        }
        var owner = CreateWindowEx(TopMost | ToolWindow, "STATIC", title, Popup,
            x, y, 0, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (owner == IntPtr.Zero) return owner;
        ShowWindow(owner, 5);
        TakeForeground(owner);
        return owner;
    }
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
        var helper = IntPtr.Zero;
        try
        {
            dialog.SetOptions(dialog.GetOptions() | PickFolders | ForceFileSystem);
            dialog.SetTitle(title);
            if (check) return null;
            helper = CreateTopmostOwner(title);
            int result = dialog.Show(helper);
            if (result == Cancelled) return null;
            Marshal.ThrowExceptionForHR(result);
            var item = dialog.GetResult();
            try { return item.GetDisplayName(FileSystemPath); }
            finally { Marshal.ReleaseComObject(item); }
        }
        finally
        {
            if (helper != IntPtr.Zero) DestroyWindow(helper);
            Marshal.ReleaseComObject(dialog);
        }
    }
}
'@

$folder = [ClaudeProjectFolderPicker]::Pick($Title, $Check.IsPresent)
if ($folder) { [Console]::Out.Write($folder) }
