import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeLog } from '../src/infrastructure/runtime-log.js';
import { JournalKey } from '../src/infrastructure/journal-key.js';
import { NetworkFiles } from '../src/infrastructure/network-files.js';
import { defaultNetworkSettings } from '../src/domain/network-snapshot.js';
import { acquireRuntimeLease, runtimeLeaseOwner } from '../src/infrastructure/runtime-lease.js';
import { superviseRuntime } from '../src/infrastructure/runtime-supervisor.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { openDatabase, migrate } from '../src/infrastructure/database.js';
import { SqlWorkStore } from '../src/infrastructure/work-store.js';
import { WorkService } from '../src/application/work-service.js';
import {
  ensureServer,
  instanceId,
  isHealthy,
  readDesiredState,
  setDesiredState,
  stopServer,
  supervise,
} from '../src/runtime.js';

async function exists(path: string) {
  return access(path).then(
    () => true,
    (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    },
  );
}
async function waitFor(check: () => Promise<boolean>, message: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(message);
}
async function unusedPort() {
  const server = createTcpServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  return port;
}

test('WID in the background does not run in the folder of the program that starts it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-runtime-folder-'));
  t.after(() => rm(directory, { recursive: true }));
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ port: await unusedPort() }));
  const cliPath = join(directory, 'fixture.mjs');
  const answer = join(directory, 'folder.txt');
  await writeFile(
    cliPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(answer)}, process.cwd());`,
  );
  await assert.rejects(
    ensureServer(directory, { cliPath, autostart: false, timeoutMs: 1 }),
    /did not start/,
  );
  await waitFor(() => exists(answer), 'The program did not start.');
  assert.equal(await readFile(answer, 'utf8'), dirname(process.execPath));
});

test('runtime desired state is explicit and stopped prevents automatic startup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-runtime-state-'));
  try {
    assert.equal(await readDesiredState(directory), 'running');
    await setDesiredState(directory, 'stopped');
    assert.equal(await readDesiredState(directory), 'stopped');
    await assert.rejects(ensureServer(directory, { autostart: false }), /stopped explicitly/);
    assert.equal(await exists(join(directory, 'service.lock')), false);
    await setDesiredState(directory, 'running');
    assert.equal(await readDesiredState(directory), 'running');
    await writeFile(join(directory, 'service-state.json'), '{}');
    await assert.rejects(readDesiredState(directory), /Invalid WID service-state/);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test(
  'desired state survives a brief Windows sharing violation',
  // Starting PowerShell can take more than ten seconds on a busy computer.
  { skip: process.platform !== 'win32', timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-runtime-state-lock-'));
    await setDesiredState(directory, 'running');
    const command = `
      $ErrorActionPreference = 'Stop'
      $state = [IO.File]::Open($env:WID_TEST_STATE_FILE, 'Open', 'Read', 'Read')
      try {
        [Console]::WriteLine('locked')
        [void][Console]::ReadLine()
      } finally { $state.Dispose() }
    `;
    const shell = join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const lock = spawn(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(command, 'utf16le').toString('base64'),
      ],
      {
        env: { ...process.env, WID_TEST_STATE_FILE: join(directory, 'service-state.json') },
        windowsHide: true,
      },
    );
    const exited = once(lock, 'close');
    t.after(async () => {
      lock.stdin.end();
      await exited;
      await rm(directory, { recursive: true });
    });
    const [ready] = await Promise.race([once(lock.stdout, 'data'), exited]);
    assert.match(String(ready), /locked/);
    const written = setDesiredState(directory, 'stopped');
    void written.catch(() => {});
    await delay(130);
    assert.equal(await readDesiredState(directory), 'running');
    lock.stdin.end();
    await written;
    assert.equal(await readDesiredState(directory), 'stopped');
    assert.deepEqual(await readdir(directory), ['service-state.json']);
  },
);

test('diagnostic logs rotate in bounded role files and redact connection credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-runtime-log-'));
  try {
    const log = new RuntimeLog(directory, 400, 'backend');
    for (let index = 0; index < 20; index++)
      await log.write('startup_failed', {
        index,
        message: 'postgres://user:secret@server/db password=hidden token=private',
      });
    const files = await readdir(join(directory, 'logs'));
    assert.deepEqual(files.sort(), ['backend.jsonl', 'backend.jsonl.1', 'backend.jsonl.2']);
    const content = (
      await Promise.all(files.map((file) => readFile(join(directory, 'logs', file), 'utf8')))
    ).join('');
    assert.doesNotMatch(content, /user:secret|password=hidden|token=private/);
    assert.match(content, /redacted URL/);
    for (const line of content.trim().split('\n'))
      assert.equal(JSON.parse(line).event, 'startup_failed');
    const failed = join(directory, 'unwritable');
    await mkdir(failed);
    await writeFile(join(failed, 'logs'), 'preserved');
    await assert.doesNotReject(new RuntimeLog(failed).write('cannot_write'));
    assert.equal(await readFile(join(failed, 'logs'), 'utf8'), 'preserved');
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('runtime IPC lease excludes duplicate owners and safely retires reused-PID metadata', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-runtime-lease-'));
  try {
    const first = await acquireRuntimeLease(directory, 'service');
    try {
      assert.equal((await runtimeLeaseOwner(directory, 'service'))?.pid, process.pid);
      await assert.rejects(acquireRuntimeLease(directory, 'service'), /already owns/);
    } finally {
      await first.release();
    }
    assert.equal(await exists(join(directory, 'service.lock')), false);
    assert.equal(await runtimeLeaseOwner(directory, 'service'), undefined);
    await mkdir(join(directory, 'service.lock'));
    await writeFile(join(directory, 'service.lock', 'pid'), String(process.pid));
    await assert.rejects(acquireRuntimeLease(directory, 'service'), /owned by a live process/);
    assert.equal(
      await readFile(join(directory, 'service.lock', 'pid'), 'utf8'),
      String(process.pid),
    );
    await writeFile(
      join(directory, 'service.lock', 'owner.json'),
      JSON.stringify({ pid: process.pid, token: 'old', birth: 'previous-process-generation' }),
    );
    assert.equal(await runtimeLeaseOwner(directory, 'service'), undefined);
    const second = await acquireRuntimeLease(directory, 'service');
    process.kill(process.pid, 0);
    await second.release();
    await mkdir(join(directory, 'service.lock'));
    await writeFile(join(directory, 'service.lock', 'pid'), '2147483646');
    await writeFile(join(directory, 'service.lock', 'protected.txt'), 'user-owned');
    await assert.rejects(acquireRuntimeLease(directory, 'service'), /unexpected files/);
    assert.equal(
      await readFile(join(directory, 'service.lock', 'protected.txt'), 'utf8'),
      'user-owned',
    );
  } finally {
    await rm(directory, { recursive: true });
  }
});

test(
  'supervisor recovers graceful exit and crash, preserves embedded records and honors manual stop',
  { timeout: 120_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-supervisor-'));
    const controller = new AbortController();
    let worker: Promise<void> | undefined;
    const port = await unusedPort();
    const url = `http://127.0.0.1:${port}`;
    try {
      const settings = new SettingsStore(directory);
      await settings.update((config) => ({ ...config, port }));
      if (process.platform === 'win32') {
        const networkFiles = new NetworkFiles(directory);
        await networkFiles.provisionAccessKey();
        await networkFiles.saveSettings(defaultNetworkSettings);
      }
      const db = await openDatabase(join(directory, 'postgres'));
      await migrate(db);
      const created = await new WorkService(new SqlWorkStore(db)).create(
        {
          title: 'Persistent runtime fixture',
          context: 'Synthetic QA',
          idempotencyKey: 'runtime-fixture',
        },
        { agent: 'test' },
      );
      await db.close();
      const fixture = join(directory, 'serve.mjs');
      await writeFile(
        fixture,
        `import { runServer } from ${JSON.stringify(pathToFileURL(resolve('src/runtime.ts')).href)}; await runServer(process.argv[process.argv.indexOf('--data-dir')+1]);`,
      );
      worker = supervise(directory, {
        cliPath: fixture,
        nodeArgs: ['--import', 'tsx'],
        signal: controller.signal,
        pollIntervalMs: 100,
        startupTimeoutMs: 20_000,
        minimumBackoffMs: 100,
        maximumBackoffMs: 300,
      });
      await waitFor(() => isHealthy(url, directory), 'Supervised backend did not start.');
      const pid = () =>
        readFile(join(directory, 'service.lock', 'pid'), 'utf8')
          .then(Number)
          .catch(() => 0);
      const originalPid = await pid();
      const headers = {
        'X-WID-Client': 'wid',
        Authorization: `Bearer ${await new JournalKey(directory).provision()}`,
      };
      assert.equal((await fetch(`${url}/api/tasks`)).status, 401);
      assert.equal((await fetch(`${url}/mcp/codex`, { method: 'POST' })).status, 401);
      assert.equal(
        (await fetch(`${url}/api/shutdown`, { method: 'POST', headers: { 'X-WID-Client': 'wid' } }))
          .status,
        401,
      );
      await fetch(`${url}/api/shutdown`, { method: 'POST', headers });
      await waitFor(
        async () => (await pid()) !== originalPid && (await isHealthy(url, directory)),
        'Backend did not recover after graceful exit.',
      );
      const recoveredPid = await pid();
      assert.ok(recoveredPid > 0);
      const snapshot = async () =>
        (await (await fetch(`${url}/api/export`, { headers })).json()) as {
          tasks: { id: string }[];
          events: { id: string }[];
        };
      assert.equal((await snapshot()).tasks[0].id, created.task.id);
      process.kill(recoveredPid, 'SIGKILL');
      await waitFor(
        async () => (await pid()) !== recoveredPid && (await isHealthy(url, directory)),
        'Backend did not recover after its owned process crashed.',
      );
      const after = await snapshot();
      assert.equal(after.tasks[0].id, created.task.id);
      assert.equal(after.events[0].id, created.event.id);
      await setDesiredState(directory, 'stopped');
      await waitFor(
        async () =>
          !(await isHealthy(url, directory)) && !(await exists(join(directory, 'service.lock'))),
        'Manual stop did not drain the backend.',
      );
      await new Promise((done) => setTimeout(done, 600));
      assert.equal(await isHealthy(url, directory), false);
      await assert.rejects(ensureServer(directory, { autostart: false }), /stopped explicitly/);
      await setDesiredState(directory, 'running');
      await waitFor(
        () => isHealthy(url, directory),
        'Supervisor did not resume after explicit start.',
      );
      const log = await readFile(join(directory, 'logs', 'supervisor.jsonl'), 'utf8');
      assert.match(log, /backend_exited/);
      assert.match(log, /supervisor_paused/);
      controller.abort();
      await worker;
      worker = undefined;
      assert.equal(await exists(join(directory, 'service.lock')), false);
      assert.equal(await exists(join(directory, 'supervisor.lock')), false);
    } finally {
      controller.abort();
      if (worker) await worker;
      if (await isHealthy(url, directory)) await stopServer(directory);
      if (await exists(join(directory, 'service.lock')))
        throw new Error(`Temporary backend lock remains; preserving ${directory}.`);
      await rm(directory, { recursive: true });
    }
  },
);

