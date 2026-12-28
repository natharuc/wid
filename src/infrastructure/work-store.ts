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
import type { NewMessage } from '../domain/message.js';
import { eventText, matchesTerms, searchTerms, taskText } from '../domain/search.js';
import { eventDay } from '../domain/work-digest.js';
import {
  statuses,
  type CommandResult,
  type NewEvent,
  type NewTask,
  type Source,
  type Status,
  type Task,
} from '../domain/work.js';
import type { Database, Queryable } from './database.js';
import {
  administrativeKinds,
  alreadyCorrected,
  eventDocument,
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
  type EventDocument,
  type MessageRow,
  type StoredCommand,
  type StoredMessage,
  type TaskDocument,
} from './journal-records.js';

const taskColumns = 'id,guid,document';
type TaskRow = { id: number; guid: string | null; document: TaskDocument };
const toTask = ({ id, guid, document }: TaskRow) => readTask(id, guid, document);

const eventColumns = 'id,guid,task_id,corrects_event_id,document';
type EventRow = {
  id: number;
  guid: string | null;
  task_id: number;
  corrects_event_id: number | null;
  document: EventDocument;
};
const toEvent = ({ id, guid, task_id, corrects_event_id, document }: EventRow) =>
  readEvent(id, guid, task_id, corrects_event_id, document);

const commandColumns = `source,key,fingerprint,event_id AS "eventId",status,context,
  reference_count AS "referenceCount"`;
const explicitDay = "COALESCE(document->'effort'->>'day',document->'work'->>'day')";
const newestFirst = "ORDER BY document->>'updatedAt' DESC, id DESC";
const nameColumn = (id: Identifier) => (typeof id === 'number' ? 'id' : 'guid');

