import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { usageRange, usageReport } from '../src/domain/ai-history-report.js';
import {
  noUsage,
  projectName,
  type HistoryAgent,
  type UsageRow,
} from '../src/domain/ai-history.js';
import { AiHistory } from '../src/infrastructure/ai-history.js';
import { runHistoryPass } from '../src/infrastructure/ai-history-pass.js';
import { AiHistoryStore } from '../src/infrastructure/ai-history-store.js';

const uuid = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const today = Date.parse('2026-12-20T15:00:00.000Z');
const at = (minute: number, day = 0) =>
  new Date(today - day * 86_400_000 + minute * 60_000).toISOString();
const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n';
const fill = (length: number) =>
  Array.from({ length }, (_, index) => 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1v'[(index * 5 + 2) % 28]).join(
    '',
  );
const typedSecret = `${'gh'}p_${fill(36)}`;
const fileSecret = `sk-${'ant'}-api03-${fill(93)}AA`;

async function fixture(t: { after: (action: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'wid-ai-history-'));
  const home = join(root, 'home');
  const directory = join(root, 'data');
  let enabled = true;
  const errors: unknown[] = [];
  const history = new AiHistory({
    directory,
    home,
    enabled: async () => enabled,
    journalKey: async () => 'k'.repeat(43),
    onError: (error) => errors.push(error),
  });
  t.after(async () => {
    await history.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const put = async (path: string, content: string | Buffer) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
    return join(home, path);
  };
  return {
    home,
    directory,
    history,
    errors,
    put,
    setEnabled: (value: boolean) => (enabled = value),
    usage: () => history.usage(7, 'America/Sao_Paulo', today),
  };
}

const codexTokens = (total: number) => ({
  input_tokens: 1000,
  cached_input_tokens: 700,
  output_tokens: 50,
  reasoning_output_tokens: 20,
  total_tokens: total,
});
const codexSession = lines(
  {
    timestamp: at(0),
    type: 'session_meta',
    payload: {
      id: uuid(1),
      session_id: uuid(1),
      timestamp: at(0),
      cwd: 'C:\\work\\alpha',
      source: 'cli',
    },
  },
  {
    timestamp: at(0),
    type: 'turn_context',
    payload: { model: 'gpt-6-codex', cwd: 'C:\\work\\alpha' },
  },
  {
    timestamp: at(1),
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'UserMessage',
        content: [{ type: 'text', text: `use ${typedSecret} to push` }],
      },
    },
  },
  {
    timestamp: at(1),
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'use it' }] },
  },
  {
    timestamp: at(2),
    type: 'token_usage_record',
    payload: { model: 'gpt-6-codex', thread_id: uuid(1), usage: codexTokens(1050) },
  },
  // The same numbers, repeated by the older event.
  {
    timestamp: at(2),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: codexTokens(1050), last_token_usage: codexTokens(1050) },
    },
  },
  {
    timestamp: at(3),
    type: 'response_item',
    payload: {
      type: 'function_call',
      name: 'shell',
      arguments: '{"command":"cat .env"}',
      call_id: 'c1',
    },
  },
  {
    timestamp: at(3),
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: 'c1',
      output: `ANTHROPIC_API_KEY=${fileSecret}\nOK`,
    },
  },
);

