import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recordReaders } from '../src/infrastructure/ai-history-formats.js';
import { runHistoryPass } from '../src/infrastructure/ai-history-pass.js';
import { AiHistoryStore } from '../src/infrastructure/ai-history-store.js';
import { at, fixture, lines, today, uuid } from './ai-history-fixture.js';

const day = 86_400_000;

// Reads in this process and not in a thread, so a test can change what happens during a read.
async function direct(t: Parameters<typeof fixture>[0]) {
  const context = await fixture(t);
  await mkdir(context.directory, { recursive: true });
  const database = join(context.directory, 'ai-history.sqlite');
  const withStore = <T>(action: (store: AiHistoryStore) => T) => {
    const store = new AiHistoryStore(database);
    try {
      return action(store);
    } finally {
      store.close();
    }
  };
  // Returns the prompts of each conversation and the number of files with a problem.
  const pass = async (now = today) => {
    await runHistoryPass({ home: context.home, database, key: Buffer.from('key'), now });
    return withStore((store) => {
      const prompts: Record<string, number> = {};
      for (const row of store.usage(0, 1e9))
        prompts[row.session!] = (prompts[row.session!] ?? 0) + row.prompts;
      const problems = store.coverage().reduce((total, source) => total + source.problems, 0);
      return { prompts, problems };
    });
  };
  return { ...context, database, withStore, pass };
}

const prompt = (session: string, minute: number, content = 'hello') =>
  lines(
    { type: 'session.start', data: { sessionId: session }, timestamp: at(0) },
    { type: 'user.message', data: { content }, timestamp: at(minute) },
  );
const file = (session: string) => `.copilot/session-state/${session}/events.jsonl`;

test('a file whose reads never end is left out for some time, and the others are read', async (t) => {
  const { put, pass, withStore } = await direct(t);
  const [broken, healthy] = [uuid(1), uuid(2)];
  let prompts = 1;
  const paths = [
    await put(file(broken), prompt(broken, 1)),
    await put(file(healthy), prompt(healthy, 1)),
  ];
  const grow = async () => {
    prompts++;
    await appendFile(paths[0], prompt(broken, prompts));
    await appendFile(paths[1], prompt(healthy, prompts));
  };
  const counted = (problems: number, ofBroken = prompts) => ({
    prompts: { [broken]: ofBroken, [healthy]: prompts },
    problems,
  });
  assert.deepEqual(await pass(), counted(0));
  const name = withStore(
    (store) => store.files().find(({ state }) => state.session === broken)!.name,
  );
  // What remains of a run that ended during the read.
  const interrupt = (times: number, now = today) =>
    withStore((store) => {
      for (let time = 0; time < times; time++) store.startReading({ agent: 'copilot', name }, now);
    });

  // Turning the computer off during a read also does this once.
  await grow();
  interrupt(1);
  assert.deepEqual(await pass(), counted(0));
  // A read that ended comes between these two.
  await grow();
  interrupt(1);
  assert.deepEqual(await pass(), counted(0));

  await grow();
  interrupt(2);
  assert.deepEqual(await pass(), counted(1, 3));
  // A conversation in use changes before every pass, which must not end the wait.
  await grow();
  assert.deepEqual(await pass(today + day - 1), counted(1, 3));
  assert.deepEqual(await pass(today + day), counted(0));

  // The wait doubles with each further read that does not end.
  await grow();
  interrupt(4);
  assert.deepEqual(await pass(today + 4 * day - 1), counted(1, 5));
  assert.deepEqual(await pass(today + 4 * day), counted(0));

  // A read that was stopped on purpose is not counted, and a wrong clock does not make it longer.
  await grow();
  interrupt(1);
  withStore((store) => store.forgetReading());
  interrupt(1);
  assert.deepEqual(await pass(), counted(0));
  await grow();
  interrupt(2, today + 300 * day);
  assert.deepEqual(await pass(), counted(0));
  const notes = () => withStore((store) => store.unfinishedReads().length);
  assert.equal(notes(), 0);
  // The note about a file that is gone ends with everything else that is known about it.
  interrupt(2);
  await rm(paths[0]);
  await pass(today + 399 * day);
  assert.equal(notes(), 1);
  await pass(today + 401 * day);
  assert.equal(notes(), 0);
});

