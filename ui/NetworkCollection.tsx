import { alertTone, badgeTone } from './labels';
import type { NetworkCommand, NetworkStatus } from './network-api';
import { observationTime } from './NetworkSnapshots';

const stateLabels = {
  disabled: 'Disabled',
  paused: 'Paused',
  recording: 'Recording',
};

const applicationLabels: Readonly<Record<string, string>> = {
  'gemini-cli': 'Gemini CLI',
  'github-copilot': 'GitHub Copilot',
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  opencode: 'OpenCode',
};

function displayApplication(name: string) {
  return Object.hasOwn(applicationLabels, name) ? applicationLabels[name] : name;
}

export function NetworkCollectionStatus({ status }: { status: NetworkStatus }) {
  const recording = status.available && status.state === 'recording';
  const waitingForApplications = recording && status.applications.length === 0;
  let label = stateLabels[status.state];
  if (waitingForApplications) label = 'Waiting for applications';
  if (!status.available) label = 'Unavailable on this computer';
  return (
    <span
      role="status"
      className={`badge ${recording && !waitingForApplications ? badgeTone.good : 'badge-outline'}`}
    >
      {label}
    </span>
  );
}

export function NetworkCollection({
  status,
  timezone,
  busy,
  run,
}: {
  status: NetworkStatus;
  timezone: string;
  busy: boolean;
  run: (command: NetworkCommand) => Promise<boolean>;
}) {
  const recording = status.state === 'recording';
  const disabled = status.state === 'disabled';
  const automatic = status.scopeMode === 'automatic';
  const applications = disabled ? status.suggestedApplications : status.applications;
  return (
    <section className="card bg-base-100 border border-base-content/15">
      <div className="card-body p-4 sm:p-6 gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="card-title text-base">Collection</h3>
          <NetworkCollectionStatus status={status} />
        </div>
        <p className="text-sm text-base-content/70">
          WID samples established TCP connections and local UDP endpoints in your Windows user
          session. Physical-adapter traffic totals cover the whole computer.
        </p>
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-base-content/70">Last observation</dt>
            <dd className="font-medium">
              {status.lastObservationAt ? (
                <time dateTime={status.lastObservationAt}>
                  {observationTime(status.lastObservationAt, timezone)}
                </time>
              ) : (
                'None yet'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-base-content/70">Sampling interval</dt>
            <dd className="font-medium">60 seconds</dd>
          </div>
          <div>
            <dt className="text-base-content/70">Retention</dt>
            <dd className="font-medium">
              The last 240 samples, which is four hours. None older than{' '}
              {status.retentionDays === 1 ? 'a day' : `${status.retentionDays} days`}.
            </dd>
          </div>
        </dl>
        {status.lastError && (
          <p className={`alert text-sm ${alertTone.warning}`} role="status">
            {status.lastError}
          </p>
        )}
        {status.available && (
          <section className="space-y-3 border-t border-base-content/15 pt-4">
            <h4 className="text-sm font-medium">
              {disabled ? 'Detected applications' : 'Applications in scope'}
            </h4>
            {applications.length ? (
              <ul className="flex flex-wrap gap-2">
                {applications.map((name) => (
                  <li key={name} className="badge badge-outline">
                    {displayApplication(name)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-base-content/70">No supported applications detected.</p>
            )}
            <p className="text-sm text-base-content/70">
              {disabled || automatic
                ? 'Automatic collection includes supported agents as WID detects them.'
                : 'Collection is limited to the applications selected in the CLI.'}
            </p>
            <div className="card-actions">
              <button
                className={disabled ? 'btn btn-primary' : 'btn btn-outline'}
                type="button"
                disabled={busy}
                onClick={() =>
                  void run({
                    action: disabled ? 'enable' : recording ? 'pause' : 'resume',
                    body: {},
                  })
                }
              >
                {disabled
                  ? 'Enable automatic collection'
                  : recording
                    ? 'Pause collection'
                    : 'Resume collection'}
              </button>
              {!disabled && (
                <button
                  className="btn btn-ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => void run({ action: 'disable', body: {} })}
                >
                  Disable collection
                </button>
              )}
            </div>
          </section>
        )}
      </div>
    </section>
  );
}
