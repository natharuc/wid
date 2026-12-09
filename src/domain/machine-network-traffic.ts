import {
  networkSnapshotIntervalMs,
  type NetworkSnapshot,
  type PhysicalAdapterCounter,
} from './network-snapshot.js';
import { localDay, reportWindow } from './time.js';

const maximumIntervalMs = networkSnapshotIntervalMs * 1.5;

export interface MachineTrafficInterval {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  downloadBytes: string;
  uploadBytes: string;
  downloadBitsPerSecond: string;
  uploadBitsPerSecond: string;
}

interface TrafficTotals {
  downloadBytes: string;
  uploadBytes: string;
  peakDownloadBitsPerSecond: string;
  peakUploadBitsPerSecond: string;
  measuredIntervals: number;
}

export interface MachineTrafficHour extends TrafficTotals {
  hour: string;
}

export interface MachineTrafficAdapter {
  id: string;
  label: string;
  downloadBytes: string | null;
  uploadBytes: string | null;
  peakDownloadBitsPerSecond: string | null;
  peakUploadBitsPerSecond: string | null;
  measuredIntervals: number;
  gapIntervals: number;
  measuredDurationMs: number;
  hourly: MachineTrafficHour[];
  intervals: MachineTrafficInterval[];
}

export interface MachineNetworkTrafficReport {
  timezone: string;
  days: number;
  source: 'windows-physical-adapter-counters';
  snapshotCount: number;
  counterSampleCount: number;
  firstObservationAt: string | null;
  lastObservationAt: string | null;
  adapters: MachineTrafficAdapter[];
}

interface AdapterHistory {
  id: string;
  label: string;
  gapIntervals: number;
  intervals: MachineTrafficInterval[];
}

function trafficObservedAt(snapshot: NetworkSnapshot) {
  return snapshot.adapterCountersAt ?? snapshot.observedAt;
}

function measureInterval(
  previous: NetworkSnapshot,
  current: NetworkSnapshot,
  earlierCounter: PhysicalAdapterCounter | undefined,
  laterCounter: PhysicalAdapterCounter | undefined,
): MachineTrafficInterval | undefined {
  if (
    !earlierCounter ||
    !laterCounter ||
    !previous.trafficSessionId ||
    previous.trafficSessionId !== current.trafficSessionId
  )
    return undefined;
  const startedAt = trafficObservedAt(previous);
  const endedAt = trafficObservedAt(current);
  const durationMs = Date.parse(endedAt) - Date.parse(startedAt);
  if (durationMs <= 0 || durationMs > maximumIntervalMs) return undefined;

  const downloadBytes = BigInt(laterCounter.receivedBytes) - BigInt(earlierCounter.receivedBytes);
  const uploadBytes = BigInt(laterCounter.sentBytes) - BigInt(earlierCounter.sentBytes);
  if (downloadBytes < 0n || uploadBytes < 0n) return undefined;
  const elapsed = BigInt(durationMs);
  return {
    startedAt,
    endedAt,
    durationMs,
    downloadBytes: downloadBytes.toString(),
    uploadBytes: uploadBytes.toString(),
    downloadBitsPerSecond: ((downloadBytes * 8_000n) / elapsed).toString(),
    uploadBitsPerSecond: ((uploadBytes * 8_000n) / elapsed).toString(),
  };
}

function adapterHistories(snapshots: readonly NetworkSnapshot[]) {
  const histories = new Map<string, AdapterHistory>();
  let previous: NetworkSnapshot | undefined;
  let earlier = new Map<string, PhysicalAdapterCounter>();
  for (const current of snapshots) {
    const later = new Map(current.adapterCounters?.map((counter) => [counter.id, counter]));
    for (const { id, label } of later.values()) {
      const history = histories.get(id);
      if (history) history.label = label;
      else histories.set(id, { id, label, gapIntervals: 0, intervals: [] });
    }
    if (previous) {
      for (const id of new Set([...earlier.keys(), ...later.keys()])) {
        const history = histories.get(id)!;
        const interval = measureInterval(previous, current, earlier.get(id), later.get(id));
        if (interval) history.intervals.push(interval);
        else history.gapIntervals++;
      }
    }
    previous = current;
    earlier = later;
  }
  return [...histories.values()];
}

