import { z } from 'zod';
import type { TaskListItem, WorkService } from '../application/work-service.js';
import type { WorkDigest } from '../domain/work-digest.js';
import { eventDay } from '../domain/work-digest.js';
import {
  contextSchema,
  daySchema,
  statuses,
  type CommandResult,
  type Source,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';

const openStatuses: readonly Status[] = ['planned', 'active', 'blocked'];
const statusGroups = {
  open: openStatuses,
  closed: ['completed', 'cancelled'],
} satisfies Record<string, readonly Status[]>;
export const statusFilter = z.enum(['open', 'closed', ...statuses]);
export const statusesOf = (value?: z.infer<typeof statusFilter>): readonly Status[] | undefined =>
  value === undefined
    ? undefined
    : value === 'open' || value === 'closed'
      ? statusGroups[value]
      : [value];

const pageSize = (preset: number, maximum: number) =>
  z.coerce.number().int().min(1).max(maximum).default(preset);
const offset = z.coerce.number().int().min(0).max(1_000_000).default(0);

export const taskQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  context: contextSchema.optional(),
  status: statusFilter.optional(),
  limit: pageSize(20, 100),
  offset,
});
export const searchQuerySchema = z.object({
  query: z.string().trim().min(2).max(200),
  context: contextSchema.optional(),
  agent: z.string().min(1).max(60).optional(),
  from: daySchema.optional(),
  to: daySchema.optional(),
  limit: pageSize(20, 100),
  offset,
});
export const taskEventsSchema = z.object({
  events: pageSize(20, 100),
  before: z.coerce.number().int().min(0).optional(),
});

// The newest events of a task. `before` continues from the oldest event already seen.
export function recentEvents(events: WorkEvent[], input: z.infer<typeof taskEventsSchema>) {
  const end = Math.min(input.before ?? events.length, events.length);
  const start = Math.max(0, end - input.events);
  return { events: events.slice(start, end).reverse(), next: start > 0 ? start : null };
}

export function summarizeDigest(digest: WorkDigest) {
  return {
    ...digest,
    items: digest.items.map((item) => ({
      ...item,
      facts: item.facts.map(({ evidence, episode, ...fact }) => ({
        ...fact,
        phase: episode?.phase ?? null,
        evidenceCount: evidence.length,
      })),
    })),
  };
}

export interface WorkGateway {
  create(input: unknown, source: Source): Promise<unknown>;
  record(input: unknown, source: Source): Promise<unknown>;
  tasks(input: z.input<typeof taskQuerySchema>): Promise<unknown>;
  task(id: string, input: z.input<typeof taskEventsSchema>): Promise<unknown>;
  search(input: z.input<typeof searchQuerySchema>): Promise<unknown>;
  day(day: string, context?: string): Promise<unknown>;
  month(month: string, context?: string): Promise<unknown>;
  contexts(): Promise<unknown>;
}

const optional = <T extends object>(value: T) =>
  Object.fromEntries(
    Object.entries(value).filter(
      ([, item]) =>
        item !== undefined &&
        item !== null &&
        item !== '' &&
        !(Array.isArray(item) && !item.length),
    ),
  ) as Partial<T>;

const taskLine = ({ id, title, context, status, company, project }: Task) => ({
  id,
  title,
  context,
  status,
  ...optional({ company, project }),
});
const listedTask = (task: TaskListItem) => ({
  ...taskLine(task),
  updatedAt: task.updatedAt,
  records: task.records,
  ...(task.latest
    ? {
        latest: {
          day: task.latest.day,
          outcome: task.latest.outcome,
          summary: task.latest.summary,
        },
      }
    : {}),
});
const eventLine = (event: WorkEvent, timezone: string) => ({
  id: event.id,
  kind: event.kind,
  day: eventDay(event, timezone),
  recordedAt: event.recordedAt,
  agent: event.source.agent,
  ...(event.note === event.work?.summary ? {} : { note: event.note }),
  ...optional({
    work: event.work,
    effort: event.effort,
    references: event.references,
    correctsEventId: event.correctsEventId,
    previousContext: event.previousContext,
  }),
});
// The caller already has what it sent, so the reply carries only what the journal decided.
const receipt = ({ task, event }: CommandResult) => ({
  task: { ...taskLine(task), updatedAt: task.updatedAt },
  event: {
    id: event.id,
    kind: event.kind,
    occurredAt: event.occurredAt,
    recordedAt: event.recordedAt,
    source: event.source,
    ...optional({ previousContext: event.previousContext }),
  },
});

