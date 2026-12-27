import { ArrowUpRight, TriangleAlert } from 'lucide-react';
import { telemetryAgents, telemetrySources } from '../src/domain/ai-telemetry-sources';
import type { CallAgentSummary } from '../src/domain/ai-call-dashboard';
import { badgeTone } from './labels';
import { networkAgentHref } from './network-routes';
import { Link } from './router';
import type { ReportDays } from './NetworkReportTable';
const numberFormat = new Intl.NumberFormat('en');

const callCollectionLabels = {
  unsupported: 'No automatic request counter',
  awaiting: 'Waiting for the first telemetry report',
  unconfigured: 'Telemetry settings missing',
  paused: 'Automatic collection paused',
  'outside-window': 'No measurements in this period',
} satisfies Record<CallAgentSummary['callCollection'], string>;

export function formatCallCount(count: string | number) {
  return numberFormat.format(typeof count === 'string' ? BigInt(count) : count);
}

export function NetworkCallCards({
  days,
  agents,
}: {
  days: ReportDays;
  agents: CallAgentSummary[];
}) {
  const ordered = [...agents].sort(
    (a, b) => Number(a.requests === null) - Number(b.requests === null),
  );
  return (
    <>
      {agents.length === 0 && (
        <p className="rounded-box border border-base-content/15 bg-base-100 p-4 text-sm text-base-content/70">
          No AI agents detected.
        </p>
      )}
      {ordered.length > 0 && (
        <ul className="grid grid-cols-1 gap-3 min-[440px]:grid-cols-2" aria-label="AI agents">
          {ordered.map((agent) => (
            <li key={agent.id}>
              <Link
                href={networkAgentHref(agent.id, days)}
                className="card h-full rounded-box border border-base-content/15 bg-base-100 transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary motion-reduce:transition-none"
              >
                <div className="card-body gap-3 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5">
                      <h3 className="font-semibold wrap-anywhere">{agent.label}</h3>
                      {agent.contentAlertCount !== undefined && agent.contentAlertCount > 0 && (
                        <span className={`badge badge-sm w-fit gap-1 ${badgeTone.danger}`}>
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
                    <CallMeasurement agent={agent} days={days} />
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function CallTotal({
  agent: { id, requests, requestBasis, callCollection },
}: {
  agent: CallAgentSummary;
}) {
  if (requests === null) {
    return (
      <p className="text-sm text-base-content/70">
        {requestBasis === 'ambiguous'
          ? 'Overlapping or incompatible reports'
          : callCollectionLabels[callCollection]}
      </p>
    );
  }
  const native = telemetryAgents
    .map((agent) => telemetrySources[agent])
    .find(({ application }) => application === id);
  const labels =
    requestBasis === 'automatic' && native
      ? native.requestLabel
      : { singular: 'reported request', plural: 'reported requests' };
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <strong className="font-mono text-2xl font-semibold tabular-nums wrap-anywhere">
        {formatCallCount(requests)}
      </strong>
      <span className="text-sm text-base-content/70">
        {requests === '1' ? labels.singular : labels.plural}
      </span>
    </p>
  );
}

export function CallMeasurement({ agent, days }: { agent: CallAgentSummary; days: ReportDays }) {
  const { measurement, requestBasis, callCollection, requests } = agent;
  if (!measurement) {
    return callCollection === 'unsupported' && requestBasis === 'none' ? (
      <p className="text-xs text-base-content/70">No imported usage report for this period.</p>
    ) : null;
  }
  return (
    <div className="space-y-1 text-xs text-base-content/70">
      <p className="wrap-anywhere">{measurement.source}</p>
      <p>
        {measurement.days} of {days} {days === 1 ? 'day' : 'days'} with reports
        {requestBasis === 'automatic' &&
          (callCollection === 'paused' || callCollection === 'unconfigured') &&
          ` · ${callCollectionLabels[callCollection]}`}
      </p>
      {requests === '0' && <p>Zero requests in the available reports.</p>}
    </div>
  );
}