test('a file that breaks its reader keeps no other file from being read', async (t) => {
  const { put, pass } = await direct(t);
  const original = recordReaders.copilot;
  t.after(async () => {
    recordReaders.copilot = original;
  });
  const sessions = [1, 2, 3, 4, 5].map(uuid);
  for (const [index, session] of sessions.entries())
    await put(file(session), prompt(session, 1, index % 2 ? 'break here' : 'hello'));
  const counted = (...digits: number[]) =>
    Object.fromEntries(digits.map((digit) => [uuid(digit), 1]));
  for (const error of [
    new Error('No reader expects this.'),
    // What Node gives for a value that SQLite cannot store.
    Object.assign(new TypeError('Provided value cannot be bound.'), {
      code: 'ERR_INVALID_ARG_TYPE',
    }),
  ]) {
    recordReaders.copilot = () => {
      const read = original();
      return (line, state, sink) => {
        read(line, state, sink);
        if (line.includes('break here')) throw error;
      };
    };
    assert.deepEqual(await pass(), { prompts: counted(1, 3, 5), problems: 2 });
  }
  recordReaders.copilot = original;
  assert.deepEqual(await pass(), { prompts: counted(1, 2, 3, 4, 5), problems: 0 });
});

test('trouble with the store itself ends the pass and leaves nothing half counted', async (t) => {
  const { put, pass, database, withStore } = await direct(t);
  const change = (sql: string) => {
    const store = new DatabaseSync(database);
    store.exec(sql);
    store.close();
  };
  await put(file(uuid(1)), prompt(uuid(1), 1));
  assert.deepEqual(await pass(), { prompts: { [uuid(1)]: 1 }, problems: 0 });
  await put(file(uuid(1)), prompt(uuid(1), 1) + prompt(uuid(1), 2));
  // A trigger stands for any error of SQLite, such as a full disk.
  change(`CREATE TRIGGER stop BEFORE UPDATE OF state ON files
          BEGIN SELECT RAISE(ABORT, 'no more room'); END;`);
  await assert.rejects(pass(), { code: 'ERR_SQLITE_ERROR' });
  assert.deepEqual(
    withStore((store) => store.unfinishedReads()),
    [],
  );
  change('DROP TRIGGER stop');
  assert.deepEqual(await pass(), { prompts: { [uuid(1)]: 2 }, problems: 0 });
});

test('a damaged conversation of OpenCode is left out, and its database is not mistaken for ours', async (t) => {
  const { home, history, errors, pass, put } = await direct(t);
  const folder = join(home, '.local/share/opencode');
  await mkdir(folder, { recursive: true });
  const path = join(folder, 'opencode.db');
  const source = new DatabaseSync(path);
  source.exec(`
    PRAGMA page_size = 4096;
    CREATE TABLE session (id TEXT, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT, message_id TEXT, data TEXT);`);
  for (const session of ['ses_1', 'ses_2', 'ses_3']) {
    source
      .prepare('INSERT INTO session VALUES (?, NULL, NULL, ?, ?)')
      .run(session, today, today + 1000);
    const filler = `${session} `.repeat(4000);
    source
      .prepare('INSERT INTO message VALUES (?, ?, ?, ?)')
      .run(
        `message of ${session}`,
        session,
        today,
        JSON.stringify({ role: 'user', time: { created: today }, filler }),
      );
  }
  source.close();
  await put(file(uuid(1)), prompt(uuid(1), 1));
  const healthy = { [uuid(1)]: 1, ses_1: 1, ses_3: 1 };

  // A long record continues on other pages, and each of them starts with the number of the next one.
  const content = await readFile(path);
  const pages = Array.from({ length: content.length / 4096 }, (_, index) => index * 4096);
  const page = pages.find((start) =>
    content.toString('latin1', start + 4, start + 30).includes('ses_2 ses_2 ses_2'),
  );
  content.writeUInt32BE(0xfffffffe, page!);
  await writeFile(path, content);
  assert.deepEqual(await pass(), { prompts: healthy, problems: 1 });
  // In the thread the same, without an error and without starting the store again.
  await history.read();
  assert.deepEqual(errors, []);
  assert.equal((await history.status()).failed, false);

  // Without a database that can be read, the numbers stay and nothing is known about the rest.
  await writeFile(path, 'not a database '.repeat(1000));
  assert.deepEqual(await pass(), { prompts: healthy, problems: 0 });
});
