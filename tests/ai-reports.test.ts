import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AiReportConflict,
  AiReports,
  reportWindow,
  type AiReportStore,
} from '../src/application/ai-reports.js';
import { classifyApplication, classifyObservedDomain } from '../src/domain/ai-app-catalog.js';
import {
  storedCatalogSchema,
  storedUsageSchema,
  type AiCatalogRule,
  type StoredCatalog,
  type StoredUsageRecord,
  type UsageRecord,
} from '../src/domain/ai-usage.js';
import type { NetworkCollection, NetworkSnapshot } from '../src/domain/network-snapshot.js';
import { destinationKind, summarizeNetwork } from '../src/domain/network-summary.js';

const timezone = 'America/Sao_Paulo';

class InMemoryAiStore implements AiReportStore {
  private catalogJson = JSON.stringify({ version: 1, history: [] });
  private metricsJson = JSON.stringify({ version: 1, records: [] });
  metricsWrites = 0;

  async readCatalog() {
    return storedCatalogSchema.parse(JSON.parse(this.catalogJson));
  }

  async saveCatalog(catalog: StoredCatalog) {
    this.catalogJson = JSON.stringify(storedCatalogSchema.parse(catalog));
  }

  async readMetrics() {
    return storedUsageSchema.parse(JSON.parse(this.metricsJson)).records;
  }

  async saveMetrics(records: StoredUsageRecord[]) {
    this.metricsJson = JSON.stringify(storedUsageSchema.parse({ version: 1, records }));
    this.metricsWrites++;
  }
}

const ownerRule: AiCatalogRule = {
  id: 'owner-codex',
  service: 'Owner Codex Gateway',
  aliases: ['codex.exe'],
  domains: ['agent.example.test'],
  category: 'api-gateway',
};

function usage(id = 'first', overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    day: reportWindow(1, timezone).lastDay,
    service: 'Codex',
    source: 'Synthetic provider report',
    definition: 'Provider daily accounting',
    requests: '0',
    inputTokens: '9223372036854775807',
    outputTokens: null,
    cacheTokens: null,
    costMinor: '0',
    currency: 'BRL',
    ...overrides,
  };
}

function snapshot(observedAt: string, rows: NetworkCollection['rows'], index = 1): NetworkSnapshot {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    version: 1,
    source: 'windows-socket-snapshot',
    observedAt,
    recordedAt: observedAt,
    rows,
    truncated: false,
    attributionSkipped: 0,
  };
}

function tcp(application: string, remoteAddress: string): NetworkCollection['rows'][number] {
  return {
    application,
    protocol: 'tcp',
    localAddress: '127.0.0.1',
    localPort: 40000,
    remoteAddress,
    remotePort: 443,
  };
}

const unknownUdp: NetworkCollection['rows'][number] = {
  application: 'codex',
  protocol: 'udp',
  localAddress: '::1',
  localPort: 41000,
  remoteAddress: null,
  remotePort: null,
};

test('owner catalog updates protect revisions and persist dated history and custom precedence', async () => {
  const store = new InMemoryAiStore();
  const reports = new AiReports(store);
  assert.equal((await reports.catalog()).revision, 0);
  const writes = await Promise.allSettled([
    reports.updateCatalog({ revision: 0, rules: [ownerRule] }),
    reports.updateCatalog({ revision: 0, rules: [] }),
  ]);
  assert.equal(writes[0].status, 'fulfilled');
  assert.equal(writes[1].status, 'rejected');
  assert.ok(writes[1].reason instanceof AiReportConflict);

  const reopened = new AiReports(store);
  assert.deepEqual((await reopened.catalog()).custom, [ownerRule]);
  assert.equal(
    classifyApplication('Codex', await reopened.classificationRules())?.ruleId,
    ownerRule.id,
  );
  assert.equal(
    classifyObservedDomain('x.agent.example.test', await reopened.classificationRules())?.service,
    ownerRule.service,
  );
  assert.throws(() =>
    reopened.updateCatalog({
      revision: 1,
      rules: [ownerRule, { ...ownerRule, id: 'duplicate-alias', aliases: ['Codex'] }],
    }),
  );
  await reopened.updateCatalog({ revision: 1, rules: [] });

  const { history } = await store.readCatalog();
  assert.deepEqual(
    history.map(({ revision, rules }) => ({ revision, rules })),
    [
      { revision: 1, rules: [ownerRule] },
      { revision: 2, rules: [] },
    ],
  );
  assert.ok(history.every(({ recordedAt }) => Number.isFinite(Date.parse(recordedAt))));
  assert.equal(classifyApplication('Codex', await reopened.classificationRules())?.ruleId, 'codex');
});

test('AI evidence uses executable aliases and domain boundaries without matching shared IPs', () => {
  assert.equal(classifyApplication('  CODEX.EXE  ')?.ruleId, 'codex');
  assert.equal(classifyApplication('codex-helper.exe'), null);
  assert.equal(classifyApplication('msedge.exe'), null);
  assert.equal(classifyObservedDomain('CHATGPT.COM.')?.ruleId, 'chatgpt');
  assert.equal(classifyObservedDomain('sub.chatgpt.com')?.confidence, 'medium');
  assert.equal(classifyObservedDomain('api.openai.com')?.ruleId, 'openai-api');
  for (const name of [
    'notchatgpt.com',
    'chatgpt.com.attacker.test',
    '203.0.113.1',
    '::ffff:203.0.113.1',
  ]) {
    assert.equal(classifyObservedDomain(name), null, name);
  }
});

