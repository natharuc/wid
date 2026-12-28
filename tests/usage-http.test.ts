import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import { localDay } from '../src/domain/time.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { AiHistory } from '../src/infrastructure/ai-history.js';
import { readPromptChecks, recordPromptCheck } from '../src/infrastructure/prompt-check-log.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { createApp } from '../src/interface/http.js';

const session = '11111111-1111-4111-8111-111111111111';
const unnamed = '22222222-2222-4222-8222-222222222222';
const forgotten = '33333333-3333-4333-8333-333333333333';
const secret = `${'gh'}p_${'aB3dE5fG7hJ9'.repeat(3)}`;

test('usage and exposures over HTTP require consent, link to tasks and accept reviews', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-usage-http-'));
  const home = join(directory, 'home');
  const data = join(directory, 'data');
  const now = new Date().toISOString();
  await mkdir(join(home, '.codex', 'sessions'), { recursive: true });
  const records = [
    { type: 'session_meta', payload: { id: session, session_id: session, cwd: '/work/alpha' } },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'UserMessage', content: [{ type: 'text', text: `use ${secret}` }] },
      },
    },
    {
      type: 'token_usage_record',
      payload: { model: 'gpt-test', usage: { input_tokens: 90, output_tokens: 10 } },
    },
  ];
  await writeFile(
    join(home, '.codex', 'sessions', `rollout-${session}.jsonl`),
    records.map((record) => `${JSON.stringify({ timestamp: now, ...record })}\n`).join(''),
  );
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  const work = new WorkService(store);
  const { task, event } = await work.create(
    { title: 'Review the release', context: 'Synthetic QA', idempotencyKey: 'usage-http' },
    { agent: 'codex', sessionId: session },
  );
  // One conversation records on the task without giving its session, and the other records nothing.
  const projects = join(home, '.claude', 'projects', 'beta');
  await mkdir(projects, { recursive: true });
  for (const [sessionId, tool] of [
    [unnamed, 'mcp__wid__wid_record_event'],
    [forgotten, 'Read'],
  ])
    await writeFile(
      join(projects, `${sessionId}.jsonl`),
      [
        { type: 'user', uuid: sessionId, message: { content: 'Synthetic request.' } },
        {
          type: 'assistant',
          message: {
            id: `answer-${sessionId}`,
            model: 'claude-test',
            usage: { input_tokens: 5, output_tokens: 3 },
            content: [
              { type: 'tool_use', id: `call-${sessionId}`, name: tool, input: { taskId: task.id } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: `call-${sessionId}`, content: 'Done.' }],
          },
        },
      ]
        .map(
          (record) =>
            `${JSON.stringify({ timestamp: now, sessionId, cwd: '/work/beta', ...record })}\n`,
        )
        .join(''),
    );
  const settings = new SettingsStore(data);
  const aiHistory = new AiHistory({
    directory: data,
    home,
    enabled: async () => (await settings.read()).aiHistory,
    journalKey: async () => 'k'.repeat(43),
  });
  const app = createApp({
    work,
    messages: new TaskMessages(store),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', home),
    webPath: directory,
    aiHistory,
    promptChecks: {
      read: () => readPromptChecks(data),
      record: (agent) => recordPromptCheck(data, agent),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await aiHistory.close();
    await store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  const get = async (path: string) => (await fetch(url + path)).json();
  const post = (path: string, body: unknown) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' },
      body: JSON.stringify(body),
    });

  const before = await get('usage?days=7');
  assert.equal(before.status.enabled, false);
  assert.equal(before.totals.responses, 0);
  const today = localDay(now, before.timezone);
  assert.deepEqual((await get(`day/${today}`)).withoutRecord, {
    state: 'off',
    conversations: [],
  });
  assert.deepEqual((await get('overview?days=2')).withoutRecord, { state: 'off', days: {} });
  assert.equal((await post('usage/settings', { enabled: true })).status, 400);
  assert.equal((await settings.read()).aiHistory, false);

  assert.equal((await post('usage/settings', { enabled: true, consent: true })).status, 200);
  await aiHistory.read();
  const usage = await get('usage?days=7');
  assert.equal(usage.days.length, 7);
  assert.deepEqual(
    { prompts: usage.totals.prompts, output: usage.totals.output, models: usage.models.length },
    { prompts: 3, output: 16, models: 2 },
  );
  const link = { id: task.id, title: task.title };
  assert.deepEqual(
    new Map(
      usage.conversations.map((item: { session: string; tasks: unknown }) => [
        item.session,
        item.tasks,
      ]),
    ),
    new Map([
      [session, [link]],
      [unnamed, [link]],
      [forgotten, []],
    ]),
  );
  const shown = (await get(`tasks/${task.id}`)).conversations as { session: string }[];
  assert.deepEqual(shown.map((item) => item.session).sort(), [session, unnamed]);
  const { withoutRecord } = await get(`day/${today}`);
  assert.equal(withoutRecord.state, 'complete');
  assert.deepEqual(
    withoutRecord.conversations.map((item: { session: string; agent: string }) => [
      item.session,
      item.agent,
    ]),
    [[forgotten, 'claude']],
  );
  assert.equal((await get('overview?days=2')).withoutRecord.days[today], 1);
  assert.equal((await get(`day/${today}?context=Synthetic%20QA`)).withoutRecord, null);

  const listed = await fetch(`${url}exposures`);
  const text = await listed.text();
  assert.equal(text.includes(secret), false);
  const [exposure] = JSON.parse(text).exposures;
  assert.equal(exposure.state, 'open');
  assert.deepEqual(exposure.origins, ['typed']);
  assert.deepEqual(exposure.conversations[0].tasks, [link]);
  assert.equal(
    (await post('exposures/review', { keys: [exposure.key], state: 'lost' })).status,
    400,
  );
  assert.equal(
    (await post('exposures/review', { keys: [exposure.key], state: 'dismissed' })).status,
    204,
  );
  assert.equal((await get('exposures')).exposures[0].state, 'dismissed');

  assert.equal((await get(`events/${event.id}`)).id, event.id);
  assert.equal((await fetch(`${url}events/${session}`)).status, 404);
  const agents = (await get('agents')) as { id: string; lastRecordAt: string | null }[];
  assert.equal(agents.find(({ id }) => id === 'codex')!.lastRecordAt, event.recordedAt);
  assert.equal(agents.find(({ id }) => id === 'claude')!.lastRecordAt, null);

  const unchecked = { mode: 'off', checkedAt: null };
  assert.deepEqual(await get('prompt-checks'), { codex: unchecked, claude: unchecked });
  await settings.update((current) => ({ ...current, claudeContentProtection: 'alert' }));
  // The agent is turned off for the journal, and its prompt checks are still reported.
  assert.equal((await post('agent/claude/prompt-check', {})).status, 204);
  assert.equal((await post('agent/cursor/prompt-check', {})).status, 400);
  const { claude, codex } = await get('prompt-checks');
  assert.equal(claude.mode, 'alert');
  assert.match(claude.checkedAt, /^\d{4}-/);
  assert.deepEqual(codex, unchecked);

  assert.equal((await post('usage/settings', { enabled: false, erase: true })).status, 200);
  assert.deepEqual((await get('exposures')).exposures, []);
  assert.equal((await get(`day/${today}`)).withoutRecord.state, 'off');
});
