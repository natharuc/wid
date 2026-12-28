import { useEffect, useState } from 'react';
import { CalendarX2, ChevronLeft, ChevronRight } from 'lucide-react';
import { isCalendarDay, shiftDay } from '../src/domain/time';
import { withQuery, type DayReport, type MonthReport } from './api';
import { ConversationsWithoutRecord, UnfinishedReading } from './ConversationsWithoutRecord';
import { CopySummary } from './CopySummary';
import { DayRecords } from './DayRecords';
import { formatDay, hours, humanTime, monthName, plural, relativeDay } from './format';
import { useService } from './live';
import { dayPath } from './navigation';
import { Empty, Loading, PageHeader, Panel, Problem, StepLink } from './parts';
import { Link, useNavigate, usePlace } from './router';
import { usePolling, useResource } from './useResource';
import { useWorkContext } from './WorkContext';

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const shiftMonth = (month: string, offset: number) => {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7);
};

export function JournalPage() {
  const { today, timezone, revision } = useService();
  const { context, href } = useWorkContext();
  const navigate = useNavigate();
  const requested = new URLSearchParams(usePlace().search).get('day') ?? '';
  const day = isCalendarDay(requested) ? requested : today;
  const [month, setMonth] = useState(day.slice(0, 7));
  useEffect(() => setMonth(day.slice(0, 7)), [day]);
  const report = useResource<DayReport>(withQuery(`day/${day}`, { context }), revision, {
    keep: true,
  });
  const daily = report.data;
  // Conversations change without a new record in the journal.
  usePolling(report.reload, daily?.withoutRecord?.state === 'reading' ? 5_000 : undefined);

  useEffect(() => {
    const move = (event: KeyboardEvent) => {
      const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
      const busy =
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        document.querySelector('dialog[open]') ||
        (event.target instanceof HTMLElement && event.target.closest('input,select,textarea'));
      if (!step || busy || (step > 0 && day >= today)) return;
      navigate(href(dayPath(shiftDay(day, step))), { replace: true });
    };
    window.addEventListener('keydown', move);
    return () => window.removeEventListener('keydown', move);
  }, [day, today, href, navigate]);

  return (
    <>
      <PageHeader
        title={relativeDay(day, today)}
        detail={day === today || day === shiftDay(today, -1) ? formatDay(day) : undefined}
      >
        <div className="join">
          <StepLink href={href(dayPath(shiftDay(day, -1)))} disabled={false} label="Previous day">
            <ChevronLeft size={16} aria-hidden="true" />
          </StepLink>
          <StepLink href={href(dayPath(today))} disabled={false}>
            Today
          </StepLink>
          <StepLink href={href(dayPath(shiftDay(day, 1)))} disabled={day >= today} label="Next day">
            <ChevronRight size={16} aria-hidden="true" />
          </StepLink>
        </div>
        {daily && <CopySummary digest={daily.digest} time={daily} />}
      </PageHeader>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className={`space-y-5 ${report.stale ? 'opacity-60' : ''}`}>
          {report.error && <Problem message={report.error} retry={report.reload} />}
          {report.loading && <Loading label="Loading the day…" />}
          {daily && <Day report={daily} timezone={timezone} />}
          {daily?.withoutRecord && (
            <>
              <ConversationsWithoutRecord
                day={daily.digest.day}
                timezone={timezone}
                conversations={daily.withoutRecord.conversations}
              />
              <UnfinishedReading state={daily.withoutRecord.state} />
            </>
          )}
        </div>
        <div className="lg:sticky lg:top-20">
          <Calendar month={month} day={day} setMonth={setMonth} />
        </div>
      </div>
    </>
  );
}

function Day({ report, timezone }: { report: DayReport; timezone: string }) {
  const { digest, minutes } = report;
  const others = report.taskDetails.length - digest.items.length;
  const automatic = [
    minutes.agent_run ? `${hours(minutes.agent_run)} of agent runtime` : '',
    minutes.wait ? `${hours(minutes.wait)} of waiting` : '',
  ].filter(Boolean);
  return (
    <Panel
      title={digest.items.length ? plural(digest.items.length, 'task') : undefined}
      aside={
        report.humanTimeRecorded ? (
          <p className="text-sm">
            <strong className="tabular-nums">{hours(report.humanMinutes)}</strong> of human time{' '}
            <span className="text-base-content/70">
              ({hours(minutes.human_measured)} measured, {hours(minutes.human_estimated)} estimated)
            </span>
          </p>
        ) : (
          report.events > 0 && (
            <p className="text-sm text-base-content/70">Human time not recorded</p>
          )
        )
      }
    >
      {digest.items.length ? (
        <DayRecords digest={digest} timezone={timezone} />
      ) : (
        <Empty icon={CalendarX2} title="Nothing recorded on this day">
          Without records, WID does not know whether you worked.
        </Empty>
      )}
      {(automatic.length > 0 || others > 0) && (
        <p className="border-t border-base-content/15 pt-3 text-xs text-base-content/70">
          {[
            automatic.length ? `${automatic.join(' and ')}, not counted as human time.` : '',
            others > 0 ? `${plural(others, 'other task')} had only administrative updates.` : '',
          ]
            .filter(Boolean)
            .join(' ')}
        </p>
      )}
    </Panel>
  );
}

