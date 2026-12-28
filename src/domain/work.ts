import { z } from 'zod';
import { identifierSchema } from './identifier.js';
import { localDay, monthDays } from './time.js';
import { calendarDaySchema, structuredWorkSchema, type StructuredWork } from './work-evidence.js';
import { eventDay, effectiveFactEvents } from './work-digest.js';
export { localDay } from './time.js';

export const eventKinds = [
  'planned',
  'started',
  'progressed',
  'blocked',
  'decided',
  'completed',
  'cancelled',
  'effort',
  'corrected',
  'context_changed',
  'references_added',
  'historical_note',
  'work_recorded',
] as const;
export const statuses = ['planned', 'active', 'blocked', 'completed', 'cancelled'] as const;
export type Status = (typeof statuses)[number];
export class WorkError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
const text = z.string().trim().min(1).max(4000);
export const referenceSchema = z.object({
  label: z.string().trim().min(1).max(100),
  url: z
    .string()
    .url()
    .max(2048)
    .refine((value) => /^(https?:|thread:)/.test(value), 'Use http, https or thread URLs'),
});
export const daySchema = calendarDaySchema;
export const effortSchema = z
  .object({
    category: z.enum(['human_measured', 'human_estimated', 'agent_run', 'wait']),
    minutes: z.number().min(0).max(1440),
    day: daySchema,
    confidence: z.enum(['low', 'medium', 'high']).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.category === 'human_estimated' && !value.confidence)
      ctx.addIssue({
        code: 'custom',
        message: 'Estimates require a confidence level',
        path: ['confidence'],
      });
  });
export const sourceSchema = z.object({
  agent: z.string().min(1).max(60),
  sessionId: z.string().max(200).optional(),
  chatUrl: z.string().max(2048).optional(),
});
export const contextSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe(
    'Free-form work context chosen by the agent, e.g. Personal, Research, Product or any other name. Reuse wid_list_contexts names when appropriate; there is no fixed catalog. Separate from company/project.',
  );
export const createSchema = z
  .object({
    title: z.string().trim().min(1).max(240),
    company: z.string().trim().max(100).default(''),
    project: z.string().trim().max(120).default(''),
    references: z
      .array(referenceSchema)
      .max(20)
      .default([])
      .describe(
        'Optional links to the actual work item, GitHub issue/PR, Azure DevOps, Slack or chat. Provide a short descriptive label and the real URL; never invent a link.',
      ),
    note: text.optional(),
    occurredAt: z.string().datetime({ offset: true }).optional(),
    idempotencyKey: z.string().min(1).max(200),
    context: contextSchema.optional(),
    work: structuredWorkSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.work && value.work.outcome !== 'planned')
      ctx.addIssue({
        code: 'custom',
        message:
          'Creation records an intention. Use outcome planned and record results in later events.',
        path: ['work', 'outcome'],
      });
  });
