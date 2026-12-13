import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { reportWindow } from '../src/application/ai-reports.js';
import { NetworkSnapshots } from '../src/application/network-snapshots.js';
import { buildAiCallDashboards } from '../src/domain/ai-call-dashboard.js';
import type { StoredUsageRecord } from '../src/domain/ai-usage.js';
import type { NetworkFinding } from '../src/domain/network-risk.js';
import { defaultNetworkSettings, type NetworkSnapshot } from '../src/domain/network-snapshot.js';
import { networkRouter } from '../src/interface/network-http.js';

const observedAt = '2026-12-09T13:00:00.000Z';
const snapshotId = '2a4c0346-94a5-4741-8666-47df97695f81';

function snapshot(applications: string[], time = observedAt): NetworkSnapshot {
  return {
    version: 1,
    id: snapshotId,
    observedAt: time,
    recordedAt: time,
    source: 'windows-socket-snapshot',
    rows: applications.map((application) => ({
      application,
      protocol: 'tcp',
      localAddress: '127.0.0.1',
      localPort: 45123,
      remoteAddress: '192.0.2.1',
      remotePort: 443,
    })),
    truncated: false,
    attributionSkipped: 0,
  };
}

function finding(
  application: string,
  status: NetworkFinding['status'],
  id: string,
): NetworkFinding {
  return {
    id,
    application,
    service: 'Gemini',
    ruleId: 'approval-review',
    ruleVersion: 1,
    policyRevision: 1,
    decision: 'review',
    severity: 'low',
    confidence: 'medium',
    status,
    snapshotId,
    source: 'windows-socket-snapshot',
    reason: 'Review metadata observation.',
    recordedAt: observedAt,
    observedAt,
    coverage: { truncated: false, attributionSkipped: 0 },
    events: [],
  };
}

function usage(overrides: Partial<StoredUsageRecord>): StoredUsageRecord {
  return {
    id: 'fixture',
    day: '2026-12-09',
    service: 'Codex',
    source: 'Provider report',
    definition: 'Reported requests',
    recordedAt: observedAt,
    requests: null,
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    costMinor: null,
    currency: null,
    ...overrides,
  };
}

test('agent dashboards retain approved identities and do not attribute provider reports or socket risks to another client', () => {
  const openCodex = finding('codex', 'open', '1');
  const reviewedCodex = finding('codex', 'acknowledged', '2');
  const openGemini = finding('gemini-cli', 'open', '3');
  const dashboards = buildAiCallDashboards({
    applications: ['codex', 'gemini-cli', 'github-copilot', 'opencode-cli'],
    snapshots: [snapshot(['codex', 'codex', 'gemini-cli', 'node'])],
    findings: [openCodex, reviewedCodex, openGemini, finding('node', 'open', '4')],
    reportedUsage: [
      usage({ service: 'Gemini', requests: '23' }),
      usage({ service: 'GitHub Copilot', requests: '8' }),
    ],
    automaticUsage: [
      usage({ service: 'Gemini CLI', requests: '14', source: 'Local Gemini CLI' }),
      usage({ service: 'Codex', requests: '0', source: 'Local Codex' }),
    ],
  });
  const byId = new Map(dashboards.map((dashboard) => [dashboard.agent.id, dashboard]));
  assert.deepEqual(byId.get('codex')?.agent, {
    id: 'codex',
    label: 'Codex',
    requests: '0',
    reportingSources: 1,
    requestBasis: 'automatic',
    measurement: { source: 'Local Codex', definition: 'Reported requests', days: 1 },
    openRisks: 1,
    socketObservations: 2,
    callCollection: 'unconfigured',
  });
  assert.deepEqual(byId.get('codex')?.findings, [openCodex, reviewedCodex]);
  assert.deepEqual(byId.get('gemini-cli')?.findings, [openGemini]);
  assert.equal(byId.get('gemini-cli')?.agent.requests, '14');
  assert.equal(byId.get('reported:gemini')?.agent.requests, '23');
  assert.equal(byId.get('reported:gemini')?.agent.openRisks, 0);
  assert.equal(byId.get('github-copilot')?.agent.requests, null);
  assert.equal(byId.get('github-copilot')?.agent.callCollection, 'unsupported');
  assert.equal(byId.get('github-copilot')?.agent.requestBasis, 'none');
  assert.equal(byId.get('reported:github copilot')?.agent.requests, '8');
  assert.equal(byId.get('opencode')?.agent.socketObservations, 0);
  assert.equal(byId.size, 6);
});

test('client measurements take precedence over overlapping reports while preserving source rows and exact integer counts', () => {
  const reportedUsage = [
    usage({ id: 'a', requests: '19' }),
    usage({ id: 'b', requests: '45', source: 'Another report' }),
  ];
  const automaticUsage = [
    usage({
      id: 'native-first',
      day: '2026-12-08',
      requests: '9007199254740993',
      source: 'Local Codex',
      definition: 'Provider request attempts',
    }),
    usage({
      id: 'native-second',
      requests: '2',
      source: 'Local Codex',
      definition: 'Provider request attempts',
    }),
  ];
  const evidence = { applications: ['codex'], snapshots: [], findings: [], reportedUsage };
  const [reported] = buildAiCallDashboards({ ...evidence, automaticUsage: [] });
  assert.equal(reported.agent.requestBasis, 'ambiguous');
  assert.equal(reported.agent.requests, null);
  const [measured] = buildAiCallDashboards({ ...evidence, automaticUsage });
  assert.equal(measured.agent.requestBasis, 'automatic');
  assert.equal(measured.agent.requests, '9007199254740995');
  assert.deepEqual(
    measured.usage.map(({ id }) => id),
    ['native-second', 'a', 'b', 'native-first'],
  );
});

