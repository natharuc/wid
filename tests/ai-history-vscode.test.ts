import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSession } from '../src/infrastructure/ai-history-vscode.js';
import {
  at,
  fileSecret,
  fill,
  fixture,
  lines,
  today,
  typedSecret,
  uuid,
  vsCodeSessions,
  vsCodeUser,
} from './ai-history-fixture.js';

type Fields = Record<string, unknown>;

const storage = (id: string) => `${vsCodeUser}/workspaceStorage/${id}`;

const request = (minute: number, extra: Fields = {}): Fields => ({
  requestId: `request_${minute}`,
  message: { text: `question ${minute}` },
  variableData: { variables: [] },
  response: [],
  timestamp: Date.parse(at(minute)),
  modelId: 'copilot/claude-opus-4.6',
  ...extra,
});
const tool = (id: string, extra: Fields = {}): Fields => ({
  kind: 'toolInvocationSerialized',
  toolCallId: id,
  toolId: 'copilot_readFile',
  isComplete: true,
  ...extra,
});
const result = (rounds: (string | Fields)[], metadata: Fields = {}): Fields => ({
  metadata: {
    toolCallRounds: rounds.map((round) =>
      typeof round === 'string' ? { id: round, response: 'Done', toolCalls: [] } : round,
    ),
    ...metadata,
  },
});
const session = (requests: unknown[], extra: Fields = {}): Fields => ({
  version: 3,
  creationDate: Date.parse(at(-5)),
  sessionId: uuid(1),
  requests,
  pendingRequests: [],
  ...extra,
});
const whole = (value: Fields) => ({ kind: 0, v: value });
const added = (requests: unknown[], length?: number) => ({
  kind: 2,
  k: ['requests'],
  v: requests,
  ...(length === undefined ? {} : { i: length }),
});
const changed = (index: number, field: string, v: unknown) => ({
  kind: 1,
  k: ['requests', index, field],
  v,
});

async function vsCode(t: Parameters<typeof fixture>[0]) {
  const context = await fixture(t);
  const { put, usage } = context;
  const numbers = async () => {
    const { totals, models, projects } = await usage();
    const { prompts, responses, tools, input, cached, output, conversations } = totals;
    // VS Code keeps the tokens of the last call of a request only, so none are counted.
    assert.deepEqual([input, cached, output], [0, 0, 0]);
    return {
      prompts,
      responses,
      tools,
      conversations,
      models: Object.fromEntries(models.map((model) => [model.name, model.responses])),
      projects: projects.map((project) => project.name),
    };
  };
  const openFolder = (id: string, opened: Fields) =>
    put(`${storage(id)}/workspace.json`, JSON.stringify(opened));
  return { ...context, numbers, openFolder };
}

