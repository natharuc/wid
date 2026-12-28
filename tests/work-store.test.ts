import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Journal } from '../src/application/ports.js';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import { migrate, openDatabase } from '../src/infrastructure/database.js';
import {
  dismissJournalRecovery,
  JournalBackups,
  openJournal,
  readJournalRecovery,
} from '../src/infrastructure/journal.js';
import { RuntimeLog } from '../src/infrastructure/runtime-log.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { SqlWorkStore } from '../src/infrastructure/work-store.js';
import { version1, writeVersion1Postgres } from './journal-version-1.js';

const timezone = 'America/Sao_Paulo';
const identity = { agent: 'codex', sessionId: 'session-one' };
let now = '2026-11-25T15:00:00.000Z';
const service = (store: Journal) =>
  new WorkService(
    store,
    () => now,
    async () => timezone,
  );

async function temporary(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'wid-store-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}
const engines: Record<string, (t: TestContext) => Promise<Journal>> = {
  SQLite: async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'wid-store-'));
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

const fact = (day: string, summary: string, id: string) => ({
  day,
  summary,
  outcome: 'advanced' as const,
  actor: 'agent' as const,
  evidence: [{ id, kind: 'tool_result' as const, summary: `Observed ${id}` }],
});

for (const [engine, open] of Object.entries(engines)) {
  test(`${engine}: ranges, filters, activity and search follow one contract`, async (t) => {
    const store = await open(t);
    const work = service(store);
    assert.equal(await store.revision(), 0);
    now = '2026-11-25T15:00:00.000Z';
    const { task: billing } = await work.create(
      {
        title: 'Conciliação de faturas',
        context: 'Produto Café',
        project: 'billing-api',
        references: [
          { label: 'Issue 4821', url: 'https://github.com/example/billing/issues/4821' },
        ],
        idempotencyKey: 'billing',
      },
      identity,
    );
    now = '2026-11-25T16:00:00.000Z';
    const { task: docs } = await work.create(
      { title: 'Write the operations guide', context: 'Research', idempotencyKey: 'docs' },
      identity,
    );
    // 02:30Z is still the previous local day in São Paulo.
    const { event: late } = await work.record(
      {
        taskId: billing.id,
        kind: 'historical_note',
        note: 'Nightly rollback of the payment queue',
        occurredAt: '2026-11-21T02:30:00Z',
        idempotencyKey: 'late',
      },
      identity,
    );
    const { event: wrong } = await work.record(
      {
        taskId: billing.id,
        kind: 'work_recorded',
        note: 'Import finished',
        work: fact('2026-11-22', 'Imported every pending invoice.', 'import-1'),
        idempotencyKey: 'wrong',
      },
      { ...identity, agent: 'claude' },
    );
    now = '2026-11-25T17:00:00.000Z';
    await work.record(
      {
        taskId: billing.id,
        kind: 'corrected',
        note: 'The import covered October only',
        correctsEventId: wrong.id,
        work: fact('2026-11-23', 'Imported the October invoices.', 'import-2'),
        idempotencyKey: 'correction',
      },
      { ...identity, agent: 'claude' },
    );
    await work.record(
      { taskId: docs.id, kind: 'started', note: 'Outline drafted', idempotencyKey: 'start' },
      identity,
    );
    await work.record(
      {
        taskId: docs.id,
        kind: 'effort',
        note: 'Reported by the user',
        effort: { day: '2026-11-25', category: 'human_measured', minutes: 30 },
        idempotencyKey: 'effort',
      },
      identity,
    );
    assert.equal(await store.revision(), 7);

    const day = (value: string) => ({ firstDay: value, lastDay: value, timezone });
    const ids = (events: { id: number }[]) => events.map((event) => event.id);
    assert.deepEqual(ids(await store.eventsBetween(day('2026-11-20'))), [late.id]);
    assert.deepEqual(ids(await store.eventsBetween(day('2026-11-21'))), []);
    // The replaced fact brings its correction, and the correction brings its original.
    assert.equal((await store.eventsBetween(day('2026-11-22'))).length, 2);
    assert.equal((await store.eventsBetween(day('2026-11-23'))).length, 2);
    assert.equal((await work.day('2026-11-22')).events, 0);
    assert.equal(
      (await work.day('2026-11-23')).digest.items[0].facts[0].evidence[0].id,
      'import-2',
    );
    assert.equal((await store.eventsBetween(day('2026-11-23'), 'research')).length, 0);
    assert.equal((await store.eventsBetween(day('2026-11-23'), 'PRODUTO CAFE')).length, 2);

    assert.deepEqual(
      (await store.tasks()).map((task) => task.id),
      [docs.id, billing.id],
    );
    assert.deepEqual(
      (await store.tasks({}, { limit: 1, offset: 1 })).map((task) => task.id),
      [billing.id],
    );
    assert.equal((await store.tasks({ statuses: ['active'] }))[0].id, docs.id);
    assert.equal((await store.tasks({ text: 'conciliacao FATURA' }))[0].id, billing.id);
    assert.equal((await store.tasks({ text: '4821' }))[0].id, billing.id);
    assert.equal((await store.tasks({ text: '!!!' })).length, 0);
    assert.deepEqual(await store.statusCounts({ context: 'Research' }), {
      planned: 0,
      active: 1,
      blocked: 0,
      completed: 0,
      cancelled: 0,
    });

    const list = await work.listTasks({ statuses: ['planned'] }, { limit: 10, offset: 0 });
    assert.equal(list.total, 1);
    assert.equal(list.tasks[0].records, 4);
    assert.equal(list.tasks[0].latest?.summary, 'Imported the October invoices.');
    const activity = await store.activity([docs.id]);
    assert.equal(activity.get(docs.id)?.records, 3);
    assert.equal(activity.get(docs.id)?.latest?.kind, 'started');

    const near = await work.findTasks({ text: 'billing dashboard' }, { limit: 5, offset: 0 });
    assert.equal(near.match, 'some_terms');
    assert.equal(near.tasks[0].id, billing.id);

    const page = { limit: 10, offset: 0 };
    const found = await work.search('invoices', {}, page);
    assert.equal(found.total, 1);
    assert.equal(found.matches[0].day, '2026-11-23');
    assert.equal(found.matches[0].title, 'Conciliação de faturas');
    assert.ok(found.matches[0].excerpt.some((part) => part.match && part.text === 'invoices'));
    assert.equal((await work.search('nightly payment', {}, page)).total, 1);
    assert.equal((await work.search('nightly payment', { agent: 'claude' }, page)).total, 0);
    assert.equal((await work.search('nightly', { firstDay: '2026-11-21' }, page)).total, 0);
    assert.equal((await work.search('nightly', { lastDay: '2026-11-20' }, page)).total, 1);
    assert.equal((await work.search('operations guide', { context: 'research' }, page)).total, 1);
    assert.equal((await work.search('"; DROP TABLE events; --', {}, page)).total, 0);

    const overview = await work.overview(7);
    assert.equal(overview.today, '2026-11-25');
    assert.equal(overview.days.length, 7);
    assert.deepEqual(
      overview.open.map((task) => task.id),
      [docs.id],
    );
    const month = await work.month('2026-11');
    assert.equal(month.totals.measuredMinutes, 30);
    assert.deepEqual(month.highlights['2026-11-23'], ['Conciliação de faturas']);
  });

  test(`${engine}: repeated and concurrent commands stay single, and failures leave no trace`, async (t) => {
    const store = await open(t);
    const work = service(store);
    const input = { title: 'Concurrent', idempotencyKey: 'same' };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => work.create(input, identity)),
    );
    assert.equal(new Set(results.map((result) => result.task.id)).size, 1);
    const [{ task, event }] = results;
    const correction = (key: string) => ({
      taskId: task.id,
      kind: 'corrected',
      note: 'Replacement',
      correctsEventId: event.id,
      idempotencyKey: key,
    });
    await work.record(correction('first'), identity);
    await assert.rejects(work.record(correction('second'), identity), /already has a correction/);
    assert.equal((await store.events()).length, 2);
    // A rejected command does not reserve its key.
    await work.record(
      { taskId: task.id, kind: 'decided', note: 'Key is free', idempotencyKey: 'second' },
      identity,
    );
    assert.equal(await store.revision(), 3);
    // A repeated command gets its first answer, also when it had one link twice.
    const link = (label: string) => ({ label, url: `https://example.com/${label[0]}` });
    const linked = {
      title: 'Linked',
      references: [link('a1'), link('a2'), link('b')],
      idempotencyKey: 'linked',
    };
    const first = await work.create(linked, identity);
    const added = await work.record(
      {
        taskId: first.task.id,
        kind: 'references_added',
        note: 'Added a link.',
        references: [link('a3'), link('c')],
        idempotencyKey: 'link',
      },
      identity,
    );
    assert.deepEqual(added.task.references, [...linked.references, link('c')]);
    assert.deepEqual(await work.create(linked, identity), first);
  });

  test(`${engine}: credentials never enter the journal`, async (t) => {
    const store = await open(t);
    const work = service(store);
    const token = `ghp_${'TestOnly123A'.repeat(3)}`;
    await assert.rejects(
      work.create({ title: 'Deploy', note: `Used ${token}`, idempotencyKey: 'secret' }, identity),
      (error: Error) => /GitHub token/.test(error.message) && !error.message.includes(token),
    );
    // The address of the conversation is stored and exported too.
    await assert.rejects(
      work.create(
        { title: 'Deploy', idempotencyKey: 'secret-source' },
        { ...identity, chatUrl: `https://chat.example.test/c/1?token=${token}` },
      ),
      /credential/,
    );
    assert.equal((await store.tasks()).length, 0);
    await work.create(
      { title: 'Rotate the password of the staging login', idempotencyKey: 'plain' },
      identity,
    );
  });
}

