import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Ban,
  CircleCheckBig,
  CircleDashed,
  CircleSlash,
  Clock,
  FileText,
  FolderSync,
  Gavel,
  History,
  Link2,
  MessagesSquare,
  Play,
  SquarePen,
  TrendingUp,
  type LucideIcon,
} from 'lucide-react';
import { api, withQuery, type TaskDetail, type WorkEvent } from './api';
import { EvidenceContent, RecordIdentity } from './Evidence';
import {
  conversationAmounts,
  count,
  formatDay,
  formatInstant,
  hours,
  inSentence,
  plural,
  shortDay,
  timeAgo,
} from './format';
import { actorLabel, effortLabel, kindLabel, outcomeLabel, sourceName } from './labels';
import { useService } from './live';
import { Messages } from './Messages';
import { dayPath, pagePaths, taskPath } from './navigation';
import { AgentIcon, Loading, OutcomeMark, Panel, Problem, StatusBadge } from './parts';
import { Link, useNavigate } from './router';
import { useResource } from './useResource';
import { useWorkContext } from './WorkContext';

const pageSize = 20;
const kindIcon: Record<WorkEvent['kind'], LucideIcon> = {
  planned: CircleDashed,
  started: Play,
  progressed: TrendingUp,
  blocked: Ban,
  decided: Gavel,
  completed: CircleCheckBig,
  cancelled: CircleSlash,
  effort: Clock,
  corrected: SquarePen,
  context_changed: FolderSync,
  references_added: Link2,
  historical_note: History,
  work_recorded: FileText,
};

