import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import {
  ownConnections,
  WindowsNetworkCollector,
} from '../src/infrastructure/windows-network-collector.js';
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
  // Several sockets of a program on one address and port are one endpoint.
  const [udp, same] = [1, 2].map(() => createSocket({ type: protocol, reuseAddr: true }));
  sockets.push(udp, same);
  udp.bind(0, address);
  await once(udp, 'listening');
  same.bind(udp.address().port, address);
  await once(same, 'listening');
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
    timeout: 30_000,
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
  },
);

test('a connection from before its program belongs to an earlier program with the same number', () => {
  const connection = (localPort: number, secondsAfterStart: number | null) => ({
    application: 'codex',
    protocol: 'tcp',
    localAddress: '127.0.0.1',
    localPort,
    remoteAddress: '127.0.0.1',
    remotePort: 443,
    secondsAfterStart,
  });
  const snapshot = ownConnections({
    observedAt: '2026-12-28T12:00:00.000Z',
    // Windows leaves out the part of a second, so a connection made at once can look a bit older.
    rows: [connection(1, 90), connection(2, -1), connection(3, -3_600), connection(4, null)],
    truncated: false,
    attributionSkipped: 2,
  });
  assert.deepEqual(
    snapshot.rows.map(({ localPort }) => localPort),
    [1, 2, 4],
  );
  assert.equal(snapshot.attributionSkipped, 3);
  assert.ok(!('secondsAfterStart' in snapshot.rows[0]));
});

test(
  'a Windows machine-only snapshot skips socket enumeration and exposes sanitized adapter counters',
  { skip: !windows, timeout: 15_000 },
  async () => {
    const result = await new WindowsNetworkCollector().collect([]);
    assert.deepEqual(result.rows, []);
    assert.ok(result.adapterCountersAt);
    for (const counter of result.adapterCounters ?? []) {
      assert.match(counter.id, /^[a-f0-9]{64}$/);
      assert.match(counter.label, /^Physical adapter \d+$/);
      assert.match(counter.receivedBytes, /^\d+$/);
      assert.match(counter.sentBytes, /^\d+$/);
      assert.deepEqual(Object.keys(counter).sort(), ['id', 'label', 'receivedBytes', 'sentBytes']);
    }
  },
);

test(
  'private Windows storage restricts access, preserves state and prunes only owned snapshots',
  { skip: !windows, timeout: 120_000 },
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
      assert.equal((await new NetworkFiles(directory).readSettings())?.state, 'paused');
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
      const now = Date.now();
      const snapshots = Array.from({ length: 10 }, (_, index) => {
        const timestamp = new Date(now - index * 1_000).toISOString();
        return {
          version: 1,
          source: 'windows-socket-snapshot',
          id: randomUUID(),
          recordedAt: timestamp,
          observedAt: timestamp,
          rows: [],
          truncated: false,
          attributionSkipped: 0,
        } as const;
      });
      for (const snapshot of [...snapshots].reverse()) {
        const filename = `snapshot-${Date.parse(snapshot.recordedAt)}-${snapshot.id}.json`;
        await writeFile(join(directory, 'network', filename), JSON.stringify(snapshot));
      }
      assert.deepEqual(await files.list(1, 9), snapshots.slice(0, 9));
      const oldest = snapshots[9];
      const oldestFilename = `snapshot-${Date.parse(oldest.recordedAt)}-${oldest.id}.json`;
      await writeFile(join(directory, 'network', oldestFilename), '{');
      assert.deepEqual(await files.list(1, 9), snapshots.slice(0, 9));
      await assert.rejects(files.list(1, 10), SyntaxError);
      const inherited = join(directory, 'unprotected');
      await mkdir(join(inherited, 'network'), { recursive: true });
      await assert.rejects(new NetworkFiles(inherited).provisionAccessKey(), /owner-only storage/);
      assert.deepEqual(await readdir(join(inherited, 'network')), []);
    } finally {
      await removeFixture(directory);
    }
  },
);

test('stopping WID ends the check of the private storage at once', { skip: !windows }, async () => {
  const directory = await mkdtemp(join(resolve('node_modules'), '.wid-network-storage-test-'));
  try {
    const stopping = new AbortController();
    const setup = new NetworkFiles(directory).provisionAccessKey(stopping.signal);
    stopping.abort();
    await assert.rejects(setup, (error: Error) => (error.cause as Error).name === 'AbortError');
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await removeFixture(directory);
  }
});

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