function summarizeIntervals(intervals: readonly MachineTrafficInterval[]): TrafficTotals {
  let downloadBytes = 0n;
  let uploadBytes = 0n;
  let peakDownloadBitsPerSecond = 0n;
  let peakUploadBitsPerSecond = 0n;
  for (const interval of intervals) {
    downloadBytes += BigInt(interval.downloadBytes);
    uploadBytes += BigInt(interval.uploadBytes);
    const downloadRate = BigInt(interval.downloadBitsPerSecond);
    const uploadRate = BigInt(interval.uploadBitsPerSecond);
    if (downloadRate > peakDownloadBitsPerSecond) peakDownloadBitsPerSecond = downloadRate;
    if (uploadRate > peakUploadBitsPerSecond) peakUploadBitsPerSecond = uploadRate;
  }
  return {
    downloadBytes: downloadBytes.toString(),
    uploadBytes: uploadBytes.toString(),
    peakDownloadBitsPerSecond: peakDownloadBitsPerSecond.toString(),
    peakUploadBitsPerSecond: peakUploadBitsPerSecond.toString(),
    measuredIntervals: intervals.length,
  };
}

function intervalsByHour(intervals: readonly MachineTrafficInterval[], timezone: string) {
  const minuteFormat = new Intl.DateTimeFormat('en-US', { minute: 'numeric', timeZone: timezone });
  const buckets = new Map<string, MachineTrafficInterval[]>();
  for (const interval of intervals) {
    // A sample ending exactly on the hour belongs to the hour that just ended.
    const ending = new Date(Date.parse(interval.endedAt) - 1);
    const minute = minuteFormat.formatToParts(ending).find((part) => part.type === 'minute');
    const hour = new Date(
      ending.getTime() -
        Number(minute?.value ?? 0) * 60_000 -
        ending.getUTCSeconds() * 1_000 -
        ending.getUTCMilliseconds(),
    ).toISOString();
    const bucket = buckets.get(hour);
    if (bucket) bucket.push(interval);
    else buckets.set(hour, [interval]);
  }
  return [...buckets].map(([hour, readings]) => ({ hour, ...summarizeIntervals(readings) }));
}

export function summarizeMachineTraffic(
  snapshots: readonly NetworkSnapshot[],
  timezone: string,
  days: number,
  now = new Date(),
): MachineNetworkTrafficReport {
  const { firstDay, lastDay } = reportWindow(days, timezone, now);
  const selected = snapshots
    .filter((snapshot) => {
      const day = localDay(trafficObservedAt(snapshot), timezone);
      return day >= firstDay && day <= lastDay;
    })
    .sort((a, b) => trafficObservedAt(a).localeCompare(trafficObservedAt(b)));
  const counterSamples = selected.filter(({ adapterCounters }) => adapterCounters?.length);
  const firstCounterSample = counterSamples[0];
  const lastCounterSample = counterSamples.at(-1);
  const adapters = adapterHistories(selected).map(({ id, label, gapIntervals, intervals }) => {
    const totals = intervals.length ? summarizeIntervals(intervals) : undefined;
    return {
      id,
      label,
      downloadBytes: totals?.downloadBytes ?? null,
      uploadBytes: totals?.uploadBytes ?? null,
      peakDownloadBitsPerSecond: totals?.peakDownloadBitsPerSecond ?? null,
      peakUploadBitsPerSecond: totals?.peakUploadBitsPerSecond ?? null,
      measuredIntervals: intervals.length,
      gapIntervals,
      measuredDurationMs: intervals.reduce((total, { durationMs }) => total + durationMs, 0),
      hourly: intervalsByHour(intervals, timezone),
      intervals,
    };
  });
  return {
    timezone,
    days,
    source: 'windows-physical-adapter-counters',
    snapshotCount: selected.length,
    counterSampleCount: counterSamples.length,
    firstObservationAt: firstCounterSample ? trafficObservedAt(firstCounterSample) : null,
    lastObservationAt: lastCounterSample ? trafficObservedAt(lastCounterSample) : null,
    adapters: adapters.sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id)),
  };
}
