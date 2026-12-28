import type { ConversationState, HistorySink, UsageAmounts } from '../domain/ai-history.js';
import { mayContainSensitive } from '../domain/local-protection.js';

// What a reader remembers from one record of a file to the next. It is stored with the file, so it
// holds identifiers, names, dates and numbers, and no text of the conversation.
export interface ReaderState extends ConversationState {
  // The identifier of a Codex conversation, and whether its current turn belongs to another one.
  thread?: string;
  copied?: boolean;
  // Calls of the WID tools that still have no result, with the task that they name.
  calls?: Record<string, string>;
}
export type ResponseTokens = Pick<UsageAmounts, 'input' | 'cached' | 'output'>;
export interface ReaderSink extends HistorySink {
  // Whether this file is the first one in which a response, tool call or prompt was found.
  owns(id: string): boolean;
  // What a response adds to what is already counted for it, if anything.
  growth(id: string, tokens: ResponseTokens): Partial<UsageAmounts> | undefined;
}

// Agents change these files without notice. A record with another shape is skipped, never guessed.
export type RecordReader = (line: Buffer, state: ReaderState, sink: ReaderSink) => void;

export type Fields = Record<string, unknown>;
// One value for all, because a list can hold millions of items without fields.
const noFields: Fields = Object.freeze({});
export const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : noFields;
export const items = (value: unknown) => (Array.isArray(value) ? value.map(fields) : []);
export const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
// No response comes near this many tokens, and sums of smaller numbers stay exact.
const maximumTokens = 1e9;
export const amount = (value: unknown, maximum = maximumTokens) =>
  typeof value === 'number' && value > 0 && value <= maximum ? Math.round(value) : 0;
export const parse = (content: Buffer | string): Fields | undefined => {
  try {
    return fields(JSON.parse(typeof content === 'string' ? content : content.toString('utf8')));
  } catch {
    return undefined;
  }
};
export const instant = (value: unknown) => {
  const at = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(at) ? at : undefined;
};
export const modelName = (value: unknown) => text(value)?.slice(0, 80);
export const mayExpose = (line: Buffer) => mayContainSensitive(line.toString('latin1'));
