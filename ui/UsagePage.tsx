import { useState, type ComponentProps } from 'react';
import { ChartColumn, FolderKanban, MessagesSquare, Cpu } from 'lucide-react';
import type { NamedUsage } from '../src/domain/ai-history-report';
import type { HistoryAgent, UsageAmounts } from '../src/domain/ai-history';
import { api, withQuery, type Usage } from './api';
import { ColumnChart, type Series } from './ColumnChart';
import { compact, count, formatInstant, longDay, plural, shortDay, timeAgo } from './format';
import { useWorkContext } from './WorkContext';
import { agentName } from './labels';
import { taskPath } from './navigation';
import { AgentIcon, Choices, Empty, Loading, PageHeader, Panel, Problem } from './parts';
import { Link, useNavigate, usePlace } from './router';
import { usePolling, useResource } from './useResource';

// Each agent keeps its color on every chart, whatever the period shows.
const agentSeries: Series[] = [
  {
    id: 'codex',
    label: 'Codex',
    fill: 'fill-blue-600 dark:fill-blue-500',
    swatch: 'bg-blue-600 dark:bg-blue-500',
  },
  { id: 'claude', label: 'Claude Code', fill: 'fill-orange-600', swatch: 'bg-orange-600' },
  { id: 'copilot', label: 'GitHub Copilot', fill: 'fill-teal-600', swatch: 'bg-teal-600' },
  { id: 'opencode', label: 'OpenCode', fill: 'fill-amber-600', swatch: 'bg-amber-600' },
];
const periods = [7, 14, 30, 90] as const;
type Measure = 'output' | 'prompts' | 'responses' | 'tools';
const measures: { value: Measure; label: string; note: string }[] = [
  { value: 'output', label: 'Tokens written', note: 'Tokens that the models wrote.' },
  { value: 'prompts', label: 'Prompts', note: 'Messages that a person wrote.' },
  { value: 'responses', label: 'Responses', note: 'Answers of the models, including each step.' },
  { value: 'tools', label: 'Tool calls', note: 'Commands, edits and searches of the agents.' },
];

export function UsagePage() {
  const navigate = useNavigate();
  const requested = Number(new URLSearchParams(usePlace().search).get('days'));
  const days = periods.find((period) => period === requested) ?? 14;
  const [measure, setMeasure] = useState<Measure>('output');
  const usage = useResource<Usage>(withQuery('usage', { days }), undefined, { keep: true });
  const { data, reload } = usage;
  usePolling(reload, data?.status.reading ? 2_000 : 60_000);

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
  const note = measures.find(({ value }) => value === measure)!.note;
  return (
    <>
      <PageHeader title="AI usage" detail={<ReadingState status={data.status} />}>
        <Choices
          label="Period"
          value={days}
          options={periods.map((value) => ({ value, label: `${value} days` }))}
          onChange={(value) => navigate(withQuery('/usage', { days: value }))}
        />
      </PageHeader>
      {usage.error && <Problem message={usage.error} retry={reload} />}
      <div className={`space-y-5 ${usage.stale ? 'opacity-60' : ''}`}>
        <Totals data={data} days={days} />
        <Panel
          title="By day"
          icon={ChartColumn}
          aside={
            <Choices label="Measure" value={measure} options={measures} onChange={setMeasure} />
          }
        >
          <ColumnChart
            label={`${measures.find(({ value }) => value === measure)!.label} per day and agent`}
            series={agentSeries}
            format={measure === 'output' ? compact : count}
            formatTick={compact}
            height={230}
            columns={data.days.map((item) => ({
              key: item.day,
              tick: shortDay(item.day),
              title: longDay(item.day),
              values: Object.fromEntries(
                Object.entries(item.agents).map(([agent, amounts]) => [agent, amounts[measure]]),
              ),
            }))}
          />
          <p className="text-xs text-base-content/70">{note}</p>
        </Panel>
        <Agents data={data} />
        <div className="grid items-start gap-5 lg:grid-cols-2">
          <Ranking
            title="Projects"
            icon={FolderKanban}
            items={data.projects}
            unnamed="No project"
          />
          <Ranking title="Models" icon={Cpu} items={data.models} unnamed="Unknown model" />
        </div>
        <RecentConversations data={data} />
      </div>
    </>
  );
}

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
  if (!previous) return `None in the previous ${days} days`;
  const difference = Math.round(((current - previous) / previous) * 100);
  const sign = difference > 0 ? '+' : difference < 0 ? '−' : '';
  return `${sign}${count(Math.abs(difference))}% from the previous ${days} days`;
}

