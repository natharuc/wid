import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeMachineTraffic } from '../src/domain/machine-network-traffic.js';
import {
  networkSnapshotSchema,
  type NetworkSnapshot,
  type PhysicalAdapterCounter,
} from '../src/domain/network-snapshot.js';

const firstSession = 'b4e33a67-52a9-4cc7-ac11-80edf3d65bd3';
const nextSession = '1449aa87-7b2b-42c7-abe7-4ac9fba7fc2d';
const snapshotId = 'ca5023e6-ce7c-4b61-a523-bf59f93dac08';
const today = new Date('2026-12-09T15:00:00Z');

function counter(
  adapter: 'a' | 'b',
  receivedBytes: string,
  sentBytes: string,
): PhysicalAdapterCounter {
  return {
    id: adapter.repeat(64),
    label: `Physical adapter ${adapter === 'a' ? 1 : 2}`,
    receivedBytes,
    sentBytes,
  };
}

function snapshot(
  observedAt: string,
  adapterCounters?: PhysicalAdapterCounter[],
  {
    trafficSessionId = firstSession,
    adapterCountersAt,
  }: { trafficSessionId?: string; adapterCountersAt?: string } = {},
): NetworkSnapshot {
  return networkSnapshotSchema.parse({
    observedAt,
    recordedAt: observedAt,
    rows: [],
    truncated: false,
    attributionSkipped: 0,
    id: snapshotId,
    version: 1,
    source: 'windows-socket-snapshot',
    ...(adapterCounters ? { adapterCounters, adapterCountersAt, trafficSessionId } : {}),
  });
}

test('machine traffic measures exact counter deltas and average rates on the adapter clock', () => {
  const snapshots = [
    snapshot('2026-12-09T12:01:22.000Z', [counter('a', '9007199254770993', '180001')], {
      adapterCountersAt: '2026-12-09T12:01:00.000Z',
    }),
    snapshot('2026-12-09T12:00:03.000Z', [counter('a', '9007199254740992', '0')], {
      adapterCountersAt: '2026-12-09T12:00:00.000Z',
    }),
  ];
  const report = summarizeMachineTraffic(snapshots, 'America/Sao_Paulo', 1, today);
  assert.equal(report.counterSampleCount, 2);
  assert.equal(report.firstObservationAt, '2026-12-09T12:00:00.000Z');
  assert.equal(report.lastObservationAt, '2026-12-09T12:01:00.000Z');
  assert.deepEqual(report.adapters[0], {
    id: 'a'.repeat(64),
    label: 'Physical adapter 1',
    downloadBytes: '30001',
    uploadBytes: '180001',
    peakDownloadBitsPerSecond: '4000',
    peakUploadBitsPerSecond: '24000',
    measuredIntervals: 1,
    gapIntervals: 0,
    measuredDurationMs: 60_000,
    hourly: [
      {
        hour: '2026-12-09T12:00:00.000Z',
        downloadBytes: '30001',
        uploadBytes: '180001',
        measuredIntervals: 1,
        peakDownloadBitsPerSecond: '4000',
        peakUploadBitsPerSecond: '24000',
      },
    ],
    intervals: [
      {
        startedAt: '2026-12-09T12:00:00.000Z',
        endedAt: '2026-12-09T12:01:00.000Z',
        durationMs: 60_000,
        downloadBytes: '30001',
        uploadBytes: '180001',
        downloadBitsPerSecond: '4000',
        uploadBitsPerSecond: '24000',
      },
    ],
  });
});

test('gaps from a reset, disconnect, pause, or missing sample preserve uncertainty for each adapter', () => {
  const snapshots = [
    snapshot('2026-12-09T12:00:00.000Z', [counter('a', '100', '100'), counter('b', '100', '100')]),
    snapshot('2026-12-09T12:01:00.000Z', [counter('a', '110', '105')]),
    snapshot('2026-12-09T12:02:00.000Z', [counter('a', '90', '108'), counter('b', '200', '200')]),
    snapshot('2026-12-09T12:03:00.000Z', [counter('a', '95', '109'), counter('b', '215', '225')], {
      trafficSessionId: nextSession,
    }),
    snapshot('2026-12-09T12:05:00.000Z', [counter('a', '100', '115'), counter('b', '225', '235')], {
      trafficSessionId: nextSession,
    }),
    snapshot('2026-12-09T12:06:00.000Z', [counter('a', '100', '115'), counter('b', '233', '236')], {
      trafficSessionId: nextSession,
    }),
  ];
  const [firstAdapter, secondAdapter] = summarizeMachineTraffic(
    snapshots,
    'UTC',
    1,
    today,
  ).adapters;
  assert.equal(firstAdapter.gapIntervals, 3);
  assert.equal(firstAdapter.measuredIntervals, 2);
  assert.equal(firstAdapter.downloadBytes, '10');
  assert.equal(firstAdapter.uploadBytes, '5');
  assert.equal(firstAdapter.intervals[1].downloadBytes, '0');
  assert.equal(secondAdapter.gapIntervals, 4);
  assert.equal(secondAdapter.measuredIntervals, 1);
  assert.equal(secondAdapter.downloadBytes, '8');
  assert.equal(secondAdapter.uploadBytes, '1');
});

test('the local report day and hourly buckets follow the selected timezone', () => {
  const boundary = [
    snapshot('2026-12-09T02:59:00.000Z', [counter('a', '10', '10')]),
    snapshot('2026-12-09T03:00:00.000Z', [counter('a', '11', '11')]),
  ];
  const firstSample = summarizeMachineTraffic(boundary, 'America/Sao_Paulo', 1, today);
  assert.equal(firstSample.snapshotCount, 1);
  assert.equal(firstSample.counterSampleCount, 1);
  assert.equal(firstSample.adapters[0].uploadBytes, null);
  assert.equal(firstSample.adapters[0].peakDownloadBitsPerSecond, null);

  const snapshots = [
    snapshot('2026-12-09T10:29:00.000Z', [counter('a', '80', '2')]),
    snapshot('2026-12-09T10:30:00.000Z', [counter('a', '90', '3')]),
    snapshot('2026-12-09T10:31:00.000Z', [counter('a', '99', '4')]),
  ];
  assert.deepEqual(
    summarizeMachineTraffic(snapshots, 'Asia/Kolkata', 1, today).adapters[0].hourly.map(
      ({ hour, downloadBytes }) => ({ hour, downloadBytes }),
    ),
    [
      { hour: '2026-12-09T09:30:00.000Z', downloadBytes: '10' },
      { hour: '2026-12-09T10:30:00.000Z', downloadBytes: '9' },
    ],
  );
});

test('legacy socket snapshots have no byte measurements', () => {
  const report = summarizeMachineTraffic([snapshot('2026-12-09T12:00:00.000Z')], 'UTC', 1, today);
  assert.equal(report.snapshotCount, 1);
  assert.equal(report.counterSampleCount, 0);
  assert.equal(report.firstObservationAt, null);
  assert.equal(report.lastObservationAt, null);
  assert.deepEqual(report.adapters, []);
});
