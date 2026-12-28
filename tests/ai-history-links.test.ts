import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises, { appendFile, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import type { HistoryAgent } from '../src/domain/ai-history.js';
import type { Task } from '../src/domain/work.js';
import { runHistoryPass } from '../src/infrastructure/ai-history-pass.js';
import { AiHistoryStore } from '../src/infrastructure/ai-history-store.js';
import {
  at,
  codexHeader,
  fixture,
  lines,
  ordered,
  today,
  typedSecret,
  uuid,
  vsCodeSessions,
} from './ai-history-fixture.js';

type Fields = Record<string, unknown>;

const task = (digit: number) => `${String(digit).repeat(8)}-2222-4222-8222-222222222222`;

interface Call {
  minute: number;
  tool: string;
  input: Fields;
  // Without a result, the call never ended.
  result?: unknown;
  failed?: boolean;
}
const recorded = (minute: number, digit: number, extra: Partial<Call> = {}): Call => ({
  minute,
  tool: 'wid_record_event',
  input: { taskId: task(digit), kind: 'work_recorded' },
  result: { event: { id: task(9), taskId: task(digit) } },
  ...extra,
});
const created = (minute: number, result: unknown): Call => ({
  minute,
  tool: 'wid_create_task',
  input: { title: 'private title' },
  result,
});
const calls: Call[] = [
  recorded(1, 1),
  recorded(2, 2, { failed: true, result: 'The task was not found.' }),
  created(3, { task: { id: task(3) }, event: { id: task(9) } }),
  // The result of older versions.
  created(4, { id: task(4) }),
  recorded(5, 5, { tool: 'wid_get_task' }),
  recorded(6, 6, { result: undefined }),
  recorded(7, 7, { input: { taskId: 'the login task' } }),
  recorded(8, 1, { tool: 'wid_estimate_day' }),
];
// The newest first.
const linked = [task(1), task(4), task(3)];
const written = (result: unknown) =>
  typeof result === 'string' ? result : JSON.stringify(result, null, 2);

const codexItem = (minute: number, item: Fields) => ({
  timestamp: at(minute),
  type: 'event_msg',
  payload: { type: 'item_completed', item },
});
const codexCall = ({ minute, tool, input, result, failed }: Call) =>
  codexItem(minute, {
    type: 'McpToolCall',
    id: `call_${minute}`,
    server: 'wid',
    tool,
    arguments: input,
    status: failed ? 'failed' : 'completed',
    result: { content: [{ type: 'text', text: written(result) }] },
  });

const files = {
  codex: (session: string, made: Call[]): [string, string] => [
    `.codex/sessions/rollout-a-${session}.jsonl`,
    lines(
      { timestamp: at(0), type: 'session_meta', payload: { id: session, session_id: session } },
      codexItem(0, { type: 'UserMessage', content: [] }),
      ...made.filter((call) => call.result !== undefined).map(codexCall),
    ),
  ],
  claude: (session: string, made: Call[]): [string, string] => [
    `.claude/projects/p/${session}.jsonl`,
    lines(
      {
        type: 'user',
        uuid: `prompt ${session}`,
        sessionId: session,
        timestamp: at(0),
        message: { role: 'user', content: 'hello' },
      },
      ...made.flatMap(({ minute, tool, input, result, failed }) => [
        {
          type: 'assistant',
          sessionId: session,
          timestamp: at(minute),
          message: {
            id: `msg_${minute}`,
            model: 'claude-opus-5-6',
            content: [
              { type: 'tool_use', id: `toolu_${minute}`, name: `mcp__wid__${tool}`, input },
            ],
          },
        },
        ...(result === undefined
          ? []
          : [
              {
                type: 'user',
                uuid: `result ${minute}`,
                sessionId: session,
                timestamp: at(minute),
                message: {
                  role: 'user',
                  content: [
                    {
                      type: 'tool_result',
                      tool_use_id: `toolu_${minute}`,
                      content: [{ type: 'text', text: written(result) }],
                      ...(failed ? { is_error: true } : {}),
                    },
                  ],
                },
              },
            ]),
      ]),
    ),
  ],
  copilot: (session: string, made: Call[]): [string, string] => [
    `.copilot/session-state/${session}/events.jsonl`,
    lines(
      { type: 'session.start', data: { sessionId: session }, timestamp: at(0) },
      { type: 'user.message', data: { content: 'hello' }, timestamp: at(0) },
      ...made.flatMap(({ minute, tool, input, result, failed }) => [
        {
          type: 'tool.execution_start',
          data: {
            toolCallId: `call_${minute}`,
            toolName: `wid-${tool}`,
            mcpServerName: 'wid',
            mcpToolName: tool,
            arguments: input,
          },
          timestamp: at(minute),
        },
        ...(result === undefined
          ? []
          : [
              {
                type: 'tool.execution_complete',
                data: {
                  toolCallId: `call_${minute}`,
                  success: !failed,
                  result: { content: written(result) },
                },
                timestamp: at(minute),
              },
            ]),
      ]),
    ),
  ],
  vscode: (session: string, made: Call[]): [string, string] => [
    `${vsCodeSessions}/${session}.jsonl`,
    lines({
      kind: 0,
      v: {
        creationDate: Date.parse(at(-5)),
        requests: [
          {
            requestId: `request ${session}`,
            timestamp: Date.parse(at(0)),
            message: { text: 'hello' },
            response: made.map(({ minute, tool, input, result, failed }) => ({
              kind: 'toolInvocationSerialized',
              toolCallId: `call ${session} ${minute}`,
              toolId: `mcp_wid_${tool}`,
              startedAt: Date.parse(at(minute)),
              isComplete: result !== undefined,
              ...(result === undefined
                ? {}
                : {
                    resultDetails: {
                      input: JSON.stringify(input, null, 2),
                      output: [{ type: 'embed', isText: true, value: written(result) }],
                      isError: failed ?? false,
                    },
                  }),
            })),
          },
        ],
      },
    }),
  ],
};

async function openCode(home: string, session: string, made: Call[]) {
  const folder = join(home, '.local/share/opencode');
  await mkdir(folder, { recursive: true });
  const database = new DatabaseSync(join(folder, 'opencode.db'));
  database.exec(`
    CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, data TEXT);`);
  database
    .prepare('INSERT INTO session VALUES (?, NULL, NULL, ?, ?)')
    .run(session, today, Date.parse(at(9)));
  const message = database.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const part = database.prepare('INSERT INTO part VALUES (?, ?, ?)');
  message.run('m0', session, today, JSON.stringify({ role: 'user', time: { created: today } }));
  for (const { minute, tool, input, result, failed } of made) {
    const time = { created: Date.parse(at(minute)) };
    message.run(
      `m${minute}`,
      session,
      time.created,
      JSON.stringify({ role: 'assistant', modelID: 'gemini-3', time }),
    );
    const state = failed
      ? { status: 'error', input, error: written(result) }
      : result === undefined
        ? { status: 'running', input }
        : { status: 'completed', input, output: written(result) };
    part.run(
      `p${minute}`,
      `m${minute}`,
      JSON.stringify({ type: 'tool', tool: `wid_${tool}`, state }),
    );
  }
  database.close();
}

test('each agent links a conversation to the tasks on which it recorded something', async (t) => {
  const { home, directory, history, put, setEnabled, errors } = await fixture(t);
  const sessions: Record<HistoryAgent, string> = {
    codex: uuid(1),
    claude: uuid(2),
    copilot: uuid(3),
    vscode: uuid(4),
    opencode: 'ses_1',
  };
  for (const agent of ['codex', 'claude', 'copilot', 'vscode'] as const)
    await put(...files[agent](sessions[agent], calls));
  await openCode(home, sessions.opencode, calls);
  await history.read();
  assert.deepEqual(errors, []);

  const all = Object.values(sessions);
  assert.deepEqual(
    Object.fromEntries(await history.linkedTasks([...all, 'unknown'])),
    Object.fromEntries(all.map((session) => [session, linked])),
  );
  assert.equal((await history.linkedTasks([])).size, 0);
  const found = async (sessionIds: string[], guid?: string) =>
    (await history.conversations(sessionIds, guid ? { id: 900, guid } : undefined))
      .map(({ session }) => session)
      .sort();
  assert.deepEqual(await found([], task(4)), [...all].sort());
  // A conversation that is named and linked is still one.
  assert.deepEqual(await found([uuid(1)], task(1)), [...all].sort());
  assert.deepEqual(
    (await history.conversations([uuid(1)], { id: 900, guid: task(1) })).map(
      ({ prompts }) => prompts,
    ),
    [1, 1, 1, 1, 1],
  );
  // A failed call, a call that only reads and a call without a result link nothing.
  for (const digit of [2, 5, 6, 7, 9]) assert.deepEqual(await found([], task(digit)), []);
  assert.deepEqual(await found([uuid(1)], task(2)), [uuid(1)]);
  assert.deepEqual(await found([]), []);

  const stored = async () =>
    (
      await Promise.all(
        ['', '-wal'].map((suffix) =>
          readFile(join(directory, `ai-history.sqlite${suffix}`), 'latin1').catch(() => ''),
        ),
      )
    ).join('');
  assert.equal((await stored()).includes('private title'), false);
  assert.equal((await stored()).includes(task(1)), true);

  setEnabled(false);
  assert.equal((await history.linkedTasks(all)).size, 0);
  assert.deepEqual(await found([uuid(1)], task(1)), []);
  assert.deepEqual(await history.dayConversations('2026-12-20', 'UTC'), []);
  await history.erase();
  assert.equal(await stored(), '');
  setEnabled(true);
  assert.equal((await history.linkedTasks(all)).size, 0);
  await history.read();
  assert.equal((await history.linkedTasks(all)).size, 5);
});

test('a link needs the result of its call, also when that comes later', async (t) => {
  const { history, put } = await fixture(t);
  for (const agent of ['claude', 'copilot'] as const) {
    const session = uuid(agent === 'claude' ? 2 : 3);
    const [path, content] = files[agent](session, [
      recorded(1, 1),
      created(2, { task: { id: task(3) } }),
    ]);
    const records = content.split(/(?<=\n)/);
    // Each pass finds one more record.
    const seen: number[] = [];
    for (let length = 1; length <= records.length; length++) {
      await put(path, records.slice(0, length).join(''));
      await history.read();
      seen.push((await history.linkedTasks([session])).get(session)?.length ?? 0);
    }
    assert.deepEqual(seen.slice(-4), [0, 1, 1, 2], agent);
  }
});

test('a fork is linked only to the tasks of its own turns', async (t) => {
  const { history, put } = await fixture(t);
  const turn = (minute: number, digit: number) => [
    {
      timestamp: at(minute),
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: ordered(digit) },
    },
    codexItem(minute, { type: 'UserMessage', content: [] }),
    codexCall(recorded(minute, digit)),
  ];
  const origin = [codexHeader(ordered(1)), ...turn(1, 2)];
  await put('.codex/sessions/rollout-a.jsonl', lines(...origin));
  await put(
    '.codex/sessions/rollout-b.jsonl',
    lines(codexHeader(ordered(4), { forked_from_id: ordered(1) }), ...origin, ...turn(5, 5)),
  );
  await history.read();
  assert.deepEqual(Object.fromEntries(await history.linkedTasks([ordered(1), ordered(4)])), {
    [ordered(1)]: [task(2)],
    [ordered(4)]: [task(5)],
  });
});

