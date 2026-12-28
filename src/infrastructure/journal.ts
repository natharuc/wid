import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import type { Journal } from '../application/ports.js';
import { migrate, openDatabase } from './database.js';
import { JournalDamageError } from './journal-schema.js';
import { diagnosticError, type RuntimeLog } from './runtime-log.js';
import { atomicWrite, readOptional } from './settings.js';
import { isSqliteDamage } from './sqlite-damage.js';
import { SqliteWorkStore } from './sqlite-work-store.js';
import { workerFile } from './worker-file.js';
import { SqlWorkStore } from './work-store.js';

const journalFile = 'journal.sqlite';
const postgresFolder = 'postgres';
const retiredPostgresFolder = 'postgres-before-0.12';
// Work that a stopped process left behind.
const migrationPrefix = 'journal-migration-';
const restoringFile = `${journalFile}.restoring`;
const migrationTimeoutMs = 180_000;
// The name keeps it out of the daily copies, so nothing deletes it.
const earlierFormatFile = 'journal-before-0.14.sqlite';
const backupName = /^journal-(\d{4}-\d{2}-\d{2})\.sqlite$/;
const retainedBackups = 7;
const recoveryFile = 'journal-recovery.json';
const recoverySchema = z.object({
  at: z.iso.datetime(),
  restoredFrom: z.string(),
  // Null when there was no journal file.
  damagedFile: z.string().nullable(),
});
export type JournalRecovery = z.infer<typeof recoverySchema>;

// Any other error is reported. A file that cannot be read now is not a missing one.
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
};
const exists = async (path: string) => Boolean(await stat(path).catch(missing));

async function openPostgres(directory: string, url?: string) {
  const database = await openDatabase(directory, url);
  try {
    await migrate(database);
  } catch (error) {
    await database.close();
    throw error;
  }
  return new SqlWorkStore(database);
}

function runMigration(source: string, workspace: string, target: string) {
  const worker = new Worker(workerFile('journal-migration-worker', import.meta.url), {
    workerData: { source, workspace, target },
  });
  return new Promise<Record<string, number>>((done, reject) => {
    const timer = setTimeout(
      () => reject(new Error('The journal migration did not finish in time.')),
      migrationTimeoutMs,
    );
    worker.once('message', done);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The journal migration stopped early.')));
    void Promise.resolve().then(() => timer.unref());
  }).finally(() => worker.terminate());
}

// Copies an earlier embedded PostgreSQL journal into the current format. The new file only takes
// its final name after every record was read back and compared.
async function migratePostgres(directory: string, log: RuntimeLog) {
  const workspace = await mkdtemp(join(directory, migrationPrefix));
  try {
    await log.write('journal_migration_started');
    const started = Date.now();
    const target = join(workspace, journalFile);
    const counts = await runMigration(join(directory, postgresFolder), workspace, target);
    await rename(target, join(directory, journalFile));
    await log.write('journal_migration_finished', {
      ...counts,
      milliseconds: Date.now() - started,
    });
  } finally {
    // Another program can hold one of these files. The next start removes them.
    await rm(workspace, { recursive: true, force: true, maxRetries: 2 }).catch((error) =>
      log.write('journal_unfinished_not_removed', diagnosticError(error)),
    );
  }
}

// WID 0.11 and earlier would open this folder again and record where this version never looks.
// Every start completes what an earlier one could not.
async function retirePostgres(directory: string, log: RuntimeLog) {
  const previous = join(directory, postgresFolder);
  const retired = join(directory, retiredPostgresFolder);
  try {
    if (await exists(join(previous, 'PG_VERSION'))) await rename(previous, retired);
    if (!(await exists(retired)) || (await exists(previous))) return;
    await writeFile(
      previous,
      [
        `The journal is now in ${journalFile}. This file stops WID 0.11 and earlier from opening`,
        `an outdated journal. Their database is in the folder ${retiredPostgresFolder}.`,
        'To return to one of those versions, see "Journal, copies and recovery" in',
        'https://github.com/natharuc/wid#readme',
        '',
      ].join('\n'),
      { flag: 'wx' },
    );
  } catch (error) {
    await log.write('journal_previous_not_retired', diagnosticError(error));
  }
}

async function removeUnfinished(directory: string) {
  for (const name of await readdir(directory))
    if (name.startsWith(migrationPrefix) || name.startsWith(restoringFile))
      await rm(join(directory, name), { recursive: true, force: true, maxRetries: 5 });
}

// Only damage justifies an older copy. After any other error the next start tries again.
const isDamage = (error: unknown) => error instanceof JournalDamageError || isSqliteDamage(error);