test('Codex, Claude Code, Copilot and OpenCode histories become comparable numbers', async (t) => {
  const { home, history, put, usage, errors, directory } = await fixture(t);
  await put(`.codex/sessions/2026/12/20/rollout-a-${uuid(1)}.jsonl`, codexSession);
  await put(
    `.codex/archived_sessions/rollout-b-${uuid(2)}.jsonl`,
    lines(
      {
        timestamp: at(0, 1),
        type: 'session_meta',
        payload: {
          id: uuid(2),
          parent_thread_id: uuid(1),
          cwd: 'C:\\work\\alpha',
          source: { subagent: { thread_spawn: { depth: 1 } } },
        },
      },
      // An older version without usage records. A repeated total is not a new response.
      ...[500, 500, 900].map((total, index) => ({
        timestamp: at(index, 1),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: codexTokens(total), last_token_usage: codexTokens(400) },
        },
      })),
      {
        timestamp: at(4, 1),
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [] } },
      },
    ),
  );
  const claude = (extra: object) => ({
    parentUuid: null,
    isSidechain: false,
    sessionId: uuid(3),
    cwd: '/home/me/beta/.claude/worktrees/feature-x',
    ...extra,
  });
  const response = (id: string, content: unknown[]) =>
    claude({
      type: 'assistant',
      timestamp: at(6),
      message: {
        id,
        role: 'assistant',
        model: 'claude-opus-5-6',
        content,
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 90,
          cache_read_input_tokens: 800,
          output_tokens: 40,
        },
      },
    });
  const claudeSession = lines(
    { type: 'custom-title', customTitle: 'private title', sessionId: uuid(3) },
    claude({
      type: 'user',
      uuid: 'u1',
      timestamp: at(5),
      message: { role: 'user', content: 'please check' },
    }),
    claude({
      type: 'user',
      uuid: 'u2',
      isMeta: true,
      timestamp: at(5),
      message: { role: 'user', content: 'injected' },
    }),
    // Two parts of one response.
    response('msg_1', [{ type: 'text', text: 'Reading the file' }]),
    response('msg_1', [{ type: 'tool_use', id: 'tool_1', name: 'Read', input: { path: '.env' } }]),
    claude({
      type: 'user',
      uuid: 'u3',
      timestamp: at(7),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: `KEY="${fileSecret}"` }],
      },
    }),
  );
  await put(`.claude/projects/-home-me-beta/${uuid(3)}.jsonl`, claudeSession);
  // A resumed conversation repeats the earlier response in another file.
  await put(
    `.claude/projects/-home-me-beta/${uuid(4)}.jsonl`,
    lines(
      { ...response('msg_1', [{ type: 'text', text: 'Reading the file' }]), sessionId: uuid(4) },
      { ...response('msg_2', [{ type: 'text', text: 'Done' }]), sessionId: uuid(4) },
    ),
  );
  await put(
    `.copilot/session-state/${uuid(5)}/events.jsonl`,
    lines(
      {
        type: 'session.start',
        data: {
          sessionId: uuid(5),
          selectedModel: 'gpt-6',
          context: { gitRoot: 'C:\\work\\gamma' },
        },
        timestamp: at(0),
      },
      { type: 'user.message', data: { content: 'hello' }, timestamp: at(1) },
      {
        type: 'assistant.message',
        data: { apiCallId: 'x', model: 'gpt-6', outputTokens: 30, content: 'hi' },
        timestamp: at(2),
      },
      { type: 'tool.execution_start', data: { arguments: {} }, timestamp: at(3) },
    ),
  );
  await mkdir(join(home, '.local/share/opencode'), { recursive: true });
  const opencode = new DatabaseSync(join(home, '.local/share/opencode/opencode.db'));
  opencode.exec(`
    CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, data TEXT);`);
  opencode
    .prepare('INSERT INTO session VALUES (?, ?, NULL, ?, ?)')
    .run('ses_1', 'C:\\work\\delta', today, today + 1000);
  const message = opencode.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  message.run('m1', 'ses_1', today, JSON.stringify({ role: 'user', time: { created: today } }));
  message.run(
    'm2',
    'ses_1',
    today + 1,
    JSON.stringify({
      role: 'assistant',
      modelID: 'gemini-3',
      time: { created: today + 1 },
      tokens: { input: 5, output: 6, reasoning: 1, cache: { read: 7, write: 2 } },
    }),
  );
  opencode
    .prepare('INSERT INTO part VALUES (?, ?, ?)')
    .run('p1', 'm2', JSON.stringify({ type: 'tool', state: { input: {}, output: 'fine' } }));
  opencode.close();

  await history.read();
  assert.deepEqual(errors, []);
  const report = await usage();
  const agents = Object.fromEntries(report.agents.map((agent) => [agent.agent, agent]));
  const numbers = (agent: HistoryAgent) => {
    const { prompts, responses, tools, input, cached, output, conversations } = agents[agent];
    return { prompts, responses, tools, input, cached, output, conversations };
  };
  assert.deepEqual(numbers('codex'), {
    prompts: 1,
    responses: 3,
    tools: 1,
    input: 900,
    cached: 2100,
    output: 150,
    conversations: 1,
  });
  assert.deepEqual(numbers('claude'), {
    prompts: 1,
    responses: 2,
    tools: 1,
    input: 200,
    cached: 1600,
    output: 80,
    conversations: 2,
  });
  assert.deepEqual(numbers('copilot'), {
    prompts: 1,
    responses: 1,
    tools: 1,
    input: 0,
    cached: 0,
    output: 30,
    conversations: 1,
  });
  assert.deepEqual(numbers('opencode'), {
    prompts: 1,
    responses: 1,
    tools: 1,
    input: 7,
    cached: 7,
    output: 7,
    conversations: 1,
  });
  assert.deepEqual(report.projects.map((project) => project.name).sort(), [
    'alpha',
    'beta',
    'delta',
    'gamma',
  ]);
  assert.equal(report.days.length, 7);
  assert.equal(report.days.at(-2)!.agents.codex!.responses, 2);

  const [linked] = await history.conversations([`${uuid(1)}:turn-9`, 'unrelated']);
  assert.equal(linked.session, uuid(1));
  assert.equal(linked.responses, 3);

  // Nothing from a conversation reaches the disk, not even the secrets that were found.
  for (const suffix of ['', '-wal']) {
    const stored = await readFile(join(directory, `ai-history.sqlite${suffix}`), 'latin1').catch(
      () => '',
    );
    for (const text of [
      typedSecret,
      fileSecret,
      'private title',
      'please check',
      'Reading the file',
      'injected',
    ])
      assert.equal(stored.includes(text), false, text);
  }
});