test(
  'logical CLI scopes recognize package entry points and exclude unrelated Node and Copilot executables',
  { skip: !windows, timeout: 45_000 },
  async () => {
    const directory = await mkdtemp(join(resolve('node_modules'), '.wid-cli-attribution-test-'));
    const clients: ReturnType<typeof spawn>[] = [];
    const launch = async (executable: string, args: string[]) => {
      const client = spawn(executable, args, {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
      clients.push(client);
      const [endpoints] = (await once(client, 'message', {
        signal: AbortSignal.timeout(10_000),
      })) as [SyntheticEndpoint[]];
      return endpoints;
    };
    const geminiPackage = async (prefix: string, target: string) => {
      const root = join(directory, prefix, 'node_modules', '@google', 'gemini-cli');
      const [folder, filename] = target.split('/');
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({ name: '@google/gemini-cli', type: 'module', bin: { gemini: target } }),
      );
      const entry = join(root, folder, filename);
      await writeFile(entry, syntheticSockets);
      return entry;
    };
    try {
      const currentGemini = await geminiPackage('published npm', 'bundle/gemini.js');
      const legacyGemini = await geminiPackage('workspace npm', 'dist/index.js');
      const copilotRoot = join(directory, 'node_modules', '@github', 'copilot-win32-x64');
      const unrelatedDirectory = join(directory, 'unrelated');
      await mkdir(copilotRoot, { recursive: true });
      await mkdir(unrelatedDirectory);
      await writeFile(
        join(copilotRoot, 'package.json'),
        JSON.stringify({
          name: '@github/copilot-win32-x64',
          bin: { 'copilot-win32-x64': 'copilot.exe' },
        }),
      );
      const githubCopilot = join(copilotRoot, 'copilot.exe');
      const unrelatedCopilot = join(unrelatedDirectory, 'copilot.exe');
      await copyFile(process.execPath, githubCopilot);
      await copyFile(process.execPath, unrelatedCopilot);
      const genericNode = join(unrelatedDirectory, 'other.mjs');
      await writeFile(genericNode, syntheticSockets);

      const [bundlePorts, distPorts, npmCopilotPorts, otherNodePorts, otherCopilotPorts] =
        await Promise.all([
          launch(process.execPath, [
            '--max-old-space-size=3072',
            currentGemini,
            'private-synthetic-argument',
          ]),
          launch(process.execPath, [legacyGemini]),
          launch(githubCopilot, ['--input-type=module', '-e', syntheticSockets]),
          launch(process.execPath, [genericNode, currentGemini]),
          launch(unrelatedCopilot, ['--input-type=module', '-e', syntheticSockets]),
        ]);
      const collector = new WindowsNetworkCollector({
        processIds: clients.map((client) => client.pid!),
      });
      const snapshot = await collector.collect(['gemini-cli', 'github-copilot']);
      assert.equal(snapshot.rows.length, 18);
      assert.equal(snapshot.attributionSkipped, 0);
      for (const [application, endpoints] of [
        ['gemini-cli', [...bundlePorts, ...distPorts]],
        ['github-copilot', npmCopilotPorts],
      ] as const) {
        for (const { address, tcpPort, udpPort } of endpoints) {
          assert.ok(
            snapshot.rows.some(
              (row) =>
                row.application === application &&
                row.localAddress === address &&
                row.protocol === 'tcp' &&
                row.localPort === tcpPort,
            ),
          );
          assert.ok(
            snapshot.rows.some(
              (row) =>
                row.application === application &&
                row.localAddress === address &&
                row.protocol === 'udp' &&
                row.localPort === udpPort,
            ),
          );
        }
      }
      for (const { address, tcpPort, udpPort } of [...otherNodePorts, ...otherCopilotPorts]) {
        assert.ok(
          !snapshot.rows.some(
            (row) =>
              row.localAddress === address &&
              ((row.protocol === 'tcp' && row.localPort === tcpPort) ||
                (row.protocol === 'udp' && row.localPort === udpPort)),
          ),
        );
      }
      assert.doesNotMatch(
        JSON.stringify(snapshot),
        /private-synthetic-argument|node_modules|copilot\.exe/i,
      );
    } finally {
      await Promise.all(
        clients.map(async (client) => {
          if (!client.pid || client.exitCode !== null || client.signalCode !== null) return;
          const exited = once(client, 'exit');
          if (client.connected) client.disconnect();
          else client.kill();
          await exited;
        }),
      );
      await removeFixture(directory);
    }
  },
);