test('a VS Code log counts each request, response and tool call once while it grows', async (t) => {
  const { directory, history, put, numbers, openFolder, usage, errors } = await vsCode(t);
  await openFolder('a1', { folder: 'file:///c%3A/work/my%20app' });
  const path = await put(
    `${storage('a1')}/chatSessions/${uuid(1)}.jsonl`,
    lines(
      whole(session([])),
      { kind: 1, k: ['customTitle'], v: 'private title' },
      added([request(1)]),
    ),
  );
  await history.read();
  const expected = { conversations: 1, projects: ['my app'] };
  assert.deepEqual(await numbers(), {
    ...expected,
    prompts: 1,
    responses: 0,
    tools: 0,
    models: { 'claude-opus-4.6': 0 },
  });

  await appendFile(
    path,
    lines(
      {
        kind: 2,
        k: ['requests', 0, 'response'],
        v: [{ value: 'Reading' }, tool('t1', { isComplete: false })],
      },
      // The end of the response again, now with the result of the call.
      { kind: 2, k: ['requests', 0, 'response'], v: [tool('t1'), tool('t2')], i: 1 },
      changed(0, 'result', result(['r1', 'r2'])),
      added([request(2)]),
      // The person changed the last message: it leaves the session, but it was sent.
      added([request(3, { modelId: 'copilot/gpt-6' })], 1),
      changed(1, 'result', result(['r3'])),
      { kind: 3, k: ['requests', 1, 'followups'] },
    ),
  );
  await history.read();
  const grown = {
    ...expected,
    prompts: 3,
    responses: 3,
    tools: 2,
    models: { 'claude-opus-4.6': 2, 'gpt-6': 1 },
  };
  assert.deepEqual(await numbers(), grown);

  // VS Code now and then writes the log again as one entry.
  const first = request(1, { response: [tool('t1'), tool('t2')], result: result(['r1', 'r2']) });
  const third = request(3, { modelId: 'copilot/gpt-6', result: result(['r3']) });
  await writeFile(path, lines(whole(session([first, third]))));
  await history.read();
  assert.deepEqual(await numbers(), grown);
  await appendFile(
    path,
    // A finished request that changes again is written whole.
    lines(added([request(4)]), {
      kind: 1,
      k: ['requests', 2],
      v: request(4, { response: [tool('t3')], result: result(['r4']) }),
    }),
  );
  await history.read();
  assert.deepEqual(await numbers(), {
    ...expected,
    prompts: 4,
    responses: 4,
    tools: 3,
    models: { 'claude-opus-4.6': 3, 'gpt-6': 1 },
  });
  assert.deepEqual(errors, []);
  assert.equal((await usage()).agents[0].label, 'GitHub Copilot in VS Code');
  assert.equal((await history.conversations([uuid(1)]))[0].prompts, 4);
  for (const suffix of ['', '-wal']) {
    const stored = await readFile(join(directory, `ai-history.sqlite${suffix}`), 'latin1').catch(
      () => '',
    );
    for (const text of ['private title', 'question', 'Reading', 'Done'])
      assert.equal(stored.includes(text), false, text);
  }
});

test('a VS Code session stays one conversation when its file is converted or copied', async (t) => {
  const { home, history, put, numbers, openFolder } = await vsCode(t);
  await openFolder('a1', { workspace: 'file:///home/me/team.code-workspace' });
  await openFolder('b2', { folder: 'file:///home/me/other' });
  const save = async (path: string, minute: number, content: string) =>
    utimes(await put(path, content), new Date(at(minute)), new Date(at(minute)));
  const answered = (minute: number) => request(minute, { result: result([`r${minute}`]) });
  const formatted = (...minutes: number[]) =>
    JSON.stringify(session(minutes.map(answered)), null, 2);
  const expected = (prompts: number) => ({
    prompts,
    responses: prompts,
    tools: 0,
    conversations: 1,
    models: { 'claude-opus-4.6': prompts },
    projects: ['team'],
  });

  // Older versions keep the session in one formatted file, which each change replaces.
  const older = `${storage('a1')}/chatSessions/${uuid(1)}.json`;
  await save(older, 10, formatted(1, 2));
  await history.read();
  assert.deepEqual(await numbers(), expected(2));
  await save(older, 20, formatted(1, 2, 3));
  await history.read();
  assert.deepEqual(await numbers(), expected(3));

  // A newer version writes a log, first next to the old file and then without it.
  const log = `${storage('a1')}/chatSessions/${uuid(1)}.jsonl`;
  await save(log, 30, lines(whole(session([1, 2, 3].map(answered))), added([answered(4)])));
  await history.read();
  assert.deepEqual(await numbers(), expected(4));
  await rm(join(home, older));
  await history.read();
  assert.deepEqual(await numbers(), expected(4));

  // Another folder in the same window: VS Code copies the session and continues in the copy.
  const copy = `${storage('b2')}/chatSessions/${uuid(1)}.jsonl`;
  await save(copy, 40, lines(whole(session([1, 2, 3, 4, 5].map(answered)))));
  await history.read();
  assert.deepEqual(await numbers(), expected(5));

  // A first read of all the copies gives the same.
  const again = await vsCode(t);
  await again.openFolder('a1', { workspace: 'file:///home/me/team.code-workspace' });
  await again.openFolder('b2', { folder: 'file:///home/me/other' });
  for (const [path, minute, minutes] of [
    [log, 30, [1, 2, 3, 4]],
    [copy, 40, [1, 2, 3, 4, 5]],
  ] as const) {
    const saved = await again.put(path, lines(whole(session(minutes.map(answered)))));
    await utimes(saved, new Date(at(minute)), new Date(at(minute)));
  }
  await again.history.read();
  assert.deepEqual(await again.numbers(), expected(5));
});