test('a long SQLite journal accepts changes to its oldest tasks and keeps the search exact', async (t) => {
  const store = await engines.SQLite!(t);
  const work = service(store);
  now = '2026-11-25T15:00:00.000Z';
  const ids: number[] = [];
  for (let index = 0; index < 60; index += 1) {
    const title = `Task number${index} oldword${index}`;
    const { task } = await work.create(
      { title, context: 'Product', idempotencyKey: `long-${index}` },
      identity,
    );
    ids.push(task.id);
  }
  for (const [index, taskId] of ids.entries())
    await work.record(
      {
        taskId,
        kind: 'references_added',
        note: 'Added the ticket.',
        references: [{ label: `ticket${index}`, url: `https://example.com/${index}` }],
        idempotencyKey: `long-reference-${index}`,
      },
      identity,
    );
  assert.equal(await store.revision(), 120);
  for (const index of [0, 17, 59]) {
    const found = await store.tasks({ text: `ticket${index}` }, { limit: 10, offset: 0 });
    assert.deepEqual(
      found.map(({ id }) => id),
      [ids[index]],
    );
  }
});

test('recorded events cannot be edited or removed from the journal file', async (t) => {
  const directory = await temporary(t);
  const path = join(directory, 'journal.sqlite');
  const store = new SqliteWorkStore(path);
  await service(store).create({ title: 'Permanent', idempotencyKey: 'one' }, identity);
  await store.close();
  const raw = new DatabaseSync(path);
  assert.throws(() => raw.exec("UPDATE events SET kind='started'"), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM events'), /append-only/);
  raw.exec('PRAGMA user_version=99');
  raw.close();
  assert.throws(() => new SqliteWorkStore(path), /newer WID version/);
});

test('an embedded PostgreSQL journal moves to SQLite with every record and stays as a copy', async (t) => {
  const directory = await temporary(t);
  const database = await openDatabase(join(directory, 'postgres'));
  await writeVersion1Postgres(database);
  await database.close();

  const log = new RuntimeLog(directory);
  const store = await openJournal(directory, log, '');
  assert.ok(store instanceof SqliteWorkStore);
  const migrated = service(store);
  assert.deepEqual(
    (await store.events()).map(({ id, guid, note }) => [id, guid, note]),
    version1.events.map(({ id, note }, index) => [index + 1, id, note]),
  );
  const [{ source, input }] = version1.inputs;
  assert.equal((await migrated.create(input, source)).task.id, 1);
  await assert.rejects(migrated.create({ ...input, title: 'Other' }, source), /different content/);
  await store.close();
  // Earlier versions cannot open the outdated database by mistake, and nothing of it is lost.
  await access(join(directory, 'postgres-before-0.12', 'PG_VERSION'));
  assert.match(await readFile(join(directory, 'postgres'), 'utf8'), /journal\.sqlite/);

  // Folders of a stopped migration go away, and the next start does not migrate again.
  await mkdir(join(directory, 'journal-migration-stopped', 'copy'), { recursive: true });
  const again = await openJournal(directory, log, '');
  assert.equal((await again.tasks()).length, version1.tasks.length);
  await again.close();
  assert.ok(!(await readdir(directory)).some((name) => name.startsWith('journal-migration-')));
});

test('a migration that cannot remove its temporary copy still counts', async (t) => {
  const directory = await temporary(t);
  const database = await openDatabase(join(directory, 'postgres'));
  await migrate(database);
  const before = new SqlWorkStore(database);
  await service(before).create({ title: 'Earlier', idempotencyKey: 'earlier' }, identity);
  await before.close();
  const { rm: remove, rename: move } = promises;
  const refuse = async () => {
    throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
  };
  // Another program holds a file of the temporary copy and one of the earlier database.
  promises.rm = (path, options) =>
    String(path).includes('journal-migration-') ? refuse() : remove(path, options);
  promises.rename = (from, to) =>
    String(to).endsWith('postgres-before-0.12') ? refuse() : move(from, to);
  syncBuiltinESMExports();
  const log = new RuntimeLog(directory);
  try {
    const store = await openJournal(directory, log, '');
    assert.ok(store instanceof SqliteWorkStore);
    await service(store).create({ title: 'Later', idempotencyKey: 'later' }, identity);
    await store.close();
  } finally {
    Object.assign(promises, { rm: remove, rename: move });
    syncBuiltinESMExports();
  }
  await access(join(directory, 'postgres', 'PG_VERSION'));

  // The next start finds both records and completes what was left.
  const store = await openJournal(directory, log, '');
  assert.deepEqual((await store.tasks()).map(({ title }) => title).sort(), ['Earlier', 'Later']);
  await store.close();
  await access(join(directory, 'postgres-before-0.12', 'PG_VERSION'));
  assert.match(await readFile(join(directory, 'postgres'), 'utf8'), /journal\.sqlite/);
  assert.ok(!(await readdir(directory)).some((name) => name.startsWith('journal-migration-')));

  // Also when only the last step is missing.
  await rm(join(directory, 'postgres'));
  await (await openJournal(directory, log, '')).close();
  assert.match(await readFile(join(directory, 'postgres'), 'utf8'), /journal\.sqlite/);
});

test('what agents wrote while the first copy failed comes along with the next one', async (t) => {
  const directory = await temporary(t);
  const database = await openDatabase(join(directory, 'postgres'));
  await writeVersion1Postgres(database);
  await database.close();
  const log = new RuntimeLog(directory);
  const { rename: move } = promises;
  // Another program holds the new file, so WID continues with the earlier database.
  promises.rename = async (from, to) => {
    if (String(to).endsWith('journal.sqlite'))
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    return move(from, to);
  };
  syncBuiltinESMExports();
  const send = async (store: Journal, text: string) =>
    (await new TaskMessages(store).send({ taskId: 1, text, idempotencyKey: text }, identity)).sent;
  try {
    const store = await openJournal(directory, log, '');
    assert.ok(store instanceof SqlWorkStore);
    for (const text of ['One', 'Two', 'Three']) await send(store, text);
    await store.close();
  } finally {
    promises.rename = move;
    syncBuiltinESMExports();
  }
  const store = await openJournal(directory, log, '');
  assert.ok(store instanceof SqliteWorkStore);
  assert.equal((await store.tasks()).length, version1.tasks.length);
  assert.deepEqual(
    (await store.messages({ after: 1 })).map(({ id, text }) => [id, text]),
    [
      [2, 'Two'],
      [3, 'Three'],
    ],
  );
  assert.equal((await send(store, 'Two')).id, 2);
  assert.equal((await send(store, 'Four')).id, 4);
  await store.close();
});

test('an unreadable earlier journal is reported instead of replaced by an empty one', async (t) => {
  const directory = await temporary(t);
  await rm(join(directory, 'postgres'), { recursive: true, force: true });
  const database = await openDatabase(join(directory, 'postgres'));
  await database.close();
  await writeFile(join(directory, 'postgres', 'global', 'pg_control'), 'damaged');
  await assert.rejects(openJournal(directory, new RuntimeLog(directory), ''));
  await assert.rejects(access(join(directory, 'journal.sqlite')));
});

test('a damaged journal is set aside and restored from the newest sound copy', async (t) => {
  const directory = await temporary(t);
  const path = join(directory, 'journal.sqlite');
  const log = new RuntimeLog(directory);
  let store = await openJournal(directory, log, '');
  const { task } = await service(store).create({ title: 'Kept', idempotencyKey: 'kept' }, identity);
  const backups = new JournalBackups(directory, store);
  assert.equal(await backups.run(new Date('2026-12-01T12:00:00Z')), true);
  assert.equal(await backups.run(new Date('2026-12-02T12:00:00Z')), false, 'nothing changed');
  for (let index = 2; index <= 9; index++) {
    await service(store).create({ title: `Task ${index}`, idempotencyKey: `${index}` }, identity);
    await backups.run(new Date(`2026-12-0${index}T12:00:00Z`));
  }
  const copies = await readdir(join(directory, 'backups'));
  assert.equal(copies.length, 7);
  assert.ok(!copies.includes('journal-2026-12-02.sqlite'));
  await store.close();

  await writeFile(path, Buffer.alloc(8192, 7));
  await writeFile(join(directory, 'backups', 'journal-2026-12-09.sqlite'), 'damaged as well');
  store = await openJournal(directory, log, '');
  assert.equal((await store.task(task.id))?.title, 'Kept');
  assert.equal((await store.tasks()).length, 8);
  await store.close();
  const recovery = await readJournalRecovery(directory);
  assert.equal(recovery?.restoredFrom, 'journal-2026-12-08.sqlite');
  await access(join(directory, recovery!.damagedFile!));
  await dismissJournalRecovery(directory);
  assert.equal(await readJournalRecovery(directory), null);

  await writeFile(path, Buffer.alloc(8192, 7));
  await rm(join(directory, 'backups'), { recursive: true });
  await assert.rejects(openJournal(directory, log, ''), /no sound copy/);
  await access(path);
});

async function journalWithCopies(t: TestContext) {
  const directory = await temporary(t);
  const log = new RuntimeLog(directory);
  const open = () => openJournal(directory, log, '');
  const titles = async () => {
    const store = await open();
    const found = (await store.tasks()).map(({ title }) => title).sort();
    await store.close();
    return found;
  };
  const store = await open();
  for (const [day, title] of ['One', 'Two', 'Three'].entries()) {
    await service(store).create({ title, idempotencyKey: title }, identity);
    if (day < 2) await new JournalBackups(directory, store).run(new Date(`2026-12-0${day + 1}`));
  }
  await store.close();
  return { directory, path: join(directory, 'journal.sqlite'), open, titles };
}

test('a passing error while opening never replaces the journal with an older copy', async (t) => {
  const { directory, open, titles } = await journalWithCopies(t);
  const { exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.exec = function (sql) {
    if (!/journal_mode/.test(sql)) return exec.call(this, sql);
    throw Object.assign(new Error('disk I/O error'), { errcode: 4874 });
  };
  try {
    await assert.rejects(open(), /disk I\/O error/);
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.deepEqual(await titles(), ['One', 'Three', 'Two']);
  assert.equal(await readJournalRecovery(directory), null);
});

test('a journal that can only be read stops the start instead of refusing every record', async (t) => {
  const { directory, path, open, titles } = await journalWithCopies(t);
  await chmod(path, 0o444);
  try {
    await assert.rejects(open(), (error: { errcode?: number }) => (error.errcode ?? 0) % 256 === 8);
  } finally {
    await chmod(path, 0o666);
  }
  assert.deepEqual(await titles(), ['One', 'Three', 'Two']);
  assert.equal(await readJournalRecovery(directory), null);
});

test('a restore that cannot finish changes nothing and is tried again', async (t) => {
  const { directory, path, open, titles } = await journalWithCopies(t);
  const damaged = Buffer.alloc(8192, 7);
  await writeFile(path, damaged);
  const newest = join(directory, 'backups', 'journal-2026-12-02.sqlite');
  await rename(newest, `${newest}.away`);
  await mkdir(newest);
  await assert.rejects(open());
  assert.deepEqual(await readFile(path), damaged);
  assert.equal(await readJournalRecovery(directory), null);

  await rm(newest, { recursive: true });
  await rename(`${newest}.away`, newest);
  assert.deepEqual(await titles(), ['One', 'Two']);
  assert.equal((await readJournalRecovery(directory))?.restoredFrom, 'journal-2026-12-02.sqlite');
});

test('a missing or empty journal returns from its copies, not from an earlier database', async (t) => {
  const { directory, path, titles } = await journalWithCopies(t);
  await mkdir(join(directory, 'postgres'));
  await writeFile(join(directory, 'postgres', 'PG_VERSION'), '17');
  await rm(path);
  assert.deepEqual(await titles(), ['One', 'Two']);
  assert.equal((await readJournalRecovery(directory))?.damagedFile, null);
  await dismissJournalRecovery(directory);
  await writeFile(path, '');
  assert.deepEqual(await titles(), ['One', 'Two']);
  assert.ok((await readJournalRecovery(directory))?.damagedFile);
});
