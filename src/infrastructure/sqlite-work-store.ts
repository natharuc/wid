import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type {
  DayRange,
  HistoryFilter,
  HistoryMatches,
  Journal,
  MessageRange,
  Page,
  TaskActivity,
  TaskFilter,
  WorkUnit,
} from '../application/ports.js';
import { contextKey } from '../domain/context.js';
import { conversationId } from '../domain/conversation-id.js';
import { searchedIdentifier, type Identifier } from '../domain/identifier.js';
import type { Message, NewMessage } from '../domain/message.js';
import { eventText, searchTerms, taskText } from '../domain/search.js';
import {
  statuses,
  type CommandResult,
  type NewEvent,
  type NewTask,
  type Source,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';
import {
  administrativeKinds,
  alreadyCorrected,
  eventDocument,
  explicitDay,
  firstResult,
  instantRange,
  messageColumns,
  messageConditions,
  readEvent,
  readMessage,
  readTask,
  requireSameCommand,
  requireSameMessage,
  storedResult,
  taskDocument,
  type MessageRow,
  type StoredCommand,
  type StoredMessage,
} from './journal-records.js';
import { prepareJournal, verifyJournal } from './journal-schema.js';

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

const taskColumns = 'id,guid,document';
type TaskRow = { id: number; guid: string | null; document: string };
const toTask = ({ id, guid, document }: TaskRow) => readTask(id, guid, JSON.parse(document));

const eventColumns = 'id,guid,task_id,corrects_event_id,document';
type EventRow = {
  id: number;
  guid: string | null;
  task_id: number;
  corrects_event_id: number | null;
  document: string;
};
const toEvent = ({ id, guid, task_id, corrects_event_id, document }: EventRow) =>
  readEvent(id, guid, task_id, corrects_event_id, JSON.parse(document));

const commandColumns = `source,key,fingerprint,event_id AS eventId,status,context,
  reference_count AS referenceCount`;

const everyTerm = (terms: readonly string[]) => terms.map((term) => `"${term}"*`).join(' ');
const nameColumn = (id: Identifier) => (typeof id === 'number' ? 'id' : 'guid');

// SQLite gives the number, except to a record of another journal, which already has one.
function insertTask(db: Connection, task: NewTask & { id?: number }): Task {
  const id = Number(
    db.run(
      'INSERT INTO tasks(id,guid,context_key,status,updated_at,document) VALUES (?,?,?,?,?,?)',
      task.id ?? null,
      task.guid ?? null,
      contextKey(task.context),
      task.status,
      task.updatedAt,
      JSON.stringify(taskDocument(task)),
    ).lastInsertRowid,
  );
  const stored = { ...task, id };
  db.run('INSERT INTO tasks_text(rowid,body) VALUES (?,?)', id, taskText(stored));
  return stored;
}

function insertEvent(db: Connection, event: NewEvent & { id?: number }): WorkEvent {
  const id = Number(
    db.run(
      `INSERT INTO events
        (id,guid,task_id,kind,agent,session_id,explicit_day,occurred_ms,corrects_event_id,document)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      event.id ?? null,
      event.guid ?? null,
      event.taskId,
      event.kind,
      event.source.agent,
      event.source.sessionId ?? null,
      explicitDay(event) ?? null,
      Date.parse(event.occurredAt),
      event.correctsEventId ?? null,
      JSON.stringify(eventDocument(event)),
    ).lastInsertRowid,
  );
  const stored = { ...event, id };
  db.run('INSERT INTO events_text(rowid,body) VALUES (?,?)', id, eventText(stored));
  return stored;
}

function insertCommand(db: Connection, command: StoredCommand) {
  db.run(
    `INSERT INTO commands(source,key,fingerprint,event_id,status,context,reference_count)
     VALUES (?,?,?,?,?,?,?)`,
    command.source,
    command.key,
    command.fingerprint,
    command.eventId,
    command.status,
    command.context,
    command.referenceCount,
  );
}

function insertMessage(
  db: Connection,
  message: NewMessage & { id?: number },
  key: string,
): Message {
  const { source, sentAt, taskId, text } = message;
  const { lastInsertRowid } = db.run(
    'INSERT INTO messages(id,task_id,agent,session_id,sent_at,text,key) VALUES (?,?,?,?,?,?,?)',
    message.id ?? null,
    taskId,
    source.agent,
    source.sessionId ?? null,
    sentAt,
    text,
    key,
  );
  return { ...message, id: Number(lastInsertRowid) };
}

class SqliteWorkUnit implements WorkUnit {
  constructor(private readonly db: Connection) {}
  async task(id: Identifier) {
    const row = this.db.get<TaskRow>(
      `SELECT ${taskColumns} FROM tasks WHERE ${nameColumn(id)}=?`,
      id,
    );
    return row && toTask(row);
  }
  async addTask(task: NewTask) {
    return insertTask(this.db, task);
  }
  async saveTask(task: Task) {
    this.db.run(
      'UPDATE tasks SET context_key=?,status=?,updated_at=?,document=? WHERE id=?',
      contextKey(task.context),
      task.status,
      task.updatedAt,
      JSON.stringify(taskDocument(task)),
      task.id,
    );
    this.db.run('DELETE FROM tasks_text WHERE rowid=?', task.id);
    this.db.run('INSERT INTO tasks_text(rowid,body) VALUES (?,?)', task.id, taskText(task));
  }
  async event(id: Identifier) {
    const row = this.db.get<EventRow>(
      `SELECT ${eventColumns} FROM events WHERE ${nameColumn(id)}=?`,
      id,
    );
    return row && toEvent(row);
  }
  async events(taskId: number) {
    return this.db
      .all<EventRow>(`SELECT ${eventColumns} FROM events WHERE task_id=? ORDER BY id`, taskId)
      .map(toEvent);
  }
  async append(event: NewEvent) {
    if (
      event.correctsEventId &&
      this.db.get('SELECT 1 FROM events WHERE corrects_event_id=?', event.correctsEventId)
    )
      throw alreadyCorrected();
    return insertEvent(this.db, event);
  }
}

// Writes go through one connection, one at a time. Reads use another and see only committed data.
export class SqliteWorkStore implements Journal {
  private readonly writer: Connection;
  private readonly reader: Connection;
  private writes: Promise<unknown> = Promise.resolve();

  // `keep` is the place for a copy of the journal when this version changes its format.
  constructor(path: string, keep?: string) {
    this.writer = new Connection(path, false);
    try {
      this.writer.database.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      prepareJournal(this.writer.database, keep);
      this.reader = new Connection(path, true);
    } catch (error) {
      this.writer.database.close();
      throw error;
    }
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
      const unit = new SqliteWorkUnit(this.writer);
      const prior = this.writer.get<StoredCommand & Row>(
        `SELECT ${commandColumns} FROM commands WHERE source=? AND key=?`,
        source.agent,
        key,
      );
      if (prior) {
        requireSameCommand(prior, fingerprint);
        const event = (await unit.event(prior.eventId))!;
        return firstResult(prior, (await unit.task(event.taskId))!, event);
      }
      const result = await action(unit);
      insertCommand(this.writer, {
        source: source.agent,
        key,
        fingerprint,
        ...storedResult(result),
      });
      return result;
    });
  }

  // Loads a journal that another engine kept. Everything keeps its number.
  import(journal: {
    tasks: Task[];
    events: WorkEvent[];
    commands: StoredCommand[];
    messages: StoredMessage[];
  }) {
    return this.exclusive(() => {
      for (const task of journal.tasks) insertTask(this.writer, task);
      for (const event of journal.events) insertEvent(this.writer, event);
      for (const command of journal.commands) insertCommand(this.writer, command);
      for (const { key, ...message } of journal.messages) insertMessage(this.writer, message, key);
    });
  }

  async commands() {
    return this.reader
      .all<StoredCommand & Row>(`SELECT ${commandColumns} FROM commands ORDER BY event_id`)
      .map((command) => ({ ...command }));
  }

  async storedMessages(): Promise<StoredMessage[]> {
    return this.reader
      .all<MessageRow & { key: string }>(`SELECT ${messageColumns},key FROM messages ORDER BY id`)
      .map((row) => ({ ...readMessage(row), key: row.key }));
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
    const named = searchedIdentifier(text) ?? null;
    const isNamed = `${nameColumn(named ?? 0)} IS ?`;
    if (text !== undefined) {
      const terms = searchTerms(text);
      if (!terms.length) conditions.push('0');
      else {
        conditions.push(
          `(${isNamed} OR id IN (SELECT rowid FROM tasks_text WHERE tasks_text MATCH ?))`,
        );
        values.push(named, everyTerm(terms));
      }
    }
    return { where: conditions.join(' AND '), values, isNamed, named };
  }

  async tasks(filter: TaskFilter = {}, page: Page = { limit: -1, offset: 0 }) {
    const { where, values, isNamed, named } = this.taskFilter(filter);
    return this.reader
      .all<TaskRow>(
        `SELECT ${taskColumns} FROM tasks WHERE ${where}
         ORDER BY ${named ? `${isNamed} DESC,` : ''} updated_at DESC, id DESC LIMIT ? OFFSET ?`,
        ...values,
        ...(named ? [named] : []),
        page.limit,
        page.offset,
      )
      .map(toTask);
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
      .all<{ name: string; taskId: number }>(
        `SELECT DISTINCT session_id AS name, task_id AS taskId FROM events
         WHERE session_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(names),
      )
      .map(({ name, taskId }) => ({ sessionId: wanted.get(conversationId(name))!, taskId }));
  }

  async tasksById(ids: readonly Identifier[]) {
    const wanted = JSON.stringify(ids);
    return this.reader
      .all<TaskRow>(
        `SELECT ${taskColumns} FROM tasks
         WHERE id IN (SELECT value FROM json_each(?)) OR guid IN (SELECT value FROM json_each(?))
         ORDER BY updated_at DESC, id DESC`,
        wanted,
        wanted,
      )
      .map(toTask);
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

  async activity(taskIds: readonly number[]) {
    const rows = this.reader.all<Partial<EventRow> & { of: number; records: number }>(
      `SELECT recent.of, recent.records, latest.*
       FROM (
         SELECT task_id AS of, COUNT(*) AS records,
           MAX(CASE WHEN kind NOT IN (${administrativeKinds.map(() => '?').join(',')}) THEN id END) AS last
         FROM events WHERE task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id
       ) recent LEFT JOIN (SELECT ${eventColumns} FROM events) latest ON latest.id=recent.last`,
      ...administrativeKinds,
      JSON.stringify(taskIds),
    );
    return new Map<number, TaskActivity>(
      rows.map(({ of, records, ...latest }) => [
        of,
        { records, ...(latest.id ? { latest: toEvent(latest as EventRow) } : {}) },
      ]),
    );
  }

  task(id: Identifier) {
    return new SqliteWorkUnit(this.reader).task(id);
  }

  event(id: Identifier) {
    return new SqliteWorkUnit(this.reader).event(id);
  }

  async events(taskId?: number) {
    return taskId
      ? new SqliteWorkUnit(this.reader).events(taskId)
      : this.reader.all<EventRow>(`SELECT ${eventColumns} FROM events ORDER BY id`).map(toEvent);
  }

  async eventsBetween(range: DayRange, context?: string) {
    const { from, until } = instantRange(range);
    return this.reader
      .all<EventRow>(
        `WITH ranged AS (
           SELECT id,corrects_event_id FROM events WHERE explicit_day BETWEEN ? AND ?
           UNION ALL
           SELECT id,corrects_event_id FROM events
             WHERE explicit_day IS NULL AND occurred_ms>=? AND occurred_ms<?
         )
         SELECT ${eventColumns} FROM events WHERE id IN (
           SELECT id FROM ranged
           UNION SELECT corrects_event_id FROM ranged
           UNION SELECT e.id FROM ranged r JOIN events e ON e.corrects_event_id=r.id
         ) ${context ? 'AND task_id IN (SELECT id FROM tasks WHERE context_key=?)' : ''}
         ORDER BY id`,
        range.firstDay,
        range.lastDay,
        from,
        until,
        ...(context ? [contextKey(context)] : []),
      )
      .map(toEvent);
  }

  async search(text: string, filter: HistoryFilter, page: Page): Promise<HistoryMatches> {
    const terms = searchTerms(text);
    if (!terms.length) return { total: 0, events: [] };
    const conditions = [
      `(e.id IN (SELECT rowid FROM events_text WHERE events_text MATCH ?)
        OR (e.kind='planned' AND t.id IN (SELECT rowid FROM tasks_text WHERE tasks_text MATCH ?)))`,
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
        .all<EventRow>(
          `SELECT ${eventColumns
            .split(',')
            .map((column) => `e.${column}`)
            .join(',')} ${source}
           ORDER BY COALESCE(e.explicit_day, strftime('%Y-%m-%d', e.occurred_ms/1000, 'unixepoch')) DESC,
             e.id DESC LIMIT ? OFFSET ?`,
          ...values,
          page.limit,
          page.offset,
        )
        .map(toEvent),
    };
  }

  async lastRecords() {
    const rows = this.reader.all<{ agent: string; recordedAt: string }>(
      `SELECT agent, json_extract(document,'$.recordedAt') AS recordedAt FROM events
         WHERE id IN (SELECT MAX(id) FROM events GROUP BY agent)`,
    );
    return new Map(rows.map(({ agent, recordedAt }) => [agent, recordedAt]));
  }

  async revision() {
    return this.reader.get<{ value: number }>(
      `SELECT COALESCE((SELECT MAX(id) FROM events),0)
         +COALESCE((SELECT MAX(id) FROM messages),0) AS value`,
    )!.value;
  }

  addMessage(message: NewMessage, key: string, { since, most }: { since: string; most: number }) {
    return this.exclusive(async () => {
      const prior = this.writer.get<MessageRow>(
        `SELECT ${messageColumns} FROM messages WHERE agent=? AND key=?`,
        message.source.agent,
        key,
      );
      if (prior) return requireSameMessage(readMessage(prior), message);
      if ((await this.countMessages({ taskId: message.taskId, since })) >= most) return undefined;
      return insertMessage(this.writer, message, key);
    });
  }

  private messageRange(range: MessageRange) {
    const conditions = messageConditions(range);
    return {
      where: ['1', ...conditions.map(({ condition }) => `${condition}?`)].join(' AND '),
      values: conditions.map(({ value }) => value),
    };
  }

  async messages(range: MessageRange, limit = -1) {
    const { where, values } = this.messageRange(range);
    return this.reader
      .all<MessageRow>(
        `SELECT ${messageColumns} FROM messages WHERE ${where} ORDER BY id DESC LIMIT ?`,
        ...values,
        limit,
      )
      .map(readMessage)
      .reverse();
  }

  async countMessages(range: MessageRange) {
    const { where, values } = this.messageRange(range);
    return this.reader.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM messages WHERE ${where}`,
      ...values,
    )!.total;
  }

  // A copy does not know the numbers that were given after it. A conversation can still name one of
  // them, so nothing else gets it.
  skipNumbers() {
    this.writer.database.exec(`BEGIN IMMEDIATE;
      INSERT INTO sqlite_sequence(name,seq)
        SELECT value,0 FROM json_each('["tasks","events","messages"]')
        WHERE value NOT IN (SELECT name FROM sqlite_sequence);
      UPDATE sqlite_sequence SET seq=seq+CASE name WHEN 'tasks' THEN 1000 ELSE 10000 END;
      COMMIT`);
  }

  verify() {
    verifyJournal(this.reader.database);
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
