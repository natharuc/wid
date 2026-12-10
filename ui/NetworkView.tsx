import { useEffect, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { localDay, reportWindow } from '../src/domain/time';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCallAgentView } from './NetworkCallAgentView';
import { NetworkCollectionStatus } from './NetworkCollection';
import { NetworkLink, NetworkNavigationProvider } from './NetworkLink';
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
import { useNetworkSession } from './useNetworkSession';

const views = [
  { page: 'overview', title: 'Overview' },
  { page: 'alerts', title: 'Alerts' },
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
  const [route, setRoute] = useState(currentRoute);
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
  useEffect(() => {
    function restoreRoute() {
      const legacy = legacyNetworkHref(window.location);
      if (legacy) window.history.replaceState(window.history.state, '', legacy);
      setRoute(currentRoute());
    }
    restoreRoute();
    window.addEventListener('popstate', restoreRoute);
    return () => window.removeEventListener('popstate', restoreRoute);
  }, []);

  function navigate(href: string) {
    if (href === `${window.location.pathname}${window.location.search}${window.location.hash}`)
      return;
    window.history.pushState(null, '', href);
    setRoute(currentRoute());
    window.scrollTo(0, 0);
  }

  function changeDays(days: ReportDays) {
    const href =
      route.page === 'agent'
        ? networkAgentHref(route.agentId, days)
        : networkPageHref(route.page, days);
    window.history.replaceState(window.history.state, '', href);
    setRoute({ ...route, days });
  }

  return (
    <NetworkNavigationProvider navigate={navigate}>
      <Shell page="network" timezone={timezone}>
        <NetworkWorkspace route={route} timezone={timezone} onDaysChange={changeDays} />
      </Shell>
    </NetworkNavigationProvider>
  );
}

function NetworkWorkspace({
  route,
  timezone,
  onDaysChange,
}: {
  route: NetworkRoute;
  timezone: string;
  onDaysChange: (days: ReportDays) => void;
}) {
  const { page, days } = route;
  const protectionPage =
    page === 'protection' || page === 'alerts' || page === 'policy' || page === 'check'
      ? page
      : undefined;
  const selectedTab =
    page === 'alerts'
      ? 'alerts'
      : protectionPage
        ? 'protection'
        : page === 'agent'
          ? 'overview'
          : page;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <nav className="tabs tabs-box" aria-label="Network workspace">
          {views.map(({ page: tab, title }) => (
            <NetworkLink
              key={tab}
              className={`tab ${tab === selectedTab ? 'tab-active' : ''}`}
              href={networkPageHref(tab, days)}
              aria-current={tab === page ? 'page' : undefined}
            >
              {title}
            </NetworkLink>
          ))}
        </nav>
      </div>
      {page === 'overview' && (
        <NetworkDashboard timezone={timezone} days={days} onDaysChange={onDaysChange} />
      )}
      {route.page === 'agent' && (
        <NetworkCallAgentView
          agentId={route.agentId}
          days={days}
          onDaysChange={onDaysChange}
          timezone={timezone}
        />
      )}
      {page === 'usage' && (
        <AiUsageView timezone={timezone} days={days} onDaysChange={onDaysChange} />
      )}
      {page === 'traffic' && (
        <NetworkTrafficView timezone={timezone} days={days} onDaysChange={onDaysChange} />
      )}
      {page === 'connections' && (
        <NetworkConnections timezone={timezone} days={days} onDaysChange={onDaysChange} />
      )}
      {protectionPage && (
        <DataProtectionView
          page={protectionPage}
          timezone={timezone}
          days={days}
          onDaysChange={onDaysChange}
        />
      )}
    </div>
  );
}

function NetworkDashboard({
  timezone,
  days,
  onDaysChange,
}: {
  timezone: string;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
}) {
  const session = useNetworkSession(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm">
          <span>Collection</span>
          {session.status && <NetworkCollectionStatus status={session.status} />}
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          aria-haspopup="dialog"
          disabled={!session.status}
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
        <div className="alert alert-warning alert-soft text-sm">
          <p role="status">{session.refreshError}</p>
          <button
            type="button"
            onClick={() => void session.refresh()}
            className="btn btn-outline btn-sm"
          >
            Retry collection status
          </button>
        </div>
      )}
      <NetworkOverview
        days={days}
        onDaysChange={onDaysChange}
        timezone={timezone}
        revision={String(session.collectionRevision)}
      />
      {settingsOpen && session.status && (
        <NetworkSettingsDialog
          session={{ ...session, status: session.status }}
          timezone={timezone}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </div>
  );
}

function NetworkConnections({
  timezone,
  days,
  onDaysChange,
}: {
  timezone: string;
  days: ReportDays;
  onDaysChange: (days: ReportDays) => void;
}) {
  const session = useNetworkSession();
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
      <NetworkSummary days={days} applications={session.status?.applications ?? []} />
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