// A prompt, a response that records something on a task, and the result of that call.
const claudeTurn = (session: string, minute: number, digit: number, content = 'hello') => {
  const record = (id: string, message: Fields): Fields => ({
    type: message.role,
    uuid: `${id} ${minute}`,
    sessionId: session,
    timestamp: at(minute),
    message,
  });
  const id = `toolu_${minute}`;
  const call = { type: 'tool_use', id, name: 'mcp__wid__wid_record_event' };
  return [
    record('prompt', { role: 'user', content }),
    record('answer', {
      role: 'assistant',
      id: `msg_${minute}`,
      model: 'claude-opus-5-6',
      content: [{ ...call, input: { taskId: task(digit) } }],
    }),
    record('result', {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: '{}' }],
    }),
  ];
};

test('a fork of a Claude conversation counts and links only its own turns', async (t) => {
  const [origin, fork] = [uuid(2), uuid(3)];
  const original = [
    ...claudeTurn(origin, 1, 1, `use ${typedSecret}`),
    ...claudeTurn(origin, 2, 2, `use ${typedSecret}`),
  ];
  const [asked, ...recording] = claudeTurn(fork, 8, 5);
  const marked = (record: Fields): Fields => ({
    ...record,
    forkedFrom: { sessionId: origin, messageUuid: record.uuid },
  });
  const copies: Record<string, (record: Fields) => Fields> = {
    // The SDK gives each copy another identifier, and the last one the time of the fork.
    sdk: (record) => ({
      ...marked(record),
      uuid: `copy of ${record.uuid}`,
      timestamp: new Date(Date.now() + 60_000).toISOString(),
    }),
    branch: marked,
    // Some versions of Claude Code did not mark the copies.
    unmarked: (record) => record,
  };
  for (const [kind, copy] of Object.entries(copies))
    for (const readBefore of [true, false]) {
      const label = `${kind}, origin read before: ${readBefore}`;
      const { history, put, usage, errors } = await fixture(t);
      const save = async (session: string, minute: number, records: Fields[]) => {
        const time = new Date(at(minute));
        await utimes(
          await put(`.claude/projects/p/${session}.jsonl`, lines(...records)),
          time,
          time,
        );
      };
      await save(origin, 3, original);
      if (readBefore) {
        await history.read();
        const [{ key }] = await history.exposures();
        await history.review({ keys: [key], state: 'resolved' });
      }
      const copied = original.map((record) => ({ ...copy(record), sessionId: fork }));
      const check = async (minute: number, records: Fields[], calls: number, links: string[]) => {
        await save(fork, minute, records);
        await history.read();
        const { prompts, responses, tools } = (await usage()).totals;
        assert.deepEqual([prompts, responses, tools], [3, 2 + calls, 2 + calls], label);
        const counted = await history.conversations([origin, fork]);
        assert.deepEqual(
          Object.fromEntries(counted.map((one) => [one.session, one.prompts])),
          { [origin]: 2, [fork]: 1 },
          label,
        );
        const linked = await history.linkedTasks([origin, fork]);
        assert.deepEqual(linked.get(origin), [task(2), task(1)], label);
        assert.deepEqual(linked.get(fork) ?? [], links, label);
      };
      // A fork without a record of its own is not linked.
      await check(9, [...copied, asked], 0, []);
      await check(10, [...copied, asked, ...recording], 1, [task(5)]);
      // Shorter than before, so the file is read again from the start.
      await check(11, [...copied.slice(1), asked, ...recording], 1, [task(5)]);
      if (kind !== 'unmarked') {
        const [exposure] = await history.exposures();
        assert.deepEqual(
          [exposure.matches, exposure.state],
          [2, readBefore ? 'resolved' : 'open'],
          label,
        );
      }
      assert.deepEqual(errors, []);
    }
});

