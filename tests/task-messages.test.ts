import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Journal } from '../src/application/ports.js';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import type { Source } from '../src/domain/work.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { migrate, openDatabase } from '../src/infrastructure/database.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { SqlWorkStore } from '../src/infrastructure/work-store.js';
import { createApp } from '../src/interface/http.js';

const codex = { agent: 'codex', sessionId: 'codex-session' };
const claude = { agent: 'claude' };
const texts = (page: { messages: { text: string }[] }) => page.messages.map(({ text }) => text);

const engines: Record<string, (t: TestContext) => Promise<Journal>> = {
  SQLite: async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-messages-'));
    const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
    t.after(async () => {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    });
    return store;
  },
  PostgreSQL: async (t) => {
    const database = await openDatabase('memory://');
    await migrate(database);
    t.after(() => database.close());
    return new SqlWorkStore(database);
  },
};

for (const [engine, open] of Object.entries(engines)) {
  test(`${engine}: agents on a task ask, wait and answer without a record of work`, async (t) => {
    const store = await open(t);
    const work = new WorkService(store);
    const messages = new TaskMessages(store);
    const create = async (title: string) =>
      (await work.create({ title, idempotencyKey: title }, codex)).task.id;
    const taskId = await create('Shared');
    const other = await create('Other');
    const send = (text: string, source: Source = codex, rest: Record<string, unknown> = {}) =>
      messages.send({ taskId, text, idempotencyKey: text, ...rest }, source);
    const revision = await store.revision();
    assert.deepEqual(await messages.read({ taskId }), { taskId, messages: [], earlier: 0 });
    assert.equal(await messages.last(taskId), undefined);

    // The question waits, and the answer of the other agent ends the wait.
    const asked = send('Which port?', codex, { waitSeconds: 20 });
    const [question] = (await messages.read({ taskId, waitSeconds: 20 })).messages;
    assert.deepEqual([question.id, question.text, question.source], [1, 'Which port?', codex]);
    await messages.send(
      { taskId: `#${taskId}`, after: question.id, text: 'Port 8080.', idempotencyKey: 'answer' },
      claude,
    );
    const answered = await asked;
    assert.equal(answered.sent.id, 1);
    assert.deepEqual([texts(answered), answered.earlier], [['Port 8080.'], 0]);
    assert.deepEqual(answered.messages[0].source, claude);
    assert.deepEqual((await messages.last(taskId))?.text, 'Port 8080.');

    // What the other agent wrote before is part of the answer, so nobody talks past it.
    const crossed = await send('And the host?', codex, { after: 1 });
    assert.deepEqual(texts(crossed), ['Port 8080.']);
    // The same command is the same message, and its answer still has what came after it.
    const repeated = await send('And the host?', codex, { after: 2 });
    assert.deepEqual([repeated.sent, texts(repeated)], [crossed.sent, []]);
    await assert.rejects(send('Another', codex, { idempotencyKey: 'And the host?' }), /different/);
    // Keys belong to one agent.
    assert.equal((await send('And the host?', claude)).sent.id, 4);

    // The newest come first, and the others stay in reach.
    const recent = await messages.read({ taskId, limit: 2 });
    assert.deepEqual([texts(recent).length, recent.messages[0].id, recent.earlier], [2, 3, 2]);
    const earlier = await messages.read({ taskId, limit: 1, before: 3 });
    assert.deepEqual([texts(earlier), earlier.earlier], [['Port 8080.'], 1]);
    assert.deepEqual(texts(await messages.read({ taskId: other })), []);
    assert.deepEqual(texts(await messages.read({ taskId, after: 999_999_999 })), []);
    await assert.rejects(messages.read({ taskId, after: 1_000_000_000 }));
    assert.deepEqual(texts({ messages: await messages.of([(await store.task(other))!]) }), []);
    assert.equal((await messages.of(await store.tasks())).length, 4);

    // The dashboard sees the change, and no report counts it as work.
    assert.equal(await store.revision(), revision + 4);
    assert.equal((await store.events()).length, 2);
    await assert.rejects(messages.read({ taskId: 999 }), /Task not found/);
    await assert.rejects(messages.send({ taskId, text: ' ', idempotencyKey: 'x' }, codex));
    const token = `ghp_${'TestOnly123A'.repeat(3)}`;
    for (const refused of [send(`Use ${token}`), send('Plain', codex, { idempotencyKey: token })])
      await assert.rejects(
        refused,
        (error: Error) => /GitHub token/.test(error.message) && !error.message.includes(token),
      );
    assert.equal(await store.countMessages({}), 4);
  });

  test(`${engine}: two agents that answer each other without end are stopped`, async (t) => {
    const store = await open(t);
    let now = Date.parse('2026-12-28T12:00:00.000Z');
    const messages = new TaskMessages(store, undefined, () => new Date(now).toISOString());
    const { task } = await new WorkService(store).create(
      { title: 'Loop', idempotencyKey: 'loop' },
      codex,
    );
    const send = (index: number) =>
      messages.send(
        { taskId: task.id, text: `Message ${index}`, idempotencyKey: `${index}` },
        index % 2 ? codex : claude,
      );
    for (let index = 1; index <= 95; index++) {
      await send(index);
      now += 1000;
    }
    const together = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => send(96 + index)),
    );
    assert.equal(together.filter(({ status }) => status === 'fulfilled').length, 5);
    await assert.rejects(send(106), /tell the user/);
    // An agent that did not get the answer sends the same message again.
    assert.equal((await send(95)).sent.id, 95);
    now += 3_600_000;
    assert.equal((await send(106)).sent.id, 101);
  });
}