test(
  'supervisor replaces an unresponsive child that it owns and rejects a duplicate supervisor',
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-unresponsive-'));
    const controller = new AbortController();
    let worker: Promise<void> | undefined;
    try {
      const fixture = join(directory, 'unresponsive.mjs');
      await writeFile(
        fixture,
        `import { appendFileSync } from 'node:fs'; import { join } from 'node:path'; appendFileSync(join(process.argv[process.argv.indexOf('--data-dir')+1], 'child-pids'), process.pid+'\\n'); setInterval(()=>{}, 1000);`,
      );
      const options = {
        cliPath: fixture,
        signal: controller.signal,
        pollIntervalMs: 50,
        startupTimeoutMs: 300,
        minimumBackoffMs: 100,
        maximumBackoffMs: 200,
        probe: async () => 'unavailable' as const,
        stop: async () => {
          throw new Error('Unverified backend must not receive HTTP shutdown.');
        },
      };
      worker = superviseRuntime(directory, options);
      await waitFor(
        async () => (await runtimeLeaseOwner(directory, 'supervisor')) !== undefined,
        'Supervisor lease was not acquired.',
      );
      await assert.rejects(superviseRuntime(directory, options), /already owns/);
      await waitFor(async () => {
        const pids = await readFile(join(directory, 'child-pids'), 'utf8').catch(() => '');
        return pids.trim().split('\n').filter(Boolean).length >= 2;
      }, 'Unresponsive owned backend was not replaced.');
      const [firstPid] = (await readFile(join(directory, 'child-pids'), 'utf8'))
        .trim()
        .split('\n')
        .map(Number);
      assert.throws(() => process.kill(firstPid, 0));
      assert.match(
        await readFile(join(directory, 'logs', 'supervisor.jsonl'), 'utf8'),
        /owned_backend_unhealthy/,
      );
      controller.abort();
      await worker;
      worker = undefined;
      assert.equal(await runtimeLeaseOwner(directory, 'supervisor'), undefined);
    } finally {
      controller.abort();
      if (worker) await worker;
      await rm(directory, { recursive: true });
    }
  },
);

test(
  'supervisor and startup preserve a foreign port owner without opening the database',
  { timeout: 30_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-foreign-port-'));
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ service: 'wid', instanceId: instanceId(directory) + 'different' }));
    });
    const controller = new AbortController();
    let worker: Promise<void> | undefined;
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as { port: number }).port;
    try {
      await new SettingsStore(directory).update((config) => ({ ...config, port }));
      await assert.rejects(ensureServer(directory, { autostart: false }), /Another application/);
      await assert.rejects(stopServer(directory), /another instance/);
      worker = supervise(directory, {
        cliPath: 'must-not-run.js',
        signal: controller.signal,
        pollIntervalMs: 100,
      });
      await waitFor(
        () => exists(join(directory, 'logs', 'supervisor.jsonl')),
        'Supervisor did not start.',
      );
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(await exists(join(directory, 'postgres')), false);
      assert.equal(await exists(join(directory, 'service.lock')), false);
      assert.equal(server.listening, true);
      controller.abort();
      await worker;
      worker = undefined;
    } finally {
      controller.abort();
      if (worker) await worker;
      await new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      );
      await rm(directory, { recursive: true });
    }
  },
);
