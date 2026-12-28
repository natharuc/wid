import type { TaskListItem } from './api';
import { formatInstant, timeAgo } from './format';
import { taskPath } from './navigation';
import { OutcomeMark, StatusBadge } from './parts';
import { Link } from './router';
import { useWorkContext } from './WorkContext';

const quietDays = 14;
export const isQuiet = (task: TaskListItem, now = Date.now()) =>
  (task.status === 'active' || task.status === 'blocked') &&
  now - Date.parse(task.updatedAt) > quietDays * 86_400_000;

export function TaskLine({ task, timezone }: { task: TaskListItem; timezone: string }) {
  const { context, href } = useWorkContext();
  const place = [context ? undefined : task.context, task.company, task.project].filter(Boolean);
  return (
    <li className="flex items-start gap-4 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="font-medium break-words">
          <Link className="link-hover" href={href(taskPath(task.id))}>
            {task.title}
          </Link>
        </h3>
        {task.latest && (
          <div className="flex gap-2 text-sm text-base-content/80">
            <span className="mt-0.5">
              <OutcomeMark outcome={task.latest.outcome} />
            </span>
            <p className="line-clamp-2 max-w-prose break-words">{task.latest.summary}</p>
          </div>
        )}
        <p className="text-xs text-base-content/70">
          #{task.id}
          {place.length > 0 && ` · ${place.join(' / ')}`}
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5 text-right">
        <StatusBadge status={task.status} />
        <time
          dateTime={task.updatedAt}
          title={formatInstant(task.updatedAt, timezone)}
          className="text-xs whitespace-nowrap text-base-content/70"
        >
          {isQuiet(task)
            ? `No update for ${timeAgo(task.updatedAt).replace(/ ago$/, '')}`
            : timeAgo(task.updatedAt)}
        </time>
      </div>
    </li>
  );
}
