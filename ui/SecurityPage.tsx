import { useEffect, useMemo, useState } from 'react';
import { CircleCheckBig, KeyRound, ShieldCheck, Undo2, UserRound } from 'lucide-react';
import type { ExposureOrigin } from '../src/domain/ai-history';
import { api, type ExposureItem, type Exposures } from './api';
import { replacementAdvice } from './credential-advice';
import { count, formatInstant, plural, timeAgo } from './format';
import { badgeTone, sourceName } from './labels';
import { useService } from './live';
import { taskPath } from './navigation';
import { AgentIcon, Choices, Empty, Loading, Panel, Problem } from './parts';
import { PromptChecksPanel } from './PromptChecks';
import { Link } from './router';
import { SecurityHeader } from './SecurityHeader';
import { HistoryConsent, ReadingState, readingWait } from './UsagePage';
import { usePolling, useResource } from './useResource';
import { useWorkContext } from './WorkContext';

type Kind = ExposureItem['kind'];
type State = ExposureItem['state'];
const stateLabel = {
  credential: { open: 'To review', resolved: 'Replaced', dismissed: 'Not a secret' },
  personal: { open: 'To review', resolved: 'Reviewed', dismissed: 'Not personal data' },
} satisfies Record<Kind, Record<State, string>>;
const originLabel: Record<ExposureOrigin, string> = {
  typed: 'Written or pasted by you',
  context: 'Read by the agent from files or commands',
  answer: 'Written by the agent',
};
const originFilter: Record<ExposureOrigin, string> = {
  typed: 'Written by you',
  context: 'Read by the agent',
  answer: 'Written by the agent',
};
const pageSize = 20;
// One request changes at most this many.
const largestReview = 1000;

export function SecurityPage() {
  const { timezone } = useService();
  const found = useResource<Exposures>('exposures');
  const { data, reload } = found;
  usePolling(reload, readingWait(data?.status));
  return (
    <>
      <SecurityHeader current="exposures" />
      {found.error && <Problem message={found.error} retry={reload} />}
      {found.loading && <Loading />}
      {data && (
        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
          {data.status.enabled ? (
            <div className="min-w-0 space-y-3">
              <p className="text-sm text-base-content/70">
                <ReadingState status={data.status} />
              </p>
              <Review
                exposures={data.exposures}
                complete={data.status.lastReadAt !== null}
                timezone={timezone}
                reload={reload}
              />
            </div>
          ) : (
            <HistoryConsent title="Find exposed credentials" icon={KeyRound} onEnabled={reload} />
          )}
          <div className="grid min-w-0 gap-5 md:grid-cols-2 xl:grid-cols-1">
            <PromptChecksPanel timezone={timezone} />
            <Panel title="What to do">
              <div className="space-y-2 text-sm leading-relaxed text-base-content/80">
                <p>
                  Everything in a conversation is sent to the company that runs the model. Replace
                  an exposed credential where it was issued. That is what makes the old value
                  useless.
                </p>
                <p>
                  The old value stays in the conversation file of the agent. WID stores only its
                  type and a fingerprint, and never the value.
                </p>
                <p>
                  WID finds values by their format. It does not test whether they work, so a finding
                  can be an example or an expired key.
                </p>
              </div>
            </Panel>
          </div>
        </div>
      )}
    </>
  );
}

const names = (values: Iterable<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b));

