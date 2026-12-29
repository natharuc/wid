import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  compileNative,
  loadModules,
  runWindowsRuntime,
  windowsRuntimeExecutable,
} from './windows-runtime.js';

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

async function askPowerShell(serverPort: number, clientPort: number, timeout: number) {
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  ${loadModules()}
  ${compileNative('WindowsConnections.cs', 'WindowsSession.cs')}
  [WindowsSession]::VerifyPeer(${serverPort}, ${clientPort})
} catch {
  [Console]::Error.WriteLine($_.FullyQualifiedErrorId)
  exit 1
}`;
  const { stdout } = await run(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 },
  );
  return stdout.trim().toLowerCase();
}

// Tells whether a program of this Windows account and session opened the connection. It fails when
// Windows gives no answer, because that says nothing about the program.
export async function verifyWindowsPeerOwner(
  peer: TcpPeerEndpoints,
  timeout = 10_000,
): Promise<boolean> {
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

  const nativeRuntime = windowsRuntimeExecutable();
  const answer = await (
    nativeRuntime
      ? runWindowsRuntime(
          nativeRuntime,
          ['verify-peer', String(peer.localPort), String(peer.remotePort)],
          { timeout },
        )
      : askPowerShell(peer.localPort, peer.remotePort, timeout)
  ).catch((error: { killed?: boolean; stderr?: string }) => {
    throw new Error(
      error.killed
        ? 'Windows did not answer in time.'
        : `Windows could not check the connection. ${error.stderr ?? ''}`.trim(),
      { cause: error },
    );
  });
  if (answer !== 'true' && answer !== 'false')
    throw new Error('Windows gave another answer about the connection.');
  return answer === 'true';
}