test('one credential in several conversations is one alert, and a review survives new reads', async (t) => {
  const { history, put } = await fixture(t);
  const path = await put(`.codex/sessions/rollout-a-${uuid(1)}.jsonl`, codexSession);
  await put(
    `.codex/sessions/rollout-c-${uuid(6)}.jsonl`,
    codexSession.replaceAll(uuid(1), uuid(6)).replace(typedSecret, 'nothing'),
  );
  await history.read();
  const exposures = await history.exposures();
  assert.deepEqual(
    exposures.map(({ label, kind, origins, conversationCount, state }) => ({
      label,
      kind,
      origins,
      conversationCount,
      state,
    })),
    [
      {
        label: 'Anthropic key',
        kind: 'credential',
        origins: ['context'],
        conversationCount: 2,
        state: 'open',
      },
      {
        label: 'GitHub token',
        kind: 'credential',
        origins: ['typed'],
        conversationCount: 1,
        state: 'open',
      },
    ],
  );
  assert.equal(JSON.stringify(exposures).includes(fileSecret.slice(0, 20)), false);
  const [anthropic, github] = exposures;
  await history.review({ keys: [anthropic.key], state: 'resolved' });
  await history.review({ keys: [github.key], state: 'dismissed' });
  assert.deepEqual(
    (await history.exposures()).map(({ state }) => state),
    ['resolved', 'dismissed'],
  );

  // The same key again after it was replaced: worth a new look. A dismissed one stays quiet.
  const later = new Date(Date.now() + 60_000).toISOString();
  await appendFile(
    path,
    lines({
      timestamp: later,
      type: 'response_item',
      payload: { type: 'function_call_output', output: `KEY=${fileSecret} ${typedSecret}` },
    }),
  );
  await history.read();
  const again = Object.fromEntries((await history.exposures()).map((item) => [item.label, item]));
  assert.equal(again['Anthropic key'].state, 'open');
  assert.equal(again['Anthropic key'].reopened, true);
  assert.equal(again['GitHub token'].state, 'dismissed');
});