test('the conversation that started first keeps the records that it shares', async (t) => {
  const { history, put } = await fixture(t);
  const file = (session: string) => `.claude/projects/p/${session}.jsonl`;
  const shared = claudeTurn(uuid(2), 1, 1);
  const path = await put(file(uuid(2)), lines(...shared));
  await setTimeout(30);
  await put(file(uuid(3)), lines(...shared.map((record) => ({ ...record, sessionId: uuid(3) }))));
  await setTimeout(30);
  // It goes on after the copy, so it is also the file that changed last.
  await appendFile(path, lines(...claudeTurn(uuid(2), 2, 2)));
  await history.read();
  const [first] = await history.conversations([uuid(2)]);
  assert.deepEqual([first.prompts, first.responses, first.tools], [2, 2, 2]);
  assert.deepEqual(await history.conversations([uuid(3)]), []);
  assert.deepEqual(Object.fromEntries(await history.linkedTasks([uuid(2), uuid(3)])), {
    [uuid(2)]: [task(2), task(1)],
  });
});

test('a call may have any identifier, also a name that every object has', async (t) => {
  const { history, put, errors } = await fixture(t);
  for (const agent of ['claude', 'copilot'] as const) {
    const session = uuid(agent === 'claude' ? 2 : 3);
    const [path, content] = files[agent](session, [recorded(1, 1), recorded(2, 2)]);
    const records = content.trim().split('\n');
    const id = agent === 'claude' ? 'toolu_1' : 'call_1';
    const results = ['constructor', '__proto__', 'toString', 'valueOf'].map((name) =>
      records.at(-3)!.replaceAll(id, name),
    );
    // The first two calls are open when the unknown results come. The last one has such a name.
    const last = files[agent](session, [recorded(4, 4)])[1].replaceAll(
      id.replace('1', '4'),
      'constructor',
    );
    await put(
      path,
      [...records.slice(0, -3), records.at(-2), ...results, records.at(-3), last].join('\n'),
    );
    await history.read();
    assert.deepEqual(errors, []);
    assert.deepEqual(
      (await history.linkedTasks([session])).get(session),
      [task(4), task(1)],
      agent,
    );
  }
});

