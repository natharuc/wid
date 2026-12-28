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
import { badgeTone, textTone } from './labels';
import type { ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { useNetworkReport } from './useNetworkReport';
import { useNetworkWrite } from './useNetworkWrite';

interface ContentAlertReport {
  modes: Record<PromptProtectionAgent, ContentProtectionMode>;
  alerts: ContentAlert[];
}

const severityBadge = {
  Critical: badgeTone.danger,
  High: badgeTone.warning,
  Medium: badgeTone.info,
};

export function ContentAlerts({
  days,
  timezone,
  agent,
}: {
  days: ReportDays;
  timezone: string;
  agent?: PromptProtectionAgent;
}) {
  const agentFilter = agent ? `&agent=${agent}` : '';
  const report = useNetworkReport<ContentAlertReport>(`content-alerts?days=${days}${agentFilter}`);
  const update = useNetworkWrite();
  const alerts = report.data?.alerts ?? [];
  const open = alerts.filter(({ reviewedAt }) => !reviewedAt);
  const reviewed = alerts.filter(({ reviewedAt }) => reviewedAt);
  const priorityCount = open.filter(({ matches }) =>
    matches.some((match) => {
      const severity = describeAlertMatch(match)?.severity;
      return severity === 'Critical' || severity === 'High';
    }),
  ).length;

  async function review(selected: ContentAlert[], state: boolean) {
    await update.save('content-alerts/review', {
      ids: selected.map(({ id }) => id),
      reviewed: state,
    });
    report.refresh();
  }

  return (
    <section className="card border border-base-content/15 bg-base-100" aria-label="Content alerts">
      <div className="card-body gap-3 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="card-title">Sensitive content</h2>
          {open.length > 1 && (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={update.busy}
              onClick={() => void review(open, true)}
            >
              Mark all as reviewed
            </button>
          )}
        </div>
        {update.error && (
          <p role="alert" className={`text-sm ${textTone.danger}`}>
            {update.error}
          </p>
        )}
        {report.loading && (
          <p role="status" className="text-sm">
            Loading content alerts…
          </p>
        )}
        {report.failed && (
          <p role="status" className={`text-sm ${textTone.warning}`}>
            Could not refresh content alerts.
          </p>
        )}
        {report.data && (
          <>
            <dl className="flex flex-wrap gap-x-8 gap-y-2">
              <div>
                <dt className="text-sm text-base-content/70">Prompts to review</dt>
                <dd className="text-xl font-semibold tabular-nums">{open.length}</dd>
              </div>
              <div>
                <dt className="text-sm text-base-content/70">High or critical</dt>
                <dd
                  className={`text-xl font-semibold tabular-nums ${priorityCount ? textTone.danger : ''}`}
                >
                  {priorityCount}
                </dd>
              </div>
            </dl>
            <PromptCoverage modes={report.data.modes} agent={agent} />
            {open.length === 0 && (
              <p className="text-sm text-base-content/70">
                {reviewed.length
                  ? 'Every content alert of this period was reviewed.'
                  : 'No content alerts recorded in this period.'}
              </p>
            )}
          </>
        )}
        {[open, reviewed].map((group) => {
          if (!group.length) return null;
          const list = (
            <AlertList
              alerts={group}
              timezone={timezone}
              busy={update.busy}
              review={(alert) => void review([alert], !alert.reviewedAt)}
            />
          );
          return group === open ? (
            <div key="open">{list}</div>
          ) : (
            <details key="reviewed" className="text-sm">
              <summary className="w-fit cursor-pointer rounded-sm py-1 font-medium">
                Reviewed ({reviewed.length})
              </summary>
              {list}
            </details>
          );
        })}
      </div>
    </section>
  );
}

function AlertList({
  alerts,
  timezone,
  busy,
  review,
}: {
  alerts: ContentAlert[];
  timezone: string;
  busy: boolean;
  review: (alert: ContentAlert) => void;
}) {
  return (
    <ul className="divide-y divide-base-content/15">
      {alerts.map((alert) => (
        <li key={alert.id} className="space-y-2 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span className="font-medium">{promptProtectionAgentLabels[alert.agent]}</span>
            <time dateTime={alert.observedAt} className="text-base-content/70">
              {observationTime(alert.observedAt, timezone)}
            </time>
            <span className="badge badge-ghost">
              {alert.outcome === 'blocked' ? 'Block requested' : 'Flagged before sending'}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm sm:ml-auto"
              disabled={busy}
              onClick={() => review(alert)}
            >
              {alert.reviewedAt ? 'Open again' : 'Mark as reviewed'}
            </button>
          </div>
          <ul className="space-y-3">
            {alert.matches.flatMap((match) => {
              const details = describeAlertMatch(match);
              return details
                ? [
                    <li key={details.ruleId} className="space-y-1 text-sm">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                        <span className={`badge badge-sm ${severityBadge[details.severity]}`}>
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
                      <blockquote className="rounded border border-base-content/15 bg-base-200/40 px-3 py-2 font-mono break-words">
                        <span className="sr-only">Redacted message preview </span>
                        {describeRedactedMatch(details)}
                      </blockquote>
                      <p>{details.trigger}</p>
                      <p className="text-base-content/70">{details.review}</p>
                    </li>,
                  ]
                : [];
            })}
          </ul>
        </li>
      ))}
    </ul>
  );
}

export function PromptCoverage({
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
      className="flex flex-wrap gap-x-6 gap-y-2 border-y border-base-content/15 py-3 text-sm"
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
