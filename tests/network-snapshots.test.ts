import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import {
  NetworkSnapshots,
  type NetworkCollector,
  type NetworkSnapshotStore,
} from '../src/application/network-snapshots.js';
import { WorkService } from '../src/application/work-service.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { createApp } from '../src/interface/http.js';
import { NetworkBrowserSessions } from '../src/interface/network-browser-sessions.js';
import {
  defaultNetworkSettings,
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

  constructor(private settings: NetworkSettings = defaultNetworkSettings) {}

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
  'collection requires affirmative consent and persists only observations within its scope',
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
    const store = new InMemorySnapshotStore();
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
    const network = new NetworkSnapshots(
      {
        available: true,
        async collect() {
          return sample;
        },
      },
      store,
    );
    const unrelatedJournalCall = async () => {
      throw new Error('Unexpected journal access');
    };
    const settings = new SettingsStore('unused-network-fixture-path');
    let now = Date.parse('2026-12-09T14:00:00.000Z');
    let peerOwned = false;
    let proofCount = 0;
    let suggestions = ['codex'];
    const browserSessions = new NetworkBrowserSessions(
      async () => {
        proofCount++;
        return peerOwned;
      },
      () => now,
    );
    const app = createApp({
      work: new WorkService({
        command: unrelatedJournalCall,
        tasks: unrelatedJournalCall,
        task: unrelatedJournalCall,
        events: unrelatedJournalCall,
      }),
      settings,
      agents: new AgentManager(settings, 'unused-network-fixture-path'),
      webPath: 'unused-network-fixture-path',
      network: {
        network,
        authorizes: async (header) => header === 'Bearer synthetic-test-key',
        timezone: async () => 'America/Sao_Paulo',
        browserSessions,
        suggestedApplications: async () => suggestions,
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
    assert.deepEqual(await (await requestPurge(true, headers)).json(), { removed: 1 });
    assert.deepEqual(store.snapshots, []);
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

    const enable = (body: unknown) =>
      fetch(`${endpoint}/enable`, {
        method: 'POST',
        headers: { ...purgeHeaders, ...browserHeaders },
        body: JSON.stringify(body),
      });
    assert.equal((await enable({ applications: ['node'], consent: true })).status, 400);
    suggestions = ['claude', 'codex'];
    assert.equal((await enable({ expectedApplications: ['codex'], consent: true })).status, 409);
    assert.equal((await store.readSettings()).state, 'disabled');
    assert.equal((await enable({ expectedApplications: suggestions, consent: true })).status, 204);
    assert.deepEqual((await store.readSettings()).applications, suggestions);
    const approveApplications = (
      expectedApplications: string[],
      headers: Record<string, string> = browserHeaders,
    ) =>
      fetch(`${endpoint}/approve-applications`, {
        method: 'POST',
        headers: { ...purgeHeaders, ...headers },
        body: JSON.stringify({ expectedApplications, consent: true }),
      });
    suggestions = ['codex', 'gemini-cli', 'github-copilot'];
    const recordingStatus = await fetch(`${endpoint}/status`, { headers: browserHeaders });
    assert.deepEqual((await recordingStatus.json()).suggestedApplications, suggestions);
    const additions = ['gemini-cli', 'github-copilot'];
    assert.equal((await approveApplications(additions, {})).status, 401);
    assert.equal((await approveApplications(['gemini-cli'])).status, 409);
    assert.deepEqual((await store.readSettings()).applications, ['claude', 'codex']);
    assert.equal((await approveApplications(additions)).status, 204);
    assert.equal((await approveApplications(additions)).status, 409);
    assert.deepEqual(await store.readSettings(), {
      version: 1,
      state: 'recording',
      applications: ['claude', 'codex', ...additions],
      retentionDays: 1,
    });

    await network.changeState('pause');
    suggestions = [...suggestions, 'opencode'];
    assert.equal((await approveApplications(['opencode'])).status, 204);
    assert.equal((await store.readSettings()).state, 'paused');
    assert.deepEqual((await store.readSettings()).applications, [
      'claude',
      'codex',
      ...additions,
      'opencode',
    ]);
    now += 31 * 60_000;
    assert.equal((await fetch(`${endpoint}/status`, { headers: browserHeaders })).status, 401);
  },
);
