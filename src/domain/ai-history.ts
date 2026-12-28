import { createHmac } from 'node:crypto';
import { credentialMatches, type SensitiveMatch } from './local-protection.js';

export const historyAgents = ['codex', 'claude', 'copilot', 'vscode', 'opencode'] as const;
export type HistoryAgent = (typeof historyAgents)[number];
export const historyAgentNames: Record<HistoryAgent, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  copilot: 'GitHub Copilot CLI',
  vscode: 'GitHub Copilot in VS Code',
  opencode: 'OpenCode',
};

export interface UsageAmounts {
  // Messages the person sent. Instructions that an agent sends to another agent are left out.
  prompts: number;
  responses: number;
  tools: number;
  // input leaves out what the provider read again from its cache.
  input: number;
  cached: number;
  output: number;
}
export const amountNames = ['prompts', 'responses', 'tools', 'input', 'cached', 'output'] as const;
export const noUsage = (): UsageAmounts => ({
  prompts: 0,
  responses: 0,
  tools: 0,
  input: 0,
  cached: 0,
  output: 0,
});
export function addUsage(target: UsageAmounts, extra: Partial<UsageAmounts>) {
  for (const name of amountNames) target[name] += extra[name] ?? 0;
  return target;
}

// typed: written or pasted by the person. context: read by the agent from files, commands and
// tools. answer: written by the agent. All three are sent to the provider with the conversation.
export const exposureOrigins = ['typed', 'context', 'answer'] as const;
export type ExposureOrigin = (typeof exposureOrigins)[number];

export interface UsageRow extends UsageAmounts {
  slot: number;
  agent: HistoryAgent;
  session: string | null;
  delegated: number;
  model: string;
  project: string;
}

export interface ExposureRow {
  rule: string;
  origin: ExposureOrigin;
  fingerprint: string;
  project: string;
  matches: number;
  firstAt: number;
  lastAt: number;
  agent: HistoryAgent;
  session: string | null;
}

export interface ConversationState {
  session: string | null;
  project: string;
  model: string;
  // True for conversations that an agent started on its own to split its work.
  delegated: boolean;
  itemized?: boolean;
  // The current turn began on its own, for example by a schedule or a message of another agent.
  automatic?: boolean;
  recorded?: boolean;
  tokenTotal?: number;
}
export const newConversation = (): ConversationState => ({
  session: null,
  project: '',
  model: '',
  delegated: false,
});

export interface HistorySink {
  count(at: number, state: ConversationState, amounts: Partial<UsageAmounts>): void;
  // False when the same response is already known, for example from a resumed conversation.
  first(id: string): boolean;
  // A record that repeats its own texts passes the values it already gave, so each counts once.
  inspect(
    origin: ExposureOrigin,
    at: number,
    state: ConversationState,
    value: unknown,
    given?: Set<string>,
  ): void;
  // The conversation recorded something on a WID task.
  link(at: number, task: string): void;
}

// Slots of 15 minutes fit every time zone, so days stay right when the setting changes.
export const slotMilliseconds = 15 * 60_000;

const agentFolders = /^\.(?:claude|codex|cursor|copilot)$/;

// Only the name of the working folder is kept, without its path.
export function projectName(folder: unknown): string {
  if (typeof folder !== 'string') return '';
  const parts = folder.split(/[\\/]+/).filter((part) => part && part !== '?' && part !== '.');
  const worktree = parts.findIndex(
    (part, index) => part === 'worktrees' && agentFolders.test(parts[index - 1] ?? ''),
  );
  if (worktree > 0) {
    // The Codex app keeps worktrees in the home folder, as worktrees/<id>/<repository>.
    const named = parts[worktree - 1] === '.codex' ? parts[worktree + 2] : parts[worktree - 2];
    return named?.slice(0, 80) ?? '';
  }
  const dated = parts.findIndex((part) => /^\d{4}-\d{2}-\d{2}/.test(part));
  if (dated > 0 && /^codex$/i.test(parts[dated - 1])) return '';
  const home = parts.findIndex((part) => /^(?:users|home)$/i.test(part));
  if (home >= 0 && home <= 1 && parts.length <= home + 2) return '';
  return parts.at(-1)?.slice(0, 80) ?? '';
}

const opaqueKeys = new Set([
  'data',
  'encrypted_content',
  'encryptedContent',
  'image_url',
  'reasoningOpaque',
  'signature',
]);

