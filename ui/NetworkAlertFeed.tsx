import { ArrowUpRight } from 'lucide-react';
import { badgeTone } from './labels';
import { groupNetworkAlerts } from './network-alert-evidence';
import type { ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { networkAgentHref, networkPageHref } from './network-routes';
import { Link } from './router';

const severityStyle = {
  Critical: badgeTone.danger,
  High: badgeTone.warning,
  Medium: badgeTone.info,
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
      className="card min-w-0 border border-base-content/15 bg-base-100"
      aria-label={overview ? 'Recent alerts' : 'Usage alerts'}
    >
      <div className="card-body gap-0 p-4 sm:p-6">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{overview ? 'Recent alerts' : 'Usage alerts'}</h2>
          {overview && (
            <Link
              href={networkPageHref('alerts', days)}
              className="link link-hover inline-flex items-center gap-1 py-1 text-sm"
            >
              View all alerts <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
          )}
        </div>
        {visible.length === 0 && (
          <p className="text-sm text-base-content/70">
            No {overview ? '' : 'usage '}alerts recorded in this period.
          </p>
        )}
        {visible.length > 0 && (
          <ul className="divide-y divide-base-content/15 border-t border-base-content/15">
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
                  <summary className="w-fit cursor-pointer rounded-sm py-1 font-medium">
                    Evidence and next step
                  </summary>
                  <div className="mt-2 space-y-1 text-base-content/70">
                    <p>{row.source}</p>
                    <p>{row.nextStep}</p>
                    {row.agentId && (
                      <Link href={networkAgentHref(row.agentId, days)} className="link link-hover">
                        View {row.agent} activity
                      </Link>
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
