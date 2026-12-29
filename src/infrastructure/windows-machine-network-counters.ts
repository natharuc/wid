import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { loadModules, runWindowsRuntime, windowsRuntimeExecutable } from './windows-runtime.js';
import {
  networkCollectionSchema,
  networkPhysicalAdapterLimit,
} from '../domain/network-snapshot.js';

const execute = promisify(execFile);
const powerShellPath = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const adapterCounterSample = networkCollectionSchema.pick({
  adapterCounters: true,
  adapterCountersAt: true,
});

const counterScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${loadModules('NetAdapter')}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 2 }

$adapters = @(Get-NetAdapter -Physical | Where-Object Status -eq Up | Sort-Object ifIndex | Select-Object -First ${networkPhysicalAdapterLimit})
$counters = @()
if ($adapters.Count -gt 0) {
  $names = @($adapters | ForEach-Object { [WildcardPattern]::Escape($_.Name) })
  $statistics = @{}
  Get-NetAdapterStatistics -Name $names | ForEach-Object { $statistics[$_.Name] = $_ }
  $hasher = [Security.Cryptography.SHA256]::Create()
  try {
    $counters = @(foreach ($adapter in $adapters) {
      $counter = $statistics[$adapter.Name]
      $interfaceId = [guid]::Empty
      if ($null -eq $counter -or $counter.ReceivedBytes -isnot [uint64] -or $counter.SentBytes -isnot [uint64] -or
          -not [guid]::TryParse($adapter.InterfaceGuid, [ref]$interfaceId) -or $interfaceId -eq [guid]::Empty) { continue }
      @{
        id = [BitConverter]::ToString($hasher.ComputeHash($interfaceId.ToByteArray())).Replace('-', '').ToLowerInvariant()
        label = "Physical adapter $($adapter.ifIndex)"
        receivedBytes = $counter.ReceivedBytes.ToString([Globalization.CultureInfo]::InvariantCulture)
        sentBytes = $counter.SentBytes.ToString([Globalization.CultureInfo]::InvariantCulture)
      }
    })
  } finally { $hasher.Dispose() }
}
@{
  adapterCountersAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture)
  adapterCounters = $counters
} | ConvertTo-Json -Depth 3 -Compress`;

export async function collectPhysicalAdapterCounters(signal?: AbortSignal) {
  try {
    const nativeRuntime = windowsRuntimeExecutable();
    if (nativeRuntime) {
      const stdout = await runWindowsRuntime(nativeRuntime, ['adapter-counters'], {
        timeout: 8_000, maxBuffer: 8 * 1024, signal,
      });
      return adapterCounterSample.parse(JSON.parse(stdout));
    }
    const encoded = Buffer.from(counterScript, 'utf16le').toString('base64');
    const { stdout } = await execute(
      powerShellPath,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'utf8', timeout: 8_000, maxBuffer: 8 * 1024, signal },
    );
    return adapterCounterSample.parse(JSON.parse(stdout));
  } catch {
    if (signal?.aborted) throw signal.reason;
    return undefined;
  }
}
