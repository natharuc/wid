import { useState, type FormEvent } from 'react';
import { Download } from 'lucide-react';
import type { NetworkFinding } from '../src/domain/network-risk';
import { LocalProtectionCheck } from './LocalProtectionCheck';
import { NetworkReportTable } from './NetworkReportTable';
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

export function DataProtectionView({
  accessKey,
  timezone,
  lock,
}: {
  accessKey: string;
  timezone: string;
  lock: (message: string) => void;
}) {
  return (
    <section className="space-y-4" aria-labelledby="data-protection-heading">
      <h2 className="text-xl font-semibold" id="data-protection-heading">
        Data protection
      </h2>
      <LocalProtectionCheck accessKey={accessKey} lock={lock} />
      <ProtectionFindings accessKey={accessKey} timezone={timezone} lock={lock} />
      <ProtectionRules accessKey={accessKey} lock={lock} />
    </section>
  );
}

function ProtectionFindings({
  accessKey,
  timezone,
  lock,
}: {
  accessKey: string;
  timezone: string;
  lock: (message: string) => void;
}) {
  const [status, setStatus] = useState<ReviewStatus | ''>('');
  const report = useNetworkReport<{ findings: NetworkFinding[] }>(
    accessKey,
    'findings?limit=256',
    lock,
  );
  const update = useNetworkWrite(lock, accessKey);
  const findings = report.data?.findings ?? [];
  const visible = status ? findings.filter((finding) => finding.status === status) : findings;

  async function review(id: string, state: ReviewStatus) {
    const saved = await update.save(`findings/${encodeURIComponent(id)}`, { status: state });
    report.refresh();
    return saved;
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="text-sm text-base-content/70">
          Metadata findings flag observations for review. Exposure remains unverified.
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
            Export findings
          </button>
        </div>
      </div>
      {report.loading && (
        <p className="text-sm" role="status">
          Loading metadata findings…
        </p>
      )}
      {report.failed && (
        <p className="alert alert-warning alert-soft text-sm" role="status">
          Could not refresh metadata findings.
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
          title="Metadata findings"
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
          emptyMessage="No findings in this review state."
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
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (target && (await review(finding.id, target))) setTarget('');
  }

  return (
    <details className="min-w-28">
      <summary className="cursor-pointer">Details</summary>
      <div className="space-y-3 py-2 text-sm">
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