export function TaskPage({ taskId }: { taskId: string }) {
  const { revision, timezone } = useService();
  const { context, href } = useWorkContext();
  const path = `tasks/${encodeURIComponent(taskId)}`;
  const detail = useResource<TaskDetail>(withQuery(path, { context, events: pageSize }), revision);
  const data = detail.data;
  const navigate = useNavigate();
  const number = data?.task.id;
  useEffect(() => {
    if (data) document.title = `${data.task.title} · WID`;
  }, [data?.task.title]);
  // A link from before 0.14 has the GUID of the task.
  useEffect(() => {
    if (number && taskId !== String(number)) navigate(href(taskPath(number)), { replace: true });
  }, [number, taskId]);
  const back = (
    <Link href={href(pagePaths.tasks)} className="btn btn-ghost btn-sm -ml-3">
      <ArrowLeft size={16} aria-hidden="true" />
      Tasks
    </Link>
  );
  if (!data)
    return (
      <div className="space-y-4">
        {back}
        {detail.missing && context ? (
          <Panel className="max-w-xl">
            <p className="text-sm">This task is not in {context}.</p>
            <Link href={`${taskPath(taskId)}?context=`} className="btn btn-sm self-start">
              Look in all contexts
            </Link>
          </Panel>
        ) : detail.error ? (
          <Problem message={detail.error} retry={detail.missing ? undefined : detail.reload} />
        ) : (
          <Loading label="Loading the task…" />
        )}
      </div>
    );
  const { task } = data;
  const latest = data.digest.find((digest) =>
    digest.items.some((item) => item.facts.some((fact) => fact.outcome !== 'planned')),
  );
  return (
    <>
      <header className="space-y-3">
        {back}
        <h1 className="max-w-4xl text-2xl font-semibold tracking-tight text-balance break-words">
          {task.title}
        </h1>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-base-content/70">
          <span>#{task.id}</span>
          <StatusBadge status={task.status} />
          <span>{[task.context, task.company, task.project].filter(Boolean).join(' / ')}</span>
          <span title={formatInstant(task.updatedAt, timezone)}>
            Updated {timeAgo(task.updatedAt)}
          </span>
          <span>Created {formatInstant(task.createdAt, timezone)}</span>
        </div>
      </header>
      {detail.error && <Problem message={detail.error} retry={detail.reload} />}
      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-5">
          {latest && (
            <Panel
              title="Latest result"
              aside={
                <Link className="link-hover py-1 text-sm" href={href(dayPath(latest.day))}>
                  {formatDay(latest.day)}
                </Link>
              }
            >
              <ul className="space-y-3">
                {latest.items[0].facts.map((fact) => (
                  <li key={fact.eventId} className="flex gap-3">
                    <span className="mt-0.5">
                      <OutcomeMark outcome={fact.outcome} />
                    </span>
                    <p className="max-w-prose text-sm leading-relaxed break-words whitespace-pre-wrap">
                      {fact.summary}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          <Messages
            key={`messages-${taskId}`}
            path={path}
            page={data.messages}
            timezone={timezone}
          />
          <Timeline key={taskId} path={path} data={data} timezone={timezone} />
        </div>
        <aside className="grid min-w-0 gap-5 md:grid-cols-2 xl:grid-cols-1">
          <TaskTime data={data} />
          <References references={task.references} />
          {data.conversations.length > 0 && (
            <Conversations conversations={data.conversations} timezone={timezone} />
          )}
        </aside>
      </div>
    </>
  );
}

function Timeline({ path, data, timezone }: { path: string; data: TaskDetail; timezone: string }) {
  const [older, setOlder] = useState<{ events: WorkEvent[]; next: number | null }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The first page moves when new records arrive, so older pages can overlap with it.
  const known = new Set(data.events.map((event) => event.id));
  // After many new records they no longer meet. Without them, the button brings back what is between.
  const kept = older?.events.some(({ id }) => known.has(id)) ? older : undefined;
  const events = [...data.events, ...(kept?.events ?? []).filter(({ id }) => !known.has(id))];
  const next = kept ? kept.next : data.next;
  const corrected = new Set(events.flatMap((event) => event.correctsEventId ?? []));
  const loadOlder = async () => {
    if (next === null) return;
    setBusy(true);
    setError('');
    try {
      const page = await api<TaskDetail>(withQuery(path, { events: 50, before: next }));
      // Everything on the screen stays, also the records that left the first page meanwhile.
      setOlder({ events: [...events, ...page.events], next: page.next });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel
      title="History"
      icon={History}
      aside={<span className="text-sm text-base-content/70">{plural(data.records, 'record')}</span>}
    >
      <ol className="space-y-5">
        {events.map((event) => (
          <TimelineRecord
            key={event.id}
            event={event}
            timezone={timezone}
            corrected={corrected.has(event.id)}
          />
        ))}
      </ol>
      {error && <Problem message={error} />}
      {next !== null && (
        <button
          type="button"
          className="btn btn-sm self-start"
          disabled={busy}
          onClick={() => void loadOlder()}
        >
          {busy && <span className="loading loading-spinner loading-xs" />}
          Show older records
        </button>
      )}
    </Panel>
  );
}

function TimelineRecord({
  event,
  timezone,
  corrected,
}: {
  event: WorkEvent;
  timezone: string;
  corrected: boolean;
}) {
  const { work, effort } = event;
  const Glyph = kindIcon[event.kind];
  const summary = work && work.summary !== event.note ? work.summary : undefined;
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-base-200 text-base-content/70">
        <Glyph size={14} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-base-content/70">
          <h3 className="text-sm font-medium text-base-content">{kindLabel[event.kind]}</h3>
          <time dateTime={work?.day ?? event.occurredAt}>
            {work ? formatDay(work.day) : formatInstant(event.occurredAt, timezone)}
          </time>
          {work && (
            <span>
              {outcomeLabel[work.outcome]}
              {work.actor !== 'unknown' && `, ${inSentence(actorLabel[work.actor])}`}
            </span>
          )}
          {corrected && <span className="badge badge-ghost badge-xs">Corrected</span>}
        </div>
        {summary && (
          <p className="max-w-prose text-sm leading-relaxed break-words whitespace-pre-wrap">
            {summary}
          </p>
        )}
        <p
          className={`max-w-prose text-sm leading-relaxed break-words whitespace-pre-wrap ${corrected ? 'text-base-content/60 line-through' : ''}`}
        >
          {event.note}
        </p>
        {effort && (
          <p className="text-sm">
            <strong className="tabular-nums">{hours(effort.minutes)}</strong>{' '}
            {effortLabel[effort.category].toLowerCase()} on {formatDay(effort.day)}
            {effort.confidence && `, ${effort.confidence} confidence`}
          </p>
        )}
        {event.kind === 'context_changed' && (
          <p className="text-sm text-base-content/70">
            {event.previousContext} → {event.context}
          </p>
        )}
        {work ? (
          <details className="text-sm">
            <summary className="w-fit cursor-pointer py-1 text-xs text-base-content/70 hover:text-base-content">
              Evidence ({work.evidence.length})
            </summary>
            <EvidenceContent event={event} timezone={timezone} />
          </details>
        ) : (
          <>
            {event.references?.map((reference) => (
              <a
                key={reference.url}
                className="link block text-sm break-words"
                href={reference.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {reference.label}
              </a>
            ))}
            <RecordIdentity event={event} timezone={timezone} />
          </>
        )}
      </div>
    </li>
  );
}

function TaskTime({ data }: { data: TaskDetail }) {
  const { totals, days } = data;
  const recorded = days.filter((day) => day.humanTimeRecorded);
  const automatic = [
    totals.agentMinutes ? `${hours(totals.agentMinutes)} of agent runtime` : '',
    totals.waitMinutes ? `${hours(totals.waitMinutes)} of waiting` : '',
  ].filter(Boolean);
  return (
    <Panel title="Human time" icon={Clock}>
      {recorded.length ? (
        <>
          <div>
            <p className="text-2xl font-semibold">{hours(totals.humanMinutes)}</p>
            <p className="text-sm text-base-content/70">
              {hours(totals.measuredMinutes)} measured, {hours(totals.estimatedMinutes)} estimated
            </p>
          </div>
          <table className="table table-xs">
            <tbody>
              {recorded.map((day) => (
                <tr key={day.day}>
                  <td className="pl-0">{shortDay(day.day)}</td>
                  <td className="pr-0 text-right tabular-nums">{hours(day.humanMinutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="text-sm text-base-content/70">
          Not recorded. {plural(days.length, 'day')} with records.
        </p>
      )}
      {recorded.length > 0 && data.daysWithoutTime > 0 && (
        <p className="text-xs text-base-content/70">
          {plural(data.daysWithoutTime, 'more day')} with records and no time.
        </p>
      )}
      {automatic.length > 0 && (
        <p className="text-xs text-base-content/70">
          {automatic.join(' and ')}, not counted as human time.
        </p>
      )}
    </Panel>
  );
}

function destination(url: string) {
  const { hostname, protocol } = new URL(url);
  if (hostname === 'dev.azure.com' || hostname.endsWith('.visualstudio.com')) return 'Azure DevOps';
  if (hostname === 'github.com') return 'GitHub';
  if (hostname === 'slack.com' || hostname.endsWith('.slack.com')) return 'Slack';
  return protocol === 'thread:' ? 'Chat' : hostname || 'Link';
}

function References({ references }: { references: TaskDetail['task']['references'] }) {
  if (!references.length) return null;
  return (
    <Panel title="Links" icon={Link2}>
      <ul className="space-y-2.5 text-sm">
        {references.map((reference) => (
          <li key={reference.url}>
            <a
              className="link-hover inline-flex items-start gap-1 font-medium break-words"
              href={reference.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {reference.label}
              <ArrowUpRight size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
            </a>
            <p className="text-xs text-base-content/70">{destination(reference.url)}</p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Conversations({
  conversations,
  timezone,
}: {
  conversations: TaskDetail['conversations'];
  timezone: string;
}) {
  return (
    <Panel title="AI conversations" icon={MessagesSquare}>
      <ul className="space-y-3 text-sm">
        {conversations.map((item) => (
          <li key={item.session} className="flex gap-3">
            <AgentIcon agent={item.agent} />
            <div className="min-w-0">
              <p className="font-medium">{sourceName(item.agent)}</p>
              <p className="text-base-content/80">{conversationAmounts(item)}</p>
              <p className="text-xs break-words text-base-content/70">
                {[
                  item.models.join(', '),
                  item.projects.join(', '),
                  formatInstant(item.lastAt, timezone),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <p className="text-xs text-base-content/70">
        {conversations.length === 1
          ? 'This conversation'
          : `These ${count(conversations.length)} conversations`}{' '}
        may include work on other tasks.
      </p>
    </Panel>
  );
}
