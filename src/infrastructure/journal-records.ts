import { DEFAULT_CONTEXT } from '../domain/context.js';
import { dayStart, shiftDay } from '../domain/time.js';
import type { Task, WorkEvent } from '../domain/work.js';
import type { DayRange } from '../application/ports.js';

export type StoredTask = Omit<Task, 'context'> & { context?: string };

export function hydrate(task: StoredTask): Task {
  return { ...task, context: task.context ?? DEFAULT_CONTEXT };
}

export const explicitDay = (event: WorkEvent) => event.effort?.day ?? event.work?.day;

export const administrativeKinds = ['effort', 'context_changed', 'references_added'] as const;

export const instantRange = ({ firstDay, lastDay, timezone }: DayRange) => ({
  from: dayStart(firstDay, timezone),
  until: dayStart(shiftDay(lastDay, 1), timezone),
});
