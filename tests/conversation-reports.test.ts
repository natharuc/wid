import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConversationReports } from '../src/application/conversation-reports.js';
import type { ConversationHistory } from '../src/application/ports.js';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import {
  noUsage,
  slotMilliseconds,
  type HistoryAgent,
  type UsageRow,
} from '../src/domain/ai-history.js';
import { conversationUsage, usageRange, usageReport } from '../src/domain/ai-history-report.js';
import type { Identifier } from '../src/domain/identifier.js';
import { localDay, shiftDay } from '../src/domain/time.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import type { AiHistory } from '../src/infrastructure/ai-history.js';
import { JournalKey } from '../src/infrastructure/journal-key.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { createApp } from '../src/interface/http.js';
import { NetworkBrowserSessions } from '../src/interface/network-browser-sessions.js';
import { instanceId } from '../src/runtime.js';

const timezone = 'America/Sao_Paulo';
const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const daysAgo = (days: number) => shiftDay(localDay(Date.now(), timezone), -days);

function use(session: string, day: string, time: string, overrides: Partial<UsageRow> = {}) {
  const row: UsageRow = {
    ...noUsage(),
    slot: Math.floor(Date.parse(`${day}T${time}:00-03:00`) / slotMilliseconds),
    agent: 'codex',
    session,
    delegated: 0,
    model: 'model-a',
    project: 'alpha',
    prompts: 1,
    responses: 2,
    tools: 3,
    input: 50,
    cached: 40,
    output: 10,
  };
  return { ...row, ...overrides };
}

// The rows that the reader keeps, with the same reports as the real history.
class SyntheticHistory implements ConversationHistory {
  enabled = true;
  lastReadAt: string | null = new Date().toISOString();
  failed = false;
  refreshed = 0;
  readonly links = new Map<string, Identifier[]>();
  constructor(readonly rows: UsageRow[]) {}

  async status() {
    const { enabled, lastReadAt, failed } = this;
    return { enabled, lastReadAt, failed };
  }
  refresh() {
    this.refreshed++;
  }
  async usage(days: number, zone: string, now = Date.now()) {
    const range = usageRange(localDay(now, zone), days, zone);
    const firstUse = new Map<HistoryAgent, number>();
    for (const { agent, slot } of this.between(0, Infinity))
      firstUse.set(agent, Math.min(slot, firstUse.get(agent) ?? Infinity));
    return usageReport(this.between(range.previousSlot, range.endSlot), range, firstUse);
  }
  async linkedTasks(sessions: readonly string[]) {
    return new Map(
      [...this.links].filter(([session]) => this.enabled && sessions.includes(session)),
    );
  }
  async dayConversations(day: string, zone: string) {
    const { firstSlot, endSlot } = usageRange(day, 1, zone);
    return conversationUsage(this.between(firstSlot, endSlot)).filter(({ prompts }) => prompts > 0);
  }
  private between(first: number, end: number) {
    return this.enabled ? this.rows.filter(({ slot }) => slot >= first && slot < end) : [];
  }
}

async function journal(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'wid-conversations-'));
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const work = new WorkService(store);
  const create = async (title: string, sessionId?: string) =>
    (
      await work.create(
        { title, context: 'Synthetic QA', idempotencyKey: title },
        { agent: 'codex', ...(sessionId ? { sessionId } : {}) },
      )
    ).task;
  return { directory, store, work, create };
}

