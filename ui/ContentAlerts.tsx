import type {
  ContentAlert,
  ContentProtectionMode,
  PromptProtectionAgent,
} from '../src/domain/content-alert';
import {
  describeAlertMatch,
  describeRedactedMatch,
  promptProtectionAgentLabels,
} from '../src/domain/content-alert';
import { NetworkLink } from './NetworkLink';
import { networkPageHref } from './network-routes';
import type { ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { useNetworkReport } from './useNetworkReport';

interface ContentAlertReport {
  modes: Record<PromptProtectionAgent, ContentProtectionMode>;
  alerts: ContentAlert[];
}

const severityBadge = {
  Critical: 'badge-error',
  High: 'badge-warning',
  Medium: 'badge-info',
};

export function ContentAlerts({
  days,
  timezone,
  agent,
  compact = false,
}: {
  days: ReportDays;
  timezone: string;
  agent?: PromptProtectionAgent;
  compact?: boolean;
}) {
  const agentFilter = agent ? `&agent=${agent}` : '';
  const report = useNetworkReport<ContentAlertReport>(`content-alerts?days=${days}${agentFilter}`);
  const alerts = report.data?.alerts ?? [];
  const priorityCount = alerts.filter(({ matches }) =>
    matches.some((match) => {
      const severity = describeAlertMatch(match)?.severity;
      return severity === 'Critical' || severity === 'High';
    }),
  ).length;
  const displayed = compact ? alerts.slice(0, 2) : alerts;
  return (
    <section className="card border border-base-300 bg-base-100" aria-label="Content alerts">
      <div className="card-body gap-3 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="card-title">Sensitive content</h3>
          {compact && (
            <NetworkLink href={networkPageHref('alerts', days)} className="btn btn-outline btn-sm">
              View alerts
            </NetworkLink>
          )}
        </div>
        {report.loading && (
          <p role="status" className="text-sm">
            Loading content alerts…
          </p>
        )}
        {report.failed && (
          <p role="status" className="text-sm text-warning">
            Could not refresh content alerts.
          </p>
        )}
        {report.data && (
          <>
            <dl className="flex flex-wrap gap-x-8 gap-y-2">
              <div>
                <dt className="text-sm text-base-content/70">Prompts flagged</dt>
                <dd className="text-xl font-semibold tabular-nums">{alerts.length}</dd>
              </div>
              <div>
                <dt className="text-sm text-base-content/70">High or critical</dt>
                <dd
                  className={`text-xl font-semibold tabular-nums ${priorityCount ? 'text-error' : ''}`}
                >
                  {priorityCount}
                </dd>
              </div>
            </dl>
            <PromptCoverage modes={report.data.modes} agent={agent} />
            {alerts.length === 0 && (
              <p className="text-sm text-base-content/70">
                No content alerts recorded in this period.
              </p>
            )}
          </>
        )}
        {displayed.length > 0 && (
          <ul className="divide-y divide-base-300">
            {displayed.map((alert) => (
              <li key={alert.id} className="space-y-2 py-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                  <span className="font-medium">{promptProtectionAgentLabels[alert.agent]}</span>
                  <time dateTime={alert.observedAt} className="text-base-content/70">
                    {observationTime(alert.observedAt, timezone)}
                  </time>
                  <span className="badge badge-ghost">
                    {alert.outcome === 'blocked' ? 'Block requested' : 'Flagged before sending'}
                  </span>
                </div>
                <ul className="space-y-3">
                  {alert.matches.flatMap((match) => {
                    const details = describeAlertMatch(match);
                    return details
                      ? [
                          <li key={details.ruleId} className="space-y-1 text-sm">
                            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                              <span
                                className={`badge badge-soft badge-sm ${severityBadge[details.severity]}`}
                              >
                                {details.severity}
                              </span>
                              <span className="font-medium">
                                {details.cpfContext === 'self' && details.category === 'cpf'
                                  ? 'Possible disclosure of your CPF'
                                  : details.label}
                              </span>
                              <span className="text-base-content/70">
                                {details.count} {details.count === 1 ? 'match' : 'matches'}
                              </span>
                            </div>
                            <blockquote className="rounded border border-base-300 bg-base-200/40 px-3 py-2 font-mono break-words">
                              <span className="sr-only">Redacted message preview </span>
                              {describeRedactedMatch(details)}
                            </blockquote>
                            <p className="text-base-content/70">{details.review}</p>
                          </li>,
                        ]
                      : [];
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function PromptCoverage({
  modes,
  agent,
}: {
  modes: ContentAlertReport['modes'];
  agent?: PromptProtectionAgent;
}) {
  const clients: PromptProtectionAgent[] = agent ? [agent] : ['codex', 'claude'];
  return (
    <ul
      aria-label="Prompt check coverage"
      className="flex flex-wrap gap-x-6 gap-y-2 border-y border-base-300 py-3 text-sm"
    >
      {clients.map((client) => (
        <li key={client} className="flex flex-wrap items-baseline gap-1.5">
          <span className="font-medium">{promptProtectionAgentLabels[client]}</span>
          <span className="text-base-content/70">
            {modes[client] === 'off'
              ? 'Prompt checks off'
              : modes[client] === 'alert'
                ? 'Alert mode configured'
                : 'Critical blocking configured'}
          </span>
        </li>
      ))}
      {agent !== 'codex' && (
        <li className="flex flex-wrap items-baseline gap-1.5">
          <span className="font-medium">Claude Chat</span>
          <span className="text-base-content/70">Prompt checks unavailable</span>
        </li>
      )}
    </ul>
  );
}
