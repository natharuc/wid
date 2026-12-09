import { useEffect, useRef } from 'react';
import { ArrowLeft, TriangleAlert } from 'lucide-react';
import type { CallAgentDashboard, CallAgentSummary } from '../src/domain/ai-call-dashboard';
import type { StoredUsageRecord } from '../src/domain/ai-usage';
import type { NetworkFinding } from '../src/domain/network-risk';
import { CallTotal, formatCallCount } from './NetworkCallCards';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { useNetworkReport } from './useNetworkReport';

const findingLabels = {
  'policy-deny': 'Denied by policy',
  'approval-review': 'Approval required',
  'new-public-destination': 'New public destination',
  'outbound-threshold': 'Outbound transfer threshold',
} satisfies Record<NetworkFinding['ruleId'], string>;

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
  const report = useNetworkReport<CallAgentDashboard>(
    `call-agents/${encodeURIComponent(agentId)}?days=${days}`,
  );
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [agentId]);
  return (
    <section className="space-y-4" aria-labelledby="network-call-agent-heading">
      <a href="#network" className="btn btn-ghost btn-sm -ml-2">
        <ArrowLeft size={16} aria-hidden="true" />
        All AI agents
      </a>
      <div className="card rounded-box border border-base-300 bg-base-100">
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
              {report.data && <CallTotal agent={report.data.agent} />}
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
            <div className="alert alert-warning alert-soft">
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
          <AgentNetworkFindings key={`findings-${days}`} report={report.data} timezone={timezone} />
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
        <dt className="text-base-content/70">Open network findings</dt>
        <dd className="flex items-center gap-1 font-medium tabular-nums">
          {agent.openRisks > 0 && (
            <TriangleAlert size={15} aria-hidden="true" className="text-warning" />
          )}
          {formatCallCount(agent.openRisks)}
        </dd>
      </div>
    </dl>
  );
}

function AgentNetworkFindings({
  report,
  timezone,
}: {
  report: CallAgentDashboard;
  timezone: string;
}) {
  return (
    <section className="space-y-2" aria-label="Network findings">
      <p className="text-sm text-base-content/70">
        These findings apply to network connections observed for this agent.
      </p>
      <NetworkReportTable
        title="Open network findings"
        columns={[
          { label: 'Observed', cell: (row) => observationTime(row.observedAt, timezone) },
          {
            label: 'Finding',
            cell: (row) => <p className="font-medium">{findingLabels[row.ruleId]}</p>,
          },
          { label: 'Evidence', cell: (row) => row.reason },
          { label: 'Severity', cell: (row) => <span className="capitalize">{row.severity}</span> },
        ]}
        rows={report.findings.filter(({ status }) => status === 'open')}
        rowKey={(row) => row.id}
        emptyMessage="No open network findings for this agent in the selected window."
      />
    </section>
  );
}

function AgentUsageRecords({ usage }: { usage: readonly StoredUsageRecord[] }) {
  return (
    <NetworkReportTable
      title="Usage records"
      columns={[
        { label: 'Day', cell: (row) => row.day },
        {
          label: 'Calls',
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
