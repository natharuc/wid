import { open, readFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { projectName } from '../domain/ai-history.js';
import { taskOf, writesToWid } from './ai-history-links.js';
import {
  fields,
  instant,
  items,
  mayExpose,
  modelName,
  parse,
  text,
  type Fields,
  type ReaderSink,
  type ReaderState,
  type RecordReader,
} from './ai-history-record.js';
import { maximumRecordBytes, readRecords, type HistoryFile } from './ai-history-sources.js';

// VS Code keeps a chat session in one of two forms. A .json file holds all of it and is replaced on
// each change. A .jsonl file is a log that is appended, and now and then written again:
//   {"kind":0,"v":session}                    the whole session, only as the first line
//   {"kind":1,"k":path,"v":value}             another value at a path
//   {"kind":2,"k":path,"v":items,"i":length}  items added to a list, cut to `i` first when given
//   {"kind":3,"k":path}                       a removed value
// The source of VS Code describes them in objectMutationLog.ts and chatSessionOperationLog.ts.

const blockBytes = 1024 * 1024;
// One line can hold a session of hundreds of megabytes. Lines longer than this are split.
const wholeLineBytes = 8 * blockBytes;
const sessionStart = '{"kind":0,"v":';
const requestStart = '{"kind":2,"k":["requests"],"v":[';

const quote = 0x22;
const comma = 0x2c;
const backslash = 0x5c;
const listStart = 0x5b;
const listEnd = 0x5d;
const objectStart = 0x7b;
const objectEnd = 0x7d;

// Whether a list that starts here holds the requests, in a session or in an entry that adds some.
const holdsRequests = (before: string, depth: number) =>
  (depth === 2 && /"requests"\s*:\s*$/.test(before)) ||
  (depth === 1 && /"k":\["requests"\],"v":$/.test(before));

async function readBytes(source: FileHandle, target: Buffer, start: number) {
  let size = 0;
  while (size < target.length) {
    const { bytesRead } = await source.read(target, size, target.length - size, start + size);
    if (!bytesRead) break;
    size += bytesRead;
  }
  return size;
}

// Finds where each request of a record starts and ends, and keeps the record without them.
async function locateRequests(source: FileHandle, start: number, end: number, isSession: boolean) {
  const block = Buffer.allocUnsafe(Math.min(blockBytes, end - start));
  const requests: [start: number, end: number][] = [];
  let rest = isSession ? [Buffer.from(sessionStart)] : [];
  let restBytes = 0;
  let before = '';
  let depth = isSession ? 1 : 0;
  // The depth inside the list of requests while it is open, and where the current request starts.
  let listDepth = 0;
  let request = -1;
  let quoted = false;
  let escaped = false;
  for (let base = start, size = 0; base < end; base += size) {
    size = await readBytes(source, block.subarray(0, Math.min(block.length, end - base)), base);
    if (!size) break;
    const bytes = block.subarray(0, size);
    let kept = 0;
    const keepUntil = (index: number) => {
      restBytes += index - kept;
      if (restBytes > maximumRecordBytes) rest = [];
      else rest.push(Buffer.from(bytes.subarray(kept, index)));
    };
    const textBefore = (index: number) =>
      (before + bytes.toString('latin1', Math.max(kept, index - 40), index)).slice(-40);
    let index = 0;
    while (index < size) {
      if (escaped) {
        escaped = false;
        index++;
        continue;
      }
      if (quoted) {
        const close = bytes.indexOf(quote, index);
        const stop = close < 0 ? size : close;
        let slashes = 0;
        while (stop - slashes > index && bytes[stop - slashes - 1] === backslash) slashes++;
        // An odd number of backslashes escapes the next character.
        const escapes = slashes % 2 === 1;
        if (close < 0) escaped = escapes;
        else quoted = escapes;
        index = stop + 1;
        continue;
      }
      const byte = bytes[index];
      const inList = listDepth > 0 && depth === listDepth;
      if (byte === comma || byte === listEnd || byte === objectEnd) {
        if (inList && request >= 0) {
          requests.push([request, base + index]);
          request = -1;
        }
        if (byte !== comma) depth--;
        if (depth < listDepth) {
          listDepth = 0;
          kept = index;
        }
      } else if (byte > 0x20) {
        if (inList && request < 0) request = base + index;
        if (byte === quote) quoted = true;
        else if (byte === listStart || byte === objectStart) {
          if (byte === listStart && !listDepth && holdsRequests(textBefore(index), depth)) {
            keepUntil(index + 1);
            listDepth = depth + 1;
          }
          depth++;
        }
      }
      index++;
    }
    if (listDepth) continue;
    before = textBefore(size);
    keepUntil(size);
  }
  if (isSession) rest.push(Buffer.from('}'));
  return { rest: Buffer.concat(rest), requests };
}

// Gives a record as one entry without its requests and then one entry for each of them. The result
// is the same, but memory follows a single request and not the whole file.
async function splitRequests(
  source: FileHandle,
  start: number,
  end: number,
  isSession: boolean,
  visit: (line: Buffer) => void,
) {
  const { rest, requests } = await locateRequests(source, start, end, isSession);
  visit(rest);
  for (const [from, to] of requests) {
    if (to - from > maximumRecordBytes) {
      // It keeps its place, because later entries name a request by its position.
      visit(Buffer.from(`${requestStart}null]}`));
      continue;
    }
    const line = Buffer.allocUnsafe(requestStart.length + to - from + 2);
    line.write(requestStart);
    await readBytes(source, line.subarray(requestStart.length, -2), from);
    line.write(']}', line.length - 2);
    visit(line);
  }
}

// Visits the entries from the first one. A log that grew is also read whole: a value that is written
// again counts once, and only the earlier entries tell which values were there before.
export async function readSession(
  { location, size }: Pick<HistoryFile, 'location' | 'size'>,
  visit: (line: Buffer) => void,
  onBytes: (bytes: number) => void,
) {
  const source = await open(location, 'r');
  try {
    if (location.endsWith('.jsonl')) {
      await readRecords({ location, packed: false }, 0, visit, onBytes, {
        limit: wholeLineBytes,
        readLarge: (start, end) => splitRequests(source, start, end, false, visit),
      });
      return;
    }
    await splitRequests(source, 0, size, true, visit);
    onBytes(size);
  } finally {
    await source.close();
  }
}

// The folder or the .code-workspace file that the window had open. An unsaved workspace has no name.
export async function workspaceProject(workspace: string) {
  try {
    const opened = parse(await readFile(join(workspace, 'workspace.json'), 'utf8')) ?? {};
    const path = decodeURIComponent(new URL(String(opened.folder ?? opened.workspace)).pathname);
    if (opened.folder) return projectName(path);
    return /([^/]{1,80})\.code-workspace$/.exec(path)?.[1] ?? '';
  } catch {
    return '';
  }
}

// A request repeats its texts: a prompt also stands in what the model received, and the output of a
// tool in the response and in the result. Each value counts once as read and once as written.
interface Request {
  at: number;
  model: string;
  read: Set<string>;
  written: Set<string>;
}
// What the entries said so far. Requests that belong to another session are null.
interface Session {
  createdAt?: number;
  requests: (Request | null)[];
  // By identifier, because VS Code can write a request again, also at another position.
  known: Map<string, Request>;
}
interface Reading extends Session {
  state: ReaderState;
  sink: ReaderSink;
  exposing: boolean;
}

function readParts(reading: Reading, index: number, value: unknown) {
  const { state, sink, requests, exposing } = reading;
  const request = requests[index];
  if (!request) return;
  const { read, written } = request;
  state.model = request.model;
  for (const part of items(value)) {
    const isTool = part.kind === 'toolInvocationSerialized';
    const { input, output, isError } = fields(part.resultDetails);
    if (isTool) {
      const at = instant(part.startedAt) ?? request.at;
      // The end of a response is written again while it grows.
      if (sink.first(`vscode-tool:${String(part.toolCallId)}`)) sink.count(at, state, { tools: 1 });
      if (writesToWid(part.toolId) && part.isComplete && output && !isError) {
        const task = taskOf(input, output);
        if (task) sink.link(at, task);
      }
    }
    if (!exposing) continue;
    const { terminalCommandOutput, ...call } = fields(part.toolSpecificData);
    const outputs = items(output).filter((item) => item.isText);
    sink.inspect('context', request.at, state, [terminalCommandOutput, outputs], read);
    sink.inspect('answer', request.at, state, isTool ? [call, input] : part, written);
  }
}

function readResult(reading: Reading, index: number, value: unknown) {
  const { state, sink, requests, exposing } = reading;
  const request = requests[index];
  if (!request) return;
  const result = fields(fields(value).metadata);
  const rounds = items(result.toolCallRounds);
  // A round is one call of the model. The tokens of a request are unknown, because VS Code keeps
  // those of its last call.
  for (const round of rounds) {
    if (!sink.first(`vscode-round:${String(round.id)}`)) continue;
    state.model =
      modelName(round.modelId) || request.model || modelName(result.resolvedModel) || '';
    sink.count(instant(round.timestamp) ?? request.at, state, { responses: 1 });
  }
  if (!exposing) return;
  const { read, written } = request;
  const received = [
    result.renderedUserMessage,
    result.renderedGlobalContext,
    result.toolCallResults,
  ];
  sink.inspect('context', request.at, state, received, read);
  const answers = rounds.map(({ response, thinking, toolCalls, summary }) => [
    response,
    fields(thinking).text,
    items(toolCalls).map((call) => call.arguments),
    summary,
  ]);
  sink.inspect('answer', request.at, state, answers, written);
}

function readRequest(reading: Reading, index: number, request: Fields) {
  const { state, sink, createdAt, requests, known, exposing } = reading;
  const at = instant(request.timestamp);
  // A fork starts with copies of earlier requests, which count in their own session. VS Code gives
  // them the time of the fork, one millisecond apart.
  const copied = createdAt !== undefined && at === createdAt + index;
  if (at === undefined || copied) {
    requests[index] = null;
    return;
  }
  // "auto" names no model. The result tells which one answered.
  const chosen = modelName(text(request.modelId)?.replace(/^[^/]*\//, '')) ?? '';
  const model = chosen === 'auto' ? '' : chosen;
  const id = String(request.requestId);
  const { read, written } = known.get(id) ?? { read: new Set(), written: new Set() };
  requests[index] = { at, model, read, written };
  known.set(id, requests[index]);
  state.model = model;
  // VS Code sends some requests on its own, for example when a command ends.
  const automatic = Boolean(
    request.isSystemInitiated || request.requestSource || request.hiddenFromTranscript,
  );
  if (!automatic && sink.first(`vscode-prompt:${id}`)) sink.count(at, state, { prompts: 1 });
  if (exposing) {
    const pasted = items(fields(request.variableData).variables)
      .filter((variable) => variable.kind === 'paste')
      .map((variable) => variable.code);
    const sent = [fields(request.message).text, pasted];
    sink.inspect(automatic ? 'context' : 'typed', at, state, sent, read);
  }
  readParts(reading, index, request.response);
  readResult(reading, index, request.result);
}

// The kind of an entry and, when it changes the requests, the position and the field in its path.
const entryStart =
  /^\{"kind":(?:(0),|[12],"k":\["requests"(?:,(\d+)(?:,"(response|result)")?)?\],)/;

export function vsCodeReader(): RecordReader {
  const session: Session = { requests: [], known: new Map() };
  return (line, state, sink) => {
    const start = entryStart.exec(line.toString('latin1', 0, 80));
    if (!start) return;
    const [, isSession, position, field] = start;
    const { kind, v: value, i: length } = parse(line) ?? {};
    const { requests } = session;
    if (isSession) session.createdAt = instant(fields(value).creationDate);
    const reading = { ...session, state, sink, exposing: mayExpose(line) };
    const add = (added: unknown) => {
      for (const request of items(added)) readRequest(reading, requests.length, request);
    };
    if (isSession) {
      requests.length = 0;
      add(fields(value).requests);
    } else if (field === 'response') readParts(reading, Number(position), value);
    else if (field === 'result') readResult(reading, Number(position), value);
    else if (position) readRequest(reading, Number(position), fields(value));
    else {
      const kept = kind === 1 ? 0 : length;
      if (typeof kept === 'number' && kept < requests.length) requests.length = kept;
      add(value);
    }
  };
}