test('Codex conversations of the older form are linked and count every prompt', async (t) => {
  const { history, put } = await fixture(t);
  const prompt = (minute: number) => ({
    timestamp: at(minute),
    type: 'event_msg',
    payload: { type: 'user_message', message: 'hello' },
  });
  const answer = (value: unknown = {}) => ({ content: [{ type: 'text', text: written(value) }] });
  const ended = ({ minute, tool, input }: Call, result: Fields) => ({
    timestamp: at(minute),
    type: 'event_msg',
    payload: {
      type: 'mcp_tool_call_end',
      call_id: `call_${minute}`,
      invocation: { server: 'wid', tool, arguments: input },
      result,
    },
  });
  const turn = (minute: number, digit: number) => [
    {
      timestamp: at(minute),
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: ordered(digit) },
    },
    prompt(minute),
    ended(recorded(minute, digit), { Ok: answer() }),
  ];
  const origin = [codexHeader(ordered(1)), ...turn(1, 2)];
  await put(
    '.codex/sessions/rollout-a.jsonl',
    lines(
      ...origin,
      ended(recorded(2, 3), { Ok: { ...answer('The task was not found.'), isError: true } }),
      ended(recorded(3, 4), { Err: 'timeout' }),
      ended(recorded(4, 5, { tool: 'wid_get_task' }), { Ok: answer() }),
      ended(created(5, undefined), {
        Ok: { ...answer({ task: { id: task(6) } }), isError: false },
      }),
      // This form also has items, but not for messages.
      codexItem(6, { type: 'Plan', text: 'the plan' }),
      prompt(7),
    ),
  );
  await put(
    '.codex/sessions/rollout-b.jsonl',
    lines(codexHeader(ordered(4), { forked_from_id: ordered(1) }), ...origin, ...turn(8, 7)),
  );
  // The newer form can repeat a message in the older one.
  await put(
    '.codex/sessions/rollout-c.jsonl',
    lines(codexHeader(ordered(8)), codexItem(1, { type: 'UserMessage', content: [] }), prompt(1)),
  );
  await history.read();
  const all = [ordered(1), ordered(4), ordered(8)];
  assert.deepEqual(Object.fromEntries(await history.linkedTasks(all)), {
    [ordered(1)]: [task(6), task(2)],
    [ordered(4)]: [task(7)],
  });
  assert.deepEqual(
    Object.fromEntries((await history.conversations(all)).map((one) => [one.session, one.prompts])),
    { [ordered(1)]: 2, [ordered(4)]: 1, [ordered(8)]: 1 },
  );
});

