import { ArrowUpRight, TriangleAlert } from 'lucide-react';
import type { CallAgentSummary } from '../src/domain/ai-call-dashboard';
import { networkAgentHref } from './network-routes';
import { NetworkLink } from './NetworkLink';
import type { ReportDays } from './NetworkReportTable';
import { useNetworkReport } from './useNetworkReport';

const numberFormat = new Intl.NumberFormat('en');

const callCollectionLabels = {
  unsupported: 'Call counter unavailable',
  awaiting: 'Waiting for call telemetry',
  unconfigured: 'Call telemetry unavailable in agent settings',
  paused: 'Call collection paused',
  'outside-window': 'No call data for this period',
} satisfies Record<CallAgentSummary['callCollection'], string>;

export function formatCallCount(count: string | number) {
  return numberFormat.format(typeof count === 'string' ? BigInt(count) : count);
}

export function NetworkCallCards({ days, revision }: { days: ReportDays; revision: string }) {
  const report = useNetworkReport<{ agents: CallAgentSummary[] }>(
    `call-agents?days=${days}`,
    revision,
  );
  return (
    <>
      {report.loading && (
        <p role="status" className="text-sm">
          Loading calls…
        </p>
      )}
      {report.failed && (
        <div className="alert alert-warning alert-soft">
          <p role="status">Could not refresh AI calls.</p>
          <button type="button" className="btn btn-outline btn-sm" onClick={report.refresh}>
            Retry AI calls
          </button>
        </div>
      )}
      {report.data?.agents.length === 0 && (
        <p className="rounded-box border border-base-300 bg-base-100 p-4 text-sm text-base-content/70">
          No AI agents detected.
        </p>
      )}
      {report.data && report.data.agents.length > 0 && (
        <ul
          className="grid grid-cols-1 gap-3 min-[440px]:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4"
          aria-label="AI agents"
        >
          {report.data.agents.map((agent) => (
            <li key={agent.id}>
              <NetworkLink
                href={networkAgentHref(agent.id, days)}
                className="card h-full rounded-box border border-base-300 bg-base-100 transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary motion-reduce:transition-none"
              >
                <div className="card-body gap-3 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5">
                      <h3 className="font-semibold wrap-anywhere">{agent.label}</h3>
                      {agent.contentAlertCount !== undefined && agent.contentAlertCount > 0 && (
                        <span className="badge badge-error badge-soft badge-sm w-fit gap-1">
                          <TriangleAlert size={13} aria-hidden="true" />
                          {formatCallCount(agent.contentAlertCount)} content{' '}
                          {agent.contentAlertCount === 1 ? 'alert' : 'alerts'}
                        </span>
                      )}
                      {agent.openRisks > 0 && (
                        <span className="badge badge-outline badge-sm w-fit">
                          {formatCallCount(agent.openRisks)} connection{' '}
                          {agent.openRisks === 1 ? 'notice' : 'notices'}
                        </span>
                      )}
                    </div>
                    <ArrowUpRight
                      size={16}
                      aria-hidden="true"
                      className="shrink-0 text-base-content/60"
                    />
                  </div>
                  <div className="space-y-1">
                    <CallTotal agent={agent} />
                    {agent.socketObservations > 0 && (
                      <p className="text-xs text-base-content/70 tabular-nums">
                        {formatCallCount(agent.socketObservations)} socket{' '}
                        {agent.socketObservations === 1 ? 'observation' : 'observations'}
                      </p>
                    )}
                  </div>
                </div>
              </NetworkLink>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function CallTotal({
  agent: { requests, requestBasis, callCollection },
}: {
  agent: CallAgentSummary;
}) {
  if (requests === null) {
    return (
      <p className="text-sm text-base-content/70">
        {requestBasis === 'ambiguous'
          ? 'Call reports may overlap'
          : callCollectionLabels[callCollection]}
      </p>
    );
  }
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <strong className="font-mono text-2xl font-semibold tabular-nums wrap-anywhere">
        {formatCallCount(requests)}
      </strong>
      <span className="text-sm text-base-content/70">{requests === '1' ? 'call' : 'calls'}</span>
    </p>
  );
}
