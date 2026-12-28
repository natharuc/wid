import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import {
  NetworkCollectorError,
  NetworkSnapshots,
  type NetworkCollector,
  type NetworkSnapshotStore,
} from '../src/application/network-snapshots.js';
import type { Journal } from '../src/application/ports.js';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { createApp } from '../src/interface/http.js';
import { NetworkBrowserSessions } from '../src/interface/network-browser-sessions.js';
import {
  defaultNetworkSettings,
  networkSnapshotIntervalMs,
  type NetworkCollection,
  type NetworkSettings,
  type NetworkSnapshot,
} from '../src/domain/network-snapshot.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const sample: NetworkCollection = {
  observedAt: '2026-12-09T01:10:00.000Z',
  rows: [
    {
      application: 'ollama',
      protocol: 'tcp',
      localAddress: '127.0.0.1',
      localPort: 12345,
      remoteAddress: '192.0.2.42',
      remotePort: 443,
    },
    {
      application: 'ollama',
      protocol: 'udp',
      localAddress: '::1',
      localPort: 12346,
      remoteAddress: null,
      remotePort: null,
    },
  ],
  truncated: false,
  attributionSkipped: 0,
};

class InMemorySnapshotStore implements NetworkSnapshotStore {
  readonly snapshots: NetworkSnapshot[] = [];
  readonly snapshotWritten = deferred<{ snapshot: NetworkSnapshot; retentionDays: number }>();

  constructor(private settings?: NetworkSettings) {}

  async readSettings() {
    return this.settings;
  }

  async saveSettings(settings: NetworkSettings) {
    this.settings = settings;
  }

  async append(snapshot: NetworkSnapshot, retentionDays: number) {
    this.snapshots.unshift(snapshot);
    this.snapshotWritten.resolve({ snapshot, retentionDays });
  }

  async list(_retentionDays: number, limit: number) {
    return this.snapshots.slice(0, limit);
  }

  async prune() {}

  async purge() {
    return this.snapshots.splice(0).length;
  }
}

test(
  'manual collection requires affirmative consent and persists only observations within its scope',
  { timeout: 5000 },
  async (t) => {
    const store = new InMemorySnapshotStore();
    const requestedScopes: string[][] = [];
    const collector: NetworkCollector = {
      available: true,
      async collect(applications) {
        requestedScopes.push([...applications]);
        return {
          ...sample,
          rows: [...sample.rows, { ...sample.rows[0], application: 'excluded-app' }],
          attributionSkipped: 2,
        };
      },
    };
    const network = new NetworkSnapshots(collector, store);
    network.start();
    t.after(() => network.close());

    assert.equal((await network.status()).state, 'disabled');
    await assert.rejects(network.enable({ applications: ['ollama'], consent: false }));
    await assert.rejects(network.enable({ applications: ['*'], consent: true }));
    await assert.rejects(network.changeState('resume'));
    assert.deepEqual(requestedScopes, []);

    await network.enable({
      applications: ['Ollama.EXE', 'ollama'],
      retentionDays: 3,
      consent: true,
    });
    const { snapshot, retentionDays } = await store.snapshotWritten.promise;
    assert.deepEqual(requestedScopes, [['ollama']]);
    assert.deepEqual(snapshot.rows, sample.rows);
    assert.equal(snapshot.attributionSkipped, 3);
    assert.equal(retentionDays, 3);
    assert.equal((await network.status()).lastObservationAt, sample.observedAt);
  },
);

