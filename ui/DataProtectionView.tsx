import { useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, Download } from 'lucide-react';
import type { AiUsageAlert } from '../src/domain/ai-usage-alert';
import type { NetworkFinding } from '../src/domain/network-risk';
import { LocalProtectionCheck } from './LocalProtectionCheck';
import { ContentAlerts } from './ContentAlerts';
import { NetworkAlertFeed } from './NetworkAlertFeed';
import { NetworkEvidenceCoverage } from './NetworkEvidenceCoverage';
import { networkFindingCopy } from './network-finding-copy';
import { networkPageHref } from './network-routes';
import { NetworkLink } from './NetworkLink';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { observationTime } from './NetworkSnapshots';
import { ProtectionRules } from './ProtectionRules';
import { useNetworkReport } from './useNetworkReport';
import { useNetworkWrite } from './useNetworkWrite';

const reviewLabels = {
  open: 'Open',
  acknowledged: 'Acknowledged',
  dismissed: 'Dismissed',
  resolved: 'Resolved',
  false_positive: 'False positive',
} satisfies Record<NetworkFinding['status'], string>;

type ReviewStatus = keyof typeof reviewLabels;
type ProtectionPage = 'protection' | 'alerts' | 'policy' | 'check';

const protectionDestinations = [
  {
    page: 'alerts',
    label: 'Alerts',
    description: 'Review sensitive content matches, usage alerts and connection notices.',
  },
  {
    page: 'check',
    label: 'Check before sharing',
    description: 'Check selected text or a file for sensitive data patterns.',
  },
  {
    page: 'policy',
    label: 'Review policy',
    description: 'Set which applications and services WID flags for review.',
  },
] as const;

export function DataProtectionView({
  timezone,
  page = 'protection',
  days,
  onDaysChange,
}: {
  timezone: string;
  page?: ProtectionPage;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
}) {
  if (page === 'protection') return <ProtectionNavigation days={days} />;

  return (
    <div className="space-y-4">
      <NetworkLink
        href={networkPageHref('protection', days)}
        className="btn btn-ghost btn-sm -ml-2"
      >
        <ArrowLeft size={16} aria-hidden="true" />
        Data protection
      </NetworkLink>
      {page === 'alerts' && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 className="text-xl font-semibold">Alerts</h2>
            <NetworkReportWindow value={days} onChange={onDaysChange} />
          </div>
          <ContentAlerts timezone={timezone} days={days} />
          <UsageAlerts days={days} timezone={timezone} />
          <ProtectionFindings timezone={timezone} days={days} />
        </>
      )}
      {page === 'policy' && <ProtectionRules />}
      {page === 'check' && <LocalProtectionCheck />}
    </div>
  );
}

function UsageAlerts({ days, timezone }: { days: ReportDays; timezone: string }) {
  const report = useNetworkReport<{ usageAlerts: AiUsageAlert[] }>(`usage-alerts?days=${days}`);
  return (
    <>
      {report.failed && (
        <div className="alert alert-warning alert-soft">
          <p role="status">Could not refresh usage alerts.</p>
          <button type="button" className="btn btn-outline btn-sm" onClick={report.refresh}>
            Retry
          </button>
        </div>
      )}
      {report.data && <NetworkAlertFeed evidence={report.data} days={days} timezone={timezone} />}
    </>
  );
}

function ProtectionNavigation({ days }: { days: ReportDays }) {
  return (
    <section className="space-y-4" aria-labelledby="data-protection-heading">
      <h2 className="text-xl font-semibold" id="data-protection-heading">
        Data protection
      </h2>
      <ul className="grid gap-3 md:grid-cols-3" aria-label="Data protection tools">
        {protectionDestinations.map(({ page, label, description }) => (
          <li key={page}>
            <NetworkLink
              href={networkPageHref(page, days)}
              className="card h-full border border-base-300 bg-base-100 hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <div className="card-body gap-2 p-4 sm:p-6">
                <h3 className="card-title justify-between text-base">
                  {label}
                  <ArrowRight size={16} aria-hidden="true" className="shrink-0" />
                </h3>
                <p className="text-sm text-base-content/70">{description}</p>
              </div>
            </NetworkLink>
          </li>
        ))}
      </ul>
      <NetworkEvidenceCoverage showTextCheckLink={false} />
    </section>
  );
}

