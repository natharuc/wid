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
import { eventText, matchesTerms, searchTerms, taskText } from '../domain/search.js';
import { eventDay } from '../domain/work-digest.js';
import {
  statuses,
  WorkError,
  type CommandResult,
  type Source,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';
import type { Database, Queryable } from './database.js';
import { administrativeKinds, hydrate, instantRange, type StoredTask } from './journal-records.js';

const explicitDay = "COALESCE(document->'effort'->>'day',document->'work'->>'day')";

class SqlWorkUnit implements WorkUnit {
  constructor(private readonly db: Queryable) {}
  async task(id: string) {
    const row = (
      await this.db.query<{ document: StoredTask }>(
        'SELECT document FROM wid_tasks WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0]?.document;
    return row ? hydrate(row) : undefined;
  }
  async saveTask(task: Task, create = false) {
    await this.db.query(
      create
        ? 'INSERT INTO wid_tasks(id,document) VALUES ($1,$2)'
        : 'UPDATE wid_tasks SET document=$2 WHERE id=$1',
      [task.id, JSON.stringify(task)],
    );
  }
  async event(id: string) {
    return (
      await this.db.query<{ document: WorkEvent }>('SELECT document FROM wid_events WHERE id=$1', [
        id,
      ])
    ).rows[0]?.document;
  }
  async append(event: WorkEvent) {
    if (event.correctsEventId) {
      const prior = await this.db.query(
        "SELECT id FROM wid_events WHERE document->>'correctsEventId'=$1",
        [event.correctsEventId],
      );
      if (prior.rows.length)
        throw new WorkError(
          'This event already has a correction. Record a note for additional details.',
          409,
        );
    }
    await this.db.query('INSERT INTO wid_events(id,task_id,document) VALUES ($1,$2,$3)', [
      event.id,
      event.taskId,
      JSON.stringify(event),
    ]);
  }
  async events(taskId: string) {
    return (
      await this.db.query<{ document: WorkEvent }>(
        'SELECT document FROM wid_events WHERE task_id=$1 ORDER BY sequence',
        [taskId],
      )
    ).rows.map((row) => row.document);
  }
}
export class SqlWorkStore implements WorkStore {
  constructor(private readonly db: Database) {}
  command(
    source: Source,
    key: string,
    fingerprint: string,
    action: (unit: WorkUnit) => Promise<CommandResult>,
  ) {
    return this.db.transaction(async (tx) => {
      const claimed = await tx.query(
        'INSERT INTO wid_commands(source,key,fingerprint) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key',
        [source.agent, key, fingerprint],
      );
      if (!claimed.rows.length) {
        const prior = (
          await tx.query<{ fingerprint: string; result: CommandResult }>(
            'SELECT fingerprint,result FROM wid_commands WHERE source=$1 AND key=$2',
            [source.agent, key],
          )
        ).rows[0];
        if (prior.fingerprint !== fingerprint)
          throw new WorkError('Idempotency key already used with different content.', 409);
        return { ...prior.result, task: hydrate(prior.result.task) };
      }
      const result = await action(new SqlWorkUnit(tx));
      await tx.query('UPDATE wid_commands SET result=$3 WHERE source=$1 AND key=$2', [
        source.agent,
        key,
        JSON.stringify(result),
      ]);
      return result;
    });
  }
  async tasks({ context, statuses: wanted, text }: TaskFilter = {}, page?: Page) {
    const terms = text === undefined ? undefined : searchTerms(text);
    const tasks = (
      await this.db.query<{ document: StoredTask }>(
        "SELECT document FROM wid_tasks ORDER BY document->>'updatedAt' DESC, document->>'createdAt' DESC",
      )
    ).rows
      .map((row) => hydrate(row.document))
      .filter(
        (task) =>
          (!context || contextKey(task.context) === contextKey(context)) &&
          (!wanted || wanted.includes(task.status)) &&
          (!terms || (terms.length > 0 && matchesTerms(taskText(task), terms))),
      );
    return page ? tasks.slice(page.offset, page.offset + page.limit) : tasks;
  }
  async tasksById(ids: readonly string[]) {
    return (
      await this.db.query<{ document: StoredTask }>(
        "SELECT document FROM wid_tasks WHERE id=ANY($1::uuid[]) ORDER BY document->>'updatedAt' DESC, document->>'createdAt' DESC",
        [ids],
      )
    ).rows.map((row) => hydrate(row.document));
  }
  async statusCounts(filter: Omit<TaskFilter, 'statuses'> = {}) {
    const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<
      Status,
      number
    >;
    for (const task of await this.tasks(filter)) counts[task.status]++;
    return counts;
  }
  async activity(taskIds: readonly string[]) {
    const { rows } = await this.db.query<{
      task_id: string;
      records: number;
      document: WorkEvent | null;
    }>(
      `SELECT recent.task_id, recent.records::int AS records, latest.document
       FROM (
         SELECT task_id, COUNT(*) AS records,
           MAX(sequence) FILTER (WHERE NOT document->>'kind'=ANY($2::text[])) AS last
         FROM wid_events WHERE task_id=ANY($1::uuid[]) GROUP BY task_id
       ) recent LEFT JOIN wid_events latest ON latest.sequence=recent.last`,
      [taskIds, administrativeKinds],
    );
    return new Map<string, TaskActivity>(
      rows.map(({ task_id, records, document }) => [
        task_id,
        { records, ...(document ? { latest: document } : {}) },
      ]),
    );
  }
  async task(id: string) {
    const task = (
      await this.db.query<{ document: StoredTask }>('SELECT document FROM wid_tasks WHERE id=$1', [
        id,
      ])
    ).rows[0]?.document;
    return task ? hydrate(task) : undefined;
  }
  async event(id: string) {
    return (
      await this.db.query<{ document: WorkEvent }>('SELECT document FROM wid_events WHERE id=$1', [
        id,
      ])
    ).rows[0]?.document;
  }
  async events(taskId?: string) {
    return (
      await this.db.query<{ document: WorkEvent }>(
        taskId
          ? 'SELECT document FROM wid_events WHERE task_id=$1 ORDER BY sequence'
          : 'SELECT document FROM wid_events ORDER BY sequence',
        taskId ? [taskId] : [],
      )
    ).rows.map((row) => row.document);
  }
  async eventsBetween(range: DayRange, context?: string) {
    const { from, until } = instantRange(range);
    const events = (
      await this.db.query<{ document: WorkEvent }>(
        `WITH ranged AS (
           SELECT id::text AS id, document->>'correctsEventId' AS original FROM wid_events
           WHERE ${explicitDay} BETWEEN $1 AND $2
             OR (${explicitDay} IS NULL AND (document->>'occurredAt')::timestamptz >= $3::timestamptz
               AND (document->>'occurredAt')::timestamptz < $4::timestamptz)
         )
         SELECT document FROM wid_events
         WHERE id::text IN (SELECT id FROM ranged UNION SELECT original FROM ranged)
           OR document->>'correctsEventId' IN (SELECT id FROM ranged)
         ORDER BY sequence`,
        [
          range.firstDay,
          range.lastDay,
          new Date(from).toISOString(),
          new Date(until).toISOString(),
        ],
      )
    ).rows.map((row) => row.document);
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
    const pairs = new Map<string, { sessionId: string; taskId: string }>();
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
    const { rows } = await this.db.query<{ value: string | number | null }>(
      'SELECT MAX(sequence) AS value FROM wid_events',
    );
    return Number(rows[0]?.value ?? 0);
  }
  close() {
    return this.db.close();
  }
}