export const recordSchema = z
  .object({
    taskId: identifierSchema,
    kind: z.enum(eventKinds).exclude(['planned']),
    note: text,
    occurredAt: z.string().datetime({ offset: true }).optional(),
    effort: effortSchema.optional(),
    correctsEventId: identifierSchema.optional(),
    idempotencyKey: z.string().min(1).max(200),
    context: contextSchema.optional(),
    references: z.array(referenceSchema).max(20).optional(),
    work: structuredWorkSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === 'work_recorded' && !value.work)
      ctx.addIssue({
        code: 'custom',
        message: 'work_recorded requires a summary and evidence in work.',
        path: ['work'],
      });
    if (value.work && ['effort', 'context_changed', 'references_added'].includes(value.kind))
      ctx.addIssue({
        code: 'custom',
        message: 'Administrative records cannot contain work results.',
        path: ['work'],
      });
    if (value.work && value.effort)
      ctx.addIssue({
        code: 'custom',
        message: 'Record effort separately from work evidence.',
        path: ['effort'],
      });
    if (value.kind === 'work_recorded' && value.effort)
      ctx.addIssue({
        code: 'custom',
        message: 'work_recorded does not record human effort.',
        path: ['effort'],
      });
    const expectedOutcome = { completed: 'delivered', blocked: 'blocked', cancelled: 'cancelled' }[
      value.kind as 'completed' | 'blocked' | 'cancelled'
    ];
    if (value.work && expectedOutcome && value.work.outcome !== expectedOutcome)
      ctx.addIssue({
        code: 'custom',
        message: 'The outcome does not match the event kind.',
        path: ['work', 'outcome'],
      });
    if (value.kind === 'references_added' && !value.references?.length)
      ctx.addIssue({ code: 'custom', message: 'Provide the references.', path: ['references'] });
    if (
      !['references_added', 'historical_note'].includes(value.kind) &&
      !value.work &&
      value.references
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Use references_added or historical_note to record references.',
        path: ['references'],
      });
    if (value.kind === 'historical_note') {
      if (!value.occurredAt)
        ctx.addIssue({
          code: 'custom',
          message:
            'A historical note requires occurredAt with the original timestamp and UTC offset.',
          path: ['occurredAt'],
        });
      if (value.effort)
        ctx.addIssue({
          code: 'custom',
          message:
            'A historical note does not record time. Use separate effort records when supported by evidence.',
          path: ['effort'],
        });
    }
    if (value.kind === 'context_changed' && !value.context)
      ctx.addIssue({ code: 'custom', message: 'Provide the new context.', path: ['context'] });
    if (value.kind !== 'context_changed' && value.context)
      ctx.addIssue({
        code: 'custom',
        message: 'Use context_changed to change the context.',
        path: ['context'],
      });
    if (value.kind === 'corrected' && !value.correctsEventId)
      ctx.addIssue({
        code: 'custom',
        message: 'A correction must identify the original event',
        path: ['correctsEventId'],
      });
    if (value.kind !== 'corrected' && value.correctsEventId)
      ctx.addIssue({
        code: 'custom',
        message: 'Only corrections may replace an event',
        path: ['correctsEventId'],
      });
    if (value.kind === 'effort' && !value.effort)
      ctx.addIssue({
        code: 'custom',
        message: 'Effort requires a category and minutes',
        path: ['effort'],
      });
  });
export type CreateInput = z.input<typeof createSchema>;
export type RecordInput = z.infer<typeof recordSchema>;
export type Source = z.infer<typeof sourceSchema>;
export interface Task {
  id: number;
  // The earlier identifier of a task from before 0.14.
  guid?: string;
  title: string;
  context: string;
  company: string;
  project: string;
  status: Status;
  references: z.infer<typeof referenceSchema>[];
  createdAt: string;
  updatedAt: string;
}
export function addReferences(
  current: Task['references'],
  added: Task['references'],
): Task['references'] {
  // Those of the task stay as they are. An answer that is given again counts on their places.
  const links = [...current];
  for (const ref of added) if (!links.some(({ url }) => url === ref.url)) links.push(ref);
  if (links.length > 20) throw new WorkError('A task supports at most 20 references.');
  return links;
}
export interface WorkEvent {
  id: number;
  // The earlier identifier of a record from before 0.14.
  guid?: string;
  taskId: number;
  kind: (typeof eventKinds)[number];
  note: string;
  source: Source;
  occurredAt: string;
  recordedAt: string;
  effort?: z.infer<typeof effortSchema>;
  correctsEventId?: number;
  context?: string;
  previousContext?: string;
  references?: Task['references'];
  work?: StructuredWork;
}
// The journal gives the number.
export type NewTask = Omit<Task, 'id'>;
export type NewEvent = Omit<WorkEvent, 'id'>;
export interface CommandResult {
  task: Task;
  event: WorkEvent;
}
export function nextStatus(current: Status, kind: WorkEvent['kind']): Status {
  if (kind === 'historical_note' || kind === 'work_recorded') return current;
  if (
    (current === 'completed' || current === 'cancelled') &&
    ['started', 'progressed', 'blocked', 'completed', 'cancelled'].includes(kind)
  ) {
    throw new WorkError('Task is closed. Record a note or create a new task.');
  }
  return (
    (
      {
        planned: 'planned',
        started: 'active',
        blocked: 'blocked',
        completed: 'completed',
        cancelled: 'cancelled',
      } as Partial<Record<WorkEvent['kind'], Status>>
    )[kind] ?? current
  );
}
type EffortCategory = NonNullable<WorkEvent['effort']>['category'];
type EffortMinutes = Record<EffortCategory, number>;
const noMinutes = (): EffortMinutes => ({
  human_measured: 0,
  human_estimated: 0,
  agent_run: 0,
  wait: 0,
});
const isHumanEffort = (event: WorkEvent) =>
  event.effort?.category === 'human_measured' || event.effort?.category === 'human_estimated';

