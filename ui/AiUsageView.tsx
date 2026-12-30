import { useState } from 'react';
import type { StoredUsageRecord } from '../src/domain/ai-usage';
import { AiCatalog } from './AiCatalog';
import { formatCallCount } from './NetworkCallCards';
import { taskPath } from './navigation';
import { NetworkPurgeConfirmation } from './NetworkPurgeConfirmation';
import { observationTime } from './NetworkSnapshots';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { plural } from './format';
import { alertTone, textTone } from './labels';
import { Link } from './router';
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
  automaticMetrics: StoredUsageRecord[];
  metrics: StoredUsageRecord[];
  catalogVersion: number;
  snapshotCount: number;
  unattributed: number;
}

export function AiUsageView({
  timezone,
  days,
  onDaysChange,
}: {
  timezone: string;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
}) {
  const report = useNetworkReport<AiUsageReport>(`ai?days=${days}`);

  return (
    <section className="space-y-4" aria-labelledby="ai-usage-heading">
      <div className="card bg-base-100 border border-base-content/15">
        <div className="card-body p-4 sm:p-6 gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="card-title text-lg" id="ai-usage-heading">
              AI services
            </h2>
            <NetworkReportWindow value={days} onChange={onDaysChange} />
          </div>
          {report.loading && (
            <p className="text-sm" role="status">
              Loading AI services…
            </p>
          )}
          {report.failed && (
            <p className={`alert text-sm ${alertTone.warning}`} role="status">
              Could not refresh AI services.
            </p>
          )}
        </div>
      </div>
      {report.data && <AiUsageTables key={days} report={report.data} timezone={timezone} />}
      <AiMetricsRetention refresh={report.refresh} />
      <AiCatalog />
    </section>
  );
}

function AiMetricsRetention({ refresh }: { refresh: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const update = useNetworkWrite();
  async function purge() {
    if (await update.save('metrics/purge', { confirm: true })) {
      setConfirming(false);
      refresh();
    }
  }
  return (
    <section className="card bg-base-100 border border-base-content/15">
      <div className="card-body p-4 sm:p-6 gap-3">
        <h3 className="card-title text-base">Imported metrics retention</h3>
        <p className="text-sm text-base-content/70">
          WID retains imported usage records for up to 90 days.
        </p>
        <p className="text-sm text-base-content/70">
          Import authorized request, token or cost records with{' '}
          <code className="font-mono text-base-content">widpad ai import --consent</code>.
        </p>
        {update.error && (
          <p className={`alert text-sm ${alertTone.danger}`} role="alert">
            {update.error}
          </p>
        )}
        {confirming ? (
          <NetworkPurgeConfirmation<{ records: number }>
            path="metrics/purge-preview"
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
              className={`btn btn-ghost ${textTone.danger}`}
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
  return (
    <>
      <UsageMetricsTable
        title="Automatically collected usage"
        metrics={report.automaticMetrics}
        emptyMessage="No agent telemetry was received for this period."
      />
      <div className="space-y-2">
        <p className="text-sm text-base-content/70">
          {plural(report.snapshotCount, 'retained snapshot')} ·{' '}
          {plural(report.unattributed, 'unclassified socket observation')} · catalog v
          {report.catalogVersion}
        </p>
        <NetworkReportTable
          title="Network observations by AI service"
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
            {
              label: 'Last observed',
              cell: (row) => observationTime(row.lastObservedAt, timezone),
            },
            {
              label: 'Evidence',
              cell: (row) => (
                <details className="min-w-28">
                  <summary className="cursor-pointer py-1">{row.confidence} confidence</summary>
                  <p>{row.reason}</p>
                  <p className="text-xs text-base-content/70">
                    {row.ruleId} · {row.category}
                  </p>
                </details>
              ),
            },
          ]}
          rows={report.observations}
          rowKey={(row) => JSON.stringify([row.day, row.application, row.service])}
          emptyMessage="No matching AI services were observed in retained samples for this window."
        />
      </div>
      <UsageMetricsTable
        title="Imported usage metrics"
        metrics={report.metrics}
        emptyMessage="No usage metrics were imported for this period."
        includeTask
      />
    </>
  );
}

function UsageMetricsTable({
  title,
  metrics,
  emptyMessage,
  includeTask = false,
}: {
  title: string;
  metrics: readonly StoredUsageRecord[];
  emptyMessage: string;
  includeTask?: boolean;
}) {
  return (
    <NetworkReportTable<StoredUsageRecord>
      title={title}
      columns={[
        { label: 'Day', cell: (row) => row.day },
        { label: 'Service', cell: (row) => row.service },
        { label: 'Model', cell: (row) => row.model ?? 'Not recorded' },
        { label: 'Requests', cell: (row) => metricCount(row.requests) },
        { label: 'Input tokens', cell: (row) => metricCount(row.inputTokens) },
        { label: 'Output tokens', cell: (row) => metricCount(row.outputTokens) },
        { label: 'Cache tokens', cell: (row) => metricCount(row.cacheTokens) },
        {
          label: 'Cost',
          cell: (row) =>
            row.costMinor !== null && row.currency
              ? `${formatCallCount(row.costMinor)} minor units · ${row.currency}`
              : 'Not recorded',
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
        ...(includeTask
          ? [
              {
                label: 'Task',
                cell: (row: StoredUsageRecord) =>
                  row.taskId ? (
                    <Link className="link" href={`${taskPath(row.taskId)}?context=`}>
                      Open task
                    </Link>
                  ) : (
                    'Unassigned'
                  ),
              },
            ]
          : []),
      ]}
      rows={metrics}
      rowKey={(row) => JSON.stringify([row.source, row.id])}
      emptyMessage={emptyMessage}
    />
  );
}

function metricCount(value: string | null) {
  return value === null ? 'Not recorded' : formatCallCount(value);
}

function approvalLabel(approval?: Approval) {
  if (approval === 'allow') return 'Allowed';
  if (approval === 'review') return 'Review';
  if (approval === 'deny') return 'Flagged by Deny rule';
  return 'Unknown';
}
