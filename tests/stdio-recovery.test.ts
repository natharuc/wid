import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, copyFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createNetServer } from 'node:net';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { text } from 'node:stream/consumers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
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

interface Call {
  id: number;
  method: string;
  params: { name: string; arguments: Record<string, unknown> };
}
interface Exchange {
  request: IncomingMessage;
  response: ServerResponse;
  body: string;
}
const says = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

// Stands for the installed service. A test that gives no result has answered by itself.
async function fakeService(
  directory: string,
  port: number,
  answer: (call: Call, exchange: Exchange) => unknown,
  prove?: (challenge: string) => Promise<string>,
) {
  const server = createHttpServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url === '/health') {
      const proof = await prove?.(String(request.headers['x-wid-challenge']));
      response.end(JSON.stringify({ service: 'wid', instanceId: instanceId(directory), proof }));
      return;
    }
    const body = await text(request);
    const call = JSON.parse(body) as Call;
    const result = answer(call, { request, response, body });
    if (result) response.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result }));
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  return () =>
    new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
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
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changes++);
  try {
    // The service still starts, so this list comes from the program itself.
    assert.ok((await client.listTools()).tools.some(({ name }) => name === 'wid_create_task'));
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
    assert.equal(changes, 0, 'The service has the same tools.');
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
  const stopService = await fakeService(directory, port, (_call, { response }) => {
    requests++;
    response.statusCode = status;
    response.end(JSON.stringify({ error: 'Fixture rejected the application request.' }));
  });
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
    await stopService();
    await rm(directory, { recursive: true });
  }
});

test('a lost mutation response keeps the exact payload and transport retries are bounded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-lost-response-'));
  const port = await unusedPort();
  await new SettingsStore(directory).update((config) => ({ ...config, port }));
  const received: string[] = [];
  let failAll = false;
  const stopService = await fakeService(directory, port, (call, { response, body }) => {
    received.push(body);
    if (received.length === 1 || failAll) return void response.destroy();
    return says({ receivedKey: call.params.arguments.idempotencyKey });
  });
  let client: Client | undefined;
  const input = {
    taskId: 12,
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
    assert.deepEqual(JSON.parse(received[0]).params, {
      name: 'wid_record_event',
      arguments: input,
    });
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
    await stopService();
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
  const stopService = await fakeService(
    directory,
    port,
    (_call, { request }) => {
      received.push(`${request.url} ${request.headers.authorization}`);
      return says([]);
    },
    (challenge) => key.prove(trusted ? challenge : 'old'),
  );
  const clients: Client[] = [];
  const open = async () => {
    const { client } = await connect(directory);
    clients.push(client);
    return client;
  };
  const contexts = (client: Client) =>
    client.callTool({ name: 'wid_list_contexts', arguments: {} });
  try {
    const client = await open();
    assert.deepEqual(decode(await contexts(client)), []);
    assert.deepEqual(received, [`/mcp/codex Bearer ${await key.read()}`]);
    // Another program takes the port while the agent session stays open.
    trusted = false;
    const later = await open();
    assert.ok((await later.listTools()).tools.some(({ name }) => name === 'wid_list_contexts'));
    for (const refused of [await contexts(client), await contexts(later)]) {
      assert.equal(refused.isError, true);
      assert.match(textOf(refused), /Another application/);
    }
    assert.equal(received.length, 1);
  } finally {
    for (const client of clients) await client.close();
    await stopService();
    await rm(directory, { recursive: true });
  }
});

test(
  'an agent proves WID again before it sends the network owner key',
  { skip: process.platform !== 'win32' && 'The network files need Windows.' },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-owner-key-'));
    const port = await unusedPort();
    await new SettingsStore(directory).update((config) => ({ ...config, port }));
    const key = new JournalKey(directory);
    await key.provision();
    await new NetworkFiles(directory).provisionAccessKey();
    let trusted = true;
    const received: unknown[] = [];
    const stopService = await fakeService(
      directory,
      port,
      (_call, { request }) => {
        received.push(request.headers.authorization);
        // Another program takes the port after the first answer.
        trusted = false;
        return { tools: [] };
      },
      (challenge) => key.prove(trusted ? challenge : 'old'),
    );
    let client: Client | undefined;
    try {
      client = (await connect(directory)).client;
      await client.listTools();
      assert.deepEqual(received, [`Bearer ${await key.read()}`]);
    } finally {
      await client?.close();
      await stopService();
      await rm(directory, { recursive: true });
    }
  },
);

test('a conversation that opens while an update replaces the files of WID starts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-mixed-files-'));
  const program = join(root, 'node_modules', `.wid-stdio-mixed-${process.pid}`);
  const replaced = join(program, 'interface', 'mcp.js');
  await cp(build, program, { recursive: true });
  const complete = join(directory, 'mcp.js');
  await copyFile(replaced, complete);
  const start = () =>
    connect(directory, [
      join(program, 'cli.js'),
      'mcp',
      '--agent',
      'codex',
      '--data-dir',
      directory,
    ]);
  const clients: Client[] = [];
  try {
    const port = await unusedPort();
    await new SettingsStore(directory).update((config) => ({ ...config, port }));
    // The files are what matters here, so nothing starts a server.
    await setDesiredState(directory, 'stopped');
    // The file of the earlier version, a file that is not complete, and none at all.
    for (const content of ['export const makeMcp = 1;', 'export const', undefined]) {
      if (content === undefined) await rm(replaced);
      else await writeFile(replaced, content);
      const opening = start();
      await new Promise((done) => setTimeout(done, 700));
      await copyFile(complete, replaced);
      const { client } = await opening;
      clients.push(client);
      const { tools } = await client.listTools();
      assert.ok(tools.some(({ name }) => name === 'wid_record_event'));
    }
  } finally {
    for (const client of clients) await client.close();
    await rm(program, { recursive: true, maxRetries: 10, retryDelay: 200 });
    await rm(directory, { recursive: true });
  }
});