test('collection status distinguishes waiting, an empty period, paused, unconfigured and unsupported', () => {
  const evidence = {
    applications: ['codex', 'gemini-cli', 'github-copilot'],
    snapshots: [],
    findings: [],
    reportedUsage: [],
    automaticUsage: [],
  };
  const statuses = (
    capturingApplications: string[],
    configuredApplications: string[],
    previousUsage: StoredUsageRecord[] = [],
  ) =>
    Object.fromEntries(
      buildAiCallDashboards({
        ...evidence,
        callCollection: { capturingApplications, configuredApplications, previousUsage },
      }).map(({ agent }) => [agent.id, agent.callCollection]),
    );
  assert.deepEqual(statuses(evidence.applications, ['codex']), {
    codex: 'awaiting',
    'gemini-cli': 'unconfigured',
    'github-copilot': 'unsupported',
  });
  assert.deepEqual(
    statuses(['codex'], ['codex', 'gemini-cli'], [usage({ service: 'Codex', requests: '0' })]),
    {
      codex: 'outside-window',
      'gemini-cli': 'paused',
      'github-copilot': 'unsupported',
    },
  );
});

test('dashboard routes require owner authorization, keep periods aligned and expose a single agent', async (t) => {
  const timezone = 'America/Sao_Paulo';
  const { firstDay: yesterday, lastDay: today } = reportWindow(2, timezone);
  const network = new NetworkSnapshots(
    {
      available: true,
      async collect() {
        return [];
      },
    },
    {
      async readSettings() {
        return { ...defaultNetworkSettings, applications: ['codex'] };
      },
      async saveSettings() {},
      async append() {},
      async list() {
        return [
          snapshot(['codex'], `${today}T05:00:00.000Z`),
          snapshot(['gemini-cli'], `${today}T02:00:00.000Z`),
        ];
      },
      async prune() {},
      async purge() {
        return 0;
      },
    },
  );
  const app = express();
  app.use(
    networkRouter({
      network,
      authorizes: async (header) => header === 'Bearer synthetic-test-key',
      timezone: async () => timezone,
      suggestedApplications: async () => ['gemini-cli'],
      usageAlerts: async (_days, zone) => {
        assert.equal(zone, timezone);
        return [{ agent: 'gemini', kind: 'first-use', observedAt: `${yesterday}T15:00:00.000Z` }];
      },
      automaticUsage: async (_days, zone) => {
        assert.equal(zone, timezone);
        return [
          usage({
            service: 'Gemini CLI',
            day: yesterday,
            requests: '14',
            source: 'Local Gemini CLI',
          }),
          usage({ day: today, requests: '17', source: 'Local Codex' }),
        ];
      },
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { Authorization: 'Bearer synthetic-test-key' };

  for (const path of ['/call-agents', '/call-agents/codex', '/monitoring', '/usage-alerts']) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    await response.body?.cancel();
  }
  const { agents } = await (await fetch(`${base}/call-agents?days=1`, { headers })).json();
  assert.deepEqual(
    agents.map(
      ({
        id,
        requests,
        socketObservations,
      }: {
        id: string;
        requests: string | null;
        socketObservations: number;
      }) => [id, requests, socketObservations],
    ),
    [
      ['codex', '17', 1],
      ['gemini-cli', null, 0],
    ],
  );
  const detail = await (await fetch(`${base}/call-agents/gemini-cli?days=7`, { headers })).json();
  assert.equal(detail.agent.requests, '14');
  assert.equal(detail.agent.socketObservations, 1);
  assert.equal(detail.usage[0].source, 'Local Gemini CLI');
  assert.deepEqual(detail.findings, []);
  assert.equal(detail.usageAlerts[0].agent, 'gemini');
  const codex = await (await fetch(`${base}/call-agents/codex`, { headers })).json();
  assert.deepEqual(codex.usageAlerts, []);
  const monitoring = await (await fetch(`${base}/monitoring?days=7`, { headers })).json();
  assert.equal(monitoring.agents[1].measurement.source, 'Local Gemini CLI');
  assert.equal(monitoring.agents[1].measurement.days, 1);
  assert.equal(monitoring.usageAlerts[0].kind, 'first-use');
  assert.equal(monitoring.metrics.days, 7);
  assert.deepEqual(monitoring.contentAlerts, []);
  assert.deepEqual(monitoring.connectionNotices, []);
  const overview = await (await fetch(`${base}/overview?days=1`, { headers })).json();
  assert.equal(overview.reportedAiRequests, null);
  assert.equal(overview.automaticAiRequests, '17');
  const notFound = await fetch(`${base}/call-agents/not-an-agent`, { headers });
  assert.equal(notFound.status, 404);
  await notFound.body?.cancel();
});
