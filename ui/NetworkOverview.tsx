import { ArrowUpRight } from 'lucide-react';
import { alertTone } from './labels';
import { NetworkCallCards } from './NetworkCallCards';
import { NetworkAlertFeed } from './NetworkAlertFeed';
import type { CallAgentSummary } from '../src/domain/ai-call-dashboard';
import type {
  ContentAlert,
  ContentProtectionMode,
  PromptProtectionAgent,
} from '../src/domain/content-alert';
import { PromptCoverage } from './ContentAlerts';
import type { NetworkFinding } from '../src/domain/network-risk';
import type { AiUsageAlert } from '../src/domain/ai-usage-alert';
import { NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { networkPageHref } from './network-routes';
import { Link } from './router';
import { useNetworkReport } from './useNetworkReport';

interface NetworkOverviewMetrics {
  days: ReportDays;
  snapshotCount: number;
  socketObservations: number | null;
  observedApplications: number | null;
  observedDestinations: number | null;
  openRisks: number | null;
  truncatedSnapshots: number;
  attributionSkipped: number;
  latestObservationAt: string | null;
  coverage: 'partial' | 'unknown';
}

interface NetworkMonitoringReport {
  agents: CallAgentSummary[];
  connectionNotices: NetworkFinding[];
  contentAlerts: ContentAlert[];
  usageAlerts: AiUsageAlert[];
  promptModes?: Record<PromptProtectionAgent, ContentProtectionMode>;
  metrics: NetworkOverviewMetrics;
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
  const report = useNetworkReport<NetworkMonitoringReport>(`monitoring?days=${days}`, revision);
  const data = report.data;
  const measuredAgents = data?.agents.filter(({ requests }) => requests !== null).length ?? 0;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="network-ai-usage-heading" className="text-xl font-semibold">
            AI usage by agent
          </h2>
          {data && data.agents.length > 0 && (
            <p className="text-sm text-base-content/70">
              {measuredAgents} of {data.agents.length} agents with request counts
            </p>
          )}
        </div>
        <NetworkReportWindow value={days} onChange={onDaysChange} />
      </div>
      {report.loading && (
        <p role="status" className="text-sm">
          Loading AI usage and alerts…
        </p>
      )}
      {report.failed && (
        <div className={`alert ${alertTone.warning}`}>
          <p role="status">Could not refresh AI usage and alerts.</p>
          <button className="btn btn-outline btn-sm" type="button" onClick={report.refresh}>
            Retry
          </button>
        </div>
      )}
      {data && (
        <>
          <div className="grid items-start gap-5 xl:grid-cols-12">
            <section aria-labelledby="network-ai-usage-heading" className="min-w-0 xl:col-span-7">
              <NetworkCallCards days={days} agents={data.agents} />
            </section>
            <div className="min-w-0 xl:col-span-5">
              <NetworkAlertFeed evidence={data} days={days} timezone={timezone} overview />
              {data.promptModes && (
                <details className="mt-3 rounded-box border border-base-content/15 bg-base-100 p-3 text-sm">
                  <summary className="cursor-pointer py-1 font-medium">
                    Prompt check coverage
                  </summary>
                  <div className="mt-3">
                    <PromptCoverage modes={data.promptModes} />
                  </div>
                </details>
              )}
            </div>
          </div>
          <section className="space-y-3" aria-labelledby="network-overview-heading">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 id="network-overview-heading" className="text-base font-semibold">
                Connection coverage
              </h3>
              <Link className="btn btn-ghost btn-sm" href={networkPageHref('traffic', days)}>
                View machine traffic <ArrowUpRight size={16} aria-hidden="true" />
              </Link>
            </div>
            <OverviewIndicators metrics={data.metrics} timezone={timezone} />
          </section>
        </>
      )}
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
      <dl className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 lg:grid-cols-3">
        <OverviewMetric
          label="Snapshots"
          value={metrics.snapshotCount}
          detail="At most 240, which is four hours"
        />
        <OverviewMetric
          label="Observed sockets"
          value={metrics.socketObservations}
          detail="Socket observations across samples"
          href={networkPageHref('connections', metrics.days)}
        />
        <OverviewMetric
          label="Open connection notices"
          value={metrics.openRisks}
          detail="New destinations and network policy flags"
          href={networkPageHref('alerts', metrics.days)}
        />
      </dl>
      <div className="rounded-box border border-base-content/15 bg-base-100 p-4 space-y-3">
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
    <div className="stat min-w-0 rounded-box bg-base-100 border border-base-content/15 p-4">
      <dt className="stat-title text-base-content/70 whitespace-normal text-sm">
        {href ? (
          <Link href={href} className="link link-hover inline-flex items-center gap-1 py-1">
            {label}
            <ArrowUpRight size={14} aria-hidden="true" />
          </Link>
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
