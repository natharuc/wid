import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeNetworkOverview } from '../src/domain/network-overview.js';
import type { NetworkSnapshot } from '../src/domain/network-snapshot.js';

const localPort = 45_120;
const tcp = (application: string, remoteAddress: string): NetworkSnapshot['rows'][number] => ({
  application,
  protocol: 'tcp',
  localAddress: '127.0.0.1',
  localPort,
  remoteAddress,
  remotePort: 443,
});
const udp: NetworkSnapshot['rows'][number] = {
  application: 'ollama',
  protocol: 'udp',
  localAddress: '::1',
  localPort,
  remoteAddress: null,
  remotePort: null,
};

function snapshot(
  sequence: number,
  observedAt: string,
  rows: NetworkSnapshot['rows'],
  coverage: Pick<NetworkSnapshot, 'truncated' | 'attributionSkipped'>,
): NetworkSnapshot {
  return {
    version: 1,
    source: 'windows-socket-snapshot',
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    observedAt,
    recordedAt: observedAt,
    rows,
    ...coverage,
  };
}

test('socket rows count as repeated observations while app and destination counts are distinct', () => {
  const snapshots = [
    snapshot(1, '2026-12-09T14:30:00.000Z', [tcp('codex', '192.0.2.1'), udp], {
      truncated: false,
      attributionSkipped: 2,
    }),
    snapshot(
      2,
      '2026-12-09T12:40:00-03:00',
      [tcp('codex', '192.0.2.1'), tcp('claude', '192.0.2.2')],
      {
        truncated: true,
        attributionSkipped: 3,
      },
    ),
  ];
  const result = summarizeNetworkOverview(
    snapshots,
    [],
    [{ status: 'open' }, { status: 'acknowledged' }, { status: 'resolved' }, { status: 'open' }],
    7,
  );
  assert.deepEqual(result, {
    days: 7,
    snapshotCount: 2,
    socketObservations: 4,
    observedApplications: 3,
    observedDestinations: 2,
    reportedAiRequests: null,
    reportingSources: 0,
    openRisks: 2,
    confirmedExposures: null,
    truncatedSnapshots: 1,
    attributionSkipped: 5,
    latestObservationAt: '2026-12-09T12:40:00-03:00',
    coverage: 'partial',
  });
});

test('summary adds reported request counts exactly above JavaScript safe integer precision', () => {
  const result = summarizeNetworkOverview(
    [],
    [
      { requests: '9223372036854775807', source: 'Provider A' },
      { requests: '2', source: 'Provider A' },
      { requests: '0', source: 'Provider B' },
      { requests: null, source: 'Provider C' },
    ],
    [],
    30,
  );
  assert.equal(result.reportedAiRequests, '9223372036854775809');
  assert.equal(result.reportingSources, 2);
  assert.equal(result.socketObservations, null);
  assert.equal(result.coverage, 'unknown');
});

test('unknown evidence differs from successful empty snapshots and explicitly reported zero', () => {
  const unknown = summarizeNetworkOverview([], [{ requests: null, source: 'Provider C' }], [], 1);
  assert.equal(unknown.socketObservations, null);
  assert.equal(unknown.observedApplications, null);
  assert.equal(unknown.observedDestinations, null);
  assert.equal(unknown.reportedAiRequests, null);
  assert.equal(unknown.openRisks, null);
  assert.equal(unknown.confirmedExposures, null);
  assert.equal(unknown.latestObservationAt, null);

  const knownEmpty = summarizeNetworkOverview(
    [snapshot(1, '2026-12-09T14:30:00.000Z', [], { truncated: false, attributionSkipped: 0 })],
    [{ requests: '0', source: 'Provider A' }],
    [],
    1,
  );
  assert.equal(knownEmpty.socketObservations, 0);
  assert.equal(knownEmpty.observedApplications, 0);
  assert.equal(knownEmpty.observedDestinations, 0);
  assert.equal(knownEmpty.reportedAiRequests, '0');
  assert.equal(knownEmpty.openRisks, 0);
  assert.equal(knownEmpty.confirmedExposures, null);
  assert.equal(knownEmpty.coverage, 'partial');
  assert.equal(summarizeNetworkOverview([], [], [{ status: 'acknowledged' }], 1).openRisks, 0);
});
