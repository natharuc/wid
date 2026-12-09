import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { WindowsNetworkCollector } from '../src/infrastructure/windows-network-collector.js';
import { NetworkFiles } from '../src/infrastructure/network-files.js';

const windows = process.platform === 'win32';
const run = promisify(execFile);
const syntheticSockets = `
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { createSocket } from 'node:dgram';
const sockets = [];
const endpoints = [];
for (const [address, protocol] of [['127.0.0.1', 'udp4'], ['::1', 'udp6']]) {
  const server = createServer((socket) => sockets.push(socket));
  sockets.push(server);
  server.listen(0, address);
  await once(server, 'listening');
  const client = connect(server.address().port, address);
  sockets.push(client);
  await once(client, 'connect');
  const udp = createSocket(protocol);
  sockets.push(udp);
  udp.bind(0, address);
  await once(udp, 'listening');
  endpoints.push({ address, tcpPort: server.address().port, udpPort: udp.address().port });
}
function closeSockets() {
  for (const socket of sockets.splice(0)) {
    if (typeof socket.destroy === 'function') socket.destroy();
    else socket.close();
  }
}
process.on('disconnect', closeSockets);
process.on('message', (request) => {
  if (request !== 'close-sockets') return;
  closeSockets();
  process.send('closed');
});
process.send(endpoints);`;

interface SyntheticEndpoint {
  address: string;
  tcpPort: number;
  udpPort: number;
}

async function removeFixture(directory: string) {
  const powerShell = win32.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const encodedPath = Buffer.from(directory, 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
$fixture = (Resolve-Path -LiteralPath $expected -ErrorAction Stop).Path
if ($fixture -ne $expected) { throw 'Unexpected fixture path.' }
Remove-Item -LiteralPath $fixture -Recurse -ErrorAction Stop
if (Test-Path -LiteralPath $fixture) { throw 'Fixture cleanup incomplete.' }`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  await run(powerShell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true,
    timeout: 5_000,
  });
}

test(
  'collector rejects paths and wildcard scopes before starting a Windows query',
  { skip: !windows },
  async () => {
    const collector = new WindowsNetworkCollector();
    for (const name of ['*', '.exe', '../node.exe', 'C:\\Apps\\node.exe', "node' or '1'='1"]) {
      await assert.rejects(collector.collect([name]), /exact Windows executable names/);
    }
    await assert.rejects(collector.collect([]), /exact Windows executable names/);
  },
);

test(
  'private Windows storage restricts access, preserves state and prunes only owned snapshots',
  { skip: !windows, timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(resolve('node_modules'), '.wid-network-storage-test-'));
    try {
      const files = new NetworkFiles(directory);
      assert.equal(await files.getAccessKey(), undefined);
      const key = await files.provisionAccessKey();
      assert.equal(await new NetworkFiles(directory).authorizes(`Bearer ${key}`), true);
      assert.equal(await files.authorizes(`Bearer ${'z'.repeat(43)}`), false);
      await files.saveSettings({
        version: 1,
        state: 'paused',
        applications: ['fixture'],
        retentionDays: 1,
      });
      assert.equal((await new NetworkFiles(directory).readSettings()).state, 'paused');
      const expired = Date.now() - 2 * 86_400_000;
      const expiredName = `snapshot-${expired}-${randomUUID()}.json`;
      await writeFile(join(directory, 'network', expiredName), '{}');
      const interruptedName = `snapshot-${Date.now()}-${randomUUID()}.json.${randomUUID()}.tmp`;
      await writeFile(join(directory, 'network', interruptedName), '{}');
      await writeFile(join(directory, 'network', 'other-owned-by-test.txt'), 'Keep this file');
      assert.deepEqual(await files.list(1, 20), []);
      assert.deepEqual((await readdir(join(directory, 'network'))).sort(), [
        'access.key',
        'other-owned-by-test.txt',
        'settings.json',
      ]);
      const inherited = join(directory, 'unprotected');
      await mkdir(join(inherited, 'network'), { recursive: true });
      await assert.rejects(new NetworkFiles(inherited).provisionAccessKey(), /owner-only storage/);
      assert.deepEqual(await readdir(join(inherited, 'network')), []);
    } finally {
      await removeFixture(directory);
    }
  },
);

test(
  'collector observes only the approved fixture over IPv4 and IPv6 TCP and UDP',
  { skip: !windows, timeout: 40_000 },
  async () => {
    const fixtureRoot = resolve('node_modules');
    const directory = await mkdtemp(join(fixtureRoot, '.wid-network-collector-test-'));
    const application = `wid-network-test-${basename(directory).split('-').at(-1)}`.toLowerCase();
    const executable = join(directory, `${application}.exe`);
    let fixture: ReturnType<typeof spawn> | undefined;
    try {
      await copyFile(process.execPath, executable);
      fixture = spawn(executable, ['--input-type=module', '-e', syntheticSockets], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
      const [endpoints] = (await once(fixture, 'message', {
        signal: AbortSignal.timeout(5_000),
      })) as [SyntheticEndpoint[]];
      const collector = new WindowsNetworkCollector();
      const snapshot = await collector.collect([`${application.toUpperCase()}.EXE`]);
      assert.equal(snapshot.truncated, false);
      assert.equal(snapshot.attributionSkipped, 0);
      assert.equal(snapshot.rows.length, 6);
      assert.ok(snapshot.rows.every((row) => row.application === application));
      for (const { address, tcpPort, udpPort } of endpoints) {
        const tcp = snapshot.rows.find(
          (row) => row.protocol === 'tcp' && row.localPort === tcpPort,
        );
        assert.equal(tcp?.localAddress, address);
        assert.equal(tcp?.remoteAddress, address);
        const udp = snapshot.rows.find(
          (row) => row.protocol === 'udp' && row.localPort === udpPort,
        );
        assert.equal(udp?.localAddress, address);
        assert.equal(udp?.remoteAddress, null);
        assert.equal(udp?.remotePort, null);
      }
      const closeConfirmation = once(fixture, 'message', { signal: AbortSignal.timeout(5_000) });
      fixture.send('close-sockets');
      const [confirmation] = await closeConfirmation;
      assert.equal(confirmation, 'closed');
      const empty = await collector.collect([application]);
      assert.deepEqual(empty.rows, []);
      assert.equal(empty.attributionSkipped, 0);
    } finally {
      if (fixture?.pid && fixture.exitCode === null && fixture.signalCode === null) {
        const exited = once(fixture, 'exit');
        if (fixture.connected) fixture.disconnect();
        else fixture.kill();
        await exited;
      }
      await removeFixture(directory);
    }
  },
);
