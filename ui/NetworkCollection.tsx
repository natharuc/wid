import { useState, type FormEvent } from 'react';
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
          <EnableCollectionForm status={status} busy={busy} run={run} />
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

function EnableCollectionForm({
  status,
  busy,
  run,
}: {
  status: NetworkStatus;
  busy: boolean;
  run: (command: NetworkCommand) => Promise<boolean>;
}) {
  const [inputError, setInputError] = useState('');
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const applications = String(form.get('applications'))
      .split(',')
      .map((name) => name.trim());
    const validApplicationName = (name: string) => {
      const normalized = name.replace(/\.exe$/i, '');
      return (
        /^[a-z0-9][a-z0-9_. -]{0,63}$/i.test(name) &&
        !/\.exe$/i.test(normalized) &&
        normalized.trim() === normalized
      );
    };
    if (applications.length > 24 || !applications.every(validApplicationName)) {
      setInputError('Enter up to 24 exact application names. Separate names with commas.');
      return;
    }
    if (form.get('consent') !== 'on') return;
    setInputError('');
    void run({
      action: 'enable',
      body: { applications, retentionDays: Number(form.get('retention')), consent: true },
    });
  };
  return (
    <form onSubmit={submit} className="space-y-4 border-t border-base-300 pt-4">
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_9rem]">
        <label className="fieldset">
          <span className="fieldset-legend">Application names</span>
          <input
            className="input w-full"
            name="applications"
            defaultValue={status.applications.join(', ')}
            type="text"
            placeholder="node.exe, Code.exe"
            maxLength={1600}
            autoComplete="off"
            spellCheck={false}
            required
          />
          <span className="label whitespace-normal">Exact process names separated by commas.</span>
        </label>
        <label className="fieldset">
          <span className="fieldset-legend">Retention (days)</span>
          <input
            className="input w-full"
            name="retention"
            type="number"
            min={1}
            max={7}
            step={1}
            defaultValue={status.retentionDays}
            required
          />
        </label>
      </div>
      <label className="flex items-start gap-2 text-sm">
        <input
          className="checkbox checkbox-primary checkbox-sm"
          name="consent"
          type="checkbox"
          required
        />
        <span>I authorize WID to collect local socket metadata for these applications.</span>
      </label>
      {inputError && (
        <p role="alert" className="text-sm text-error">
          {inputError}
        </p>
      )}
      <button className="btn btn-primary" disabled={busy}>
        Enable collection
      </button>
    </form>
  );
}