function Totals({ data, days }: { data: Usage; days: number }) {
  const tiles = [
    ['Conversations', 'conversations'],
    ['Prompts', 'prompts'],
    ['Responses', 'responses'],
    ['Tokens written', 'output'],
  ] as const;
  const { previous } = data;
  return (
    <div className="space-y-2">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-box border border-base-content/15 bg-base-300 lg:grid-cols-4">
        {tiles.map(([label, key]) => (
          <div key={key} className="space-y-1 bg-base-100 p-4 sm:p-5">
            <dt className="text-sm text-base-content/70">{label}</dt>
            <dd className="text-2xl font-semibold sm:text-3xl">{compact(data.totals[key])}</dd>
            {previous && (
              <dd className="text-xs text-base-content/70">
                {change(data.totals[key], previous[key], days)}
              </dd>
            )}
          </div>
        ))}
      </dl>
      {!previous && data.agents.length > 0 && (
        <p className="text-xs text-base-content/70">
          No comparison: the conversation files do not cover the previous {days} days.
        </p>
      )}
    </div>
  );
}

const reportsInput = (agent: HistoryAgent) => agent !== 'copilot';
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
                    <td className="pl-0">
                      <span className="flex items-center gap-2 whitespace-nowrap">
                        <AgentIcon agent={item.agent} />
                        {item.label}
                      </span>
                    </td>
                    <td className="text-right">{count(item.conversations)}</td>
                    <td className="text-right">{count(item.prompts)}</td>
                    <td className="text-right">{count(item.responses)}</td>
                    <td className="text-right">{count(item.tools)}</td>
                    <td className="text-right">
                      {reportsInput(item.agent) ? compact(item.input) : '—'}
                    </td>
                    <td className="text-right">
                      {reportsInput(item.agent) ? compact(item.cached) : '—'}
                    </td>
                    <td className="text-right">{compact(item.output)}</td>
                    <td className="pr-0 text-right whitespace-nowrap">{timeAgo(item.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.agents.some(({ agent }) => !reportsInput(agent)) && (
            <p className="text-xs text-base-content/70">
              — GitHub Copilot does not save the tokens that it reads.
            </p>
          )}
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
  const ranked = [...items].sort((a, b) => b.output - a.output);
  const largest = ranked[0]?.output ?? 0;
  if (!ranked.length) return null;
  return (
    <Panel title={title} icon={icon} aside={<span className="text-xs">Tokens written</span>}>
      <ul className="space-y-3 text-sm">
        {(all ? ranked : ranked.slice(0, firstNames)).map((item) => (
          <li key={item.name} className="space-y-1">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate" title={item.name}>
                {item.name || unnamed}
              </span>
              <span className="tabular-nums">{compact(item.output)}</span>
            </div>
            <progress
              className="progress h-1.5 text-emerald-600 dark:text-emerald-500"
              value={item.output}
              max={largest || 1}
              aria-label={`${item.name || unnamed}: ${compact(item.output)} tokens written`}
            />
            <p className="text-xs text-base-content/70">
              {plural(item.conversations, 'conversation')}, {plural(item.prompts, 'prompt')} ·{' '}
              {item.agents.map(agentName).join(', ')}
            </p>
          </li>
        ))}
      </ul>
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
  const amounts = (item: UsageAmounts) =>
    `${plural(item.prompts, 'prompt')}, ${plural(item.responses, 'response')}, ${compact(item.output)} tokens written`;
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
                {item.projects.join(', ') || agentName(item.agent)}
              </p>
              <p className="text-base-content/80">{amounts(item)}</p>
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
        Codex, Claude Code, GitHub Copilot and OpenCode save every conversation in files on this
        computer. WID can read those files to count their use and to find credentials that appeared
        in them.
      </p>
      <dl className="space-y-3 text-sm leading-relaxed">
        <div>
          <dt className="font-medium">What WID keeps</dt>
          <dd className="text-base-content/80">
            Counts, dates, model names, project folder names, conversation IDs, and the type and a
            fingerprint of each exposed credential.
          </dd>
        </div>
        <div>
          <dt className="font-medium">What WID never keeps or sends</dt>
          <dd className="text-base-content/80">
            The text of the conversations and the credentials themselves. Nothing leaves this
            computer.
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