// Texts that look like the structure around them.
const difficult = [
  request(1, { message: { text: 'a "quoted" \\ path C:\\work\\ and ],[ or }{ é 日本 😀' } }),
  request(2, { message: { text: '{"kind":2,"k":["requests"],"v":["requests":[' }, response: [] }),
  request(3, { result: { requests: [{ requests: [1, [2, 3], {}, '\\\\'] }], empty: [] } }),
  null,
  request(4, { message: { text: '\\'.repeat(5) + '"' } }),
];

test('a session is split into its requests at any place in the file', async (t) => {
  const { put } = await fixture(t);
  const visited = async (location: string) => {
    const records: unknown[] = [];
    const { size } = await stat(location);
    const visit = (line: Buffer) => records.push(JSON.parse(line.toString('utf8')));
    let bytes = 0;
    await readSession({ location, size }, visit, (read) => (bytes += read));
    assert.equal(bytes, size);
    return records;
  };
  const separate = (requests: unknown[]) => requests.map((one) => added([one]));
  const block = 1024 * 1024;

  // The end of a read falls at many places inside the requests.
  const after = { responderUsername: 'x', pendingRequests: [{ requests: [1, 2] }] };
  const start = JSON.stringify({ filler: '' }).length;
  const length = JSON.stringify(difficult).length + 40;
  for (let shift = 0; shift < length; shift += 7) {
    const filler = 'x'.repeat(block - start - length + shift);
    const value = { filler, requests: difficult, ...after };
    assert.deepEqual(
      await visited(await put('one.json', JSON.stringify(value, null, shift % 2 ? 1 : 0))),
      [whole({ ...value, requests: [] }), ...separate(difficult)],
    );
  }

  // Lines of a log are split only when they are large.
  const filler = `${'\\"['.repeat(3 * block)}`;
  const large = request(5, { message: { text: filler } });
  const entries = [
    whole(session([...difficult, large])),
    added([large, ...difficult], 2),
    { kind: 1, k: ['requests'], v: [large] },
    { kind: 1, k: ['requests', 1], v: large },
    added([request(6)]),
  ];
  assert.deepEqual(await visited(await put('two.jsonl', lines(...entries))), [
    whole(session([])),
    ...separate([...difficult, large]),
    added([], 2),
    ...separate([large, ...difficult]),
    { kind: 1, k: ['requests'], v: [] },
    ...separate([large]),
    ...entries.slice(3),
  ]);
});

test('a large VS Code session counts the same as a small one', async (t) => {
  const { history, put, numbers, errors } = await vsCode(t);
  const text = '\\"requests\\":[{'.repeat(700_000);
  const requests = [1, 2, 3].map((minute) =>
    request(minute, {
      message: { text: minute === 2 ? text : 'short' },
      response: [tool(`t${minute}`)],
      result: result([`r${minute}`]),
    }),
  );
  await put(
    `${vsCodeSessions}/${uuid(1)}.jsonl`,
    lines(whole(session(requests)), changed(1, 'result', result(['r4']))),
  );
  await history.read();
  assert.deepEqual(errors, []);
  assert.deepEqual(await numbers(), {
    prompts: 3,
    responses: 4,
    tools: 3,
    conversations: 1,
    models: { 'claude-opus-4.6': 4 },
    projects: [''],
  });
});