test('automatic collection starts with machine counters and adds newly detected agents', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const store = new InMemorySnapshotStore();
  const requests: string[][] = [];
  let detected: string[] = [];
  const network = new NetworkSnapshots(
    {
      available: true,
      async collect(applications) {
        requests.push([...applications]);
        return {
          ...sample,
          rows: applications.length ? [{ ...sample.rows[0], application: 'unrecognized' }] : [],
          adapterCountersAt: sample.observedAt,
          adapterCounters: [
            {
              id: 'a'.repeat(64),
              label: 'Physical adapter 1',
              receivedBytes: '100',
              sentBytes: '80',
            },
          ],
        };
      },
    },
    store,
    undefined,
    undefined,
    async () => detected,
  );
  network.start();
  t.after(() => network.close());
  await setImmediate();
  assert.deepEqual(await store.readSettings(), {
    ...defaultNetworkSettings,
    state: 'recording',
    scopeMode: 'automatic',
  });
  assert.deepEqual(requests, [[]]);
  const firstSnapshot = store.snapshots[0];
  assert.ok(firstSnapshot.trafficSessionId);
  assert.equal(firstSnapshot.adapterCounters?.[0].receivedBytes, '100');
  assert.equal((await network.capturePermission('codex')).recording, false);

  detected = ['codex'];
  t.mock.timers.tick(networkSnapshotIntervalMs);
  await setImmediate();
  assert.equal((await network.capturePermission('codex')).recording, true);
  assert.equal((await network.capturePermission('gemini-cli')).recording, false);
  assert.deepEqual(store.snapshots[0].rows, []);
  assert.equal(store.snapshots[0].trafficSessionId, firstSnapshot.trafficSessionId);

  await network.changeState('pause');
  const paused = await network.capturePermission('codex');
  assert.equal(paused.recording, false);
  detected = ['gemini-cli', 'github-copilot'];
  t.mock.timers.tick(networkSnapshotIntervalMs);
  await setImmediate();
  assert.deepEqual(requests, [[], ['codex']]);
  assert.deepEqual((await network.status()).applications, ['codex']);

  await network.changeState('resume');
  await setImmediate();
  assert.deepEqual(requests, [[], ['codex'], ['codex', 'gemini-cli', 'github-copilot']]);
  assert.notEqual(store.snapshots[0].trafficSessionId, firstSnapshot.trafficSessionId);
  const permission = await network.capturePermission('gemini-cli');
  assert.equal(permission.recording, true);
  assert.ok(permission.sinceMs >= paused.sinceMs);
  assert.equal((await network.capturePermission('unrecognized')).recording, false);
});

test('old automatic defaults migrate while explicit stops and manual scopes are preserved', async (t) => {
  const olderApplications = ['claude', 'codex', 'cursor', 'opencode', 'opencode-cli'];
  const legacy = {
    ...defaultNetworkSettings,
    state: 'recording' as const,
    applications: olderApplications,
  };
  const cases: { settings: NetworkSettings; shouldDetect: boolean; sampled: string[][] }[] = [
    { settings: legacy, shouldDetect: true, sampled: [[...olderApplications, 'gemini-cli']] },
    { settings: { ...legacy, state: 'paused' }, shouldDetect: false, sampled: [] },
    { settings: defaultNetworkSettings, shouldDetect: false, sampled: [] },
    {
      settings: { ...legacy, scopeMode: 'manual' },
      shouldDetect: false,
      sampled: [olderApplications],
    },
    { settings: { ...legacy, applications: ['codex'] }, shouldDetect: false, sampled: [['codex']] },
  ];
  for (const { settings, shouldDetect, sampled } of cases) {
    const store = new InMemorySnapshotStore(settings);
    const requests: string[][] = [];
    let detections = 0;
    const network = new NetworkSnapshots(
      {
        available: true,
        async collect(applications) {
          requests.push([...applications]);
          return sample;
        },
      },
      store,
      undefined,
      undefined,
      async () => {
        detections++;
        return ['gemini-cli'];
      },
    );
    t.after(() => network.close());
    network.start();
    await setImmediate();
    assert.equal(detections, shouldDetect ? 1 : 0);
    assert.deepEqual(requests, sampled);
    assert.deepEqual(
      await store.readSettings(),
      shouldDetect ? { ...settings, applications: sampled[0], scopeMode: 'automatic' } : settings,
    );
  }
});

test(
  'malformed collector records are discarded without exposing the submitted value',
  { timeout: 5000 },
  async (t) => {
    const store = new InMemorySnapshotStore();
    const collectionStarted = deferred<void>();
    const network = new NetworkSnapshots(
      {
        available: true,
        async collect() {
          collectionStarted.resolve();
          return {
            ...sample,
            rows: [{ ...sample.rows[0], remoteAddress: 'invalid-sensitive-value' }],
          };
        },
      },
      store,
    );
    network.start();
    t.after(() => network.close());
    await network.enable({ applications: ['ollama'], consent: true });
    await collectionStarted.promise;
    await setImmediate();
    assert.deepEqual(store.snapshots, []);
    const message = (await network.status()).lastError ?? '';
    assert.match(message, /^Network collection or storage is unavailable\./);
    assert.doesNotMatch(message, /invalid-sensitive-value/);
  },
);

test('the status names the reason that the collector gives', { timeout: 5000 }, async (t) => {
  const failed = deferred<void>();
  const network = new NetworkSnapshots(
    {
      available: true,
      async collect() {
        failed.resolve();
        throw new NetworkCollectorError('Windows network snapshot timed out.');
      },
    },
    new InMemorySnapshotStore(),
  );
  network.start();
  t.after(() => network.close());
  await network.enable({ applications: ['ollama'], consent: true });
  await failed.promise;
  await setImmediate();
  assert.equal((await network.status()).lastError, 'Windows network snapshot timed out.');
});

