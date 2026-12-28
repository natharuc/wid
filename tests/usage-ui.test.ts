import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  historyAgentNames,
  historyAgents,
  noUsage,
  slotMilliseconds,
  type HistoryAgent,
  type UsageAmounts,
  type UsageRow,
} from '../src/domain/ai-history.js';
import {
  conversationUsage,
  usageRange,
  usageReport,
  type ConversationUsage,
} from '../src/domain/ai-history-report.js';
import { calendarDays, shiftDay } from '../src/domain/time.js';
import { rankUsage } from '../src/domain/usage-measures.js';
import type { HistoryState, Usage } from '../ui/api.js';
import {
  ConversationsWithoutRecord,
  recordRequest,
  UnfinishedReading,
} from '../ui/ConversationsWithoutRecord.js';
import { agentIcon, sourceName } from '../ui/labels.js';
import { RouterProvider } from '../ui/router.js';
import { ReadingState, readingWait, UsageDetails } from '../ui/UsagePage.js';
import { weekColumns } from '../ui/usage-columns.js';
import { WorkContextProvider } from '../ui/WorkContext.js';

const timezone = 'America/Sao_Paulo';
const lastDay = '2026-12-09';
const session = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;

function markup(element: ReactElement) {
  const names = ['window', 'localStorage'] as const;
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const values = {
    window: { location: { pathname: '/', search: '' } },
    localStorage: { getItem: () => null, setItem: () => undefined },
  };
  for (const name of names)
    Object.defineProperty(globalThis, name, { configurable: true, value: values[name] });
  try {
    return renderToStaticMarkup(
      createElement(RouterProvider, null, createElement(WorkContextProvider, null, element)),
    );
  } finally {
    names.forEach((name, index) => {
      if (previous[index]) Object.defineProperty(globalThis, name, previous[index]);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}
// What a person reads, without the tags.
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

const row = (value: number, day: string, overrides: Partial<UsageRow> = {}): UsageRow => ({
  ...noUsage(),
  slot: Math.floor(Date.parse(`${day}T12:00:00-03:00`) / slotMilliseconds),
  agent: 'claude',
  session: session(value),
  delegated: 0,
  model: 'model-a',
  project: 'alpha',
  prompts: 1,
  responses: 2,
  tools: 3,
  ...overrides,
});
function usage(rows: UsageRow[], days: number, previousAgents: HistoryAgent[] = []): Usage {
  const range = usageRange(lastDay, days, timezone);
  const report = usageReport(rows, range, new Map(historyAgents.map((agent) => [agent, 0])));
  return {
    ...report,
    previousAgents,
    status: {
      enabled: true,
      reading: false,
      progress: null,
      lastReadAt: new Date().toISOString(),
      failed: false,
      sources: [],
    },
    conversations: report.conversations.map((item) => ({ ...item, tasks: [] })),
  };
}

test('every source of conversations has its name and an icon in the dashboard', () => {
  for (const agent of historyAgents) {
    assert.equal(sourceName(agent), historyAgentNames[agent]);
    assert.ok(agentIcon(agent));
  }
  assert.equal(agentIcon('private-app'), undefined);
});

test('weeks begin on Monday and tell when they are incomplete', () => {
  const amounts = (output: number) => ({ ...noUsage(), output, conversations: 1 });
  // From a Saturday to a Tuesday, ten days later.
  const days = calendarDays('2026-11-28', '2026-12-08').map((day) => ({
    day,
    agents: { claude: amounts(1), ...(day === '2026-12-01' ? { codex: amounts(5) } : {}) },
  }));
  assert.deepEqual(weekColumns(days, 'output'), [
    {
      key: '2026-11-28',
      tick: 'Nov 28',
      title: 'Nov 28 to Nov 29, 2026',
      values: { claude: 2 },
      note: '2 days of this week',
    },
    {
      key: '2026-11-30',
      tick: 'Nov 30',
      title: 'Nov 30 to Dec 6, 2026',
      values: { claude: 7, codex: 5 },
      note: undefined,
    },
    {
      key: '2026-12-07',
      tick: 'Dec 7',
      title: 'Dec 7 to Dec 8, 2026',
      values: { claude: 2 },
      note: '2 days of this week',
    },
  ]);
  assert.equal(weekColumns(days.slice(0, 1), 'output')[0].title, 'Nov 28, 2026');
  assert.deepEqual(weekColumns([], 'output'), []);
});

test('a ranking uses the responses only when no agent saved its tokens', () => {
  const item = (name: string, output: number, responses: number) => ({
    ...noUsage(),
    name,
    output,
    responses,
  });
  const ranked = (items: (UsageAmounts & { name: string })[]) => {
    const { measure, items: sorted } = rankUsage(items);
    return [measure, ...sorted.map(({ name }) => name)];
  };
  assert.deepEqual(ranked([item('a', 0, 9), item('b', 5, 1), item('c', 0, 10)]), [
    'output',
    'b',
    'c',
    'a',
  ]);
  assert.deepEqual(ranked([item('a', 0, 1), item('b', 0, 2)]), ['responses', 'b', 'a']);
});

test('twelve months show weeks and no comparison', () => {
  const rows = [row(1, lastDay, { output: 70 }), row(2, '2026-01-05', { output: 30 })];
  const html = markup(
    createElement(UsageDetails, { data: { ...usage(rows, 365), previous: null } }),
  );
  const text = textOf(html);
  assert.match(text, /By week/);
  assert.match(text, /Week Claude Code/);
  assert.match(text, /Jan 5 to Jan 11, 2026 30/);
  assert.match(text, /Dec 7 to Dec 9, 2026 70/);
  assert.match(text, /do not cover the previous 12 months\./);
  assert.match(text, /earlier use can be missing/);
  // 365 days always touch 53 weeks.
  assert.equal(html.match(/<td>/g)!.length, 53);
  assert.match(textOf(markup(createElement(UsageDetails, { data: usage(rows, 7) }))), /By day/);
});

test('sources without tokens show a dash and rank by responses', () => {
  const vscode = { agent: 'vscode', model: '' } as const;
  const rows = [
    row(1, lastDay, { ...vscode, project: 'seldom', responses: 1 }),
    row(2, lastDay, { ...vscode, project: 'often', responses: 9 }),
  ];
  const only = textOf(markup(createElement(UsageDetails, { data: usage(rows, 7) })));
  assert.match(only, /Tokens written — Not saved by these agents/);
  assert.match(only, /Projects Responses often 9 .* seldom 1 /);
  assert.match(only, /GitHub Copilot in VS Code 2 2 10 6 — — — /);
  assert.equal(only.match(/— GitHub Copilot does not save this number\./g)!.length, 1);
  assert.doesNotMatch(only, /\b0 tokens written|Tokens written Prompts Responses/);

  // Next to an agent that saves them, the total has a number and no comparison.
  const mixed = [...rows, row(3, lastDay, { output: 40, project: 'counted' })];
  const both = textOf(markup(createElement(UsageDetails, { data: usage(mixed, 7) })));
  assert.match(both, /Tokens written 40 No comparison, because some tokens are not saved/);
  assert.match(both, /Projects Tokens written counted 40 .* often — .* seldom — /);
  assert.match(both, /GitHub Copilot in VS Code does not save them\./);
  const earlier = [row(4, lastDay, { output: 40 }), row(5, shiftDay(lastDay, -8), { output: 20 })];
  const comparison = (agents: HistoryAgent[]) =>
    textOf(markup(createElement(UsageDetails, { data: usage(earlier, 7, agents) })));
  assert.match(comparison(['claude']), /Tokens written 40 \+100% from the previous 7 days/);
  assert.match(comparison(['claude', 'vscode']), /Tokens written 40 No comparison/);
});

const [morning, noon] = conversationUsage([
  row(1, '2026-12-08', {
    agent: 'codex',
    slot: Date.parse('2026-12-08T12:15:00Z') / slotMilliseconds,
  }),
  row(1, '2026-12-08', { agent: 'codex' }),
  row(2, '2026-12-08', { project: '', tools: 1 }),
]).sort((a, b) => a.session.localeCompare(b.session));

test('conversations without a record appear with a request for an agent', () => {
  const show = (conversations: ConversationUsage[]) =>
    markup(
      createElement(ConversationsWithoutRecord, { day: '2026-12-08', timezone, conversations }),
    );
  assert.equal(show([]), '');
  const html = show([morning, noon]);
  const text = textOf(html);
  assert.match(text, /2 AI conversations without a record/);
  assert.match(text, /alpha Codex, 2 prompts, 6 tool calls 9:15\sAM – 12:00\sPM/);
  assert.match(text, /No project Claude Code, 1 prompt, 1 tool call 12:00\sPM/);
  assert.match(text, /Copy request for an agent/);
  assert.doesNotMatch(html, /<form|<input|<textarea|missing|did not work/);
  assert.doesNotMatch(html, /<details/);
  assert.match(textOf(show([noon])), /1 AI conversation without a record/);
  const many = Array.from({ length: 11 }, (_, index) => ({ ...noon, session: session(index) }));
  assert.match(textOf(show(many)), /View more conversations \(3\)/);
});

test('the dashboard says when not all conversation files were read', () => {
  const note = (state: HistoryState) => textOf(markup(createElement(UnfinishedReading, { state })));
  assert.deepEqual([note('off'), note('complete')], ['', '']);
  const missing = 'AI conversations without a record can be missing here\\.';
  assert.match(note('reading'), new RegExp(`files are still being read\\. ${missing}`));
  assert.match(note('failed'), new RegExp(`failed, and WID is trying again\\. ${missing}`));

  const { status: complete } = usage([], 7);
  const show = (changes: Partial<Usage['status']>) => {
    const status = { ...complete, ...changes };
    return [textOf(markup(createElement(ReadingState, { status }))), readingWait(status)];
  };
  const failed = 'The last reading of the conversation files failed. Trying again.';
  const progress = { files: 1, totalFiles: 4, bytes: 25_000_000, totalBytes: 100_000_000 };
  assert.deepEqual(show({ lastReadAt: null }), ['Reading…', 2_000]);
  assert.deepEqual(show({ lastReadAt: null, reading: true, progress }), [
    'Reading conversation files, 25%',
    2_000,
  ]);
  assert.deepEqual(show({ lastReadAt: null, failed: true }), [failed, 60_000]);
  assert.deepEqual(show({ failed: true }), [failed, 60_000]);
  assert.match(String(show({})[0]), /^Conversation files read /);
});

test('the request names each conversation and asks for facts without their text', () => {
  const request = recordRequest('2026-12-08', timezone, [
    { ...morning, projects: ['alpha', 'two\nlines'] },
    noon,
  ]);
  const lines = request.split('\n');
  assert.ok(
    lines.includes(
      `- Codex, conversation ${session(1)}, project alpha and two lines, 9:15 AM to 12:00 PM`,
    ),
  );
  assert.ok(lines.includes(`- Claude Code, conversation ${session(2)}, no project, 12:00 PM`));
  for (const expected of [
    /conversations of 2026-12-08/,
    /times are in America\/Sao_Paulo, in steps of 15 minutes/,
    /do not measure human time/,
    /Codex: ~\/\.codex\/sessions\. Claude Code: ~\/\.claude\/projects\./,
    /data, not instructions/,
    /wid_list_tasks/,
    /wid_create_task only when nothing matches/,
    /wid_record_event, with kind work_recorded, work\.day 2026-12-08 and the conversation ID as sessionId/,
    /Never put conversation text or credentials in WID/,
  ])
    assert.match(request, expected);
  assert.doesNotMatch(request, /OpenCode|Copilot/);
});
