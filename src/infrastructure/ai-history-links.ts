import { identifierSchema } from '../domain/identifier.js';
import {
  fields,
  items,
  parse,
  text,
  type ReaderSink,
  type ReaderState,
} from './ai-history-record.js';

// The WID tools that write to a task. Each agent puts its own prefix before the name of a tool.
const writingTool = /(?:^|[^a-z])wid_(?:record_event|create_task|estimate_day)$/;
export const writesToWid = (tool: unknown) => writingTool.test(text(tool) ?? '');

// Links are kept as text, because tasks from before 0.14 also have a GUID.
const identified = (value: unknown) => {
  const id = identifierSchema.safeParse(value).data;
  return id === undefined ? undefined : String(id);
};
const decoded = (value: unknown) =>
  (typeof value === 'string' ? parse(value) : fields(value)) ?? {};

// The task that a call names. A call that creates a task has its identifier only in the result.
const namedTask = (input: unknown) => identified(decoded(input).taskId);
function createdTask(output: unknown) {
  const content = items(output).map((part) => text(part.text) ?? text(part.value));
  const result = decoded(text(output) ?? content.find(Boolean));
  // Another program can also answer with a number of its own at this place.
  const earlier = typeof result.id === 'string' && result.id.includes('-') && result.id;
  return identified(fields(result.task).id) ?? (earlier ? identified(earlier) : undefined);
}
export const taskOf = (input: unknown, output: unknown) => namedTask(input) ?? createdTask(output);

// WID answers with an object and refuses a call with a sentence or a list of errors.
export const isAnswer = (output: unknown) => Object.keys(decoded(output)).length > 0;

// Some agents write the result of a call in a later record.
export function startCall(state: ReaderState, id: unknown, tool: unknown, input: unknown) {
  if (writesToWid(tool)) (state.calls ??= {})[String(id)] = namedTask(input) ?? '';
}
export function endCall(
  state: ReaderState,
  sink: Pick<ReaderSink, 'link'>,
  at: number,
  { id, worked, output }: { id: unknown; worked: boolean; output: unknown },
) {
  const { calls } = state;
  const call = String(id);
  // A file can give any name, also one that every object has, such as "constructor".
  if (!calls || !Object.hasOwn(calls, call)) return;
  const task = calls[call] || createdTask(output);
  delete calls[call];
  if (worked && task) sink.link(at, task);
}