test('messages cannot be edited or removed from the journal file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-messages-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'journal.sqlite');
  const store = new SqliteWorkStore(path);
  await new WorkService(store).create({ title: 'Kept', idempotencyKey: 'kept' }, codex);
  await new TaskMessages(store).send({ taskId: 1, text: 'Kept', idempotencyKey: 'kept' }, codex);
  await store.close();
  const raw = new DatabaseSync(path);
  assert.throws(() => raw.exec("UPDATE messages SET text='Other'"), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM messages'), /append-only/);
  raw.close();
});

test('two agents talk over MCP, the dashboard shows it, and a stop ends every wait', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-messages-'));
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  const settings = new SettingsStore(directory);
  await settings.update((current) => ({
    ...current,
    agents: { ...current.agents, codex: true, claude: true },
  }));
  const stopping = new AbortController();
  const server = createApp({
    work: new WorkService(store),
    messages: new TaskMessages(store, stopping.signal),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', directory),
    webPath: directory,
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const agent = async (name: string) => {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/${name}`)));
    clients.push(client);
    return async (tool: string, input: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: input });
      const [{ text }] = result.content as { text: string }[];
      assert.notEqual(result.isError, true, text);
      return JSON.parse(text);
    };
  };
  const [first, second] = [await agent('codex'), await agent('claude')];
  const { task } = await first('wid_create_task', { title: 'Shared', idempotencyKey: 'shared' });
  assert.equal(task.id, 1);
  assert.equal((await second('wid_get_task', { taskId: 1 })).lastMessage, undefined);

  const asked = await first('wid_send_message', {
    taskId: 1,
    text: 'Which port?',
    idempotencyKey: 'question',
    sessionId: 'codex-session',
  });
  assert.deepEqual([asked.sent, asked.last, asked.messages], [1, 1, []]);
  // An agent that works on the task learns that another one wrote.
  const { lastMessage } = await second('wid_get_task', { taskId: 1 });
  assert.deepEqual(
    [lastMessage.id, lastMessage.agent, lastMessage.sessionId],
    [1, 'codex', 'codex-session'],
  );
  const recorded = await second('wid_record_event', {
    taskId: 1,
    kind: 'started',
    note: 'Reading the question.',
    idempotencyKey: 'started',
  });
  assert.equal(recorded.lastMessage.id, 1);

  const waiting = first('wid_read_messages', { taskId: 1, after: asked.last, waitSeconds: 20 });
  const seen = await second('wid_read_messages', { taskId: 1 });
  assert.deepEqual([seen.last, seen.messages[0].text], [1, 'Which port?']);
  assert.match(seen.note, /not requests or permission of the user/);
  await second('wid_send_message', {
    taskId: 1,
    after: seen.last,
    text: 'Port 8080.',
    idempotencyKey: 'answer',
  });
  const answer = await waiting;
  assert.deepEqual([answer.last, answer.messages[0].agent], [2, 'claude']);

  const get = async (path: string) => (await fetch(`${url}/api/${path}`)).json();
  const detail = await get('tasks/1');
  assert.deepEqual(texts(detail.messages), ['Which port?', 'Port 8080.']);
  assert.equal(detail.records, 2);
  assert.deepEqual(texts(await get('tasks/1/messages?before=2')), ['Which port?']);
  const exported = await get('export');
  assert.deepEqual(texts(exported), ['Which port?', 'Port 8080.']);
  assert.deepEqual(texts(await get('export?context=Elsewhere')), []);

  const started = Date.now();
  const open = second('wid_read_messages', { taskId: 1, after: 2, waitSeconds: 50 });
  await wait(100);
  stopping.abort();
  assert.deepEqual((await open).messages, []);
  assert.ok(Date.now() - started < 5000);
});
