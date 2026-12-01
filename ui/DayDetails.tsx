import { ActivityView } from './ActivityView';
import { hours, type DayReport, type Snapshot } from './api';
import { WorkDigestView } from './WorkDigestView';

export function DayDetails({
  day,
  daily,
  snapshot,
  timezone,
}: {
  day: string;
  daily: DayReport;
  snapshot: Snapshot;
  timezone: string;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-base-300 py-4">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-sm font-medium">Recorded human work time</span>
          <strong className="text-2xl tabular-nums text-primary">
            {daily.humanTimeRecorded ? hours(daily.humanMinutes) : '—'}
          </strong>
        </div>
        <p className="text-xs text-base-content/60">
          {daily.humanTimeRecorded
            ? `${hours(daily.minutes.human_measured)} measured · ${hours(daily.minutes.human_estimated)} estimated`
            : 'Human work time unknown'}
        </p>
      </div>
      <WorkDigestView digest={daily.digest} events={snapshot.events} timezone={timezone} />
      <details className="collapse collapse-arrow border border-base-300 bg-base-100">
        <summary className="collapse-title font-medium text-sm">History and agent runtime</summary>
        <div className="collapse-content space-y-5">
          <p className="text-xs text-base-content/60">
            Agent runtime and waiting are excluded from human work time.
          </p>
          <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            <span>Agents: {hours(daily.minutes.agent_run)}</span>
            <span>Waiting / jobs: {hours(daily.minutes.wait)}</span>
          </div>
          <ActivityView
            page="day"
            day={day}
            snapshot={snapshot}
            daily={daily}
            timezone={timezone}
          />
        </div>
      </details>
    </>
  );
}
