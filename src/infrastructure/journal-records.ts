import { DEFAULT_CONTEXT } from '../domain/context.js';
import type { Message, NewMessage } from '../domain/message.js';
import { dayStart, shiftDay } from '../domain/time.js';
import {
  WorkError,
  type CommandResult,
  type NewEvent,
  type NewTask,
  type Status,
  type Task,
  type WorkEvent,
} from '../domain/work.js';
import type { DayRange, MessageRange } from '../application/ports.js';

// A document holds what has no column of its own. Tasks of early versions have no context.
export type TaskDocument = Omit<NewTask, 'guid' | 'context'> & { context?: string };
export type EventDocument = Omit<NewEvent, 'guid' | 'taskId' | 'correctsEventId'>;

export const readTask = (id: number, guid: string | null, document: TaskDocument): Task => ({
  id,
  ...(guid ? { guid } : {}),
  ...document,
  context: document.context ?? DEFAULT_CONTEXT,
});
export const readEvent = (
  id: number,
  guid: string | null,
  taskId: number,
  correctsEventId: number | null,
  document: EventDocument,
): WorkEvent => ({
  id,
  ...(guid ? { guid } : {}),
  taskId,
  ...document,
  ...(correctsEventId === null ? {} : { correctsEventId }),
});
export const taskDocument = ({
  id: _id,
  guid: _guid,
  ...document
}: NewTask & Partial<Task>): TaskDocument => document;
export const eventDocument = ({
  id: _id,
  guid: _guid,
  taskId: _taskId,
  correctsEventId: _correctsEventId,
  ...document
}: NewEvent & Partial<WorkEvent>): EventDocument => document;

export const messageColumns = 'id,task_id,agent,session_id,sent_at,text';
export interface MessageRow {
  id: number;
  task_id: number;
  agent: string;
  session_id: string | null;
  sent_at: string;
  text: string;
}
export type StoredMessage = Message & { key: string };
export const readMessage = (row: MessageRow): Message => ({
  id: row.id,
  taskId: row.task_id,
  source: { agent: row.agent, ...(row.session_id ? { sessionId: row.session_id } : {}) },
  sentAt: row.sent_at,
  text: row.text,
});
export function messageConditions({ taskId, after, before, since, except }: MessageRange) {
  const limits: [string, number | string | undefined][] = [
    ['task_id=', taskId],
    ['id>', after],
    ['id<', before],
    ['sent_at>=', since],
    ['id<>', except],
  ];
  return limits.flatMap(([condition, value]) =>
    value === undefined ? [] : [{ condition, value }],
  );
}

// What a command left in its task. Together with the task and the record it gives the first answer
// again: links are only ever added, and the record has the time of the change.
export interface StoredCommand {
  source: string;
  key: string;
  fingerprint: string;
  eventId: number;
  status: Status;
  context: string;
  referenceCount: number;
}
export const storedResult = ({ task, event }: CommandResult) => ({
  eventId: event.id,
  status: task.status,
  context: task.context,
  referenceCount: task.references.length,
});
export const firstResult = (
  { status, context, referenceCount }: StoredCommand,
  task: Task,
  event: WorkEvent,
): CommandResult => ({
  task: {
    ...task,
    status,
    context,
    references: task.references.slice(0, referenceCount),
    updatedAt: event.recordedAt,
  },
  event,
});

const reusedKey = () => new WorkError('Idempotency key already used with different content.', 409);
export function requireSameCommand(prior: { fingerprint: string }, fingerprint: string) {
  if (prior.fingerprint !== fingerprint) throw reusedKey();
}
export function requireSameMessage(prior: Message, message: NewMessage) {
  if (prior.taskId !== message.taskId || prior.text !== message.text) throw reusedKey();
  return prior;
}
export const alreadyCorrected = () =>
  new WorkError('This event already has a correction. Record a note for additional details.', 409);

export const explicitDay = (event: NewEvent) => event.effort?.day ?? event.work?.day;

export const administrativeKinds = ['effort', 'context_changed', 'references_added'] as const;

export const instantRange = ({ firstDay, lastDay, timezone }: DayRange) => ({
  from: dayStart(firstDay, timezone),
  until: dayStart(shiftDay(lastDay, 1), timezone),
});