test('an open conversation gets the tools and the rules of the version that an update installs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-stdio-later-version-'));
  const port = await unusedPort();
  await new SettingsStore(directory).update((config) => ({ ...config, port }));
  const tool = (name: string, properties = {}) => ({
    name,
    inputSchema: { type: 'object', properties },
  });
  const versions = {
    '1.0.0': [tool('wid_get_task', { taskId: { type: 'string' } })],
    '2.0.0': [tool('wid_get_task', { taskId: { type: 'integer' } }), tool('wid_plan_week')],
    // Nothing changes for the agents.
    '3.0.0': [tool('wid_get_task', { taskId: { type: 'integer' } }), tool('wid_plan_week')],
  };
  let version: keyof typeof versions = '1.0.0';
  let lists = 0;
  let listsFail = false;
  const stopService = await fakeService(directory, port, (call, { response }) => {
    response.setHeader('X-WID-Version', version);
    if (call.method === 'tools/call') return says({ version, received: call.params });
    lists++;
    return listsFail ? void response.destroy() : { tools: versions[version] };
  });
  let client: Client | undefined;
  try {
    const connected = await connect(directory);
    client = connected.client;
    const { pid } = connected.transport;
    let changes = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void changes++);
    const names = async () =>
      (await connected.client.listTools()).tools
        .map(({ name }) => name)
        .filter((name) => name !== 'wid_check_local_prompt');
    const call = async (name: string, input: Record<string, unknown>) =>
      decode(await connected.client.callTool({ name, arguments: input }));
    assert.deepEqual(await names(), ['wid_get_task']);
    await call('wid_get_task', { taskId: 'a' });
    assert.equal(changes, 0);

    version = '2.0.0';
    listsFail = true;
    const before = lists;
    // This version refuses such an input. The installed one decides.
    const request = { name: 'wid_get_task', arguments: { taskId: 7, later: { input: true } } };
    assert.deepEqual(await call(request.name, request.arguments), { version, received: request });
    await waitFor(async () => lists > before, 'The program did not look for new tools.');
    listsFail = false;
    assert.equal(changes, 0);
    // The next call looks for them again.
    await call('wid_get_task', { taskId: 7 });
    await waitFor(async () => changes === 1, 'The agent did not hear about the new tools.');
    assert.deepEqual(await names(), ['wid_get_task', 'wid_plan_week']);
    assert.deepEqual(await call('wid_plan_week', {}), {
      version,
      received: { name: 'wid_plan_week', arguments: {} },
    });

    version = '3.0.0';
    await call('wid_plan_week', {});
    await call('wid_plan_week', {});
    assert.equal(changes, 1);
    assert.equal(connected.transport.pid, pid);
  } finally {
    await client?.close();
    await stopService();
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
    // The layout of the installer. These programs mark a WID that runs as a service.
    const runtime = join(directory, 'installation', 'runtime');
    const program = join(runtime, 'node.exe');
    const marker = join(runtime, 'Wid.WindowsRuntime.exe');
    await mkdir(runtime, { recursive: true });
    await copyFile(process.execPath, program);
    await writeFile(marker, '');
    await writeFile(join(runtime, '..', 'Wid.Service.exe'), '');
    const startService = () => fakeService(directory, port, () => says([]));
    let stopService = await startService();
    const clients: Client[] = [];
    const open = async () => {
      const args = [join(build, 'cli.js'), 'mcp', '--agent', 'codex', '--data-dir', directory];
      const connected = await connect(directory, args, program);
      clients.push(connected.client);
      return {
        ...connected,
        contexts: () => connected.client.callTool({ name: 'wid_list_contexts', arguments: {} }),
      };
    };
    try {
      const { transport, contexts } = await open();
      const { pid } = transport;
      assert.deepEqual(decode(await contexts()), []);

      // Windows Installer moves the program that is in use and puts the new files in its place.
      await stopService();
      await rename(program, join(directory, 'replaced.exe'));
      await rm(marker);
      await copyFile(process.execPath, program);
      const during = [contexts()];
      // An agent gives a server only a few seconds to start, so this one cannot wait to do it.
      const opened = await open();
      const { tools } = await opened.client.listTools();
      assert.ok(tools.some(({ name }) => name === 'wid_record_event'));
      during.push(opened.contexts());
      await new Promise((done) => setTimeout(done, 3000));
      assert.equal(await backendRunning(`http://127.0.0.1:${port}`), false);
      assert.equal(await exists(join(directory, 'logs')), false, 'It must not start a server.');
      await writeFile(marker, '');
      stopService = await startService();
      for (const answer of await Promise.all(during)) assert.deepEqual(decode(answer), []);
      assert.deepEqual(decode(await contexts()), []);
      assert.equal(transport.pid, pid);
    } finally {
      for (const client of clients) await client.close();
      await stopService();
      await stopBackend(`http://127.0.0.1:${port}`, directory);
      await rm(directory, { recursive: true, maxRetries: 10, retryDelay: 200 });
    }
  },
);
