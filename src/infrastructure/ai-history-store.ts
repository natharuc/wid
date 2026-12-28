import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  amountNames,
  type ExposureRow,
  type HistoryAgent,
  type UsageAmounts,
  type UsageRow,
} from '../domain/ai-history.js';
import type { ReaderState, ResponseTokens } from './ai-history-record.js';

export interface StoredFile {
  id: number;
  agent: HistoryAgent;
  name: string;
  packed: boolean;
  size: number;
  modified: number;
  position: number;
  state: ReaderState;
  problem: string | null;
}
type FileName = Pick<StoredFile, 'agent' | 'name'>;
export type ReadableFile = Pick<StoredFile, 'agent' | 'name' | 'packed' | 'size' | 'modified'>;

export type UsageTotals = Map<
  string,
  UsageAmounts & { slot: number; model: string; project: string }
>;
export type ExposureTotals = Map<
  string,
  Pick<
    ExposureRow,
    'rule' | 'origin' | 'fingerprint' | 'project' | 'matches' | 'firstAt' | 'lastAt'
  >
>;

// What one pass read from a file. A link is a WID task and the last time the file recorded on it.
export interface FileTotals {
  usage: UsageTotals;
  exposures: ExposureTotals;
  links: Map<string, number>;
}

// Files of these agents share responses, so removing the numbers of one would change those of
// another. They stay, because reading a known response, tool call or prompt again adds nothing.
const sharingAgents = new Set<HistoryAgent>(['claude', 'vscode']);

const version = 3;
const amounts = amountNames.join(', ');
// 52 bits keep the number exact in JavaScript and collisions out of reach for one person.
const hashOf = (id: string) =>
  Number.parseInt(createHash('sha1').update(id).digest('hex').slice(0, 13), 16);

// Numbers, model names, working folder names and keyed fingerprints. No text of any conversation.
export class AiHistoryStore {
  private readonly database: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(path: string, { readOnly = false } = {}) {
    this.database = new DatabaseSync(path, { readOnly });
    try {
      this.setUp(readOnly);
    } catch (error) {
      // On Windows, a file that is still open cannot be deleted.
      this.database.close();
      throw error;
    }
  }