for (const action of ['pause', 'disable'] as const) {
  test(
    `${action} aborts an in-flight collection and discards results arriving after purge and restart`,
    { timeout: 5000 },
    async (t) => {
      const store = new InMemorySnapshotStore();
      const collection = deferred<NetworkCollection>();
      const collectionStarted = deferred<AbortSignal>();
      const collector: NetworkCollector = {
        available: true,
        collect(_applications, signal) {
          collectionStarted.resolve(signal);
          return collection.promise;
        },
      };
      const network = new NetworkSnapshots(collector, store);
      network.start();
      t.after(async () => {
        collection.resolve(sample);
        await network.close();
      });

      await network.enable({ applications: ['ollama'], consent: true });
      const signal = await collectionStarted.promise;
      await assert.rejects(network.purge(), /Pause or disable/);
      await network.changeState(action);
      assert.equal(signal.aborted, true);
      assert.equal(await network.purge(), 0);
      collection.resolve(sample);
      await network.close();
      assert.deepEqual(store.snapshots, []);

      let calls = 0;
      const reopened = new NetworkSnapshots(
        {
          available: true,
          async collect() {
            calls++;
            return sample;
          },
        },
        store,
      );
      reopened.start();
      t.after(() => reopened.close());
      assert.equal((await reopened.status()).state, action === 'pause' ? 'paused' : 'disabled');
      assert.equal(calls, 0);
    },
  );
}

