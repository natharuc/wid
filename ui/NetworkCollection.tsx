import type { NetworkCommand, NetworkStatus } from './network-api';
import { observationTime } from './NetworkSnapshots';

const stateLabels = {
  disabled: 'Disabled',
  paused: 'Paused',
  recording: 'Recording',
};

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
          <h2 className="card-title text-base">Collection</h2>
          <span
            role="status"
            className={`badge ${recording ? 'badge-success badge-soft' : 'badge-outline'}`}
          >
            {status.available ? stateLabels[status.state] : 'Unavailable on this computer'}
          </span>
        </div>
        <p className="text-sm text-base-content/70">
          WID samples established TCP connections and local UDP endpoints for selected applications
          in your Windows user session. Snapshots can miss short connections. Traffic volume, UDP
          destinations and AI requests are unavailable.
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
        {status.available && status.state === 'disabled' && (
          <DetectedApplications applications={status.suggestedApplications} busy={busy} run={run} />
        )}
        {status.available && status.state !== 'disabled' && (
          <>
            <dl className="text-sm">
              <dt className="text-base-content/70">Selected applications</dt>
              <dd className="font-medium break-words">{status.applications.join(', ')}</dd>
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
      </div>
    </section>
  );
}

function DetectedApplications({
  applications,
  busy,
  run,
}: {
  applications: string[];
  busy: boolean;
  run: (command: NetworkCommand) => Promise<boolean>;
}) {
  const enable = () =>
    void run({
      action: 'enable',
      body: { consent: true, expectedApplications: applications },
    });
  return (
    <section className="space-y-3 border-t border-base-300 pt-4">
      <h3 className="text-sm font-medium">Detected applications</h3>
      {applications.length > 0 ? (
        <>
          <ul className="flex flex-wrap gap-2" aria-label="Detected applications">
            {applications.map((name) => (
              <li key={name} className="badge badge-outline">
                {name}
              </li>
            ))}
          </ul>
          <p className="text-sm text-base-content/70">
            Enable collection to approve local network sampling for the listed applications.
          </p>
        </>
      ) : (
        <p className="text-sm text-base-content/70">No supported applications detected.</p>
      )}
      <button
        className="btn btn-primary"
        type="button"
        onClick={enable}
        disabled={busy || !applications.length}
      >
        Enable collection
      </button>
    </section>
  );
}