test('damaged VS Code files give what can be read', async (t) => {
  const { history, put, numbers, errors } = await vsCode(t);
  const path = await put(
    `${vsCodeSessions}/${uuid(1)}.jsonl`,
    // Without its first entry, with a broken line, and with a last line that is still being written.
    `${lines(added([request(1)]))}{"kind":2,"k":["requests"],"v":[{"requestId":\n${lines(
      added([request(2, { timestamp: 'unknown' }), 'text', request(3)]),
      changed(3, 'result', result(['r3'])),
      changed(9, 'result', result(['r9'])),
      changed(1, 'result', result(['r2'])),
    )}{"kind":2,"k":["requests"],"v":[`,
  );
  await put(`${vsCodeSessions}/${uuid(2)}.json`, '{"requests": [');
  await put(`${vsCodeSessions}/${uuid(3)}.json`, '');
  await put(`${storage('c3')}/workspace.json`, 'not JSON');
  await put(
    `${storage('c3')}/chatSessions/${uuid(4)}.json`,
    JSON.stringify(session([request(4)], { sessionId: uuid(4) })),
  );
  await history.read();
  assert.deepEqual(errors, []);
  const expected = {
    prompts: 3,
    responses: 1,
    tools: 0,
    conversations: 2,
    models: { 'claude-opus-4.6': 1 },
    projects: [''],
  };
  assert.deepEqual(await numbers(), expected);
  assert.equal((await history.status()).sources[0].problems, 0);
  await appendFile(path, `${JSON.stringify(request(5))}]}\n`);
  await history.read();
  assert.deepEqual(await numbers(), { ...expected, prompts: 4 });
});

test('automatic requests, copies in a fork and unknown models are told apart', async (t) => {
  const { history, put, usage, numbers } = await vsCode(t);
  const created = Date.parse(at(30));
  await put(
    `${vsCodeSessions}/${uuid(1)}.jsonl`,
    lines(
      whole(
        session([
          request(1, { result: result(['r1']) }),
          // The end of a command, sent by VS Code itself.
          request(2, { isSystemInitiated: true, result: result(['r2']) }),
          request(3, {
            modelId: 'copilot/auto',
            response: [tool('t1')],
            result: result(['r3', { id: 'r4', modelId: 'gpt-6-mini' }], {
              resolvedModel: 'claude-sonnet-5-6',
            }),
          }),
          // Stopped before its first result.
          request(4, { modelId: undefined }),
        ]),
      ),
    ),
  );
  await put(
    `${vsCodeSessions}/${uuid(2)}.jsonl`,
    lines(
      whole(
        session(
          [
            request(1, {
              requestId: 'copy_1',
              timestamp: created,
              response: [tool('t9')],
              result: result(['r1']),
            }),
            request(2, { requestId: 'copy_2', timestamp: created + 1 }),
            request(40, { result: result(['r40']) }),
          ],
          { sessionId: uuid(2), creationDate: created },
        ),
      ),
      changed(0, 'response', [tool('t10')]),
    ),
  );
  await history.read();
  assert.deepEqual(await numbers(), {
    prompts: 4,
    responses: 5,
    tools: 1,
    conversations: 2,
    models: { 'claude-opus-4.6': 3, 'claude-sonnet-5-6': 1, 'gpt-6-mini': 1 },
    projects: [''],
  });
  const fork = (await usage()).conversations.find(({ session }) => session === uuid(2))!;
  assert.deepEqual([fork.prompts, fork.responses, fork.tools], [1, 1, 0]);
});