export async function openJournal(
  directory: string,
  log: RuntimeLog,
  databaseUrl = process.env.WID_DATABASE_URL,
): Promise<Journal> {
  if (databaseUrl) return openPostgres(directory, databaseUrl);
  await removeUnfinished(directory).catch((error) =>
    log.write('journal_unfinished_not_removed', diagnosticError(error)),
  );
  const path = join(directory, journalFile);
  if (!(await stat(path).catch(missing))?.size) {
    // The copies are newer than any earlier database, and an empty journal would look like lost
    // history.
    if ((await backupFiles(directory)).length) return restoreBackup(directory, path, log);
    const previous = join(directory, postgresFolder);
    if (await exists(join(previous, 'PG_VERSION'))) {
      try {
        await migratePostgres(directory, log);
      } catch (error) {
        // Keep the journal available with its previous engine. The next start tries again.
        await log.write('journal_migration_failed', diagnosticError(error));
        // Once the new file has its name, every later start uses only that one.
        if (!(await exists(path))) return openPostgres(previous);
      }
    }
  }
  await retirePostgres(directory, log);
  try {
    return await openVerified(path, join(backupFolder(directory), earlierFormatFile));
  } catch (error) {
    if (!isDamage(error)) throw error;
    await log.write('journal_damaged', diagnosticError(error));
    return restoreBackup(directory, path, log);
  }
}

async function openVerified(path: string, keepEarlierFormat?: string) {
  const store = new SqliteWorkStore(path, keepEarlierFormat);
  try {
    store.verify();
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}

const backupFolder = (directory: string) => join(directory, 'backups');
async function backupFiles(directory: string) {
  const files = await readdir(backupFolder(directory)).catch(missing);
  return (files ?? []).filter((file) => backupName.test(file)).sort();
}

// The write-ahead files go first, because SQLite would apply them to the journal that takes this
// place. When one of the files cannot move, all of them stay.
async function setAside(path: string, target: string) {
  const moved: string[] = [];
  try {
    for (const suffix of ['-wal', '-shm', '']) {
      if (!(await exists(path + suffix))) continue;
      await rename(path + suffix, target + suffix);
      moved.push(suffix);
    }
  } catch (error) {
    for (const suffix of moved) await rename(target + suffix, path + suffix);
    throw error;
  }
}

// A damaged journal is kept aside, never deleted, and the newest sound copy takes its place. The
// copy is complete and verified before anything moves, so an interruption loses nothing.
async function restoreBackup(directory: string, path: string, log: RuntimeLog) {
  const at = new Date().toISOString();
  const aside = `${journalFile}.damaged-${at.replace(/[:.]/g, '-')}`;
  const candidate = join(directory, restoringFile);
  for (const name of (await backupFiles(directory)).reverse()) {
    await removeUnfinished(directory);
    await copyFile(join(backupFolder(directory), name), candidate);
    try {
      const store = await openVerified(candidate);
      store.skipNumbers();
      await store.close();
    } catch (error) {
      if (!isDamage(error)) throw error;
      await log.write('journal_backup_damaged', { name, ...diagnosticError(error) });
      continue;
    }
    // Without a journal, an earlier attempt may already have moved it.
    const damagedFile = (await exists(path))
      ? aside
      : ((await readJournalRecovery(directory))?.damagedFile ?? null);
    const recovery: JournalRecovery = { at, restoredFrom: name, damagedFile };
    await atomicWrite(join(directory, recoveryFile), JSON.stringify(recovery));
    await setAside(path, join(directory, aside));
    await rename(candidate, path);
    await log.write('journal_restored', { restoredFrom: name, damagedFile });
    return openVerified(path);
  }
  throw new Error('The journal file is damaged and no sound copy exists. It was preserved.');
}

export async function readJournalRecovery(directory: string): Promise<JournalRecovery | null> {
  const content = await readOptional(join(directory, recoveryFile));
  return content ? recoverySchema.parse(JSON.parse(content)) : null;
}
export const dismissJournalRecovery = (directory: string) =>
  rm(join(directory, recoveryFile), { force: true });

// Refreshes today's copy and keeps one per day for a week.
export class JournalBackups {
  private revision = -1;
  constructor(
    private readonly directory: string,
    private readonly store: Journal,
  ) {}
  async run(now = new Date()) {
    if (!(this.store instanceof SqliteWorkStore)) return false;
    const revision = await this.store.revision();
    if (revision === 0 || revision === this.revision) return false;
    const folder = backupFolder(this.directory);
    const name = `journal-${now.toISOString().slice(0, 10)}.sqlite`;
    const partial = join(folder, `${name}.partial`);
    await mkdir(folder, { recursive: true });
    await rm(partial, { force: true });
    this.store.copyTo(partial);
    await rename(partial, join(folder, name));
    this.revision = revision;
    for (const old of (await backupFiles(this.directory)).slice(0, -retainedBackups))
      await rm(join(folder, old));
    return true;
  }
}
