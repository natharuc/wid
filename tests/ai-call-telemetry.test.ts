import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { parse as parseToml } from 'smol-toml';
import { parse } from 'jsonc-parser';
import {
  AiCallTelemetry,
  callTelemetryState,
  type CallTelemetryState,
} from '../src/application/ai-call-telemetry.js';
import { aiCallTelemetryRouter } from '../src/interface/ai-call-telemetry-http.js';
import {
  telemetryKey,
  telemetryKeyHeader,
} from '../src/infrastructure/ai-call-telemetry-access.js';
import {
  configureAgentTelemetry,
  configuredAgentTelemetryApplications,
} from '../src/infrastructure/agent-telemetry-configuration.js';

const clock = new Date('2026-12-09T03:15:00Z');
const zone = 'America/Sao_Paulo';
const nanos = (iso: string) => (BigInt(Date.parse(iso)) * 1_000_000n).toString();
const at = (time: string) => `2026-12-09T${time}Z`;
const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });

function counters(metrics: unknown[], scope = 'codex') {
  return {
    resourceMetrics: [
      {
        resource: { attributes: [attribute('session.id', 'synthetic-private-session')] },
        scopeMetrics: [{ scope: { name: scope }, metrics }],
      },
    ],
  };
}

function codex(name: string, count: string, start = at('02:57:00'), end = at('02:59:00')) {
  return {
    name,
    sum: {
      aggregationTemporality: 'AGGREGATION_TEMPORALITY_DELTA',
      isMonotonic: true,
      dataPoints: [{ startTimeUnixNano: nanos(start), timeUnixNano: nanos(end), asInt: count }],
    },
  };
}

function gemini(count: string, end: string, name = 'gen_ai.client.operation.duration') {
  return {
    name,
    histogram: {
      aggregationTemporality: 2,
      dataPoints: [
        {
          startTimeUnixNano: nanos(at('03:04:00')),
          timeUnixNano: nanos(at(end)),
          count,
          attributes: [attribute('url.full', 'synthetic-proof-never-stored')],
        },
      ],
    },
  };
}

function fixture(initial: CallTelemetryState = { version: 1, cursors: {}, totals: {} }) {
  let state = initial;
  const telemetry = new AiCallTelemetry(
    {
      async read() {
        return state;
      },
      async save(saved) {
        state = saved;
      },
    },
    () => clock,
  );
  return { telemetry, state: () => state };
}

test('native totals count Codex attempts and reported Gemini operations once across retries and restarts', async () => {
  const { telemetry, state } = fixture();
  const captureStart = Date.parse(at('02:45:00'));
  const sent = counters([
    codex('codex.api_request', '165470'),
    codex('codex.websocket.request', '7'),
    codex('codex.tool.call', '300'),
    codex('codex.websocket.event', '500'),
  ]);
  await Promise.all([
    telemetry.ingest('codex', sent, zone, captureStart),
    telemetry.ingest('codex', sent, zone, captureStart),
  ]);
  await telemetry.ingest(
    'gemini',
    counters([gemini('10', '03:05:00')], 'gemini-cli'),
    zone,
    captureStart,
  );
  const afterRestart = new AiCallTelemetry(
    {
      async read() {
        return state();
      },
      async save(saved) {
        Object.assign(state(), saved);
      },
    },
    () => clock,
  );
  await afterRestart.ingest(
    'gemini',
    counters(
      [gemini('14', '03:06:00'), gemini('800', '03:07:00', 'gemini_cli.api.request.count')],
      'gemini-cli',
    ),
    zone,
    captureStart,
  );
  const yesterdayAndToday = await afterRestart.usage(7, zone);
  assert.deepEqual(
    yesterdayAndToday.map(({ service, day, requests }) => ({ service, day, requests })),
    [
      { service: 'Codex', day: '2026-12-08', requests: '165477' },
      { service: 'Gemini CLI', day: '2026-12-09', requests: '14' },
    ],
  );
  assert.deepEqual(
    (await afterRestart.usage(1, zone)).map(({ requests }) => requests),
    ['14'],
  );
  assert.doesNotMatch(JSON.stringify(state()), /synthetic-private|proof-never-stored/);
});

