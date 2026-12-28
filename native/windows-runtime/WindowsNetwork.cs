using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Management;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

internal static class WindowsNetwork
{
    private const int CandidateLimit = 128;
    private const int SocketLimit = 250;
    private const int AdapterLimit = 16;
    private const string ProcessColumns = "SELECT Name,ProcessId,CreationDate FROM Win32_Process WHERE ";
    private const string TcpColumns = "SELECT LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess,CreationTime FROM MSFT_NetTCPConnection WHERE State=5 AND ";
    private const string UdpColumns = "SELECT LocalAddress,LocalPort,OwningProcess,CreationTime FROM MSFT_NetUDPEndpoint WHERE ";

    internal sealed class Request
    {
        public string[] names { get; set; }
        public uint[] processIds { get; set; }
    }

    private sealed class Owner
    {
        internal string Name;
        internal string Birth;
        internal string Application;
    }

    internal static object Snapshot(Request request)
    {
        if (request == null || request.names == null || request.names.Length == 0 || request.names.Length > 24 ||
            request.names.Any(name => !Regex.IsMatch(name ?? "", @"^[a-z0-9][a-z0-9_. -]{0,63}$")) ||
            (request.processIds != null && (request.processIds.Length == 0 || request.processIds.Length > 16 ||
                request.processIds.Any(pid => pid == 0))))
            throw new ArgumentException("Invalid WID network scope.");

        int session = WindowsManagement.Session();
        string sid = WindowsManagement.CurrentOwner();
        var names = new HashSet<string>(request.names, StringComparer.Ordinal);
        string predicate = String.Join(" OR ", names.Select(ProcessPredicate));
        string scope = "SessionId=" + session + " AND (" + predicate + ")";
        if (request.processIds != null) scope += " AND (" + ProcessIds(request.processIds, "ProcessId") + ")";
        var owners = new Dictionary<uint, Owner>();
        int candidates = 0;
        int skipped = 0;
        foreach (var process in WindowsManagement.Query(WindowsManagement.Processes, ProcessColumns + scope))
        {
            if (++candidates > CandidateLimit) break;
            string birth = WindowsManagement.Text(process, "CreationDate");
            string name = WindowsManagement.Text(process, "Name");
            if (birth == null || name == null || !WindowsManagement.OwnedBy(process, sid))
            {
                skipped++;
                continue;
            }
            string executable = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                ? name.Substring(0, name.Length - 4).ToLowerInvariant() : name.ToLowerInvariant();
            string app = AgentExecutableIdentity.Classify(process, executable, birth, session, names);
            if (app != null) owners.Add(WindowsManagement.Number(process, "ProcessId"),
                new Owner { Name = name, Birth = birth, Application = app });
        }

        var sockets = new List<KeyValuePair<uint, object>>();
        if (owners.Count != 0)
        {
            string filter = "(" + ProcessIds(owners.Keys, "OwningProcess") + ")";
            AddSockets(sockets, owners, TcpColumns + filter, "tcp");
            if (sockets.Count <= SocketLimit) AddSockets(sockets, owners, UdpColumns + filter, "udp");
        }
        bool truncated = candidates > CandidateLimit || sockets.Count > SocketLimit;
        var confirmed = ConfirmOwners(owners, session, sid);
        skipped += owners.Count - confirmed.Count;
        return new {
            observedAt = WindowsManagement.Timestamp(),
            rows = sockets.Where(row => confirmed.Contains(row.Key)).Take(SocketLimit).Select(row => row.Value).ToArray(),
            truncated,
            attributionSkipped = skipped
        };
    }

    private static string ProcessPredicate(string name)
    {
        if (name == "gemini-cli") return "(Name='node.exe' AND CommandLine LIKE '%@google%gemini-cli%')";
        if (name == "github-copilot") return "Name='copilot.exe'";
        return "Name='" + name + ".exe'";
    }

    private static string ProcessIds(IEnumerable<uint> ids, string field)
    {
        return String.Join(" OR ", ids.Select(id => field + "=" + id.ToString(CultureInfo.InvariantCulture)));
    }

    private static void AddSockets(List<KeyValuePair<uint, object>> sockets, Dictionary<uint, Owner> owners,
        string query, string protocol)
    {
        bool tcp = protocol == "tcp";
        foreach (var socket in WindowsManagement.Query(WindowsManagement.Network, query))
        {
            uint pid = WindowsManagement.Number(socket, "OwningProcess");
            Owner owner;
            if (!owners.TryGetValue(pid, out owner)) continue;
            sockets.Add(new KeyValuePair<uint, object>(pid, new {
                application = owner.Application,
                protocol,
                localAddress = WindowsManagement.Text(socket, "LocalAddress"),
                localPort = WindowsManagement.Number(socket, "LocalPort"),
                remoteAddress = tcp ? WindowsManagement.Text(socket, "RemoteAddress") : null,
                remotePort = tcp ? (uint?)WindowsManagement.Number(socket, "RemotePort") : null,
                secondsAfterStart = SecondsAfterStart(socket, owner)
            }));
            if (sockets.Count > SocketLimit) break;
        }
    }