test('a call that WID refused links nothing, also when OpenCode calls it completed', async (t) => {
  const { home, history } = await fixture(t);
  await openCode(home, 'ses_1', [
    recorded(1, 1),
    recorded(2, 2, { result: 'The task was not found.' }),
    recorded(3, 3, { result: [{ code: 'invalid_type', path: ['taskId'], message: 'Required' }] }),
    recorded(4, 4, { result: '' }),
    created(5, 'The title is required.'),
    created(6, { task: { id: task(6) } }),
  ]);
  await history.read();
  assert.deepEqual((await history.linkedTasks(['ses_1'])).get('ses_1'), [task(6), task(1)]);
});

test('links follow the content of a file and end with its numbers', async (t) => {
  const { home, directory, put } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const database = join(directory, 'ai-history.sqlite');
  const pass = async (now = today) => {
    await runHistoryPass({ home, database, key: Buffer.from('key'), now });
    const store = new AiHistoryStore(database, { readOnly: true });
    const links = store.links([uuid(1), uuid(2), uuid(4)]).length;
    const prompts = store.usage(0, 1e9).reduce((total, row) => total + row.prompts, 0);
    store.close();
    return { links, prompts };
  };
  const agents = [
    ['codex', uuid(1)],
    ['claude', uuid(2)],
    ['vscode', uuid(4)],
  ] as const;
  const paths: string[] = [];
  for (const [agent, session] of agents)
    paths.push(await put(...files[agent](session, [recorded(1, 1), recorded(2, 2)])));
  assert.deepEqual(await pass(), { links: 6, prompts: 3 });
  // Shorter than before, so each file is read again from the start.
  for (const [agent, session] of agents) await put(...files[agent](session, [recorded(2, 2)]));
  assert.deepEqual(await pass(), { links: 3, prompts: 3 });
  // Agents remove old conversations. What is known about them stays until the retention ends.
  for (const path of paths) await rm(path);
  assert.deepEqual(await pass(), { links: 3, prompts: 3 });
  assert.deepEqual(await pass(today + 399 * 86_400_000), { links: 3, prompts: 3 });
  assert.deepEqual(await pass(today + 401 * 86_400_000), { links: 0, prompts: 0 });
  // The same for a file that is still there.
  await put(...files.codex(uuid(1), [recorded(1, 1)]));
  assert.deepEqual(await pass(), { links: 1, prompts: 1 });
  assert.deepEqual(await pass(today + 401 * 86_400_000), { links: 0, prompts: 0 });
});