function ProtectionFindings({ timezone, days }: { timezone: string; days: ReportDays }) {
  const [status, setStatus] = useState<ReviewStatus | ''>('');
  const report = useNetworkReport<{ findings: NetworkFinding[] }>(
    `findings?limit=256&days=${days}`,
  );
  const update = useNetworkWrite();
  const findings = report.data?.findings ?? [];
  const visible = status ? findings.filter((finding) => finding.status === status) : findings;

  async function review(id: string, state: ReviewStatus) {
    const saved = await update.save(`findings/${encodeURIComponent(id)}`, { status: state });
    report.refresh();
    return saved;
  }

  return (
    <section className="space-y-3" aria-labelledby="network-alerts-heading">
      <h2 className="text-xl font-semibold" id="network-alerts-heading">
        Connection notices
      </h2>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-base-content/70">
          Connection notices show new destinations and network policy flags.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="fieldset">
            <span className="fieldset-legend">Review state</span>
            <select
              className="select select-sm w-auto"
              value={status}
              onChange={(event) => setStatus(event.target.value as ReviewStatus | '')}
            >
              <option value="">All states</option>
              {Object.entries(reviewLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-outline btn-sm mb-1"
            disabled={update.busy}
            onClick={() => void update.exportFindings()}
          >
            <Download size={16} aria-hidden="true" />
            Export alerts
          </button>
        </div>
      </div>
      {report.loading && (
        <p className="text-sm" role="status">
          Loading network alerts…
        </p>
      )}
      {report.failed && (
        <p className="alert alert-warning alert-soft text-sm" role="status">
          Could not refresh network alerts.
        </p>
      )}
      {update.error && (
        <p className="alert alert-error alert-soft text-sm" role="alert">
          {update.error}
        </p>
      )}
      {report.data && (
        <NetworkReportTable
          key={status}
          title="Alert history"
          columns={[
            { label: 'Observed', cell: (finding) => observationTime(finding.observedAt, timezone) },
            {
              label: 'Application',
              cell: (finding) => (
                <>
                  <p>{finding.application}</p>
                  <p className="text-xs text-base-content/70">
                    {finding.service ?? 'Unknown service'}
                  </p>
                </>
              ),
            },
            {
              label: 'Alert',
              cell: (finding) => (
                <div className="min-w-48 space-y-1">
                  <p className="font-medium">{networkFindingCopy[finding.ruleId].label}</p>
                  <p className="text-sm text-base-content/70">
                    {networkFindingCopy[finding.ruleId].description}
                  </p>
                </div>
              ),
            },
            {
              label: 'Severity / confidence',
              cell: (finding) => (
                <span className="capitalize">
                  {finding.severity} / {finding.confidence}
                </span>
              ),
            },
            { label: 'State', cell: (finding) => reviewLabels[finding.status] },
            {
              label: 'Evidence and review',
              cell: (finding) => (
                <FindingDetails
                  finding={finding}
                  timezone={timezone}
                  saving={update.busy}
                  review={review}
                />
              ),
            },
          ]}
          rows={visible}
          rowKey={(finding) => finding.id}
          emptyMessage="No alerts in this review state."
        />
      )}
    </section>
  );
}

function FindingDetails({
  finding,
  timezone,
  saving,
  review,
}: {
  finding: NetworkFinding;
  timezone: string;
  saving: boolean;
  review: (id: string, status: ReviewStatus) => Promise<boolean>;
}) {
  const [target, setTarget] = useState<ReviewStatus | ''>('');
  const explanation = networkFindingCopy[finding.ruleId];
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (target && (await review(finding.id, target))) setTarget('');
  }

  return (
    <details className="min-w-28">
      <summary className="cursor-pointer">Details</summary>
      <div className="space-y-3 py-2 text-sm">
        <p>{explanation.review}</p>
        <p>{finding.reason}</p>
        <dl className="space-y-1">
          <div>
            <dt className="inline font-medium">Rule: </dt>
            <dd className="inline">
              {finding.ruleId} v{finding.ruleVersion}
            </dd>
          </div>
          <div>
            <dt className="inline font-medium">Source: </dt>
            <dd className="inline">
              {finding.source === 'windows-etw' ? 'Windows ETW' : 'Windows socket snapshot'}
            </dd>
          </div>
          <div>
            <dt className="inline font-medium">Attributions skipped: </dt>
            <dd className="inline">{finding.coverage.attributionSkipped}</dd>
          </div>
          {finding.coverage.truncated && (
            <div>
              <dt className="inline font-medium">Coverage: </dt>
              <dd className="inline">Snapshot reached the socket limit.</dd>
            </div>
          )}
          {finding.newDestinationCount !== undefined && (
            <div>
              <dt className="inline font-medium">New destination count: </dt>
              <dd className="inline">{finding.newDestinationCount}</dd>
            </div>
          )}
          {finding.outboundBytes !== undefined && (
            <div>
              <dt className="inline font-medium">Outbound bytes: </dt>
              <dd className="inline">{finding.outboundBytes}</dd>
            </div>
          )}
          {finding.outboundThresholdBytes !== undefined && (
            <div className="flex flex-wrap gap-x-1">
              <dt className="font-medium">Configured limit</dt>
              <dd>{finding.outboundThresholdBytes} bytes</dd>
            </div>
          )}
        </dl>
        {finding.events.length > 0 && (
          <ul className="list-disc pl-4 text-xs" aria-label="Review history">
            {finding.events.map((event, index) => (
              <li key={index}>
                {reviewLabels[event.status]} · {observationTime(event.recordedAt, timezone)}
              </li>
            ))}
          </ul>
        )}
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void submit(event)}>
          <label className="fieldset">
            <span className="fieldset-legend">Change review state</span>
            <select
              className="select select-sm w-auto"
              value={target}
              onChange={(event) => setTarget(event.target.value as ReviewStatus | '')}
              required
            >
              <option value="">Choose state</option>
              {Object.entries(reviewLabels)
                .filter(([state]) => state !== finding.status)
                .map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
            </select>
          </label>
          <button className="btn btn-outline btn-sm mb-1" disabled={saving || !target}>
            Update review
          </button>
        </form>
      </div>
    </details>
  );
}
