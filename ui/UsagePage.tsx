import { useState, type ComponentProps } from 'react';
import { ChartColumn, FolderKanban, MessagesSquare, Cpu } from 'lucide-react';
import type { NamedUsage } from '../src/domain/ai-history-report';
import { anySaves, rankUsage, savesAmount } from '../src/domain/usage-measures';
import { api, withQuery, type Usage } from './api';
import { ColumnChart, type Series } from './ColumnChart';
import { compact, conversationAmounts, count, formatInstant, plural, timeAgo } from './format';
import { useWorkContext } from './WorkContext';
import { sourceName } from './labels';
import { taskPath } from './navigation';
import { AgentIcon, Choices, Empty, Loading, PageHeader, Panel, Problem } from './parts';
import { Link, useNavigate, usePlace } from './router';
import { dayColumns, weekColumns, type Measure } from './usage-columns';
import { usePolling, useResource } from './useResource';

// Each agent keeps its color on every chart, whatever the period shows. Any two of them can stand
// next to each other, so the colors were checked as pairs on both themes.
const agentSeries: Series[] = (
  [
    ['codex', 'fill-blue-600 dark:fill-blue-500', 'bg-blue-600 dark:bg-blue-500'],
    ['claude', 'fill-orange-600', 'bg-orange-600'],
    ['copilot', 'fill-teal-600', 'bg-teal-600'],
    ['vscode', 'fill-fuchsia-700', 'bg-fuchsia-700'],
    ['opencode', 'fill-pink-500', 'bg-pink-500'],
  ] as const
).map(([id, fill, swatch]) => ({ id, label: sourceName(id), fill, swatch }));
const periods = [7, 14, 30, 90, 365] as const;
const periodText = (days: number) => (days === 365 ? '12 months' : `${days} days`);
const measures: readonly { value: Measure; label: string; note: string }[] = [
  { value: 'output', label: 'Tokens written', note: 'Tokens that the models wrote.' },
  { value: 'prompts', label: 'Prompts', note: 'Messages that a person wrote.' },
  { value: 'responses', label: 'Responses', note: 'Answers of the models, including each step.' },
  { value: 'tools', label: 'Tool calls', note: 'Commands, edits and searches of the agents.' },
];
const measureOf = (wanted: Measure) => measures.find(({ value }) => value === wanted)!;
const tokensSaved = ({ agents }: Usage) =>
  anySaves(
    agents.map(({ agent }) => agent),
    'output',
  );

export function UsagePage() {
  const navigate = useNavigate();
  const requested = Number(new URLSearchParams(usePlace().search).get('days'));
  const days = periods.find((period) => period === requested) ?? 14;
  const usage = useResource<Usage>(withQuery('usage', { days }), undefined, { keep: true });
  const { data, reload } = usage;
  usePolling(reload, readingWait(data?.status));

  if (!data)
    return (
      <>
        <PageHeader title="AI usage" />
        {usage.error ? <Problem message={usage.error} retry={reload} /> : <Loading />}
      </>
    );
  if (!data.status.enabled)
    return (
      <>
        <PageHeader title="AI usage" />
        <HistoryConsent onEnabled={reload} />
      </>
    );
  if (!data.status.lastReadAt && !data.status.sources.length)
    return (
      <>
        <PageHeader title="AI usage" detail={<ReadingState status={data.status} />} />
        <FirstReading status={data.status} />
      </>
    );
  return (
    <>
      <PageHeader title="AI usage" detail={<ReadingState status={data.status} />}>
        <Choices
          label="Period"
          value={days}
          options={periods.map((value) => ({ value, label: periodText(value) }))}
          onChange={(value) => navigate(withQuery('/usage', { days: value }))}
        />
      </PageHeader>
      {usage.error && <Problem message={usage.error} retry={reload} />}
      <div className={`space-y-5 ${usage.stale ? 'opacity-60' : ''}`}>
        <UsageDetails data={data} />
      </div>
    </>
  );
}

