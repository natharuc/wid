import type { Task, WorkEvent } from './work.js';

const word = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const fold = (value: string) =>
  value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('en');

export interface TextSegment {
  text: string;
  match: boolean;
}

// Terms hold only letters and digits, so they are safe inside a full-text expression.
export function searchTerms(query: string): string[] {
  return [...new Set((query.match(word) ?? []).map(fold))].slice(0, 12);
}

export const taskText = (task: Task) =>
  [
    task.title,
    task.project,
    task.company,
    task.context,
    ...task.references.flatMap((reference) => [reference.label, reference.url]),
  ].join('\n');

export const eventText = (event: WorkEvent) =>
  [
    ...new Set([
      event.work?.summary ?? '',
      event.note,
      ...(event.work?.evidence.map((item) => item.summary) ?? []),
      ...(event.references?.flatMap((reference) => [reference.label, reference.url]) ?? []),
    ]),
  ]
    .filter(Boolean)
    .join('\n');

export function matchedTerms(text: string, terms: readonly string[]) {
  const words = (text.match(word) ?? []).map(fold);
  return terms.filter((term) => words.some((candidate) => candidate.startsWith(term))).length;
}
export const matchesTerms = (text: string, terms: readonly string[]) =>
  matchedTerms(text, terms) === terms.length;

// A short excerpt around the first match, split so an interface can mark the matching words.
export function excerpt(text: string, terms: readonly string[], length = 220): TextSegment[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const matches = [...flat.matchAll(word)].filter(([found]) =>
    terms.some((term) => fold(found).startsWith(term)),
  );
  const center = matches[0]?.index ?? 0;
  const start = center <= length / 3 ? 0 : flat.indexOf(' ', center - Math.round(length / 3)) + 1;
  const end = Math.min(flat.length, start + length);
  const segments: TextSegment[] = [];
  let position = start;
  for (const match of matches) {
    if (match.index < position || match.index + match[0].length > end) continue;
    if (match.index > position)
      segments.push({ text: flat.slice(position, match.index), match: false });
    segments.push({ text: match[0], match: true });
    position = match.index + match[0].length;
  }
  if (position < end) segments.push({ text: flat.slice(position, end), match: false });
  if (start > 0) segments.unshift({ text: '…', match: false });
  if (end < flat.length) segments.push({ text: '…', match: false });
  return segments;
}
