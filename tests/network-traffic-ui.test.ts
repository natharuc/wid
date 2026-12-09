import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MachineNetworkTrafficReport,
  MachineTrafficAdapter,
  MachineTrafficInterval,
} from '../src/domain/machine-network-traffic.js';
import { NetworkTrafficReport } from '../ui/NetworkTrafficView.js';

const timezone = 'America/Sao_Paulo';
const interval: MachineTrafficInterval = {
  startedAt: '2026-12-09T15:30:00.000Z',
  endedAt: '2026-12-09T15:31:00.000Z',
  durationMs: 60_000,
  downloadBytes: '0',
  uploadBytes: '15000000',
  downloadBitsPerSecond: '0',
  uploadBitsPerSecond: '2000000',
};

const adapter: MachineTrafficAdapter = {
  id: 'adapter-1',
  label: 'Ethernet',
  downloadBytes: interval.downloadBytes,
  uploadBytes: interval.uploadBytes,
  peakDownloadBitsPerSecond: interval.downloadBitsPerSecond,
  peakUploadBitsPerSecond: interval.uploadBitsPerSecond,
  measuredIntervals: 1,
  gapIntervals: 0,
  measuredDurationMs: interval.durationMs,
  hourly: [
    {
      hour: '2026-12-09T15:00:00.000Z',
      downloadBytes: interval.downloadBytes,
      uploadBytes: interval.uploadBytes,
      peakDownloadBitsPerSecond: interval.downloadBitsPerSecond,
      peakUploadBitsPerSecond: interval.uploadBitsPerSecond,
      measuredIntervals: 1,
    },
  ],
  intervals: [interval],
};

function renderTraffic(...adapters: MachineTrafficAdapter[]) {
  const report: MachineNetworkTrafficReport = {
    timezone,
    days: 1,
    source: 'windows-physical-adapter-counters',
    snapshotCount: 3,
    counterSampleCount: 2,
    firstObservationAt: interval.startedAt,
    lastObservationAt: interval.endedAt,
    adapters,
  };
  return renderToStaticMarkup(createElement(NetworkTrafficReport, { report, timezone }));
}

test('traffic report preserves measured zero, formats rates and provides the peak interval', () => {
  const markup = renderTraffic(adapter, { ...adapter, id: 'adapter-2', label: 'Wi-Fi' });

  assert.match(markup, /<option[^>]*value="adapter-2"[^>]*>Wi-Fi<\/option>/);
  assert.match(markup, />0 B</);
  assert.match(markup, />15 MB</);
  assert.match(markup, /Peak interval rate 2 Mb\/s/);
  assert.match(markup, /<time datetime="2026-12-09T15:30:00.000Z"/i);
  assert.match(markup, /2 of 3 snapshots included adapter readings/);
  assert.match(markup, /Hourly traffic/);
});

test('traffic report distinguishes missing readings from a measured zero', () => {
  const markup = renderTraffic({
    ...adapter,
    downloadBytes: null,
    uploadBytes: null,
    peakDownloadBitsPerSecond: null,
    peakUploadBitsPerSecond: null,
    measuredIntervals: 0,
    measuredDurationMs: 0,
    hourly: [],
    intervals: [],
  });

  assert.match(markup, /Unmeasured/);
  assert.doesNotMatch(markup, />0 B</);
  assert.match(renderTraffic(), /No adapter readings in this window/);
});
