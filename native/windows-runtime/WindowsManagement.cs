using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Management;
using System.Runtime.InteropServices;
using System.Security.Principal;

internal static class WindowsManagement
{
    internal const string Network = @"root\StandardCimv2";
    internal const string Processes = @"root\Cimv2";

    internal static IEnumerable<ManagementObject> Query(string scope, string query)
    {
        using (var search = new ManagementObjectSearcher(scope, query))
        using (var records = search.Get())
        {
            foreach (ManagementObject record in records)
                using (record) yield return record;
        }
    }

    internal static string Text(ManagementObject record, string property)
    {
        return record[property] as string;
    }

    internal static uint Number(ManagementObject record, string property)
    {
        return Convert.ToUInt32(record[property], CultureInfo.InvariantCulture);
    }

    internal static int Session()
    {
        using (var process = Process.GetCurrentProcess())
        {
            if (process.SessionId == 0) throw new UnauthorizedAccessException();
            return process.SessionId;
        }
    }

    internal static bool OwnedBy(ManagementObject process, string owner)
    {
        IntPtr handle = OpenProcess(0x1000, false, Number(process, "ProcessId"));
        if (handle == IntPtr.Zero) return false;
        try
        {
            IntPtr token;
            if (!OpenProcessToken(handle, 0x0008, out token)) return false;
            try
            {
                using (var identity = new WindowsIdentity(token))
                    return identity.User != null && identity.User.Value == owner;
            }
            finally { CloseHandle(token); }
        }
        catch (UnauthorizedAccessException) { return false; }
        finally { CloseHandle(handle); }
    }

    internal static string CurrentOwner()
    {
        using (var identity = WindowsIdentity.GetCurrent()) return identity.User.Value;
    }

    internal static string Timestamp()
    {
        return DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);
}
