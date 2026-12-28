import type { Usage } from './api';
import type { Column } from './ColumnChart';
import { formatDay, longDay, plural, shortDay } from './format';

export type Measure = 'output' | 'prompts' | 'responses' | 'tools';
type Day = Usage['days'][number];

function valuesOf(days: readonly Day[], measure: Measure) {
  const values: Record<string, number> = {};
  for (const { agents } of days)
    for (const [agent, amounts] of Object.entries(agents))
      values[agent] = (values[agent] ?? 0) + amounts[measure];
  return values;
}

export const dayColumns = (days: readonly Day[], measure: Measure): Column[] =>
  days.map((item) => ({
    key: item.day,
    tick: shortDay(item.day),
    title: longDay(item.day),
    values: valuesOf([item], measure),
  }));

// Weeks begin on Monday, as in the calendar of the Journal. The first and the last can be shorter.
export function weekColumns(days: readonly Day[], measure: Measure): Column[] {
  const weeks: Day[][] = [];
  for (const item of days) {
    const monday = new Date(`${item.day}T12:00:00Z`).getUTCDay() === 1;
    if (monday || !weeks.length) weeks.push([]);
    weeks.at(-1)!.push(item);
  }
  return weeks.map((week) => {
    const [first, last] = [week[0].day, week.at(-1)!.day];
    return {
      key: first,
      tick: shortDay(first),
      title: first === last ? formatDay(first) : `${shortDay(first)} to ${formatDay(last)}`,
      values: valuesOf(week, measure),
      note: week.length < 7 ? `${plural(week.length, 'day')} of this week` : undefined,
    };
  });
}
