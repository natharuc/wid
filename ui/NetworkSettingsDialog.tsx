import { useEffect, useId, useRef, useState } from 'react';
import { Download, RefreshCw, X } from 'lucide-react';
import { NetworkCollection } from './NetworkCollection';
import { plural } from './format';
import { alertTone, textTone } from './labels';
import { NetworkPurgeConfirmation } from './NetworkPurgeConfirmation';
import type { NetworkStatus } from './network-api';
import type { useNetworkSession } from './useNetworkSession';

type NetworkSession = ReturnType<typeof useNetworkSession> & { status: NetworkStatus };

export function NetworkSettingsDialog({
  session,
  timezone,
  onClose,
}: {
  session: NetworkSession;
  timezone: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const busy = session.busy || session.loading;
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  function close() {
    dialog.current?.close();
  }

  return (
    <dialog ref={dialog} className="modal" aria-labelledby={titleId} onClose={onClose}>
      <div className="modal-box w-11/12 max-w-3xl max-h-[90dvh] flex flex-col overflow-hidden p-0">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-base-content/15 p-4 sm:p-6">
          <h2 id={titleId} className="text-lg font-semibold">
            Network settings
          </h2>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square"
            aria-label="Close network settings"
            autoFocus
            onClick={close}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto p-4 sm:p-6 space-y-4">
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={busy}
            onClick={() => void session.refresh()}
          >
            <RefreshCw size={16} aria-hidden="true" />
            Refresh collection
          </button>
          {session.notice && (
            <p className={`alert text-sm ${alertTone.danger}`} role="alert">
              {session.notice}
            </p>
          )}
          {session.refreshError && (
            <p className={`alert text-sm ${alertTone.warning}`} role="status">
              {session.refreshError}
            </p>
          )}
          <NetworkCollection
            status={session.status}
            timezone={timezone}
            busy={busy}
            run={session.run}
          />
          <NetworkHistoryActions
            busy={busy}
            recording={session.status.state === 'recording'}
            run={session.run}
          />
        </div>
      </div>
      <button
        type="button"
        className="modal-backdrop"
        aria-label="Close dialog backdrop"
        tabIndex={-1}
        onClick={close}
      />
    </dialog>
  );
}

function NetworkHistoryActions({
  busy,
  recording,
  run,
}: {
  busy: boolean;
  recording: boolean;
  run: NetworkSession['run'];
}) {
  const [confirming, setConfirming] = useState(false);
  async function purge() {
    if (await run({ action: 'purge', body: { confirm: true } })) setConfirming(false);
  }
  return (
    <section className="card bg-base-100 border border-base-content/15">
      <div className="card-body p-4 sm:p-6 gap-3">
        <h3 className="card-title text-base">Network history</h3>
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
              className={`btn btn-ghost ${textTone.danger}`}
              onClick={() => setConfirming(true)}
              disabled={busy || recording}
            >
              Purge network history
            </button>
          )}
        </div>
        {recording && (
          <p className="text-sm text-base-content/70">
            Pause collection before deleting the history.
          </p>
        )}
        {confirming && !recording && (
          <NetworkPurgeConfirmation<{ snapshots: number; findings: number; dailyCounts: number }>
            path="purge-preview"
            describe={({ snapshots, findings, dailyCounts }) =>
              `Delete ${plural(snapshots, 'network sample')}, ${plural(findings, 'notice')} and ${plural(dailyCounts, 'daily request count')}?`
            }
            cancel={() => setConfirming(false)}
            confirm={purge}
            action="Delete network history"
            busy={busy}
          />
        )}
      </div>
    </section>
  );
}
