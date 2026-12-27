import { useEffect, useState } from 'react';
import { MonitorX, Settings2 } from 'lucide-react';
import { localDay, reportWindow } from '../src/domain/time';
import { AiUsageView } from './AiUsageView';
import { useService } from './live';
import { LocalProtectionCheck } from './LocalProtectionCheck';
import { startNetworkSession } from './network-api';
import {
  legacyNetworkHref,
  networkAgentHref,
  networkPageHref,
  readNetworkRoute,
  type NetworkRoute,
  type NetworkScreen,
} from './network-routes';
import { NetworkAlerts } from './NetworkAlerts';
import { NetworkCallAgentView } from './NetworkCallAgentView';
import { NetworkCollectionStatus } from './NetworkCollection';
import { NetworkOverview } from './NetworkOverview';
import { NetworkReportWindow, type ReportDays } from './NetworkReportTable';
import { NetworkSettingsDialog } from './NetworkSettingsDialog';
import { NetworkSnapshots } from './NetworkSnapshots';
import { NetworkSummary } from './NetworkSummary';
import { NetworkTrafficView } from './NetworkTrafficView';
import { pagePaths } from './navigation';
import { Empty, Loading, Panel, Problem } from './parts';
import { ProtectionRules } from './ProtectionRules';
import { Link, useNavigate, usePlace } from './router';
import { SecurityHeader } from './SecurityHeader';
import { RequestError } from './session';
import { useNetworkSession } from './useNetworkSession';

const views = [
  { page: 'overview', title: 'Overview' },
  { page: 'usage', title: 'AI services' },
  { page: 'connections', title: 'Connections' },
  { page: 'traffic', title: 'Traffic' },
  { page: 'policy', title: 'Policy' },
] as const satisfies readonly { page: NetworkScreen; title: string }[];

export function NetworkPage() {
  const place = usePlace();
  const navigate = useNavigate();
  const route = readNetworkRoute(place.pathname, place.search);
  // Earlier versions had other addresses for some of these pages.
  useEffect(() => {
    const moved =
      legacyNetworkHref(window.location) ??
      (route.page === 'protection' ? pagePaths.security : undefined);
    if (moved) navigate(moved, { replace: true });
  }, [route.page, navigate]);
  const access = useNetworkAccess();
  if (route.page === 'protection') return null;
  const changeDays = (days: ReportDays) =>
    navigate(
      route.page === 'agent'
        ? networkAgentHref(route.agentId, days)
        : networkPageHref(route.page, days),
      { replace: true },
    );
  const current = route.page === 'alerts' ? 'alerts' : route.page === 'check' ? 'check' : 'network';
  return (
    <>
      <SecurityHeader current={current} />
      {access.state === 'opening' && <Loading />}
      {access.state === 'failed' && (
        <Problem message={access.message} retry={() => window.location.reload()} />
      )}
      {access.state === 'unavailable' && (
        <Panel>
          <Empty icon={MonitorX} title="Available only on Windows">
            WID observes connections and checks texts in this page only on Windows.
          </Empty>
        </Panel>
      )}
      {access.state === 'open' && <NetworkWorkspace route={route} onDaysChange={changeDays} />}
    </>
  );
}

type Access = { state: 'opening' | 'open' | 'unavailable' } | { state: 'failed'; message: string };
function useNetworkAccess(): Access {
  const [access, setAccess] = useState<Access>({ state: 'opening' });
  useEffect(() => {
    let mounted = true;
    startNetworkSession().then(
      () => mounted && setAccess({ state: 'open' }),
      (error: Error) =>
        mounted &&
        setAccess(
          error instanceof RequestError && [404, 501].includes(error.status)
            ? { state: 'unavailable' }
            : { state: 'failed', message: error.message },
        ),
    );
    return () => {
      mounted = false;
    };
  }, []);
  return access;
}

function NetworkWorkspace({
  route,
  onDaysChange,
}: {
  route: NetworkRoute;
  onDaysChange: (days: ReportDays) => void;
}) {
  const { timezone } = useService();
  const { page, days } = route;
  if (page === 'alerts')
    return <NetworkAlerts timezone={timezone} days={days} onDaysChange={onDaysChange} />;
  if (page === 'check')
    return (
      <div className="max-w-3xl">
        <LocalProtectionCheck />
      </div>
    );
  const selected = page === 'agent' ? 'overview' : page;
  return (
    <div className="space-y-4">
      <nav className="flex gap-1 overflow-x-auto [scrollbar-width:none]" aria-label="Network">
        {views.map((view) => (
          <Link
            key={view.page}
            className={`btn btn-sm shrink-0 font-normal ${view.page === selected ? 'btn-neutral' : 'btn-ghost'}`}
            href={networkPageHref(view.page, days)}
            aria-current={view.page === page ? 'page' : undefined}
          >
            {view.title}
          </Link>
        ))}
      </nav>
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
      {page === 'policy' && <ProtectionRules />}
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
          className="btn btn-sm bg-base-100"
          aria-haspopup="dialog"
          disabled={!session.status}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings2 size={16} aria-hidden="true" />
          Network settings
        </button>
      </div>
      {!settingsOpen && session.notice && <Problem message={session.notice} />}
      {session.refreshError && (
        <Problem message={session.refreshError} retry={() => void session.refresh()} />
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
      {session.refreshError && <Problem message={session.refreshError} />}
      {(!session.refreshError || snapshots.length > 0) && (
        <NetworkSnapshots snapshots={snapshots} timezone={timezone} loading={session.loading} />
      )}
    </section>
  );
}
