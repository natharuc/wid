using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

internal static class WindowsSessionProcess
{
    private const uint NoActiveSession = 0xFFFFFFFF;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;

    internal static Process Start(string ownerSid, string application, string entryPoint, string command)
    {
        uint session = WTSGetActiveConsoleSessionId();
        if (session == 0 || session == NoActiveSession) return null;

        IntPtr token;
        if (!WTSQueryUserToken(session, out token))
        {
            int error = Marshal.GetLastWin32Error();
            if (error == 1008 || error == 1312) return null;
            throw new Win32Exception(error);
        }

        try
        {
            using (WindowsIdentity identity = new WindowsIdentity(token))
                if (identity.User == null || identity.User.Value != ownerSid) return null;

            IntPtr environment;
            if (!CreateEnvironmentBlock(out environment, token, false))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            try
            {
                StartupInfo startup = new StartupInfo();
                startup.Size = Marshal.SizeOf(startup);
                ProcessInformation information;
                var arguments = new StringBuilder(Quote(application) + " " + Quote(entryPoint) + " " + command);
                if (!CreateProcessAsUser(token, application, arguments, IntPtr.Zero, IntPtr.Zero,
                    false, CreateUnicodeEnvironment | CreateNoWindow, environment,
                    Path.GetDirectoryName(entryPoint), ref startup, out information))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                try
                {
                    Process process = Process.GetProcessById(information.ProcessId);
                    if (process.Handle == IntPtr.Zero)
                    {
                        process.Dispose();
                        return null;
                    }
                    return process;
                }
                catch (ArgumentException)
                {
                    return null;
                }
                finally
                {
                    CloseHandle(information.Thread);
                    CloseHandle(information.Process);
                }
            }
            finally { DestroyEnvironmentBlock(environment); }
        }
        finally { CloseHandle(token); }
    }

    private static string Quote(string path)
    {
        return "\"" + path + "\"";
    }

    [DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("wtsapi32.dll", SetLastError = true)]
    private static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);

    [DllImport("userenv.dll")]
    private static extern bool DestroyEnvironmentBlock(IntPtr environment);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessAsUser(IntPtr token, string applicationName,
        StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint creationFlags, IntPtr environment, string workingDirectory,
        ref StartupInfo startupInfo, out ProcessInformation processInformation);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        internal int Size;
        internal string Reserved, Desktop, Title;
        internal int X, Y, HorizontalSize, VerticalSize, CharacterColumns, CharacterRows, FillAttribute, Flags;
        internal short ShowWindow, ReservedCount;
        internal IntPtr ReservedPointer, StandardInput, StandardOutput, StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr Process, Thread;
        internal int ProcessId, ThreadId;
    }
}
