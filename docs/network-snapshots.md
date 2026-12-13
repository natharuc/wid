# Windows network snapshots

The first increment of [issue #1](https://github.com/natharuc/wid/issues/1) uses the built-in Windows NetTCPIP provider. WID starts a hidden, bounded PowerShell process for each snapshot. The main server and its logon task retain their existing limited privilege. Windows PowerShell and the NetTCPIP/CIM providers must be available in a signed-in Windows session.

| Source        | Observes                                                                             | Coverage limits                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TCP           | Established IPv4/IPv6 sockets, local and remote IP/port, exact approved process name | Short-lived and non-established connections can be missed. No direction, bytes, DNS, hostnames or payloads.                                                                  |
| UDP           | IPv4/IPv6 local binds and exact approved process name                                | A bind alone does not imply traffic. Remote peers and traffic totals are unavailable, including for QUIC.                                                                    |
| Local catalog | Exact app-name matches with rule version and reason                                  | A name and socket cannot establish a provider request, identity, model, tokens, cost, human presence or time. Generic browser and runtime process names remain unclassified. |

The source matches the exact allowlist and current session, then checks Windows owner SID and process birth time before and after the socket queries. Attribution failures and row/candidate caps are exposed. No reverse DNS or external reputation lookup takes place. TCP and UDP are sampled independently, so an empty snapshot is limited evidence at that time. VPNs and virtual adapters can change which TCP peer is observed. Source timeouts and permission failures appear as unavailable observations. Administrator-free scope and IPv4/IPv6 loopback were validated on Windows build 26300 with a uniquely named synthetic process. Other Windows builds, VPN/adapter transitions, and long-running resource budgets remain unvalidated.

## Collection, data and ownership

The first startup detects supported agents and starts collection in the current Windows user's session. Automatic scope adds newly detected agents. An explicit manual CLI scope, pause or disable remains in effect across restarts. Scope, state, retention and version are stored under `network/`. The worker discards unconfirmed processes and stores socket metadata without paths, PIDs, command lines, packets or content.

The local source contract has UTC observation and recording times, unique snapshot IDs, nullable UDP peers, and explicit truncation/attribution counters. Each received sample is persisted once as an atomic versioned JSON file. The directory uses an owner-only Windows DACL with inherited protection for its files. Use an owner-controlled data directory. Windows administrators and other programs running as the same Windows account remain inside the OS trust boundary. This increment does not add encryption at rest. Signals, a 12-second collector deadline, and a single in-flight sample bound resource usage. Storage retains at most 240 samples within the selected age window (up to roughly 30 MiB raw snapshot file budget). Retention removes expired samples while WID is running. Work records stay in their existing database even when external PostgreSQL is configured.

WID provisions the 256-bit owner key automatically in its private directory for authorized CLI and MCP access. Opening Network requests a separate short-lived browser session. The server checks the request's exact local origin and the Windows SID and interactive session of its TCP peer before issuing a token. The token is bound to the local host and port and held in page memory. Navigation between Network pages reuses that session within the same tab, with direct URLs and browser history. Reloads and expired sessions require a fresh verification. The API also checks Host, Origin, and the existing WID client header for mutations. Exports contain daily application/protocol aggregates only. A repeated socket across samples counts as repeated observations. Confirmed network purge deletes snapshots, interrupted writes and derived findings. Separate confirmation removes imported AI metrics. Rules, access, and journal data remain intact.

The Windows collector confirms the Gemini npm entry point or the Copilot WinGet or npm package identity before sampling these processes. It checks the user's SID and Windows session and emits only the identified application and socket metadata. Windows command lines and executable paths used to verify an identity stay inside the collector. Scopes that require package verification allow up to 22 seconds per probe. A detected VS Code Copilot extension establishes availability. Its traffic remains unattributed when it uses a shared editor process. The collector excludes generic Node and Microsoft Copilot processes from the GitHub Copilot scope.

Network opens on per-agent request counts, the source and reported days for each count, and the highest-priority alerts for the selected period. Alerts show the trigger, source, time and a concrete next step. Repeat connection or content findings are grouped on the overview. The Alerts page retains individual connection and content evidence and existing connection review actions. Dedicated links include `/network/codex`, `/network/ai-usage`, `/network/connections`, `/network/traffic`, `/network/data-protection`, `/network/alerts`, `/network/policy` and `/network/text-check`. Report periods use `?days=7` or `?days=30`. Previously saved hash links resolve to their current pages. Collection controls are in Network settings.

### Machine traffic

WID samples the Windows byte counters of active physical adapters and calculates download, upload and average rates for each measured interval. Traffic includes all applications using that adapter. Each adapter is reported separately. The report skips counter resets, unavailable samples and intervals across collection pauses or restarts. Report windows use the configured timezone and available snapshots. The first valid interval needs two samples. A peak indicates a measured rise in traffic, with its start and end times. The byte counts cannot identify the sending process or the data in transit. See [Windows adapter counters](https://learn.microsoft.com/en-us/powershell/module/netadapter/get-netadapterstatistics).

### AI observations and usage metrics

Usage alerts come from native request telemetry. First measured use requires a positive native counter. Existing daily totals with no first-use timestamp, application detection and imported reports do not generate that alert. WID also flags hours with at least 100 measured requests from one agent. It uses fixed 60-minute UTC windows and displays their times in the dashboard timezone. Only request deltas whose entire timing interval fits in the hour contribute. The alert reports a lower bound for that hour. It indicates usage volume without identifying the reason for the volume or any data that was sent. Hourly counters are retained for 31 days.

The standard local Windows instance configures Codex and Gemini CLI exporters automatically when no conflicting telemetry setting exists. They report to a loopback-only metrics endpoint with per-agent ingestion credentials. Previously running clients load these settings in a new process. WID rejects logs and traces before parsing them, even when the Gemini SDK attempts those signals. It accepts known numerical request metrics and persists daily counts and hashed deduplication state. Raw attributes, prompts and responses are excluded from storage. Counters are retained for 90 days. WID drops export intervals crossing a control-state boundary when their active portion cannot be reconstructed. Aggregated counts use the sample end time in the configured local timezone.

- Codex counts HTTP API attempts and WebSocket requests. Retries, warmup and non-inference API requests such as model discovery can contribute.
- Gemini CLI counts the operation-duration histogram samples for generation requests. Aborts that the client omits are outside coverage.
- GitHub Copilot CLI has socket and finding coverage. Its native request exporter requires HTTPS. WID does not install a new system certificate or enable that exporter automatically. Authorized provider or client aggregates can still be imported.

Codex and Gemini CLI can report input, output and cached tokens. WID reads those counters from the supported sources and shows them separately. Cache counts may overlap input counts under the provider’s definition. Usage collection begins when the relevant metric arrives. Native telemetry does not supply a verified billing total.

The request cards distinguish waiting for the first telemetry batch, collection paused, no count for the selected period, and an unavailable source. Zero requires an explicit count. A client process that was already running when WID set up telemetry starts reporting after its next restart. The source details show the unit and separate automatic and imported totals where their coverage could overlap. See [Codex OTel metrics](https://learn.chatgpt.com/docs/config-file/config-advanced#otel-metrics-emitted), [Gemini CLI telemetry](https://geminicli.com/docs/cli/telemetry/), and [Copilot OpenTelemetry requirements](https://docs.github.com/en/enterprise-cloud@latest/copilot/reference/enterprise-administrators/opentelemetry-reference).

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

Agent details group open network alerts by rule and explain what each group observed and what to review. An app under the Review policy can generate repeated reminders. A first-seen internet destination is a public address absent from retained history. A Deny rule reports connections against local policy for review. Outbound-limit alerts require measured byte counts and are unavailable from socket snapshots. The details distinguish these alerts from sensitive-data sharing, disclosure of confidential business information, and request usefulness. Data Protection includes a local text check and lets the owner acknowledge, dismiss, resolve, flag a false positive, or export redacted alerts.

Aggregate MCP tools are disabled until the owner grants them to a specific enabled agent. Use `wid network share --agent codex --consent` and reopen its MCP session. Revoke access with `wid network unshare --agent codex`. Stdio reads the key under the same Windows account. Streamable HTTP additionally requires the local owner's authorization header. The tools return counts and coverage without destinations, application names, stored usage payloads or finding details. Agent clients may send even these aggregates to an external service. WID does not add reports to prompts or work records automatically.

The voluntary check accepts text deliberately submitted through the local form, a user-selected UTF-8 file, or CLI stdin. It returns category, detector ID, confidence and count for supported credential shapes, checksummed CPF/CNPJ, email, formatted Brazilian telephone and possible payment card patterns. It stores neither input nor results, makes no external calls, and does not inspect background files, clipboard, browser sessions or traffic. Categories can overlap, formats have false positives and false negatives, and a match gives no evidence of transmission.

### Prompt content alerts

`wid security codex alert` registers a command for the official Codex `UserPromptSubmit` hook in the current user's `hooks.json`. Codex requires a review in Settings → Hooks or `/hooks`. `wid security claude alert` registers the equivalent PowerShell hook in Claude Code's user settings. Other hooks are preserved and conflicting WID entries are refused. WID reads each agent's mode on every submission. The modes operate independently of socket collection.

| Mode | Action |
| --- | --- |
| `off` (default) | Skip prompt checks. Retained alert metadata remains available. |
| `alert` | Warn when the scanner finds a match and record a local alert. |
| `block-critical` | Return a block decision for credential or private-key matches and warn on other matches. |

The scanner checks up to 64 KiB of prompt text in memory. Critical alerts cover private keys, credentials, bearer headers and labeled one-time codes. High alerts cover possible card numbers, CPF, labeled identity documents and bank details, labeled health information, and confidentiality markings. Medium alerts cover email, phone, CNPJ and language-marked code fences. These are deterministic detectors for supported formats and labels. They can miss sensitive data written in other formats or described without a recognized label.

Coverage is limited to prompt text provided by local Codex and local Claude Code. Claude Chat, cloud Code sessions, attachments, browser messages and full model requests are outside these hooks. Network snapshots provide connection metadata. Prompt findings show possible exposure before sending. Connection notices cover network policy and destinations. Neither observation verifies what a provider received.

The hook sends the agent, rule IDs, counts, an optional recognized CPF context, and the decision to the local owner-authenticated server. For example, a checksum-valid CPF preceded by “My CPF is” can appear as “My CPF is [redacted]”. A CPF-labeled value with invalid check digits appears as a medium-severity possible CPF and is masked too. The server accepts a fixed metadata schema without a free-text preview or original prompt field. It timestamps alerts and retains up to 128 for up to 90 days in the protected Network directory. The alerts page and redacted security export show the retained results. Network purge removes them. If the server is unavailable, the hook still returns its locally computed warning or block decision. The client handles any request to block. See [Codex hooks and trust](https://learn.chatgpt.com/docs/hooks) and [Claude Code prompt hooks](https://code.claude.com/docs/en/hooks#userpromptsubmit).

## Deferred capabilities

The separate [ETW feasibility probe](../native/windows-etw/README.md) successfully consumed one synthetic scoped EventSource event with zero losses on Windows build 26300. The same limited token was denied by the kernel-network provider with `0x80070005`. Sysmon's operational log was absent on this machine. This install uses the validated snapshot source. Continuous ETW capture, byte totals, DNS and flow lifecycle correlation, complete provider coverage, and long-running validation across a Windows build matrix remain in the epic.

On the reference workstation, 240 stored synthetic snapshots with 250 rows each yielded 182 ms network and 209 ms AI p95 for ten loopback HTTP requests after two warmups. These measurements include file reads and JSON validation. They describe the maximum retained snapshot count, rather than continuous 30-day capture. They do not establish collection CPU, memory or unattended availability targets.

The same machine also compared a grouped application/protocol count over 59,756 synthetic rows in 240 snapshots. Ten warm runs after two warmups produced p95 values of 100 ms for reading and aggregating individual JSON files, 81 ms for Node SQLite (`json_each`), and 18 ms for PGlite (`jsonb_array_elements`). Each alternative stored one JSON document per snapshot, returned identical counts, and excluded initial database creation and ingest time. The bounded files remain the initial store because the API stayed below the provisional latency target and the files provide independent retention and purge with minimal idle overhead. Benchmark a separate indexed store before increasing the cap or adopting continuous capture.

Primary references include [Get-NetTCPConnection](https://learn.microsoft.com/en-us/powershell/module/nettcpip/get-nettcpconnection), [Get-NetUDPEndpoint](https://learn.microsoft.com/en-us/powershell/module/nettcpip/get-netudpendpoint), [process owner SID](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/getownersid-method-in-class-win32-process), [ETW session permissions](https://learn.microsoft.com/en-us/windows/win32/etw/controlling-event-tracing-sessions), [IANA IPv4 special-purpose addresses](https://www.iana.org/assignments/iana-ipv4-special-registry) and [IANA IPv6 special-purpose addresses](https://www.iana.org/assignments/iana-ipv6-special-registry).
