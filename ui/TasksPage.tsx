import { ListChecks, Search } from 'lucide-react';
import type { Status } from '../src/domain/work';
import { withQuery, type TaskList } from './api';
import { count } from './format';
import { statusLabel } from './labels';
import { useService } from './live';
import { pagePaths } from './navigation';
import { Empty, Loading, PageHeader, Pager, Panel, Problem } from './parts';
import { Link, useNavigate, usePlace } from './router';
import { TaskLine } from './TaskLine';
import { useResource, useSearchText } from './useResource';
import { useWorkContext } from './WorkContext';

const pageSize = 30;
const filters = ['open', 'active', 'blocked', 'planned', 'completed', 'cancelled', 'all'] as const;
type Filter = (typeof filters)[number];
const filterLabel = { open: 'Open', all: 'All', ...statusLabel } satisfies Record<Filter, string>;
const openStatuses: Status[] = ['planned', 'active', 'blocked'];

function countOf(filter: Filter, counts: TaskList['counts']) {
  const statuses =
    filter === 'all'
      ? (Object.keys(counts) as Status[])
      : filter === 'open'
        ? openStatuses
        : [filter];
  return statuses.reduce((sum, status) => sum + (counts[status] ?? 0), 0);
}

export function TasksPage() {
  const { timezone, revision } = useService();
  const { context, href } = useWorkContext();
  const navigate = useNavigate();
  const { search } = usePlace();
  const address = new URLSearchParams(search);
  const query = address.get('query') ?? '';
  const status = filters.find((name) => name === address.get('status')) ?? 'open';
  const page = Math.max(1, Number.parseInt(address.get('page') ?? '1', 10) || 1);
  const pathOf = (values: { query?: string; status?: Filter; page?: number }) => {
    const next = { query, status, page: 1, ...values };
    return href(
      withQuery(pagePaths.tasks, { ...next, page: next.page > 1 ? next.page : undefined }),
    );
  };
  const [text, setText] = useSearchText(query, (typed) =>
    navigate(pathOf({ query: typed }), { replace: true }),
  );

  const list = useResource<TaskList>(
    withQuery('tasks', {
      query,
      context,
      status: status === 'all' ? undefined : status,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    }),
    revision,
    { keep: true },
  );
  const data = list.data;

  return (
    <>
      <PageHeader title="Tasks" detail={context || undefined} />
      <div className="space-y-3">
        <label className="input w-full bg-base-100 sm:max-w-md">
          <Search size={16} aria-hidden="true" className="text-base-content/60" />
          <input
            type="search"
            aria-label="Search tasks"
            placeholder="Title, number, project, company or link"
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <div
          role="group"
          aria-label="Filter by status"
          className="flex gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {filters.map((name) => (
            <Link
              key={name}
              href={pathOf({ status: name })}
              aria-current={name === status ? 'true' : undefined}
              className={`btn btn-sm shrink-0 font-normal ${name === status ? 'btn-neutral' : 'btn-ghost'}`}
            >
              {filterLabel[name]}
              {data && (
                <span className="tabular-nums opacity-70">{count(countOf(name, data.counts))}</span>
              )}
            </Link>
          ))}
        </div>
      </div>
      {list.error && <Problem message={list.error} retry={list.reload} />}
      {list.loading && <Loading label="Loading tasks…" />}
      {data && (
        <Panel className={list.stale ? 'opacity-60' : ''}>
          <h2 className="sr-only">Results</h2>
          {data.tasks.length ? (
            <ul className="divide-y divide-base-content/15">
              {data.tasks.map((task) => (
                <TaskLine key={task.id} task={task} timezone={timezone} />
              ))}
            </ul>
          ) : (
            <Empty icon={ListChecks} title="No tasks found">
              {query ? (
                <>
                  No {status === 'all' ? '' : `${filterLabel[status].toLowerCase()} `}task has “
                  {query}”.{' '}
                  <Link className="link" href={href(withQuery('/search', { query }))}>
                    Search in the records
                  </Link>
                </>
              ) : (
                'Agents create tasks when they start a piece of work.'
              )}
            </Empty>
          )}
          <Pager
            page={page}
            pageSize={pageSize}
            total={data.total}
            stale={list.stale}
            pathOf={(number) => pathOf({ page: number })}
          />
        </Panel>
      )}
    </>
  );
}
