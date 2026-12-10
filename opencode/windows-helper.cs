using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class HarnessWindows
{
    private const uint GA_ROOT = 2;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint DWMWA_CLOAKED = 14;
    private const int SW_RESTORE = 9;
    private const int MaxWindows = 64;
    private const int MaxTitle = 256;

    private delegate bool EnumWindowCallback(IntPtr hwnd, IntPtr param);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowCallback callback, IntPtr param);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int capacity);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hwnd, int command);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out uint value, uint size);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint pid);

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private sealed class Window
    {
        public string hwnd { get; set; }
        public uint pid { get; set; }
        public string title { get; set; }
        public string identity { get; set; }
        public bool active { get; set; }
        public bool minimized { get; set; }
    }

    private static string FormatHandle(IntPtr hwnd)
    {
        return "0x" + unchecked((ulong)hwnd.ToInt64()).ToString("x", CultureInfo.InvariantCulture);
    }

    private static string DisplayTitle(string title)
    {
        StringBuilder display = new StringBuilder(title.Length);
        foreach (char character in title)
        {
            UnicodeCategory category = CharUnicodeInfo.GetUnicodeCategory(character);
            display.Append(category == UnicodeCategory.Control || category == UnicodeCategory.Format
                || category == UnicodeCategory.LineSeparator || category == UnicodeCategory.ParagraphSeparator
                ? ' ' : character);
        }
        return display.ToString().Trim();
    }

    private static long GetBirthTime(uint pid)
    {
        IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (process == IntPtr.Zero) return 0;
        try
        {
            long created, exited, kernel, user;
            return GetProcessTimes(process, out created, out exited, out kernel, out user) ? created : 0;
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static Window ReadWindow(IntPtr hwnd)
    {
        if (!IsWindow(hwnd) || !IsWindowVisible(hwnd) || GetAncestor(hwnd, GA_ROOT) != hwnd) return null;
        uint cloaked;
        if (DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, out cloaked, sizeof(uint)) == 0 && cloaked != 0) return null;
        uint pid;
        uint thread = GetWindowThreadProcessId(hwnd, out pid);
        if (thread == 0 || pid == 0) return null;
        long created = GetBirthTime(pid);
        if (created == 0) return null;

        StringBuilder text = new StringBuilder(MaxTitle + 1);
        if (GetWindowText(hwnd, text, text.Capacity) == 0) return null;
        string title = DisplayTitle(text.ToString());
        if (title.Length == 0) return null;

        string address = FormatHandle(hwnd);
        string fingerprint = String.Format(CultureInfo.InvariantCulture, "{0}/{1}/{2}/{3}/{4}",
            address, pid, thread, created, text.ToString());
        using (SHA256 sha = SHA256.Create())
        {
            return new Window
            {
                hwnd = address,
                pid = pid,
                title = title,
                identity = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(fingerprint)))
                    .Replace("-", "").ToLowerInvariant(),
                active = GetForegroundWindow() == hwnd,
                minimized = IsIconic(hwnd)
            };
        }
    }

    private static object ListWindows()
    {
        List<Window> windows = new List<Window>();
        bool complete = EnumWindows(delegate (IntPtr hwnd, IntPtr param)
        {
            Window window = ReadWindow(hwnd);
            if (window != null) windows.Add(window);
            return windows.Count < MaxWindows;
        }, IntPtr.Zero);
        if (!complete && windows.Count < MaxWindows) throw new InvalidOperationException("EnumWindows failed.");
        return new { windows = windows, truncated = !complete };
    }

    private static string Activate(string address, string process, string identity)
    {
        ulong value;
        uint pid;
        if (!address.StartsWith("0x", StringComparison.Ordinal)
            || !UInt64.TryParse(address.Substring(2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out value)
            || value == 0 || !UInt32.TryParse(process, NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid == 0
            || identity.Length != 64) return "stale";
        IntPtr hwnd = new IntPtr(unchecked((long)value));
        Window target = ReadWindow(hwnd);
        if (target == null || target.pid != pid || target.identity != identity) return "stale";
        if (target.active && !target.minimized) return "already_active";
        if (!SetForegroundWindow(hwnd)) return "blocked";
        if (target.minimized)
        {
            target = ReadWindow(hwnd);
            if (target == null || target.pid != pid || target.identity != identity) return "stale";
            ShowWindowAsync(hwnd, SW_RESTORE);
        }
        for (int attempt = 0; attempt < 10; attempt++)
        {
            if (GetForegroundWindow() == hwnd && !IsIconic(hwnd)) return "activated";
            Thread.Sleep(25);
        }
        return "blocked";
    }

    private static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            object result;
            if (args.Length == 1 && args[0] == "list") result = ListWindows();
            else if (args.Length == 4 && args[0] == "activate") result = new { status = Activate(args[1], args[2], args[3]) };
            else return 2;
            Console.WriteLine(new JavaScriptSerializer().Serialize(result));
            return 0;
        }
        catch (Exception)
        {
            return 1;
        }
    }
}