// Reports for language models: complete facts, no repetition and a bounded size.
export function agentGateway(work: WorkService, timezone: () => Promise<string>): WorkGateway {
  return {
    create: async (input, source) => receipt(await work.create(input, source)),
    record: async (input, source) => receipt(await work.record(input, source)),
    contexts: () => work.contexts(),
    async tasks(input) {
      const { query, context, status, limit, offset: start } = taskQuerySchema.parse(input);
      const filter = { context, statuses: statusesOf(status) };
      const page = { limit, offset: start };
      const found = query
        ? await work.findTasks({ ...filter, text: query }, page)
        : await work.listTasks(filter, page);
      return {
        total: found.total,
        ...('match' in found && found.match === 'some_terms'
          ? { note: 'No task has every term. These share some of them.' }
          : {}),
        tasks: found.tasks.map(listedTask),
        ...(start + found.tasks.length < found.total ? { nextOffset: start + limit } : {}),
      };
    },
    async task(id, input) {
      const zone = await timezone();
      const detail = await work.detail(z.uuid().parse(id), zone);
      const { events, next } = recentEvents(detail.events, taskEventsSchema.parse(input));
      return {
        task: detail.task,
        timezone: zone,
        totals: detail.totals,
        daysWithoutTime: detail.daysWithoutTime,
        records: detail.events.length,
        events: events.map((event) => eventLine(event, zone)),
        ...(next === null ? {} : { nextBefore: next }),
      };
    },
    async search(input) {
      const {
        query,
        context,
        agent,
        from,
        to,
        limit,
        offset: start,
      } = searchQuerySchema.parse(input);
      const found = await work.search(
        query,
        { context, agent, firstDay: from, lastDay: to },
        { limit, offset: start },
      );
      return {
        total: found.total,
        matches: found.matches.map(({ excerpt, outcome, ...match }) => ({
          ...match,
          ...optional({ outcome }),
          excerpt: excerpt.map((part) => part.text).join(''),
        })),
        ...(start + found.matches.length < found.total ? { nextOffset: start + limit } : {}),
      };
    },
    async day(day, context) {
      const { digest, taskDetails, taskMinutes, ...report } = await work.day(
        daySchema.parse(day),
        context,
      );
      const facts = new Map(digest.items.map((item) => [item.taskId, item]));
      return {
        ...report,
        work: taskDetails.map((task) => ({
          ...taskLine(task),
          ...optional({ minutes: taskMinutes[task.id] }),
          facts:
            facts.get(task.id)?.facts.map((fact) => ({
              eventId: fact.eventId,
              outcome: fact.outcome,
              actor: fact.actor,
              agent: fact.agent,
              summary: fact.summary,
              evidenceIds: fact.evidence.map((item) => item.id),
              ...optional({ episode: fact.episode }),
            })) ?? [],
        })),
      };
    },
    async month(month, context) {
      const { days, tasks, highlights, ...report } = await work.month(month, context);
      return {
        ...report,
        tasks: tasks.length,
        days: days
          .filter((day) => day.events > 0)
          .map(({ day, events, tasks: count, humanMinutes, minutes }) => ({
            day,
            events,
            tasks: count,
            humanMinutes,
            minutes,
            highlights: highlights[day] ?? [],
          })),
      };
    },
  };
}