test('credentials in VS Code count once for each request and origin', async (t) => {
  const { directory, history, put } = await vsCode(t);
  const answerSecret = `${'gh'}p_${fill(37).slice(1)}`;
  const pastedSecret = `sk-${'ant'}-api03-${fill(94).slice(1)}AA`;
  const output = `KEY=${fileSecret}\nOK`;
  const command = { command: `push --token ${answerSecret}` };
  const requests = [
    request(1, {
      message: { text: `use ${typedSecret}` },
      variableData: { variables: [{ kind: 'paste', code: `token ${pastedSecret}` }] },
      response: [
        { value: `I run ${answerSecret}` },
        tool('t1', {
          toolSpecificData: {
            kind: 'terminal',
            commandLine: command,
            terminalCommandOutput: { text: output },
          },
        }),
        tool('t2', {
          resultDetails: {
            input: JSON.stringify(command),
            output: [{ type: 'embed', isText: true, value: output }],
          },
        }),
      ],
      result: result(
        [
          {
            id: 'r1',
            response: 'Done',
            thinking: { text: answerSecret },
            toolCalls: [{ name: 'run', arguments: JSON.stringify(command) }],
          },
        ],
        {
          renderedUserMessage: [{ text: `<prompt>use ${typedSecret} ${pastedSecret}</prompt>` }],
          toolCallResults: { call_1: { content: [{ value: output }] } },
        },
      ),
    }),
    // The message of an automatic request holds the output of a command.
    request(2, { isSystemInitiated: true, message: { text: output } }),
  ];
  const path = await put(
    `${storage('a1')}/chatSessions/${uuid(1)}.jsonl`,
    lines(whole(session([])), added(requests)),
  );
  const found = async () =>
    (await history.exposures())
      .map(({ label, origins, matches }) => ({ label, origins, matches }))
      .sort((a, b) => a.label.localeCompare(b.label) || b.matches - a.matches);
  const expected = [
    { label: 'Anthropic key', origins: ['context'], matches: 2 },
    { label: 'Anthropic key', origins: ['typed'], matches: 1 },
    { label: 'GitHub token', origins: ['typed'], matches: 1 },
    { label: 'GitHub token', origins: ['answer'], matches: 1 },
  ];
  await history.read();
  const sorted = (rows: typeof expected) => rows.map((row) => JSON.stringify(row)).sort();
  assert.deepEqual(sorted(await found()), sorted(expected));
  // Read again from the start, the counts stay.
  await writeFile(path, lines(whole(session(requests))));
  await history.read();
  assert.deepEqual(sorted(await found()), sorted(expected));
  for (const suffix of ['', '-wal']) {
    const stored = await readFile(join(directory, `ai-history.sqlite${suffix}`), 'latin1').catch(
      () => '',
    );
    for (const secret of [typedSecret, fileSecret, answerSecret, pastedSecret])
      assert.equal(stored.includes(secret), false);
  }
  assert.equal((await history.usage(1, 'UTC', today)).totals.prompts, 1);
});

test('a password typed once in VS Code counts once, also when passes come in between', async (t) => {
  const { history, put, usage, errors } = await vsCode(t);
  const typed = (minute: number, extra: Fields = {}) =>
    request(minute, { message: { text: `use ${typedSecret}` }, ...extra });
  const answered = result(['r1'], {
    renderedUserMessage: [{ text: `<prompt>use ${typedSecret}</prompt>` }],
  });
  const path = await put(
    `${vsCodeSessions}/${uuid(1)}.jsonl`,
    lines(whole(session([])), added([typed(1)])),
  );
  const found = async () => {
    await history.read();
    return (await history.exposures()).map(({ origins, matches }) => ({ origins, matches }));
  };
  const once = [{ origins: ['typed'], matches: 1 }];
  assert.deepEqual(await found(), once);
  for (const entry of [
    // What the model received, which repeats the prompt.
    changed(0, 'result', answered),
    // The same request, written whole again in each of the known ways.
    { kind: 1, k: ['requests', 0], v: typed(1, { result: answered }) },
    added([typed(1, { result: answered })], 0),
    added([request(2), typed(1, { result: answered })], 0),
    whole(session([typed(1, { result: answered }), request(2)])),
  ]) {
    await appendFile(path, lines(entry));
    assert.deepEqual(await found(), once, JSON.stringify(entry).slice(0, 60));
  }
  // The person sends the same password in another request, which takes the place of the first one.
  await appendFile(path, lines(added([typed(3)], 0), changed(0, 'result', answered)));
  assert.deepEqual(await found(), [{ origins: ['typed'], matches: 2 }]);
  assert.equal((await usage()).totals.prompts, 3);
  assert.deepEqual(errors, []);
});