async function service(t: TestContext, rows: UsageRow[]) {
  const { directory, store, work, create } = await journal(t);
  const history = new SyntheticHistory(rows);
  const settings = new SettingsStore(directory);
  const key = new JournalKey(directory);
  const headers = { Authorization: `Bearer ${await key.provision()}` };
  const app = createApp({
    work,
    messages: new TaskMessages(store),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', directory),
    webPath: directory,
    aiHistory: history as unknown as AiHistory,
    instanceId: instanceId(directory),
    access: {
      authorizes: (header) => key.authorizes(header),
      prove: (challenge) => key.prove(challenge),
      browserSessions: new NetworkBrowserSessions(async () => false),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await settings.update((current) => ({
    ...current,
    port,
    timezone,
    agents: { ...current.agents, codex: true },
  }));
  const url = `http://127.0.0.1:${port}`;
  const client = new Client({ name: 'wid-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp/codex`), { requestInit: { headers } }),
  );
  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return {
    directory,
    history,
    settings,
    create,
    client,
    get: async (path: string) => (await fetch(`${url}/api/${path}`, { headers })).json(),
  };
}

async function call(client: Client, name: string, input: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: input });
  const [{ text }] = result.content as { text: string }[];
  assert.notEqual(result.isError, true, text);
  return JSON.parse(text);
}
const ids = (conversations: { session: string }[]) => conversations.map(({ session }) => session);

test('a conversation has a record when the journal or its own file names a task', async (t) => {
  const { work, create } = await journal(t);
  const [first, second] = ['2026-12-07', '2026-12-08'];
  const history = new SyntheticHistory([
    use(uuid(1), first, '10:00'),
    use(uuid(2), first, '11:00'),
    use(uuid(3), first, '12:00'),
    // Late on the first day and early on the second one, on both sides of midnight.
    use(uuid(4), first, '23:45', { prompts: 2 }),
    use(uuid(4), second, '00:15', { prompts: 5, project: 'beta' }),
    // An agent worked here on its own.
    use(uuid(5), first, '13:00', { prompts: 0 }),
  ]);
  const reports = new ConversationReports(work, history, async () => timezone);
  const recorded = await create('Named by the journal', uuid(1));
  const linked = await create('Recorded without a session');
  history.links.set(uuid(2), [linked.id]);
  // The journal does not know this task, for example because it belongs to another journal.
  history.links.set(uuid(3), [uuid(99)]);

  const before = (await reports.withoutRecord([first, second])).days!;
  assert.deepEqual(ids(before.get(first)!), [uuid(4), uuid(3)]);
  assert.deepEqual(ids(before.get(second)!), [uuid(4)]);
  const [late] = before.get(first)!;
  const [early] = before.get(second)!;
  assert.deepEqual([late.prompts, late.projects], [2, ['alpha']]);
  assert.deepEqual([early.prompts, early.projects], [5, ['beta']]);
  assert.equal(late.lastAt, '2026-12-08T02:45:00.000Z');
  assert.equal(early.firstAt, '2026-12-08T03:15:00.000Z');

  // One record is enough for every day of the conversation.
  await create('Recorded on the second day', uuid(4));
  const after = (await reports.withoutRecord([first, second])).days!;
  assert.deepEqual(ids(after.get(first)!), [uuid(3)]);
  assert.deepEqual(after.get(second), []);
  assert.equal(history.refreshed, 2);

  // Both ways to name a task give one list without repetition.
  history.links.set(uuid(1), [recorded.id, linked.id]);
  assert.deepEqual(
    await reports.tasks([uuid(1), uuid(3)]),
    new Map([[uuid(1), [recorded, linked].map(({ id, title }) => ({ id, title }))]]),
  );

  history.enabled = false;
  assert.deepEqual(await reports.withoutRecord([first]), { state: 'off' });
});

test('the dashboard gets them for the whole journal only, and knows when reading is off', async (t) => {
  const [today, yesterday] = [daysAgo(0), daysAgo(1)];
  const { history, create, get } = await service(t, [
    use(uuid(1), yesterday, '10:00'),
    use(uuid(2), yesterday, '11:00'),
    use(uuid(3), today, '00:00'),
  ]);
  const { id, title, context } = await create('Recorded', uuid(1));

  const day = await get(`day/${yesterday}`);
  assert.equal(day.withoutRecord.state, 'complete');
  assert.deepEqual(ids(day.withoutRecord.conversations), [uuid(2)]);
  const overview = await get('overview?days=3');
  assert.deepEqual(overview.withoutRecord, {
    state: 'complete',
    days: { [today]: 1, [yesterday]: 1, [daysAgo(2)]: 0 },
  });

  // These conversations belong to no context, so a selected one says nothing about them.
  const query = `context=${encodeURIComponent(context)}`;
  assert.equal((await get(`day/${yesterday}?${query}`)).withoutRecord, null);
  assert.equal((await get(`overview?days=3&${query}`)).withoutRecord, null);

  // The tasks that only the file of a conversation names appear with those of the journal.
  history.links.set(uuid(2), [id]);
  const usage = await get('usage?days=7');
  const tasks = new Map(
    usage.conversations.map(({ session, ...item }: { session: string; tasks: unknown }) => [
      session,
      item.tasks,
    ]),
  );
  assert.deepEqual(tasks.get(uuid(1)), [{ id, title }]);
  assert.deepEqual(tasks.get(uuid(2)), [{ id, title }]);
  assert.deepEqual(tasks.get(uuid(3)), []);

  history.enabled = false;
  assert.deepEqual((await get(`day/${yesterday}`)).withoutRecord, {
    state: 'off',
    conversations: [],
  });
  assert.deepEqual((await get('overview?days=3')).withoutRecord, { state: 'off', days: {} });
});

test('until all files were read, nothing says that a day is complete', async (t) => {
  const today = daysAgo(0);
  const { history, create, client, get } = await service(t, [use(uuid(1), today, '00:00')]);
  const { title } = await create('Recorded by an agent');
  const read = async () => {
    const day = await call(client, 'wid_report_day', { day: today });
    // The journal answers the same in every state.
    assert.deepEqual(
      day.work.map((task: { title: string }) => task.title),
      [title],
    );
    return {
      day: (await get(`day/${today}`)).withoutRecord,
      overview: (await get('overview?days=1')).withoutRecord,
      tool: day.conversationsWithoutRecord,
      usage: await call(client, 'wid_report_usage'),
    };
  };
  const complete = await read();
  assert.equal(complete.tool.total, 1);
  assert.equal('note' in complete.tool, false);
  assert.doesNotMatch(complete.usage.coverage, /still being read|failed|no record is unknown/);

  // The first reading after consent or after a start of WID.
  history.lastReadAt = null;
  const reading = await read();
  assert.deepEqual([reading.day.state, ids(reading.day.conversations)], ['reading', [uuid(1)]]);
  assert.deepEqual(reading.overview, { state: 'reading', days: { [today]: 1 } });
  assert.equal(reading.tool.total, 1);
  assert.match(reading.tool.note, /still being read, so conversations can be missing/);
  assert.match(reading.usage.coverage, /still being read, so these numbers can be too low/);
  const rows = history.rows.splice(0);
  const empty = await read();
  assert.deepEqual([empty.tool.total, empty.tool.conversations], [0, []]);
  assert.match(empty.tool.note, /still being read/);
  assert.equal(empty.day.state, 'reading');

  // It failed, so nothing is known. Numbers of an earlier reading still help.
  history.failed = true;
  const unknown = await read();
  assert.deepEqual(unknown.day, { state: 'failed', conversations: [] });
  assert.deepEqual(unknown.overview, { state: 'failed', days: {} });
  assert.deepEqual(Object.keys(unknown.tool), ['note']);
  assert.match(unknown.tool.note, /^Unknown\. The last reading .* failed/);
  assert.deepEqual(Object.keys(unknown.usage), ['reading', 'note']);
  assert.equal(unknown.usage.reading, 'failed');
  history.rows.push(...rows);
  const { usage } = await read();
  assert.equal(usage.totals.prompts, 1);
  assert.equal('conversationsWithoutRecord' in usage, false);
  assert.match(
    usage.coverage,
    /last reading failed.*Which conversations have no record is unknown/,
  );

  // Only the newest use can be missing when an earlier reading was complete.
  history.lastReadAt = new Date().toISOString();
  const older = await read();
  assert.deepEqual([older.day.state, ids(older.day.conversations)], ['failed', [uuid(1)]]);
  assert.deepEqual(older.overview, { state: 'failed', days: { [today]: 1 } });
  assert.equal(older.tool.total, 1);
  assert.match(older.tool.note, /last reading .* failed, so conversations can be missing/);
  assert.equal(older.usage.conversationsWithoutRecord[today], 1);
});

test('agents read the usage and the conversations without a record in a bounded size', async (t) => {
  const today = daysAgo(0);
  const names = Array.from({ length: 12 }, (_, index) => index + 1);
  const { history, create, client } = await service(t, [
    ...names.map((name) =>
      use(uuid(name), today, '00:00', {
        agent: 'claude',
        project: `project-${name}`,
        model: `model-${name}`,
        output: name * 10,
      }),
    ),
    ...Array.from({ length: 13 }, (_, index) => use(uuid(index + 20), today, '00:00')),
    use(uuid(40), daysAgo(20), '10:00'),
    // The earlier period, and the first use of both agents before it.
    use(uuid(41), daysAgo(8), '10:00', { output: 500 }),
    use(uuid(42), daysAgo(8), '10:00', { agent: 'claude' }),
    use(uuid(43), daysAgo(90), '10:00'),
    use(uuid(44), daysAgo(90), '10:00', { agent: 'claude' }),
  ]);
  await create('Recorded', uuid(12));

  const report = await call(client, 'wid_report_usage');
  assert.equal(report.reading, 'on');
  assert.deepEqual([report.firstDay, report.lastDay], [daysAgo(6), today]);
  assert.deepEqual(report.totals, {
    conversations: 25,
    prompts: 25,
    responses: 50,
    toolCalls: 75,
    tokensRead: 1250,
    tokensFromCache: 1000,
    tokensWritten: 910,
  });
  assert.equal(report.previous.conversations, 2);
  assert.equal(report.previous.tokensWritten, 510);
  assert.deepEqual(
    report.agents.map(({ agent, tokensWritten }: Record<string, unknown>) => [
      agent,
      tokensWritten,
    ]),
    [
      ['Claude Code', 780],
      ['Codex', 130],
    ],
  );
  assert.equal(report.projects.total, 13);
  assert.equal(report.projects.top.length, 10);
  assert.deepEqual(
    report.projects.top.slice(0, 3).map(({ name }: { name: string }) => name),
    ['alpha', 'project-12', 'project-11'],
  );
  assert.equal(report.models.total, 13);
  assert.equal(report.models.top.length, 10);
  assert.equal(Object.keys(report.conversationsWithoutRecord).length, 7);
  assert.equal(report.conversationsWithoutRecord[today], 24);
  assert.equal(report.conversationsWithoutRecord[daysAgo(1)], 0);
  assert.doesNotMatch(report.coverage, /incomplete|unknown\./);

  const month = await call(client, 'wid_report_usage', { days: 30 });
  assert.deepEqual(
    Object.keys(month.conversationsWithoutRecord),
    Array.from({ length: 14 }, (_, index) => daysAgo(13 - index)),
  );
  const year = await call(client, 'wid_report_usage', { days: 366 });
  assert.equal(year.previous, undefined);
  assert.match(year.coverage, /The use of the previous period is unknown\./);
  for (const days of [0, 367])
    assert.equal(
      (await client.callTool({ name: 'wid_report_usage', arguments: { days } })).isError,
      true,
    );

  const day = await call(client, 'wid_report_day', { day: today });
  assert.equal(day.conversationsWithoutRecord.total, 24);
  assert.equal(day.conversationsWithoutRecord.conversations.length, 20);
  const at = new Date(use('', today, '00:00').slot * slotMilliseconds).toISOString();
  assert.deepEqual(
    day.conversationsWithoutRecord.conversations.find(({ id }: { id: string }) => id === uuid(11)),
    {
      id: uuid(11),
      agent: 'Claude Code',
      projects: ['project-11'],
      prompts: 1,
      toolCalls: 3,
      firstAt: at,
      lastAt: at,
    },
  );
  const scoped = await call(client, 'wid_report_day', { day: today, context: 'Synthetic QA' });
  assert.equal('conversationsWithoutRecord' in scoped, false);

  history.enabled = false;
  const off = await call(client, 'wid_report_day', { day: today });
  assert.match(off.conversationsWithoutRecord.note, /^Unknown\./);
});

test('unknown token counts never look like zero or like a change', async (t) => {
  const vscode = { agent: 'vscode', input: 0, cached: 0, output: 0 } as const;
  const { history, client } = await service(t, [
    use(uuid(1), daysAgo(1), '10:00'),
    use(uuid(2), daysAgo(8), '10:00', vscode),
    use(uuid(3), daysAgo(8), '11:00'),
    use(uuid(4), daysAgo(90), '10:00'),
  ]);
  // Only the earlier period has an agent without tokens, so its total is too low to compare.
  const before = await call(client, 'wid_report_usage');
  assert.equal(before.totals.tokensWritten, 10);
  assert.equal(before.previous.prompts, 2);
  assert.equal('tokensWritten' in before.previous, false);

  // An agent without tokens in every period.
  history.rows.splice(
    0,
    Infinity,
    use(uuid(5), daysAgo(1), '10:00', { ...vscode, project: 'often', responses: 9 }),
    use(uuid(6), daysAgo(1), '11:00', { ...vscode, project: 'seldom', responses: 1 }),
  );
  const only = await call(client, 'wid_report_usage');
  assert.deepEqual(only.totals, { conversations: 2, prompts: 2, responses: 10, toolCalls: 6 });
  assert.deepEqual(
    only.projects.top.map(({ name, responses }: Record<string, unknown>) => [name, responses]),
    [
      ['often', 9],
      ['seldom', 1],
    ],
  );
  assert.match(only.coverage, /incomplete for GitHub Copilot in VS Code\./);
});

test('the usage tool answers the same over stdio and HTTP and never turns reading on', async (t) => {
  const { directory, history, settings, client } = await service(t, [
    use(uuid(1), daysAgo(1), '10:00'),
    use(uuid(2), daysAgo(1), '11:00', { agent: 'claude' }),
  ]);
  const local = new Client({ name: 'wid-test', version: '1.0.0' });
  await local.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/cli.ts', 'mcp', '--agent', 'codex', '--data-dir', directory],
      cwd: resolve('.'),
      stderr: 'pipe',
    }),
  );
  t.after(() => local.close());
  const tool = async (from: Client) =>
    (await from.listTools()).tools.find(({ name }) => name === 'wid_report_usage')!;
  assert.deepEqual(await tool(local), await tool(client));
  const { annotations, inputSchema } = await tool(client);
  assert.equal(annotations?.readOnlyHint, true);
  assert.deepEqual(Object.keys(inputSchema.properties!), ['days']);

  const report = await call(local, 'wid_report_usage', { days: 3 });
  assert.equal(report.conversationsWithoutRecord[daysAgo(1)], 2);
  assert.deepEqual(report, await call(client, 'wid_report_usage', { days: 3 }));
  assert.deepEqual(
    await call(local, 'wid_report_day', { day: daysAgo(1) }),
    await call(client, 'wid_report_day', { day: daysAgo(1) }),
  );

  history.enabled = false;
  for (const from of [local, client]) {
    const off = await call(from, 'wid_report_usage', { days: 3, enabled: true, consent: true });
    assert.deepEqual(Object.keys(off), ['reading', 'note']);
    assert.equal(off.reading, 'off');
    assert.match(off.note, /Only the person can turn this on, in the WID dashboard/);
  }
  assert.equal((await settings.read()).aiHistory, false);
});
