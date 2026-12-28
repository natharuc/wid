import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type {
  DayRange,
  HistoryFilter,
  HistoryMatches,
  Page,
  TaskActivity,
  TaskFilter,
  WorkStore,
  WorkUnit,
} from '../application/ports.js';
import { contextKey } from '../domain/context.js';
import { conversationId } from '../domain/conversation-id.js';
import { eventText, searchTerms, taskText } from '../domain/search.js';
import {
  statuses,
  WorkError,
  type CommandResult,
  type Source,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';
import {
  administrativeKinds,
  explicitDay,
  hydrate,
  instantRange,
  type StoredTask,
} from './journal-records.js';

const schemaVersion = 1;
const schema = `
CREATE TABLE tasks (
  number INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  context_key TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  document TEXT NOT NULL
) STRICT;
CREATE INDEX tasks_updated ON tasks(updated_at);
CREATE TABLE events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT,
  explicit_day TEXT,
  occurred_ms INTEGER NOT NULL,
  corrects_event_id TEXT UNIQUE REFERENCES events(id),
  document TEXT NOT NULL
) STRICT;
CREATE INDEX events_task ON events(task_id, sequence);
CREATE INDEX events_day ON events(explicit_day, occurred_ms);
CREATE INDEX events_session ON events(session_id) WHERE session_id IS NOT NULL;
CREATE TABLE commands (
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  task TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(id),
  PRIMARY KEY (source, key)
) STRICT, WITHOUT ROWID;
CREATE VIRTUAL TABLE tasks_text USING fts5(
  body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE events_text USING fts5(
  body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER events_keep BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'Journal events are append-only.'); END;
CREATE TRIGGER events_keep_all BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'Journal events are append-only.'); END;
`;

export class JournalVersionError extends Error {}
export class JournalDamageError extends Error {}

type Row = Record<string, SQLInputValue>;

class Connection {
  readonly database: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  constructor(path: string, readOnly: boolean) {
    this.database = new DatabaseSync(path, { readOnly });
    this.database.exec('PRAGMA busy_timeout=5000');
  }
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  all<T = Row>(sql: string, ...values: SQLInputValue[]) {
    return this.statement(sql).all(...values) as T[];
  }
  get<T = Row>(sql: string, ...values: SQLInputValue[]) {
    return this.statement(sql).get(...values) as T | undefined;
  }
  run(sql: string, ...values: SQLInputValue[]) {
    const statement = this.statement(sql);
    // Removing text from the search tables uses row numbers above the largest exact JavaScript
    // number, and Node.js refuses to return those unless big integers are on.
    statement.setReadBigInts(true);
    return statement.run(...values);
  }
}

type Document = { document: string };
const readTask = (row: Document) => hydrate(JSON.parse(row.document) as StoredTask);
const readEvent = (row: Document) => JSON.parse(row.document) as WorkEvent;
const everyTerm = (terms: readonly string[]) => terms.map((term) => `"${term}"*`).join(' ');

class SqliteWorkUnit implements WorkUnit {
  constructor(private readonly db: Connection) {}
  async task(id: string) {
    const row = this.db.get<Document>('SELECT document FROM tasks WHERE id=?', id);
    return row && readTask(row);
  }
  async saveTask(task: Task, create = false) {
    const values = [contextKey(task.context), task.status, task.updatedAt, JSON.stringify(task)];
    this.db.run(
      create
        ? 'INSERT INTO tasks(context_key,status,updated_at,document,id) VALUES (?,?,?,?,?)'
        : 'UPDATE tasks SET context_key=?,status=?,updated_at=?,document=? WHERE id=?',
      ...values,
      task.id,
    );
    const { number } = this.db.get<{ number: number }>(
      'SELECT number FROM tasks WHERE id=?',
      task.id,
    )!;
    this.db.run('DELETE FROM tasks_text WHERE rowid=?', number);
    this.db.run('INSERT INTO tasks_text(rowid,body) VALUES (?,?)', number, taskText(task));
  }
  async event(id: string) {
    const row = this.db.get<Document>('SELECT document FROM events WHERE id=?', id);
    return row && readEvent(row);
  }
  async events(taskId: string) {
    return this.db
      .all<Document>('SELECT document FROM events WHERE task_id=? ORDER BY sequence', taskId)
      .map(readEvent);
  }
  async append(event: WorkEvent) {
    if (
      event.correctsEventId &&
      this.db.get('SELECT 1 FROM events WHERE corrects_event_id=?', event.correctsEventId)
    )
      throw new WorkError(
        'This event already has a correction. Record a note for additional details.',
        409,
      );
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO events
        (id,task_id,kind,agent,session_id,explicit_day,occurred_ms,corrects_event_id,document)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      event.id,
      event.taskId,
      event.kind,
      event.source.agent,
      event.source.sessionId ?? null,
      explicitDay(event) ?? null,
      Date.parse(event.occurredAt),
      event.correctsEventId ?? null,
      JSON.stringify(event),
    );
    this.db.run(
      'INSERT INTO events_text(rowid,body) VALUES (?,?)',
      lastInsertRowid,
      eventText(event),
    );
  }
}