// The period comes from the data, because it can still be the earlier one while another loads.
export function UsageDetails({ data }: { data: Usage }) {
  const [chosen, setMeasure] = useState<Measure>('output');
  const available = tokensSaved(data)
    ? measures
    : measures.filter(({ value }) => value !== 'output');
  const measure = available.includes(measureOf(chosen)) ? chosen : 'responses';
  const { label, note } = measureOf(measure);
  const silent = data.agents.filter(({ agent }) => !savesAmount(agent, 'output'));
  // A year of days is too narrow to read or to point at.
  const weekly = data.days.length > 90;
  return (
    <>
      <Totals data={data} />
      <Panel
        title={weekly ? 'By week' : 'By day'}
        icon={ChartColumn}
        aside={
          <Choices label="Measure" value={measure} options={available} onChange={setMeasure} />
        }
      >
        <ColumnChart
          label={`${label} per ${weekly ? 'week' : 'day'} and agent`}
          unit={weekly ? 'Week' : 'Day'}
          series={agentSeries}
          format={measure === 'output' ? compact : count}
          formatTick={compact}
          height={230}
          columns={(weekly ? weekColumns : dayColumns)(data.days, measure)}
        />
        <p className="text-xs text-base-content/70">
          {note}
          {measure === 'output' &&
            silent.map((agent) => ` ${agent.label} does not save them.`).join('')}
          {weekly && ' Agents delete old conversation files, so earlier use can be missing.'}
        </p>
      </Panel>
      <Agents data={data} />
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <Ranking title="Projects" icon={FolderKanban} items={data.projects} unnamed="No project" />
        <Ranking title="Models" icon={Cpu} items={data.models} unnamed="Unknown model" />
      </div>
      <RecentConversations data={data} />
    </>
  );
}

// The first reading starts a moment after the person allows it.
export const readingWait = (status?: Usage['status']) =>
  status?.enabled && (status.reading || !(status.lastReadAt || status.failed)) ? 2_000 : 60_000;

export function ReadingState({ status }: { status: Usage['status'] }) {
  if (status.reading && status.progress) {
    const { bytes, totalBytes } = status.progress;
    const share = totalBytes ? Math.min(99, Math.floor((bytes / totalBytes) * 100)) : 0;
    if (share < 99 && totalBytes > 50_000_000) return `Reading conversation files, ${share}%`;
  }
  if (status.failed) return 'The last reading of the conversation files failed. Trying again.';
  return status.lastReadAt ? `Conversation files read ${timeAgo(status.lastReadAt)}` : 'Reading…';
}

function FirstReading({ status }: { status: Usage['status'] }) {
  return (
    <Panel className="max-w-3xl">
      <Empty icon={ChartColumn} title="Reading the conversation files">
        The numbers appear here while the files are read. You can leave this page.
      </Empty>
      <progress
        className="progress"
        aria-label="Conversation files read"
        value={status.progress?.bytes}
        max={status.progress?.totalBytes || undefined}
      />
    </Panel>
  );
}

function change(current: number, previous: number, days: number) {
  if (!previous) return `None in the previous ${periodText(days)}`;
  const difference = Math.round(((current - previous) / previous) * 100);
  const sign = difference > 0 ? '+' : difference < 0 ? '−' : '';
  return `${sign}${count(Math.abs(difference))}% from the previous ${periodText(days)}`;
}

