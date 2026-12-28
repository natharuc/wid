import { mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONTEXT } from '../domain/context.js';

export class JournalVersionError extends Error {}
export class JournalDamageError extends Error {}

const version = 2;

// `document` holds what no query needs. The numbers are only in their own columns. A task or record
// from before version 2 also has a `guid`, the name that agents and links used for it.
const tables = `
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT,
  context_key TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  document TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX tasks_guid ON tasks(guid) WHERE guid IS NOT NULL;
CREATE INDEX tasks_updated ON tasks(updated_at);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT,
  explicit_day TEXT,
  occurred_ms INTEGER NOT NULL,
  corrects_event_id INTEGER REFERENCES events(id),
  document TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX events_guid ON events(guid) WHERE guid IS NOT NULL;
CREATE UNIQUE INDEX events_correction ON events(corrects_event_id)
  WHERE corrects_event_id IS NOT NULL;
CREATE INDEX events_task ON events(task_id);
CREATE INDEX events_day ON events(explicit_day, occurred_ms);
CREATE INDEX events_session ON events(session_id) WHERE session_id IS NOT NULL;
CREATE TABLE commands (
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES events(id),
  status TEXT NOT NULL,
  context TEXT NOT NULL,
  reference_count INTEGER NOT NULL,
  PRIMARY KEY (source, key)
) STRICT, WITHOUT ROWID;
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  agent TEXT NOT NULL,
  session_id TEXT,
  sent_at TEXT NOT NULL,
  text TEXT NOT NULL,
  key TEXT NOT NULL,
  UNIQUE (agent, key)
) STRICT;
CREATE INDEX messages_task ON messages(task_id);
${['events', 'messages']
  .flatMap((table) =>
    ['UPDATE', 'DELETE'].map(
      (change) => `CREATE TRIGGER ${table}_keep_${change.toLowerCase()} BEFORE ${change} ON ${table}
BEGIN SELECT RAISE(ABORT, 'Journal ${table} are append-only.'); END;`,
    ),
  )
  .join('\n')}
`;
const textTables = `
CREATE VIRTUAL TABLE tasks_text USING fts5(
  body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE events_text USING fts5(
  body, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2'
);
`;

// Version 1 joined everything by GUID and kept a copy of the whole task with each command. Its row
// numbers become the numbers of the tasks and records, so the text tables stay as they are.
const copyVersion1 = `
DROP INDEX tasks_updated;
DROP INDEX events_task;
DROP INDEX events_day;
DROP INDEX events_session;
ALTER TABLE tasks RENAME TO earlier_tasks;
ALTER TABLE events RENAME TO earlier_events;
ALTER TABLE commands RENAME TO earlier_commands;
${tables}
INSERT INTO tasks(id,guid,context_key,status,updated_at,document)
  SELECT number,id,context_key,status,updated_at,json_remove(document,'$.id')
  FROM earlier_tasks ORDER BY number;
INSERT INTO events(id,guid,task_id,kind,agent,session_id,explicit_day,occurred_ms,
    corrects_event_id,document)
  SELECT e.sequence,e.id,t.number,e.kind,e.agent,e.session_id,e.explicit_day,e.occurred_ms,
    o.sequence,json_remove(e.document,'$.id','$.taskId','$.correctsEventId')
  FROM earlier_events e JOIN earlier_tasks t ON t.id=e.task_id
    LEFT JOIN earlier_events o ON o.id=e.corrects_event_id
  ORDER BY e.sequence;
INSERT INTO commands(source,key,fingerprint,event_id,status,context,reference_count)
  SELECT c.source,c.key,c.fingerprint,e.sequence,c.task->>'$.status',
    COALESCE(c.task->>'$.context','${DEFAULT_CONTEXT}'),json_array_length(c.task,'$.references')
  FROM earlier_commands c JOIN earlier_events e ON e.id=c.event_id;
`;
const sameCounts = [
  ['COUNT(*)', 'tasks'],
  ['COUNT(*)', 'events'],
  ['COUNT(corrects_event_id)', 'events'],
  ['COUNT(*)', 'commands'],
]
  .map(([count, name]) => `(SELECT ${count} FROM ${name})=(SELECT ${count} FROM earlier_${name})`)
  .join(' AND ');
const dropVersion1 = `
DROP TABLE earlier_commands;
DROP TABLE earlier_events;
DROP TABLE earlier_tasks;
`;

// The first damaged page is enough to refuse the file and point to a backup.
export function verifyJournal(database: DatabaseSync) {
  const { quick_check: result } = database.prepare('PRAGMA quick_check(1)').get() as {
    quick_check: string;
  };
  if (result !== 'ok')
    throw new JournalDamageError('The journal database failed its integrity check.');
}

// Creates an empty journal, or brings an earlier one to this version. Both happen completely or not
// at all. `keep` is the place for a copy in the earlier format, to go back to an earlier WID.
export function prepareJournal(database: DatabaseSync, keep?: string) {
  const { user_version: found } = database.prepare('PRAGMA user_version').get() as {
    user_version: number;
  };
  if (found > version)
    throw new JournalVersionError(
      'The journal was written by a newer WID version. Update WID to open it.',
    );
  if (found === 0)
    database.exec(
      `BEGIN IMMEDIATE; ${tables} ${textTables} PRAGMA user_version=${version}; COMMIT`,
    );
  else if (found < version) upgradeVersion1(database, keep);
  // While another program keeps the file from being written, SQLite opens it only for reading and
  // says nothing. A start that fails here is tried again; one that passes would refuse every
  // record.
  database.exec(`BEGIN IMMEDIATE; PRAGMA user_version=${version}; ROLLBACK`);
}

function upgradeVersion1(database: DatabaseSync, keep?: string) {
  verifyJournal(database);
  if (keep) {
    mkdirSync(dirname(keep), { recursive: true });
    rmSync(keep, { force: true });
    database.prepare('VACUUM INTO ?').run(keep);
  }
  database.exec(`PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE; ${copyVersion1}`);
  const { complete } = database.prepare(`SELECT ${sameCounts} AS complete`).get() as {
    complete: number;
  };
  if (!complete || database.prepare('PRAGMA foreign_key_check').all().length)
    throw new JournalDamageError('The journal has records that do not fit together.');
  database.exec(`${dropVersion1} PRAGMA user_version=${version}; COMMIT; PRAGMA foreign_keys=ON`);
  try {
    // Gives back the space of the earlier tables. The journal is complete without this.
    database.exec('VACUUM');
  } catch {
    // For example on a full disk.
  }
}
