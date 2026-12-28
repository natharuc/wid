import type { UnrecordedConversations } from '../src/application/conversation-reports';
import type { MessagePage } from '../src/application/task-messages';
import type { TaskListItem, WorkService } from '../src/application/work-service';
import type { HistoryAgent } from '../src/domain/ai-history';
import type { ConversationUsage, Exposure, UsageReport } from '../src/domain/ai-history-report';
import type { ContextSummary } from '../src/domain/context';
import type { ContentProtectionMode, PromptProtectionAgent } from '../src/domain/content-alert';
import type { monthReport, Status, Task, WorkEvent } from '../src/domain/work';
import type { AiHistoryStatus } from '../src/infrastructure/ai-history';
import type { JournalRecovery } from '../src/infrastructure/journal';
import type { AgentId } from '../src/infrastructure/settings';
import type { summarizeDigest } from '../src/interface/views';
import { currentSession, openSession, RequestError, requestOptions } from './session';

type Reply<K extends keyof WorkService> = Awaited<ReturnType<WorkService[K]>>;
type TaskLink = Pick<Task, 'id' | 'title'>;

export interface ServiceStatus {
  version: string;
  command: string;
  revision: number;
  timezone: string;
  today: string;
  recovery: JournalRecovery | null;
  // The name under which WID keeps settings that it could not read.
  damagedSettings: string | null;
}
export type Digest = ReturnType<typeof summarizeDigest>;
export type DigestItem = Digest['items'][number];
export type Fact = DigestItem['facts'][number];
export type HistoryState = UnrecordedConversations['state'];
export type Overview = Omit<Reply<'overview'>, 'digests'> & {
  digests: Digest[];
  // How many conversations of each day have no record. Null with a context, because they belong to
  // none.
  withoutRecord: { state: HistoryState; days: Record<string, number> } | null;
};
export type DayReport = Omit<Reply<'day'>, 'digest'> & {
  digest: Digest;
  withoutRecord: { state: HistoryState; conversations: ConversationUsage[] } | null;
};
export type MonthReport = Omit<ReturnType<typeof monthReport>, 'tasks'> & {
  tasks: number;
  highlights: Record<string, string[]>;
};
export type TaskList = Reply<'listTasks'>;
export type SearchResults = Reply<'search'>;
export type TaskDetail = Omit<Reply<'detail'>, 'digest'> & {
  digest: Digest[];
  conversations: ConversationUsage[];
  messages: MessagePage;
  records: number;
  next: number | null;
};
export interface Agent {
  id: AgentId;
  name: string;
  description: string;
  detected: boolean;
  enabled: boolean;
  problem: string | null;
  rules: string;
  hook: string | null;
  configPath: string;
  lastRecordAt: string | null;
}
export type Usage = Omit<UsageReport, 'conversations'> & {
  status: AiHistoryStatus;
  // The agents used in the earlier period, when that period is known.
  previousAgents: HistoryAgent[];
  conversations: (ConversationUsage & { tasks: TaskLink[] })[];
};
export type ExposureItem = Omit<Exposure, 'conversations'> & {
  conversations: (Exposure['conversations'][number] & { tasks: TaskLink[] })[];
};
export interface Exposures {
  status: AiHistoryStatus;
  exposures: ExposureItem[];
}
export type PromptChecks = Record<
  PromptProtectionAgent,
  { mode: ContentProtectionMode; checkedAt: string | null }
>;

const notResponding = 'WID is not responding.';

async function send(
  path: string,
  { body, method, signal }: { body?: unknown; method?: string; signal?: AbortSignal },
) {
  const verb = method ?? (body === undefined ? 'GET' : 'POST');
  const request = (token: string) =>
    fetch(`/api/${path}`, {
      ...requestOptions,
      method: verb,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(verb === 'GET' ? {} : { 'X-WID-Client': 'wid' }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
    });
  try {
    const token = currentSession() ?? (await openSession('session'));
    const response = await request(token);
    if (response.status !== 401) return response;
    // The session ended or WID restarted. Another request may already have opened a new one.
    const renewed = currentSession();
    return await request(renewed && renewed !== token ? renewed : await openSession('session'));
  } catch (error) {
    if (signal?.aborted || error instanceof RequestError) throw error;
    throw new RequestError(notResponding, 0);
  }
}

export async function api<T>(
  path: string,
  options: { body?: unknown; method?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await send(path, options);
  if (response.status === 204) return undefined as T;
  const result = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
  if (!response.ok || result === undefined)
    throw new RequestError(result?.error ?? notResponding, response.status);
  return result as T;
}

export function saveFile(content: Blob, name: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(content);
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadExport(context: string) {
  const report = await api<unknown>(withQuery('export', { context }));
  saveFile(
    new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
    'wid-export.json',
  );
}

// Empty values are left out, so an overall view sends no context at all.
export function withQuery(path: string, values: Record<string, string | number | undefined>) {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values))
    if (value !== undefined && value !== '') query.set(name, String(value));
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

export type { ContextSummary, Status, Task, TaskListItem, WorkEvent };
