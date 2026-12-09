import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  networkCollectionSchema,
  networkConsentSchema,
  networkRowLimit,
} from '../domain/network-snapshot.js';

const maxProcesses = 128;
const snapshotTimeoutMs = 12_000;
const execute = promisify(execFile);
const powerShellPath = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

function snapshotScript(names: readonly string[]) {
  const encodedNames = Buffer.from(JSON.stringify(names), 'utf8').toString('base64');
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$names = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedNames}')) | ConvertFrom-Json
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($sessionId -eq 0) { exit 2 }

function Test-CurrentOwner($processRecord) {
  try {
    $owner = Invoke-CimMethod -InputObject $processRecord -MethodName GetOwnerSid
    return $owner.ReturnValue -eq 0 -and $owner.Sid -eq $ownerSid
  } catch { return $false }
}

function Get-ScopedProcesses($predicate) {
  Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,SessionId,CreationDate -Filter "SessionId = $sessionId AND ($predicate)"
}

function Get-ScopedEndpoints($protocol, [uint32[]]$processIds) {
  try {
    if ($protocol -eq 'tcp') {
      Get-NetTCPConnection -State Established -OwningProcess $processIds | Select-Object -First ${networkRowLimit + 1}
    } else {
      Get-NetUDPEndpoint -OwningProcess $processIds | Select-Object -First ${networkRowLimit + 1}
    }
  } catch {
    if ($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') { throw }
  }
}

function Get-ScopedProcessOwners($predicate) {
  $candidates = @(Get-ScopedProcesses $predicate | Select-Object -First ${maxProcesses + 1})
  $owners = @{}
  $skipped = 0
  foreach ($candidate in ($candidates | Select-Object -First ${maxProcesses})) {
    if ($null -eq $candidate.CreationDate -or -not (Test-CurrentOwner $candidate)) {
      $skipped += 1
      continue
    }
    $owners[[uint32]$candidate.ProcessId] = $candidate
  }
  return @{
    owners = $owners
    skipped = $skipped
    truncated = $candidates.Count -gt ${maxProcesses}
  }
}

function Confirm-ScopedProcessOwners($predicate, $owners) {
  $confirmed = @{}
  foreach ($candidate in (Get-ScopedProcesses $predicate | Select-Object -First ${maxProcesses + 1})) {
    $processId = [uint32]$candidate.ProcessId
    $original = $owners[$processId]
    if ($null -eq $original -or $candidate.CreationDate -ne $original.CreationDate -or $candidate.Name -ne $original.Name) {
      continue
    }
    if (Test-CurrentOwner $candidate) { $confirmed[$processId] = $candidate }
  }
  return $confirmed
}

function ConvertTo-SocketObservations($protocol, $endpoints, $owners) {
  foreach ($endpoint in $endpoints) {
    $candidate = $owners[[uint32]$endpoint.OwningProcess]
    if ($null -eq $candidate) { continue }
    $row = @{
      application = ($candidate.Name.ToLowerInvariant() -replace '\\.exe$', '')
      protocol = $protocol
      localAddress = [string]$endpoint.LocalAddress
      localPort = [int]$endpoint.LocalPort
      remoteAddress = $null
      remotePort = $null
    }
    if ($protocol -eq 'tcp') {
      $row.remoteAddress = [string]$endpoint.RemoteAddress
      $row.remotePort = [int]$endpoint.RemotePort
    }
    $row
  }
}

try {
  $predicate = ($names | ForEach-Object { "Name = '$_.exe'" }) -join ' OR '
  $scope = Get-ScopedProcessOwners $predicate
  $rows = @()
  if ($scope.owners.Count -gt 0) {
    [uint32[]]$processIds = @($scope.owners.Keys)
    $tcp = @(Get-ScopedEndpoints 'tcp' $processIds)
    $udp = @(Get-ScopedEndpoints 'udp' $processIds)
    $scope.truncated = $scope.truncated -or ($tcp.Count + $udp.Count -gt ${networkRowLimit})
    $confirmed = Confirm-ScopedProcessOwners $predicate $scope.owners
    $scope.skipped += $scope.owners.Count - $confirmed.Count
    $rows = @(& {
      ConvertTo-SocketObservations 'tcp' $tcp $confirmed
      ConvertTo-SocketObservations 'udp' $udp $confirmed
    } | Select-Object -First ${networkRowLimit})
  }

  @{
    observedAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture)
    rows = $rows
    truncated = $scope.truncated
    attributionSkipped = $scope.skipped
  } | ConvertTo-Json -Depth 4 -Compress
} catch {
  if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception -is [UnauthorizedAccessException]) { exit 3 }
  exit 1
}`;
}

export class WindowsNetworkCollector {
  readonly available = process.platform === 'win32';

  async collect(processNames: readonly string[], signal?: AbortSignal) {
    if (!this.available)
      throw new Error('Windows network snapshots are unavailable on this platform.');
    const scope = networkConsentSchema.shape.applications.safeParse(processNames);
    if (!scope.success) {
      throw new Error('Specify 1 to 24 exact Windows executable names without paths or wildcards.');
    }
    const names = scope.data;
    const encoded = Buffer.from(snapshotScript(names), 'utf16le').toString('base64');
    let stdout: string;
    try {
      ({ stdout } = await execute(
        powerShellPath,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        {
          windowsHide: true,
          encoding: 'utf8',
          timeout: snapshotTimeoutMs,
          maxBuffer: 128 * 1024,
          signal,
        },
      ));
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const failure = error as { code?: number | string; killed?: boolean };
      if (failure.killed) throw new Error('Windows network snapshot timed out.');
      if (failure.code === 2) throw new Error('An interactive Windows user session is required.');
      if (failure.code === 3)
        throw new Error('Windows denied access to network snapshot metadata.');
      throw new Error('Windows could not provide network snapshot metadata.');
    }
    try {
      const snapshot = networkCollectionSchema.parse(JSON.parse(stdout));
      if (snapshot.rows.some((row) => !names.includes(row.application))) {
        throw new Error('Snapshot included an application outside its scope.');
      }
      return snapshot;
    } catch {
      throw new Error('Windows returned invalid network snapshot metadata.');
    }
  }
}
