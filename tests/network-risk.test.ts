import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NetworkRisk,
  NetworkRiskError,
  type NetworkRiskStore,
} from '../src/application/network-risk.js';
import {
  approvalDecision,
  canonicalPublicDestination,
  networkRiskStateSchema,
  type NetworkFinding,
  type NetworkRiskState,
} from '../src/domain/network-risk.js';
import type { NetworkSnapshot } from '../src/domain/network-snapshot.js';

const observedAt = '2026-12-08T12:00:00.000Z';
const initialId = '00000000-0000-4000-8000-0000000000';

function snapshot(id: number, application: string, destinations: string[]): NetworkSnapshot {
  return {
    id: `${initialId}${String(id).padStart(2, '0')}`,
    version: 1,
    source: 'windows-socket-snapshot',
    observedAt,
    recordedAt: observedAt,
    rows: destinations.map((remoteAddress) => ({
      application,
      protocol: 'tcp',
      localAddress: '127.0.0.1',
      localPort: 45101,
      remoteAddress,
      remotePort: 443,
    })),
    truncated: true,
    attributionSkipped: 1,
  };
}

class InMemoryRiskStore implements NetworkRiskStore {
  state: NetworkRiskState | undefined;
  async read() {
    return this.state && structuredClone(this.state);
  }
  async save(state: NetworkRiskState) {
    this.state = networkRiskStateSchema.parse(structuredClone(state));
  }
}

test('approval policy uses exact process rules before service rules and rejects stale edits', async () => {
  const risk = new NetworkRisk(new InMemoryRiskStore(), () => observedAt);
  const initial = await risk.policy();
  assert.equal(approvalDecision(initial, 'ollama', 'Ollama'), 'review');

  const policy = await risk.replacePolicy({
    ...initial,
    rules: [
      { subject: 'service', name: 'Ollama', decision: 'deny' },
      { subject: 'application', name: 'Ollama.EXE', decision: 'allow' },
    ],
  });
  assert.equal(approvalDecision(policy, 'ollama', 'Ollama'), 'allow');
  assert.equal(approvalDecision(policy, 'ollama app', 'Ollama'), 'deny');
  assert.equal(approvalDecision(policy, 'unknown', null), 'review');
  await assert.rejects(
    risk.replacePolicy(initial),
    (error) => error instanceof NetworkRiskError && error.status === 409,
  );
  assert.throws(
    () =>
      risk.replacePolicy({
        ...policy,
        rules: [...policy.rules, { subject: 'application', name: 'OLLAMA', decision: 'deny' }],
      }),
    /one approval rule/,
  );

  await risk.observe(snapshot(1, 'ollama', ['127.0.0.1']));
  await risk.observe(snapshot(2, 'ollama app', ['127.0.0.1']));
  const [finding, ...others] = await risk.findings();
  assert.equal(others.length, 0);
  assert.equal(finding.ruleId, 'policy-deny');
  assert.equal(finding.status, 'open');
  assert.equal(finding.policyRevision, policy.revision);
  assert.deepEqual(finding.coverage, { truncated: true, attributionSkipped: 1 });
});

test('new destination findings are scoped to the app, redacted and deduplicated after restart', async () => {
  const store = new InMemoryRiskStore();
  let clock = observedAt;
  const risk = new NetworkRisk(store, () => clock);
  const publicAddress = '44.80.12.34';
  const observation = snapshot(3, 'unclassified-app', [
    publicAddress,
    `::ffff:${publicAddress}`,
    '192.168.0.3',
  ]);
  await risk.observe(observation);
  const [finding] = await risk.findings();
  assert.equal(finding.ruleId, 'new-public-destination');
  assert.equal(finding.newDestinationCount, 1);
  assert.equal(finding.service, null);
  assert.equal(finding.snapshotId, observation.id);
  assert.ok(!JSON.stringify(store.state).includes(publicAddress));
  assert.ok(!JSON.stringify(finding).includes('fingerprint'));

  const reopened = new NetworkRisk(store, () => clock);
  clock = '2026-12-08T12:20:00.000Z';
  await reopened.observe(observation);
  await reopened.observe(snapshot(4, 'unclassified-app', [publicAddress, '44.80.12.35']));
  assert.equal((await reopened.findings()).length, 1);
  clock = '2026-12-08T13:30:00.000Z';
  await reopened.observe(snapshot(5, 'unclassified-app', [publicAddress]));
  assert.equal((await reopened.findings()).length, 1);
  await reopened.observe(snapshot(6, 'second-app', [publicAddress]));
  assert.equal((await reopened.findings()).length, 2);
});

