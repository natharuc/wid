using System.Diagnostics.Tracing;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Microsoft.Diagnostics.Tracing;
using Microsoft.Diagnostics.Tracing.Session;

if (!args.SequenceEqual(["--synthetic-probe"]))
{
    Console.Error.WriteLine("Use --synthetic-probe to test only this process's loopback sockets.");
    return 2;
}

using var controlProvider = new ProbeEvents();
var control = await ProbeAsync(controlProvider.Guid, ulong.MaxValue, [1], _ =>
{
    controlProvider.Marker();
    return Task.CompletedTask;
});
var kernelNetwork = await ProbeAsync(
    Guid.Parse("7dd42a49-5329-4832-8dfd-43d979153a88"),
    0x30,
    [10, 11, 12, 13, 15, 26, 27, 28, 29, 31, 42, 43, 58, 59],
    SyntheticLoopback.ExerciseAsync);
Console.WriteLine(JsonSerializer.Serialize(new { control, kernelNetwork }));
return kernelNetwork.Status == "observed" ? 0 : 1;

static async Task<ProbeResult> ProbeAsync(
    Guid providerId,
    ulong keywords,
    List<int> allowedEvents,
    Func<CancellationToken, Task> generateEvents)
{
    var eventIds = new Dictionary<int, int>();
    var ignored = 0;
    var processId = Environment.ProcessId;
    var stage = "create";
    try
    {
        using var session = new TraceEventSession(
            $"WID-ETW-Probe-{Guid.NewGuid():N}",
            TraceEventSessionOptions.NoRestartOnCreate | TraceEventSessionOptions.NoPerProcessorBuffering)
        {
            BufferSizeMB = 4,
            StopOnDispose = true,
            EnableProviderTimeoutMSec = 2500,
        };
        stage = "enable";
        session.EnableProvider(providerId, TraceEventLevel.Verbose, keywords, new TraceEventProviderOptions
        {
            ProcessIDFilter = [processId],
            EventIDsToEnable = allowedEvents,
        });

        stage = "consume";
        var source = session.Source;
        source.AllEvents += observation =>
        {
            if (observation.ProviderGuid != providerId) return;
            if (observation.ProcessID != processId || !allowedEvents.Contains((int)observation.ID))
            {
                ignored++;
                return;
            }
            var id = (int)observation.ID;
            eventIds[id] = eventIds.GetValueOrDefault(id) + 1;
        };
        var processing = Task.Run(source.Process);
        try
        {
            stage = "fixture";
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await generateEvents(timeout.Token);
            await Task.Delay(TimeSpan.FromSeconds(3));
        }
        finally
        {
            session.Stop();
            await processing.WaitAsync(TimeSpan.FromSeconds(5));
        }
        return new ProbeResult(eventIds.Count > 0 ? "observed" : "unobserved", "completed",
            eventIds, ignored, source.EventsLost);
    }
    catch (UnauthorizedAccessException error)
    {
        return new ProbeResult("access-denied", stage, HResult: $"0x{error.HResult:X8}");
    }
    catch (Exception error)
    {
        return new ProbeResult("failed", stage, HResult: $"0x{error.HResult:X8}");
    }
}

internal sealed record ProbeResult(
    string Status,
    string Stage,
    IReadOnlyDictionary<int, int>? EventCounts = null,
    int? Ignored = null,
    int? EventsLost = null,
    string? HResult = null);

[EventSource(Name = "WID-Synthetic-ETW-Probe")]
internal sealed class ProbeEvents : EventSource
{
    [Event(1)]
    public void Marker() => WriteEvent(1);
}

internal static class SyntheticLoopback
{
    public static async Task ExerciseAsync(CancellationToken cancellationToken)
    {
        await ExchangeAsync(IPAddress.Loopback, cancellationToken);
        await ExchangeAsync(IPAddress.IPv6Loopback, cancellationToken);
    }

    private static async Task ExchangeAsync(IPAddress address, CancellationToken cancellationToken)
    {
        byte[] fixture = [1, 2, 3, 4];
        byte[] received = new byte[fixture.Length];
        using var listener = new TcpListener(address, 0);
        listener.Start();
        using var tcp = new TcpClient(address.AddressFamily);
        await tcp.ConnectAsync(address, ((IPEndPoint)listener.LocalEndpoint).Port, cancellationToken);
        using var peer = await listener.AcceptTcpClientAsync(cancellationToken);
        await tcp.GetStream().WriteAsync(fixture, cancellationToken);
        await peer.GetStream().ReadExactlyAsync(received, cancellationToken);
        using var udp = new UdpClient(new IPEndPoint(address, 0));
        using var destination = new UdpClient(new IPEndPoint(address, 0));
        await udp.SendAsync(fixture, (IPEndPoint)destination.Client.LocalEndPoint!, cancellationToken);
        await destination.ReceiveAsync(cancellationToken);
    }
}
