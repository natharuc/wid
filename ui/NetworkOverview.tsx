import { ArrowUpRight } from 'lucide-react';
import { NetworkCallCards } from './NetworkCallCards';
import { NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { networkPageHref } from './network-routes';
import { NetworkLink } from './NetworkLink';
import { useNetworkReport } from './useNetworkReport';

interface NetworkOverviewMetrics {
  days: ReportDays;
  snapshotCount: number;
  socketObservations: number | null;
  observedApplications: number | null;
  observedDestinations: number | null;
  openRisks: number | null;
  confirmedExposures: null;
  truncatedSnapshots: number;
  attributionSkipped: number;
  latestObservationAt: string | null;
  coverage: 'partial' | 'unknown';
}

const countFormat = new Intl.NumberFormat('en');

function formatCount(value: number | string | null) {
  if (value === null) return 'Unknown';
  return countFormat.format(typeof value === 'string' ? BigInt(value) : value);
}

export function NetworkOverview({
  days,
  onDaysChange,
  timezone,
  revision,
}: {
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
  timezone: string;
  revision: string;
}) {
  const report = useNetworkReport<NetworkOverviewMetrics>(`overview?days=${days}`, revision);
  return (
    <div className="space-y-6">
      <section className="space-y-3" aria-labelledby="network-ai-calls-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="network-ai-calls-heading" className="text-lg font-semibold">
            AI calls
          </h2>
          <NetworkReportWindow value={days} onChange={onDaysChange} />
        </div>
        <NetworkCallCards days={days} revision={revision} />
      </section>
      <section className="space-y-4" aria-labelledby="network-overview-heading">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="network-overview-heading" className="text-lg font-semibold">
            Network overview
          </h2>
          <NetworkLink className="btn btn-outline btn-sm" href={networkPageHref('traffic', days)}>
            View machine traffic
            <ArrowUpRight size={16} aria-hidden="true" />
          </NetworkLink>
        </div>
        {report.loading && <p role="status">Loading network overview…</p>}
        {report.failed && (
          <div className="alert alert-warning alert-soft">
            <p role="status">Could not refresh the network overview.</p>
            <button className="btn btn-outline btn-sm" type="button" onClick={report.refresh}>
              Retry overview
            </button>
          </div>
        )}
        {report.data && <OverviewIndicators metrics={report.data} timezone={timezone} />}
      </section>
    </div>
  );
}

function OverviewIndicators({
  metrics,
  timezone,
}: {
  metrics: NetworkOverviewMetrics;
  timezone: string;
}) {
  return (
    <>
      <dl className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-4">
        <OverviewMetric label="Snapshots" value={metrics.snapshotCount} detail="Retained samples" />
        <OverviewMetric
          label="Observed sockets"
          value={metrics.socketObservations}
          detail="Socket observations across samples"
          href={networkPageHref('connections', metrics.days)}
        />
        <OverviewMetric
          label="Open network alerts"
          value={metrics.openRisks}
          detail="Connections and policy decisions to review"
          href={networkPageHref('alerts', metrics.days)}
        />
        <OverviewMetric
          label="Content exposure"
          value={metrics.confirmedExposures}
          emptyValue="Not assessed"
          detail="Network samples contain connection metadata"
          href={networkPageHref('protection')}
        />
      </dl>
      <div className="rounded-box border border-base-300 bg-base-100 p-4 space-y-3">
        <dl className="flex flex-wrap gap-x-6 gap-y-3 text-sm">
          <OverviewDetail label="Observed applications" value={metrics.observedApplications} />
          <OverviewDetail label="Observed remote IPs" value={metrics.observedDestinations} />
          <OverviewDetail
            label="Truncated snapshots"
            value={metrics.snapshotCount > 0 ? metrics.truncatedSnapshots : null}
          />
          <OverviewDetail
            label="Attributions skipped"
            value={metrics.snapshotCount > 0 ? metrics.attributionSkipped : null}
          />
        </dl>
        <p className="text-sm text-base-content/70">
          {metrics.coverage === 'partial'
            ? 'Partial snapshot coverage.'
            : 'Snapshot coverage unknown.'}
          {metrics.latestObservationAt && (
            <>
              {' Last observed '}
              <time dateTime={metrics.latestObservationAt}>
                {observationTime(metrics.latestObservationAt, timezone)}
              </time>
              .
            </>
          )}
        </p>
      </div>
    </>
  );
}

function OverviewMetric({
  label,
  value,
  detail,
  href,
  emptyValue = 'Unknown',
}: {
  label: string;
  value: string | number | null;
  detail: string;
  href?: string;
  emptyValue?: string;
}) {
  return (
    <div className="stat min-w-0 rounded-box bg-base-100 border border-base-300 p-4">
      <dt className="stat-title text-base-content/70 whitespace-normal text-sm">
        {href ? (
          <NetworkLink href={href} className="link link-hover inline-flex items-center gap-1">
            {label}
            <ArrowUpRight size={14} aria-hidden="true" />
          </NetworkLink>
        ) : (
          label
        )}
      </dt>
      <dd
        className={`stat-value text-2xl break-all ${value === null ? 'text-base-content/70' : 'tabular-nums'}`}
      >
        {value === null ? emptyValue : formatCount(value)}
      </dd>
      <dd className="stat-desc whitespace-normal">{detail}</dd>
    </div>
  );
}

function OverviewDetail({ label, value }: { label: string; value: number | null }) {
  return (
    <div>
      <dt className="text-base-content/70">{label}</dt>
      <dd className="font-medium tabular-nums">{formatCount(value)}</dd>
    </div>
  );
}