test('personal data is counted by project, and sample or expired values are left out', async (t) => {
  const { history, put } = await fixture(t);
  const token = (exp: number) =>
    `${'eyJ'}${fill(20)}.${Buffer.from(JSON.stringify({ exp, sub: 'a'.repeat(12) })).toString('base64url')}.${fill(43)}`;
  const output = [
    'CPF 529.982.247-25 and CPF 111.444.777-35',
    'postgres://postgres:postgres@localhost/app',
    'https://user:password@host.example/',
    `Server=localhost;Database=app;User Id=sa;Password=${fill(14)};`,
    `Data Source=.\\SQLEXPRESS;Password=${fill(15)};`,
    'Server=db.internal;Database=app;Password=##release-db-password##;',
    'Server=db.internal;Database=app;Password=release-db-password;',
    'Server=db.internal;Database=app;Password=DB_PASSWORD;',
    `Server=your-server;Database=app;Password=${fill(16)};`,
    `postgres://app:${fill(13)}@127.0.0.1:5432/app`,
    `Server=tcp:db.internal,1433;Database=app;Password=${fill(17)};\\n`,
    `Server=tcp:db.internal,1433;Database=app;Password=${fill(17)};`,
    `Authorization: Bearer ${token(1_700_000_000)}`,
    `current ${token(4_100_000_000)}`,
  ].join('\n');
  await put(
    `.codex/sessions/rollout-a-${uuid(1)}.jsonl`,
    codexSession.replace(
      `ANTHROPIC_API_KEY=${fileSecret}\\nOK`,
      JSON.stringify(output).slice(1, -1),
    ),
  );
  await history.read();
  const found = await history.exposures();
  assert.deepEqual(
    found.map(({ label, kind, matches, projects }) => ({ label, kind, matches, projects })),
    [
      { label: 'Database connection string', kind: 'credential', matches: 2, projects: ['alpha'] },
      { label: 'Signed access token (JWT)', kind: 'credential', matches: 1, projects: ['alpha'] },
      { label: 'GitHub token', kind: 'credential', matches: 1, projects: ['alpha'] },
      { label: 'CPF numbers', kind: 'personal', matches: 2, projects: ['alpha'] },
    ],
  );
});

test('reading continues where it stopped and survives compression, rewrites and removal', async (t) => {
  const { history, put, usage, home } = await fixture(t);
  const name = `.codex/sessions/rollout-a-${uuid(1)}.jsonl`;
  const [head, ...rest] = codexSession.split(/(?<=\n)/);
  // The last line is still being written.
  const path = await put(name, head + rest.slice(0, 4).join('') + rest[4].slice(0, 30));
  await history.read();
  assert.equal((await usage()).totals.responses, 1);
  assert.equal((await usage()).totals.tools, 0);
  await writeFile(path, codexSession);
  await history.read();
  assert.equal((await usage()).totals.responses, 1);
  assert.equal((await usage()).totals.tools, 1);
  const before = await usage();
  await history.read();
  assert.deepEqual(await usage(), before);

  if (typeof zlib.zstdCompress === 'function') {
    const { mtime } = await stat(path);
    const packed = await promisify(zlib.zstdCompress)(Buffer.from(codexSession));
    await rm(path);
    await utimes(await put(`${name}.zst`, packed), mtime, new Date(mtime.getTime() + 1000));
    await history.read();
    assert.deepEqual(await usage(), before);
    await rm(join(home, `${name}.zst`));
  } else await rm(path);
  // Agents remove old conversations. The numbers stay.
  await history.read();
  assert.deepEqual(await usage(), before);
});