export interface StoredCommand {
  source: string;
  key: string;
  fingerprint: string;
  result: CommandResult;
}

function insertCommand(db: Connection, { source, key, fingerprint, result }: StoredCommand) {
  db.run(
    'INSERT INTO commands(source,key,fingerprint,task,event_id) VALUES (?,?,?,?,?)',
    source,
    key,
    fingerprint,
    JSON.stringify(result.task),
    result.event.id,
  );
}

const commandColumns = `SELECT c.source,c.key,c.fingerprint,c.task,e.document
  FROM commands c JOIN events e ON e.id=c.event_id`;
type CommandRow = Document & Omit<StoredCommand, 'result'> & { task: string };
const readCommand = ({ source, key, fingerprint, task, document }: CommandRow): StoredCommand => ({
  source,
  key,
  fingerprint,
  result: { task: readTask({ document: task }), event: readEvent({ document }) },
});

// Writes go through one connection, one at a time. Reads use another and see only committed data.
export class SqliteWorkStore implements WorkStore {
  private readonly writer: Connection;
  private readonly reader: Connection;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.writer = new Connection(path, false);
    try {
      this.writer.database.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON',
      );
      this.prepare();
      // While another program keeps the file from being written, SQLite opens it only for reading
      // and says nothing. A start that fails here is tried again; one that passes would refuse
      // every record.
      this.writer.database.exec(`BEGIN IMMEDIATE; PRAGMA user_version=${schemaVersion}; ROLLBACK`);
      this.reader = new Connection(path, true);
    } catch (error) {
      this.writer.database.close();
      throw error;
    }
  }

  private prepare() {
    const { user_version: version } = this.writer.get<{ user_version: number }>(
      'PRAGMA user_version',
    )!;
    if (version > schemaVersion)
      throw new JournalVersionError(
        'The journal was written by a newer WID version. Update WID to open it.',
      );
    if (version === schemaVersion) return;
    this.writer.database.exec(
      `BEGIN IMMEDIATE; ${schema} PRAGMA user_version=${schemaVersion}; COMMIT`,
    );
  }

  private exclusive<T>(action: () => Promise<T> | T): Promise<T> {
    const next = this.writes.then(async () => {
      this.writer.database.exec('BEGIN IMMEDIATE');
      try {
        const result = await action();
        this.writer.database.exec('COMMIT');
        return result;
      } catch (error) {
        this.writer.database.exec('ROLLBACK');
        throw error;
      }
    });
    this.writes = next.catch(() => {});
    return next;
  }

  command(
    source: Source,
    key: string,
    fingerprint: string,
    action: (unit: WorkUnit) => Promise<CommandResult>,
  ) {
    return this.exclusive(async () => {
      const prior = this.writer.get<CommandRow>(
        `${commandColumns} WHERE c.source=? AND c.key=?`,
        source.agent,
        key,
      );
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          throw new WorkError('Idempotency key already used with different content.', 409);
        return readCommand(prior).result;
      }
      const result = await action(new SqliteWorkUnit(this.writer));
      insertCommand(this.writer, { source: source.agent, key, fingerprint, result });
      return result;
    });
  }

  // Loads a journal kept by another engine. Events keep their original order.
  import(journal: { tasks: Task[]; events: WorkEvent[]; commands: StoredCommand[] }) {
    return this.exclusive(async () => {
      const unit = new SqliteWorkUnit(this.writer);
      for (const task of journal.tasks) await unit.saveTask(task, true);
      for (const event of journal.events) await unit.append(event);
      for (const command of journal.commands) insertCommand(this.writer, command);
    });
  }

  async commands() {
    return this.reader.all<CommandRow>(`${commandColumns} ORDER BY e.sequence`).map(readCommand);
  }

  private taskFilter({ context, statuses: wanted, text }: TaskFilter) {
    const conditions = ['1'];
    const values: SQLInputValue[] = [];
    if (context) {
      conditions.push('context_key=?');
      values.push(contextKey(context));
    }
    if (wanted) {
      conditions.push('status IN (SELECT value FROM json_each(?))');
      values.push(JSON.stringify(wanted));
    }
    if (text !== undefined) {
      const terms = searchTerms(text);
      if (!terms.length) conditions.push('0');
      else {
        conditions.push('number IN (SELECT rowid FROM tasks_text WHERE tasks_text MATCH ?)');
        values.push(everyTerm(terms));
      }
    }
    return { where: conditions.join(' AND '), values };
  }

  async tasks(filter: TaskFilter = {}, page: Page = { limit: -1, offset: 0 }) {
    const { where, values } = this.taskFilter(filter);
    return this.reader
      .all<Document>(
        `SELECT document FROM tasks WHERE ${where} ORDER BY updated_at DESC, number DESC LIMIT ? OFFSET ?`,
        ...values,
        page.limit,
        page.offset,
      )
      .map(readTask);
  }

  async sessionTasks(sessionIds: readonly string[]) {
    if (!sessionIds.length) return [];
    const wanted = new Map(sessionIds.map((id) => [conversationId(id), id]));
    // The index holds the names, so finding those of the wanted conversations reads no event.
    const names = this.reader
      .all<{ name: string }>(
        'SELECT DISTINCT session_id AS name FROM events WHERE session_id IS NOT NULL',
      )
      .map(({ name }) => name)
      .filter((name) => wanted.has(conversationId(name)));
    return this.reader
      .all<{ name: string; taskId: string }>(
        `SELECT DISTINCT session_id AS name, task_id AS taskId FROM events
         WHERE session_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(names),
      )
      .map(({ name, taskId }) => ({ sessionId: wanted.get(conversationId(name))!, taskId }));
  }

  async tasksById(ids: readonly string[]) {
    return this.reader
      .all<Document>(
        `SELECT document FROM tasks WHERE id IN (SELECT value FROM json_each(?))
         ORDER BY updated_at DESC, number DESC`,
        JSON.stringify(ids),
      )
      .map(readTask);
  }

  async statusCounts(filter: Omit<TaskFilter, 'statuses'> = {}) {
    const { where, values } = this.taskFilter(filter);
    const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<
      Status,
      number
    >;
    for (const row of this.reader.all<{ status: Status; total: number }>(
      `SELECT status, COUNT(*) AS total FROM tasks WHERE ${where} GROUP BY status`,
      ...values,
    ))
      counts[row.status] = row.total;
    return counts;
  }

  async activity(taskIds: readonly string[]) {
    const rows = this.reader.all<{ task_id: string; records: number; document: string | null }>(
      `SELECT recent.task_id, recent.records, latest.document
       FROM (
         SELECT task_id, COUNT(*) AS records,
           MAX(CASE WHEN kind NOT IN (${administrativeKinds.map(() => '?').join(',')}) THEN sequence END) AS last
         FROM events WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id
       ) recent LEFT JOIN events latest ON latest.sequence=recent.last`,
      ...administrativeKinds,
      JSON.stringify(taskIds),
    );
    return new Map<string, TaskActivity>(
      rows.map(({ task_id, records, document }) => [
        task_id,
        { records, ...(document ? { latest: readEvent({ document }) } : {}) },
      ]),
    );
  }

  async task(id: string) {
    const row = this.reader.get<Document>('SELECT document FROM tasks WHERE id=?', id);
    return row && readTask(row);
  }

  async event(id: string) {
    const row = this.reader.get<Document>('SELECT document FROM events WHERE id=?', id);
    return row && readEvent(row);
  }

  async events(taskId?: string) {
    const rows = taskId
      ? this.reader.all<Document>(
          'SELECT document FROM events WHERE task_id=? ORDER BY sequence',
          taskId,
        )
      : this.reader.all<Document>('SELECT document FROM events ORDER BY sequence');
    return rows.map(readEvent);
  }

  async eventsBetween(range: DayRange, context?: string) {
    const { from, until } = instantRange(range);
    return this.reader
      .all<Document>(
        `WITH ranged AS (
           SELECT sequence,id,corrects_event_id FROM events WHERE explicit_day BETWEEN ? AND ?
           UNION ALL
           SELECT sequence,id,corrects_event_id FROM events
             WHERE explicit_day IS NULL AND occurred_ms>=? AND occurred_ms<?
         )
         SELECT document FROM events WHERE sequence IN (
           SELECT sequence FROM ranged
           UNION SELECT e.sequence FROM ranged r JOIN events e ON e.corrects_event_id=r.id
           UNION SELECT e.sequence FROM ranged r JOIN events e ON e.id=r.corrects_event_id
         ) ${context ? 'AND task_id IN (SELECT id FROM tasks WHERE context_key=?)' : ''}
         ORDER BY sequence`,
        range.firstDay,
        range.lastDay,
        from,
        until,
        ...(context ? [contextKey(context)] : []),
      )
      .map(readEvent);
  }

  async search(text: string, filter: HistoryFilter, page: Page): Promise<HistoryMatches> {
    const terms = searchTerms(text);
    if (!terms.length) return { total: 0, events: [] };
    const conditions = [
      `(e.sequence IN (SELECT rowid FROM events_text WHERE events_text MATCH ?)
        OR (e.kind='planned' AND t.number IN (SELECT rowid FROM tasks_text WHERE tasks_text MATCH ?)))`,
      // A replaced fact is found through its correction.
      'NOT EXISTS (SELECT 1 FROM events c WHERE c.corrects_event_id=e.id)',
    ];
    const values: SQLInputValue[] = [everyTerm(terms), everyTerm(terms)];
    if (filter.context) {
      conditions.push('t.context_key=?');
      values.push(contextKey(filter.context));
    }
    if (filter.agent) {
      conditions.push('e.agent=?');
      values.push(filter.agent);
    }
    if (filter.days) {
      const { from, until } = instantRange(filter.days);
      conditions.push(
        `CASE WHEN e.explicit_day IS NULL THEN e.occurred_ms>=? AND e.occurred_ms<?
          ELSE e.explicit_day>=? AND e.explicit_day<=? END`,
      );
      values.push(from, until, filter.days.firstDay, filter.days.lastDay);
    }
    const source = `FROM events e JOIN tasks t ON t.id=e.task_id WHERE ${conditions.join(' AND ')}`;
    return {
      total: this.reader.get<{ total: number }>(`SELECT COUNT(*) AS total ${source}`, ...values)!
        .total,
      events: this.reader
        .all<Document>(
          `SELECT e.document ${source}
           ORDER BY COALESCE(e.explicit_day, strftime('%Y-%m-%d', e.occurred_ms/1000, 'unixepoch')) DESC,
             e.sequence DESC LIMIT ? OFFSET ?`,
          ...values,
          page.limit,
          page.offset,
        )
        .map(readEvent),
    };
  }

  async lastRecords() {
    const rows = this.reader.all<{ agent: string; recordedAt: string }>(
      `SELECT agent, json_extract(document,'$.recordedAt') AS recordedAt FROM events
         WHERE sequence IN (SELECT MAX(sequence) FROM events GROUP BY agent)`,
    );
    return new Map(rows.map(({ agent, recordedAt }) => [agent, recordedAt]));
  }

  async revision() {
    return (
      this.reader.get<{ value: number | null }>('SELECT MAX(sequence) AS value FROM events')!
        .value ?? 0
    );
  }

  // The first damaged page is enough to refuse the file and point to a backup.
  verify() {
    const { quick_check: result } = this.reader.get<{ quick_check: string }>(
      'PRAGMA quick_check(1)',
    )!;
    if (result !== 'ok')
      throw new JournalDamageError('The journal database failed its integrity check.');
  }

  // A consistent copy taken while the journal stays available.
  copyTo(path: string) {
    this.reader.run('VACUUM INTO ?', path);
  }

  async close() {
    await this.writes;
    this.reader.database.close();
    this.writer.database.close();
  }
}
