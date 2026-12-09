export function localDay(instant: string, timezone = 'America/Sao_Paulo'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(instant));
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

export function reportWindow(days: number, timezone: string, now = new Date()) {
  const lastDay = localDay(now.toISOString(), timezone);
  const start = new Date(`${lastDay}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return { firstDay: start.toISOString().slice(0, 10), lastDay };
}