test('nothing is read before consent, and turning it off can erase everything', async (t) => {
  const { history, put, usage, setEnabled, directory } = await fixture(t);
  await put(`.codex/sessions/rollout-a-${uuid(1)}.jsonl`, codexSession);
  setEnabled(false);
  await history.read();
  await assert.rejects(stat(join(directory, 'ai-history.sqlite')), { code: 'ENOENT' });
  assert.deepEqual((await history.status()).sources, []);
  assert.equal((await usage()).totals.responses, 0);
  setEnabled(true);
  await history.read();
  const status = await history.status();
  assert.equal(status.sources[0].agent, 'codex');
  assert.equal(status.failed, false);
  assert.equal((await usage()).totals.responses, 1);
  setEnabled(false);
  assert.equal((await usage()).totals.responses, 0);
  assert.deepEqual(await history.exposures(), []);
  await history.erase();
  await assert.rejects(stat(join(directory, 'ai-history.sqlite')), { code: 'ENOENT' });
});

test('only a recognizable project name is kept from a working folder', () => {
  const names: [string | undefined, string][] = [
    ['C:\\work\\alpha', 'alpha'],
    ['/home/me/code/beta/', 'beta'],
    ['C:\\work\\alpha\\.claude\\worktrees\\fix-login', 'alpha'],
    ['C:\\Users\\me\\.codex\\worktrees\\a1b2\\gamma', 'gamma'],
    ['C:\\Users\\me\\Documents\\Codex\\2026-12-20\\new-chat', ''],
    ['C:\\Users\\me', ''],
    ['/home/me', ''],
    ['\\\\?\\C:\\work\\alpha', 'alpha'],
    [undefined, ''],
  ];
  for (const [folder, name] of names) assert.equal(projectName(folder), name, folder);
});

test('a message from a schedule or another agent is not counted as a prompt of the person', async (t) => {
  const { history, put, usage } = await fixture(t);
  const turn = (minute: number, trigger: string) => ({
    timestamp: at(minute),
    type: 'event_msg',
    payload: { type: 'task_started', turn_attribution: { turn_trigger: trigger } },
  });
  const message = (minute: number, content: string) => ({
    timestamp: at(minute),
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: { type: 'UserMessage', content: [{ type: 'text', text: content }] },
    },
  });
  const [head] = codexSession.split('\n');
  await put(
    `.codex/sessions/rollout-a-${uuid(1)}.jsonl`,
    `${head}\n${lines(
      turn(1, 'composer'),
      message(1, 'first'),
      turn(2, 'automation_heartbeat_scheduled'),
      message(2, `scheduled ${typedSecret}`),
      message(3, 'the person adds this during the automatic turn'),
      turn(4, 'app_tool_send_message'),
      message(4, 'sent by another agent'),
      turn(5, 'a_trigger_that_does_not_exist_yet'),
      message(5, 'unknown triggers count'),
    )}`,
  );
  await history.read();
  assert.equal((await usage()).totals.prompts, 3);
  const [exposure] = await history.exposures();
  assert.deepEqual(exposure.origins, ['context']);
});

// Codex identifiers start with their time of creation. A higher number is a later one.
const ordered = (number: number) => `0199000${number}-0000-7000-8000-000000000000`;
const codexHeader = (id: string, extra: object = {}) => ({
  timestamp: at(0),
  type: 'session_meta',
  payload: {
    id,
    session_id: id,
    timestamp: at(0),
    cwd: 'C:\\work\\alpha',
    source: 'cli',
    ...extra,
  },
});
const codexTurn = (turn: string, call: string, total: number) => [
  { timestamp: at(1), type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
  { timestamp: at(1), type: 'turn_context', payload: { turn_id: turn, model: 'gpt-6-codex' } },
  {
    timestamp: at(1),
    type: 'event_msg',
    payload: { type: 'user_message', message: `use ${typedSecret}` },
  },
  {
    timestamp: at(2),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: codexTokens(total), last_token_usage: codexTokens(total) },
    },
  },
  {
    timestamp: at(3),
    type: 'response_item',
    payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: call },
  },
];

