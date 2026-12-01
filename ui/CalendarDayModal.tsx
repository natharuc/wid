import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api, type DayReport, type Snapshot } from './api';
import { contextQuery } from './context-scope';
import { DayDetails } from './DayDetails';
import { formatDay } from './workLabels';

type DayLoad =
  | { status: 'loading' }
  | { status: 'ready'; daily: DayReport; snapshot: Snapshot }
  | { status: 'error'; message: string };

export function CalendarDayModal({
  day,
  context,
  timezone,
  onClose,
}: {
  day: string;
  context: string;
  timezone: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [load, setLoad] = useState<DayLoad>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  useEffect(() => {
    let active = true;
    const suffix = contextQuery(context);
    void Promise.all([
      api<DayReport>(`day/${day}${suffix}`),
      api<Snapshot>(`snapshot${suffix}`),
    ]).then(
      ([daily, snapshot]) => {
        if (active) setLoad({ status: 'ready', daily, snapshot });
      },
      (error: Error) => {
        if (active) setLoad({ status: 'error', message: error.message });
      },
    );
    return () => {
      active = false;
    };
  }, [day, context, attempt]);

  const close = () => dialog.current?.close();
  return (
    <dialog ref={dialog} className="modal" aria-labelledby={titleId} onClose={onClose}>
      <div className="modal-box w-11/12 max-w-7xl max-h-[90dvh] flex flex-col overflow-hidden p-0">
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-base-300 p-4 sm:p-6">
          <div className="space-y-2 min-w-0">
            <h2 id={titleId} className="text-lg font-semibold">
              Day details · {formatDay(day)}
            </h2>
            <p className="text-xs text-base-content/60 break-words">
              {context || 'All contexts'}
              {load.status === 'ready' &&
                ` · ${load.daily.coverage === 'unknown' ? 'No records' : 'Partial coverage'}`}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square shrink-0"
            aria-label="Close day details"
            autoFocus
            onClick={close}
          >
            <X size={18} />
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto p-4 sm:p-6 space-y-6">
          {load.status === 'loading' && (
            <div role="status" className="flex items-center gap-3 py-12">
              <span className="loading loading-spinner loading-sm" />
              Loading day details…
            </div>
          )}
          {load.status === 'error' && (
            <div role="alert" className="alert alert-error alert-soft">
              <span>{load.message}</span>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => {
                  setLoad({ status: 'loading' });
                  setAttempt((value) => value + 1);
                }}
              >
                Retry
              </button>
            </div>
          )}
          {load.status === 'ready' && (
            <DayDetails day={day} daily={load.daily} snapshot={load.snapshot} timezone={timezone} />
          )}
        </div>
      </div>
      <button
        type="button"
        className="modal-backdrop"
        aria-label="Close dialog backdrop"
        onClick={close}
      />
    </dialog>
  );
}
