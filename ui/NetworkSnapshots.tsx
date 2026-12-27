import { useState } from 'react';
import { alertTone } from './labels';
import type { NetworkSnapshot } from './network-api';

export function observationTime(observedAt: string, timezone: string) {
  return new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone: timezone,
  }).format(new Date(observedAt));
}

export function NetworkSnapshots({
  snapshots,
  timezone,
  loading,
}: {
  snapshots: NetworkSnapshot[];
  timezone: string;
  loading: boolean;
}) {
  const [selectedId, setSelectedId] = useState('');
  const snapshot = snapshots.find((item) => item.id === selectedId) ?? snapshots[0];

  return (
    <section className="card bg-base-100 border border-base-content/15">
      <div className="card-body p-4 sm:p-6 gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="card-title text-base">Observed sockets</h2>
          {snapshot && (
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span>Snapshot</span>
              <select
                className="select select-sm w-auto max-w-full"
                value={selectedId && snapshot.id === selectedId ? selectedId : ''}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                <option value="">Latest</option>
                {snapshots.map((item) => (
                  <option key={item.id} value={item.id}>
                    {observationTime(item.observedAt, timezone)}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {loading && !snapshot && <p role="status">Loading network observations…</p>}
        {!loading && !snapshot && (
          <p className="text-sm text-base-content/70">No snapshots recorded.</p>
        )}
        {snapshot && <SnapshotDetails snapshot={snapshot} timezone={timezone} />}
      </div>
    </section>
  );
}

function SnapshotDetails({ snapshot, timezone }: { snapshot: NetworkSnapshot; timezone: string }) {
  const hasGaps = snapshot.truncated || snapshot.attributionSkipped > 0;
  return (
    <>
      <p className="text-sm text-base-content/70">
        <time dateTime={snapshot.observedAt}>{observationTime(snapshot.observedAt, timezone)}</time>
        {' · '}
        {snapshot.rows.length} observed {snapshot.rows.length === 1 ? 'socket' : 'sockets'}
      </p>
      {hasGaps && (
        <div className={`alert text-sm ${alertTone.warning}`} role="status">
          <div>
            {snapshot.truncated && <p>This snapshot reached the socket limit.</p>}
            {snapshot.attributionSkipped > 0 && (
              <p>Process attribution skipped: {snapshot.attributionSkipped}.</p>
            )}
          </div>
        </div>
      )}
      {snapshot.rows.length === 0 ? (
        <p className="text-sm text-base-content/70">
          No matching sockets were observed at this sample time.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="table table-sm">
            <caption className="sr-only">Sockets in the selected network snapshot</caption>
            <thead>
              <tr>
                <th scope="col">Application</th>
                <th scope="col">Protocol</th>
                <th scope="col">Local endpoint</th>
                <th scope="col">Remote endpoint</th>
                <th scope="col">AI service indicator</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.rows.map((socket, index) => (
                <tr key={`${snapshot.id}:${index}`}>
                  <th scope="row" className="font-medium">
                    {socket.application}
                  </th>
                  <td>{socket.protocol.toUpperCase()}</td>
                  <td className="font-mono whitespace-nowrap">
                    {formatEndpoint(socket.localAddress, socket.localPort)}
                  </td>
                  <td className="font-mono whitespace-nowrap">
                    {socket.remoteAddress === null || socket.remotePort === null
                      ? 'Unavailable'
                      : formatEndpoint(socket.remoteAddress, socket.remotePort)}
                  </td>
                  <td>
                    {socket.classification ? (
                      <>
                        <p>{socket.classification.service}</p>
                        <p className="text-xs text-base-content/70">
                          {socket.classification.reason}
                        </p>
                      </>
                    ) : (
                      'Unknown'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function formatEndpoint(address: string, port: number) {
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}
