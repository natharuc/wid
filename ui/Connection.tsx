import type { ReactNode } from 'react';
import { ExternalLink, RefreshCw, TriangleAlert } from 'lucide-react';
import { api } from './api';
import { formatInstant } from './format';
import { alertTone, textTone } from './labels';
import { useLive, type Connection } from './live';

function RecoveryNotice({ children }: { children: ReactNode }) {
  const { refresh } = useLive();
  return (
    <div role="alert" className={`alert ${alertTone.warning}`}>
      <TriangleAlert size={18} aria-hidden="true" />
      <span>{children}</span>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => void api('recovery', { method: 'DELETE' }).then(refresh, () => {})}
      >
        Dismiss
      </button>
    </div>
  );
}

// The content stays on the screen in these states, and the page tries again by itself.
const interruptions: Partial<Record<Connection, string>> = {
  offline: 'WID is not responding.',
  checking: 'WID is still checking this browser.',
};

export function Notices() {
  const { status, connection, updated } = useLive();
  const { recovery, damagedSettings } = status ?? {};
  const interruption = status && interruptions[connection];
  if (!updated && !recovery && !damagedSettings && !interruption) return null;
  return (
    <div className="mx-auto w-full max-w-screen-2xl space-y-2 px-4 pt-4 sm:px-6">
      {interruption && (
        <div role="status" className="alert alert-warning">
          <TriangleAlert size={18} aria-hidden="true" />
          <span>{interruption} Trying again. This page may be out of date.</span>
        </div>
      )}
      {updated && (
        <div role="status" className={`alert ${alertTone.info}`}>
          <RefreshCw size={18} aria-hidden="true" />
          <span>WID was updated to {status!.version}.</span>
          <button type="button" className="btn btn-sm" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      )}
      {recovery && (
        <RecoveryNotice>
          The journal file was damaged or missing, and WID restored the copy {recovery.restoredFrom}{' '}
          on {formatInstant(recovery.at, status!.timezone)}. Records made after that copy are
          missing.
          {recovery.damagedFile && ` The earlier file is kept as ${recovery.damagedFile}.`}
        </RecoveryNotice>
      )}
      {damagedSettings && (
        <RecoveryNotice>
          The settings file was damaged, and WID started with the default settings. Check Agents,
          Security and Settings. The earlier file is kept as {damagedSettings}.
        </RecoveryNotice>
      )}
    </div>
  );
}

const titles: Partial<Record<Connection, string>> = {
  offline: 'WID is not responding',
  checking: 'WID is still checking this browser',
  denied: 'This browser cannot open WID',
};

// Shown before the first answer, when there is no content to keep on the screen.
export function ConnectionScreen() {
  const { connection, problem, refresh } = useLive();
  if (connection === 'connecting')
    return (
      <div role="status" className="flex items-center gap-3 py-16 text-sm text-base-content/70">
        <span className="loading loading-spinner loading-sm" />
        Connecting to WID…
      </div>
    );
  return (
    <section className="card mx-auto mt-8 max-w-xl border border-base-content/15 bg-base-100">
      <div className="card-body gap-4">
        <h1 className="card-title">
          {connection === 'checking' ? (
            <span className="loading loading-spinner loading-sm" aria-hidden="true" />
          ) : (
            <TriangleAlert size={20} aria-hidden="true" className={textTone.warning} />
          )}
          {titles[connection]}
        </h1>
        <p className="text-sm">
          {connection === 'checking'
            ? 'Windows has not confirmed this browser yet. This page tries again by itself.'
            : problem}
        </p>
        {connection === 'checking' && (
          <p className="text-sm text-base-content/70">
            If it takes more than a minute, the file <code>logs/backend.jsonl</code> in the data
            folder of WID gives the reason. By default, this folder is{' '}
            <code>%LOCALAPPDATA%\wid</code>.
          </p>
        )}
        {connection === 'offline' && (
          <p className="text-sm text-base-content/70">
            This page connects as soon as WID answers. If it takes more than a minute, restart the
            WID service in Windows Services. If you installed WID with npm, run{' '}
            <code>wid start</code> in a terminal.
          </p>
        )}
        <div className="card-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void refresh()}>
            <RefreshCw size={14} aria-hidden="true" />
            Try again
          </button>
          <a
            href="https://github.com/natharuc/wid#readme"
            target="_blank"
            rel="noreferrer"
            className="btn btn-ghost btn-sm"
          >
            Help
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        </div>
      </div>
    </section>
  );
}
