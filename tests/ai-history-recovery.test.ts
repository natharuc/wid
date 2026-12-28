import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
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
import { conversationId } from '../src/domain/conversation-id.js';
import { localDay } from '../src/domain/time.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { AiHistory } from '../src/infrastructure/ai-history.js';
import { migrate, openDatabase } from '../src/infrastructure/database.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { SqlWorkStore } from '../src/infrastructure/work-store.js';
import { createApp } from '../src/interface/http.js';
import { typedSecret } from './ai-history-fixture.js';

const timezone = 'America/Sao_Paulo';
const now = new Date().toISOString();
const today = localDay(now, timezone);
const uuid = (value: number) => `abcdef00-0000-4000-8000-${String(value).padStart(12, '0')}`;
const consent = { enabled: true, consent: true };
const journalKey = 'k'.repeat(43);

// A pass asks for the key before it touches the store, so a key that waits holds the pass back.
function heldKey() {
  let release = () => {};
  const key = new Promise<string>((done) => {
    release = () => done(journalKey);
  });
  return { key, release };
}

// A synthetic computer with conversation files, on which WID can start more than once.
async function computer(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'wid-recovery-'));
  const [home, data] = [join(root, 'home'), join(root, 'data')];
  const conversations = join(home, '.codex', 'sessions');
  const database = join(data, 'ai-history.sqlite');
  await Promise.all([conversations, data].map((path) => mkdir(path, { recursive: true })));
  const running = new Set<() => Promise<void>>();
  t.after(async () => {
    for (const stop of running) await stop();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const fileOf = (session: string) => join(conversations, `rollout-${session}.jsonl`);
  return {
    data,
    database,
    fileOf,
    converse: (session: string, text = 'Synthetic request.') =>
      writeFile(
        fileOf(session),
        [
          { type: 'session_meta', payload: { id: session, session_id: session, cwd: '/w/alpha' } },
          {
            type: 'event_msg',
            payload: {
              type: 'item_completed',
              item: { type: 'UserMessage', content: [{ type: 'text', text }] },
            },
          },
          {
            type: 'token_usage_record',
            payload: { model: 'gpt-test', usage: { input_tokens: 90, output_tokens: 10 } },
          },
        ]
          .map((record) => `${JSON.stringify({ timestamp: now, ...record })}\n`)
          .join(''),
      ),
    async start({ key = Promise.resolve(journalKey), release = () => {} } = {}) {
      const store = new SqliteWorkStore(join(data, 'journal.sqlite'));
      const work = new WorkService(store);
      const settings = new SettingsStore(data);
      const errors: { errcode?: number }[] = [];
      const history = new AiHistory({
        directory: data,
        home,
        enabled: async () => (await settings.read()).aiHistory,
        journalKey: () => key,
        onError: (error) => errors.push(error as { errcode?: number }),
      });
      const app = createApp({
        work,
        messages: new TaskMessages(store),
        settings,
        agents: new AgentManager(settings, '/wid/cli.js', home),
        webPath: root,
        aiHistory: history,
      });
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      await settings.update((current) => ({
        ...current,
        timezone,
        agents: { ...current.agents, codex: true },
      }));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const client = new Client({ name: 'wid-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/codex`)));
      const stop = async () => {
        running.delete(stop);
        release();
        await client.close();
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        await history.close();
        await store.close();
      };
      running.add(stop);
      const get = async (path: string) => {
        const response = await fetch(`${url}/api/${path}`);
        const text = await response.text();
        assert.equal(response.status, 200, `${path}: ${text}`);
        return JSON.parse(text);
      };
      return {
        work,
        history,
        errors,
        stop,
        get,
        tool: async (name: string, input: Record<string, unknown> = {}) => {
          const result = await client.callTool({ name, arguments: input });
          const [{ text }] = result.content as { text: string }[];
          assert.notEqual(result.isError, true, text);
          return JSON.parse(text);
        },
        change: async (body: unknown) => {
          const response = await fetch(`${url}/api/usage/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' },
            body: JSON.stringify(body),
          });
          const text = await response.text();
          assert.equal(response.status, 200, text);
          return JSON.parse(text);
        },
      };
    },
  };
}
type Service = Awaited<ReturnType<Awaited<ReturnType<typeof computer>>['start']>>;
const sessions = (conversations: { session: string }[]) =>
  conversations.map(({ session }) => session).sort();

// Reads the store as another program does.
function stored(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare('SELECT count(*) AS files, (SELECT count(*) FROM reading) AS unfinished FROM files')
      .get() as { files: number; unfinished: number };
  } finally {
    database.close();
  }
}

test('turning reading off ends the pass at once, and a later pass goes on from there', async (t) => {
  const { database, converse, start } = await computer(t);
  const total = 300;
  await Promise.all(Array.from({ length: total }, (_, index) => converse(uuid(index))));
  const { history, errors, get, change } = await start();
  await change(consent);
  for (let tries = 0; !(await history.status()).progress?.files; tries++) {
    assert.ok(tries < 5_000, 'The pass did not start.');
    await wait(2);
  }

  const { enabled, reading, progress, lastReadAt, failed } = await change({ enabled: false });
  assert.deepEqual(
    { enabled, reading, progress, lastReadAt, failed },
    { enabled: false, reading: false, progress: null, lastReadAt: null, failed: false },
  );
  const { files, unfinished } = stored(database);
  assert.ok(files > 0 && files < total, `${files} of ${total} files were stored`);
  assert.equal(unfinished, 0);
  await wait(300);
  assert.equal(stored(database).files, files);
  assert.deepEqual(errors, []);

  await change(consent);
  await history.read();
  const { status, totals } = await get('usage?days=7');
  assert.deepEqual(
    [totals.conversations, totals.prompts, totals.output, status.sources[0].problems],
    [total, total, total * 10, 0],
  );
});

test('a pass that is still being prepared reads nothing after reading was turned off', async (t) => {
  const { data, converse, start } = await computer(t);
  await converse(uuid(1));
  const held = heldKey();
  const { history, errors, get, change } = await start(held);
  await change(consent);
  const off = change({ enabled: false });
  // The pass can go on only now, while it is being ended.
  await wait(50);
  held.release();
  assert.equal((await off).reading, false);
  assert.equal(
    (await readdir(data)).some((name) => name.startsWith('ai-history')),
    false,
  );
  assert.deepEqual(errors, []);
  await change(consent);
  await history.read();
  const { status, totals } = await get('usage?days=7');
  assert.deepEqual([status.lastReadAt === null, totals.prompts], [false, 1]);
  // What the agents write from now on is missing, so the next first pass has to say so.
  assert.equal((await change({ enabled: false })).lastReadAt, null);
});

test('turning reading off forgets that the last reading failed', async (t) => {
  const { start } = await computer(t);
  const key = Promise.reject<string>(new Error('Synthetic failure.'));
  key.catch(() => undefined);
  const { history, change } = await start({ key });
  for (const erase of [false, true]) {
    await change(consent);
    await history.read();
    assert.equal((await history.status()).failed, true);
    assert.equal((await change({ enabled: false, erase })).failed, false);
  }
});

const pageSize = 4096;
// Overwrites the pages of these tables, or all pages but the first one.
async function damage(path: string, table?: string) {
  const database = new DatabaseSync(path);
  const pages = table
    ? database.prepare('SELECT rootpage FROM sqlite_schema WHERE tbl_name = ?').all(table)
    : undefined;
  database.close();
  const file = await open(path, 'r+');
  const count = (await file.stat()).size / pageSize;
  for (let page = 2; page <= count; page++)
    if (!pages || pages.some(({ rootpage }) => rootpage === page))
      await file.write(Buffer.alloc(pageSize, 0xa5), 0, pageSize, (page - 1) * pageSize);
  await file.close();
}

test('a damaged store never stops the journal, and the next pass replaces it', async (t) => {
  const { data, database, converse, start } = await computer(t);
  await converse(uuid(1), `use ${typedSecret}`);
  await converse(uuid(2));
  const sound = await start();
  const { task } = await sound.work.create(
    { title: 'Recorded', context: 'Synthetic QA', idempotencyKey: 'damage' },
    { agent: 'codex', sessionId: `codex:${uuid(1)}` },
  );
  await sound.work.record(
    { taskId: task.id, kind: 'started', note: 'Started.', idempotencyKey: 'damage-started' },
    { agent: 'codex' },
  );
  const read = async ({ get, tool }: Service) => {
    const day = await get(`day/${today}`);
    const report = await tool('wid_report_day', { day: today });
    // What the journal has is the same in every state.
    assert.deepEqual(
      [...day.taskDetails, ...report.work, ...(await get('overview?days=2')).open].map(
        ({ title }: { title: string }) => title,
      ),
      Array(3).fill(task.title),
    );
    const { status, totals } = await get('usage?days=7');
    const { exposures } = await get('exposures');
    return {
      day: { ...day.withoutRecord, conversations: sessions(day.withoutRecord.conversations) },
      overview: (await get('overview?days=1')).withoutRecord,
      tool: report.conversationsWithoutRecord,
      use: (await tool('wid_report_usage')).reading,
      status: { failed: status.failed, complete: status.lastReadAt !== null },
      prompts: totals.prompts,
      task: sessions((await get(`tasks/${task.id}`)).conversations),
      findings: exposures.map(({ state }: { state: string }) => state),
    };
  };
  await sound.change(consent);
  await sound.history.read();
  const [{ key }] = (await sound.get('exposures')).exposures;
  await sound.history.review({ keys: [key], state: 'resolved' });
  const before = await read(sound);
  assert.deepEqual(before.day, { state: 'complete', conversations: [uuid(2)] });
  assert.deepEqual(before.task, [uuid(1)]);
  assert.deepEqual(before.findings, ['resolved']);
  await sound.stop();

  const garbage = () => writeFile(database, 'This is not a database. '.repeat(400));
  for (const [name, spoil] of Object.entries({
    'another file': garbage,
    'all pages': () => damage(database),
    // The conversations can be read, and only the tasks that their files name cannot.
    'one table': () => damage(database, 'links'),
  })) {
    await spoil();
    const held = heldKey();
    const wid = await start(held);
    const broken = await read(wid);
    const unknown = 'Unknown. The last reading of the conversation files failed. WID tries again';
    assert.equal(broken.tool.note.startsWith(unknown), true, name);
    assert.deepEqual(
      { ...broken, tool: Object.keys(broken.tool) },
      {
        day: { state: 'failed', conversations: [] },
        overview: { state: 'failed', days: {} },
        tool: ['note'],
        use: 'failed',
        status: { failed: true, complete: false },
        prompts: 0,
        task: [],
        findings: [],
      },
      name,
    );
    // It is reported once, however many requests come before the next pass.
    assert.equal(wid.errors.length, 1, name);
    held.release();
    await wid.history.read();
    assert.deepEqual(await read(wid), before, name);
    assert.equal(wid.errors.length, 1, name);
    await wid.stop();
  }

  // Without any request, the pass meets the damage itself.
  await garbage();
  const quiet = await start();
  await quiet.history.read();
  assert.deepEqual(
    quiet.errors.map(({ errcode }) => errcode),
    [26],
  );
  assert.deepEqual(await read(quiet), before);
  await quiet.stop();

  // Everything can be deleted, also while the store is damaged and a pass is about to replace it.
  await garbage();
  const held = heldKey();
  const last = await start(held);
  assert.equal((await read(last)).day.state, 'failed');
  const off = last.change({ enabled: false, erase: true });
  held.release();
  await off;
  assert.deepEqual(
    (await readdir(data)).filter((name) => name.startsWith('ai-history')),
    [],
  );
  assert.equal((await read(last)).day.state, 'off');
});

test('a store that another program locks is kept and used again', async (t) => {
  const { database, fileOf, converse, start } = await computer(t);
  await converse(uuid(1));
  const first = await start();
  await first.change(consent);
  await first.history.read();
  await first.stop();
  // Agents delete old files, so only the store still has this conversation.
  await rm(fileOf(uuid(1)));

  const { history, errors, get, tool } = await start();
  const other = new DatabaseSync(database);
  other.exec(
    'PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; PRAGMA application_id = 1; COMMIT;',
  );
  try {
    const { status, totals } = await get('usage?days=7');
    assert.deepEqual([status.failed, status.lastReadAt, totals.prompts], [true, null, 0]);
    assert.equal((await tool('wid_report_usage')).reading, 'failed');
    assert.deepEqual(
      errors.map(({ errcode }) => errcode),
      [5],
    );
  } finally {
    other.close();
  }
  await history.read();
  const { status, totals } = await get('usage?days=7');
  assert.deepEqual([status.failed, totals.prompts], [false, 1]);
});

// How agents record the ID of their conversation.
const forms: ((id: string) => string)[] = [
  (id) => id,
  (id) => `${id}:review`,
  (id) => `local_${id}`,
  (id) => `local_${id}:review`,
  (id) => `codex:${id}`,
  (id) => `claude-${id}`,
  (id) => `claude_code/${id}`,
  (id) => id.toUpperCase(),
  (id) => `CODEX:${id.toUpperCase()}`,
];

test('the task and the day find a conversation by every form of its ID', async (t) => {
  const { converse, start } = await computer(t);
  const { work, history, get, tool, change } = await start();
  const tasks = new Map<string, { id: number; title: string }>();
  const recorded = forms.map((form, index) => [uuid(index), form(uuid(index))]);
  // A person can start a conversation with an ID in upper case.
  recorded.push([uuid(80).toUpperCase(), `claude-${uuid(80)}`]);
  for (const [session, sessionId] of recorded) {
    await converse(session);
    const { task } = await work.create(
      { title: `Recorded as ${sessionId}`, context: 'Synthetic QA', idempotencyKey: sessionId },
      { agent: 'codex', sessionId },
    );
    tasks.set(session, { id: task.id, title: task.title });
  }
  const unrecorded = uuid(90);
  await converse(unrecorded);
  await change(consent);
  await history.read();

  for (const [session, { id, title }] of tasks)
    assert.deepEqual(sessions((await get(`tasks/${id}`)).conversations), [session], title);
  assert.deepEqual(sessions((await get(`day/${today}`)).withoutRecord.conversations), [unrecorded]);
  assert.equal((await tool('wid_report_day', { day: today })).conversationsWithoutRecord.total, 1);
  for (const item of (await get('usage?days=7')).conversations)
    assert.deepEqual(item.tasks, tasks.has(item.session) ? [tasks.get(item.session)] : []);
});

test('both journals find the tasks of a conversation in the same way', async (t) => {
  const postgres = await openDatabase('memory://');
  await migrate(postgres);
  const directory = await mkdtemp(join(tmpdir(), 'wid-names-'));
  const sqlite = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  t.after(async () => {
    await postgres.close();
    await sqlite.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const store of [sqlite, new SqlWorkStore(postgres)] satisfies Journal[]) {
    const work = new WorkService(store);
    const record = async (sessionId: string) =>
      (
        await work.create(
          { title: sessionId, context: 'Synthetic QA', idempotencyKey: sessionId },
          { agent: 'codex', sessionId },
        )
      ).task.id;
    const expected = await Promise.all(forms.map((form) => record(form(uuid(1)))));
    const other = await record(`codex:${uuid(2)}`);
    // OpenCode tells its conversations apart by case.
    const [upper, lower] = [await record('opencode:ses_01AbC'), await record('ses_01abc:part')];
    const wanted = [uuid(1), uuid(2), uuid(3), 'ses_01AbC', 'ses_01abc'];
    const found = new Map(
      [...(await work.sessionTasks(wanted))].map(([session, tasks]) => [
        session,
        tasks.map(({ id }) => id).sort(),
      ]),
    );
    assert.deepEqual(
      found,
      new Map([
        [uuid(1), expected.sort()],
        [uuid(2), [other]],
        ['ses_01AbC', [upper]],
        ['ses_01abc', [lower]],
      ]),
    );
    assert.equal((await work.sessionTasks([])).size, 0);
  }
});

test('the ID of a conversation is found inside what an agent recorded', () => {
  for (const form of forms) assert.equal(conversationId(form(uuid(1))), uuid(1));
  assert.equal(conversationId('opencode/ses_01AbC:part'), 'ses_01AbC');
  // An ID of another kind keeps its own form.
  assert.equal(conversationId('local_Session-One:part'), 'Session-One');
  assert.equal(conversationId('session-one'), 'session-one');
});
