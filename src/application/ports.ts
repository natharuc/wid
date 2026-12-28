import type { ConversationUsage, UsageReport } from '../domain/ai-history-report.js';
import type { Identifier } from '../domain/identifier.js';
import type { Message, NewMessage } from '../domain/message.js';
import type {
  CommandResult,
  NewEvent,
  NewTask,
  Source,
  Status,
  Task,
  WorkEvent,
} from '../domain/work.js';
export interface WorkUnit {
  task(id: Identifier): Promise<Task | undefined>;
  addTask(task: NewTask): Promise<Task>;
  saveTask(task: Task): Promise<void>;
  event(id: Identifier): Promise<WorkEvent | undefined>;
  events(taskId: number): Promise<WorkEvent[]>;
  append(event: NewEvent): Promise<WorkEvent>;
}
export interface DayRange {
  firstDay: string;
  lastDay: string;
  timezone: string;
}
export interface TaskFilter {
  context?: string;
  statuses?: readonly Status[];
  text?: string;
}
export interface Page {
  limit: number;
  offset: number;
}
export interface TaskActivity {
  records: number;
  latest?: WorkEvent;
}
export interface HistoryFilter {
  days?: DayRange;
  context?: string;
  agent?: string;
}
export interface HistoryMatches {
  total: number;
  events: WorkEvent[];
}
export interface WorkStore {
  command(
    source: Source,
    key: string,
    fingerprint: string,
    action: (unit: WorkUnit) => Promise<CommandResult>,
  ): Promise<CommandResult>;
  // Most recently updated first. A task whose number is the text comes before the others.
  tasks(filter?: TaskFilter, page?: Page): Promise<Task[]>;
  tasksById(ids: readonly Identifier[]): Promise<Task[]>;
  statusCounts(filter?: Omit<TaskFilter, 'statuses'>): Promise<Record<Status, number>>;
  activity(taskIds: readonly number[]): Promise<Map<number, TaskActivity>>;
  task(id: Identifier): Promise<Task | undefined>;
  event(id: Identifier): Promise<WorkEvent | undefined>;
  events(taskId?: number): Promise<WorkEvent[]>;
  // Events of the range, plus the corrections and originals that decide their meaning.
  eventsBetween(range: DayRange, context?: string): Promise<WorkEvent[]>;
  search(text: string, filter: HistoryFilter, page: Page): Promise<HistoryMatches>;
  // Tasks that received records from each conversation.
  sessionTasks(sessionIds: readonly string[]): Promise<{ sessionId: string; taskId: number }[]>;
  // When each agent recorded something for the last time.
  lastRecords(): Promise<Map<string, string>>;
  // Grows with every record and message, so an unchanged value means unchanged data.
  revision(): Promise<number>;
  close(): Promise<void>;
}

export interface MessageRange {
  taskId?: number;
  // Only messages with a higher or a lower number than these.
  after?: number;
  before?: number;
  // Only messages sent at this instant or later.
  since?: string;
  except?: number;
}
export interface MessageStore {
  // The same key of an agent always means the same message. A new one is not stored when its task
  // already got `most` messages since `since`.
  addMessage(
    message: NewMessage,
    key: string,
    room: { since: string; most: number },
  ): Promise<Message | undefined>;
  // The newest messages of the range, the oldest of them first.
  messages(range: MessageRange, limit?: number): Promise<Message[]>;
  countMessages(range: MessageRange): Promise<number>;
}
// The whole journal has one owner, which keeps the work and the messages in one place.
export type Journal = WorkStore & MessageStore;

// The conversations that agents keep on this computer. All of it is empty while reading is off or
// they cannot be read, and none of it fails. Ask for the status last, to know which one it was.
export interface ConversationHistory {
  status(): Promise<{ enabled: boolean; lastReadAt: string | null; failed: boolean }>;
  // Starts another reading when the last one is old, and does not wait for it.
  refresh(): void;
  // The local days that end with the day of `now`, which is today when it is left out.
  usage(days: number, timezone: string, now?: number): Promise<UsageReport>;
  // The tasks on which each conversation recorded something, as its own file names them.
  linkedTasks(sessions: readonly string[]): Promise<Map<string, Identifier[]>>;
  // The conversations in which a person wrote on a local day, with the amounts of that day.
  dayConversations(day: string, timezone: string): Promise<ConversationUsage[]>;
}
