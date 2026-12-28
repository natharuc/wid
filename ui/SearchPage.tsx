import { Search, SearchX } from 'lucide-react';
import { withQuery, type Agent, type SearchResults } from './api';
import { Excerpt } from './Excerpt';
import { formatDay, plural } from './format';
import { agentName, kindLabel, outcomeLabel } from './labels';
import { useService } from './live';
import { dayPath, taskPath } from './navigation';
import { Empty, Loading, OutcomeMark, PageHeader, Pager, Panel, Problem } from './parts';
import { Link, useNavigate, usePlace } from './router';
import { useResource, useSearchText } from './useResource';
import { useWorkContext } from './WorkContext';

const pageSize = 25;

export function SearchPage() {
  const { revision, today } = useService();
  const { context, href } = useWorkContext();
  const navigate = useNavigate();
  const { search } = usePlace();
  const address = new URLSearchParams(search);
  const values = {
    query: address.get('query') ?? '',
    agent: address.get('agent') ?? '',
    from: address.get('from') ?? '',
    to: address.get('to') ?? '',
  };
  const page = Math.max(1, Number.parseInt(address.get('page') ?? '1', 10) || 1);
  const pathOf = (changes: Partial<typeof values> & { page?: number }) => {
    const next = { ...values, page: 1, ...changes };
    return href(withQuery('/search', { ...next, page: next.page > 1 ? next.page : undefined }));
  };
  const [text, setText] = useSearchText(values.query, (typed) =>
    navigate(pathOf({ query: typed }), { replace: true }),
  );
  const agents = useResource<Agent[]>('agents');
  const ready = values.query.trim().length >= 2;
  const results = useResource<SearchResults>(
    ready
      ? withQuery('search', {
          ...values,
          context,
          limit: pageSize,
          offset: (page - 1) * pageSize,
        })
      : undefined,
    revision,
    { keep: true },
  );
  const data = results.data;

  return (
    <>
      <PageHeader title="Search" detail={context ? `In ${context}` : undefined} />
      <div className="flex flex-wrap items-end gap-3">
        <label className="input w-full bg-base-100 sm:max-w-md">
          <Search size={16} aria-hidden="true" className="text-base-content/60" />
          <input
            type="search"
            autoFocus
            aria-label="Search everything recorded"
            placeholder="Search everything recorded"
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <select
          className="select w-auto bg-base-100"
          aria-label="Agent"
          value={values.agent}
          onChange={(event) => navigate(pathOf({ agent: event.target.value }))}
        >
          <option value="">All agents</option>
          {agents.data?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <label className="input w-auto bg-base-100">
          <span className="label">From</span>
          <input
            type="date"
            className="pe-6"
            max={values.to || today}
            value={values.from}
            onChange={(event) => navigate(pathOf({ from: event.target.value }))}
          />
        </label>
        <label className="input w-auto bg-base-100">
          <span className="label">To</span>
          <input
            type="date"
            className="pe-6"
            min={values.from || undefined}
            max={today}
            value={values.to}
            onChange={(event) => navigate(pathOf({ to: event.target.value }))}
          />
        </label>
      </div>
      {results.error && <Problem message={results.error} retry={results.reload} />}
      {results.loading && <Loading label="Searching…" />}
      {!ready && (
        <Empty icon={Search} title="Type at least two letters">
          The search covers titles, summaries, notes, evidence and links.
        </Empty>
      )}
      {ready && data && (
        <Panel className={results.stale ? 'opacity-60' : ''}>
          {data.matches.length ? (
            <>
              <p className="text-sm text-base-content/70">{plural(data.total, 'record')}</p>
              <ul className="divide-y divide-base-content/15">
                {data.matches.map((match) => (
                  <li key={match.eventId} className="space-y-1 py-3 first:pt-0 last:pb-0">
                    <h2 className="font-medium break-words">
                      <Link className="link-hover" href={href(taskPath(match.taskId))}>
                        {match.title}
                      </Link>
                    </h2>
                    <div className="flex gap-2 text-sm">
                      {match.outcome && (
                        <span className="mt-0.5">
                          <OutcomeMark outcome={match.outcome} />
                        </span>
                      )}
                      <p className="max-w-prose leading-relaxed break-words">
                        <Excerpt segments={match.excerpt} />
                      </p>
                    </div>
                    <p className="text-xs text-base-content/70">
                      <Link className="link-hover" href={href(dayPath(match.day))}>
                        {formatDay(match.day)}
                      </Link>{' '}
                      · {match.outcome ? outcomeLabel[match.outcome] : kindLabel[match.kind]} ·{' '}
                      {agentName(match.agent)} · #{match.taskId}
                      {!context && ` · ${match.context}`}
                    </p>
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <Empty icon={SearchX} title={`No record has “${values.query}”`}>
              {context
                ? `Only ${context} was searched. Choose another context to look elsewhere.`
                : 'Every word must appear. Try fewer words.'}
            </Empty>
          )}
          <Pager
            page={page}
            pageSize={pageSize}
            total={data.total}
            stale={results.stale}
            pathOf={(number) => pathOf({ page: number })}
          />
        </Panel>
      )}
    </>
  );
}
