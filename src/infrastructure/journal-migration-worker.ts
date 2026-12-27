import { createHash } from 'node:crypto';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import type { CommandResult, WorkEvent } from '../domain/work.js';
import { migrate, openDatabase } from './database.js';
import { hydrate, type StoredTask } from './journal-records.js';
import { SqliteWorkStore, type StoredCommand } from './sqlite-work-store.js';

const { source, workspace, target } = workerData as {
  source: string;
  workspace: string;
  target: string;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, item]) => [key, canonical(item)]),
  );
}
const digest = (records: unknown[], ordered = false) => {
  const lines = records.map((record) => JSON.stringify(canonical(record)));
  return createHash('sha256')
    .update((ordered ? lines : lines.sort()).join('\n'))
    .digest('hex');
};

async function readPrevious() {
  // The original stays untouched as a backup. Only this copy is opened.
  const copy = join(workspace, 'postgres');
  await cp(source, copy, { recursive: true });
  const database = await openDatabase(copy);
  try {
    await migrate(database);
    const tasks = await database.query<{ document: StoredTask }>(
      "SELECT document FROM wid_tasks ORDER BY document->>'createdAt', id",
    );
    const events = await database.query<{ document: WorkEvent }>(
      'SELECT document FROM wid_events ORDER BY sequence',
    );
    const commands = await database.query<
      Omit<StoredCommand, 'result'> & { result: { task: StoredTask; event: WorkEvent } }
    >('SELECT source,key,fingerprint,result FROM wid_commands WHERE result IS NOT NULL');
    return {
      tasks: tasks.rows.map((row) => hydrate(row.document)),
      events: events.rows.map((row) => row.document),
      commands: commands.rows.map(({ source, key, fingerprint, result }) => ({
        source,
        key,
        fingerprint,
        result: { ...result, task: hydrate(result.task) } satisfies CommandResult,
      })),
    };
  } finally {
    await database.close();
  }
}

const previous = await readPrevious();
const written = new SqliteWorkStore(target);
await written.import(previous);
await written.close();

const stored = new SqliteWorkStore(target);
stored.verify();
const matches =
  digest(await stored.tasks()) === digest(previous.tasks) &&
  digest(await stored.events(), true) === digest(previous.events, true) &&
  digest(await stored.commands()) === digest(previous.commands);
await stored.close();
if (!matches) throw new Error('The migrated journal does not match its source.');
parentPort!.postMessage({
  tasks: previous.tasks.length,
  events: previous.events.length,
  commands: previous.commands.length,
});
