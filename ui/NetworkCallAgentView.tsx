import { useEffect, useRef } from 'react';
import { ArrowLeft, TriangleAlert } from 'lucide-react';
import type { CallAgentDashboard, CallAgentSummary } from '../src/domain/ai-call-dashboard';
import type { AiUsageAlert } from '../src/domain/ai-usage-alert';
import type { StoredUsageRecord } from '../src/domain/ai-usage';
import { promptProtectionAgent } from '../src/domain/content-alert';
import { AgentNetworkFindings } from './AgentNetworkFindings';
import { ContentAlerts } from './ContentAlerts';
import { CallMeasurement, CallTotal, formatCallCount } from './NetworkCallCards';
import { NetworkAlertFeed } from './NetworkAlertFeed';
import { NetworkEvidenceCoverage } from './NetworkEvidenceCoverage';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { alertTone, textTone } from './labels';
import { networkPageHref } from './network-routes';
import { Link } from './router';
import { useNetworkReport } from './useNetworkReport';

export function NetworkCallAgentView({
  agentId,
  days,
  onDaysChange,
  timezone,
}: {
  agentId: string;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
  timezone: string;
}) {
  const report = useNetworkReport<CallAgentDashboard & { usageAlerts: AiUsageAlert[] }>(
    `call-agents/${encodeURIComponent(agentId)}?days=${days}`,
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const promptAgent = promptProtectionAgent.safeParse(agentId);
  useEffect(() => {
    heading.current?.focus();
  }, [agentId]);
  return (
    <section className="space-y-4" aria-labelledby="network-call-agent-heading">
      <Link href={networkPageHref('overview', days)} className="btn btn-ghost btn-sm -ml-2">
        <ArrowLeft size={16} aria-hidden="true" />
        All AI agents
      </Link>
      <div className="card rounded-box border border-base-content/15 bg-base-100">
        <div className="card-body gap-3 p-4 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-2">
              <h2
                ref={heading}
                tabIndex={-1}
                id="network-call-agent-heading"
                className="text-xl font-semibold wrap-anywhere"
              >
                {report.data?.agent.label ?? 'AI call details'}
              </h2>
              {report.data && (
                <>
                  <CallTotal agent={report.data.agent} />
                  <CallMeasurement agent={report.data.agent} days={days} />
                </>
              )}
              {report.data?.agent.requests === null &&
                report.data.agent.requestBasis !== 'ambiguous' &&
                report.data.agent.callCollection === 'awaiting' && (
                  <p className="max-w-prose text-sm text-base-content/70">
                    The agent loads telemetry settings when it starts. Call counts appear after its
                    first report.
                  </p>
                )}
            </div>
            <NetworkReportWindow value={days} onChange={onDaysChange} />
          </div>
          {report.loading && (
            <p role="status" className="text-sm">
              Loading agent details…
            </p>
          )}
          {report.failed && (
            <div className={`alert ${alertTone.warning}`}>
              <p role="status">Agent details are unavailable for this window.</p>
              <button type="button" className="btn btn-outline btn-sm" onClick={report.refresh}>
                Retry agent details
              </button>
            </div>
          )}
          {report.data && <AgentNetworkIndicators agent={report.data.agent} />}
        </div>
      </div>
      {report.data && (
        <>
          {report.data.usageAlerts.length > 0 && (
            <NetworkAlertFeed evidence={report.data} days={days} timezone={timezone} />
          )}
          {promptAgent.success && (
            <ContentAlerts days={days} timezone={timezone} agent={promptAgent.data} />
          )}
          <AgentNetworkFindings
            key={`${agentId}:${days}`}
            findings={report.data.findings}
            timezone={timezone}
            days={days}
          />
          {!promptAgent.success && <NetworkEvidenceCoverage />}
          <AgentUsageRecords key={`usage-${days}`} usage={report.data.usage} />
        </>
      )}
    </section>
  );
}

function AgentNetworkIndicators({ agent }: { agent: CallAgentSummary }) {
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
      {(agent.requestBasis === 'automatic' || agent.requestBasis === 'reported') && (
        <div>
          <dt className="text-base-content/70">Count source</dt>
          <dd className="font-medium">
            {agent.requestBasis === 'automatic' ? 'Recorded automatically' : 'Imported report'}
          </dd>
        </div>
      )}
      {agent.reportingSources > 0 && (
        <div>
          <dt className="text-base-content/70">Reporting sources</dt>
          <dd className="font-medium tabular-nums">{formatCallCount(agent.reportingSources)}</dd>
        </div>
      )}
      <div>
        <dt className="text-base-content/70">Socket observations</dt>
        <dd className="font-medium tabular-nums">{formatCallCount(agent.socketObservations)}</dd>
      </div>
      <div>
        <dt className="text-base-content/70">Open connection notices</dt>
        <dd className="flex items-center gap-1 font-medium tabular-nums">
          {agent.openRisks > 0 && (
            <TriangleAlert size={15} aria-hidden="true" className={textTone.warning} />
          )}
          {formatCallCount(agent.openRisks)}
        </dd>
      </div>
    </dl>
  );
}

function AgentUsageRecords({ usage }: { usage: readonly StoredUsageRecord[] }) {
  return (
    <NetworkReportTable
      title="Usage records"
      columns={[
        { label: 'Day', cell: (row) => row.day },
        {
          label: 'Requests',
          cell: (row) => (row.requests === null ? 'Not recorded' : formatCallCount(row.requests)),
        },
        { label: 'Model', cell: (row) => row.model ?? 'Not recorded' },
        {
          label: 'Source and counting method',
          cell: (row) => (
            <>
              <p className="font-medium">{row.source}</p>
              <p className="text-sm text-base-content/70">{row.definition}</p>
            </>
          ),
        },
      ]}
      rows={usage}
      rowKey={(row) => JSON.stringify([row.source, row.id])}
      emptyMessage="No usage records for this agent in the selected window."
    />
  );
}
