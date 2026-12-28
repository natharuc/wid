import type { ConversationUsage } from '../src/domain/ai-history-report';
import { shiftDay } from '../src/domain/time';
import { savesAmount } from '../src/domain/usage-measures';

const noon = (day: string) => new Date(`${day}T12:00:00Z`);
const dayFormat = (options: Intl.DateTimeFormatOptions) => {
  const format = new Intl.DateTimeFormat('en', { ...options, timeZone: 'UTC' });
  return (day: string) => format.format(noon(day));
};

export const shortDay = dayFormat({ month: 'short', day: 'numeric' });
export const formatDay = dayFormat({ month: 'short', day: 'numeric', year: 'numeric' });
export const longDay = dayFormat({ weekday: 'long', month: 'long', day: 'numeric' });
export const fullDay = dayFormat({
  weekday: 'long',
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});
export const weekday = dayFormat({ weekday: 'short' });
export const monthName = (month: string) =>
  dayFormat({ month: 'long', year: 'numeric' })(`${month}-01`);

export const formatInstant = (value: string, timezone: string) =>
  new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(new Date(value));
export const formatTime = (value: string, timezone: string) =>
  new Intl.DateTimeFormat('en', { timeStyle: 'short', timeZone: timezone }).format(new Date(value));

// "Today" and "Yesterday" are easier to scan than a date.
export function relativeDay(day: string, today: string) {
  if (day === today) return 'Today';
  if (day === shiftDay(today, -1)) return 'Yesterday';
  return day.slice(0, 4) === today.slice(0, 4) ? longDay(day) : fullDay(day);
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
export function timeAgo(value: string, now = Date.now()) {
  const minutes = Math.round((now - Date.parse(value)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 24 * 60) return relative.format(-Math.round(minutes / 60), 'hour');
  const days = Math.round(minutes / 1440);
  if (days < 45) return relative.format(-days, 'day');
  return relative.format(-Math.round(days / 30.4), 'month');
}

export const hours = (minutes: number) => {
  const total = Math.round(minutes);
  const whole = Math.floor(total / 60);
  return whole ? `${whole}h ${String(total % 60).padStart(2, '0')}m` : `${total}m`;
};

// An estimate always says that it is one.
export const humanTime = (minutes: number, estimated: number) =>
  estimated ? `${hours(minutes)} (${hours(estimated)} estimated)` : hours(minutes);

const whole = new Intl.NumberFormat('en');
const short = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const count = (value: number) => whole.format(value);
export const compact = (value: number) =>
  value < 10_000 ? whole.format(value) : short.format(value);
// Keeps names such as AI in the middle of a sentence.
export const inSentence = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
export const plural = (value: number, one: string, many = `${one}s`) =>
  `${count(value)} ${value === 1 ? one : many}`;

// An agent that does not save its tokens has no number here, and never a zero.
export const conversationAmounts = (item: ConversationUsage) =>
  [
    plural(item.prompts, 'prompt'),
    plural(item.responses, 'response'),
    ...(savesAmount(item.agent, 'output') ? [`${compact(item.output)} tokens written`] : []),
  ].join(', ');
