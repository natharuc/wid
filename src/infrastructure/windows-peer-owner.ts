import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { runWindowsRuntime, windowsRuntimeExecutable } from './windows-runtime.js';

export interface TcpPeerEndpoints {
  localAddress: string;
  localPort: number;
  remoteAddress: string;
  remotePort: number;
}

const loopback = '127.0.0.1';
const run = promisify(execFile);
const powershell = win32.join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function peerOwnerProof(serverPort: number, clientPort: number): string {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($sessionId -eq 0) { exit 1 }
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

function Get-ExactClientConnection {
  $matches = @(Get-NetTCPConnection -State Established -LocalAddress '${loopback}' -LocalPort ${clientPort} -RemoteAddress '${loopback}' -RemotePort ${serverPort} | Select-Object -First 2)
  if ($matches.Count -ne 1 -or $matches[0].OwningProcess -le 0) { throw 'Client connection unavailable.' }
  return $matches[0]
}

function Get-ClientProcess([uint32]$processId) {
  $matches = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,SessionId,CreationDate -Filter "ProcessId = $processId AND SessionId = $sessionId")
  if ($matches.Count -ne 1 -or $null -eq $matches[0].CreationDate) { throw 'Client process unavailable.' }
  return $matches[0]
}

try {
  $firstConnection = Get-ExactClientConnection
  $firstProcess = Get-ClientProcess $firstConnection.OwningProcess
  # The checks after it show that this is still the owner of the same connection and process.
  $owner = Invoke-CimMethod -InputObject $firstProcess -MethodName GetOwnerSid
  if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $ownerSid) { exit 1 }
  $lastConnection = Get-ExactClientConnection
  if ($firstConnection.OwningProcess -ne $lastConnection.OwningProcess -or
      $firstConnection.CreationTime -ne $lastConnection.CreationTime) { exit 1 }
  $lastProcess = Get-ClientProcess $lastConnection.OwningProcess
  if ($firstProcess.CreationDate -ne $lastProcess.CreationDate) { exit 1 }
  [Console]::Out.WriteLine('verified')
} catch { exit 1 }
`;
}

export async function verifyWindowsPeerOwner(peer: TcpPeerEndpoints): Promise<boolean> {
  if (
    process.platform !== 'win32' ||
    peer.localAddress !== loopback ||
    peer.remoteAddress !== loopback
  )
    return false;
  if (
    !validPort(peer.localPort) ||
    !validPort(peer.remotePort) ||
    peer.localPort === peer.remotePort
  )
    return false;

  try {
    const nativeRuntime = windowsRuntimeExecutable();
    if (nativeRuntime)
      return (await runWindowsRuntime(nativeRuntime, ['verify-peer', String(peer.localPort), String(peer.remotePort)], {
        timeout: 10_000,
      })) === 'true';
    const script = Buffer.from(peerOwnerProof(peer.localPort, peer.remotePort), 'utf16le').toString('base64');
    const { stdout } = await run(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script],
      {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 16 * 1024,
      },
    );
    return stdout.trim() === 'verified';
  } catch {
    return false;
  }
}
