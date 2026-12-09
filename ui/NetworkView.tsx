import { useEffect, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCallAgentView } from './NetworkCallAgentView';
import { networkCallAgentHash } from './NetworkCallCards';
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

type NetworkWorkspaceView =
  { id: (typeof views)[number]['id'] } | { id: 'call-agent'; agentId: string; days: ReportDays };

function selectedView(): NetworkWorkspaceView {
  const hash = window.location.hash;
  const detail = /^#agent\/([^/?]+)(?:\?(.*))?$/.exec(hash);
  if (detail) {
    try {
      const days = Number(new URLSearchParams(detail[2]).get('days'));
      return {
        id: 'call-agent',
        agentId: decodeURIComponent(detail[1]),
        days: days === 7 || days === 30 ? days : 1,
      };
    } catch {
      return { id: 'network' };
    }
  }
  return { id: views.find((view) => `#${view.id}` === hash)?.id ?? 'network' };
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
  const [days, setDays] = useState<ReportDays>(() => (view.id === 'call-agent' ? view.days : 1));
  useEffect(() => {
    const syncView = () => setView(selectedView());
    window.addEventListener('hashchange', syncView);
    return () => window.removeEventListener('hashchange', syncView);
  }, []);

  function changeAgentDays(agentId: string, nextDays: ReportDays) {
    window.history.replaceState(window.history.state, '', networkCallAgentHash(agentId, nextDays));
    setView({ id: 'call-agent', agentId, days: nextDays });
  }

  const selectedTab = view.id === 'call-agent' ? 'network' : view.id;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <nav className="tabs tabs-box" aria-label="Network workspace">
          {views.map(({ id, title }) => (
            <a
              key={id}
              className={`tab ${id === selectedTab ? 'tab-active' : ''}`}
              href={`#${id}`}
              aria-current={id === view.id ? 'page' : undefined}
            >
              {title}
            </a>
          ))}
        </nav>
      </div>
      {view.id === 'network' && (
        <NetworkDashboard
          initialStatus={initialStatus}
          timezone={timezone}
          days={days}
          onDaysChange={setDays}
        />
      )}
      {view.id === 'call-agent' && (
        <NetworkCallAgentView
          agentId={view.agentId}
          days={view.days}
          onDaysChange={(nextDays) => changeAgentDays(view.agentId, nextDays)}
          timezone={timezone}
        />
      )}
      {view.id === 'ai-usage' && <AiUsageView timezone={timezone} />}
      {view.id === 'data-protection' && <DataProtectionView timezone={timezone} />}
    </div>
  );
}

function NetworkDashboard({
  initialStatus,
  timezone,
  days,
  onDaysChange,
}: {
  initialStatus: NetworkStatus;
  timezone: string;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
}) {
  const session = useNetworkSession(initialStatus);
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
      <NetworkOverview
        days={days}
        onDaysChange={onDaysChange}
        timezone={timezone}
        revision={revision}
      />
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