function Totals({ data }: { data: Usage }) {
  const tiles = [
    ['Conversations', 'conversations'],
    ['Prompts', 'prompts'],
    ['Responses', 'responses'],
    ['Tokens written', 'output'],
  ] as const;
  const { previous } = data;
  const days = data.days.length;
  const comparable = [...data.agents.map(({ agent }) => agent), ...data.previousAgents].every(
    (agent) => savesAmount(agent, 'output'),
  );
  const detail = (key: (typeof tiles)[number][1]) => {
    if (key === 'output' && !tokensSaved(data)) return 'Not saved by these agents';
    if (!previous) return undefined;
    if (key === 'output' && !comparable) return 'No comparison, because some tokens are not saved';
    return change(data.totals[key], previous[key], days);
  };
  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-box border border-base-content/15 bg-base-300 lg:grid-cols-4">
        {tiles.map(([label, key]) => (
          <div key={key} className="space-y-1 bg-base-100 p-4 sm:p-5">
            <dt className="text-sm text-base-content/70">{label}</dt>
            <dd className="text-2xl font-semibold sm:text-3xl">
              {key === 'output' && !tokensSaved(data) ? '—' : compact(data.totals[key])}
            </dd>
            {detail(key) && <dd className="text-xs text-base-content/70">{detail(key)}</dd>}
          </div>
        ))}
      </dl>
      {!previous && data.agents.length > 0 && (
        <p className="text-xs text-base-content/70">
          No comparison: the conversation files do not cover the previous {periodText(days)}.
        </p>
      )}
    </div>
  );
}

