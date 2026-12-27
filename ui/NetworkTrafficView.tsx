import { ArrowDownToLine, ArrowUpFromLine } from 'lucide-react';
import { useState } from 'react';
import type {
  MachineNetworkTrafficReport,
  MachineTrafficAdapter,
  MachineTrafficInterval,
} from '../src/domain/machine-network-traffic';
import { alertTone } from './labels';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { useNetworkReport } from './useNetworkReport';

const byteUnits = ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB'];
const rateUnits = ['b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s', 'Pb/s', 'Eb/s'];
const decimalFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

function formatMagnitude(value: string | null, units: readonly string[]) {
  if (value === null) return 'Unmeasured';
  const count = BigInt(value);
  let unit = 0;
  let scale = 1n;
  while (unit < units.length - 1 && count >= scale * 1000n) {
    unit++;
    scale *= 1000n;
  }
  const tenths = (count * 10n + scale / 2n) / scale;
  return `${decimalFormat.format(Number(tenths) / 10)} ${units[unit]}`;
}

function measuredTime(milliseconds: number) {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hr ${minutes % 60} min`;
}

function Timestamp({ instant, format }: { instant: string; format: Intl.DateTimeFormat }) {
  return <time dateTime={instant}>{format.format(new Date(instant))}</time>;
}

export function NetworkTrafficView({
  days,
  onDaysChange,
  timezone,
}: {
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
  timezone: string;
}) {
  const traffic = useNetworkReport<MachineNetworkTrafficReport>(`traffic?days=${days}`);

  return (
    <section className="space-y-4" aria-labelledby="traffic-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold" id="traffic-heading">
            Machine traffic
          </h2>
          <p className="text-sm text-base-content/70">
            Physical adapter counters include traffic from all apps using that adapter.
          </p>
        </div>
        <NetworkReportWindow value={days} onChange={onDaysChange} />
      </div>
      {traffic.loading && <p role="status">Loading traffic measurements…</p>}
      {traffic.failed && (
        <div className={`alert ${alertTone.warning}`}>
          <p role="status">Could not refresh traffic measurements.</p>
          <button className="btn btn-outline btn-sm" type="button" onClick={traffic.refresh}>
            Retry traffic report
          </button>
        </div>
      )}
      {traffic.data && <NetworkTrafficReport report={traffic.data} timezone={timezone} />}
    </section>
  );
}

export function NetworkTrafficReport({
  report,
  timezone,
}: {
  report: MachineNetworkTrafficReport;
  timezone: string;
}) {
  const [adapterId, setAdapterId] = useState('');
  const { adapters, counterSampleCount, firstObservationAt, lastObservationAt, snapshotCount } =
    report;
  const adapter = adapters.find(({ id }) => id === adapterId) ?? adapters[0];
  if (!adapter) {
    return (
      <div className="card bg-base-100 border border-base-content/15">
        <div className="card-body p-4 sm:p-6">
          <p className="font-medium">No adapter readings in this window.</p>
          <p className="text-sm text-base-content/70">
            Traffic measurement starts when the collector receives consecutive readings from an
            active physical adapter.
          </p>
        </div>
      </div>
    );
  }

  const format = new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone: timezone,
  });
  const coverage = `${counterSampleCount} of ${snapshotCount} snapshots included adapter readings.`;

  return (
    <>
      <section
        className="card bg-base-100 border border-base-content/15"
        aria-labelledby="traffic-adapter-heading"
      >
        <div className="card-body gap-3 p-4 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="card-title text-base" id="traffic-adapter-heading">
              {adapter.label}
            </h3>
            {adapters.length > 1 && (
              <label className="flex flex-wrap items-center gap-2 text-sm">
                <span>Adapter</span>
                <select
                  className="select select-sm w-auto max-w-full"
                  value={adapter.id}
                  onChange={(event) => setAdapterId(event.target.value)}
                >
                  {adapters.map(({ id, label }) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <dl className="grid gap-2 md:grid-cols-2">
            <TrafficMetric
              direction="download"
              bytes={adapter.downloadBytes}
              peak={adapter.peakDownloadBitsPerSecond}
              intervals={adapter.intervals}
              format={format}
            />
            <TrafficMetric
              direction="upload"
              bytes={adapter.uploadBytes}
              peak={adapter.peakUploadBitsPerSecond}
              intervals={adapter.intervals}
              format={format}
            />
          </dl>
          <dl className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            <CoverageItem label="Measured time" value={measuredTime(adapter.measuredDurationMs)} />
            <CoverageItem label="Measured intervals" value={adapter.measuredIntervals} />
            <CoverageItem label="Skipped intervals" value={adapter.gapIntervals} />
          </dl>
          <p className="text-sm text-base-content/70">{coverage}</p>
          {firstObservationAt && lastObservationAt && (
            <p className="text-sm text-base-content/70">
              Adapter readings from <Timestamp instant={firstObservationAt} format={format} />
              {' to '}
              <Timestamp instant={lastObservationAt} format={format} />.
            </p>
          )}
          {adapter.measuredIntervals === 0 && (
            <p className="text-sm text-base-content/70">
              Waiting for two consecutive readings on the selected adapter.
            </p>
          )}
        </div>
      </section>
      {adapter.measuredIntervals > 0 && (
        <TrafficTimeline key={`${adapter.id}:${report.days}`} adapter={adapter} format={format} />
      )}
    </>
  );
}

function CoverageItem({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <dt className="text-base-content/70">{label}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function TrafficMetric({
  direction,
  bytes,
  peak,
  intervals,
  format,
}: {
  direction: 'download' | 'upload';
  bytes: string | null;
  peak: string | null;
  intervals: readonly MachineTrafficInterval[];
  format: Intl.DateTimeFormat;
}) {
  const isDownload = direction === 'download';
  const Icon = isDownload ? ArrowDownToLine : ArrowUpFromLine;
  const peakInterval = intervals.find(
    (interval) =>
      (isDownload ? interval.downloadBitsPerSecond : interval.uploadBitsPerSecond) === peak,
  );
  return (
    <div className="stat min-w-0 rounded-box border border-base-content/15 bg-base-200/55 p-4">
      <dt className="stat-title flex items-center gap-2 text-base-content/70">
        <Icon
          size={16}
          aria-hidden="true"
          className={isDownload ? 'text-primary' : 'text-secondary'}
        />
        {isDownload ? 'Downloaded' : 'Uploaded'}
      </dt>
      <dd className="stat-value text-2xl tabular-nums break-words">
        {formatMagnitude(bytes, byteUnits)}
      </dd>
      {peak !== null && (
        <dd className="stat-desc break-words whitespace-normal">
          <span className="font-medium">Peak interval rate {formatMagnitude(peak, rateUnits)}</span>
          {peakInterval && (
            <span className="block">
              <Timestamp instant={peakInterval.startedAt} format={format} />
              {' to '}
              <Timestamp instant={peakInterval.endedAt} format={format} />
            </span>
          )}
        </dd>
      )}
    </div>
  );
}

function TrafficTimeline({
  adapter,
  format,
}: {
  adapter: MachineTrafficAdapter;
  format: Intl.DateTimeFormat;
}) {
  const hours = [...adapter.hourly].reverse();
  let maximumBytes = 0n;
  for (const hour of hours) {
    const down = BigInt(hour.downloadBytes);
    const up = BigInt(hour.uploadBytes);
    if (down > maximumBytes) maximumBytes = down;
    if (up > maximumBytes) maximumBytes = up;
  }

  return (
    <NetworkReportTable
      title="Hourly traffic"
      rows={hours}
      rowKey={({ hour }) => hour}
      emptyMessage="No measured hourly traffic in this window."
      columns={[
        { label: 'Hour', cell: ({ hour }) => <Timestamp instant={hour} format={format} /> },
        {
          label: 'Downloaded',
          cell: ({ downloadBytes }) => (
            <TrafficBar
              bytes={downloadBytes}
              maximumBytes={maximumBytes}
              color="progress-primary"
            />
          ),
        },
        {
          label: 'Uploaded',
          cell: ({ uploadBytes }) => (
            <TrafficBar
              bytes={uploadBytes}
              maximumBytes={maximumBytes}
              color="progress-secondary"
            />
          ),
        },
        {
          label: 'Peak download',
          cell: ({ peakDownloadBitsPerSecond }) =>
            formatMagnitude(peakDownloadBitsPerSecond, rateUnits),
        },
        {
          label: 'Peak upload',
          cell: ({ peakUploadBitsPerSecond }) =>
            formatMagnitude(peakUploadBitsPerSecond, rateUnits),
        },
        { label: 'Intervals', cell: ({ measuredIntervals }) => measuredIntervals },
      ]}
    />
  );
}

function TrafficBar({
  bytes,
  maximumBytes,
  color,
}: {
  bytes: string;
  maximumBytes: bigint;
  color: 'progress-primary' | 'progress-secondary';
}) {
  const scaled = maximumBytes === 0n ? 0 : Number((BigInt(bytes) * 1000n) / maximumBytes);
  return (
    <div className="grid min-w-24 gap-1">
      <span className="tabular-nums">{formatMagnitude(bytes, byteUnits)}</span>
      <progress
        className={`progress ${color} h-1 w-full`}
        value={scaled}
        max={1000}
        aria-hidden="true"
      />
    </div>
  );
}
