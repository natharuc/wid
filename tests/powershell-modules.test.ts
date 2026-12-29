import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PrivateNetworkDirectory } from '../src/infrastructure/private-network-directory.js';
import { acquireRuntimeLease, runtimeLeaseOwner } from '../src/infrastructure/runtime-lease.js';
import {
  autostartScript,
  WindowsAutostart,
  type WindowsAutostartConfig,
} from '../src/infrastructure/windows-autostart.js';
import { collectPhysicalAdapterCounters } from '../src/infrastructure/windows-machine-network-counters.js';
import { WindowsNetworkCollector } from '../src/infrastructure/windows-network-collector.js';
import { verifyWindowsPeerOwner } from '../src/infrastructure/windows-peer-owner.js';

// PowerShell looks for a command in every module on the computer until it finds it. With many
// modules, this takes longer than WID waits. Here, such a search finds a module that refuses every
// command of WID.
const windows = { skip: process.platform !== 'win32', timeout: 60_000 };
let folder = '';
before(async () => {
  folder = await mkdtemp(join(tmpdir(), "wid O'Brien’s João "));
  const sources = (await readdir('src/infrastructure')).filter((name) => name.endsWith('.ts'));
  const text = await Promise.all(sources.map((name) => readFile(`src/infrastructure/${name}`)));
  const commands = new Set(text.join('\n').match(/\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/g));
  const refuse = (name: string) =>
    `function ${name} { throw 'WID made PowerShell search ${name}.' }`;
  const modules = join(folder, 'modules');
  await mkdir(join(modules, 'Refuse'), { recursive: true });
  await writeFile(join(modules, 'Refuse', 'Refuse.psm1'), [...commands].map(refuse).join('\n'));
  process.env.PSModulePath = modules;
});
after(() => rm(folder, { recursive: true, force: true, maxRetries: 10 }));

const task = (cliPath: string): WindowsAutostartConfig => ({
  directory: join(folder, 'data'),
  nodePath: process.execPath,
  cliPath,
  instanceId: 'a'.repeat(24),
});

test('a command without its module is searched, so this test would notice it', windows, () => {
  const run = (script: string) =>
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  assert.throws(() => run('1 | ConvertTo-Json'), /WID made PowerShell search ConvertTo-Json/);
});

test('WID checks a browser without a search', windows, async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const accepting = once(server, 'connection');
  const client = connect(port, '127.0.0.1');
  const [accepted] = await accepting;
  try {
    const { localAddress, localPort, remoteAddress, remotePort } = accepted;
    const peer = { localAddress, localPort, remoteAddress, remotePort };
    assert.equal(await verifyWindowsPeerOwner(peer), true);
  } finally {
    client.destroy();
    accepted.destroy();
    server.close();
  }
});

test('WID reads the network without a search', windows, async () => {
  assert.ok(await collectPhysicalAdapterCounters());
  const collector = new WindowsNetworkCollector({ processIds: [process.pid] });
  assert.ok((await collector.collect(['node.exe'])).observedAt);
});

test('WID protects its files and knows its own process without a search', windows, async () => {
  await new PrivateNetworkDirectory(folder).create();
  const lease = await acquireRuntimeLease(join(folder, 'data'), 'service');
  try {
    assert.ok((await runtimeLeaseOwner(join(folder, 'data'), 'service'))?.birth);
  } finally {
    await lease.release();
  }
});

test('WID asks for its scheduled task without a search', windows, async () => {
  const status = await new WindowsAutostart(task(join(folder, 'cli.js'))).status();
  assert.equal(status.installed, false);
});

test('the scheduled task starts WID without a search', windows, async () => {
  const cliPath = join(folder, 'cli.mjs');
  await writeFile(cliPath, 'console.log(JSON.stringify(process.argv.slice(1))); process.exit(7);');
  const config = task(cliPath);
  const [, definition] = autostartScript('install', config).match(/FromBase64String\('([^']+)'\)/)!;
  const action = JSON.parse(Buffer.from(definition, 'base64').toString());
  assert.throws(
    () => execFileSync(action.executable, action.arguments.split(' '), { encoding: 'utf8' }),
    ({ status, stdout }: { status: number; stdout: string }) => {
      assert.equal(status, 7);
      assert.deepEqual(JSON.parse(stdout), [cliPath, 'supervise', '--data-dir', config.directory]);
      return true;
    },
  );
});
