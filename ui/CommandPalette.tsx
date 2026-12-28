import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { FileText, ListChecks, Search } from 'lucide-react';
import { withQuery, type SearchResults, type TaskList } from './api';
import { Excerpt } from './Excerpt';
import { formatDay } from './format';
import { mainPages, pagePaths, taskPath } from './navigation';
import { StatusBadge } from './parts';
import { useNavigate } from './router';
import { useDebounced, useResource } from './useResource';
import { useWorkContext } from './WorkContext';

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [text, setText] = useState('');
  const [selected, setSelected] = useState(0);
  const { context, href } = useWorkContext();
  const navigate = useNavigate();
  const query = useDebounced(text.trim());
  const searchable = query.length >= 2;
  // One digit is enough for the number of a task.
  const ready = searchable || /^\d$/.test(query);
  const tasks = useResource<TaskList>(
    ready ? withQuery('tasks', { query, context, limit: 6 }) : undefined,
    undefined,
    { keep: true },
  );
  const records = useResource<SearchResults>(
    searchable ? withQuery('search', { query, context, limit: 6 }) : undefined,
    undefined,
    { keep: true },
  );
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  useEffect(() => setSelected(0), [query]);

  const wanted = text.trim().toLowerCase();
  const pages = mainPages
    .filter(({ title }) => title.toLowerCase().includes(wanted))
    .map(({ page, title, icon: Glyph }) => ({
      key: page,
      group: 'Go to',
      href: href(pagePaths[page]),
      content: (
        <>
          <Glyph size={16} aria-hidden="true" className="shrink-0 text-base-content/60" />
          <span>{title}</span>
        </>
      ),
    }));
  const found = ready
    ? [
        ...(tasks.data?.tasks ?? []).map((task) => ({
          key: task.id,
          group: 'Tasks',
          href: href(taskPath(task.id)),
          content: (
            <>
              <ListChecks size={16} aria-hidden="true" className="shrink-0 text-base-content/60" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">{task.title}</span>
                <span className="block truncate text-xs text-base-content/70">
                  #{task.id} · {task.context}
                </span>
              </span>
              <StatusBadge status={task.status} />
            </>
          ),
        })),
        ...(records.data?.matches ?? []).map((match) => ({
          key: match.eventId,
          group: 'Records',
          href: href(taskPath(match.taskId)),
          content: (
            <>
              <FileText size={16} aria-hidden="true" className="shrink-0 text-base-content/60" />
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 text-sm">
                  <Excerpt segments={match.excerpt} />
                </span>
                <span className="block truncate text-xs text-base-content/70">
                  {formatDay(match.day)} · {match.title}
                </span>
              </span>
            </>
          ),
        })),
        ...((records.data?.total ?? 0) > 6
          ? [
              {
                key: 'all',
                group: 'Records',
                href: href(withQuery('/search', { query })),
                content: (
                  <>
                    <Search
                      size={16}
                      aria-hidden="true"
                      className="shrink-0 text-base-content/60"
                    />
                    <span>See all {records.data!.total} records</span>
                  </>
                ),
              },
            ]
          : []),
      ]
    : [];
  const options = ready ? [...found, ...pages] : pages;
  const searching = ready && (tasks.loading || records.loading || tasks.stale || records.stale);
  const failure = ready ? (tasks.error ?? records.error) : undefined;
  // Results of an earlier text stay on the screen until the new ones arrive.
  const current = query === text.trim() && !searching;
  const position = Math.min(selected, options.length - 1);

  const close = () => dialog.current?.close();
  const choose = (target: string) => {
    close();
    navigate(target);
  };
  const move = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && options[position]) {
      event.preventDefault();
      if (current || options[position].group === 'Go to') choose(options[position].href);
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step || !options.length) return;
    event.preventDefault();
    const next = (position + step + options.length) % options.length;
    setSelected(next);
    document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <dialog ref={dialog} className="modal modal-top" aria-label="Search" onClose={onClose}>
      <div className="modal-box mx-auto mt-4 max-w-2xl overflow-hidden rounded-box p-0 sm:mt-16">
        <label className="flex items-center gap-3 border-b border-base-content/15 px-4">
          <Search size={18} aria-hidden="true" className="text-base-content/60" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={options.length ? `${listId}-${position}` : undefined}
            aria-label="Search tasks and records"
            placeholder="Search tasks and everything recorded"
            className="h-14 w-full bg-transparent outline-none"
            maxLength={200}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={move}
          />
          {searching && <span className="loading loading-spinner loading-sm" />}
        </label>
        <ul
          id={listId}
          role="listbox"
          aria-label="Results"
          className="max-h-[60vh] overflow-y-auto p-2"
        >
          {options.map((option, index) => (
            <li key={`${option.group}-${option.key}`} role="presentation">
              {option.group !== options[index - 1]?.group && (
                <p className="px-3 pt-3 pb-1 text-xs font-medium text-base-content/70">
                  {option.group}
                </p>
              )}
              <button
                type="button"
                id={`${listId}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === position}
                className={`flex w-full cursor-pointer items-center gap-3 rounded-field px-3 py-2 text-left ${index === position ? 'bg-base-200' : ''}`}
                onPointerMove={() => setSelected(index)}
                onClick={() => choose(option.href)}
              >
                {option.content}
              </button>
            </li>
          ))}
          {failure && (
            <li role="alert" className="px-3 py-4 text-center text-sm">
              The search failed. {failure}
            </li>
          )}
          {ready && !searching && !failure && !found.length && (
            <li className="px-3 py-6 text-center text-sm text-base-content/70">
              No task or record has “{query}”{context ? ` in ${context}` : ''}.
            </li>
          )}
        </ul>
        <p className="hidden border-t border-base-content/15 px-4 py-2 text-xs text-base-content/70 sm:block">
          <kbd className="kbd kbd-xs">↑</kbd> <kbd className="kbd kbd-xs">↓</kbd> to move,{' '}
          <kbd className="kbd kbd-xs">Enter</kbd> to open, <kbd className="kbd kbd-xs">Esc</kbd> to
          close{context ? `. Searching in ${context}.` : ''}
        </p>
      </div>
      <button type="button" className="modal-backdrop" aria-label="Close search" onClick={close} />
    </dialog>
  );
}