test('usage alerts use positive observations and bounded request deltas without counting exporter retries', async () => {
  const { telemetry, state } = fixture();
  const captureStart = Date.parse(at('02:00:00'));
  const collect = (...metrics: unknown[]) =>
    telemetry.ingest('codex', counters(metrics), zone, captureStart);
  await collect(codex('codex.api_request', '0'));
  assert.deepEqual(await telemetry.usageAlerts(7, zone), []);
  await collect(codex('codex.api_request', '999', at('02:59:00'), at('03:01:00')));
  const contained = codex('codex.api_request', '99', at('03:01:00'), at('03:03:00'));
  await collect(contained);
  await collect(contained);
  assert.deepEqual(
    (await telemetry.usageAlerts(7, zone)).map(({ kind }) => kind),
    ['first-use'],
  );
  await collect(codex('codex.websocket.request', '2', at('03:03:00'), at('03:05:00')));
  assert.deepEqual(await telemetry.usageAlerts(1, zone), [
    {
      agent: 'codex',
      kind: 'hourly-threshold',
      requests: '101',
      threshold: 100,
      observedAt: at('03:05:00').replace('Z', '.000Z'),
      windowStart: at('03:00:00').replace('Z', '.000Z'),
      windowEnd: at('04:00:00').replace('Z', '.000Z'),
    },
    { agent: 'codex', kind: 'first-use', observedAt: at('03:01:00').replace('Z', '.000Z') },
  ]);
  assert.equal((await telemetry.usage(1, zone))[0]?.requests, '1100');
  assert.doesNotMatch(JSON.stringify(callTelemetryState.parse(state())), /synthetic-private/);
});

test('legacy usage suppresses synthetic first-use alerts and cumulative buckets include only the new delta', async () => {
  const { telemetry } = fixture({
    version: 1,
    cursors: {},
    totals: { '2026-12-08:gemini': { requests: '12', updatedAt: at('02:59:00') } },
  });
  const captureStart = Date.parse(at('03:00:00'));
  const collect = (count: string, end: string) =>
    telemetry.ingest('gemini', counters([gemini(count, end)], 'gemini-cli'), zone, captureStart);
  await collect('60', '03:05:00');
  await collect('99', '03:06:00');
  assert.deepEqual(await telemetry.usageAlerts(7, zone), []);
  await collect('100', '03:07:00');
  const [alert] = await telemetry.usageAlerts(1, zone);
  assert.equal(alert?.kind, 'hourly-threshold');
  if (alert?.kind === 'hourly-threshold') assert.equal(alert.requests, '100');
});

test('deleted counts stay deleted and only later requests are counted', async () => {
  const { telemetry, state } = fixture();
  const captureStart = Date.parse(at('03:00:00'));
  const collect = (count: string, end: string) =>
    telemetry.ingest('gemini', counters([gemini(count, end)], 'gemini-cli'), zone, captureStart);
  await collect('150', '03:05:00');
  assert.equal((await telemetry.usageAlerts(1, zone)).length, 2);
  assert.equal(await telemetry.purge(), 1);
  assert.deepEqual(await telemetry.usage(90, zone), []);
  assert.deepEqual(await telemetry.usageAlerts(7, zone), []);
  // Gemini CLI reports the sum since its start, so its next report holds the deleted requests.
  await collect('153', '03:06:00');
  assert.equal((await telemetry.usage(1, zone))[0].requests, '3');
  assert.deepEqual(await telemetry.usageAlerts(7, zone), []);
  assert.deepEqual(callTelemetryState.parse(state()).firstRequests, { gemini: null });

  const legacy = fixture({
    version: 1,
    cursors: {},
    totals: { '2026-12-08:codex': { requests: '12', updatedAt: at('02:59:00') } },
  });
  await legacy.telemetry.purge();
  await legacy.telemetry.ingest(
    'codex',
    counters([codex('codex.api_request', '1', at('03:01:00'), at('03:02:00'))]),
    zone,
    captureStart,
  );
  assert.deepEqual(await legacy.telemetry.usageAlerts(7, zone), []);
});