test(
  'network HTTP requires its own key and exports aggregate observations without IPs or ports',
  { timeout: 5000 },
  async (t) => {
    const store = new InMemorySnapshotStore(defaultNetworkSettings);
    await store.append(
      {
        ...sample,
        id: '00000000-0000-4000-8000-000000000001',
        version: 1,
        source: 'windows-socket-snapshot',
        recordedAt: sample.observedAt,
      },
      1,
    );
    const suggestions = ['codex'];
    const network = new NetworkSnapshots(
      {
        available: true,
        async collect() {
          return sample;
        },
      },
      store,
      undefined,
      undefined,
      async () => suggestions,
    );
    const unrelatedJournal = new Proxy({} as Journal, {
      get: () => async () => {
        throw new Error('Unexpected journal access');
      },
    });
    const settings = new SettingsStore('unused-network-fixture-path');
    let dailyCounts = 2;
    let now = Date.parse('2026-12-09T14:00:00.000Z');
    let peerOwned = false;
    let proofCount = 0;
    const browserSessions = new NetworkBrowserSessions(
      async () => {
        proofCount++;
        return peerOwned;
      },
      () => now,
    );
    const app = createApp({
      work: new WorkService(unrelatedJournal),
      messages: new TaskMessages(unrelatedJournal),
      settings,
      agents: new AgentManager(settings, 'unused-network-fixture-path'),
      webPath: 'unused-network-fixture-path',
      network: {
        network,
        authorizes: async (header) => header === 'Bearer synthetic-test-key',
        timezone: async () => 'America/Sao_Paulo',
        browserSessions,
        suggestedApplications: async () => suggestions,
        automaticUsage: async () => Array(dailyCounts).fill({}),
        purgeAutomaticUsage: async () => {
          const removed = dailyCounts;
          dailyCounts = 0;
          return removed;
        },
      },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/network`;
    const headers = { Authorization: 'Bearer synthetic-test-key' };

    for (const path of ['status', 'snapshots', 'overview', 'export']) {
      const response = await fetch(`${endpoint}/${path}`, {
        headers: { Authorization: 'Bearer unknown' },
      });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await fetch(`${endpoint}/status`)).status, 401);
    assert.equal(
      (
        await fetch(`${endpoint}/status`, {
          headers: { ...headers, Origin: 'https://example.test' },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(`${endpoint}/purge`, { method: 'POST', headers })).status, 403);
    assert.equal((await fetch(`${endpoint}/snapshots?limit=999`, { headers })).status, 400);

    const snapshots = await fetch(`${endpoint}/snapshots`, { headers });
    assert.equal(snapshots.headers.get('cache-control'), 'no-store');
    assert.equal((await snapshots.json()).snapshots[0].rows[0].classification.service, 'Ollama');

    const exported = await fetch(`${endpoint}/export`, { headers });
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    const summary = await exported.json();
    assert.equal(summary.metric, 'socket-snapshot-observations');
    assert.deepEqual(summary.aggregates, [
      { day: '2026-12-08', application: 'ollama', protocol: 'tcp', observations: 1 },
      { day: '2026-12-08', application: 'ollama', protocol: 'udp', observations: 1 },
    ]);
    assert.doesNotMatch(
      JSON.stringify(summary),
      /remoteAddress|localAddress|localPort|remotePort|192\.0\.2\.42|12345/,
    );

    const purgeHeaders = { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' };
    const requestPurge = (confirm: boolean, key: Record<string, string> = {}) =>
      fetch(`${endpoint}/purge`, {
        method: 'POST',
        headers: { ...purgeHeaders, ...key },
        body: JSON.stringify({ confirm }),
      });
    assert.equal((await requestPurge(true)).status, 401);
    assert.equal((await requestPurge(false, headers)).status, 400);
    assert.equal(store.snapshots.length, 1);
    const preview = await fetch(`${endpoint}/purge-preview`, { headers });
    assert.deepEqual(await preview.json(), { snapshots: 1, findings: 0, dailyCounts: 2 });
    assert.deepEqual(await (await requestPurge(true, headers)).json(), { removed: 1 });
    assert.deepEqual(store.snapshots, []);
    assert.equal(dailyCounts, 0);
    assert.equal((await fetch(`${endpoint}/traffic?days=1`)).status, 401);
    const traffic = await fetch(`${endpoint}/traffic?days=1`, { headers });
    assert.equal(traffic.status, 200);
    assert.deepEqual((await traffic.json()).adapters, []);
    assert.equal((await fetch(`${endpoint}/traffic?days=14`, { headers })).status, 400);
    const overview = await fetch(`${endpoint}/overview?days=1`, { headers });
    assert.equal(overview.status, 200);
    assert.deepEqual(await overview.json(), {
      days: 1,
      snapshotCount: 0,
      socketObservations: null,
      observedApplications: null,
      observedDestinations: null,
      reportedAiRequests: null,
      reportingSources: 0,
      openRisks: null,
      confirmedExposures: null,
      automaticAiRequests: null,
      automaticReportingSources: 0,
      truncatedSnapshots: 0,
      attributionSkipped: 0,
      latestObservationAt: null,
      coverage: 'unknown',
    });

    const origin = new URL(endpoint).origin;
    const sessionHeaders = {
      'X-WID-Client': 'wid',
      'Sec-Fetch-Site': 'same-origin',
      Origin: origin,
    };
    const openSession = (requestHeaders: Record<string, string>) =>
      fetch(`${endpoint}/session`, { method: 'POST', headers: requestHeaders });
    const crossOrigin = origin.replace('127.0.0.1', 'localhost');
    assert.equal((await openSession({ ...sessionHeaders, Origin: crossOrigin })).status, 403);
    assert.equal(
      (await openSession({ ...sessionHeaders, 'Sec-Fetch-Site': 'same-site' })).status,
      403,
    );
    assert.equal(proofCount, 0);
    assert.equal((await openSession(sessionHeaders)).status, 403);
    peerOwned = true;
    const opened = await openSession(sessionHeaders);
    assert.equal(opened.status, 200);
    assert.equal(opened.headers.get('set-cookie'), null);
    assert.equal(opened.headers.get('cache-control'), 'no-store');
    const { token } = (await opened.json()) as { token: string };
    assert.match(token, /^wid-browser\./);
    const browserHeaders = { Authorization: `Bearer ${token}` };
    const status = await fetch(`${endpoint}/status`, { headers: browserHeaders });
    assert.equal(status.status, 200);
    assert.deepEqual((await status.json()).suggestedApplications, ['codex']);
    assert.equal(
      (
        await fetch(`${endpoint.replace('127.0.0.1', 'localhost')}/status`, {
          headers: browserHeaders,
        })
      ).status,
      401,
    );
    assert.equal(
      (await fetch(`${endpoint}/agent-access`, { headers: browserHeaders })).status,
      401,
    );

    const updateCollection = (
      action: 'enable' | 'disable',
      body: unknown,
      requestHeaders: Record<string, string> = browserHeaders,
    ) =>
      fetch(`${endpoint}/${action}`, {
        method: 'POST',
        headers: { ...purgeHeaders, ...requestHeaders },
        body: JSON.stringify(body),
      });
    assert.equal((await updateCollection('enable', {}, {})).status, 401);
    assert.equal((await updateCollection('enable', { applications: ['node'] })).status, 400);
    assert.equal((await store.readSettings())?.state, 'disabled');
    assert.equal((await updateCollection('enable', {})).status, 204);
    assert.deepEqual(await store.readSettings(), {
      ...defaultNetworkSettings,
      state: 'recording',
      scopeMode: 'automatic',
    });
    assert.equal((await updateCollection('disable', {})).status, 204);
    assert.equal(
      (await updateCollection('enable', { applications: ['ollama'], consent: true }, headers))
        .status,
      204,
    );
    assert.deepEqual(await store.readSettings(), {
      ...defaultNetworkSettings,
      state: 'recording',
      scopeMode: 'manual',
      applications: ['ollama'],
    });
    now += 31 * 60_000;
    assert.equal((await fetch(`${endpoint}/status`, { headers: browserHeaders })).status, 401);
  },
);
