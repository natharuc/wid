import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Journal } from '../src/application/ports.js';
import { WorkService } from '../src/application/work-service.js';
import type { Task, WorkEvent } from '../src/domain/work.js';
import { migrate, openDatabase } from '../src/infrastructure/database.js';
import { JournalBackups, openJournal, readJournalRecovery } from '../src/infrastructure/journal.js';
import { RuntimeLog } from '../src/infrastructure/runtime-log.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { SqlWorkStore } from '../src/infrastructure/work-store.js';
import { version1, writeVersion1Postgres, writeVersion1Sqlite } from './journal-version-1.js';

const timezone = 'America/Sao_Paulo';
const keptName = 'journal-before-0.14.sqlite';
const service = (store: Journal) =>
  new WorkService(
    store,
    () => '2026-12-01T15:00:00.000Z',
    async () => timezone,
  );

async function dataFolder(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'wid-upgrade-'));
  const opened: Journal[] = [];
  t.after(async () => {
    for (const store of opened) await store.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    directory,
    path: join(directory, 'journal.sqlite'),
    open: async () => {
      const store = await openJournal(directory, new RuntimeLog(directory), '');
      opened.push(store);
      return store;
    },
  };
}
const read = (path: string, sql: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare(sql)
      .all()
      .map((row) => Object.values(row));
  } finally {
    database.close();
  }
};

// The same journal with numbers in place of the GUIDs, which stay as a second name.
const numberOf = (guid: string) =>
  1 + [...version1.tasks, ...version1.events].findIndex(({ id }) => id === guid);
const eventNumber = (guid: string) => numberOf(guid) - version1.tasks.length;
const taskOf = ({ id, context = 'OUTROS', ...task }: Partial<Task> & { id: unknown }) => ({
  ...task,
  id: numberOf(String(id)),
  guid: id,
  context,
});
const eventOf = ({ id, taskId, correctsEventId, ...event }: (typeof version1.events)[number]) => ({
  ...event,
  id: eventNumber(id),
  guid: id,
  taskId: numberOf(taskId),
  ...(correctsEventId ? { correctsEventId: eventNumber(correctsEventId) } : {}),
});

async function matchesVersion1(store: Journal) {
  const tasks = [...(await store.tasks())].sort((left, right) => left.id - right.id);
  assert.deepEqual(
    tasks,
    version1.tasks.map((task) => taskOf(task as unknown as Task)),
  );
  assert.deepEqual(await store.events(), version1.events.map(eventOf));
  assert.equal(await store.revision(), version1.events.length);

  // An agent that did not get the answer sends the same command again, with the GUID it knows.
  const work = service(store);
  for (const [index, { source, input }] of version1.inputs.entries()) {
    const command = version1.commands[index];
    const result =
      'title' in input ? await work.create(input, source) : await work.record(input, source);
    assert.deepEqual(result, {
      task: taskOf(command.task as unknown as Task),
      event: eventOf(version1.events[index]),
    });
  }
  assert.equal(await store.revision(), version1.events.length);

  // Both names lead to the same task and record.
  const [{ id: guid }] = version1.tasks;
  assert.equal((await store.task(guid))?.id, 1);
  assert.equal((await work.detail(1, timezone)).events.length, 7);
  assert.equal((await work.detail(guid, timezone)).totals.humanMinutes, 30);
  assert.equal((await work.event(version1.events[3].id)).id, 4);
  assert.deepEqual((await store.tasksById([guid, 1, 2])).map(({ id }) => id).sort(), [1, 2]);
  for (const text of [guid, guid.toUpperCase(), '#1'])
    assert.deepEqual(
      (await store.tasks({ text })).map(({ id }) => id),
      [1],
    );
  const bySession = await store.sessionTasks(['claude-session']);
  assert.deepEqual(bySession.map(({ taskId }) => taskId).sort(), [1, 2]);

  // A record that names the task by its GUID joins the others, and new names are numbers only.
  const { event } = await work.record(
    {
      taskId: guid.toUpperCase(),
      kind: 'decided',
      note: 'Checked again.',
      idempotencyKey: 'after-upgrade',
    },
    { agent: 'codex' },
  );
  assert.deepEqual([event.id, event.taskId, event.guid], [9, 1, undefined]);
  const { task } = await work.create(
    { title: 'Later', idempotencyKey: 'later' },
    { agent: 'codex' },
  );
  assert.deepEqual([task.id, task.guid], [3, undefined]);
  await assert.rejects(
    work.record(
      {
        taskId: 1,
        kind: 'corrected',
        note: 'Second correction',
        correctsEventId: version1.events[1].id,
        work: version1.events[3].work,
        idempotencyKey: 'second-correction',
      },
      { agent: 'codex' },
    ),
    /already has a correction/,
  );
}

