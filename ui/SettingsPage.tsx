import { useState, type ReactNode } from 'react';
import { ChartColumn, Clock, Download, Info, SunMoon } from 'lucide-react';
import { api, downloadExport, type Usage } from './api';
import { count, formatInstant, timeAgo } from './format';
import { alertTone, sourceName } from './labels';
import { useLive, useService } from './live';
import { pagePaths } from './navigation';
import { AgentIcon, Choices, PageHeader, Panel, Problem } from './parts';
import { Link } from './router';
import { usePolling, useResource } from './useResource';
import { useTheme, type ThemeChoice } from './useTheme';
import { useWorkContext } from './WorkContext';

const themes: { value: ThemeChoice; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];
const timezones = Intl.supportedValuesOf('timeZone');

export function SettingsPage() {
  const { theme, changeTheme } = useTheme();
  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid max-w-5xl items-start gap-5 lg:grid-cols-2">
        <TimeZone />
        <Panel title="Appearance" icon={SunMoon}>
          <Choices label="Theme" value={theme} options={themes} onChange={changeTheme} />
        </Panel>
        <ConversationFiles />
        <Export />
        <About />
      </div>
    </>
  );
}

// Runs one change at a time and keeps its result next to the control.
function useChange() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const run = async (change: () => Promise<unknown>, done = '') => {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await change();
      setMessage(done);
      return true;
    } catch (failure) {
      setError((failure as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const result: ReactNode = error ? (
    <Problem message={error} />
  ) : message ? (
    <p role="status" className="text-sm text-base-content/70">
      {message}
    </p>
  ) : null;
  return { busy, run, result };
}

function TimeZone() {
  const { timezone } = useService();
  const { refresh } = useLive();
  const { busy, run, result } = useChange();
  const save = (value: string) =>
    run(async () => {
      await api('settings', { method: 'PUT', body: { timezone: value } });
      await refresh();
    }, 'Saved.');
  return (
    <Panel title="Time zone" icon={Clock}>
      <select
        className="select w-full"
        aria-label="Time zone"
        value={timezone}
        disabled={busy}
        onChange={(event) => void save(event.target.value)}
      >
        {!timezones.includes(timezone) && <option value={timezone}>{timezone}</option>}
        {timezones.map((name) => (
          <option key={name} value={name}>
            {name.replaceAll('_', ' ')}
          </option>
        ))}
      </select>
      <p className="text-xs text-base-content/70">Decides on which day each record appears.</p>
      {result}
    </Panel>
  );
}

function ConversationFiles() {
  const usage = useResource<Usage>('usage?days=1');
  usePolling(usage.reload);
  const { busy, run, result } = useChange();
  const [confirming, setConfirming] = useState(false);
  const { timezone } = useService();
  const status = usage.data?.status;
  const turnOff = async (erase: boolean) => {
    await run(
      () => api('usage/settings', { body: { enabled: false, erase } }),
      erase ? 'Turned off. The counts and findings were deleted.' : 'Turned off.',
    );
    setConfirming(false);
    usage.reload();
  };
  return (
    <Panel
      title="Conversation files"
      icon={ChartColumn}
      aside={status && <span className="text-sm">{status.enabled ? 'On' : 'Off'}</span>}
    >
      {usage.error && <Problem message={usage.error} retry={usage.reload} />}
      {status && !status.enabled && (
        <p className="text-sm text-base-content/80">
          WID does not read the files of your agents.{' '}
          <Link className="link" href={pagePaths.usage}>
            See what it would keep
          </Link>
        </p>
      )}
      {status?.enabled && (
        <>
          <ul className="space-y-2 text-sm">
            {status.sources.map((source) => (
              <li key={source.agent} className="flex items-center gap-2">
                <AgentIcon agent={source.agent} />
                <span className="flex-1">{sourceName(source.agent)}</span>
                <span
                  className="text-base-content/70"
                  title={formatInstant(source.newestAt, timezone)}
                >
                  {count(source.files)} {source.files === 1 ? 'file' : 'files'}, newest{' '}
                  {timeAgo(source.newestAt)}
                  {source.problems > 0 && `, ${count(source.problems)} unreadable`}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-sm text-base-content/80">
            Your agents can read the counts, the model and project names, and the conversations
            without a record. They cannot read the exposed credentials.
          </p>
          {confirming ? (
            <div role="alert" className={`alert ${alertTone.warning}`}>
              <span className="text-sm">
                Delete the counts, the findings and their reviews? The files of the agents stay as
                they are.
              </span>
              <div className="flex gap-1">
                <button
                  type="button"
                  className="btn btn-sm btn-error"
                  disabled={busy}
                  onClick={() => void turnOff(true)}
                >
                  Delete
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={busy}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="card-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void turnOff(false)}
              >
                Stop reading
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                onClick={() => setConfirming(true)}
              >
                Stop and delete the counts
              </button>
            </div>
          )}
        </>
      )}
      {result}
    </Panel>
  );
}

function Export() {
  const { context } = useWorkContext();
  const { busy, run, result } = useChange();
  return (
    <Panel title="Export" icon={Download}>
      <p className="text-sm text-base-content/80">
        Tasks, records, sources, dates and time in one JSON file.
      </p>
      <div className="card-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => void run(() => downloadExport(context), 'Downloaded.')}
        >
          {busy && <span className="loading loading-spinner loading-xs" />}
          {context ? `Export ${context}` : 'Export all contexts'}
        </button>
      </div>
      {result}
    </Panel>
  );
}

function About() {
  const { version, command } = useService();
  return (
    <Panel title="About" icon={Info}>
      <dl className="space-y-3 text-sm">
        <div>
          <dt className="font-medium">Version</dt>
          <dd className="text-base-content/80">
            {version},{' '}
            <a
              className="link"
              href="https://github.com/natharuc/wid/releases"
              target="_blank"
              rel="noreferrer"
            >
              release notes
            </a>
          </dd>
        </div>
        <div>
          <dt className="font-medium">Where the data is</dt>
          <dd className="text-base-content/80">
            Only on this computer. WID accepts connections only from it and sends none of your data.
            The Windows service asks GitHub for new versions.
          </dd>
        </div>
        <div>
          <dt className="font-medium">Other MCP clients</dt>
          <dd className="text-base-content/80">
            Clients that connect by address need the local key. Run this in a terminal to see it:
            <code className="mt-2 block rounded-field bg-base-200 p-3 text-xs wrap-anywhere">
              {command} access
            </code>
          </dd>
        </div>
      </dl>
    </Panel>
  );
}
