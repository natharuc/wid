import {
  collectText,
  projectName,
  type ConversationState,
  type HistoryAgent,
  type HistorySink,
  type UsageAmounts,
} from '../domain/ai-history.js';
import { mayContainSensitive } from '../domain/local-protection.js';

// What a reader remembers from one record of a file to the next.
export interface ReaderState extends ConversationState {
  // The identifier of a Codex conversation, and whether its current turn belongs to another one.
  thread?: string;
  copied?: boolean;
}
export type ResponseTokens = Pick<UsageAmounts, 'input' | 'cached' | 'output'>;
export interface ReaderSink extends HistorySink {
  // What a response adds to what is already counted for it, if anything.
  growth(id: string, tokens: ResponseTokens): Partial<UsageAmounts> | undefined;
}

// Agents change these files without notice. A record with another shape is skipped, never guessed.
export type RecordReader = (line: Buffer, state: ReaderState, sink: ReaderSink) => void;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
// No response comes near this many tokens, and sums of smaller numbers stay exact.
const maximumTokens = 1e9;
const amount = (value: unknown, maximum = maximumTokens) =>
  typeof value === 'number' && value > 0 && value <= maximum ? Math.round(value) : 0;
const parse = (line: Buffer): Fields | undefined => {
  try {
    return fields(JSON.parse(line.toString('utf8')));
  } catch {
    return undefined;
  }
};
const instant = (value: unknown) => {
  const at = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(at) ? at : undefined;
};
const modelName = (value: unknown) => text(value)?.slice(0, 80);
const mayExpose = (line: Buffer) => mayContainSensitive(line.toString('latin1'));

