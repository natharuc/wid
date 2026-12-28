import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { JournalKey } from '../src/infrastructure/journal-key.js';
import { NetworkFiles } from '../src/infrastructure/network-files.js';
import { defaultNetworkSettings } from '../src/domain/network-snapshot.js';
import { instanceId, setDesiredState } from '../src/runtime.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let build: string;
const backendDirectories = new Set<string>();

before(async () => {
  build = await mkdtemp(join(root, 'node_modules', '.wid-stdio-test-'));
  await promisify(execFile)(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '-p',
      join(root, 'tsconfig.server.json'),
      '--outDir',
      build,
      '--declaration',
      'false',
    ],
    { cwd: root, windowsHide: true, timeout: 60_000 },
  );
  await writeFile(join(build, 'package.json'), JSON.stringify({ type: 'module' }));
});

after(async () => {
  if (backendDirectories.size)
    throw new Error(`Temporary backends remain; preserving their CLI build at ${build}.`);
  if (build) await rm(build, { recursive: true });
});

async function unusedPort() {
  const server = createNetServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  return port;
}

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(message);
}

async function backendRunning(url: string, directory?: string) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(400) });
    const health = (await response.json()) as { service?: string; instanceId?: string };
    return (
      response.ok &&
      health.service === 'wid' &&
      (!directory || health.instanceId === instanceId(directory))
    );
  } catch {
    return false;
  }
}

async function stopBackend(url: string, directory: string) {
  await waitFor(async () => {
    if (await backendRunning(url, directory)) {
      await fetch(`${url}/api/shutdown`, {
        method: 'POST',
        headers: {
          'X-WID-Client': 'wid',
          Authorization: `Bearer ${await new JournalKey(directory).provision()}`,
        },
      }).catch(() => {});
      return false;
    }
    return !(await exists(join(directory, 'service.lock')));
  }, `Temporary backend did not stop; preserving ${directory}.`);
}

function isolatedRecoveryArgs(directory: string) {
  const stdioModule = pathToFileURL(join(build, 'interface/stdio.js')).href;
  const runtimeModule = pathToFileURL(join(build, 'runtime.js')).href;
  // The real bridge still launches the backend; only the OS scheduler is outside this fixture.
  const entryPoint = `
    import { runStdio } from ${JSON.stringify(stdioModule)};
    import { ensureServer } from ${JSON.stringify(runtimeModule)};
    await runStdio(process.argv[1], 'codex', (directory) =>
      ensureServer(directory, { autostart: false }));
  `;
  return ['--input-type=module', '-e', entryPoint, '--', directory];
}

