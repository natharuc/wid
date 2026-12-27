const dayFormats = new Map<string, Intl.DateTimeFormat>();

// Building a formatter costs far more than using it, and reports resolve thousands of instants.
function dayFormat(timezone: string) {
  let format = dayFormats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormats.set(timezone, format);
  }
  return format;
}

export function localDay(instant: string | number, timezone = 'America/Sao_Paulo'): string {
  const parts = dayFormat(timezone).formatToParts(new Date(instant));
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function isCalendarDay(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
export function shiftDay(day: string, offset: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
const hour = 3_600_000;
// The first instant of a local day. Searching avoids assumptions about offsets and clock changes.
export function dayStart(day: string, timezone: string): number {
  let before = Date.parse(`${day}T00:00:00Z`) - 15 * hour;
  let start = before + 29 * hour;
  while (start - before > 1) {
    const middle = Math.floor((before + start) / 2);
    if (localDay(middle, timezone) < day) before = middle;
    else start = middle;
  }
  return start;
}
export function calendarDays(firstDay: string, lastDay: string): string[] {
  const days: string[] = [];
  for (let day = firstDay; day <= lastDay; day = shiftDay(day, 1)) days.push(day);
  return days;
}
export function monthDays(month: string): string[] {
  const [year, index] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return Array.from({ length: last }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

export function reportWindow(days: number, timezone: string, now = new Date()) {
  const lastDay = localDay(now.toISOString(), timezone);
  return { firstDay: shiftDay(lastDay, 1 - days), lastDay };
}