test('usage import requires consent and preserves zero, unknown and signed 64-bit counters', async () => {
  const store = new InMemoryAiStore();
  const reports = new AiReports(store);
  const record = usage();
  assert.throws(() => reports.importUsage({ records: [record] }, timezone));
  assert.throws(() => reports.importUsage({ consent: false, records: [record] }, timezone));
  assert.throws(() =>
    reports.importUsage(
      { consent: true, records: [usage('overflow', { inputTokens: '9223372036854775808' })] },
      timezone,
    ),
  );
  assert.throws(() =>
    reports.importUsage(
      { consent: true, records: [{ ...usage('unsafe-number'), requests: 9_007_199_254_740_992 }] },
      timezone,
    ),
  );
  assert.throws(() =>
    reports.importUsage(
      { consent: true, records: [usage('missing-currency', { currency: null })] },
      timezone,
    ),
  );
  assert.equal(store.metricsWrites, 0);
  assert.deepEqual(await reports.importUsage({ consent: true, records: [record] }, timezone), {
    added: 1,
    duplicates: 0,
  });

  const [saved] = (await new AiReports(store).report([], 1, timezone)).metrics;
  const { recordedAt, ...savedMetrics } = saved;
  assert.ok(Number.isFinite(Date.parse(recordedAt)));
  assert.deepEqual(savedMetrics, record);
});

test('duplicate source identifiers are idempotent and conflicting batches write nothing', async () => {
  const store = new InMemoryAiStore();
  const reports = new AiReports(store);
  const first = usage();
  await reports.importUsage({ consent: true, records: [first] }, timezone);
  assert.deepEqual(
    await reports.importUsage({ consent: true, records: [first, first] }, timezone),
    { added: 0, duplicates: 2 },
  );
  await assert.rejects(
    reports.importUsage(
      { consent: true, records: [usage('new'), { ...first, requests: '1' }] },
      timezone,
    ),
    AiReportConflict,
  );
  await assert.rejects(
    reports.importUsage(
      { consent: true, records: [usage('new'), usage('new', { requests: '10' })] },
      timezone,
    ),
    AiReportConflict,
  );
  assert.equal(store.metricsWrites, 1);
  assert.equal((await store.readMetrics()).length, 1);
  assert.deepEqual(
    await reports.importUsage(
      { consent: true, records: [usage(first.id, { source: 'Another report' })] },
      timezone,
    ),
    { added: 1, duplicates: 0 },
  );
});

test('AI report keeps socket observations distinct from provider metrics and carries coverage', async () => {
  const reports = new AiReports(new InMemoryAiStore());
  const latest = snapshot('2026-12-08T13:03:00.000Z', [
    tcp('codex', '203.0.113.4'),
    tcp('msedge', '203.0.113.4'),
    unknownUdp,
  ]);
  const prior = snapshot('2026-12-08T12:58:00.000Z', [tcp('codex', '203.0.113.4')], 2);
  const report = await reports.report([latest, prior], 7, timezone, () => 'allow');
  assert.equal(report.snapshotCount, 2);
  assert.equal(report.unattributed, 1);
  assert.deepEqual(report.metrics, []);
  assert.equal(report.observations.length, 1);
  const [observation] = report.observations;
  assert.equal(observation.application, 'codex');
  assert.equal(observation.observations, 3);
  assert.equal(observation.approval, 'allow');
  assert.equal(observation.ruleId, 'codex');
  assert.equal(observation.firstObservedAt, prior.observedAt);
  assert.equal(observation.lastObservedAt, latest.observedAt);
  for (const metric of ['requests', 'inputTokens', 'outputTokens', 'costMinor']) {
    assert.equal(Object.hasOwn(observation, metric), false, metric);
  }
});

test('network report separates scoped counts, coverage and unknown UDP destinations', () => {
  const latest = {
    ...snapshot('2026-12-08T13:03:00.000Z', [
      tcp('codex', '127.0.0.2'),
      tcp('msedge', '192.0.2.4'),
      unknownUdp,
    ]),
    truncated: true,
    attributionSkipped: 2,
  };
  const prior = snapshot('2026-12-08T12:58:00.000Z', [tcp('codex', '::ffff:7f00:2')], 2);
  const report = summarizeNetwork([latest, prior], timezone, 1, 'codex');
  assert.equal(report.snapshotCount, 2);
  assert.equal(report.truncatedSnapshots, 1);
  assert.equal(report.attributionSkipped, 2);
  assert.equal(report.firstObservationAt, prior.observedAt);
  assert.equal(report.lastObservationAt, latest.observedAt);
  assert.deepEqual(report.protocols, [
    { protocol: 'tcp', observations: 2 },
    { protocol: 'udp', observations: 1 },
  ]);
  assert.deepEqual(report.destinations, [
    { address: '127.0.0.2', kind: 'loopback', observations: 1 },
    { address: 'Unknown', kind: 'unresolved', observations: 1 },
    { address: '::ffff:7f00:2', kind: 'loopback', observations: 1 },
  ]);
  assert.deepEqual(
    report.buckets.map(({ observations }) => observations),
    [1, 2],
  );
});

test('destination classification recognizes IPv4 and IPv6 forms of the same addresses', () => {
  const cases = [
    ['127.0.0.2', 'loopback'],
    ['::1', 'loopback'],
    ['0::1', 'loopback'],
    ['::ffff:127.0.0.2', 'loopback'],
    ['::ffff:7f00:2', 'loopback'],
    ['0:0:0:0:0:ffff:127.0.0.2', 'loopback'],
    ['fe80::abcd%12', 'local'],
    ['::ffff:192.168.1.5', 'local'],
    ['fc00::42', 'local'],
    ['2001:db8::42', 'special'],
    ['203.0.113.1', 'special'],
    ['2606:4700::1111', 'public'],
    ['::', 'unresolved'],
    [null, 'unresolved'],
  ] as const;
  for (const [address, expected] of cases)
    assert.equal(destinationKind(address), expected, address ?? 'null');
});
