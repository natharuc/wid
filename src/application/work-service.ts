import { createHash } from 'node:crypto';
import type { Identifier } from '../domain/identifier.js';
import {
  createSchema,
  addReferences,
  monthReport,
  monthSchema,
  nextStatus,
  recordSchema,
  sourceSchema,
  summarize,
  summarizeDays,
  WorkError,
  type Source,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';
import type { HistoryFilter, Page, TaskFilter, WorkStore } from './ports.js';
import { contextKey, DEFAULT_CONTEXT, summarizeContexts } from '../domain/context.js';
import { detectCredentials } from '../domain/local-protection.js';
import { eventText, excerpt, matchedTerms, searchTerms, taskText } from '../domain/search.js';
import { taskReport } from '../domain/task-report.js';
import { calendarDays, localDay, monthDays, shiftDay } from '../domain/time.js';
import {
  digestFact,
  eventDay,
  makeWorkDigest,
  makeWorkDigests,
  type DigestFact,
} from '../domain/work-digest.js';
import { validateWorkEvidence } from './work-evidence-validation.js';

export const openStatuses: readonly Status[] = ['active', 'blocked', 'planned'];

export interface LatestFact extends Pick<
  DigestFact,
  'eventId' | 'summary' | 'outcome' | 'actor' | 'agent' | 'recordedAt'
> {
  day: string;
}
export interface TaskListItem extends Task {
  records: number;
  latest?: LatestFact;
}

// The journal is searched, exported and read by agents, so a credential must never enter it.
export function refuseCredentials(record: unknown) {
  const found = detectCredentials(JSON.stringify(record));
  if (found.length)
    throw new WorkError(
      `Not recorded: the text contains what looks like a credential (${found.join(', ')}). Remove it, rotate it if it was shared, and record again.`,
      422,
    );
}

export class WorkService {
  constructor(
    private readonly store: WorkStore,
    private readonly now = () => new Date().toISOString(),
    private readonly timezone = async () => 'America/Sao_Paulo',
  ) {}
  async create(input: unknown, identity: Source) {
    const data = createSchema.parse(input);
    const source = sourceSchema.parse(identity);
    refuseCredentials({ data, source });
    return this.store.command(
      source,
      data.idempotencyKey,
      this.hash({ action: 'create', data, source }),
      async (unit) => {
        const now = this.now();
        const occurredAt = data.occurredAt ?? now;
        this.validateTime(occurredAt, now);
        if (data.work)
          validateWorkEvidence(data.work, [], now, await this.timezone(), data.occurredAt);
        const task = await unit.addTask({
          title: data.title,
          context: data.context ?? DEFAULT_CONTEXT,
          company: data.company,
          project: data.project,
          references: data.references,
          status: 'planned',
          createdAt: now,
          updatedAt: now,
        });
        const event = await unit.append({
          taskId: task.id,
          kind: 'planned',
          note: data.note ?? data.title,
          source,
          occurredAt,
          recordedAt: now,
          context: task.context,
          ...(data.work ? { work: data.work } : {}),
        });
        return { task, event };
      },
    );
  }
  async record(input: unknown, identity: Source) {
    const data = recordSchema.parse(input);
    const source = sourceSchema.parse(identity);
    refuseCredentials({ data, source });
    return this.store.command(
      source,
      data.idempotencyKey,
      this.hash({ action: 'record', data, source }),
      async (unit) => {
        const task = await unit.task(data.taskId);
        if (!task) throw new WorkError('Task not found.', 404);
        const now = this.now();
        const occurredAt = data.occurredAt ?? now;
        this.validateTime(occurredAt, now);
        if (data.work)
          validateWorkEvidence(
            data.work,
            await unit.events(task.id),
            now,
            await this.timezone(),
            data.occurredAt,
          );
        let original: WorkEvent | undefined;
        if (data.correctsEventId !== undefined) {
          original = await unit.event(data.correctsEventId);
          if (!original || original.taskId !== task.id)
            throw new WorkError('The corrected event must belong to the task.');
          // Corrections are append-only annotations and replacement effort, never silent status rewrites.
          if (original.kind === 'corrected')
            throw new WorkError('Correct the original event, not another correction.');
          if (original.work && !data.work && !data.effort)
            throw new WorkError(
              'To correct a structured fact, provide replacement work with the factual day and evidence.',
            );
        }
        if (data.kind === 'historical_note' && Date.parse(occurredAt) > Date.parse(now))
          throw new WorkError('A historical note requires a past timestamp.');
        task.status = nextStatus(task.status, data.kind);
        const previousContext = task.context;
        if (data.kind === 'context_changed') task.context = data.context!;
        if (data.kind === 'references_added') {
          task.references = addReferences(task.references, data.references!);
        }
        task.updatedAt = now;
        const event = await unit.append({
          taskId: task.id,
          kind: data.kind,
          note: data.note,
          source,
          occurredAt,
          recordedAt: now,
          effort: data.effort,
          correctsEventId: original?.id,
          ...(data.kind === 'context_changed' ? { context: task.context, previousContext } : {}),
          ...(data.kind === 'references_added' ? { references: data.references } : {}),
          ...(data.kind === 'historical_note'
            ? { references: data.references, context: task.context }
            : {}),
          ...(data.work
            ? { work: data.work, references: data.references, context: task.context }
            : {}),
        });
        await unit.saveTask(task);
        return { task, event };
      },
    );
  }
  // The complete journal. Only the export and external tools need all of it at once.
  async snapshot(context?: string) {
    const tasks = await this.store.tasks({ context });
    const events = await this.store.events();
    if (!context) return { tasks, events };
    const ids = new Set(tasks.map((task) => task.id));
    return { tasks, events: events.filter((event) => ids.has(event.taskId)) };
  }
  async contexts() {
    return summarizeContexts(await this.store.tasks());
  }
  revision() {
    return this.store.revision();
  }
  lastRecords() {
    return this.store.lastRecords();
  }
  // The complete record behind a summarized fact.
  async event(id: Identifier) {
    const event = await this.store.event(id);
    if (!event) throw new WorkError('Record not found.', 404);
    return event;
  }
  // The tasks of each conversation. `linked` adds those that its own file names.
  async sessionTasks(
    sessionIds: readonly string[],
    linked: ReadonlyMap<string, readonly Identifier[]> = new Map(),
  ) {
    const pairs: { sessionId: string; taskId: Identifier }[] = [
      ...(await this.store.sessionTasks([...new Set(sessionIds)])),
      ...[...linked].flatMap(([sessionId, taskIds]) =>
        taskIds.map((taskId) => ({ sessionId, taskId })),
      ),
    ];
    // A conversation can name one task by its number and by its earlier GUID.
    const tasks = new Map<Identifier, Pick<Task, 'id' | 'title'>>();
    const named = [...new Set(pairs.map(({ taskId }) => taskId))];
    for (const { id, guid, title } of await this.store.tasksById(named)) {
      const task = { id, title };
      tasks.set(id, task);
      if (guid) tasks.set(guid, task);
    }
    const found = new Map<string, Pick<Task, 'id' | 'title'>[]>();
    for (const { sessionId, taskId } of pairs) {
      const task = tasks.get(taskId);
      const known = found.get(sessionId) ?? [];
      if (task && !known.includes(task)) found.set(sessionId, [...known, task]);
    }
    return found;
  }
  async detail(id: Identifier, timezone: string, context?: string) {
    const task = await this.store.task(id);
    if (!task || (context && contextKey(task.context) !== contextKey(context)))
      throw new WorkError(context ? 'Task not found in this context.' : 'Task not found.', 404);
    return taskReport(task, await this.store.events(task.id), timezone);
  }
  async day(day: string, context?: string) {
    const timezone = await this.timezone();
    const events = await this.store.eventsBetween(
      { firstDay: day, lastDay: day, timezone },
      context,
    );
    const tasks = await this.tasksOf(events.filter((event) => eventDay(event, timezone) === day));
    return {
      context: context ?? null,
      ...summarize(events, day, timezone),
      digest: makeWorkDigest(tasks, events, day, timezone),
      taskDetails: tasks,
    };
  }
  async month(month: string, context?: string) {
    if (!monthSchema.safeParse(month).success) throw new WorkError('Use YYYY-MM for the month.');
    const timezone = await this.timezone();
    const days = monthDays(month);
    const events = await this.store.eventsBetween(
      { firstDay: days[0], lastDay: days.at(-1)!, timezone },
      context,
    );
    const tasks = await this.tasksOf(
      events.filter((event) => eventDay(event, timezone).startsWith(month)),
    );
    return {
      context: context ?? null,
      ...monthReport(events, month, timezone, localDay(this.now(), timezone)),
      highlights: Object.fromEntries(
        makeWorkDigests(tasks, events, days, timezone).map((digest) => [
          digest.day,
          digest.items.slice(0, 3).map((item) => item.title),
        ]),
      ),
      tasks,
    };
  }
  // Recent days and the work that is still open, in one request.
  async overview(days: number, context?: string) {
    const timezone = await this.timezone();
    const today = localDay(this.now(), timezone);
    const range = { firstDay: shiftDay(today, 1 - days), lastDay: today, timezone };
    const [events, counts, open] = await Promise.all([
      this.store.eventsBetween(range, context),
      this.store.statusCounts({ context }),
      this.store.tasks({ context, statuses: ['active', 'blocked'] }, { limit: 12, offset: 0 }),
    ]);
    const tasks = await this.tasksOf(events);
    const calendar = calendarDays(range.firstDay, today);
    return {
      context: context ?? null,
      today,
      timezone,
      counts,
      days: summarizeDays(events, calendar, timezone),
      digests: makeWorkDigests(tasks, events, calendar, timezone).reverse(),
      open: await this.withActivity(open, timezone),
    };
  }
  async listTasks(filter: TaskFilter, page: Page) {
    const { statuses, ...scope } = filter;
    const [counts, tasks] = await Promise.all([
      this.store.statusCounts(scope),
      this.store.tasks(filter, page),
    ]);
    const total = Object.entries(counts).reduce(
      (sum, [status, count]) =>
        sum + (!statuses || statuses.includes(status as Status) ? count : 0),
      0,
    );
    return { total, counts, tasks: await this.withActivity(tasks, await this.timezone()) };
  }
  // Agents look for a task before creating one, so near matches are better than none.
  async findTasks(filter: TaskFilter & { text: string }, page: Page) {
    const exact = await this.listTasks(filter, page);
    const terms = searchTerms(filter.text);
    if (exact.total > 0 || terms.length < 2) return { ...exact, match: 'every_term' as const };
    const { text: _text, ...scope } = filter;
    const candidates = (await this.store.tasks(scope))
      .map((task) => ({ task, score: matchedTerms(taskText(task), terms) }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score)
      .map(({ task }) => task);
    return {
      total: candidates.length,
      counts: exact.counts,
      tasks: await this.withActivity(
        candidates.slice(page.offset, page.offset + page.limit),
        await this.timezone(),
      ),
      match: 'some_terms' as const,
    };
  }
  async search(
    text: string,
    filter: Omit<HistoryFilter, 'days'> & Partial<{ firstDay: string; lastDay: string }>,
    page: Page,
  ) {
    const timezone = await this.timezone();
    const { firstDay, lastDay, ...scope } = filter;
    const { total, events } = await this.store.search(
      text,
      {
        ...scope,
        ...(firstDay || lastDay
          ? {
              days: {
                firstDay: firstDay ?? '2000-01-01',
                lastDay: lastDay ?? shiftDay(localDay(this.now(), timezone), 1),
                timezone,
              },
            }
          : {}),
      },
      page,
    );
    const tasks = new Map((await this.tasksOf(events)).map((task) => [task.id, task]));
    const terms = searchTerms(text);
    return {
      total,
      matches: events.map((event) => {
        const task = tasks.get(event.taskId)!;
        return {
          eventId: event.id,
          taskId: task.id,
          title: task.title,
          context: task.context,
          day: eventDay(event, timezone),
          agent: event.source.agent,
          kind: event.kind,
          outcome: event.work?.outcome ?? null,
          excerpt: excerpt(eventText(event), terms),
        };
      }),
    };
  }
  private tasksOf(events: readonly WorkEvent[]) {
    return this.store.tasksById([...new Set(events.map((event) => event.taskId))]);
  }
  private async withActivity(tasks: readonly Task[], timezone: string): Promise<TaskListItem[]> {
    const activity = await this.store.activity(tasks.map((task) => task.id));
    return tasks.map((task) => {
      const { records = 0, latest } = activity.get(task.id) ?? {};
      const fact = latest && digestFact(latest, new Map());
      return {
        ...task,
        records,
        ...(latest && fact
          ? {
              latest: {
                eventId: fact.eventId,
                day: eventDay(latest, timezone),
                summary: fact.summary,
                outcome: fact.outcome,
                actor: fact.actor,
                agent: fact.agent,
                recordedAt: fact.recordedAt,
              },
            }
          : {}),
      };
    });
  }
  private validateTime(value: string, now: string) {
    if (Date.parse(value) > Date.parse(now) + 300_000)
      throw new WorkError('Use a past timestamp; describe future intentions in the note.');
  }
  private hash(value: unknown) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
  }
}
