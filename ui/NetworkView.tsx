import { useEffect, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCollection } from './NetworkCollection';
import { NetworkPurgeConfirmation } from './NetworkPurgeConfirmation';
import { NetworkSnapshots } from './NetworkSnapshots';
import { NetworkSummary } from './NetworkSummary';
import { Shell } from './Shell';
import { networkStatus, type NetworkStatus } from './network-api';
import { useNetworkSession } from './useNetworkSession';

const views = [
  { id: 'network', title: 'Network' },
  { id: 'ai-usage', title: 'AI Usage' },
  { id: 'data-protection', title: 'Data Protection' },
] as const;

function selectedView() {
  return views.find((view) => `#${view.id}` === window.location.hash)?.id ?? 'network';
}

export function NetworkPage() {
  const [timezone, setTimezone] = useState('America/Sao_Paulo');
  useEffect(() => {
    let mounted = true;
    void api<Settings>('settings')
      .then((settings) => {
        if (mounted) setTimezone(settings.timezone);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);
  return (
    <Shell page="network" timezone={timezone}>
      <NetworkView timezone={timezone} />
    </Shell>
  );
}

function NetworkView({ timezone }: { timezone: string }) {
  const [status, setStatus] = useState<NetworkStatus>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void networkStatus(signal)
      .then((network) => {
        if (!signal.aborted) setStatus(network);
      })
      .catch(() => {
        if (!signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [attempt]);
  if (status) return <NetworkWorkspace initialStatus={status} timezone={timezone} />;
  if (!error) return <p role="status">Connecting to Network…</p>;
  return (
    <div className="alert alert-warning alert-soft">
      <p role="alert">Could not connect to the local Network service.</p>
      <button
        className="btn btn-outline btn-sm"
        type="button"
        onClick={() => {
          setError(false);
          setAttempt((previous) => previous + 1);
        }}
      >
        Retry connection
      </button>
    </div>
  );
}

function NetworkWorkspace({
  initialStatus,
  timezone,
}: {
  initialStatus: NetworkStatus;
  timezone: string;
}) {
  const [view, setView] = useState(selectedView);
  useEffect(() => {
    const syncView = () => setView(selectedView());
    window.addEventListener('hashchange', syncView);
    return () => window.removeEventListener('hashchange', syncView);
  }, []);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <nav className="tabs tabs-box" aria-label="Network workspace">
          {views.map(({ id, title }) => (
            <a
              key={id}
              className={`tab ${id === view ? 'tab-active' : ''}`}
              href={`#${id}`}
              aria-current={id === view ? 'page' : undefined}
            >
              {title}
            </a>
          ))}
        </nav>
      </div>
      {view === 'network' && <NetworkDashboard initialStatus={initialStatus} timezone={timezone} />}
      {view === 'ai-usage' && <AiUsageView timezone={timezone} />}
      {view === 'data-protection' && <DataProtectionView timezone={timezone} />}
    </div>
  );
}

function NetworkDashboard({
  initialStatus,
  timezone,
}: {
  initialStatus: NetworkStatus;
  timezone: string;
}) {
  const session = useNetworkSession(initialStatus);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={session.busy || session.loading}
          onClick={() => void session.refresh()}
        >
          <RefreshCw size={16} aria-hidden="true" />
          Refresh collection
        </button>
      </div>
      {session.notice && (
        <p className="alert alert-error alert-soft text-sm" role="alert">
          {session.notice}
        </p>
      )}
      {session.refreshError && (
        <p className="alert alert-warning alert-soft text-sm" role="status">
          {session.refreshError}
        </p>
      )}
      <NetworkCollection
        status={session.status}
        timezone={timezone}
        busy={session.busy || session.loading}
        run={session.run}
      />
      <NetworkSummary
        applications={session.status.applications}
        revision={session.snapshots[0]?.id ?? ''}
      />
      {(!session.refreshError || session.snapshots.length > 0) && (
        <NetworkSnapshots
          snapshots={session.snapshots}
          timezone={timezone}
          loading={session.loading}
        />
      )}
      <NetworkHistoryActions
        busy={session.busy}
        recording={session.status.state === 'recording'}
        run={session.run}
      />
    </div>
  );
}

function NetworkHistoryActions({
  busy,
  recording,
  run,
}: {
  busy: boolean;
  recording: boolean;
  run: ReturnType<typeof useNetworkSession>['run'];
}) {
  const [confirming, setConfirming] = useState(false);
  async function purge() {
    if (await run({ action: 'purge', body: { confirm: true } })) setConfirming(false);
  }
  return (
    <section className="card bg-base-100 border border-base-300">
      <div className="card-body p-4 sm:p-6 gap-3">
        <h2 className="card-title text-base">Network history</h2>
        <p className="text-sm text-base-content/70">
          The JSON export contains daily socket observation counts by application and protocol.
        </p>
        <div className="card-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void run({ action: 'export' })}
            disabled={busy}
          >
            <Download size={16} aria-hidden="true" />
            Export summary
          </button>
          {!confirming && (
            <button
              type="button"
              className="btn btn-ghost text-error"
              onClick={() => setConfirming(true)}
              disabled={busy || recording}
            >
              Purge network history
            </button>
          )}
        </div>
        {recording && (
          <p className="text-sm text-base-content/70">
            Pause collection before deleting snapshots.
          </p>
        )}
        {confirming && !recording && (
          <NetworkPurgeConfirmation<{ snapshots: number; findings: number }>
            path="purge-preview"
            describe={({ snapshots, findings }) =>
              `Delete ${snapshots} saved network snapshots and ${findings} metadata findings?`
            }
            cancel={() => setConfirming(false)}
            confirm={purge}
            action="Delete snapshots and findings"
            busy={busy}
          />
        )}
      </div>
    </section>
  );
}
