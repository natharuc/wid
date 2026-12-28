import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve, win32 } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { NetworkFinding } from '../src/domain/network-risk.js';
import type { NetworkSnapshot } from '../src/domain/network-snapshot.js';
import { JournalKey } from '../src/infrastructure/journal-key.js';
import { NetworkFiles } from '../src/infrastructure/network-files.js';
import { PrivateNetworkDirectory } from '../src/infrastructure/private-network-directory.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { makeMcp } from '../src/interface/mcp.js';
import type { WorkGateway } from '../src/interface/views.js';
import { NetworkMcpAccess, networkMcpAggregate } from '../src/interface/network-mcp.js';
import { NetworkBrowserSessions } from '../src/interface/network-browser-sessions.js';
import { createApp } from '../src/interface/http.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import type { NetworkSnapshots } from '../src/application/network-snapshots.js';
import type { TaskMessages } from '../src/application/task-messages.js';
import type { WorkService } from '../src/application/work-service.js';
import { instanceId } from '../src/runtime.js';

const timezone = 'America/Sao_Paulo';
const work: WorkGateway = {
  create: async () => ({}),
  record: async () => ({}),
  tasks: async () => ({ total: 0, tasks: [] }),
  task: async () => ({}),
  search: async () => ({ total: 0, matches: [] }),
  day: async () => ({}),
  month: async () => ({}),
  contexts: async () => [],
  usage: async () => ({}),
  sendMessage: async () => ({}),
  readMessages: async () => ({}),
};
const networkTools = ['wid_ai_usage_report', 'wid_network_summary', 'wid_security_summary'];
const emptyNetworkReport = () => networkMcpAggregate('network', 1, { snapshots: [], timezone });

function socketFixture(observedAt = new Date().toISOString()): NetworkSnapshot {
  return {
    id: randomUUID(),
    version: 1,
    source: 'windows-socket-snapshot',
    observedAt,
    recordedAt: observedAt,
    rows: [
      {
        application: 'codex',
        protocol: 'tcp',
        localAddress: '127.0.0.1',
        localPort: 32345,
        remoteAddress: '203.0.113.22',
        remotePort: 443,
      },
      {
        application: 'private-app',
        protocol: 'udp',
        localAddress: '::1',
        localPort: 32346,
        remoteAddress: null,
        remotePort: null,
      },
    ],
    truncated: true,
    attributionSkipped: 2,
  };
}

test('agent aggregate reports expose fixed counts and null unknowns only', async () => {
  const current = socketFixture();
  const old = socketFixture('2020-12-07T17:00:00.000Z');
  const finding: NetworkFinding = {
    id: randomUUID(),
    ruleId: 'approval-review',
    ruleVersion: 1,
    policyRevision: 0,
    snapshotId: current.id,
    application: 'private-app',
    service: 'Private service',
    decision: 'review',
    severity: 'low',
    confidence: 'low',
    status: 'open',
    observedAt: current.observedAt,
    recordedAt: current.observedAt,
    source: 'windows-socket-snapshot',
    reason: 'Synthetic issue.',
    coverage: { truncated: false, attributionSkipped: 0 },
    events: [],
  };
  const fixture = {
    snapshots: [current, old],
    timezone,
    findings: [finding, { ...finding, observedAt: old.observedAt }],
  };
  const common = {
    days: 30,
    coverage: 'partial',
    snapshots: 1,
    truncatedSnapshots: 1,
    attributionSkipped: 2,
  };
  assert.deepEqual(await networkMcpAggregate('network', 30, fixture), {
    kind: 'network',
    ...common,
    tcpObservations: 1,
    udpObservations: 1,
    uploadedBytes: null,
    downloadedBytes: null,
  });
  assert.deepEqual(await networkMcpAggregate('ai', 30, fixture), {
    kind: 'ai',
    ...common,
    identifiedObservations: 1,
    unclassifiedObservations: 1,
    identifiedServiceCount: 1,
    requests: null,
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    cost: null,
  });
  assert.deepEqual(await networkMcpAggregate('security', 30, fixture), {
    kind: 'security',
    ...common,
    findings: 1,
    openFindings: 1,
    confirmedExposures: null,
  });
  const unknown = await networkMcpAggregate('security', 1, { snapshots: [], timezone });
  assert.equal(unknown.coverage, 'unknown');
  assert.equal(unknown.kind === 'security' && unknown.findings, null);
});

test('MCP hides optional tools without a gateway and rejects unsafe or revoked responses', async () => {
  let reported = 0;
  let revoked = false;
  let unsafe = false;
  const gateway = {
    report: async () => {
      reported++;
      if (revoked) throw new Error('Raw private backend diagnostic.');
      const report = await emptyNetworkReport();
      return unsafe ? { ...report, destination: 'secret.private.test' } : report;
    },
  };
  for (const enabled of [false, true]) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    const server = makeMcp(work, 'codex', enabled ? gateway : undefined);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const tools = (await client.listTools()).tools;
      assert.ok(tools.some(({ name }) => name === 'wid_list_tasks'));
      assert.deepEqual(
        tools
          .map(({ name }) => name)
          .filter((name) => networkTools.includes(name))
          .sort(),
        enabled ? networkTools : [],
      );
      if (!enabled) continue;
      const tool = tools.find(({ name }) => name === 'wid_network_summary')!;
      assert.match(tool.description!, /external service/);
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal((await client.callTool({ name: tool.name, arguments: {} })).isError, undefined);
      unsafe = true;
      const invalid = await client.callTool({ name: tool.name, arguments: { days: 1 } });
      assert.equal(invalid.isError, true);
      assert.doesNotMatch(JSON.stringify(invalid), /secret\.private\.test/);
      revoked = true;
      const denied = await client.callTool({ name: tool.name, arguments: {} });
      assert.equal(denied.isError, true);
      assert.doesNotMatch(JSON.stringify(denied), /Raw private backend diagnostic/);
      const calls = reported;
      assert.equal(
        (await client.callTool({ name: tool.name, arguments: { days: 365 } })).isError,
        true,
      );
      assert.equal(reported, calls);
    } finally {
      await client.close();
      await server.close();
    }
  }
});