// Readable text inside a record. Images and encrypted parts are skipped.
export function collectText(value: unknown, visit: (text: string) => void, depth = 0) {
  if (typeof value === 'string') {
    if (value.startsWith('data:')) return;
    // Tool arguments are JSON inside JSON. Reading them as text would leave escapes in values.
    if (depth < 3 && /^\s*[[{]"?/.test(value) && value.length < 4_000_000) {
      try {
        const nested: unknown = JSON.parse(value);
        if (nested && typeof nested === 'object') return collectText(nested, visit, depth + 1);
      } catch {
        // Ordinary text that happens to start with a bracket.
      }
    }
    visit(value);
  } else if (Array.isArray(value)) for (const item of value) collectText(item, visit, depth);
  else if (value && typeof value === 'object')
    for (const [name, item] of Object.entries(value))
      if (!opaqueKeys.has(name)) collectText(item, visit, depth);
}

// Values that everyone knows or that no longer open anything are not exposures.
const commonDefaults =
  /^(?:pass(?:word|wd)?|senha|secret|token|user(?:name)?|admin|root|guest|test(?:e|ing)?|postgres|mysql|sa|dev|local|minioadmin|rabbitmq|redis|mongo|foo|bar|abc|123)[\d!@#._-]{0,6}$|^(\d)\1*$|^1234/i;
// Names that a template or a pipeline replaces: ##db-password##, %PASSWORD%, __SECRET__, DB_PASSWORD.
const templateName =
  /^(?:#\{?.*[#}]|%[^%]*%?|__\w+__|\[.*\]|\(.*\)|[A-Z][A-Z_]*|[a-z]+(?:[_-][a-z]+)+)$/;
const guessable = new Set([
  'authorization-bearer-v1',
  'connection-string-password-v1',
  'database-url-password-v1',
  'url-password-v1',
]);
// The documented account of the local Azure storage emulator, the same on every computer.
const emulatorKey = 'Eby8vdM02xNOcqFlqU';

const connectionHost = /\b(?:server|data source|host|addr|address) ?= ?([^;\r\n]{1,120})/gi;
const localHost =
  /^(?:tcp:)?\[?(?:localhost|127\.\d|0\.0\.0\.0|::1|\(local|\.(?:$|[\\,/:])|host\.docker\.internal)/i;
const sampleHost = /example|contoso|your[-_ ]?|my-?(?:server|host)|[<>{}$%]|##/i;

// The host that a password opens, when the surrounding text names it.
function hostOf({ ruleId, value, index }: SensitiveMatch, text: string) {
  if (ruleId === 'connection-string-password-v1')
    return [...text.slice(Math.max(0, index - 460), index).matchAll(connectionHost)].at(-1)?.[1];
  const end = index + value.length;
  if (ruleId === 'url-password-v1') return text.slice(end + 1, end + 80);
  // The database rule already includes the first character of the host.
  if (ruleId === 'database-url-password-v1') return text.slice(end - 1, end + 80);
}

function harmless(match: SensitiveMatch, secret: string, text: string) {
  if (secret.startsWith(emulatorKey)) return true;
  if (!guessable.has(match.ruleId)) return false;
  if (commonDefaults.test(secret) || templateName.test(secret)) return true;
  const host = hostOf(match, text)?.trim();
  return host !== undefined && (localHost.test(host) || sampleHost.test(host.split('/')[0]));
}

function expired({ ruleId, value, index }: SensitiveMatch, text: string, now: number) {
  if (ruleId === 'signed-token-v1') {
    try {
      const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
      return typeof claims.exp === 'number' && claims.exp * 1000 < now;
    } catch {
      return false;
    }
  }
  if (ruleId === 'azure-shared-signature-v1') {
    const around = text.slice(Math.max(0, index - 400), index + value.length + 400);
    const until = /[?&;]se=(\d{4}-\d{2}-\d{2})/i.exec(around)?.[1];
    return until !== undefined && Date.parse(until) + 86_400_000 < now;
  }
  return false;
}

const secretOf = ({ ruleId, value }: SensitiveMatch) =>
  ruleId === 'database-url-password-v1'
    ? value.slice(value.indexOf(':', value.indexOf('://') + 3) + 1, value.lastIndexOf('@'))
    : value;

export interface ExposedValue {
  ruleId: string;
  // Identifies the same credential in several conversations without revealing it.
  // Personal data has no fingerprint because its few possible values could be guessed.
  fingerprint: string;
}

// `given` holds the values that were already found. It stays in memory and is never stored.
export function exposedValues(
  text: string,
  key: Buffer,
  now: number,
  given?: Set<string>,
): ExposedValue[] {
  const values: ExposedValue[] = [];
  const repeated = (ruleId: string, value: string) => {
    const name = `${ruleId}:${value}`;
    const known = given?.has(name) ?? false;
    given?.add(name);
    return known;
  };
  for (const match of credentialMatches(text)) {
    if (match.personal) {
      if (!repeated(match.ruleId, match.value))
        values.push({ ruleId: match.ruleId, fingerprint: '' });
      continue;
    }
    // Text copied from source code can end in an escape such as \n.
    const secret = secretOf(match).replace(/(?:\\[nrt"'])+.*$/, '');
    if (harmless(match, secret, text) || expired(match, text, now)) continue;
    if (match.ruleId === 'authorization-bearer-v1' && secret.startsWith('eyJ')) continue;
    if (repeated(match.ruleId, secret)) continue;
    values.push({
      ruleId: match.ruleId,
      fingerprint: createHmac('sha256', key).update(secret).digest('hex').slice(0, 20),
    });
  }
  return values;
}