// The backend updates the entries of WID in the agents that are on, so it gets a home of its own.
function isolatedEnvironment(directory: string) {
  const home = join(directory, 'home');
  return {
    ...getDefaultEnvironment(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
  };
}

async function connect(
  directory: string,
  args = [join(build, 'cli.js'), 'mcp', '--agent', 'codex', '--data-dir', directory],
  command = process.execPath,
) {
  const client = new Client({ name: 'wid-recovery-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command,
    args,
    env: isolatedEnvironment(directory),
    stderr: 'pipe',
  });
  let errors = '';
  transport.stderr?.on('data', (chunk) => {
    errors += String(chunk);
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw new Error(`Temporary MCP bridge did not connect: ${errors}`, { cause: error });
  }
  return { client, transport };
}

function textOf(result: unknown) {
  return (result as { content: { text: string }[] }).content[0].text;
}

function decode<T>(result: unknown): T {
  assert.notEqual((result as { isError?: boolean }).isError, true, textOf(result));
  return JSON.parse(textOf(result)) as T;
}

async function session() {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-recovery-'));
  const port = await unusedPort();
  const settings = new SettingsStore(directory);
  await settings.update((config) => ({
    ...config,
    port,
    agents: { ...config.agents, codex: true },
  }));
  const url = `http://127.0.0.1:${port}`;
  backendDirectories.add(directory);
  let connected: Awaited<ReturnType<typeof connect>>;
  try {
    if (process.platform === 'win32') {
      const network = new NetworkFiles(directory);
      await network.provisionAccessKey();
      await network.saveSettings(defaultNetworkSettings);
    }
    connected = await connect(directory, isolatedRecoveryArgs(directory));
  } catch (error) {
    await stopBackend(url, directory);
    await rm(directory, { recursive: true });
    backendDirectories.delete(directory);
    throw error;
  }
  const { client, transport } = connected;
  return {
    directory,
    url,
    client,
    transport,
    close: async () => {
      await client.close();
      await stopBackend(url, directory);
      await rm(directory, { recursive: true });
      backendDirectories.delete(directory);
    },
  };
}

test('one stdio bridge recovers a stopped backend with concurrent requests and idempotent writes', async () => {
  const current = await session();
  const { client, transport, url, directory } = current;
  try {
    const created = decode<{ task: { id: number }; event: { id: number } }>(
      await client.callTool({
        name: 'wid_create_task',
        arguments: {
          title: 'Recover the same conversation',
          context: 'Recovery QA',
          idempotencyKey: 'recovery:create',
        },
      }),
    );
    const bridgePid = transport.pid;
    await stopBackend(url, directory);
    const update = {
      name: 'wid_record_event',
      arguments: {
        taskId: created.task.id,
        kind: 'progressed',
        note: 'Checkpoint after recovering the temporary backend.',
        idempotencyKey: 'recovery:checkpoint',
      },
    };
    const [contexts, tasks, first, duplicate] = await Promise.all([
      client.callTool({ name: 'wid_list_contexts', arguments: {} }),
      client.callTool({ name: 'wid_list_tasks', arguments: { context: 'Recovery QA' } }),
      client.callTool(update),
      client.callTool(update),
    ]);
    assert.ok(
      decode<{ name: string }[]>(contexts).some((context) => context.name === 'Recovery QA'),
    );
    assert.equal(decode<{ tasks: { id: number }[] }>(tasks).tasks[0].id, created.task.id);
    const firstEvent = decode<{ event: { id: number } }>(first).event;
    assert.equal(decode<{ event: { id: number } }>(duplicate).event.id, firstEvent.id);
    const stored = decode<{ records: number; events: { id: number }[] }>(
      await client.callTool({ name: 'wid_get_task', arguments: { taskId: created.task.id } }),
    );
    assert.equal(stored.records, 2);
    assert.deepEqual(
      stored.events.map((event) => event.id),
      [firstEvent.id, created.event.id],
    );
    const found = decode<{ total: number; matches: { eventId: number }[] }>(
      await client.callTool({
        name: 'wid_search_history',
        arguments: { query: 'temporary backend', context: 'recovery qa' },
      }),
    );
    assert.deepEqual(
      found.matches.map((match) => match.eventId),
      [firstEvent.id],
    );
    assert.equal(transport.pid, bridgePid);
  } finally {
    await current.close();
  }
});

test('stdio recovery respects an explicit stop and resumes only after desired state is running', async () => {
  const current = await session();
  try {
    const { client, directory, url, transport } = current;
    const bridgePid = transport.pid;
    await setDesiredState(directory, 'stopped');
    await stopBackend(url, directory);
    const stopped = await client.callTool({ name: 'wid_list_contexts', arguments: {} });
    assert.equal(stopped.isError, true);
    assert.match(textOf(stopped), /stopped explicitly/i);
    assert.equal(await backendRunning(url, directory), false);
    assert.equal(await exists(join(directory, 'service.lock')), false);
    await setDesiredState(directory, 'running');
    assert.deepEqual(
      decode(await client.callTool({ name: 'wid_list_contexts', arguments: {} })),
      [],
    );
    assert.equal(transport.pid, bridgePid);
  } finally {
    await current.close();
  }
});

test('a stop ends the wait of an agent for a message, and the next call continues', async () => {
  const current = await session();
  try {
    const { client, directory, url } = current;
    const { task } = decode<{ task: { id: number } }>(
      await client.callTool({
        name: 'wid_create_task',
        arguments: { title: 'Wait for another agent', idempotencyKey: 'wait:create' },
      }),
    );
    const waiting = client.callTool({
      name: 'wid_read_messages',
      arguments: { taskId: task.id, waitSeconds: 50 },
    });
    await new Promise((done) => setTimeout(done, 500));
    await stopBackend(url, directory);
    assert.deepEqual(decode<{ messages: unknown[] }>(await waiting).messages, []);
    const sent = decode<{ sent: number; last: number }>(
      await client.callTool({
        name: 'wid_send_message',
        arguments: {
          taskId: task.id,
          text: 'Still here after the restart.',
          waitSeconds: 1,
          idempotencyKey: 'wait:message',
        },
      }),
    );
    assert.deepEqual([sent.sent, sent.last], [1, 1]);
  } finally {
    await current.close();
  }
});

test('HTTP application failures are reported once without transport recovery retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-http-errors-'));
  const port = await unusedPort();
  await new SettingsStore(directory).update((config) => ({ ...config, port }));
  let requests = 0;
  let status = 400;
  const server = createHttpServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/health') {
      response.end(JSON.stringify({ service: 'wid', instanceId: instanceId(directory) }));
      return;
    }
    requests++;
    response.statusCode = status;
    response.end(JSON.stringify({ error: 'Fixture rejected the application request.' }));
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  let client: Client | undefined;
  try {
    client = (await connect(directory)).client;
    for (status of [400, 503]) {
      const before = requests;
      const result = await client.callTool({ name: 'wid_list_contexts', arguments: {} });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /Fixture rejected/);
      assert.equal(requests, before + 1);
    }
  } finally {
    await client?.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true });
  }
});

