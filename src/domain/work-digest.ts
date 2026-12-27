import type { Task, WorkEvent } from './work.js';
import type { StructuredWork } from './work-evidence.js';
import { localDay } from './time.js';

export interface DigestFact extends Omit<StructuredWork, 'day' | 'outcome'> {
  outcome: StructuredWork['outcome'] | 'recorded';
  eventId: string;
  structured: boolean;
  occurredAt: string;
  recordedAt: string;
  agent: string;
  references: Task['references'];
}
export interface WorkDigestItem {
  taskId: string;
  title: string;
  context: string;
  facts: DigestFact[];
  evidenceCount: number;
}
export interface WorkDigest {
  day: string;
  items: WorkDigestItem[];
  administrativeEvents: number;
}
export const eventDay = (event: WorkEvent, timezone: string) =>
  event.effort?.day ?? event.work?.day ?? localDay(event.occurredAt, timezone);

export function effectiveFactEvents(events: WorkEvent[]): WorkEvent[] {
  const replaced = new Set(
    events
      .filter((event) => event.correctsEventId && (!event.effort || event.work))
      .map((event) => event.correctsEventId),
  );
  return events.filter((event) => !replaced.has(event.id));
}
const legacyOutcomes: Partial<Record<WorkEvent['kind'], DigestFact['outcome']>> = {
  planned: 'planned',
  started: 'recorded',
  progressed: 'advanced',
  decided: 'advanced',
  blocked: 'blocked',
  completed: 'delivered',
  cancelled: 'cancelled',
  historical_note: 'recorded',
  corrected: 'recorded',
};
function legacySummary(note: string): string {
  const first = note.trim().split(/\r?\n/).find(Boolean) ?? note;
  return first.length <= 280 ? first : `${first.slice(0, 277).trimEnd()}…`;
}
const newestRecordedFirst = (left: DigestFact, right: DigestFact) =>
  Date.parse(right.recordedAt) - Date.parse(left.recordedAt);

export function digestFact(
  event: WorkEvent,
  originals: ReadonlyMap<string, WorkEvent>,
): DigestFact | undefined {
  if (event.work)
    return {
      ...event.work,
      eventId: event.id,
      structured: true,
      occurredAt: event.occurredAt,
      recordedAt: event.recordedAt,
      agent: event.source.agent,
      references: event.references ?? [],
    };
  const outcome = legacyOutcomes[event.kind];
  if (!outcome || (event.kind === 'corrected' && event.effort)) return undefined;
  if (event.kind === 'corrected') {
    const original = originals.get(event.correctsEventId ?? '');
    if (!original || (!original.work && !legacyOutcomes[original.kind])) return undefined;
  }
  return {
    eventId: event.id,
    summary: legacySummary(event.note),
    outcome,
    actor: 'unknown',
    evidence: [],
    structured: false,
    occurredAt: event.occurredAt,
    recordedAt: event.recordedAt,
    agent: event.source.agent,
    references: event.references ?? [],
  };
}
export function makeWorkDigests(
  tasks: Task[],
  events: WorkEvent[],
  days: readonly string[],
  timezone: string,
): WorkDigest[] {
  const byDay = new Map<string, WorkEvent[]>(days.map((day) => [day, []]));
  for (const event of effectiveFactEvents(events))
    byDay.get(eventDay(event, timezone))?.push(event);
  const originals = new Map(events.map((event) => [event.id, event]));
  return days.map((day) => digestOfDay(tasks, byDay.get(day)!, originals, day));
}

export function makeWorkDigest(tasks: Task[], events: WorkEvent[], day: string, timezone: string) {
  return makeWorkDigests(tasks, events, [day], timezone)[0];
}

function digestOfDay(
  tasks: Task[],
  relevant: WorkEvent[],
  originals: ReadonlyMap<string, WorkEvent>,
  day: string,
): WorkDigest {
  const byTask = new Map<string, WorkEvent[]>();
  for (const event of relevant) {
    const group = byTask.get(event.taskId);
    if (group) group.push(event);
    else byTask.set(event.taskId, [event]);
  }
  const items: WorkDigestItem[] = [];
  for (const task of tasks) {
    const facts = new Map<string, DigestFact>();
    for (const event of byTask.get(task.id) ?? []) {
      const fact = digestFact(event, originals);
      if (!fact) continue;
      const key = fact.episode
        ? `episode:${fact.episode.id}`
        : `fact:${fact.outcome}:${fact.summary.normalize('NFC').toLocaleLowerCase()}`;
      facts.delete(key);
      facts.set(key, fact);
    }
    // Hide an initial intention after progress, while retaining a newer request on the same task.
    const ordered = [...facts.values()].reverse().sort(newestRecordedFirst);
    const latestWork = ordered.findIndex((fact) => fact.outcome !== 'planned');
    const visible = ordered
      .filter((fact, index) => fact.outcome !== 'planned' || latestWork < 0 || index < latestWork)
      .slice(0, 3);
    if (visible.length)
      items.push({
        taskId: task.id,
        title: task.title,
        context: task.context,
        facts: visible,
        evidenceCount: new Set(visible.flatMap((fact) => fact.evidence.map((item) => item.id)))
          .size,
      });
  }
  return {
    day,
    items: items.sort(
      (left, right) =>
        newestRecordedFirst(left.facts[0], right.facts[0]) ||
        left.taskId.localeCompare(right.taskId),
    ),
    administrativeEvents: relevant.filter((event) => !digestFact(event, originals)).length,
  };
}
