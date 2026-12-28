import { localDay } from '../src/domain/time';
import type { Digest, DigestItem } from './api';
import { RecordEvidence } from './Evidence';
import { formatTime, shortDay } from './format';
import { actorLabel, agentName, phaseLabel } from './labels';
import { taskPath } from './navigation';
import { OutcomeMark } from './parts';
import { Link } from './router';
import { useWorkContext } from './WorkContext';

const firstTasks = 5;

// What happened in each task on one day, with the newest work first.
export function DayRecords({
  digest,
  timezone,
  collapse = false,
}: {
  digest: Digest;
  timezone: string;
  collapse?: boolean;
}) {
  const visible = collapse ? digest.items.slice(0, firstTasks) : digest.items;
  const rest = digest.items.slice(visible.length);
  const list = (items: DigestItem[]) =>
    items.map((item) => (
      <TaskFacts key={item.taskId} item={item} day={digest.day} timezone={timezone} />
    ));
  return (
    <div className="divide-y divide-base-content/15">
      {list(visible)}
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer py-3 text-sm font-medium">
            View more tasks ({rest.length})
          </summary>
          <div className="divide-y divide-base-content/15">{list(rest)}</div>
        </details>
      )}
    </div>
  );
}

function TaskFacts({ item, day, timezone }: { item: DigestItem; day: string; timezone: string }) {
  const { context, href } = useWorkContext();
  // The hour of a record that was made on another day is not the hour of the work.
  const recorded = (at: string) => {
    const recordedDay = localDay(at, timezone);
    const time = formatTime(at, timezone);
    return recordedDay === day ? time : `recorded ${shortDay(recordedDay)}, ${time}`;
  };
  return (
    <article className="space-y-3 py-4 first:pt-0 last:pb-0">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="min-w-0 font-semibold break-words">
          <Link className="link-hover" href={href(taskPath(item.taskId))}>
            {item.title}
          </Link>
        </h3>
        <span className="text-xs text-base-content/70">
          #{item.taskId}
          {!context && ` · ${item.context}`}
        </span>
      </header>
      <ul className="space-y-3">
        {item.facts.map((fact) => (
          <li key={fact.eventId} className="flex gap-3">
            <span className="mt-0.5">
              <OutcomeMark outcome={fact.outcome} />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <p className="max-w-prose text-sm leading-relaxed break-words whitespace-pre-wrap">
                {fact.summary}
              </p>
              <p className="text-xs text-base-content/70">
                {[
                  fact.actor === 'unknown' ? undefined : actorLabel[fact.actor],
                  agentName(fact.agent),
                  recorded(fact.recordedAt),
                  fact.phase && phaseLabel[fact.phase],
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              <RecordEvidence
                eventId={fact.eventId}
                evidenceCount={fact.evidenceCount}
                timezone={timezone}
              />
            </div>
          </li>
        ))}
      </ul>
    </article>
  );
}