// Every day is grouped in one pass, so a month costs the same as a single day.
export function summarizeDays(events: WorkEvent[], days: readonly string[], timezone: string) {
  const replaced = new Set(
    events.flatMap((event) => (event.correctsEventId ? [event.correctsEventId] : [])),
  );
  const byDay = new Map<string, WorkEvent[]>(days.map((day) => [day, []]));
  for (const event of effectiveFactEvents(events))
    byDay.get(eventDay(event, timezone))?.push(event);
  return days.map((day) => summarizeDay(byDay.get(day)!, replaced, day, timezone));
}

export function summarize(events: WorkEvent[], day: string, timezone: string) {
  return summarizeDays(events, [day], timezone)[0];
}

function summarizeDay(
  daily: WorkEvent[],
  replaced: ReadonlySet<number>,
  day: string,
  timezone: string,
) {
  const latest = new Map<string, WorkEvent>();
  for (const event of daily)
    if (!replaced.has(event.id) && event.effort) {
      const key = `${event.taskId}:${event.effort.category}`;
      const prior = latest.get(key);
      if (!prior || event.recordedAt >= prior.recordedAt) latest.set(key, event);
    }
  const taskMinutes = new Map<number, EffortMinutes>();
  for (const event of latest.values()) {
    const values = taskMinutes.get(event.taskId) ?? noMinutes();
    values[event.effort!.category] = event.effort!.minutes;
    taskMinutes.set(event.taskId, values);
  }
  const minutes = noMinutes();
  for (const values of taskMinutes.values()) {
    minutes.human_measured += values.human_measured;
    // Each estimate is a cumulative task/day total. Measured time is included, never added twice.
    minutes.human_estimated += Math.max(0, values.human_estimated - values.human_measured);
    minutes.agent_run += values.agent_run;
    minutes.wait += values.wait;
  }
  return {
    day,
    timezone,
    events: daily.length,
    tasks: new Set(daily.map((event) => event.taskId)).size,
    minutes,
    humanMinutes: minutes.human_measured + minutes.human_estimated,
    humanTimeRecorded: [...latest.values()].some(isHumanEffort),
    taskMinutes: Object.fromEntries(
      [...taskMinutes].map(([id, value]) => [
        id,
        { ...value, humanMinutes: Math.max(value.human_measured, value.human_estimated) },
      ]),
    ),
    coverage: daily.length ? 'partial' : 'unknown',
  };
}
export type DaySummary = ReturnType<typeof summarizeDay>;

export const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM for the month.');
export function monthReport(
  events: WorkEvent[],
  month: string,
  timezone: string,
  today = localDay(new Date().toISOString(), timezone),
) {
  if (!monthSchema.safeParse(month).success) throw new WorkError('Use YYYY-MM for the month.');
  const days = summarizeDays(events, monthDays(month), timezone);
  const totals = totalDays(days);
  return {
    month,
    timezone,
    totals,
    days,
    coveredDays: days.filter((day) => day.events > 0).length,
    unknownDays: days.filter((day) => day.day <= today && !day.events).length,
    daysWithoutTime: days.filter((day) => day.events > 0 && !day.humanMinutes).length,
    warnings: days
      .filter((day) => day.humanMinutes > 1440)
      .map((day) => `${day.day}: totals exceed 24 hours; review overlapping tasks.`),
    coverage: 'partial',
  };
}
export function totalDays(days: readonly DaySummary[]) {
  return days.reduce(
    (sum, day) => ({
      humanMinutes: sum.humanMinutes + day.humanMinutes,
      measuredMinutes: sum.measuredMinutes + day.minutes.human_measured,
      estimatedMinutes: sum.estimatedMinutes + day.minutes.human_estimated,
      agentMinutes: sum.agentMinutes + day.minutes.agent_run,
      waitMinutes: sum.waitMinutes + day.minutes.wait,
    }),
    { humanMinutes: 0, measuredMinutes: 0, estimatedMinutes: 0, agentMinutes: 0, waitMinutes: 0 },
  );
}