function ollamaNotices(store = new InMemoryRiskStore()) {
  let clock = observedAt;
  const risk = new NetworkRisk(store, () => clock);
  let sample = 20;
  const observe = (time: string, ...destinations: string[]) => {
    clock = `2026-12-08T${time}:00.000Z`;
    return risk.observe({ ...snapshot(sample++, 'ollama', destinations), observedAt: clock });
  };
  const notices = async (ruleId: NetworkFinding['ruleId']) =>
    (await risk.findings()).filter((finding) => finding.ruleId === ruleId);
  return { store, risk, observe, notices };
}

test('a program keeps one open notice of each rule, which is brought up to date', async () => {
  const { observe, notices } = ollamaNotices();
  await observe('12:00', '44.80.12.34');
  const [approval] = await notices('approval-review');
  const [destination] = await notices('new-public-destination');
  await observe('15:00', '44.80.12.34', '44.80.12.35', '44.80.12.36');
  await observe('18:00', '44.80.12.34');

  const approvals = await notices('approval-review');
  assert.deepEqual(
    approvals.map(({ id }) => id),
    [approval.id],
  );
  assert.equal(approvals[0].observedAt, '2026-12-08T18:00:00.000Z');
  assert.equal(approvals[0].snapshotId, `${initialId}22`);
  const destinations = await notices('new-public-destination');
  assert.deepEqual(
    destinations.map(({ id }) => id),
    [destination.id],
  );
  assert.equal(destinations[0].observedAt, '2026-12-08T15:00:00.000Z');
  assert.equal(destinations[0].newDestinationCount, 3);
});

test('a reviewed notice stays quiet, and later addresses go to a new one', async () => {
  const { risk, observe, notices } = ollamaNotices();
  await observe('12:00', '44.80.12.34');
  const [approval] = await notices('approval-review');
  const [destination] = await notices('new-public-destination');
  await risk.review(approval.id, { status: 'acknowledged' });
  await risk.review(destination.id, { status: 'dismissed' });

  await observe('12:30', '44.80.12.35');
  assert.equal((await risk.findings()).length, 2);
  await observe('15:00', '44.80.12.35', '44.80.12.36');
  assert.equal((await notices('approval-review')).length, 1);
  const [later, earlier] = await notices('new-public-destination');
  assert.equal(later.status, 'open');
  assert.equal(later.newDestinationCount, 2);
  assert.equal(earlier.id, destination.id);
  assert.equal(earlier.status, 'dismissed');

  await risk.review(approval.id, { status: 'resolved' });
  await observe('18:00', '44.80.12.34');
  assert.deepEqual(
    (await notices('approval-review')).map(({ status }) => status),
    ['open', 'resolved'],
  );
});

test('a rule answers the notices of a program, and an allowed program gets none', async () => {
  const { risk, observe, notices } = ollamaNotices();
  const decide = async (decision?: 'allow' | 'deny') =>
    risk.replacePolicy({
      ...(await risk.policy()),
      rules: decision ? [{ subject: 'service', name: 'Ollama', decision }] : [],
    });
  await observe('12:00', '44.80.12.34');
  await decide('deny');
  assert.equal((await notices('approval-review'))[0].status, 'resolved');
  assert.equal((await notices('new-public-destination'))[0].status, 'open');
  await decide('allow');
  assert.deepEqual((await notices('new-public-destination'))[0].events, [
    { status: 'resolved', recordedAt: observedAt },
  ]);
  await observe('15:00', '44.80.12.35');
  assert.equal((await risk.findings()).length, 2);
  await decide();
  await observe('16:00', '44.80.12.36');
  assert.equal((await notices('approval-review'))[0].status, 'open');
  assert.equal((await notices('new-public-destination'))[0].newDestinationCount, 1);
});

test('notices that earlier versions repeated become one, except those with a review', async () => {
  const { store, risk, observe, notices } = ollamaNotices();
  await observe('12:00', '44.80.12.34');
  const saved = store.state!.findings;
  const repeated = (hour: number, changes: Partial<NetworkFinding> = {}) =>
    saved.map((finding, index) => ({
      ...finding,
      id: `${initialId.slice(0, -4)}${String(hour * 10 + index).padStart(6, '0')}`,
      recordedAt: `2026-12-08T${String(hour).padStart(2, '0')}:00:00.000Z`,
      ...changes,
    }));
  const reviewed = repeated(9, {
    events: [
      { status: 'dismissed', recordedAt: observedAt },
      { status: 'open', recordedAt: observedAt },
    ],
  });
  store.state = {
    ...store.state!,
    findings: [...saved, ...repeated(11), ...repeated(10), ...reviewed],
  };
  await new NetworkRisk(store, () => observedAt).prune();
  const kept = store.state.findings.map(({ id }) => id);
  assert.deepEqual(
    kept,
    [...saved, ...reviewed].map(({ id }) => id),
  );
  const counted = store.state.findings.find(({ ruleId }) => ruleId === 'new-public-destination');
  assert.equal(counted?.newDestinationCount, 3);
  assert.equal((await risk.findings()).length, (await notices('approval-review')).length * 2);
});