test('a child conversation and a fork count only their own part, in any order', async (t) => {
  const origin = ordered(1);
  const copy = [
    codexHeader(origin),
    ...codexTurn(ordered(2), 'c1', 100),
    ...codexTurn(ordered(3), 'c2', 200),
  ];
  const files = [
    lines(...copy),
    lines(
      codexHeader(ordered(5), {
        session_id: origin,
        forked_from_id: origin,
        source: { subagent: { thread_spawn: { depth: 1 } } },
      }),
      ...copy,
      ...codexTurn(ordered(6), 'c3', 300),
    ),
    lines(
      codexHeader(ordered(4), { forked_from_id: origin }),
      ...copy,
      ...codexTurn(ordered(7), 'c4', 400),
    ),
  ];
  const name = (index: number) => `.codex/sessions/rollout-${index}.jsonl`;
  const check = async ({ history, usage }: Awaited<ReturnType<typeof fixture>>) => {
    const { prompts, responses, tools, output } = (await usage()).totals;
    assert.deepEqual(
      { prompts, responses, tools, output },
      { prompts: 3, responses: 4, tools: 4, output: 200 },
    );
    const [fork] = await history.conversations([ordered(4)]);
    assert.deepEqual([fork.prompts, fork.responses, fork.tools], [1, 1, 1]);
    assert.equal((await history.exposures())[0].matches, 4);
  };
  for (const order of [
    [0, 1, 2],
    [2, 1, 0],
  ]) {
    const context = await fixture(t);
    // The newest file is read first.
    for (const [age, index] of order.entries()) {
      const time = new Date(today - age * 60_000);
      await utimes(await context.put(name(index), files[index]), time, time);
    }
    await context.history.read();
    await check(context);
  }
  // Passes that stop inside the copy.
  const context = await fixture(t);
  for (const length of [1, 4, 9, undefined]) {
    for (const [index, content] of files.entries())
      await context.put(
        name(index),
        content
          .split(/(?<=\n)/)
          .slice(0, length)
          .join(''),
      );
    await context.history.read();
  }
  await check(context);
});

const claudeResponse = (id: string, output: number) => ({
  type: 'assistant',
  sessionId: uuid(3),
  timestamp: at(6),
  message: {
    id,
    model: 'claude-opus-5-6',
    content: [],
    usage: { input_tokens: 10, cache_read_input_tokens: 800, output_tokens: output },
  },
});

test('a Claude response counts its largest usage once, across passes, files and rewrites', async (t) => {
  const { history, put, usage } = await fixture(t);
  const check = async (output: number) => {
    await history.read();
    const { totals } = await usage();
    assert.deepEqual(
      [totals.responses, totals.input, totals.cached, totals.output],
      [2, 20, 1600, output],
    );
  };
  const name = `.claude/projects/p/${uuid(3)}.jsonl`;
  const path = await put(
    name,
    lines(...[8, 8].map((output) => claudeResponse('msg_1', output)), claudeResponse('msg_2', 50)),
  );
  await check(58);
  await appendFile(path, lines(claudeResponse('msg_1', 310)));
  await check(360);
  await put(
    `.claude/projects/p/${uuid(4)}.jsonl`,
    lines(claudeResponse('msg_1', 8), claudeResponse('msg_1', 400)),
  );
  await check(450);
  // Shorter than before, so it is read again from the start.
  await put(name, lines(claudeResponse('msg_1', 310)));
  await check(450);
});

