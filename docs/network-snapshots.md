# Windows network snapshots

The first increment of [issue #1](https://github.com/natharuc/wid/issues/1) uses the built-in Windows NetTCPIP provider. WID starts a hidden, bounded PowerShell process for each snapshot. The main server and its logon task retain their existing limited privilege. Windows PowerShell and the NetTCPIP/CIM providers must be available in a signed-in Windows session.

| Source        | Observes                                                                             | Coverage limits                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TCP           | Established IPv4/IPv6 sockets, local and remote IP/port, exact approved process name | Short-lived and non-established connections can be missed. No direction, bytes, DNS, hostnames or payloads.                                                                  |
| UDP           | IPv4/IPv6 local binds and exact approved process name                                | A bind alone does not imply traffic. Remote peers and traffic totals are unavailable, including for QUIC.                                                                    |
| Local catalog | Exact app-name matches with rule version and reason                                  | A name and socket cannot establish a provider request, identity, model, tokens, cost, human presence or time. Generic browser and runtime process names remain unclassified. |

The source matches the exact allowlist and current session, then checks Windows owner SID and process birth time before and after the socket queries. Attribution failures and row/candidate caps are exposed. No reverse DNS or external reputation lookup takes place. TCP and UDP are sampled independently, so an empty snapshot is limited evidence at that time. VPNs and virtual adapters can change which TCP peer is observed. Source timeouts and permission failures appear as unavailable observations. Administrator-free scope and IPv4/IPv6 loopback were validated on Windows build 26300 with a uniquely named synthetic process. Other Windows builds, VPN/adapter transitions, and long-running resource budgets remain unvalidated.

## Consent, data and ownership

Installation leaves recording disabled. Consent is tied to the current Windows owner, session and explicitly named processes. Scope, state, retention and version are recorded under `network/` in the WID data directory. The worker requests only approved metadata, discards unconfirmed process attribution, and never stores process paths, PIDs, command lines, packets or content. A restart restores the chosen recording, paused or disabled state. Promotion, policy enforcement and automatic agent access are outside this increment.

The local source contract has UTC observation and recording times, unique snapshot IDs, nullable UDP peers, and explicit truncation/attribution counters. Each received sample is persisted once as an atomic versioned JSON file. The directory uses an owner-only Windows DACL with inherited protection for its files. Use an owner-controlled data directory. Windows administrators and other programs running as the same Windows account remain inside the OS trust boundary. This increment does not add encryption at rest. Signals, a 12-second collector deadline, and a single in-flight sample bound resource usage. Storage retains at most 240 samples within the selected age window (up to roughly 30 MiB raw snapshot file budget). Retention removes expired samples while WID is running. Work records stay in their existing database even when external PostgreSQL is configured.

WID provisions the 256-bit owner key automatically in its private directory for authorized CLI and MCP access. Opening Network requests a separate short-lived browser session. The server checks the request's exact local origin and the Windows SID and interactive session of its TCP peer before issuing a token. The token is bound to the local host and port and held in page memory. The API also checks Host, Origin, and the existing WID client header for mutations. Exports contain daily application/protocol aggregates only. A repeated socket across samples counts as repeated observations. Confirmed network purge deletes snapshots, interrupted writes and derived findings. Separate confirmation removes imported AI metrics. Rules, access, and journal data remain intact.

The dashboard proposes supported scopes for detected or enabled agents. Google Gemini CLI and GitHub Copilot CLI are included automatically. **Approve detected applications** adds the listed scopes without changing the current recording state or existing approvals. The Windows collector confirms the npm entry point or the supported WinGet or npm package identity before sampling these processes. It checks the user's SID and Windows session and emits only the identified application and socket metadata. Windows command lines and executable paths used to verify an identity stay inside the collector. Scopes that require package verification allow up to 22 seconds per probe. A detected VS Code Copilot extension establishes availability. Its traffic remains unattributed when it uses a shared editor process. The collector excludes generic Node and Microsoft Copilot processes from the GitHub Copilot scope.

Network opens on the overview. The selected time window applies to socket samples, known destinations, open metadata findings, and reported AI call totals. Reported call totals sum the eligible imported records and can overlap when source definitions cover the same calls. A socket sample cannot confirm that sensitive data was exposed. Collection controls and the initial scope preview are in Network settings. The collected scope must still match the preview when the owner authorizes it.

### AI observations and usage metrics

The versioned catalog uses exact executable aliases for these snapshots. Owner edits are versioned and previous revisions are retained up to 12. A hostname can match a configured domain or its subdomain only when a separate authorized DNS source provides the name. This snapshot source provides no DNS evidence, and a shared address alone does not prove service use. Network and AI windows show only retained samples, even when the selected report window spans seven or 30 days.

Import authorized daily aggregates through `wid ai import --consent` with a JSON array on stdin. A record uses a stable `id` within its `source`, the original local `day`, `service`, `definition`, optional `model` and local `taskId`, and metrics in decimal strings. Include all six metric keys shown below. Use JSON `null` for unavailable values. `costMinor` and `currency` are paired, and the source definition must identify the units. Conflicting repeats are rejected atomically. Reports retain up to 1,000 imported records and omit records outside the 90-day window. Each import is explicit. WID makes no provider requests.

```json
[
  {
    "id": "provider-export-row-1",
    "day": "2026-12-08",
    "service": "Example provider",
    "source": "Approved export",
    "definition": "Daily totals. Cost in cents.",
    "requests": "12",
    "inputTokens": "4500",
    "outputTokens": null,
    "cacheTokens": null,
    "costMinor": "10",
    "currency": "USD"
  }
]
```

### Data protection and sharing

Local approval rules and new destinations generate reports for review. A Deny rule creates a finding and does not change network configuration. Findings include confidence, evidence, deduplication cooldown and a review history. A review finding does not establish transmission. Passive outbound-volume findings require observed byte counters and remain unavailable with the socket snapshot source. The owner can acknowledge, dismiss, resolve, flag a false positive, and export redacted findings from Data Protection.

Aggregate MCP tools are disabled until the owner grants them to a specific enabled agent. Use `wid network share --agent codex --consent` and reopen its MCP session. Revoke access with `wid network unshare --agent codex`. Stdio reads the key under the same Windows account. Streamable HTTP additionally requires the local owner's authorization header. The tools return counts and coverage without destinations, application names, stored usage payloads or finding details. Agent clients may send even these aggregates to an external service. WID does not add reports to prompts or work records automatically.

The voluntary check accepts text deliberately submitted through the local form, a user-selected UTF-8 file, or CLI stdin. It returns category, detector ID, confidence and count for supported credential shapes, checksummed CPF/CNPJ, email, formatted Brazilian telephone and possible payment card patterns. It stores neither input nor results, makes no external calls, and does not inspect background files, clipboard, browser sessions or traffic. Categories can overlap, formats have false positives and false negatives, and a match gives no evidence of transmission.

## Deferred capabilities

The separate [ETW feasibility probe](../native/windows-etw/README.md) successfully consumed one synthetic scoped EventSource event with zero losses on Windows build 26300. The same limited token was denied by the kernel-network provider with `0x80070005`. Sysmon's operational log was absent on this machine. This install uses the validated snapshot source. Continuous ETW capture, byte totals, DNS and flow lifecycle correlation, automatic provider adapters, and long-running validation across a Windows build matrix remain in the epic.

On the reference workstation, 240 stored synthetic snapshots with 250 rows each yielded 182 ms network and 209 ms AI p95 for ten loopback HTTP requests after two warmups. These measurements include file reads and JSON validation. They describe the maximum retained snapshot count, rather than continuous 30-day capture. They do not establish collection CPU, memory or unattended availability targets.

The same machine also compared a grouped application/protocol count over 59,756 synthetic rows in 240 snapshots. Ten warm runs after two warmups produced p95 values of 100 ms for reading and aggregating individual JSON files, 81 ms for Node SQLite (`json_each`), and 18 ms for PGlite (`jsonb_array_elements`). Each alternative stored one JSON document per snapshot, returned identical counts, and excluded initial database creation and ingest time. The bounded files remain the initial store because the API stayed below the provisional latency target and the files provide independent retention and purge with minimal idle overhead. Benchmark a separate indexed store before increasing the cap or adopting continuous capture.

Primary references include [Get-NetTCPConnection](https://learn.microsoft.com/en-us/powershell/module/nettcpip/get-nettcpconnection), [Get-NetUDPEndpoint](https://learn.microsoft.com/en-us/powershell/module/nettcpip/get-netudpendpoint), [process owner SID](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/getownersid-method-in-class-win32-process), [ETW session permissions](https://learn.microsoft.com/en-us/windows/win32/etw/controlling-event-tracing-sessions), [IANA IPv4 special-purpose addresses](https://www.iana.org/assignments/iana-ipv4-special-registry) and [IANA IPv6 special-purpose addresses](https://www.iana.org/assignments/iana-ipv6-special-registry).
