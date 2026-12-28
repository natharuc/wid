import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  networkCollectionSchema,
  networkConsentSchema,
  networkRowLimit,
} from '../domain/network-snapshot.js';
import { collectPhysicalAdapterCounters } from './windows-machine-network-counters.js';
import { runWindowsRuntime, windowsRuntimeExecutable } from './windows-runtime.js';

const maxProcesses = 128;
const snapshotTimeoutMs = 12_000;
const packageSnapshotTimeoutMs = 22_000;
const packageScopes = ['gemini-cli', 'github-copilot'];
const execute = promisify(execFile);
const powerShellPath = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

function snapshotScript(names: readonly string[], processIds: readonly number[] | undefined) {
  const encodedNames = Buffer.from(JSON.stringify(names), 'utf8').toString('base64');
  const processRestriction = processIds?.length
    ? ` AND (${processIds.map((id) => `ProcessId = ${id}`).join(' OR ')})`
    : '';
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
  Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,SessionId,CreationDate -Filter "SessionId = $sessionId AND ($predicate)${processRestriction}"
}

function Get-LocalPackagePath($value) {
  if ($value -notmatch '^[a-z]:[\\\\/]') { return $null }
  $path = [IO.Path]::GetFullPath($value)
  $root = [IO.Path]::GetPathRoot($path)
  if ([IO.DriveInfo]::new($root).DriveType -ne [IO.DriveType]::Fixed) { return $null }
  return $path
}

function Test-LocalPackageFile($path) {
  $current = [IO.Path]::GetPathRoot($path)
  foreach ($segment in ($path.Substring($current.Length) -split '\\\\')) {
    $current = [IO.Path]::Combine($current, $segment)
    if ([IO.File]::GetAttributes($current) -band [IO.FileAttributes]::ReparsePoint) { return $false }
  }
  return [IO.File]::Exists($path)
}

function Test-NpmEntry($entry, $packageRoot, $packageName, $command, $target) {
  $manifest = [IO.Path]::Combine($packageRoot, 'package.json')
  if (-not (Test-LocalPackageFile $entry) -or -not (Test-LocalPackageFile $manifest)) { return $false }
  $file = [IO.FileInfo]::new($manifest)
  if ($file.Length -gt 65536) { return $false }
  $package = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
  return $package.name -ceq $packageName -and
    $null -ne $package.bin -and $package.bin.PSObject.Properties[$command].Value -ceq $target
}

function Test-GeminiEntry($commandLine) {
  # Allow the two numeric memory options from Gemini's own worker relaunch before its entry point.
  $executable = '^ *(?:"[^"\\r\\n]+"|[^" \\t]+)[ \\t]+'
  $memoryOptions = '(?:(?:--max-old-space-size|--max-external-pointer-table-size)=[0-9]{1,12}[ \\t]+){0,2}'
  $scriptArgument = '(?:"(?<quoted>[a-z]:[\\\\/][^"\\r\\n]+)"|(?<bare>[a-z]:[\\\\/][^"\\s]+))(?=[ \\t]|$)'
  if ($commandLine -notmatch ($executable + $memoryOptions + $scriptArgument)) {
    return $false
  }
  $path = Get-LocalPackagePath ($Matches.quoted + $Matches.bare)
  if (!$path -or $path -notmatch '^(?<root>.*\\\\node_modules\\\\@google\\\\gemini-cli)\\\\(?<startup>dist\\\\index\\.js|bundle\\\\gemini\\.js)$') { return $false }
  $packageRoot = $Matches.root
  $target = $Matches.startup.ToLowerInvariant().Replace('\\', '/')
  return Test-NpmEntry $path $packageRoot '@google/gemini-cli' 'gemini' $target
}

function Test-GitHubCopilotEntry($executablePath) {
  $path = Get-LocalPackagePath $executablePath
  if (!$path) { return $false }
  if ($path -match '^(?<root>.*\\\\node_modules\\\\@github\\\\(?<name>copilot-win32-(?:x64|arm64)))\\\\copilot\\.exe$') {
    $packageRoot = $Matches.root
    $command = $Matches.name.ToLowerInvariant()
    return Test-NpmEntry $path $packageRoot "@github/$command" $command 'copilot.exe'
  }
  $userPackages = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'Microsoft\\WinGet\\Packages')
  $machinePackages = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'WinGet\\Packages')
  foreach ($root in @($userPackages, $machinePackages)) {
    $packagePath = '^{0}\\\\GitHub\\.Copilot(?:\\.Prerelease)?_Microsoft\\.Winget\\.Source_8wekyb3d8bbwe\\\\copilot\\.exe$' -f [regex]::Escape($root)
    if ($path -notmatch $packagePath) { continue }
    if (-not (Test-LocalPackageFile $path)) { return $false }
    $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    return $version.CompanyName -eq 'GitHub Inc.' -and $version.ProductName -eq 'GitHub Copilot CLI' -and $version.OriginalFilename -eq 'copilot.exe'
  }
  return $false
}