test('a day shows the conversations in which a person wrote, with that day only', async (t) => {
  const { history, put } = await fixture(t);
  const prompt = (session: string, id: string, timestamp: string) => ({
    type: 'user',
    uuid: id,
    sessionId: session,
    timestamp,
    message: { role: 'user', content: 'hello' },
  });
  const response = (session: string, id: string, timestamp: string) => ({
    type: 'assistant',
    sessionId: session,
    timestamp,
    message: { id, model: 'claude-opus-5-6', content: [], usage: { output_tokens: 10 } },
  });
  await put(
    `.claude/projects/p/${uuid(1)}.jsonl`,
    lines(
      // 23:30 on the 19th in Sao Paulo.
      prompt(uuid(1), 'u1', '2026-12-20T02:30:00.000Z'),
      response(uuid(1), 'a1', '2026-12-20T02:31:00.000Z'),
      response(uuid(1), 'a2', '2026-12-20T03:05:00.000Z'),
      prompt(uuid(1), 'u2', '2026-12-20T12:00:00.000Z'),
    ),
  );
  // It only finished its work on the 20th.
  await put(
    `.claude/projects/p/${uuid(2)}.jsonl`,
    lines(
      prompt(uuid(2), 'u3', '2026-12-19T12:00:00.000Z'),
      response(uuid(2), 'a3', '2026-12-20T14:00:00.000Z'),
    ),
  );
  await history.read();
  const day = async (value: string, timezone: string) =>
    Object.fromEntries(
      (await history.dayConversations(value, timezone)).map(
        ({ session, prompts, responses, output }) => [session, [prompts, responses, output]],
      ),
    );
  const zone = 'America/Sao_Paulo';
  assert.deepEqual(await day('2026-12-19', zone), { [uuid(1)]: [1, 1, 10], [uuid(2)]: [1, 0, 0] });
  assert.deepEqual(await day('2026-12-20', zone), { [uuid(1)]: [1, 1, 10] });
  assert.deepEqual(await day('2026-12-20', 'UTC'), { [uuid(1)]: [2, 2, 20] });
  assert.deepEqual(await day('2026-12-21', zone), {});
});