class SqlReader {
  constructor(protected readonly db: Queryable) {}
  protected async rows<T>(sql: string, values: unknown[] = []) {
    return (await this.db.query<T>(sql, values)).rows;
  }
  async event(id: Identifier) {
    const [row] = await this.rows<EventRow>(
      `SELECT ${eventColumns} FROM wid_events WHERE ${nameColumn(id)}=$1`,
      [id],
    );
    return row && toEvent(row);
  }
  async events(taskId?: number) {
    return (
      await this.rows<EventRow>(
        `SELECT ${eventColumns} FROM wid_events ${taskId ? 'WHERE task_id=$1' : ''} ORDER BY id`,
        taskId ? [taskId] : [],
      )
    ).map(toEvent);
  }
  protected async findTask(id: Identifier, lock = '') {
    const [row] = await this.rows<TaskRow>(
      `SELECT ${taskColumns} FROM wid_tasks WHERE ${nameColumn(id)}=$1 ${lock}`,
      [id],
    );
    return row && toTask(row);
  }
  protected messageRange(range: MessageRange) {
    const conditions = messageConditions(range);
    return {
      where: ['true', ...conditions.map(({ condition }, at) => `${condition}$${at + 1}`)].join(
        ' AND ',
      ),
      values: conditions.map(({ value }) => value),
    };
  }
  async countMessages(range: MessageRange) {
    const { where, values } = this.messageRange(range);
    const [{ total }] = await this.rows<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM wid_messages WHERE ${where}`,
      values,
    );
    return total;
  }
}

class SqlWorkUnit extends SqlReader implements WorkUnit {
  task(id: Identifier) {
    return this.findTask(id, 'FOR UPDATE');
  }
  async addTask(task: NewTask) {
    const [row] = await this.rows<TaskRow>(
      `INSERT INTO wid_tasks(document) VALUES ($1) RETURNING ${taskColumns}`,
      [JSON.stringify(taskDocument(task))],
    );
    return toTask(row);
  }
  async saveTask(task: Task) {
    await this.rows('UPDATE wid_tasks SET document=$2 WHERE id=$1', [
      task.id,
      JSON.stringify(taskDocument(task)),
    ]);
  }
  async append(event: NewEvent) {
    if (
      event.correctsEventId &&
      (
        await this.rows('SELECT id FROM wid_events WHERE corrects_event_id=$1', [
          event.correctsEventId,
        ])
      ).length
    )
      throw alreadyCorrected();
    const [row] = await this.rows<EventRow>(
      `INSERT INTO wid_events(task_id,corrects_event_id,document) VALUES ($1,$2,$3)
       RETURNING ${eventColumns}`,
      [event.taskId, event.correctsEventId ?? null, JSON.stringify(eventDocument(event))],
    );
    return toEvent(row);
  }
}

export class SqlWorkStore extends SqlReader implements Journal {
  constructor(private readonly database: Database) {
    super(database);
  }
  command(
    source: Source,
    key: string,
    fingerprint: string,
    action: (unit: WorkUnit) => Promise<CommandResult>,
  ) {
    return this.database.transaction(async (tx) => {
      const unit = new SqlWorkUnit(tx);
      const claimed = await tx.query(
        'INSERT INTO wid_commands(source,key,fingerprint) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key',
        [source.agent, key, fingerprint],
      );
      if (!claimed.rows.length) {
        const [prior] = (
          await tx.query<StoredCommand>(
            `SELECT ${commandColumns} FROM wid_commands WHERE source=$1 AND key=$2`,
            [source.agent, key],
          )
        ).rows;
        requireSameCommand(prior, fingerprint);
        const event = (await unit.event(prior.eventId))!;
        return firstResult(prior, (await unit.task(event.taskId))!, event);
      }
      const result = await action(unit);
      const { eventId, status, context, referenceCount } = storedResult(result);
      await tx.query(
        `UPDATE wid_commands SET event_id=$3,status=$4,context=$5,reference_count=$6
         WHERE source=$1 AND key=$2`,
        [source.agent, key, eventId, status, context, referenceCount],
      );
      return result;
    });
  }
  commands() {
    return this.rows<StoredCommand>(`SELECT ${commandColumns} FROM wid_commands ORDER BY event_id`);
  }
  async storedMessages(): Promise<StoredMessage[]> {
    return (
      await this.rows<MessageRow & { key: string }>(
        `SELECT ${messageColumns},key FROM wid_messages ORDER BY id`,
      )
    ).map((row) => ({ ...readMessage(row), key: row.key }));
  }
  async tasks({ context, statuses: wanted, text }: TaskFilter = {}, page?: Page) {
    const terms = text === undefined ? undefined : searchTerms(text);
    const named = searchedIdentifier(text);
    const isNamed = ({ id, guid }: Task) => named !== undefined && (id === named || guid === named);
    const tasks = (await this.rows<TaskRow>(`SELECT ${taskColumns} FROM wid_tasks ${newestFirst}`))
      .map(toTask)
      .filter(
        (task) =>
          (!context || contextKey(task.context) === contextKey(context)) &&
          (!wanted || wanted.includes(task.status)) &&
          (!terms || isNamed(task) || (terms.length > 0 && matchesTerms(taskText(task), terms))),
      )
      .sort((left, right) => Number(isNamed(right)) - Number(isNamed(left)));
    return page ? tasks.slice(page.offset, page.offset + page.limit) : tasks;
  }
  async tasksById(ids: readonly Identifier[]) {
    return (
      await this.rows<TaskRow>(
        `SELECT ${taskColumns} FROM wid_tasks
         WHERE id=ANY($1::int[]) OR guid=ANY($2::uuid[]) ${newestFirst}`,
        [ids.filter((id) => typeof id === 'number'), ids.filter((id) => typeof id === 'string')],
      )
    ).map(toTask);
  }
  async statusCounts(filter: Omit<TaskFilter, 'statuses'> = {}) {
    const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<
      Status,
      number
    >;
    for (const task of await this.tasks(filter)) counts[task.status]++;
    return counts;
  }
  async activity(taskIds: readonly number[]) {
    const rows = await this.rows<Partial<EventRow> & { of: number; records: number }>(
      `SELECT recent.of, recent.records::int AS records, latest.*
       FROM (
         SELECT task_id AS of, COUNT(*) AS records,
           MAX(id) FILTER (WHERE NOT document->>'kind'=ANY($2::text[])) AS last
         FROM wid_events WHERE task_id=ANY($1::int[]) GROUP BY task_id
       ) recent LEFT JOIN (SELECT ${eventColumns} FROM wid_events) latest ON latest.id=recent.last`,
      [taskIds, administrativeKinds],
    );
    return new Map<number, TaskActivity>(
      rows.map(({ of, records, ...latest }) => [
        of,
        { records, ...(latest.id ? { latest: toEvent(latest as EventRow) } : {}) },
      ]),
    );
  }
  task(id: Identifier) {
    return this.findTask(id);
  }
  async eventsBetween(range: DayRange, context?: string) {
    const { from, until } = instantRange(range);
    const events = (
      await this.rows<EventRow>(
        `WITH ranged AS (
           SELECT id, corrects_event_id FROM wid_events
           WHERE ${explicitDay} BETWEEN $1 AND $2
             OR (${explicitDay} IS NULL AND (document->>'occurredAt')::timestamptz >= $3::timestamptz
               AND (document->>'occurredAt')::timestamptz < $4::timestamptz)
         )
         SELECT ${eventColumns} FROM wid_events
         WHERE id IN (SELECT id FROM ranged UNION SELECT corrects_event_id FROM ranged)
           OR corrects_event_id IN (SELECT id FROM ranged)
         ORDER BY id`,
        [
          range.firstDay,
          range.lastDay,
          new Date(from).toISOString(),
          new Date(until).toISOString(),
        ],
      )
    ).map(toEvent);
    if (!context) return events;
    const ids = new Set((await this.tasks({ context })).map((task) => task.id));
    return events.filter((event) => ids.has(event.taskId));
  }
  // An external database has no text index here, so the whole history is compared.
  async search(text: string, filter: HistoryFilter, page: Page): Promise<HistoryMatches> {
    const terms = searchTerms(text);
    if (!terms.length) return { total: 0, events: [] };
    const tasks = new Map(
      (await this.tasks({ context: filter.context })).map((task) => [task.id, task]),
    );
    const events = await this.events();
    const replaced = new Set(events.map((event) => event.correctsEventId));
    const timezone = filter.days?.timezone ?? 'UTC';
    const found = events
      .filter((event) => {
        const task = tasks.get(event.taskId);
        const day = eventDay(event, timezone);
        return (
          task &&
          !replaced.has(event.id) &&
          (!filter.agent || event.source.agent === filter.agent) &&
          (!filter.days || (day >= filter.days.firstDay && day <= filter.days.lastDay)) &&
          (matchesTerms(eventText(event), terms) ||
            (event.kind === 'planned' && matchesTerms(taskText(task), terms)))
        );
      })
      .reverse()
      .sort((left, right) => eventDay(right, 'UTC').localeCompare(eventDay(left, 'UTC')));
    return {
      total: found.length,
      events: found.slice(page.offset, page.offset + page.limit),
    };
  }
  async sessionTasks(sessionIds: readonly string[]) {
    const wanted = new Map(sessionIds.map((id) => [conversationId(id), id]));
    const pairs = new Map<string, { sessionId: string; taskId: number }>();
    for (const { taskId, source } of await this.events()) {
      const sessionId = source.sessionId && wanted.get(conversationId(source.sessionId));
      if (sessionId) pairs.set(`${sessionId} ${taskId}`, { sessionId, taskId });
    }
    return [...pairs.values()];
  }
  async lastRecords() {
    return new Map(
      (await this.events()).map(({ source, recordedAt }) => [source.agent, recordedAt] as const),
    );
  }
  async revision() {
    const [{ value }] = await this.rows<{ value: number }>(
      `SELECT COALESCE((SELECT MAX(id) FROM wid_events),0)
         +COALESCE((SELECT MAX(id) FROM wid_messages),0) AS value`,
    );
    return value;
  }
  addMessage(message: NewMessage, key: string, { since, most }: { since: string; most: number }) {
    const { taskId, source, sentAt, text } = message;
    return this.database.transaction(async (tx) => {
      // One after another. Otherwise a reader could see a number before a lower one exists.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('wid_messages'))`);
      const [prior] = (
        await tx.query<MessageRow>(
          `SELECT ${messageColumns} FROM wid_messages WHERE agent=$1 AND key=$2`,
          [source.agent, key],
        )
      ).rows;
      if (prior) return requireSameMessage(readMessage(prior), message);
      if ((await new SqlReader(tx).countMessages({ taskId, since })) >= most) return undefined;
      const { rows } = await tx.query<MessageRow>(
        `INSERT INTO wid_messages(task_id,agent,session_id,sent_at,text,key)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${messageColumns}`,
        [taskId, source.agent, source.sessionId ?? null, sentAt, text, key],
      );
      return readMessage(rows[0]);
    });
  }
  async messages(range: MessageRange, limit?: number) {
    const { where, values } = this.messageRange(range);
    return (
      await this.rows<MessageRow>(
        `SELECT ${messageColumns} FROM wid_messages WHERE ${where}
         ORDER BY id DESC LIMIT $${values.length + 1}`,
        [...values, limit ?? null],
      )
    )
      .map(readMessage)
      .reverse();
  }
  close() {
    return this.database.close();
  }
}
