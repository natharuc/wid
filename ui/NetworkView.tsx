import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Download, LockKeyhole, RefreshCw } from 'lucide-react';
import { api, type Settings } from './api';
import { AiUsageView } from './AiUsageView';
import { DataProtectionView } from './DataProtectionView';
import { NetworkCollection } from './NetworkCollection';
import { NetworkPurgeConfirmation } from './NetworkPurgeConfirmation';
import { NetworkSnapshots } from './NetworkSnapshots';
import { NetworkSummary } from './NetworkSummary';
import { Shell } from './Shell';
import { NetworkAccessError, networkStatus, type NetworkStatus } from './network-api';
import { useNetworkSession } from './useNetworkSession';

interface NetworkAccess {
  key: string;
  initialStatus: NetworkStatus;
}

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
  const [access, setAccess] = useState<NetworkAccess>();
  const [lockedMessage, setLockedMessage] = useState('');
  const lock = useCallback((message: string) => {
    setAccess(undefined);
    setLockedMessage(message);
  }, []);
  useEffect(() => {
    const lockRestoredPage = (event: PageTransitionEvent) => {
      if (event.persisted) lock('');
    };
    window.addEventListener('pageshow', lockRestoredPage);
    return () => window.removeEventListener('pageshow', lockRestoredPage);
  }, [lock]);
  return access ? (
    <NetworkWorkspace access={access} timezone={timezone} lock={lock} />
  ) : (
    <NetworkUnlock message={lockedMessage} onUnlock={setAccess} />
  );
}

function NetworkUnlock({
  onUnlock,
  message,
}: {
  onUnlock: (access: NetworkAccess) => void;
  message: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState(message);
  const [opening, setOpening] = useState(false);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = input.current?.value.trim();
    if (!key || !input.current || request.current) return;
    input.current.value = '';
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setOpening(true);
    setNotice('');
    try {
      const initialStatus = await networkStatus(key, signal);
      if (!signal.aborted) onUnlock({ key, initialStatus });
    } catch (error) {
      if (signal.aborted) return;
      setNotice(
        error instanceof NetworkAccessError
          ? error.message
          : 'Network controls are unavailable. Check that WID is running.',
      );
      input.current?.focus();
    } finally {
      if (!signal.aborted) setOpening(false);
      request.current = null;
    }
  }

  return (
    <section className="card bg-base-100 border border-base-300 max-w-xl">
      <form className="card-body p-4 sm:p-6 gap-4" onSubmit={submit} autoComplete="off">
        <h2 className="card-title text-base">
          <LockKeyhole size={18} aria-hidden="true" />
          Unlock network controls
        </h2>
        <p className="text-sm text-base-content/70">
          On Windows, run <code className="font-mono text-base-content">wid network access</code> in
          a local terminal and enter the access key. Collection requires a separate opt-in.
        </p>
        <label className="fieldset">
          <span className="fieldset-legend">Access key</span>
          <input
            ref={input}
            className="input w-full"
            type="password"
            autoComplete="off"
            maxLength={256}
            required
          />
        </label>
        {notice && (
          <p className="alert alert-error alert-soft text-sm" role="alert">
            {notice}
          </p>
        )}
        <div className="card-actions">
          <button className="btn btn-primary" disabled={opening}>
            {opening ? 'Unlocking…' : 'Unlock'}
          </button>
        </div>
      </form>
    </section>
  );
}

function NetworkWorkspace({
  access,
  timezone,
  lock,
}: {
  access: NetworkAccess;
  timezone: string;
  lock: (message: string) => void;
}) {
  const [view, setView] = useState(selectedView);
  useEffect(() => {
    const syncView = () => setView(selectedView());
    window.addEventListener('hashchange', syncView);
    return () => window.removeEventListener('hashchange', syncView);
  }, []);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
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
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => lock('')}>
          <LockKeyhole size={16} aria-hidden="true" />
          Lock view
        </button>
      </div>
      {view === 'network' && <NetworkDashboard access={access} timezone={timezone} lock={lock} />}
      {view === 'ai-usage' && (
        <AiUsageView accessKey={access.key} timezone={timezone} lock={lock} />
      )}
      {view === 'data-protection' && (
        <DataProtectionView accessKey={access.key} timezone={timezone} lock={lock} />
      )}
    </div>
  );
}

function NetworkDashboard({
  access,
  timezone,
  lock,
}: {
  access: NetworkAccess;
  timezone: string;
  lock: (message: string) => void;
}) {
  const session = useNetworkSession(access.key, access.initialStatus, lock);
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
          Refresh snapshots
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
        busy={session.busy}
        run={session.run}
      />
      <NetworkSummary
        accessKey={access.key}
        applications={session.status.applications}
        revision={session.snapshots[0]?.id ?? ''}
        lock={lock}
      />
      {(!session.refreshError || session.snapshots.length > 0) && (
        <NetworkSnapshots
          snapshots={session.snapshots}
          timezone={timezone}
          loading={session.loading}
        />
      )}
      <NetworkHistoryActions
        accessKey={access.key}
        lock={lock}
        busy={session.busy}
        recording={session.status.state === 'recording'}
        run={session.run}
      />
    </div>
  );
}

function NetworkHistoryActions({
  accessKey,
  lock,
  busy,
  recording,
  run,
}: {
  accessKey: string;
  lock: (message: string) => void;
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
            accessKey={accessKey}
            path="purge-preview"
            lock={lock}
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
