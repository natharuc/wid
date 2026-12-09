import { useEffect, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCollectionStatus } from './NetworkCollection';
import { NetworkOverview } from './NetworkOverview';
import type { ReportDays } from './NetworkReportTable';
import { NetworkSettingsDialog } from './NetworkSettingsDialog';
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
  const [days, setDays] = useState<ReportDays>(1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const revision = session.snapshots[0]?.id ?? '';
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm">
          <span>Collection</span>
          <NetworkCollectionStatus status={session.status} />
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          aria-haspopup="dialog"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings2 size={16} aria-hidden="true" />
          Network settings
        </button>
      </div>
      {!settingsOpen && session.notice && (
        <p className="alert alert-error alert-soft text-sm" role="alert">
          {session.notice}
        </p>
      )}
      {session.refreshError && (
        <p className="alert alert-warning alert-soft text-sm" role="status">
          {session.refreshError}
        </p>
      )}
      <NetworkOverview days={days} onDaysChange={setDays} timezone={timezone} revision={revision} />
      <NetworkSummary days={days} applications={session.status.applications} revision={revision} />
      {(!session.refreshError || session.snapshots.length > 0) && (
        <NetworkSnapshots
          snapshots={session.snapshots}
          timezone={timezone}
          loading={session.loading}
        />
      )}
      {settingsOpen && (
        <NetworkSettingsDialog
          session={session}
          timezone={timezone}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}
