using System;
using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Principal;

// The Windows account and session of this program, and what belongs to them. The npm package
// compiles this file with PowerShell too.
public static class WindowsSession
{
    private const uint QueryLimitedInformation = 0x1000;
    private const uint QueryToken = 0x0008;
    private const uint StillActive = 259;

    internal static int Id()
    {
        int session = Current();
        if (session == 0) throw new UnauthorizedAccessException();
        return session;
    }

    internal static string Owner()
    {
        using (var identity = WindowsIdentity.GetCurrent()) return identity.User.Value;
    }

    internal static bool Owns(uint processId, string owner)
    {
        IntPtr process = OpenProcess(QueryLimitedInformation, false, processId);
        if (process == IntPtr.Zero) return false;
        try { return Owns(process, owner); }
        finally { CloseHandle(process); }
    }

    // Tells whether a program of this account and session holds the client end of a local connection.
    public static bool VerifyPeer(ushort serverPort, ushort clientPort)
    {
        int session = Current();
        if (session == 0 || serverPort == 0 || clientPort == 0 || clientPort == serverPort) return false;
        var first = Client(serverPort, clientPort);
        if (first == null || first.OwningProcess == 0 || first.CreationTime == null) return false;
        // Until this handle closes, Windows gives the number of the process to no other one. So the
        // second reading shows that the connection belongs to the process that was checked.
        IntPtr process = OpenProcess(QueryLimitedInformation, false, first.OwningProcess);
        if (process == IntPtr.Zero) return false;
        try
        {
            uint processSession;
            uint exitCode;
            if (!ProcessIdToSessionId(first.OwningProcess, out processSession) ||
                processSession != session || !Owns(process, Owner())) return false;
            var last = Client(serverPort, clientPort);
            return last != null && last.OwningProcess == first.OwningProcess &&
                last.CreationTime == first.CreationTime &&
                GetExitCodeProcess(process, out exitCode) && exitCode == StillActive;
        }
        finally { CloseHandle(process); }
    }

    private static WindowsConnection Client(ushort serverPort, ushort clientPort)
    {
        WindowsConnection client = null;
        foreach (var connection in WindowsConnections.TcpOverIPv4())
        {
            if (connection.LocalPort != clientPort || connection.RemotePort != serverPort ||
                !IPAddress.Loopback.Equals(connection.LocalAddress) ||
                !IPAddress.Loopback.Equals(connection.RemoteAddress)) continue;
            if (client != null) return null;
            client = connection;
        }
        return client;
    }

    private static int Current()
    {
        using (var process = Process.GetCurrentProcess()) return process.SessionId;
    }

    private static bool Owns(IntPtr process, string owner)
    {
        IntPtr token;
        if (!OpenProcessToken(process, QueryToken, out token)) return false;
        try
        {
            using (var identity = new WindowsIdentity(token))
                return identity.User != null && identity.User.Value == owner;
        }
        catch (UnauthorizedAccessException) { return false; }
        finally { CloseHandle(token); }
    }

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ProcessIdToSessionId(uint processId, out uint session);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);
}
