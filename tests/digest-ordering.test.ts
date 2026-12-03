import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { makeWorkDigest, type WorkDigest } from '../src/domain/work-digest.js';
import type { Task, WorkEvent } from '../src/domain/work.js';
import { WorkDigestView } from '../ui/WorkDigestView.js';
import { WorkContextProvider } from '../ui/WorkContext.js';

const day = '2026-12-03';
const timezone = 'America/Sao_Paulo';
const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const instant = (hour: number) => `${day}T${String(hour).padStart(2, '0')}:00:00-03:00`;

function task(value: number, overrides: Partial<Task> = {}): Task {
  return {
    id: uuid(value),
    title: `Task ${value}`,
    context: 'Synthetic QA',
    company: '',
    project: '',
    status: 'active',
    references: [],
    createdAt: instant(7),
    updatedAt: instant(7),
    ...overrides,
  };
}

function event(
  value: number,
  target: Task,
  recordedAt: string,
  overrides: Partial<WorkEvent> = {},
): WorkEvent {
  return {
    id: uuid(value + 1000),
    taskId: target.id,
    kind: 'work_recorded',
    note: `Observation ${value}`,
    source: { agent: 'test' },
    occurredAt: recordedAt,
    recordedAt,
    work: {
      day,
      summary: `Observation ${value}`,
      outcome: 'advanced',
      actor: 'agent',
      evidence: [{ id: `observation-${value}`, kind: 'tool_result', summary: 'Synthetic result.' }],
    },
    ...overrides,
  };
}

function planned(value: number, target: Task, recordedAt: string) {
  const result = event(value, target, recordedAt, { kind: 'planned' });
  result.work!.outcome = 'planned';
  return result;
}

function recentRequestFixture() {
  const older = Array.from({ length: 6 }, (_, index) => task(index + 1));
  const request = task(7, { title: 'Latest request', status: 'planned' });
  const events = older.map((item, index) => {
    const result = event(index + 1, item, instant(index + 8), { kind: 'completed' });
    result.work!.outcome = 'delivered';
    return result;
  });
  events.push(planned(7, request, instant(14)));
  return { request, events, digest: makeWorkDigest([...older, request], events, day, timezone) };
}

function markup(digest: WorkDigest, events: WorkEvent[]) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { pathname: '/', search: '?context=Synthetic%20QA' } },
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null },
  });
  try {
    return renderToStaticMarkup(
      createElement(WorkContextProvider, {
        children: createElement(WorkDigestView, { digest, events, timezone }),
      }),
    );
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
}

test('a newly requested intention precedes six older results regardless of task input order', () => {
  const { digest, request } = recentRequestFixture();
  assert.equal(digest.items.length, 7);
  assert.equal(digest.items[0].taskId, request.id);
  assert.equal(digest.items[0].facts[0].outcome, 'planned');
  assert.deepEqual(
    digest.items.map((item) => item.taskId),
    [7, 6, 5, 4, 3, 2, 1].map(uuid),
  );
});

test('recency compares instants with offsets and uses a stable task tie break', () => {
  const first = task(1);
  const second = task(2);
  const later = task(3);
  const digest = makeWorkDigest(
    [second, later, first],
    [
      event(1, first, `${day}T10:00:00-03:00`),
      event(2, second, `${day}T13:00:00Z`),
      event(3, later, `${day}T09:30:00-04:00`),
    ],
    day,
    timezone,
  );
  assert.deepEqual(
    digest.items.map((item) => item.taskId),
    [later.id, first.id, second.id],
  );
});

test('administrative updates do not move older work ahead of a newer request', () => {
  const older = task(1, { updatedAt: instant(17) });
  const newer = task(2);
  const digest = makeWorkDigest(
    [older, newer],
    [
      event(1, older, instant(8)),
      planned(2, newer, instant(10)),
      event(3, older, instant(16), { kind: 'references_added', work: undefined }),
      event(4, older, instant(17), {
        kind: 'effort',
        work: undefined,
        effort: { day, category: 'agent_run', minutes: 5 },
      }),
    ],
    day,
    timezone,
  );
  assert.deepEqual(
    digest.items.map((item) => item.taskId),
    [newer.id, older.id],
  );
  assert.equal(digest.administrativeEvents, 2);
});

test('a newly recorded historical fact stays on its original work day', () => {
  const historical = task(1);
  const current = task(2);
  const backfill = event(1, historical, instant(18));
  backfill.work!.day = '2026-12-02';
  const events = [planned(2, current, instant(10)), backfill];
  const digest = makeWorkDigest([historical, current], events, day, timezone);
  assert.deepEqual(
    digest.items.map((item) => item.taskId),
    [current.id],
  );
  assert.equal(
    makeWorkDigest([historical, current], events, '2026-12-02', timezone).items[0].taskId,
    historical.id,
  );
});

test('a new request on an existing task remains visible after progress while its initial intent is hidden', () => {
  const target = task(1);
  const initial = planned(1, target, instant(8));
  const progress = event(2, target, instant(9));
  for (const recordedAt of [instant(10), progress.recordedAt]) {
    const request = planned(3, target, recordedAt);
    const digest = makeWorkDigest([target], [initial, progress, request], day, timezone);
    assert.deepEqual(
      digest.items[0].facts.map((fact) => fact.eventId),
      [request.id, progress.id],
    );
  }
});

test('each task shows the three most recently recorded facts rather than input order', () => {
  const target = task(1);
  const events = [
    event(1, target, instant(11)),
    event(2, target, instant(8)),
    event(3, target, instant(10)),
    event(4, target, instant(9)),
  ];
  const digest = makeWorkDigest([target], events, day, timezone);
  assert.deepEqual(
    digest.items[0].facts.map((fact) => fact.eventId),
    [events[0].id, events[2].id, events[3].id],
  );
});

test('the rendered home summary places a new request in the first five cards with one shared expansion', () => {
  const { digest, events } = recentRequestFixture();
  const html = markup(digest, events);
  const expansion = html.indexOf('View more tasks');
  assert.ok(expansion > 0);
  assert.equal((html.slice(0, expansion).match(/<article\b/g) ?? []).length, 5);
  assert.equal((html.match(/<article\b/g) ?? []).length, 7);
  assert.equal((html.match(/View more tasks/g) ?? []).length, 1);
  assert.ok(html.indexOf('Latest request') < html.indexOf('Task 6'));
  assert.match(html, /Recent tasks/);
  assert.match(html, /Planned/);
  assert.doesNotMatch(html, /No tasks recorded|No results or progress recorded/);
});

test('a home summary with only an intention has a task card without a false empty state', () => {
  const target = task(1, { status: 'planned' });
  const events = [planned(1, target, instant(10))];
  const html = markup(makeWorkDigest([target], events, day, timezone), events);
  assert.equal((html.match(/<article\b/g) ?? []).length, 1);
  assert.match(html, /Planned/);
  assert.doesNotMatch(html, /No tasks recorded|No results or progress recorded|View more tasks/);
});
