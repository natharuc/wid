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
  return (
    <span
      role="status"
      className={`badge ${recording ? 'badge-success badge-soft' : 'badge-outline'}`}
    >
      {status.available ? stateLabels[status.state] : 'Unavailable on this computer'}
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
  return (
    <section className="card bg-base-100 border border-base-300">
      <div className="card-body p-4 sm:p-6 gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="card-title text-base">Collection</h3>
          <NetworkCollectionStatus status={status} />
        </div>
        <p className="text-sm text-base-content/70">
          WID samples established TCP connections and local UDP endpoints for selected applications
          in your Windows user session. Snapshots can miss short connections. Transfer sizes and
          remote UDP destinations are unavailable from these samples.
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
              {status.retentionDays} {status.retentionDays === 1 ? 'day' : 'days'}, up to 240
              snapshots
            </dd>
          </div>
        </dl>
        {status.lastError && (
          <p className="alert alert-warning alert-soft text-sm" role="status">
            {status.lastError}
          </p>
        )}
        {status.available && status.state !== 'disabled' && (
          <>
            <dl className="text-sm">
              <dt className="text-base-content/70">Selected applications</dt>
              <dd className="font-medium break-words">
                {status.applications.map(displayApplication).join(', ')}
              </dd>
            </dl>
            <div className="card-actions">
              <button
                className="btn btn-outline"
                type="button"
                disabled={busy}
                onClick={() => void run({ action: recording ? 'pause' : 'resume', body: {} })}
              >
                {recording ? 'Pause collection' : 'Resume selected applications'}
              </button>
              <button
                className="btn btn-ghost"
                type="button"
                disabled={busy}
                onClick={() => void run({ action: 'disable', body: {} })}
              >
                Disable collection
              </button>
            </div>
          </>
        )}
        {status.available && <DetectedApplications status={status} busy={busy} run={run} />}
      </div>
    </section>
  );
}

function DetectedApplications({
  status,
  busy,
  run,
}: {
  status: NetworkStatus;
  busy: boolean;
  run: (command: NetworkCommand) => Promise<boolean>;
}) {
  const enabling = status.state === 'disabled';
  const detected = status.suggestedApplications;
  const approved = new Set(status.applications);
  const additions = detected.filter((application) => !approved.has(application));
  const approve = () =>
    void run({
      action: enabling ? 'enable' : 'approve-applications',
      body: { consent: true, expectedApplications: enabling ? detected : additions },
    });
  return (
    <section className="space-y-3 border-t border-base-300 pt-4">
      <h4 className="text-sm font-medium">Detected applications</h4>
      {detected.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label="Detected applications">
          {detected.map((name) => {
            const needsApproval = !enabling && !approved.has(name);
            return (
              <li
                key={name}
                className={`badge ${needsApproval ? 'badge-primary badge-soft' : 'badge-outline'}`}
              >
                {displayApplication(name)}
                {needsApproval && ' · Approval needed'}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-base-content/70">No supported applications detected.</p>
      )}
      {(enabling || additions.length > 0) && (
        <>
          {detected.length > 0 && (
            <p className="text-sm text-base-content/70">
              {enabling
                ? 'Enable collection to approve local network sampling for the listed applications.'
                : 'Approve local network sampling for the applications marked Approval needed.'}
            </p>
          )}
          <button
            className="btn btn-primary"
            type="button"
            onClick={approve}
            disabled={busy || detected.length === 0}
          >
            {enabling ? 'Enable collection' : 'Approve detected applications'}
          </button>
        </>
      )}
    </section>
  );
}
