import { useEffect, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { localDay, reportWindow } from '../src/domain/time';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCallAgentView } from './NetworkCallAgentView';
import { NetworkCollectionStatus } from './NetworkCollection';
import { NetworkOverview } from './NetworkOverview';
import { NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import {
  legacyNetworkHref,
  networkAgentHref,
  networkPageHref,
  readNetworkRoute,
  type NetworkRoute,
  type NetworkScreen,
} from './network-routes';
import { NetworkSettingsDialog } from './NetworkSettingsDialog';
import { NetworkSnapshots } from './NetworkSnapshots';
import { NetworkSummary } from './NetworkSummary';
import { NetworkTrafficView } from './NetworkTrafficView';
import { Shell } from './Shell';
import { networkStatus, type NetworkStatus } from './network-api';
import { useNetworkSession } from './useNetworkSession';

const views = [
  { page: 'overview', title: 'Overview' },
  { page: 'usage', title: 'AI Usage' },
  { page: 'connections', title: 'Connections' },
  { page: 'traffic', title: 'Traffic' },
  { page: 'protection', title: 'Data Protection' },
] as const satisfies readonly { page: NetworkScreen; title: string }[];

function currentRoute(): NetworkRoute {
  const legacy = legacyNetworkHref(window.location);
  const url = legacy ? new URL(legacy, window.location.origin) : window.location;
  return readNetworkRoute(url.pathname, url.search);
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
  const [route, setRoute] = useState(currentRoute);
  useEffect(() => {
    const legacy = legacyNetworkHref(window.location);
    if (legacy) window.history.replaceState(window.history.state, '', legacy);
  }, []);

  function changeDays(days: ReportDays) {
    const href =
      route.page === 'agent'
        ? networkAgentHref(route.agentId, days)
        : networkPageHref(route.page, days);
    window.history.replaceState(window.history.state, '', href);
    setRoute({ ...route, days });
  }

  const { page, days } = route;
  const protectionPage =
    page === 'protection' || page === 'alerts' || page === 'policy' || page === 'check'
      ? page
      : undefined;
  const selectedTab = protectionPage ? 'protection' : page === 'agent' ? 'overview' : page;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <nav className="tabs tabs-box" aria-label="Network workspace">
          {views.map(({ page: tab, title }) => (
            <a
              key={tab}
              className={`tab ${tab === selectedTab ? 'tab-active' : ''}`}
              href={networkPageHref(tab, days)}
              aria-current={tab === page ? 'page' : undefined}
            >
              {title}
            </a>
          ))}
        </nav>
      </div>
      {page === 'overview' && (
        <NetworkDashboard
          initialStatus={initialStatus}
          timezone={timezone}
          days={days}
          onDaysChange={changeDays}
        />
      )}
      {route.page === 'agent' && (
        <NetworkCallAgentView
          agentId={route.agentId}
          days={days}
          onDaysChange={changeDays}
          timezone={timezone}
        />
      )}
      {page === 'usage' && (
        <AiUsageView timezone={timezone} days={days} onDaysChange={changeDays} />
      )}
      {page === 'traffic' && (
        <NetworkTrafficView timezone={timezone} days={days} onDaysChange={changeDays} />
      )}
      {page === 'connections' && (
        <NetworkConnections
          initialStatus={initialStatus}
          timezone={timezone}
          days={days}
          onDaysChange={changeDays}
        />
      )}
      {protectionPage && (
        <DataProtectionView
          page={protectionPage}
          timezone={timezone}
          days={days}
          onDaysChange={changeDays}
        />
      )}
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
  const session = useNetworkSession(initialStatus, false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const revision = session.status.lastObservationAt ?? '';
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

function NetworkConnections({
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
  const { firstDay, lastDay } = reportWindow(days, timezone);
  const snapshots = session.snapshots.filter(({ observedAt }) => {
    const day = localDay(observedAt, timezone);
    return day >= firstDay && day <= lastDay;
  });
  return (
    <section className="space-y-4" aria-labelledby="network-connections-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="network-connections-heading" className="text-lg font-semibold">
          Connections
        </h2>
        <NetworkReportWindow value={days} onChange={onDaysChange} />
      </div>
      <NetworkSummary
        days={days}
        applications={session.status.applications}
        revision={session.snapshots[0]?.id ?? ''}
      />
      {session.refreshError && (
        <p role="status" className="alert alert-warning alert-soft">
          {session.refreshError}
        </p>
      )}
      {(!session.refreshError || snapshots.length > 0) && (
        <NetworkSnapshots snapshots={snapshots} timezone={timezone} loading={session.loading} />
      )}
    </section>
  );
}