test('owner catalog aliases drive service approval without overriding an exact application rule', async () => {
  const risk = new NetworkRisk(new InMemoryRiskStore(), () => observedAt);
  const service = 'Serviço / Lab';
  await risk.replacePolicy({
    ...(await risk.policy()),
    rules: [
      { subject: 'service', name: service, decision: 'deny' },
      { subject: 'application', name: 'allowed-lab', decision: 'allow' },
    ],
  });
  const identify = () => service;
  await risk.observe(snapshot(13, 'allowed-lab', ['127.0.0.1']), undefined, identify);
  await risk.observe(snapshot(14, 'reviewed-lab', ['127.0.0.1']), undefined, identify);
  const findings = await risk.findings();
  assert.equal(findings.length, 1);
  assert.equal(findings[0].application, 'reviewed-lab');
  assert.equal(findings[0].service, service);
  assert.equal(findings[0].ruleId, 'policy-deny');
});

test('loopback, local, carrier NAT and documentation ranges do not generate public destination evidence', () => {
  const nonPublic = [
    '127.0.0.1',
    '::1',
    '::',
    '10.0.0.1',
    '100.64.2.5',
    '172.16.0.1',
    '192.168.1.8',
    '169.254.1.2',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    '2001:db8::1',
    'fe80::1%3',
    '::ffff:192.168.1.8',
    'fc00::3',
  ];
  for (const address of nonPublic) assert.equal(canonicalPublicDestination(address), null, address);
  assert.equal(canonicalPublicDestination('2601:0000:0000:0000:0000:0000:0000:0001'), '2601::1');
  assert.equal(canonicalPublicDestination('::ffff:44.80.12.34'), '44.80.12.34');
});

test('outbound findings require measured values and compare 64-bit decimal counters exactly', async () => {
  const risk = new NetworkRisk(new InMemoryRiskStore(), () => observedAt);
  await risk.replacePolicy({
    ...(await risk.policy()),
    outboundThresholdBytes: '9007199254740992',
  });
  await risk.observe(snapshot(7, 'sample-app', ['127.0.0.1']));
  await risk.observe(snapshot(8, 'sample-app', ['127.0.0.1']), {
    source: 'windows-etw',
    applications: [{ application: 'sample-app', bytes: '9007199254740992' }],
  });
  assert.deepEqual(await risk.findings(), []);

  await risk.observe(snapshot(9, 'sample-app', ['127.0.0.1']), {
    source: 'windows-etw',
    applications: [{ application: 'sample-app', bytes: '9007199254740993' }],
  });
  const [finding] = await risk.findings();
  assert.equal(finding.ruleId, 'outbound-threshold');
  assert.equal(finding.source, 'windows-etw');
  assert.equal(finding.outboundBytes, '9007199254740993');
  assert.throws(
    () =>
      risk.observe(snapshot(10, 'sample-app', ['127.0.0.1']), {
        source: 'windows-etw',
        applications: [{ application: 'sample-app', bytes: '18446744073709551616' }],
      }),
    /exceeds 64 bits/,
  );
});

test('finding reviews append history, retention prunes old findings, and purge keeps approval rules', async () => {
  const store = new InMemoryRiskStore();
  let clock = observedAt;
  const risk = new NetworkRisk(store, () => clock);
  const policy = await risk.replacePolicy({
    ...(await risk.policy()),
    rules: [{ subject: 'service', name: 'Ollama', decision: 'review' }],
  });
  await risk.observe(snapshot(11, 'ollama', ['127.0.0.1']));
  const [finding] = await risk.findings();

  await risk.review(finding.id, { status: 'acknowledged' });
  await risk.review(finding.id, { status: 'acknowledged' });
  clock = '2026-12-09T12:00:00.000Z';
  const reviewed = await risk.review(finding.id, { status: 'false_positive' });
  assert.equal(reviewed.status, 'false_positive');
  assert.deepEqual(reviewed.events, [
    { status: 'acknowledged', recordedAt: observedAt },
    { status: 'false_positive', recordedAt: clock },
  ]);
  assert.deepEqual((await new NetworkRisk(store, () => clock).findings())[0], reviewed);

  clock = '2027-03-10T12:00:00.000Z';
  await risk.prune();
  assert.deepEqual(await risk.findings(), []);
  await risk.observe(snapshot(12, 'ollama', ['127.0.0.1']));
  assert.equal(await risk.purgeFindings(), 1);
  assert.deepEqual(await risk.findings(), []);
  assert.deepEqual(await risk.policy(), policy);
});