function Review({
  exposures,
  complete,
  timezone,
  reload,
}: {
  exposures: ExposureItem[];
  complete: boolean;
  timezone: string;
  reload: () => void;
}) {
  const [kind, setKind] = useState<Kind>('credential');
  const [state, setState] = useState<State>('open');
  const [origin, setOrigin] = useState<ExposureOrigin | ''>('');
  const [project, setProject] = useState('');
  const [label, setLabel] = useState('');
  const [shown, setShown] = useState(pageSize);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [undo, setUndo] = useState<{ keys: string[]; from: State; text: string }>();
  useEffect(() => setShown(pageSize), [kind, state, origin, project, label]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(undefined), 12_000);
    return () => window.clearTimeout(timer);
  }, [undo]);

  const ofKind = useMemo(() => exposures.filter((item) => item.kind === kind), [exposures, kind]);
  const visible = ofKind.filter(
    (item) =>
      item.state === state &&
      (!origin || item.origins.includes(origin)) &&
      (!project || item.projects.includes(project)) &&
      (!label || item.label === label),
  );
  const labels = stateLabel[kind];
  const total = (value: State) => ofKind.filter((item) => item.state === value).length;
  const filtered = !!(origin || project || label);

  const change = async (keys: string[], to: State, from: State) => {
    setBusy(true);
    setError('');
    try {
      for (let start = 0; start < keys.length; start += largestReview)
        await api('exposures/review', {
          body: { keys: keys.slice(start, start + largestReview), state: to },
        });
      return true;
    } catch (failure) {
      setError((failure as Error).message);
      return false;
    } finally {
      setBusy(false);
      reload();
      if (to === from) setUndo(undefined);
    }
  };
  const review = async (items: ExposureItem[], to: State) => {
    const keys = items.map((item) => item.key);
    if (await change(keys, to, state))
      setUndo({
        keys,
        from: state,
        text: `${count(keys.length)} moved to “${labels[to]}”`,
      });
  };
  const chooseKind = (next: Kind) => {
    setKind(next);
    setProject('');
    setLabel('');
    setOrigin('');
  };

  return (
    <Panel>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Choices
          label="Type of data"
          value={kind}
          options={[
            { value: 'credential', label: 'Credentials' },
            { value: 'personal', label: 'Personal data' },
          ]}
          onChange={chooseKind}
        />
        <Choices
          label="Review state"
          value={state}
          options={(['open', 'resolved', 'dismissed'] as const).map((value) => ({
            value,
            label: `${labels[value]} (${count(total(value))})`,
          }))}
          onChange={setState}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Filter
          label="Source"
          any="Any source"
          value={origin}
          options={Object.entries(originFilter)}
          onChange={(value) => setOrigin(value as ExposureOrigin | '')}
        />
        <Filter
          label="Type"
          any="Any type"
          value={label}
          options={names(ofKind.map((item) => item.label)).map((name) => [name, name])}
          onChange={setLabel}
        />
        <Filter
          label="Project"
          any="Any project"
          value={project}
          options={names(ofKind.flatMap((item) => item.projects)).map((name) => [name, name])}
          onChange={setProject}
        />
        {visible.length > 1 && (
          <div className="ml-auto flex gap-1">
            {(['open', 'resolved', 'dismissed'] as const)
              .filter((value) => value !== state)
              .map((value) => (
                <button
                  key={value}
                  type="button"
                  className="btn btn-ghost btn-sm font-normal"
                  disabled={busy}
                  onClick={() => void review(visible, value)}
                >
                  {filtered ? `These ${count(visible.length)}` : `All ${count(visible.length)}`}:{' '}
                  {labels[value].toLowerCase()}
                </button>
              ))}
          </div>
        )}
      </div>
      {error && <Problem message={error} />}
      {visible.length ? (
        <ul className="divide-y divide-base-content/15">
          {visible.slice(0, shown).map((item) => (
            <ExposureRow
              key={item.key}
              item={item}
              timezone={timezone}
              busy={busy}
              review={(to) => void review([item], to)}
            />
          ))}
        </ul>
      ) : (
        <Empty
          icon={ofKind.length && state === 'open' && !filtered ? CircleCheckBig : ShieldCheck}
          title={
            filtered
              ? 'Nothing matches these filters'
              : ofKind.length && state === 'open'
                ? 'Everything was reviewed'
                : state === 'open' && !complete
                  ? 'Nothing found so far'
                  : `No ${kind === 'credential' ? 'credentials' : 'personal data'} found`
          }
        >
          {!complete && 'The conversation files were not all read yet.'}
        </Empty>
      )}
      {visible.length > shown && (
        <button
          type="button"
          className="btn btn-sm self-start"
          onClick={() => setShown((current) => current + pageSize)}
        >
          Show more ({count(visible.length - shown)})
        </button>
      )}
      {undo && (
        <div className="toast toast-center z-40 mb-16 lg:mb-0">
          <div role="status" className="alert border border-base-content/15 bg-base-100 shadow-lg">
            <span className="text-sm">{undo.text}</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void change(undo.keys, undo.from, undo.from)}
            >
              <Undo2 size={14} aria-hidden="true" />
              Undo
            </button>
          </div>
        </div>
      )}
    </Panel>
  );
}

