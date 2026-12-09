import { useState } from 'react';
import type { StoredUsageRecord } from '../src/domain/ai-usage';
import { AiCatalog } from './AiCatalog';
import { taskPath } from './navigation';
import { NetworkPurgeConfirmation } from './NetworkPurgeConfirmation';
import { observationTime } from './NetworkSnapshots';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { useNetworkReport } from './useNetworkReport';
import { useNetworkWrite } from './useNetworkWrite';

type Approval = 'allow' | 'review' | 'deny';

interface AiObservation {
  day: string;
  application: string;
  service: string;
  observations: number;
  firstObservedAt: string;
  lastObservedAt: string;
  ruleId: string;
  reason: string;
  confidence: string;
  category: string;
  approval?: Approval;
}

interface AiUsageReport {
  observations: AiObservation[];
  metrics: StoredUsageRecord[];
  catalogVersion: number;
  snapshotCount: number;
  unattributed: number;
}

export function AiUsageView({
  accessKey,
  timezone,
  lock,
}: {
  accessKey: string;
  timezone: string;
  lock: (message: string) => void;
}) {
  const [days, setDays] = useState<ReportDays>(7);
  const report = useNetworkReport<AiUsageReport>(accessKey, `ai?days=${days}`, lock);

  return (
    <section className="space-y-4" aria-labelledby="ai-usage-heading">
      <div className="card bg-base-100 border border-base-300">
        <div className="card-body p-4 sm:p-6 gap-3">
          <h2 className="card-title text-base" id="ai-usage-heading">
            AI usage
          </h2>
          <p className="text-sm text-base-content/70">
            The current collector classifies socket observations by exact process name. To add
            reported requests, tokens or costs, pipe authorized aggregate JSON into{' '}
            <code className="font-mono text-base-content">wid ai import --consent</code>.
          </p>
          <NetworkReportWindow value={days} onChange={setDays} />
          {report.loading && (
            <p className="text-sm" role="status">
              Loading AI usage…
            </p>
          )}
          {report.failed && (
            <p className="alert alert-warning alert-soft text-sm" role="status">
              Could not refresh AI usage.
            </p>
          )}
          {report.data && (
            <p className="text-sm text-base-content/70">
              {report.data.snapshotCount} retained snapshots · {report.data.unattributed}{' '}
              unclassified socket observations · catalog v{report.data.catalogVersion}
            </p>
          )}
        </div>
      </div>
      {report.data && <AiUsageTables key={days} report={report.data} timezone={timezone} />}
      <AiMetricsRetention accessKey={accessKey} lock={lock} refresh={report.refresh} />
      <AiCatalog accessKey={accessKey} lock={lock} />
    </section>
  );
}

function AiMetricsRetention({
  accessKey,
  lock,
  refresh,
}: {
  accessKey: string;
  lock: (message: string) => void;
  refresh: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const update = useNetworkWrite(lock, accessKey);
  async function purge() {
    if (await update.save('metrics/purge', { confirm: true })) {
      setConfirming(false);
      refresh();
    }
  }
  return (
    <section className="card bg-base-100 border border-base-300">
      <div className="card-body p-4 sm:p-6 gap-3">
        <h3 className="card-title text-base">Imported metrics retention</h3>
        <p className="text-sm text-base-content/70">
          WID retains imported usage records for up to 90 days.
        </p>
        {update.error && (
          <p className="alert alert-error alert-soft text-sm" role="alert">
            {update.error}
          </p>
        )}
        {confirming ? (
          <NetworkPurgeConfirmation<{ records: number }>
            accessKey={accessKey}
            path="metrics/purge-preview"
            lock={lock}
            describe={({ records }) => `Delete all ${records} imported usage records?`}
            cancel={() => setConfirming(false)}
            confirm={purge}
            action="Delete imported records"
            busy={update.busy}
          />
        ) : (
          <div className="card-actions">
            <button
              type="button"
              className="btn btn-ghost text-error"
              onClick={() => setConfirming(true)}
            >
              Purge imported metrics
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function AiUsageTables({ report, timezone }: { report: AiUsageReport; timezone: string }) {
  const observations = report.observations;
  const metrics = report.metrics;
  return (
    <>
      <NetworkReportTable
        title="Observed services"
        columns={[
          { label: 'Day', cell: (row) => row.day },
          { label: 'Service', cell: (row) => row.service },
          { label: 'Application', cell: (row) => row.application },
          { label: 'Observations', cell: (row) => row.observations },
          { label: 'Approval', cell: (row) => approvalLabel(row.approval) },
          {
            label: 'First observed',
            cell: (row) => observationTime(row.firstObservedAt, timezone),
          },
          { label: 'Last observed', cell: (row) => observationTime(row.lastObservedAt, timezone) },
          {
            label: 'Evidence',
            cell: (row) => (
              <details className="min-w-28">
                <summary className="cursor-pointer">{row.confidence} confidence</summary>
                <p>{row.reason}</p>
                <p className="text-xs text-base-content/70">
                  {row.ruleId} · {row.category}
                </p>
              </details>
            ),
          },
        ]}
        rows={observations}
        rowKey={(row) => JSON.stringify([row.day, row.application, row.service])}
        emptyMessage="No matching AI services were observed in retained samples for this window."
      />
      <NetworkReportTable
        title="Imported usage metrics"
        columns={[
          { label: 'Day', cell: (row) => row.day },
          { label: 'Service', cell: (row) => row.service },
          { label: 'Model', cell: (row) => row.model ?? 'Unknown' },
          { label: 'Requests', cell: (row) => row.requests ?? 'Unknown' },
          { label: 'Input tokens', cell: (row) => row.inputTokens ?? 'Unknown' },
          { label: 'Output tokens', cell: (row) => row.outputTokens ?? 'Unknown' },
          { label: 'Cache tokens', cell: (row) => row.cacheTokens ?? 'Unknown' },
          {
            label: 'Cost',
            cell: (row) =>
              row.costMinor !== null && row.currency
                ? `${row.costMinor} minor units · ${row.currency}`
                : 'Unknown',
          },
          {
            label: 'Source',
            cell: (row) => (
              <>
                <p>{row.source}</p>
                <p className="text-xs text-base-content/70">{row.definition}</p>
              </>
            ),
          },
          {
            label: 'Task',
            cell: (row) =>
              row.taskId ? (
                <a className="link" href={`${taskPath(row.taskId)}?context=`}>
                  Open task
                </a>
              ) : (
                'Unassigned'
              ),
          },
        ]}
        rows={metrics}
        rowKey={(row) => JSON.stringify([row.source, row.id])}
        emptyMessage="No usage metrics imported for this window."
      />
    </>
  );
}

function approvalLabel(approval?: Approval) {
  if (approval === 'allow') return 'Allowed';
  if (approval === 'review') return 'Review';
  if (approval === 'deny') return 'Denied by policy';
  return 'Unknown';
}