const leadingType =
  /^\{(?:"\w+":(?:"[^"\\]*"|-?\d+(?:\.\d+)?|true|false|null),)*?"type":"([\w.-]+)"/;
const recordType = (head: string) => leadingType.exec(head)?.[1];

function codexTokens(usage: Fields): Partial<UsageAmounts> {
  const cached = amount(usage.cached_input_tokens);
  return {
    responses: 1,
    input: Math.max(0, amount(usage.input_tokens) - cached),
    cached,
    output: amount(usage.output_tokens),
  };
}
const codexTools =
  /^(?:function_call|custom_tool_call|local_shell_call|web_search_call|tool_search_call)$/;

const automaticTurn = /^(?:app_tool|automation|resume)_/;

// A child conversation or a fork begins with a copy of its origin, which counts in its own file.
// The copy has new times, but Codex identifiers start with their time of creation, so a copied turn
// has an older one than the conversation. Identifiers of another kind do not start or end a copy.
const timeOrdered = (id: unknown) => /^[\da-f]{8}-[\da-f]{4}-7.*/.exec(text(id) ?? '')?.[0];
function enterTurn(state: ReaderState, id: unknown) {
  const turn = timeOrdered(id);
  if (turn) state.copied = turn < (state.thread ?? '');
}

const readCodex: RecordReader = (line, state, sink) => {
  const head = line.toString('latin1', 0, 600);
  const type = recordType(head);
  if (!type || type === 'compacted' || type === 'world_state') return;
  const kind = /"payload":\{"type":"(\w+)"/.exec(head)?.[1] ?? '';
  const at = instant(/"timestamp":"([^"]+)"/.exec(head)?.[1]);
  const payload = () => fields(parse(line)?.payload);

  if (type === 'session_meta') {
    // A conversation that continues another one repeats the header of its origin.
    if (state.session) return;
    const meta = payload();
    state.thread = timeOrdered(meta.id);
    state.session = text(meta.session_id) ?? text(meta.parent_thread_id) ?? text(meta.id) ?? null;
    state.delegated =
      (typeof meta.source === 'object' && meta.source !== null) ||
      meta.thread_source === 'subagent';
    state.project = projectName(meta.cwd);
    return;
  }
  if (type === 'turn_context') {
    const context = payload();
    enterTurn(state, context.turn_id);
    state.model = modelName(context.model) ?? state.model;
    if (text(context.cwd)) state.project = projectName(context.cwd);
    return;
  }
  if (at === undefined) return;
  const { copied } = state;
  if (type === 'token_usage_record') {
    const record = payload();
    state.model = modelName(record.model) ?? state.model;
    state.recorded = true;
    if (!copied) sink.count(at, state, codexTokens(fields(record.usage)));
  } else if (type === 'event_msg' && kind === 'token_count') {
    const info = fields(payload().info);
    // The total of a long conversation can exceed the limit for one response.
    const total = amount(fields(info.total_token_usage).total_tokens, Infinity);
    // Newer versions write a usage record first and repeat its numbers here.
    const known = state.recorded || total === 0 || total === state.tokenTotal;
    state.recorded = false;
    state.tokenTotal = total;
    if (!known && !copied) sink.count(at, state, codexTokens(fields(info.last_token_usage)));
  } else if (type === 'event_msg' && kind === 'task_started') {
    const turn = payload();
    enterTurn(state, turn.turn_id);
    const { turn_trigger: trigger } = fields(turn.turn_attribution);
    state.automatic = automaticTurn.test(text(trigger) ?? '');
  } else if (type === 'event_msg' && (kind === 'item_completed' || kind === 'user_message')) {
    if (kind === 'item_completed') {
      state.itemized = true;
      if (!head.includes('"item":{"type":"UserMessage"')) return;
    } else if (state.itemized) return;
    // Only the message that opens an automatic turn is automatic. A person can add others.
    const { automatic } = state;
    state.automatic = false;
    if (copied) return;
    if (!state.delegated && !automatic) sink.count(at, state, { prompts: 1 });
    if (mayExpose(line)) {
      const { item, message } = payload();
      sink.inspect(
        state.delegated ? 'answer' : automatic ? 'context' : 'typed',
        at,
        state,
        message ?? fields(item).content,
      );
    }
  } else if (type === 'response_item' && !copied) {
    if (codexTools.test(kind)) sink.count(at, state, { tools: 1 });
    if (kind === 'reasoning' || kind === 'additional_tools' || !mayExpose(line)) return;
    const item = payload();
    const read = kind.endsWith('_output') || (kind === 'message' && item.role !== 'assistant');
    sink.inspect(read ? 'context' : 'answer', at, state, item);
  }
};

const claudeNotice = /^\s*(?:<local-command|<command-message|\[Request interrupted)/;

const readClaude: RecordReader = (line, state, sink) => {
  const type = /^\{"type":"([\w-]+)"/.exec(line.toString('latin1', 0, 60))?.[1];
  if (type && type !== 'user' && type !== 'assistant' && type !== 'attachment') return;
  const record = parse(line);
  const at = instant(record?.timestamp);
  if (!record || at === undefined) return;
  state.session ??= text(record.sessionId) ?? null;
  if (record.cwd) state.project = projectName(record.cwd);
  const message = fields(record.message);
  const parts = Array.isArray(message.content) ? message.content.map(fields) : [];

  if (record.type === 'assistant') {
    const model = modelName(message.model);
    if (!model || model === '<synthetic>') return;
    state.model = model;
    const usage = fields(message.usage);
    // One response is written as several records, one for each part of its content. The first ones
    // are written before the response ends, so they report only a small part of its output.
    const added =
      text(message.id) &&
      sink.growth(`response:${message.id}`, {
        input: amount(usage.input_tokens) + amount(usage.cache_creation_input_tokens),
        cached: amount(usage.cache_read_input_tokens),
        output: amount(usage.output_tokens),
      });
    if (added) sink.count(at, state, added);
    const tools = parts.filter(
      (part) => part.type === 'tool_use' && sink.first(`tool:${String(part.id)}`),
    ).length;
    if (tools) sink.count(at, state, { tools });
    if (mayExpose(line))
      sink.inspect(
        'answer',
        at,
        state,
        parts.map((part) => part.text ?? part.input),
      );
  } else if (record.type === 'user') {
    const results = parts.filter((part) => part.type === 'tool_result');
    const written =
      typeof message.content === 'string'
        ? message.content
        : parts
            .filter((part) => part.type === 'text')
            .map((part) => text(part.text) ?? '')
            .join('\n');
    const typed =
      written !== '' &&
      !results.length &&
      !record.isMeta &&
      !record.isSidechain &&
      !record.isCompactSummary &&
      record.promptSource !== 'system' &&
      !state.delegated &&
      !claudeNotice.test(written);
    if (typed && sink.first(`prompt:${String(record.uuid)}`)) sink.count(at, state, { prompts: 1 });
    if (!mayExpose(line)) return;
    if (results.length) sink.inspect('context', at, state, results);
    if (written) sink.inspect(typed ? 'typed' : 'context', at, state, written);
  } else if (record.type === 'attachment' && mayExpose(line))
    sink.inspect('context', at, state, record.attachment);
};

const readCopilot: RecordReader = (line, state, sink) => {
  const type = recordType(line.toString('latin1', 0, 200));
  if (
    !type ||
    !/^(?:session\.(?:start|resume|model_change)|user\.message|assistant\.message|tool\.execution_(?:start|complete))$/.test(
      type,
    )
  )
    return;
  const record = parse(line);
  const data = fields(record?.data);
  const at = instant(record?.timestamp);
  if (at === undefined) return;
  if (type.startsWith('session.')) {
    state.session ??= text(data.sessionId) ?? null;
    const folder = fields(data.context);
    if (folder.gitRoot ?? folder.cwd) state.project = projectName(folder.gitRoot ?? folder.cwd);
    state.model = modelName(data.newModel) ?? modelName(data.selectedModel) ?? state.model;
  } else if (type === 'user.message') {
    const automatic =
      data.isAutopilotContinuation === true ||
      Boolean(data.parentAgentTaskId) ||
      (text(data.source) !== undefined && data.source !== 'user');
    if (!automatic) sink.count(at, state, { prompts: 1 });
    if (mayExpose(line)) sink.inspect(automatic ? 'context' : 'typed', at, state, data.content);
  } else if (type === 'assistant.message') {
    state.model = modelName(data.model) ?? state.model;
    if (sink.first(`copilot:${String(data.apiCallId ?? data.messageId)}`))
      sink.count(at, state, { responses: 1, output: amount(data.outputTokens) });
    if (mayExpose(line)) sink.inspect('answer', at, state, data.content);
  } else if (type === 'tool.execution_start') {
    sink.count(at, state, { tools: 1 });
    if (mayExpose(line)) sink.inspect('answer', at, state, data.arguments);
  } else if (mayExpose(line)) sink.inspect('context', at, state, fields(data.result).content);
};

export interface StoredMessage {
  id: string;
  createdAt: number;
  data: string;
  parts: string[];
}

export function readOpenCodeMessage(
  message: StoredMessage,
  state: ConversationState,
  sink: HistorySink,
) {
  const data = parse(Buffer.from(message.data));
  if (!data) return;
  const at = instant(fields(data.time).created) ?? message.createdAt;
  const parts = message.parts.map((part) => parse(Buffer.from(part)) ?? {});
  const assistant = data.role === 'assistant';
  if (assistant) {
    state.model = modelName(data.modelID) ?? state.model;
    const tokens = fields(data.tokens);
    const cache = fields(tokens.cache);
    sink.count(at, state, {
      responses: 1,
      tools: parts.filter((part) => part.type === 'tool').length,
      input: amount(tokens.input) + amount(cache.write),
      cached: amount(cache.read),
      output: amount(tokens.output) + amount(tokens.reasoning),
    });
  } else if (!state.delegated) sink.count(at, state, { prompts: 1 });
  for (const part of parts) {
    const tool = fields(part.state);
    const inspect = (origin: 'typed' | 'context' | 'answer', value: unknown) =>
      collectText(value, (found) => {
        if (mayContainSensitive(found)) sink.inspect(origin, at, state, found);
      });
    if (part.type === 'text') inspect(assistant || state.delegated ? 'answer' : 'typed', part.text);
    else if (part.type === 'tool') {
      inspect('answer', tool.input);
      inspect('context', tool.output);
    }
  }
}

export const recordReaders: Record<Exclude<HistoryAgent, 'opencode'>, RecordReader> = {
  codex: readCodex,
  claude: readClaude,
  copilot: readCopilot,
};
