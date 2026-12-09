import { useState, type FormEvent } from 'react';
import { observationTime } from './NetworkSnapshots';
import { NetworkReportTable, NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { useNetworkReport } from './useNetworkReport';

interface ProtocolObservations {
  protocol: 'tcp' | 'udp';
  observations: number;
}

interface ApplicationObservations {
  application: string;
  observations: number;
}

interface DestinationObservations {
  address: string | null;
  kind: 'public' | 'local' | 'loopback' | 'unresolved' | 'special';
  observations: number;
}

interface HourlyObservations {
  hour: string;
  observations: number;
  snapshots: number;
}

interface NetworkSummaryData {
  timezone: string;
  days: ReportDays;
  firstObservationAt: string | null;
  lastObservationAt: string | null;
  snapshotCount: number;
  truncatedSnapshots: number;
  attributionSkipped: number;
  protocols: ProtocolObservations[];
  applications: ApplicationObservations[];
  destinations: DestinationObservations[];
  buckets: HourlyObservations[];
}

export function NetworkSummary({
  accessKey,
  applications,
  revision,
  lock,
}: {
  accessKey: string;
  applications: string[];
  revision: string;
  lock: (message: string) => void;
}) {
  const [days, setDays] = useState<ReportDays>(1);
  const [application, setApplication] = useState('');
  const query = new URLSearchParams({ days: String(days) });
  if (application) query.set('application', application);
  const report = useNetworkReport<NetworkSummaryData>(
    accessKey,
    `summary?${query}`,
    lock,
    revision,
  );
  const knownApplications = new Set([
    ...applications,
    ...(report.data?.applications.map((item) => item.application) ?? []),
  ]);

  function applyFilter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('application')).trim();
    setApplication(name);
  }

  return (
    <section className="space-y-4">
      <div className="card bg-base-100 border border-base-300">
        <div className="card-body p-4 sm:p-6 gap-3">
          <h2 className="card-title text-base">Network summary</h2>
          <div className="flex flex-wrap items-end gap-4">
            <NetworkReportWindow value={days} onChange={setDays} />
            <form className="flex flex-wrap items-end gap-2" onSubmit={applyFilter}>
              <label className="fieldset">
                <span className="fieldset-legend">Application filter</span>
                <input
                  className="input"
                  name="application"
                  list="known-network-apps"
                  maxLength={64}
                  placeholder="All applications"
                />
                <datalist id="known-network-apps">
                  {[...knownApplications].map((name) => (
                    <option value={name} key={name} />
                  ))}
                </datalist>
              </label>
              <button className="btn btn-outline mb-1">Apply filter</button>
            </form>
          </div>
          {application && (
            <p className="text-sm">
              Application: <strong>{application}</strong>
            </p>
          )}
          {report.loading && (
            <p className="text-sm" role="status">
              Loading network summary…
            </p>
          )}
          {report.failed && (
            <p className="alert alert-warning alert-soft text-sm" role="status">
              Could not refresh the network summary.
            </p>
          )}
          {report.data && <NetworkCoverage data={report.data} />}
        </div>
      </div>
      {report.data && report.data.snapshotCount > 0 && (
        <NetworkBreakdown key={query.toString()} data={report.data} />
      )}
    </section>
  );
}

function NetworkCoverage({ data }: { data: NetworkSummaryData }) {
  if (data.snapshotCount === 0) {
    return (
      <p className="text-sm text-base-content/70">
        No retained snapshots in this window. Coverage is unknown.
      </p>
    );
  }
  return (
    <>
      <dl className="grid gap-3 sm:grid-cols-3 text-sm">
        <div>
          <dt className="text-base-content/70">Retained snapshots</dt>
          <dd className="text-lg font-semibold tabular-nums">{data.snapshotCount}</dd>
        </div>
        <div>
          <dt className="text-base-content/70">Truncated snapshots</dt>
          <dd className="text-lg font-semibold tabular-nums">{data.truncatedSnapshots}</dd>
        </div>
        <div>
          <dt className="text-base-content/70">Attributions skipped</dt>
          <dd className="text-lg font-semibold tabular-nums">{data.attributionSkipped}</dd>
        </div>
      </dl>
      <p className="text-sm text-base-content/70">
        {data.firstObservationAt && (
          <time dateTime={data.firstObservationAt}>
            {observationTime(data.firstObservationAt, data.timezone)}
          </time>
        )}
        {data.lastObservationAt !== data.firstObservationAt && data.lastObservationAt && (
          <>
            {' '}
            to{' '}
            <time dateTime={data.lastObservationAt}>
              {observationTime(data.lastObservationAt, data.timezone)}
            </time>
          </>
        )}
        {' · '}
        {data.timezone}
      </p>
      <p className="text-sm text-base-content/70">
        Each count is a socket observation in a sample. A socket seen in several samples contributes
        to each one.
      </p>
    </>
  );
}

function NetworkBreakdown({ data }: { data: NetworkSummaryData }) {
  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
      <NetworkReportTable
        title="By protocol"
        columns={[
          { label: 'Protocol', cell: (row) => row.protocol.toUpperCase() },
          { label: 'Observations', cell: (row) => row.observations },
        ]}
        rows={data.protocols}
        rowKey={(row) => row.protocol}
        emptyMessage="No protocol observations for this filter."
      />
      <NetworkReportTable
        title="Applications in window"
        columns={[
          { label: 'Application', cell: (row) => row.application },
          { label: 'Observations', cell: (row) => row.observations },
        ]}
        rows={data.applications}
        rowKey={(row) => row.application}
        emptyMessage="No application observations for this filter."
      />
      <NetworkReportTable
        title="Top destinations"
        columns={[
          {
            label: 'IP address',
            cell: (row) => (
              <span className="font-mono whitespace-nowrap">{row.address ?? 'Unavailable'}</span>
            ),
          },
          { label: 'Scope', cell: (row) => <span className="capitalize">{row.kind}</span> },
          { label: 'Observations', cell: (row) => row.observations },
        ]}
        rows={data.destinations}
        rowKey={(row) => row.address ?? row.kind}
        emptyMessage="No destination observations for this filter."
      />
      <NetworkReportTable
        title="By hour"
        columns={[
          {
            label: 'Hour',
            cell: (row) => (
              <time dateTime={row.hour}>{observationTime(row.hour, data.timezone)}</time>
            ),
          },
          { label: 'Snapshots', cell: (row) => row.snapshots },
          { label: 'Observations', cell: (row) => row.observations },
        ]}
        rows={data.buckets}
        rowKey={(row) => row.hour}
        emptyMessage="No hourly observations for this filter."
      />
    </div>
  );
}
