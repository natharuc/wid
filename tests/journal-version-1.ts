import { DatabaseSync } from 'node:sqlite';
import type { Database } from '../src/infrastructure/database.js';
import { eventText, taskText } from '../src/domain/search.js';
import type { Task, WorkEvent } from '../src/domain/work.js';
import records from './journal-version-1.json' with { type: 'json' };

// A small journal that WID 0.13 wrote, with the commands that made it. The second task is as early
// versions left it, without a context.
export const version1 = records;

const sqliteSchema = `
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
PRAGMA user_version=1;
`;

export function writeVersion1Sqlite(path: string) {
  const database = new DatabaseSync(path);
  database.exec(`PRAGMA journal_mode=WAL; ${sqliteSchema}`);
  const insert = (sql: string, items: readonly unknown[]) =>
    database.prepare(sql).run(JSON.stringify(items));
  insert(
    `INSERT INTO tasks(number,id,context_key,status,updated_at,document)
     SELECT key+1, value->>'id', lower(COALESCE(value->>'context','OUTROS')), value->>'status',
       value->>'updatedAt', value FROM json_each(?)`,
    records.tasks,
  );
  insert(
    `INSERT INTO events(sequence,id,task_id,kind,agent,session_id,explicit_day,occurred_ms,
       corrects_event_id,document)
     SELECT key+1, value->>'id', value->>'taskId', value->>'kind', value->>'$.source.agent',
       value->>'$.source.sessionId', COALESCE(value->>'$.effort.day', value->>'$.work.day'),
       unixepoch(value->>'occurredAt')*1000, value->>'correctsEventId', value FROM json_each(?)`,
    records.events,
  );
  insert(
    `INSERT INTO commands(source,key,fingerprint,task,event_id)
     SELECT value->>'source', value->>'key', value->>'fingerprint', value->'task',
       value->>'eventId' FROM json_each(?)`,
    records.commands,
  );
  const text = (table: string, bodies: string[]) =>
    insert(`INSERT INTO ${table}(rowid,body) SELECT key+1, value FROM json_each(?)`, bodies);
  text(
    'tasks_text',
    records.tasks.map((task) => taskText(task as unknown as Task)),
  );
  text(
    'events_text',
    records.events.map((event) => eventText(event as unknown as WorkEvent)),
  );
  database.close();
}

export async function writeVersion1Postgres(database: Database) {
  for (const statement of [
    `CREATE TABLE wid_tasks (id uuid PRIMARY KEY, document jsonb NOT NULL)`,
    `CREATE TABLE wid_events (id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES wid_tasks(id), document jsonb NOT NULL)`,
    `ALTER TABLE wid_events ADD COLUMN sequence bigint GENERATED ALWAYS AS IDENTITY`,
    `CREATE INDEX wid_events_task ON wid_events(task_id)`,
    `CREATE UNIQUE INDEX wid_event_correction ON wid_events ((document->>'correctsEventId')) WHERE document->>'correctsEventId' IS NOT NULL`,
    `CREATE TABLE wid_commands (source text NOT NULL, key text NOT NULL, fingerprint text NOT NULL, result jsonb, PRIMARY KEY(source,key))`,
  ])
    await database.query(statement);
  for (const task of records.tasks)
    await database.query('INSERT INTO wid_tasks(id,document) VALUES ($1,$2)', [
      task.id,
      JSON.stringify(task),
    ]);
  for (const event of records.events)
    await database.query('INSERT INTO wid_events(id,task_id,document) VALUES ($1,$2,$3)', [
      event.id,
      event.taskId,
      JSON.stringify(event),
    ]);
  for (const { source, key, fingerprint, task, eventId } of records.commands)
    await database.query(
      'INSERT INTO wid_commands(source,key,fingerprint,result) VALUES ($1,$2,$3,$4)',
      [
        source,
        key,
        fingerprint,
        JSON.stringify({ task, event: records.events.find(({ id }) => id === eventId) }),
      ],
    );
}
