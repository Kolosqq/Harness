using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

internal static class HarnessLauncher
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int MessageBoxW(IntPtr owner, string message, string caption, uint style);

    [STAThread]
    private static int Main()
    {
        try
        {
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var script = Path.Combine(root, "scripts", "launch-harness.ps1");
            if (!File.Exists(script))
            {
                throw new FileNotFoundException("Не найден сценарий запуска Harness.", script);
            }
            var powerShell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            var start = new ProcessStartInfo
            {
                FileName = powerShell,
                Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            };
            // A parent PowerShell 7 session can supply an incompatible module search path.
            start.EnvironmentVariables.Remove("PSModulePath");
            // Release the launcher before the updater checks for running executable files.
            using (var child = Process.Start(start))
            {
                if (child == null) throw new InvalidOperationException("Windows не запустила Harness.");
            }
            return 0;
        }
        catch (Exception error)
        {
            MessageBoxW(IntPtr.Zero, error.Message, "Harness", 0x00010010);
            return 1;
        }
    }
}