test('a file that cannot be read keeps its numbers and is tried again', async (t) => {
  const { home, directory, put } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const database = join(directory, 'ai-history.sqlite');
  const original = fs.createReadStream;
  const setReader = (reader: typeof fs.createReadStream) => {
    fs.createReadStream = reader;
    syncBuiltinESMExports();
  };
  t.after(() => setReader(original));
  // Yields everything except the last bytes and then fails.
  const failing = ((path: string, { start }: { start: number }) =>
    Readable.from(
      (async function* () {
        yield (await readFile(path)).subarray(start, -20);
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      })(),
    )) as unknown as typeof fs.createReadStream;
  const pass = async (options: { readsPacked?: boolean } = {}) => {
    await runHistoryPass({ home, database, key: Buffer.from('key'), ...options });
    const store = new AiHistoryStore(database, { readOnly: true });
    const responses = store.usage(0, 1e9).reduce((total, row) => total + row.responses, 0);
    const [{ problems }] = store.coverage();
    store.close();
    return { responses, problems };
  };
  const name = `.codex/sessions/rollout-a-${uuid(1)}.jsonl`;
  const path = await put(name, codexSession);
  setReader(failing);
  assert.deepEqual(await pass(), { responses: 0, problems: 1 });
  assert.deepEqual(await pass(), { responses: 0, problems: 1 });
  setReader(original);
  assert.deepEqual(await pass(), { responses: 1, problems: 0 });

  const [, , , , record] = codexSession.split('\n');
  await appendFile(path, `${record}\n${record}\n`);
  setReader(failing);
  assert.deepEqual(await pass(), { responses: 1, problems: 1 });
  setReader(original);
  assert.deepEqual(await pass(), { responses: 3, problems: 0 });

  // A Node version without this compression.
  await rm(path);
  await put(`${name}.zst`, 'compressed');
  assert.deepEqual(await pass({ readsPacked: false }), { responses: 3, problems: 1 });
  assert.deepEqual(await pass({ readsPacked: false }), { responses: 3, problems: 1 });
});

test('impossible numbers, dates and nesting do not break a report', async (t) => {
  const { history, put, usage, errors } = await fixture(t);
  const exposed = (timestamp: unknown, content: unknown) => ({
    type: 'user',
    uuid: String(timestamp),
    timestamp,
    message: { role: 'user', content },
  });
  const nested = `${'['.repeat(60_000)}"${typedSecret}"${']'.repeat(60_000)}`;
  await put(
    `.claude/projects/p/${uuid(3)}.jsonl`,
    lines(
      claudeResponse('msg_1', 1e17),
      exposed(1_766_000_000_000_000_000, typedSecret),
      exposed('2200-01-01T00:00:00.000Z', typedSecret),
      exposed(at(1), [{ type: 'tool_result', content: 'nested' }]),
      claudeResponse('msg_2', 40),
    ).replace('"nested"', nested),
  );
  await history.read();
  assert.deepEqual(errors, []);
  assert.equal((await history.status()).sources[0].problems, 0);
  const { totals } = await usage();
  assert.deepEqual([totals.prompts, totals.responses, totals.output], [0, 2, 40]);
  assert.deepEqual(await history.exposures(), []);
});

test('the earlier period is compared only when the files cover it', async (t) => {
  const range = usageRange('2026-12-20', 7, 'UTC');
  const row = (agent: HistoryAgent, slot: number, responses: number): UsageRow => ({
    ...noUsage(),
    ...{ agent, slot, responses, session: null, delegated: 0, model: '', project: '' },
  });
  const previous = (codexSince: number, claudeResponses: number) =>
    usageReport(
      [
        row('codex', range.previousSlot, 30),
        row('codex', range.firstSlot, 100),
        ...(claudeResponses ? [row('claude', range.firstSlot, claudeResponses)] : []),
      ],
      range,
      new Map([
        ['codex', codexSince],
        ['claude', range.firstSlot],
      ]),
    ).previous?.responses;
  assert.equal(previous(range.previousSlot, 0), 30);
  assert.equal(previous(range.previousSlot + 3 * 96, 0), undefined);
  // A new agent decides this only with at least 5% of the responses.
  assert.equal(previous(range.previousSlot, 4), 30);
  assert.equal(previous(range.previousSlot, 6), undefined);

  const { history, put, usage } = await fixture(t);
  await put(`.codex/sessions/rollout-a-${uuid(1)}.jsonl`, codexSession);
  await history.read();
  assert.equal((await usage()).previous, null);
  await put(
    `.codex/sessions/rollout-b-${uuid(2)}.jsonl`,
    codexSession.replaceAll(uuid(1), uuid(2)).replaceAll('2026-12-20', '2026-12-07'),
  );
  await history.read();
  assert.equal((await usage()).previous?.responses, 1);
});
