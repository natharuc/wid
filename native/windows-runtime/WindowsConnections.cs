using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Net;
using System.Runtime.InteropServices;

// The connections of this computer, read from Windows directly. Its management classes for them take
// seconds on a computer with thousands of connections. The npm package compiles this file with
// PowerShell, so the types are public and need only the base library.
public sealed class WindowsConnection
{
    public uint OwningProcess { get; internal set; }
    public IPAddress LocalAddress { get; internal set; }
    public ushort LocalPort { get; internal set; }
    public IPAddress RemoteAddress { get; internal set; }
    public ushort RemotePort { get; internal set; }
    public DateTime? CreationTime { get; internal set; }
}

public static class WindowsConnections
{
    private const uint Established = 5;
    private const uint InsufficientBuffer = 122;
    private const uint NoData = 232;
    private const uint IPv4 = 2;
    private const uint IPv6 = 23;
    // The tables that also have the time of each connection.
    private const int TcpConnections = 7;
    private const int UdpEndpoints = 2;
    private const uint ChosenPort = 1;

    private delegate uint TableReader(IntPtr table, ref int size, bool ordered, uint family, int kind, uint reserved);

    public static IEnumerable<WindowsConnection> Tcp()
    {
        foreach (var connection in TcpOverIPv4()) yield return connection;
        foreach (var row in Read<Tcp6Row>(GetExtendedTcpTable, IPv6, TcpConnections))
            if (row.State == Established)
                yield return new WindowsConnection {
                    OwningProcess = row.Process,
                    LocalAddress = new IPAddress(row.LocalAddress, row.LocalScope),
                    LocalPort = Port(row.LocalPort),
                    RemoteAddress = new IPAddress(row.RemoteAddress, row.RemoteScope),
                    RemotePort = Port(row.RemotePort),
                    CreationTime = Time(row.Created)
                };
    }

    internal static IEnumerable<WindowsConnection> TcpOverIPv4()
    {
        foreach (var row in Read<TcpRow>(GetExtendedTcpTable, IPv4, TcpConnections))
            if (row.State == Established)
                yield return new WindowsConnection {
                    OwningProcess = row.Process,
                    LocalAddress = new IPAddress(row.LocalAddress),
                    LocalPort = Port(row.LocalPort),
                    RemoteAddress = new IPAddress(row.RemoteAddress),
                    RemotePort = Port(row.RemotePort),
                    CreationTime = Time(row.Created)
                };
    }

    // One row for each endpoint of a program, which can open several sockets on one address and port,
    // for example for multicast. Windows also lists a socket for both families in both tables. Two
    // sockets can only have the same port when the program chose it.
    public static IEnumerable<WindowsConnection> Udp()
    {
        var bothFamilies = new HashSet<Tuple<uint, ushort, long>>();
        var known = new HashSet<Tuple<uint, ushort, IPAddress>>();
        foreach (var row in Read<Udp6Row>(GetExtendedUdpTable, IPv6, UdpEndpoints))
        {
            var address = new IPAddress(row.LocalAddress, row.LocalScope);
            ushort port = Port(row.LocalPort);
            if ((row.Flags & ChosenPort) == 0 && IPAddress.IPv6Any.Equals(address))
                bothFamilies.Add(Tuple.Create(row.Process, port, row.Created));
            if (known.Add(Tuple.Create(row.Process, port, address)))
                yield return Endpoint(row.Process, address, port, row.Created);
        }
        foreach (var row in Read<UdpRow>(GetExtendedUdpTable, IPv4, UdpEndpoints))
        {
            var address = new IPAddress(row.LocalAddress);
            ushort port = Port(row.LocalPort);
            if ((row.Flags & ChosenPort) == 0 && IPAddress.Any.Equals(address) &&
                bothFamilies.Contains(Tuple.Create(row.Process, port, row.Created))) continue;
            if (known.Add(Tuple.Create(row.Process, port, address)))
                yield return Endpoint(row.Process, address, port, row.Created);
        }
    }

    private static WindowsConnection Endpoint(uint process, IPAddress address, ushort port, long created)
    {
        return new WindowsConnection {
            OwningProcess = process, LocalAddress = address, LocalPort = port, CreationTime = Time(created)
        };
    }

    private static T[] Read<T>(TableReader read, uint family, int kind) where T : struct
    {
        int size = 0;
        IntPtr table = IntPtr.Zero;
        try
        {
            // New connections can need more room between the answer with the size and the next call.
            for (int attempt = 0; attempt < 8; attempt++)
            {
                uint error = read(table, ref size, false, family, kind, 0);
                if (error == 0 && table != IntPtr.Zero) return Rows<T>(table);
                if (error == NoData) return new T[0];
                if (error != 0 && error != InsufficientBuffer) throw new Win32Exception((int)error);
                Marshal.FreeHGlobal(table);
                table = IntPtr.Zero;
                size += size / 4 + 1024;
                table = Marshal.AllocHGlobal(size);
            }
            throw new Win32Exception((int)InsufficientBuffer);
        }
        finally { Marshal.FreeHGlobal(table); }
    }

    private static T[] Rows<T>(IntPtr table) where T : struct
    {
        var rows = new T[Marshal.ReadInt32(table)];
        int width = Marshal.SizeOf(typeof(T));
        // The count takes the first eight bytes, because the times in the rows are aligned to them.
        for (int index = 0; index < rows.Length; index++)
            rows[index] = (T)Marshal.PtrToStructure(IntPtr.Add(table, 8 + index * width), typeof(T));
        return rows;
    }

    // Windows keeps a port in network byte order in the lower half of the number.
    private static ushort Port(uint value)
    {
        return (ushort)((value & 0xFF) << 8 | (value >> 8) & 0xFF);
    }

    private static DateTime? Time(long value)
    {
        return value <= 0 ? (DateTime?)null : DateTime.FromFileTimeUtc(value);
    }

    // Windows fills these fields. The sizes include the 128 bytes about the owning module at the end.
#pragma warning disable 649
    [StructLayout(LayoutKind.Sequential, Size = 160)]
    private struct TcpRow
    {
        internal uint State;
        internal uint LocalAddress;
        internal uint LocalPort;
        internal uint RemoteAddress;
        internal uint RemotePort;
        internal uint Process;
        internal long Created;
    }

    [StructLayout(LayoutKind.Sequential, Size = 192)]
    private struct Tcp6Row
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] internal byte[] LocalAddress;
        internal uint LocalScope;
        internal uint LocalPort;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] internal byte[] RemoteAddress;
        internal uint RemoteScope;
        internal uint RemotePort;
        internal uint State;
        internal uint Process;
        internal long Created;
    }

    [StructLayout(LayoutKind.Sequential, Size = 160)]
    private struct UdpRow
    {
        internal uint LocalAddress;
        internal uint LocalPort;
        internal uint Process;
        internal long Created;
        internal uint Flags;
    }

    [StructLayout(LayoutKind.Sequential, Size = 176)]
    private struct Udp6Row
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] internal byte[] LocalAddress;
        internal uint LocalScope;
        internal uint LocalPort;
        internal uint Process;
        internal long Created;
        internal uint Flags;
    }
#pragma warning restore 649

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedTcpTable(IntPtr table, ref int size,
        [MarshalAs(UnmanagedType.Bool)] bool ordered, uint family, int kind, uint reserved);

    [DllImport("iphlpapi.dll", ExactSpelling = true)]
    private static extern uint GetExtendedUdpTable(IntPtr table, ref int size,
        [MarshalAs(UnmanagedType.Bool)] bool ordered, uint family, int kind, uint reserved);
}
