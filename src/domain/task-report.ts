import { summarizeDays, totalDays, type Task, type WorkEvent } from './work.js';
import { eventDay, effectiveFactEvents, makeWorkDigests } from './work-digest.js';

export function taskReport(task: Task, events: WorkEvent[], timezone: string) {
  const recorded = [
    ...new Set(effectiveFactEvents(events).map((event) => eventDay(event, timezone))),
  ];
  const days = summarizeDays(events, recorded.sort().reverse(), timezone);
  const totals = totalDays(days);
  return {
    task,
    events,
    days,
    totals,
    timezone,
    daysWithoutTime: days.filter((day) => !day.humanTimeRecorded).length,
    digest: makeWorkDigests(
      [task],
      events,
      days.map((day) => day.day),
      timezone,
    ).filter((digest) => digest.items.length > 0),
  };
}
export type TaskReport = ReturnType<typeof taskReport>;