  private setUp(readOnly: boolean) {
    // A request opens the store to read only, and the whole service waits with it.
    this.database.exec(`PRAGMA busy_timeout = ${readOnly ? 500 : 5000}; PRAGMA foreign_keys = ON;`);
    if (!readOnly) this.database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    // Asking for the version also shows that a file is not a database.
    if (this.current || readOnly) return;
    // Everything here can be read again from the agents' own files.
    this.database.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS usage;
      DROP TABLE IF EXISTS exposures;
      DROP TABLE IF EXISTS responses;
      DROP TABLE IF EXISTS links;
      DROP TABLE IF EXISTS reading;
      DROP TABLE IF EXISTS files;
      CREATE TABLE files (
        id INTEGER PRIMARY KEY,
        agent TEXT NOT NULL,
        name TEXT NOT NULL,
        packed INTEGER NOT NULL,
        size INTEGER NOT NULL,
        modified REAL NOT NULL,
        position INTEGER NOT NULL,
        session TEXT,
        delegated INTEGER NOT NULL,
        state TEXT NOT NULL,
        problem TEXT,
        UNIQUE (agent, name)
      );
      CREATE INDEX files_session ON files (session);
      CREATE TABLE usage (
        file INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        slot INTEGER NOT NULL,
        model TEXT NOT NULL,
        project TEXT NOT NULL,
        ${amountNames.map((name) => `${name} INTEGER NOT NULL`).join(', ')},
        PRIMARY KEY (file, slot, model, project)
      ) WITHOUT ROWID;
      CREATE INDEX usage_slot ON usage (slot);
      CREATE TABLE responses (
        hash INTEGER PRIMARY KEY,
        file INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        input INTEGER NOT NULL DEFAULT 0,
        cached INTEGER NOT NULL DEFAULT 0,
        output INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX responses_file ON responses (file);
      CREATE TABLE exposures (
        file INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        rule TEXT NOT NULL,
        origin TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        project TEXT NOT NULL,
        matches INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (file, rule, origin, fingerprint, project)
      ) WITHOUT ROWID;
      CREATE TABLE links (
        file INTEGER NOT NULL REFERENCES files (id) ON DELETE CASCADE,
        task TEXT NOT NULL,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (file, task)
      ) WITHOUT ROWID;
      CREATE INDEX links_task ON links (task);
      CREATE TABLE reading (
        agent TEXT NOT NULL,
        name TEXT NOT NULL,
        times INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        active INTEGER NOT NULL,
        PRIMARY KEY (agent, name)
      ) WITHOUT ROWID;
      PRAGMA user_version = ${version};
      COMMIT;
    `);
  }

  // False for a file of another version, which only a pass may start again.
  get current() {
    return this.one<{ user_version: number }>('PRAGMA user_version')!.user_version === version;
  }

  private prepared(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = this.database.prepare(sql)));
    return statement;
  }
  private one<T>(sql: string, ...values: (string | number | null)[]) {
    return this.prepared(sql).get(...values) as T | undefined;
  }
  private all<T>(sql: string, ...values: (string | number | null)[]) {
    return this.prepared(sql).all(...values) as T[];
  }

  transaction(action: () => void) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      action();
      this.database.exec('COMMIT');
    } catch (error) {
      this.rollback();
      throw error;
    }
  }
  begin() {
    this.database.exec('BEGIN IMMEDIATE');
  }
  commit() {
    this.database.exec('COMMIT');
  }
  rollback() {
    try {
      this.database.exec('ROLLBACK');
    } catch {
      // SQLite ends the transaction itself after some errors, for example on a full disk.
    }
  }

  files(): StoredFile[] {
    return this.all<Omit<StoredFile, 'state' | 'packed'> & { state: string; packed: number }>(
      'SELECT id, agent, name, packed, size, modified, position, state, problem FROM files',
    ).map((file) => ({ ...file, packed: Boolean(file.packed), state: JSON.parse(file.state) }));
  }

  // Returns the row for a file, emptied when its content must be read again from the start.
  open(file: FileName, restart: boolean) {
    if (restart && sharingAgents.has(file.agent))
      for (const table of ['exposures', 'links'])
        this.prepared(
          `DELETE FROM ${table} WHERE file = (SELECT id FROM files WHERE agent = ? AND name = ?)`,
        ).run(file.agent, file.name);
    else if (restart)
      this.prepared('DELETE FROM files WHERE agent = ? AND name = ?').run(file.agent, file.name);
    this.prepared(
      `INSERT INTO files (agent, name, packed, size, modified, position, delegated, state)
       VALUES (?, ?, 0, 0, 0, 0, 0, '{}') ON CONFLICT (agent, name) DO NOTHING`,
    ).run(file.agent, file.name);
    return this.one<{ id: number }>(
      'SELECT id FROM files WHERE agent = ? AND name = ?',
      file.agent,
      file.name,
    )!.id;
  }

  // One record can need more memory than there is, which ends the whole process. A read is noted
  // until it ends, so a later pass knows which files stopped an earlier one.
  startReading({ agent, name }: FileName, now: number) {
    this.prepared(
      `INSERT INTO reading (agent, name, times, last_at, active) VALUES (?, ?, 1, ?, 1)
       ON CONFLICT DO UPDATE SET times = times + 1, last_at = excluded.last_at, active = 1`,
    ).run(agent, name, now);
  }

  endReading({ agent, name }: FileName) {
    this.prepared('DELETE FROM reading WHERE agent = ? AND name = ?').run(agent, name);
  }

  // The current read was stopped on purpose, so it says nothing about its file.
  forgetReading() {
    this.prepared('DELETE FROM reading WHERE active = 1').run();
  }

  // The files whose last reads never ended, and how many in a row. Asked before the first read.
  unfinishedReads() {
    this.prepared('UPDATE reading SET active = 0').run();
    return this.all<FileName & { times: number; lastAt: number }>(
      'SELECT agent, name, times, last_at AS lastAt FROM reading',
    );
  }

  // Keeps what was already counted for a file that cannot be read now. The next pass tries again.
  fail(file: ReadableFile, problem: 'compressed' | 'unreadable' | 'unfinished') {
    this.prepared(
      `INSERT INTO files (agent, name, packed, size, modified, position, delegated, state, problem)
       VALUES (?, ?, ?, ?, ?, 0, 0, '{}', ?)
       ON CONFLICT (agent, name) DO UPDATE SET problem = excluded.problem`,
    ).run(file.agent, file.name, Number(file.packed), file.size, file.modified, problem);
  }

  first(file: number, id: string) {
    return (
      this.prepared('INSERT OR IGNORE INTO responses (hash, file) VALUES (?, ?)').run(
        hashOf(id),
        file,
      ).changes === 1
    );
  }

  owns(file: number, id: string) {
    return (
      this.one<{ file: number }>('SELECT file FROM responses WHERE hash = ?', hashOf(id))?.file ===
      file
    );
  }

  growth(file: number, id: string, { input, cached, output }: ResponseTokens) {
    const hash = hashOf(id);
    const known = this.one<ResponseTokens>(
      'SELECT input, cached, output FROM responses WHERE hash = ?',
      hash,
    );
    if (!known) {
      this.prepared(
        'INSERT INTO responses (hash, file, input, cached, output) VALUES (?, ?, ?, ?, ?)',
      ).run(hash, file, input, cached, output);
      return { responses: 1, input, cached, output };
    }
    const added = {
      input: Math.max(0, input - known.input),
      cached: Math.max(0, cached - known.cached),
      output: Math.max(0, output - known.output),
    };
    if (!added.input && !added.cached && !added.output) return undefined;
    this.prepared(
      `UPDATE responses SET input = input + ?, cached = cached + ?, output = output + ?
       WHERE hash = ?`,
    ).run(added.input, added.cached, added.output, hash);
    return added;
  }

  save(
    id: number,
    file: Pick<StoredFile, 'packed' | 'size' | 'modified' | 'position' | 'state'>,
    { usage, exposures, links }: FileTotals,
  ) {
    for (const row of usage.values())
      this.prepared(
        `INSERT INTO usage (file, slot, model, project, ${amounts})
         VALUES (?, ?, ?, ?, ${amountNames.map(() => '?').join(', ')})
         ON CONFLICT DO UPDATE SET
           ${amountNames.map((name) => `${name} = ${name} + excluded.${name}`).join(', ')}`,
      ).run(id, row.slot, row.model, row.project, ...amountNames.map((name) => row[name]));
    for (const row of exposures.values())
      this.prepared(
        `INSERT INTO exposures
           (file, rule, origin, fingerprint, project, matches, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET
           matches = matches + excluded.matches,
           first_at = min(first_at, excluded.first_at),
           last_at = max(last_at, excluded.last_at)`,
      ).run(
        id,
        row.rule,
        row.origin,
        row.fingerprint,
        row.project,
        row.matches,
        row.firstAt,
        row.lastAt,
      );
    for (const [task, lastAt] of links)
      this.prepared(
        `INSERT INTO links (file, task, last_at) VALUES (?, ?, ?)
         ON CONFLICT DO UPDATE SET last_at = max(last_at, excluded.last_at)`,
      ).run(id, task, lastAt);
    this.prepared(
      `UPDATE files SET packed = ?, size = ?, modified = ?, position = ?, session = ?,
         delegated = ?, state = ?, problem = NULL WHERE id = ?`,
    ).run(
      Number(file.packed),
      file.size,
      file.modified,
      file.position,
      file.state.session,
      Number(file.state.delegated),
      JSON.stringify(file.state),
      id,
    );
  }

  // Agents delete their own files after some time. The numbers stay until the retention ends.
  prune(oldestSlot: number, oldestInstant: number, present: Set<string>) {
    this.transaction(() => {
      this.prepared('DELETE FROM usage WHERE slot < ?').run(oldestSlot);
      this.prepared('DELETE FROM exposures WHERE last_at < ?').run(oldestInstant);
      this.prepared('DELETE FROM links WHERE last_at < ?').run(oldestInstant);
      this.prepared('DELETE FROM reading WHERE last_at < ?').run(oldestInstant);
      const unused = this.all<{ id: number; agent: string; name: string }>(
        `SELECT id, agent, name FROM files
         WHERE NOT EXISTS (SELECT 1 FROM usage WHERE file = files.id)
           AND NOT EXISTS (SELECT 1 FROM exposures WHERE file = files.id)`,
      );
      for (const { id, agent, name } of unused)
        if (!present.has(`${agent}:${name}`))
          this.prepared('DELETE FROM files WHERE id = ?').run(id);
    });
  }

  // When the files of each agent start.
  firstUse(): Map<HistoryAgent, number> {
    const rows = this.all<{ agent: HistoryAgent; slot: number | null }>(
      `SELECT agent, MIN((SELECT MIN(slot) FROM usage WHERE file = files.id)) AS slot
       FROM files GROUP BY agent`,
    );
    return new Map(rows.flatMap(({ agent, slot }) => (slot === null ? [] : [[agent, slot]])));
  }

  usage(firstSlot: number, endSlot: number): UsageRow[] {
    return this.all<UsageRow>(
      `SELECT slot, agent, session, delegated, model, project, ${amounts}
       FROM usage JOIN files ON files.id = usage.file WHERE slot >= ? AND slot < ?`,
      firstSlot,
      endSlot,
    );
  }

  sessions() {
    return this.all<{ session: string }>(
      'SELECT DISTINCT session FROM files WHERE session IS NOT NULL',
    ).map(({ session }) => session);
  }

  sessionUsage(sessions: readonly string[]): UsageRow[] {
    return this.all<UsageRow>(
      `SELECT slot, agent, session, delegated, model, project, ${amounts}
       FROM files JOIN usage ON files.id = usage.file
       WHERE session IN (SELECT value FROM json_each(?))`,
      JSON.stringify(sessions),
    );
  }

  links(sessions: readonly string[]) {
    return this.all<{ session: string; task: string }>(
      `SELECT session, task FROM files JOIN links ON links.file = files.id
       WHERE session IN (SELECT value FROM json_each(?))
       GROUP BY session, task ORDER BY max(last_at) DESC`,
      JSON.stringify(sessions),
    );
  }

  taskSessions(names: readonly string[]) {
    return this.all<{ session: string }>(
      `SELECT DISTINCT session FROM links JOIN files ON files.id = links.file
       WHERE task IN (SELECT value FROM json_each(?)) AND session IS NOT NULL`,
      JSON.stringify(names),
    ).map(({ session }) => session);
  }

  exposures(): ExposureRow[] {
    return this.all<ExposureRow>(
      `SELECT rule, origin, fingerprint, project, matches, first_at AS firstAt,
         last_at AS lastAt, agent, session
       FROM exposures JOIN files ON files.id = exposures.file`,
    );
  }

  coverage() {
    return this.all<{ agent: HistoryAgent; files: number; problems: number; newest: number }>(
      `SELECT agent, count(*) AS files, count(problem) AS problems, max(modified) AS newest
       FROM files GROUP BY agent`,
    );
  }

  close() {
    this.statements.clear();
    this.database.close();
  }
}