const NotSaved = () => (
  <p className="text-xs text-base-content/70">— GitHub Copilot does not save this number.</p>
);
const tokenAmounts = ['input', 'cached', 'output'] as const;
function Agents({ data }: { data: Usage }) {
  return (
    <Panel title="By agent">
      {data.agents.length ? (
        <>
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th className="pl-0">Agent</th>
                  <th className="text-right">Conversations</th>
                  <th className="text-right">Prompts</th>
                  <th className="text-right">Responses</th>
                  <th className="text-right">Tool calls</th>
                  <th className="text-right">Tokens read</th>
                  <th className="text-right">From cache</th>
                  <th className="text-right">Tokens written</th>
                  <th className="pr-0 text-right">Last use</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {data.agents.map((item) => (
                  <tr key={item.agent}>
                    <td className="min-w-40 pl-0">
                      <span className="flex items-center gap-2">
                        <AgentIcon agent={item.agent} />
                        {item.label}
                      </span>
                    </td>
                    <td className="text-right">{count(item.conversations)}</td>
                    <td className="text-right">{count(item.prompts)}</td>
                    <td className="text-right">{count(item.responses)}</td>
                    <td className="text-right">{count(item.tools)}</td>
                    {tokenAmounts.map((amount) => (
                      <td key={amount} className="text-right">
                        {savesAmount(item.agent, amount) ? compact(item[amount]) : '—'}
                      </td>
                    ))}
                    <td className="pr-0 text-right whitespace-nowrap">{timeAgo(item.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.agents.some(({ agent }) => !savesAmount(agent, 'input')) && <NotSaved />}
        </>
      ) : (
        <Empty icon={ChartColumn} title="No use in this period">
          {data.status.sources.length
            ? 'Choose a longer period.'
            : 'No conversation files of Codex, Claude Code, GitHub Copilot or OpenCode were found.'}
        </Empty>
      )}
    </Panel>
  );
}

const firstNames = 8;
function Ranking({
  title,
  icon,
  items,
  unnamed,
}: {
  title: string;
  icon: typeof Cpu;
  items: NamedUsage[];
  unnamed: string;
}) {
  const [all, setAll] = useState(false);
  const { measure, items: ranked } = rankUsage(items);
  if (!ranked.length) return null;
  const unit = measureOf(measure).label;
  const saved = ({ agents }: NamedUsage) => anySaves(agents, measure);
  const visible = all ? ranked : ranked.slice(0, firstNames);
  return (
    <Panel title={title} icon={icon} aside={<span className="text-xs">{unit}</span>}>
      <ul className="space-y-3 text-sm">
        {visible.map((item) => (
          <li key={item.name} className="space-y-1">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate" title={item.name}>
                {item.name || unnamed}
              </span>
              <span className="tabular-nums">{saved(item) ? compact(item[measure]) : '—'}</span>
            </div>
            <progress
              className="progress h-1.5 text-emerald-600 dark:text-emerald-500"
              value={item[measure]}
              max={ranked[0][measure] || 1}
              aria-label={`${item.name || unnamed}: ${
                saved(item) ? compact(item[measure]) : 'unknown'
              } ${unit.toLowerCase()}`}
            />
            <p className="text-xs text-base-content/70">
              {plural(item.conversations, 'conversation')}, {plural(item.prompts, 'prompt')} ·{' '}
              {item.agents.map(sourceName).join(', ')}
            </p>
          </li>
        ))}
      </ul>
      {!visible.every(saved) && <NotSaved />}
      {ranked.length > firstNames && (
        <button
          type="button"
          className="btn btn-ghost btn-sm self-start"
          onClick={() => setAll((current) => !current)}
        >
          {all ? 'Show fewer' : `Show all ${count(ranked.length)}`}
        </button>
      )}
    </Panel>
  );
}

function RecentConversations({ data }: { data: Usage }) {
  const { href } = useWorkContext();
  if (!data.conversations.length) return null;
  return (
    <Panel title="Recent conversations" icon={MessagesSquare}>
      <ul className="divide-y divide-base-content/15">
        {data.conversations.map((item) => (
          <li key={item.session} className="flex gap-3 py-3 text-sm first:pt-0 last:pb-0">
            <span className="mt-0.5">
              <AgentIcon agent={item.agent} />
            </span>
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="font-medium break-words">
                {item.projects.join(', ') || sourceName(item.agent)}
              </p>
              <p className="text-base-content/80">{conversationAmounts(item)}</p>
              {item.tasks.map((task) => (
                <p key={task.id} className="break-words">
                  Task:{' '}
                  <Link className="link" href={href(taskPath(task.id))}>
                    {task.title}
                  </Link>
                </p>
              ))}
              {item.models.length > 0 && (
                <p className="text-xs text-base-content/70">{item.models.join(', ')}</p>
              )}
            </div>
            <time
              dateTime={item.lastAt}
              title={formatInstant(item.lastAt, data.timezone)}
              className="shrink-0 text-xs whitespace-nowrap text-base-content/70"
            >
              {timeAgo(item.lastAt)}
            </time>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

export function HistoryConsent({
  title = 'Count AI usage on this computer',
  icon = ChartColumn,
  onEnabled,
}: {
  title?: string;
  icon?: ComponentProps<typeof Panel>['icon'];
  onEnabled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const enable = async () => {
    setBusy(true);
    setError('');
    try {
      await api('usage/settings', { body: { enabled: true, consent: true } });
      onEnabled();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title={title} icon={icon} className="max-w-3xl">
      <p className="text-sm leading-relaxed">
        Codex, Claude Code, GitHub Copilot (CLI and VS Code) and OpenCode save every conversation in
        files on this computer. WID can read those files to count their use, to show the
        conversations that nobody recorded and to find credentials that appeared in them.
      </p>
      <dl className="space-y-3 text-sm leading-relaxed">
        <div>
          <dt className="font-medium">What WID keeps</dt>
          <dd className="text-base-content/80">
            Counts, dates, model names, project folder names, conversation IDs, the WID tasks that
            each conversation wrote to, and the type and a fingerprint of each exposed credential.
          </dd>
        </div>
        <div>
          <dt className="font-medium">What WID never keeps</dt>
          <dd className="text-base-content/80">
            The text of the conversations and the credentials themselves. WID sends nothing from
            this computer.
          </dd>
        </div>
        <div>
          <dt className="font-medium">What your agents can read</dt>
          <dd className="text-base-content/80">
            The counts, the model and project names, and the conversations without a record. An
            agent sends what it reads to its model provider. The exposed credentials are only in
            this dashboard.
          </dd>
        </div>
        <div>
          <dt className="font-medium">First reading</dt>
          <dd className="text-base-content/80">
            It runs in the background and takes a few minutes when there are many gigabytes. Later
            readings take only what is new.
          </dd>
        </div>
      </dl>
      {error && <Problem message={error} />}
      <div className="card-actions items-center">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={() => void enable()}
        >
          {busy && <span className="loading loading-spinner loading-xs" />}
          Read conversation files
        </button>
        <span className="text-sm text-base-content/70">You can turn it off in Settings.</span>
      </div>
    </Panel>
  );
}