test('Codex token histograms use sums and add to existing daily request records', async () => {
  const existing = callTelemetryState.parse({
    version: 1,
    cursors: {},
    totals: { '2026-12-09:codex': { requests: '7', updatedAt: at('03:03:00') } },
  });
  const { telemetry, state } = fixture(existing);
  const points = [
    { type: 'input', sum: 1_200 },
    { type: 'output', sum: 42 },
    { type: 'cached_input', sum: 0 },
    { type: 'total', sum: 1_242 },
    { type: 'reasoning_output', sum: 11 },
  ].map(({ type, sum }) => ({
    startTimeUnixNano: nanos(at('03:04:00')),
    timeUnixNano: nanos(at('03:05:00')),
    count: '3',
    sum,
    attributes: [attribute('token_type', type)],
  }));
  const batch = counters([
    {
      name: 'codex.turn.token_usage',
      histogram: { aggregationTemporality: 1, dataPoints: points },
    },
  ]);
  const captureStart = Date.parse(at('03:00:00'));
  await telemetry.ingest('codex', batch, zone, captureStart);
  await telemetry.ingest('codex', batch, zone, captureStart);
  assert.deepEqual(callTelemetryState.parse(state()).totals['2026-12-09:codex'], {
    requests: '7',
    inputTokens: '1200',
    outputTokens: '42',
    cacheTokens: '0',
    updatedAt: clock.toISOString(),
  });
  const [usage] = await telemetry.usage(1, zone);
  assert.equal(usage.cacheTokens, '0');
  assert.equal(usage.costMinor, null);
  assert.doesNotMatch(JSON.stringify(state()), /token_type|synthetic-private/);
});

test('Gemini token-only reports preserve unknown requests and deduplicate cumulative totals', async () => {
  const { telemetry, state } = fixture();
  const metric = (end: string, count: string) =>
    counters(
      [
        {
          name: 'gemini_cli.token.usage',
          sum: {
            isMonotonic: true,
            aggregationTemporality: 2,
            dataPoints: [
              {
                startTimeUnixNano: nanos(at('03:04:00')),
                timeUnixNano: nanos(at(end)),
                asInt: count,
                attributes: [attribute('model', 'synthetic-model'), attribute('type', 'input')],
              },
              {
                startTimeUnixNano: nanos(at('03:04:00')),
                timeUnixNano: nanos(at(end)),
                asInt: '25',
                attributes: [attribute('model', 'synthetic-model'), attribute('type', 'cache')],
              },
            ],
          },
        },
        {
          name: 'gen_ai.client.token.usage',
          histogram: {
            aggregationTemporality: 2,
            dataPoints: [
              {
                startTimeUnixNano: nanos(at('03:04:00')),
                timeUnixNano: nanos(at(end)),
                count: '2',
                sum: 5_000,
                attributes: [attribute('gen_ai.token.type', 'input')],
              },
            ],
          },
        },
      ],
      'gemini-cli',
    );
  const captureStart = Date.parse(at('03:00:00'));
  await telemetry.ingest('gemini', metric('03:05:00', '9007199254740992'), zone, captureStart);
  const updated = metric('03:06:00', '9007199254740995');
  await telemetry.ingest('gemini', updated, zone, captureStart);
  await telemetry.ingest('gemini', updated, zone, captureStart);
  const [usage] = await telemetry.usage(1, zone);
  assert.equal(usage.requests, null);
  assert.equal(usage.inputTokens, '9007199254740995');
  assert.equal(usage.outputTokens, null);
  assert.equal(usage.cacheTokens, '25');
  assert.doesNotMatch(JSON.stringify(state()), /synthetic-model|synthetic-private/);
});

test('resuming ignores accumulated requests from the paused interval', async () => {
  const { telemetry } = fixture();
  await telemetry.ingest(
    'gemini',
    counters([gemini('5', '03:05:00')]),
    zone,
    Date.parse(at('03:00:00')),
  );
  await telemetry.ingest(
    'gemini',
    counters([gemini('50', '03:10:00')]),
    zone,
    Date.parse(at('03:09:00')),
  );
  await telemetry.ingest(
    'gemini',
    counters([gemini('52', '03:11:00')]),
    zone,
    Date.parse(at('03:09:00')),
  );
  assert.equal((await telemetry.usage(1, zone))[0].requests, '7');
});