    private static long? SecondsAfterStart(ManagementObject socket, Owner owner)
    {
        string created = WindowsManagement.Text(socket, "CreationTime");
        if (created == null) return null;
        return (long)(ManagementDateTimeConverter.ToDateTime(created) -
            ManagementDateTimeConverter.ToDateTime(owner.Birth)).TotalSeconds;
    }

    private static HashSet<uint> ConfirmOwners(Dictionary<uint, Owner> owners, int session, string sid)
    {
        var confirmed = new HashSet<uint>();
        uint[] ids = owners.Keys.ToArray();
        for (int index = 0; index < ids.Length; index += 16)
        {
            string scope = "SessionId=" + session + " AND (" + ProcessIds(ids.Skip(index).Take(16), "ProcessId") + ")";
            foreach (var process in WindowsManagement.Query(WindowsManagement.Processes, ProcessColumns + scope))
            {
                uint pid = WindowsManagement.Number(process, "ProcessId");
                Owner prior;
                if (owners.TryGetValue(pid, out prior) && prior.Name == WindowsManagement.Text(process, "Name") &&
                    prior.Birth == WindowsManagement.Text(process, "CreationDate") && WindowsManagement.OwnedBy(process, sid))
                    confirmed.Add(pid);
            }
        }
        return confirmed;
    }

    internal static bool VerifyPeer(ushort serverPort, ushort clientPort)
    {
        if (serverPort == 0 || clientPort == 0 || clientPort == serverPort) return false;
        int session = WindowsManagement.Session();
        string owner = WindowsManagement.CurrentOwner();
        string query = TcpColumns + "LocalAddress='127.0.0.1' AND RemoteAddress='127.0.0.1' AND LocalPort=" +
            clientPort + " AND RemotePort=" + serverPort;
        var first = ReadPeer(query);
        if (first == null || first.Item1 == 0 || first.Item2 == null) return false;
        string birth = OwnedProcessBirth(first.Item1, session, owner);
        return birth != null && first.Equals(ReadPeer(query)) &&
            birth == OwnedProcessBirth(first.Item1, session, owner);
    }

    private static Tuple<uint, string> ReadPeer(string query)
    {
        Tuple<uint, string> peer = null;
        foreach (var socket in WindowsManagement.Query(WindowsManagement.Network, query))
        {
            if (peer != null) return null;
            peer = Tuple.Create(WindowsManagement.Number(socket, "OwningProcess"),
                WindowsManagement.Text(socket, "CreationTime"));
        }
        return peer;
    }

    private static string OwnedProcessBirth(uint pid, int session, string owner)
    {
        foreach (var process in WindowsManagement.Query(WindowsManagement.Processes,
            ProcessColumns + "ProcessId=" + pid + " AND SessionId=" + session))
            if (WindowsManagement.OwnedBy(process, owner)) return WindowsManagement.Text(process, "CreationDate");
        return null;
    }

    internal static object AdapterCounters()
    {
        WindowsManagement.Session();
        var adapters = new List<Tuple<uint, string, Guid>>();
        foreach (var adapter in WindowsManagement.Query(WindowsManagement.Network,
            "SELECT Name,InterfaceGuid,InterfaceIndex FROM MSFT_NetAdapter WHERE HardwareInterface=TRUE AND InterfaceOperationalStatus=1"))
        {
            Guid id;
            string name = WindowsManagement.Text(adapter, "Name");
            if (name != null && Guid.TryParse(WindowsManagement.Text(adapter, "InterfaceGuid"), out id) && id != Guid.Empty)
                adapters.Add(Tuple.Create(WindowsManagement.Number(adapter, "InterfaceIndex"), name, id));
        }
        var counters = new List<object>();
        if (adapters.Count != 0)
        {
            var statistics = new Dictionary<string, Tuple<ulong, ulong>>(StringComparer.OrdinalIgnoreCase);
            foreach (var counter in WindowsManagement.Query(WindowsManagement.Network,
                "SELECT Name,ReceivedBytes,SentBytes FROM MSFT_NetAdapterStatisticsSettingData"))
            {
                string name = WindowsManagement.Text(counter, "Name");
                if (name != null && counter["ReceivedBytes"] is ulong && counter["SentBytes"] is ulong)
                    statistics[name] = Tuple.Create((ulong)counter["ReceivedBytes"], (ulong)counter["SentBytes"]);
            }
            using (var hash = SHA256.Create())
            {
                foreach (var adapter in adapters.OrderBy(value => value.Item1).Take(AdapterLimit))
                {
                    Tuple<ulong, ulong> bytes;
                    if (!statistics.TryGetValue(adapter.Item2, out bytes)) continue;
                    counters.Add(new {
                        id = BitConverter.ToString(hash.ComputeHash(adapter.Item3.ToByteArray())).Replace("-", "").ToLowerInvariant(),
                        label = "Physical adapter " + adapter.Item1.ToString(CultureInfo.InvariantCulture),
                        receivedBytes = bytes.Item1.ToString(CultureInfo.InvariantCulture),
                        sentBytes = bytes.Item2.ToString(CultureInfo.InvariantCulture)
                    });
                }
            }
        }
        return new { adapterCountersAt = WindowsManagement.Timestamp(), adapterCounters = counters };
    }
}