test('the store of an earlier version shows nothing and is read again from the files', async (t) => {
  const { directory, history, put, usage, errors } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const earlier = new DatabaseSync(join(directory, 'ai-history.sqlite'));
  earlier.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE files (id INTEGER PRIMARY KEY, agent TEXT, name TEXT, packed INTEGER, size INTEGER,
      modified REAL, position INTEGER, session TEXT, delegated INTEGER, state TEXT, problem TEXT);
    CREATE TABLE usage (file INTEGER REFERENCES files (id) ON DELETE CASCADE, slot INTEGER,
      model TEXT, project TEXT, prompts INTEGER, responses INTEGER, tools INTEGER, input INTEGER,
      cached INTEGER, output INTEGER);
    CREATE TABLE responses (hash INTEGER PRIMARY KEY, file INTEGER);
    CREATE TABLE exposures (file INTEGER, rule TEXT, origin TEXT, fingerprint TEXT, project TEXT,
      matches INTEGER, first_at INTEGER, last_at INTEGER);
    INSERT INTO files VALUES (1, 'codex', 'gone.jsonl', 0, 1, 1, 1, '${uuid(8)}', 0, '{}', NULL);
    INSERT INTO usage VALUES (1, ${Math.floor(today / 900_000)}, 'old', '', 70, 70, 70, 0, 0, 0);
    PRAGMA user_version = 2;`);
  earlier.close();
  await put(...files.codex(uuid(1), calls));

  assert.equal((await usage()).totals.prompts, 0);
  assert.deepEqual((await history.status()).sources, []);
  assert.deepEqual(await history.conversations([uuid(8)], { id: 900, guid: task(1) }), []);
  assert.equal((await history.linkedTasks([uuid(8)])).size, 0);
  assert.deepEqual(await history.exposures(), []);
  await history.read();
  assert.deepEqual(errors, []);
  assert.equal((await usage()).totals.prompts, 1);
  assert.deepEqual(await history.conversations([uuid(8)]), []);
  assert.deepEqual((await history.linkedTasks([uuid(1)])).get(uuid(1)), linked);
});

test('a read that fails once keeps the earlier numbers and never counts twice', async (t) => {
  const { home, directory, put } = await fixture(t);
  await mkdir(directory, { recursive: true });
  const database = join(directory, 'ai-history.sqlite');
  const originals = { stream: fs.createReadStream, open: fsPromises.open };
  const restore = () => {
    fs.createReadStream = originals.stream;
    fsPromises.open = originals.open;
    syncBuiltinESMExports();
  };
  t.after(async () => restore());
  // Both ways of reading a file give all but its last bytes and then fail.
  const failure = () => Object.assign(new Error('read failed'), { code: 'EIO' });
  const breakReads = () => {
    fs.createReadStream = ((path: string, { start }: { start: number }) =>
      Readable.from(
        (async function* () {
          yield (await readFile(path)).subarray(start, -20);
          throw failure();
        })(),
      )) as unknown as typeof fs.createReadStream;
    fsPromises.open = (async (path: string, flags: string) => {
      const file = await originals.open(path, flags);
      const { size } = await file.stat();
      const read = file.read.bind(file) as (
        target: Buffer,
        offset: number,
        length: number,
        position: number,
      ) => Promise<{ bytesRead: number }>;
      return Object.assign(file, {
        read: async (target: Buffer, offset: number, length: number, position: number) => {
          // One byte alone is the check of the place where the last read ended.
          if (length > 1 && position + length > size - 20) throw failure();
          return read(target, offset, length, position);
        },
      });
    }) as unknown as typeof fsPromises.open;
    syncBuiltinESMExports();
  };
  const read = () => runHistoryPass({ home, database, key: Buffer.from('key'), now: today });
  const pass = async () => {
    await read();
    const store = new AiHistoryStore(database, { readOnly: true });
    const rows = store.usage(0, 1e9);
    const total = (name: 'prompts' | 'responses' | 'tools') =>
      rows.reduce((sum, row) => sum + row[name], 0);
    const numbers = {
      prompts: total('prompts'),
      responses: total('responses'),
      tools: total('tools'),
      matches: store.exposures().reduce((sum, row) => sum + row.matches, 0),
      links: store.links([uuid(4)]).length,
      problems: store.coverage()[0].problems,
    };
    store.close();
    return numbers;
  };
  const request = (minute: number) => ({
    requestId: `request_${minute}`,
    timestamp: Date.parse(at(minute)),
    message: { text: `use ${typedSecret}` },
    response: [
      {
        kind: 'toolInvocationSerialized',
        toolCallId: `call_${minute}`,
        toolId: 'mcp_wid_wid_record_event',
        isComplete: true,
        resultDetails: { input: { taskId: task(minute) }, output: [{ value: '{}' }] },
      },
    ],
    result: { metadata: { toolCallRounds: [{ id: `round_${minute}` }] } },
  });
  const counted = (requests: number, problems = 0) => ({
    prompts: requests,
    responses: requests,
    tools: requests,
    matches: requests,
    links: requests,
    problems,
  });

  const [log] = files.vscode(uuid(4), []);
  const first = { kind: 0, v: { creationDate: Date.parse(at(-5)), requests: [request(1)] } };
  const add = (minute: number) => ({ kind: 2, k: ['requests'], v: [request(minute)] });
  const path = await put(log, lines(first, add(2)));
  breakReads();
  assert.deepEqual(await pass(), counted(0, 1));
  assert.deepEqual(await pass(), counted(0, 1));
  restore();
  assert.deepEqual(await pass(), counted(2));
  assert.deepEqual(await read(), { files: 0, bytes: 0 });
  assert.deepEqual(await pass(), counted(2));

  await appendFile(path, lines(add(3), add(4)));
  breakReads();
  assert.deepEqual(await pass(), counted(2, 1));
  restore();
  assert.deepEqual(await pass(), counted(4));

  // The older format is always read from the start.
  const formatted = path.replace(/l$/, '');
  await rm(path);
  const content = (...minutes: number[]) =>
    JSON.stringify({ ...first.v, requests: minutes.map(request) }, null, 2);
  await writeFile(formatted, content(1, 2, 3, 4, 5));
  breakReads();
  assert.deepEqual(await pass(), counted(4, 1));
  restore();
  assert.deepEqual(await pass(), counted(5));
  assert.deepEqual(await read(), { files: 0, bytes: 0 });
  assert.deepEqual(await pass(), counted(5));
});
