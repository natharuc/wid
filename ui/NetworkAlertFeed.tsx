import { ArrowUpRight } from 'lucide-react';
import { groupNetworkAlerts } from './network-alert-evidence';
import type { ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { networkAgentHref, networkPageHref } from './network-routes';
import { NetworkLink } from './NetworkLink';

const severityStyle = {
  Critical: 'badge-error badge-soft',
  High: 'badge-warning badge-soft',
  Medium: 'badge-info badge-soft',
  Low: 'badge-outline',
  Info: 'badge-ghost',
};

export function NetworkAlertFeed({
  evidence,
  days,
  timezone,
  overview = false,
}: {
  evidence: Parameters<typeof groupNetworkAlerts>[0];
  days: ReportDays;
  timezone: string;
  overview?: boolean;
}) {
  const groups = groupNetworkAlerts(evidence, timezone);
  const visible = overview ? groups.slice(0, 5) : groups;
  return (
    <section
      className="card min-w-0 border border-base-300 bg-base-100"
      aria-label={overview ? 'Recent alerts' : 'Usage alerts'}
    >
      <div className="card-body gap-0 p-4 sm:p-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{overview ? 'Recent alerts' : 'Usage alerts'}</h3>
          {overview && (
            <NetworkLink
              href={networkPageHref('alerts', days)}
              className="link link-hover inline-flex items-center gap-1 text-sm"
            >
              View all alerts <ArrowUpRight size={14} aria-hidden="true" />
            </NetworkLink>
          )}
        </div>
        {visible.length === 0 && (
          <p className="text-sm text-base-content/70">
            No {overview ? '' : 'usage '}alerts recorded in this period.
          </p>
        )}
        {visible.length > 0 && (
          <ul className="divide-y divide-base-300 border-t border-base-300">
            {visible.map((row) => (
              <li key={row.key} className="space-y-1.5 py-3 last:pb-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={`badge badge-sm ${severityStyle[row.severity]}`}>
                    {row.severity}
                  </span>
                  <h4 className="text-sm font-semibold">{row.title}</h4>
                  {row.occurrences > 1 && (
                    <span className="text-xs text-base-content/70">
                      {row.occurrences} observations
                    </span>
                  )}
                </div>
                <p className="text-sm">{row.reason}</p>
                {row.preview && (
                  <p className="wrap-anywhere font-mono text-xs text-base-content/70">
                    {row.preview}
                  </p>
                )}
                <p className="text-xs text-base-content/70">
                  {row.agent} · {row.kind} ·{' '}
                  <time dateTime={row.observedAt}>{observationTime(row.observedAt, timezone)}</time>
                </p>
                <details className="text-sm">
                  <summary className="w-fit cursor-pointer rounded-sm font-medium">
                    Evidence and next step
                  </summary>
                  <div className="mt-2 space-y-1 text-base-content/70">
                    <p>{row.source}</p>
                    <p>{row.nextStep}</p>
                    {row.agentId && (
                      <NetworkLink
                        href={networkAgentHref(row.agentId, days)}
                        className="link link-hover"
                      >
                        View {row.agent} activity
                      </NetworkLink>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
