# Windows ETW feasibility probe

This optional developer diagnostic checks whether the current Windows account can enable the `Microsoft-Windows-Kernel-Network` provider in a PID-filtered, real-time ETW session. It generates synthetic loopback TCP and UDP traffic inside its own process. It also tests an in-process .NET EventSource as the control. Run it with the same non-elevated account as WID.

The probe reports the stage, ETW status, event counts by manifest ID, and loss when available. It limits collection to the helper PID and selected event IDs. It creates unique real-time sessions and closes them after each run. It writes no ETL files and reads no event payloads. It never changes ETW permissions, local groups, certificates, or system settings.

## Run on Windows

Use the .NET 8 SDK or a later SDK with the .NET 8 runtime. From the WID checkout:

```powershell
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
dotnet restore native/windows-etw/Wid.Etw.csproj --source https://api.nuget.org/v3/index.json
dotnet run --project native/windows-etw/Wid.Etw.csproj --no-restore -- --synthetic-probe
```

A successful kernel provider test exits zero. A denied or unobserved kernel provider exits one. The JSON result includes the outcome of the control test separately. The helper is not required by the WID package and is never started by WID.

## Observed on Windows build 26300

The interactive user belonged to Performance Log Users and did not run with administrator privileges. The control source delivered one event under the PID filter, with no ignored or lost events. The kernel network provider returned `0x80070005` (`ERROR_ACCESS_DENIED`) at enablement. The installed provider metadata declares IPv4 and IPv6 event IDs for TCP and UDP. This run did not verify kernel payload schemas, attributable bytes, or remote UDP destinations. No WID trace session remained active after the run.

This result supports the low-privilege socket snapshot source on this configuration. A live ETW collector needs a separate consented privilege model, a confirmed process attribution strategy, and a controlled payload compatibility test. Windows reuses process IDs and events can arrive late, so the strategy must match each event with the process that had the ID when the event occurred. Keep the existing WID server and scheduler task at limited privilege.

- [Microsoft documentation for ETW session permissions](https://learn.microsoft.com/en-us/windows/win32/etw/controlling-event-tracing-sessions)
- [Microsoft documentation for EnableTraceEx2 filtering and limits](https://learn.microsoft.com/en-us/windows/win32/api/evntrace/nf-evntrace-enabletraceex2)
- [Microsoft TraceEvent programming guide](https://github.com/microsoft/perfview/blob/main/documentation/TraceEvent/TraceEventProgrammersGuide.md)
