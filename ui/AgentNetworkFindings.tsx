import { ChevronDown } from 'lucide-react';
import type { NetworkFinding } from '../src/domain/network-risk';
import { formatCallCount } from './NetworkCallCards';
import { NetworkReportTable, type ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { badgeTone } from './labels';
import { networkFindingCopy } from './network-finding-copy';
import { networkPageHref } from './network-routes';
import { Link } from './router';

type FindingRule = NetworkFinding['ruleId'];

const findingOrder: readonly FindingRule[] = [
  'policy-deny',
  'outbound-threshold',
  'new-public-destination',
  'approval-review',
];

export function AgentNetworkFindings({
  findings,
  timezone,
  days = 1,
}: {
  findings: readonly NetworkFinding[];
  timezone: string;
  days?: ReportDays;
}) {
  const openFindings = findings.filter(({ status }) => status === 'open');
  return (
    <section
      className="card min-w-0 border border-base-content/15 bg-base-100"
      aria-labelledby="agent-network-alerts"
    >
      <div className="card-body gap-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="card-title text-base" id="agent-network-alerts">
            Connection notices
          </h3>
          {openFindings.length > 0 && (
            <Link href={networkPageHref('alerts', days)} className="link link-hover text-sm">
              Review notices
            </Link>
          )}
        </div>
        {openFindings.length === 0 ? (
          <p className="text-sm text-base-content/70">No open connection notices in this period.</p>
        ) : (
          <ul className="divide-y divide-base-content/15 border-t border-base-content/15">
            {findingOrder.map((rule) => {
              const group = openFindings.filter(({ ruleId }) => ruleId === rule);
              return (
                group.length > 0 && (
                  <FindingGroup key={rule} rule={rule} findings={group} timezone={timezone} />
                )
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

function FindingGroup({
  rule,
  findings,
  timezone,
}: {
  rule: FindingRule;
  findings: readonly NetworkFinding[];
  timezone: string;
}) {
  const copy = networkFindingCopy[rule];
  const severity = findings.some((finding) => finding.severity === 'medium') ? 'medium' : 'low';
  const hasPolicyAction = rule === 'approval-review' || rule === 'policy-deny';
  return (
    <li className="space-y-2 py-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h4 className="font-medium">{copy.label}</h4>
        <span className="badge badge-sm badge-ghost tabular-nums">
          {formatCallCount(findings.length)}{' '}
          {findings.length === 1 ? 'observation' : 'observations'}
        </span>
        <span
          className={`badge badge-sm capitalize ${severity === 'medium' ? badgeTone.warning : 'badge-outline'}`}
        >
          {severity} severity
        </span>
      </div>
      <p className="text-sm">{copy.description}</p>
      <p className="text-sm text-base-content/70">
        {copy.review}
        {hasPolicyAction && (
          <>
            {' '}
            <Link href={networkPageHref('policy')} className="link link-hover">
              Open network policy
            </Link>
          </>
        )}
      </p>
      <details className="group">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
          <ChevronDown
            size={15}
            aria-hidden="true"
            className="transition-transform group-open:rotate-180 motion-reduce:transition-none"
          />
          View observations<span className="sr-only"> for {copy.label}</span>
        </summary>
        <div className="pt-3">
          <NetworkReportTable
            title={`${copy.label} observations`}
            columns={[
              {
                label: 'Observed',
                cell: (finding) => (
                  <time dateTime={finding.observedAt}>
                    {observationTime(finding.observedAt, timezone)}
                  </time>
                ),
              },
              { label: 'Evidence', cell: (finding) => <FindingEvidence finding={finding} /> },
              {
                label: 'Source',
                cell: ({ source }) =>
                  source === 'windows-etw' ? 'Windows ETW' : 'Windows socket snapshot',
              },
              {
                label: 'Severity',
                cell: ({ severity }) => <span className="capitalize">{severity}</span>,
              },
            ]}
            rows={findings}
            rowKey={({ id }) => id}
            emptyMessage="No observations in this period."
          />
        </div>
      </details>
    </li>
  );
}

function FindingEvidence({ finding }: { finding: NetworkFinding }) {
  const { newDestinationCount, outboundBytes, outboundThresholdBytes, coverage } = finding;
  return (
    <div className="space-y-1">
      <p>{finding.reason}</p>
      {newDestinationCount !== undefined && (
        <p className="text-base-content/70">
          {formatCallCount(newDestinationCount)} new public{' '}
          {newDestinationCount === 1 ? 'address' : 'addresses'} in this sample.
        </p>
      )}
      {outboundBytes !== undefined && (
        <p className="text-base-content/70">
          {formatCallCount(outboundBytes)} outbound bytes measured
          {outboundThresholdBytes !== undefined &&
            ` against a ${formatCallCount(outboundThresholdBytes)} byte limit`}
          .
        </p>
      )}
      {coverage.truncated && (
        <p className="text-base-content/70">The snapshot reached the socket limit.</p>
      )}
      {coverage.attributionSkipped > 0 && (
        <p className="text-base-content/70">
          {formatCallCount(coverage.attributionSkipped)} socket observations could not be
          attributed.
        </p>
      )}
    </div>
  );
}