function Get-ApplicationScope($candidate) {
  $name = $candidate.Name.ToLowerInvariant() -replace '\\.exe$', ''
  $isGeminiCandidate = $name -eq 'node' -and $names -contains 'gemini-cli'
  $isCopilotCandidate = $name -eq 'copilot' -and $names -contains 'github-copilot'
  if ($isGeminiCandidate -or $isCopilotCandidate) {
    try {
      # Read only the metadata needed for this already verified current-session owner.
      $property = if ($isGeminiCandidate) { 'CommandLine' } else { 'ExecutablePath' }
      $details = Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,SessionId,CreationDate,$property -Filter "ProcessId = $($candidate.ProcessId) AND SessionId = $sessionId"
      if ($null -ne $details -and $details.CreationDate -eq $candidate.CreationDate -and $details.Name -eq $candidate.Name) {
        if ($isGeminiCandidate -and (Test-GeminiEntry $details.CommandLine)) { return 'gemini-cli' }
        if ($isCopilotCandidate -and (Test-GitHubCopilotEntry $details.ExecutablePath)) { return 'github-copilot' }
      }
    } catch {
      # Metadata and package provenance are optional. Keep unmatched candidates out of the logical scope.
    }
  }
  if ($name -notin @('gemini-cli', 'github-copilot') -and $names -contains $name) { return $name }
  return $null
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
    $application = Get-ApplicationScope $candidate
    if ($application) { $owners[[uint32]$candidate.ProcessId] = @{ process = $candidate; application = $application } }
  }
  return @{
    owners = $owners
    skipped = $skipped
    truncated = $candidates.Count -gt ${maxProcesses}
  }
}

function Confirm-ScopedProcessOwners($owners) {
  $confirmed = @{}
  $ownerIds = @($owners.Keys)
  for ($start = 0; $start -lt $ownerIds.Count; $start += 16) {
    $end = [Math]::Min($start + 15, $ownerIds.Count - 1)
    $predicate = ($ownerIds[$start..$end] | ForEach-Object { "ProcessId = $_" }) -join ' OR '
    foreach ($candidate in (Get-ScopedProcesses $predicate)) {
      $processId = [uint32]$candidate.ProcessId
      $entry = $owners[$processId]
      $original = $entry.process
      if ($null -eq $original -or $candidate.CreationDate -ne $original.CreationDate -or $candidate.Name -ne $original.Name) {
        continue
      }
      if (Test-CurrentOwner $candidate) { $confirmed[$processId] = $entry }
    }
  }
  return $confirmed
}

function ConvertTo-SocketObservations($protocol, $endpoints, $owners) {
  foreach ($endpoint in $endpoints) {
    $owner = $owners[[uint32]$endpoint.OwningProcess]
    if ($null -eq $owner) { continue }
    $row = @{
      application = $owner.application
      protocol = $protocol
      localAddress = [string]$endpoint.LocalAddress
      localPort = [int]$endpoint.LocalPort
      remoteAddress = $null
      remotePort = $null
      secondsAfterStart = $null
    }
    if ($endpoint.CreationTime) {
      $row.secondsAfterStart = [long]($endpoint.CreationTime.ToUniversalTime() - $owner.process.CreationDate.ToUniversalTime()).TotalSeconds
    }
    if ($protocol -eq 'tcp') {
      $row.remoteAddress = [string]$endpoint.RemoteAddress
      $row.remotePort = [int]$endpoint.RemotePort
    }
    $row
  }
}