test('local telemetry authenticates before JSON, rejects logs and traces, and skips paused collection', async (t) => {
  const { telemetry } = fixture();
  const ownerKey = 'test-only-owner-key';
  let recording = false;
  const app = express().use(
    '/telemetry',
    aiCallTelemetryRouter({
      telemetry,
      key: async () => ownerKey,
      timezone: async () => zone,
      capturePermission: async () => ({ recording, sinceMs: Date.parse(at('02:45:00')) }),
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture endpoint.');
  const send = (path: string, body: string, token = telemetryKey(ownerKey, 'codex')) =>
    fetch(`http://127.0.0.1:${address.port}/telemetry/codex/v1/${path}`, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json', [telemetryKeyHeader]: token },
    });
  assert.equal((await send('metrics', '{', telemetryKey(ownerKey, 'gemini'))).status, 401);
  assert.equal((await send('logs', '{')).status, 404);
  assert.equal((await send('traces', '{')).status, 404);
  assert.equal((await send('metrics', '{')).status, 200);
  recording = true;
  assert.equal((await send('metrics', '{')).status, 400);
  const body = JSON.stringify(
    counters([codex('codex.api_request', '2', at('03:01:00'), at('03:02:00'))]),
  );
  assert.equal((await send('metrics', body)).status, 200);
  assert.equal((await telemetry.usage(1, zone))[0].requests, '2');
});

test('agent configuration is automatic, local and preserves existing exporters and comments', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'wid-call-agent-fixture-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.codex'));
  await mkdir(join(home, '.gemini'));
  const codexPath = join(home, '.codex', 'config.toml');
  const geminiPath = join(home, '.gemini', 'settings.json');
  await writeFile(codexPath, '[otel] # user section\nexporter = "none"\n');
  await writeFile(geminiPath, '{\n  // User settings\n  "theme": "dark"\n}\n');
  const options = {
    agents: [
      { id: 'codex', detected: true },
      { id: 'gemini', detected: true },
    ],
    port: 4321,
    localOwnerKey: 'fixture-only-local-key',
    home,
  };
  await configureAgentTelemetry(options);
  const codexSettings = await readFile(codexPath, 'utf8');
  const geminiSettings = await readFile(geminiPath, 'utf8');
  assert.match(codexSettings, /# user section/);
  assert.equal((parseToml(codexSettings).otel as Record<string, unknown>).exporter, 'none');
  assert.match(codexSettings, /127\.0\.0\.1:4321\/api\/local-ai-telemetry\/codex\/v1\/metrics/);
  assert.match(geminiSettings, /\/\/ User settings/);
  assert.equal(parse(geminiSettings).telemetry.logPrompts, false);
  assert.equal(parse(geminiSettings).telemetry.target, 'local');
  assert.doesNotMatch(codexSettings + geminiSettings, /fixture-only-local-key/);
  assert.deepEqual(
    await configuredAgentTelemetryApplications(options.port, options.localOwnerKey, home),
    ['codex', 'gemini-cli'],
  );
  assert.deepEqual(
    await configuredAgentTelemetryApplications(options.port, 'another-installation', home),
    [],
  );
  assert.deepEqual(await configureAgentTelemetry(options), []);
  const userExporter = '[otel]\nmetrics_exporter = "none"\n';
  const geminiOptOut = '{"telemetry":{"enabled":false}}\n';
  await writeFile(codexPath, userExporter);
  await writeFile(geminiPath, geminiOptOut);
  assert.deepEqual(await configureAgentTelemetry(options), []);
  assert.equal(await readFile(codexPath, 'utf8'), userExporter);
  assert.equal(await readFile(geminiPath, 'utf8'), geminiOptOut);
  assert.deepEqual(
    await configuredAgentTelemetryApplications(options.port, options.localOwnerKey, home),
    [],
  );
});