test('a journal from before 0.14 gets numbers and keeps every record, name and answer', async (t) => {
  const { directory, path, open } = await dataFolder(t);
  writeVersion1Sqlite(path);
  const store = await open();
  await matchesVersion1(store);
  assert.deepEqual(
    (await service(store).search('october', {}, { limit: 5, offset: 0 })).matches.map(
      ({ eventId, taskId }) => [eventId, taskId],
    ),
    [[4, 1]],
  );
  assert.deepEqual(
    (await store.tasks({ text: 'invoices' })).map(({ id }) => id),
    [1],
  );

  // The earlier format stays next to the daily copies, and they never replace it.
  const kept = join(directory, 'backups', keptName);
  assert.deepEqual(read(kept, 'PRAGMA user_version'), [[1]]);
  assert.deepEqual(
    read(kept, 'SELECT document FROM events ORDER BY sequence').map(([document]) =>
      JSON.parse(String(document)),
    ),
    version1.events,
  );
  const backups = new JournalBackups(directory, store);
  for (let day = 1; day <= 9; day++) {
    await service(store).create({ title: `Day ${day}`, idempotencyKey: `${day}` }, { agent: 'x' });
    await backups.run(new Date(`2026-12-0${day}T12:00:00Z`));
  }
  const names = await readdir(join(directory, 'backups'));
  assert.equal(names.length, 8);
  assert.ok(names.includes(keptName));
});

test('an upgrade that finds an incomplete journal changes nothing', async (t) => {
  const { path, open } = await dataFolder(t);
  writeVersion1Sqlite(path);
  const damaged = new DatabaseSync(path);
  damaged.exec(
    `PRAGMA foreign_keys=OFF; PRAGMA journal_mode=DELETE; DELETE FROM tasks WHERE number=2`,
  );
  damaged.close();
  const before = read(path, 'SELECT * FROM events ORDER BY sequence');
  await assert.rejects(open(), /no sound copy/);
  assert.deepEqual(read(path, 'PRAGMA user_version'), [[1]]);
  assert.deepEqual(read(path, 'SELECT * FROM events ORDER BY sequence'), before);
});

test('a copy from before 0.14 replaces a damaged journal without giving a number twice', async (t) => {
  const { directory, path, open } = await dataFolder(t);
  const source = join(directory, 'version-1.sqlite');
  writeVersion1Sqlite(source);
  const copy = join(directory, 'backups', 'journal-2026-12-01.sqlite');
  await mkdir(join(directory, 'backups'));
  await copyFile(source, copy);
  const original = await readFile(copy);
  await writeFile(path, Buffer.alloc(8192, 7));

  const store = await open();
  assert.ok(store instanceof SqliteWorkStore);
  assert.equal((await readJournalRecovery(directory))?.restoredFrom, 'journal-2026-12-01.sqlite');
  assert.deepEqual(await readFile(copy), original);
  assert.deepEqual(await store.events(), version1.events.map(eventOf));
  // A conversation can still name a task or a record that came after the copy.
  const { task, event } = await service(store).create(
    { title: 'After the restore', idempotencyKey: 'restored' },
    { agent: 'codex' },
  );
  assert.deepEqual([task.id, event.id], [1003, 10_009]);
  const message = { taskId: 1, source: { agent: 'codex' }, sentAt: event.recordedAt, text: 'Hi' };
  const room = { since: event.recordedAt, most: 1 };
  assert.equal((await store.addMessage(message, 'first', room))?.id, 10_001);
});

test('an external database gets the same numbers and keeps its earlier tables', async (t) => {
  const database = await openDatabase('memory://');
  t.after(() => database.close());
  await writeVersion1Postgres(database);
  // PostgreSQL also took a GUID in capital letters.
  const capitals = version1.events.map((event) => ({
    ...event,
    ...(event.correctsEventId ? { correctsEventId: event.correctsEventId.toUpperCase() } : {}),
  }));
  for (const event of capitals)
    await database.query('UPDATE wid_events SET document=$2 WHERE id=$1', [
      event.id,
      JSON.stringify(event),
    ]);
  await migrate(database);
  await matchesVersion1(new SqlWorkStore(database));
  // Another start changes nothing.
  const events = await new SqlWorkStore(database).events();
  await migrate(database);
  assert.deepEqual(await new SqlWorkStore(database).events(), events);
  const { rows } = await database.query<{ document: WorkEvent }>(
    'SELECT document FROM wid_events_before_0_14 ORDER BY sequence',
  );
  assert.deepEqual(
    rows.map(({ document }) => document),
    capitals,
  );
});

test('an external database with records that do not fit stays as it was', async (t) => {
  const database = await openDatabase('memory://');
  t.after(() => database.close());
  await writeVersion1Postgres(database);
  await database.query(
    `UPDATE wid_commands SET result=jsonb_set(result,'{event,id}','"unknown"') WHERE key='record-6'`,
  );
  await assert.rejects(migrate(database), /do not fit together/);
  const { rows } = await database.query('SELECT id FROM wid_events ORDER BY sequence');
  assert.deepEqual(
    rows.map(({ id }) => id),
    version1.events.map(({ id }) => id),
  );
});