try {
  $predicate = ($names | ForEach-Object {
    switch ($_) {
      # Windows only uses this as a database predicate. Read the candidate's full line after owner verification.
      'gemini-cli' { "(Name = 'node.exe' AND CommandLine LIKE '%@google%gemini-cli%')" }
      'github-copilot' { "Name = 'copilot.exe'" }
      default { "Name = '$_.exe'" }
    }
  }) -join ' OR '
  $scope = Get-ScopedProcessOwners $predicate
  $rows = @()
  if ($scope.owners.Count -gt 0) {
    [uint32[]]$processIds = @($scope.owners.Keys)
    $tcp = @(Get-ScopedEndpoints 'tcp' $processIds)
    $udp = @(Get-ScopedEndpoints 'udp' $processIds)
    $scope.truncated = $scope.truncated -or ($tcp.Count + $udp.Count -gt ${networkRowLimit})
    $confirmed = Confirm-ScopedProcessOwners $scope.owners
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

const collected = z.looseObject({
  rows: z.array(z.looseObject({ secondsAfterStart: z.number().nullable() })),
  attributionSkipped: z.number(),
});
// Windows gives the time of a connection in whole seconds, and the clock can be set back a little.
const clockTolerance = 5;

// Windows gives the number of an ended program to a new one. A connection of the ended program
// can stay open in another process under that number, so a connection older than its program is
// not its own.
export function ownConnections(output: unknown) {
  const { rows, attributionSkipped, ...rest } = collected.parse(output);
  const own = rows.flatMap(({ secondsAfterStart, ...row }) =>
    secondsAfterStart !== null && secondsAfterStart < -clockTolerance ? [] : [row],
  );
  return networkCollectionSchema.parse({
    ...rest,
    rows: own,
    attributionSkipped: attributionSkipped + rows.length - own.length,
  });
}

export class WindowsNetworkCollector {
  readonly available = process.platform === 'win32';
  private readonly processIds: readonly number[] | undefined;

  constructor(options: { processIds?: readonly number[] } = {}) {
    if (
      options.processIds &&
      (!options.processIds.length ||
        options.processIds.length > 16 ||
        options.processIds.some((pid) => !Number.isInteger(pid) || pid < 1 || pid > 0xffffffff))
    )
      throw new Error('The process restriction requires up to 16 valid Windows process IDs.');
    this.processIds = options.processIds ? [...options.processIds] : undefined;
  }

  async collect(processNames: readonly string[], signal?: AbortSignal) {
    if (!this.available)
      throw new Error('Windows network snapshots are unavailable on this platform.');
    if (processNames.length === 0) {
      const counters = await collectPhysicalAdapterCounters(signal);
      if (!counters)
        throw new Error('Windows could not provide physical-adapter counter metadata.');
      return {
        observedAt: counters.adapterCountersAt ?? new Date().toISOString(),
        rows: [],
        truncated: false,
        attributionSkipped: 0,
        ...counters,
      };
    }
    const scope = networkConsentSchema.shape.applications.safeParse(processNames);
    if (!scope.success)
      throw new Error(
        'Specify up to 24 exact Windows executable names without paths or wildcards.',
      );
    const [snapshot, counters] = await Promise.all([
      this.collectSockets(scope.data, signal),
      this.processIds ? undefined : collectPhysicalAdapterCounters(signal),
    ]);
    return { ...snapshot, ...counters };
  }

  private async collectSockets(names: readonly string[], signal?: AbortSignal) {
    const timeout = names.some((name) => packageScopes.includes(name))
      ? packageSnapshotTimeoutMs
      : snapshotTimeoutMs;
    const nativeRuntime = windowsRuntimeExecutable();
    let stdout: string;
    try {
      if (nativeRuntime) {
        const input = Buffer.from(JSON.stringify({ names, processIds: this.processIds })).toString('base64');
        stdout = await runWindowsRuntime(nativeRuntime, ['snapshot', input], {
          timeout,
          maxBuffer: 128 * 1024,
          signal,
        });
      } else {
        const encoded = Buffer.from(snapshotScript(names, this.processIds), 'utf16le').toString('base64');
        ({ stdout } = await execute(
          powerShellPath,
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
          { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 128 * 1024, signal },
        ));
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const failure = error as { code?: number | string; killed?: boolean };
      if (failure.killed) throw new Error('Windows network snapshot timed out.');
      if (failure.code === 2) throw new Error('An interactive Windows user session is required.');
      if (failure.code === 3)
        throw new Error('Windows denied access to network snapshot metadata.');
      throw new Error('Windows could not provide network snapshot metadata.', { cause: error });
    }
    try {
      const snapshot = ownConnections(JSON.parse(stdout));
      if (snapshot.rows.some((row) => !names.includes(row.application))) {
        throw new Error('Snapshot included an application outside its scope.');
      }
      return snapshot;
    } catch {
      throw new Error('Windows returned invalid network snapshot metadata.');
    }
  }
}
