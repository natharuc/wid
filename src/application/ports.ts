import type { ConversationUsage, UsageReport } from '../domain/ai-history-report.js';
import type { CommandResult, Source, Status, Task, WorkEvent } from '../domain/work.js';
export interface WorkUnit {
  task(id: string): Promise<Task | undefined>;
  saveTask(task: Task, create?: boolean): Promise<void>;
  event(id: string): Promise<WorkEvent | undefined>;
  events(taskId: string): Promise<WorkEvent[]>;
  append(event: WorkEvent): Promise<void>;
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
  // Most recently updated first.
  tasks(filter?: TaskFilter, page?: Page): Promise<Task[]>;
  tasksById(ids: readonly string[]): Promise<Task[]>;
  statusCounts(filter?: Omit<TaskFilter, 'statuses'>): Promise<Record<Status, number>>;
  activity(taskIds: readonly string[]): Promise<Map<string, TaskActivity>>;
  task(id: string): Promise<Task | undefined>;
  event(id: string): Promise<WorkEvent | undefined>;
  events(taskId?: string): Promise<WorkEvent[]>;
  // Events of the range, plus the corrections and originals that decide their meaning.
  eventsBetween(range: DayRange, context?: string): Promise<WorkEvent[]>;
  search(text: string, filter: HistoryFilter, page: Page): Promise<HistoryMatches>;
  // Tasks that received records from each conversation.
  sessionTasks(sessionIds: readonly string[]): Promise<{ sessionId: string; taskId: string }[]>;
  // When each agent recorded something for the last time.
  lastRecords(): Promise<Map<string, string>>;
  // Grows with every recorded event, so an unchanged value means unchanged data.
  revision(): Promise<number>;
  close(): Promise<void>;
}

// The conversations that agents keep on this computer. All of it is empty while reading is off or
// they cannot be read, and none of it fails. Ask for the status last, to know which one it was.
export interface ConversationHistory {
  status(): Promise<{ enabled: boolean; lastReadAt: string | null; failed: boolean }>;
  // Starts another reading when the last one is old, and does not wait for it.
  refresh(): void;
  // The local days that end with the day of `now`, which is today when it is left out.
  usage(days: number, timezone: string, now?: number): Promise<UsageReport>;
  // The tasks on which each conversation recorded something, as its own file shows it.
  linkedTasks(sessions: readonly string[]): Promise<Map<string, string[]>>;
  // The conversations in which a person wrote on a local day, with the amounts of that day.
  dayConversations(day: string, timezone: string): Promise<ConversationUsage[]>;
}
