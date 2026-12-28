import {
  ArrowRight,
  CalendarX2,
  ChartColumn,
  CircleCheck,
  KeyRound,
  ListChecks,
  NotebookPen,
  ShieldCheck,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { savesAmount } from '../src/domain/usage-measures';
import { withQuery, type Exposures, type Overview, type PromptChecks, type Usage } from './api';
import { ColumnChart, type Series } from './ColumnChart';
import { UnfinishedReading } from './ConversationsWithoutRecord';
import { CopySummary } from './CopySummary';
import { DayRecords } from './DayRecords';
import {
  compact,
  count,
  hours,
  humanTime,
  inSentence,
  longDay,
  plural,
  relativeDay,
  shortDay,
} from './format';
import { agentName } from './labels';
import { useService } from './live';
import { dayPath, pagePaths } from './navigation';
import { AgentIcon, Empty, Loading, PageHeader, Panel, Problem } from './parts';
import { checkedAgents, checkState } from './PromptChecks';
import { Link } from './router';
import { TaskLine } from './TaskLine';
import { ReadingState, readingWait } from './UsagePage';
import { usePolling, useResource } from './useResource';
import { useWorkContext } from './WorkContext';

const taskSeries: Series[] = [
  {
    id: 'tasks',
    label: 'Tasks',
    fill: 'fill-emerald-600 dark:fill-emerald-500',
    swatch: 'bg-emerald-600 dark:bg-emerald-500',
  },
];

export function OverviewPage() {
  const { today, timezone, revision } = useService();
  const { context, href } = useWorkContext();
  const overview = useResource<Overview>(withQuery('overview', { days: 14, context }), revision, {
    keep: true,
  });
  const data = overview.data;
  // Conversations change without a new record in the journal.
  usePolling(overview.reload, data?.withoutRecord?.state === 'reading' ? 5_000 : undefined);
  // Before the first record of the day, the last working day is the useful answer.
  const latest = data?.digests.find((digest) => digest.items.length > 0);
  const current = data?.days.find(({ day }) => day === latest?.day);
  const estimated = current?.minutes.human_estimated ?? 0;
  const open = data ? data.counts.active + data.counts.blocked : 0;
  const shownDay = latest?.day ?? today;
  const withoutRecord = data?.withoutRecord?.days[shownDay] ?? 0;

  return (
    <>
      <PageHeader title={longDay(today)} detail={context || undefined}>
        {latest && <CopySummary digest={latest} time={current} />}
      </PageHeader>
      {overview.error && <Problem message={overview.error} retry={overview.reload} />}
      {overview.loading && <Loading />}
      {data && (
        <div
          className={`grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem] ${overview.stale ? 'opacity-60' : ''}`}
        >
          <div className="min-w-0 space-y-5">
            <Panel
              title={latest ? relativeDay(latest.day, today) : 'Today'}
              icon={NotebookPen}
              aside={
                current?.humanTimeRecorded ? (
                  <span className="text-sm tabular-nums">
                    <strong>{hours(current.humanMinutes)}</strong> of human time
                    {estimated > 0 && (
                      <span className="text-base-content/70"> ({hours(estimated)} estimated)</span>
                    )}
                  </span>
                ) : undefined
              }
            >
              {latest ? (
                <>
                  {latest.day !== today && (
                    <p className="text-sm text-base-content/70">
                      Nothing recorded today yet. This is the last day with records.
                    </p>
                  )}
                  <DayRecords digest={latest} timezone={timezone} collapse />
                </>
              ) : (
                <Empty icon={CalendarX2} title="No records in the last 14 days">
                  Agents record the work while they do it.{' '}
                  <Link className="link" href={pagePaths.agents}>
                    Check which agents use WID
                  </Link>
                  .
                </Empty>
              )}
              {withoutRecord > 0 && (
                <p className="border-t border-base-content/15 pt-3">
                  <More href={href(dayPath(shownDay))}>
                    {plural(withoutRecord, 'AI conversation')} without a record
                  </More>
                </p>
              )}
              {data.withoutRecord && <UnfinishedReading state={data.withoutRecord.state} />}
            </Panel>
            {data.days.some(({ tasks }) => tasks > 0) && (
              <Panel
                title="Last 14 days"
                aside={<More href={href(pagePaths.journal)}>Journal</More>}
              >
                <ColumnChart
                  label="Tasks with records per day"
                  series={taskSeries}
                  format={count}
                  height={150}
                  columns={data.days.map((item) => ({
                    key: item.day,
                    tick: shortDay(item.day),
                    title: longDay(item.day),
                    values: { tasks: item.tasks },
                    note: item.humanTimeRecorded
                      ? `${humanTime(item.humanMinutes, item.minutes.human_estimated)} of human time`
                      : undefined,
                    href: href(dayPath(item.day)),
                  }))}
                />
                <p className="text-xs text-base-content/70">
                  Tasks with records per day. A day without records is unknown, not free.
                </p>
              </Panel>
            )}
            <Panel
              title="Open work"
              icon={ListChecks}
              aside={
                <More href={href(withQuery(pagePaths.tasks, { status: 'open' }))}>
                  All open tasks
                </More>
              }
            >
              {data.open.length ? (
                <>
                  <ul className="divide-y divide-base-content/15">
                    {data.open.map((task) => (
                      <TaskLine key={task.id} task={task} timezone={timezone} />
                    ))}
                  </ul>
                  {(open > data.open.length || data.counts.planned > 0) && (
                    <p className="text-xs text-base-content/70">
                      {[
                        open > data.open.length
                          ? `${count(open - data.open.length)} more in progress or blocked`
                          : '',
                        data.counts.planned ? `${count(data.counts.planned)} planned` : '',
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </p>
                  )}
                </>
              ) : (
                <Empty icon={CircleCheck} title="Nothing in progress">
                  {data.counts.planned > 0 && `${plural(data.counts.planned, 'task')} planned.`}
                </Empty>
              )}
            </Panel>
          </div>
          <div className="grid min-w-0 gap-5 md:grid-cols-2 xl:grid-cols-1">
            <SecuritySummary />
            <UsageSummary />
          </div>
        </div>
      )}
    </>
  );
}

function More({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="link-hover inline-flex items-center gap-1 py-1 text-sm">
      {children}
      <ArrowRight size={14} aria-hidden="true" />
    </Link>
  );
}

function SecuritySummary() {
  const found = useResource<Exposures>('exposures');
  const checks = useResource<PromptChecks>('prompt-checks');
  const status = found.data?.status;
  usePolling(found.reload, readingWait(status));
  usePolling(checks.reload);
  const open = found.data?.exposures.filter(
    (item) => item.state === 'open' && item.kind === 'credential',
  );
  const typed = open?.filter((item) => item.origins.includes('typed')).length ?? 0;
  return (
    <Panel
      title="Security"
      icon={ShieldCheck}
      aside={<More href={pagePaths.security}>Review</More>}
    >
      {found.error && <p className="text-sm">{found.error}</p>}
      {status && !status.enabled && (
        <p className="text-sm text-base-content/80">
          Conversations are not checked for exposed credentials.{' '}
          <Link href={pagePaths.usage} className="link">
            Set up
          </Link>
        </p>
      )}
      {status?.enabled && open && (open.length > 0 || status.lastReadAt) && (
        <div className="flex items-start gap-3">
          <KeyRound
            size={18}
            aria-hidden="true"
            className={`mt-1 ${open.length ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}
          />
          <div>
            <p className="text-2xl font-semibold">{count(open.length)}</p>
            <p className="text-sm text-base-content/80">
              {open.length === 1 ? 'credential' : 'credentials'} to review in conversations
              {typed > 0 && `, ${count(typed)} typed by you`}
            </p>
          </div>
        </div>
      )}
      <Unfinished status={status} />
      {checks.data && (
        <ul
          className="space-y-1.5 border-t border-base-content/15 pt-3 text-sm"
          aria-label="Prompt checks"
        >
          {checkedAgents(checks.data).map(([agent, check]) => {
            const { icon: Glyph, color, text } = checkState(check);
            return (
              <li key={agent} className="flex items-start gap-2">
                <Glyph size={15} aria-hidden="true" className={`mt-0.5 shrink-0 ${color}`} />
                <span>
                  {agentName(agent)}: {inSentence(text)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

// Until the files were read once, a missing number is unknown and not zero.
function Unfinished({ status }: { status?: Usage['status'] }) {
  if (!status?.enabled || (status.lastReadAt && !status.failed)) return null;
  return (
    <p className="text-sm text-base-content/80">
      <ReadingState status={status} />
    </p>
  );
}

function UsageSummary() {
  const usage = useResource<Usage>('usage?days=7');
  const data = usage.data;
  usePolling(usage.reload, readingWait(data?.status));
  return (
    <Panel
      title="AI usage, 7 days"
      icon={ChartColumn}
      aside={<More href={pagePaths.usage}>Details</More>}
    >
      {usage.error && <p className="text-sm">{usage.error}</p>}
      {data && !data.status.enabled && (
        <p className="text-sm text-base-content/80">
          WID can count the use of Codex, Claude Code, GitHub Copilot and OpenCode on this computer.{' '}
          <Link href={pagePaths.usage} className="link">
            Set up
          </Link>
        </p>
      )}
      {data?.status.enabled && (data.agents.length > 0 || data.status.lastReadAt) && (
        <>
          <div>
            <p className="text-2xl font-semibold">{count(data.totals.prompts)}</p>
            <p className="text-sm text-base-content/80">
              prompts in {plural(data.totals.conversations, 'conversation')}
            </p>
          </div>
          {data.agents.length > 0 && (
            <ul className="space-y-2 border-t border-base-content/15 pt-3 text-sm">
              {data.agents.map((item) => (
                <li key={item.agent} className="flex items-center gap-2">
                  <AgentIcon agent={item.agent} />
                  <span className="flex-1">{item.label}</span>
                  <span className="tabular-nums text-base-content/80">
                    {savesAmount(item.agent, 'output')
                      ? `${compact(item.output)} tokens written`
                      : plural(item.responses, 'response')}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <Unfinished status={data?.status} />
    </Panel>
  );
}