const levels = [
  { from: 6, color: 'bg-emerald-300 text-black dark:bg-emerald-700 dark:text-white' },
  { from: 3, color: 'bg-emerald-200 text-black dark:bg-emerald-800 dark:text-white' },
  { from: 1, color: 'bg-emerald-100 text-black dark:bg-emerald-900 dark:text-white' },
];

function Calendar({
  month,
  day,
  setMonth,
}: {
  month: string;
  day: string;
  setMonth: (month: string) => void;
}) {
  const { today, revision } = useService();
  const { context, href } = useWorkContext();
  const report = useResource<MonthReport>(withQuery(`month/${month}`, { context }), revision, {
    keep: true,
  });
  const data = report.data;
  const padding = data ? (new Date(`${data.days[0].day}T12:00:00Z`).getUTCDay() + 6) % 7 : 0;
  return (
    <Panel
      title={monthName(month)}
      aside={
        <div className="join">
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square join-item"
            aria-label="Previous month"
            onClick={() => setMonth(shiftMonth(month, -1))}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square join-item"
            aria-label="Next month"
            disabled={month >= today.slice(0, 7)}
            onClick={() => setMonth(shiftMonth(month, 1))}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      }
    >
      {report.error && <Problem message={report.error} retry={report.reload} />}
      {report.loading && <Loading label="Loading the month…" />}
      {data && (
        <div className={report.stale ? 'opacity-60' : ''}>
          <div className="grid grid-cols-7 gap-1">
            {weekdays.map((name) => (
              <span key={name} className="pb-1 text-center text-xs text-base-content/70">
                {name}
              </span>
            ))}
            {Array.from({ length: padding }, (_, index) => (
              <span key={index} />
            ))}
            {data.days.map((item) => {
              const color = levels.find(({ from }) => item.tasks >= from)?.color ?? '';
              const titles = data.highlights[item.day] ?? [];
              return (
                <Link
                  key={item.day}
                  href={href(dayPath(item.day))}
                  title={titles.join('\n') || undefined}
                  aria-label={`${formatDay(item.day)}, ${item.tasks ? plural(item.tasks, 'task') : 'no records'}${item.humanMinutes ? `, ${humanTime(item.humanMinutes, item.minutes.human_estimated)}` : ''}`}
                  aria-current={item.day === day ? 'date' : undefined}
                  className={`flex aspect-square flex-col items-center justify-center rounded-field text-sm tabular-nums outline-offset-1 hover:outline-2 hover:outline-base-content/30 ${color} ${item.day === day ? 'outline-2 outline-base-content' : ''} ${item.day > today ? 'text-base-content/60' : ''} ${item.day === today ? 'font-bold underline underline-offset-4' : ''}`}
                >
                  {Number(item.day.slice(8))}
                </Link>
              );
            })}
          </div>
          <dl className="mt-4 space-y-1.5 border-t border-base-content/15 pt-3 text-sm">
            <Row name="Days with records" value={`${data.coveredDays} of ${data.days.length}`} />
            <Row name="Tasks" value={String(data.tasks)} />
            <Row
              name="Human time recorded"
              value={
                data.totals.humanMinutes
                  ? humanTime(data.totals.humanMinutes, data.totals.estimatedMinutes)
                  : 'None'
              }
            />
            {data.daysWithoutTime > 0 && (
              <Row name="Days without time" value={String(data.daysWithoutTime)} />
            )}
          </dl>
          {data.warnings.map((message) => (
            <p key={message} role="alert" className="mt-3 text-sm">
              {message}
            </p>
          ))}
        </div>
      )}
    </Panel>
  );
}

function Row({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-base-content/70">{name}</dt>
      <dd className="font-medium tabular-nums">{value}</dd>
    </div>
  );
}