function Filter({
  label,
  any,
  value,
  options,
  onChange,
}: {
  label: string;
  any: string;
  value: string;
  options: [value: string, label: string][];
  onChange: (value: string) => void;
}) {
  if (options.length < 2 && !value) return null;
  return (
    <select
      className="select select-sm w-auto max-w-52"
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">{any}</option>
      {options.map(([option, name]) => (
        <option key={option} value={option}>
          {name}
        </option>
      ))}
    </select>
  );
}

function ExposureRow({
  item,
  timezone,
  busy,
  review,
}: {
  item: ExposureItem;
  timezone: string;
  busy: boolean;
  review: (state: State) => void;
}) {
  const { href } = useWorkContext();
  const labels = stateLabel[item.kind];
  const typed = item.origins.includes('typed');
  const Glyph = item.kind === 'credential' ? KeyRound : UserRound;
  return (
    <li className="flex gap-3 py-4 first:pt-1 last:pb-1">
      <Glyph
        size={18}
        aria-hidden="true"
        className={`mt-0.5 shrink-0 ${item.state === 'open' && typed ? 'text-amber-600 dark:text-amber-400' : 'text-base-content/60'}`}
      />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0 space-y-0.5">
            <h2 className="flex flex-wrap items-center gap-2 font-medium">
              {item.label}
              {item.reopened && (
                <span className={`badge badge-sm ${badgeTone.warning}`}>
                  Appeared again after it was replaced
                </span>
              )}
            </h2>
            <p className="text-sm text-base-content/80">
              {item.origins.map((origin) => originLabel[origin]).join(', ')}
            </p>
          </div>
          <div className="flex gap-1">
            {(['resolved', 'dismissed', 'open'] as const)
              .filter((state) => state !== item.state)
              .map((state) => (
                <button
                  key={state}
                  type="button"
                  className={`btn btn-xs ${state === 'resolved' ? '' : 'btn-ghost'}`}
                  disabled={busy}
                  onClick={() => review(state)}
                >
                  {labels[state]}
                </button>
              ))}
          </div>
        </div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-base-content/70">
          {item.agents.map((agent) => (
            <AgentIcon key={agent} agent={agent} />
          ))}
          {item.projects.length > 0 && (
            <span className="break-words">{item.projects.slice(0, 4).join(', ')}</span>
          )}
          <span title={formatInstant(item.lastAt, timezone)}>Last seen {timeAgo(item.lastAt)}</span>
          <span>{plural(item.matches, 'time')}</span>
        </p>
        <details className="text-sm">
          <summary className="w-fit cursor-pointer py-1 text-xs text-base-content/70 hover:text-base-content">
            {item.kind === 'credential'
              ? 'How to replace it, and where it appeared'
              : 'Where it appeared'}
          </summary>
          <div className="mt-2 space-y-3 border-l-2 border-base-content/15 pl-4">
            {item.kind === 'credential' && <p>{replacementAdvice(item.ruleId)}</p>}
            {item.projects.length > 4 && (
              <p className="text-base-content/80">Projects: {item.projects.join(', ')}</p>
            )}
            <ul className="space-y-2">
              {item.conversations.map((conversation) => (
                <li key={conversation.session} className="space-y-0.5">
                  <p>
                    {sourceName(conversation.agent)}
                    {conversation.project && `, ${conversation.project}`}
                    <span className="text-base-content/70">
                      {' '}
                      · {formatInstant(conversation.lastAt, timezone)}
                    </span>
                  </p>
                  {conversation.tasks.map((task) => (
                    <p key={task.id}>
                      Task:{' '}
                      <Link className="link break-words" href={href(taskPath(task.id))}>
                        {task.title}
                      </Link>
                    </p>
                  ))}
                  <p className="text-xs break-all text-base-content/70">
                    Conversation {conversation.session}
                  </p>
                </li>
              ))}
            </ul>
            {item.conversationCount > item.conversations.length && (
              <p className="text-xs text-base-content/70">
                And{' '}
                {plural(item.conversationCount - item.conversations.length, 'more conversation')}.
              </p>
            )}
            <p className="text-xs text-base-content/70">
              First seen {formatInstant(item.firstAt, timezone)}
            </p>
          </div>
        </details>
      </div>
    </li>
  );
}