test('a lost mutation response keeps the exact payload and transport retries are bounded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-lost-response-'));
  const port = await unusedPort();
  await new SettingsStore(directory).update((config) => ({ ...config, port }));
  const received: string[] = [];
  let failAll = false;
  const server = createHttpServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/health') {
      response.end(JSON.stringify({ service: 'wid', instanceId: instanceId(directory) }));
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      received.push(body);
      if (received.length === 1 || failAll) {
        response.destroy();
        return;
      }
      response.end(JSON.stringify({ receivedKey: JSON.parse(body).input.idempotencyKey }));
    });
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  let client: Client | undefined;
  const input = {
    taskId: '11111111-1111-4111-8111-111111111111',
    kind: 'progressed',
    note: 'A checkpoint with an immutable retry identity.',
    idempotencyKey: 'recovery:lost-response',
    sessionId: 'recovery:conversation',
  };
  try {
    client = (await connect(directory)).client;
    const result = decode<{ receivedKey: string }>(
      await client.callTool({ name: 'wid_record_event', arguments: input }),
    );
    assert.equal(result.receivedKey, input.idempotencyKey);
    assert.equal(received.length, 2);
    assert.equal(received[0], received[1]);
    assert.equal(JSON.parse(received[0]).source.sessionId, input.sessionId);
    failAll = true;
    const failed = await client.callTool({
      name: 'wid_record_event',
      arguments: { ...input, idempotencyKey: 'recovery:still-unavailable' },
    });
    assert.equal(failed.isError, true);
    assert.equal(received.length, 4);
    assert.equal(received[2], received[3]);
  } finally {
    await client?.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true });
  }
});

test('an agent sends nothing to another program that answers in place of the service', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-impostor-'));
  const port = await unusedPort();
  await new SettingsStore(directory).update((config) => ({ ...config, port }));
  const key = new JournalKey(directory);
  await key.provision();
  let trusted = true;
  const received: string[] = [];
  const server = createHttpServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/health') {
      const proof = await key.prove(trusted ? String(request.headers['x-wid-challenge']) : 'old');
      response.end(JSON.stringify({ service: 'wid', instanceId: instanceId(directory), proof }));
      return;
    }
    received.push(`${request.url} ${request.headers.authorization}`);
    response.end('[]');
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  let client: Client | undefined;
  try {
    client = (await connect(directory)).client;
    assert.deepEqual(
      decode(await client.callTool({ name: 'wid_list_contexts', arguments: {} })),
      [],
    );
    assert.deepEqual(received, [`/api/agent/codex/contexts Bearer ${await key.read()}`]);
    // Another program takes the port while the agent session stays open.
    trusted = false;
    const refused = await client.callTool({ name: 'wid_list_contexts', arguments: {} });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /Another application/);
    await assert.rejects(connect(directory), /Another application/);
    assert.equal(received.length, 1);
  } finally {
    await client?.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await rm(directory, { recursive: true });
  }
});

test(
  'an open conversation waits for the Windows service while an update replaces its files',
  { skip: process.platform !== 'win32' && 'The service and its installer exist only on Windows.' },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-update-'));
    const port = await unusedPort();
    await new SettingsStore(directory).update((config) => ({ ...config, port }));
    // The layout of the installer: the runtime folder marks a WID that runs as a service.
    const runtime = join(directory, 'installation', 'runtime');
    const program = join(runtime, 'node.exe');
    const marker = join(runtime, 'Wid.WindowsRuntime.exe');
    await mkdir(runtime, { recursive: true });
    await copyFile(process.execPath, program);
    await writeFile(marker, '');
    const startService = async () => {
      const server = createHttpServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          request.url === '/health'
            ? JSON.stringify({ service: 'wid', instanceId: instanceId(directory) })
            : '[]',
        );
      });
      await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
      return () =>
        new Promise<void>((done) => {
          server.close(() => done());
          server.closeAllConnections();
        });
    };
    let stopService = await startService();
    let client: Client | undefined;
    try {
      const args = [join(build, 'cli.js'), 'mcp', '--agent', 'codex', '--data-dir', directory];
      const connected = await connect(directory, args, program);
      client = connected.client;
      const { pid } = connected.transport;
      const contexts = () =>
        connected.client.callTool({ name: 'wid_list_contexts', arguments: {} });
      assert.deepEqual(decode(await contexts()), []);

      // Windows Installer moves the program that is in use and puts the new files in its place.
      await stopService();
      await rename(program, join(directory, 'replaced.exe'));
      await rm(marker);
      await copyFile(process.execPath, program);
      const during = contexts();
      await new Promise((done) => setTimeout(done, 3000));
      assert.equal(await backendRunning(`http://127.0.0.1:${port}`), false);
      assert.equal(await exists(join(directory, 'logs')), false, 'It must not start a server.');
      await writeFile(marker, '');
      stopService = await startService();
      assert.deepEqual(decode(await during), []);
      assert.deepEqual(decode(await contexts()), []);
      assert.equal(connected.transport.pid, pid);
    } finally {
      await client?.close();
      await stopService();
      await stopBackend(`http://127.0.0.1:${port}`, directory);
      await rm(directory, { recursive: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);