async function removeWindowsFixture(directory: string) {
  const executable = win32.join(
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
if ($fixture -ne $expected) { throw 'Unexpected MCP fixture path.' }
Remove-Item -LiteralPath $fixture -Recurse -ErrorAction Stop
if (Test-Path -LiteralPath $fixture) { throw 'MCP fixture cleanup incomplete.' }`;
  await promisify(execFile)(
    executable,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      windowsHide: true,
      timeout: 30_000,
    },
  );
}

test(
  'only the network tools carry the owner key, and a revocation denies a listed tool',
  { skip: process.platform !== 'win32', timeout: 35_000 },
  async () => {
    const directory = await mkdtemp(join(resolve('node_modules'), '.wid-network-mcp-test-'));
    const files = new NetworkFiles(directory);
    const privateDirectory = new PrivateNetworkDirectory(directory);
    const access = new NetworkMcpAccess(privateDirectory);
    const journalKey = new JournalKey(directory);
    const settings = new SettingsStore(directory);
    let enabled = true;
    const app = createApp({
      work: { contexts: async () => [] } as unknown as WorkService,
      messages: {} as TaskMessages,
      settings,
      agents: new AgentManager(settings, '/wid/cli.js', directory),
      webPath: directory,
      instanceId: instanceId(directory),
      access: {
        authorizes: async (header) =>
          (await journalKey.authorizes(header)) || (await files.authorizes(header)),
        prove: (challenge) => journalKey.prove(challenge),
        browserSessions: new NetworkBrowserSessions(async () => false),
      },
      network: {
        network: { list: async () => [] } as unknown as NetworkSnapshots,
        authorizes: (header) => files.authorizes(header),
        timezone: async () => timezone,
        agentAccess: access,
        agentEnabled: async () => enabled,
      },
    });
    const received: { authorization?: string; body: string }[] = [];
    const observed = express().use('/mcp', express.json(), (req, _res, next) => {
      received.push({ authorization: req.get('authorization'), body: JSON.stringify(req.body) });
      next();
    });
    const backend = createServer(observed.use(app));
    // Who asked for a tool, or for the list of them.
    const keysOf = (request: string) =>
      received.filter(({ body }) => body.includes(request)).map((call) => call.authorization);
    const connect = async () => {
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            '--import',
            'tsx',
            'src/cli.ts',
            'mcp',
            '--agent',
            'codex',
            '--data-dir',
            directory,
          ],
          cwd: resolve('.'),
          stderr: 'pipe',
        }),
      );
      return client;
    };
    try {
      backend.listen(0, '127.0.0.1');
      await once(backend, 'listening');
      const port = (backend.address() as AddressInfo).port;
      await settings.update((current) => ({
        ...current,
        port,
        agents: { ...current.agents, codex: true },
      }));
      const ownerless = `Bearer ${await journalKey.provision()}`;
      assert.deepEqual(await access.read(), { version: 1, agents: [] });
      assert.equal(await privateDirectory.exists(), false);
      assert.throws(() => access.set({ agent: 'codex', enabled: true }), /Explicit consent/);
      let client = await connect();
      try {
        assert.equal(
          (await client.listTools()).tools.some(({ name }) => networkTools.includes(name)),
          false,
        );
        assert.equal(await privateDirectory.exists(), false);
        assert.deepEqual(keysOf('tools/list'), [ownerless]);
      } finally {
        await client.close();
      }

      const owner = `Bearer ${await files.provisionAccessKey()}`;
      assert.deepEqual(await access.set({ agent: 'codex', enabled: true, consent: true }), {
        version: 1,
        agents: ['codex'],
      });
      assert.equal(await new NetworkMcpAccess(privateDirectory).grants('claude'), false);
      client = await connect();
      try {
        const listed = (await client.listTools()).tools.map(({ name }) => name);
        assert.deepEqual(listed.filter((name) => networkTools.includes(name)).sort(), networkTools);
        const query = { name: 'wid_network_summary', arguments: {} };
        assert.equal((await client.callTool(query)).isError, undefined);
        const contexts = await client.callTool({ name: 'wid_list_contexts', arguments: {} });
        assert.equal(contexts.isError, undefined);
        enabled = false;
        assert.equal((await client.callTool(query)).isError, true);
        enabled = true;
        await access.set({ agent: 'codex', enabled: false });
        assert.equal((await client.callTool(query)).isError, true);
        assert.deepEqual(keysOf('wid_network_summary'), [owner, owner, owner]);
        // Journal requests carry only the journal key, never the network owner key.
        assert.deepEqual(keysOf('wid_list_contexts'), [ownerless]);
      } finally {
        await client.close();
      }
    } finally {
      if (backend.listening)
        await new Promise<void>((done, reject) =>
          backend.close((error) => (error ? reject(error) : done())),
        );
      await removeWindowsFixture(directory);
    }
  },
);
