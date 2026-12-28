import type { ConversationUsage } from '../domain/ai-history-report.js';
import { dayStart, shiftDay } from '../domain/time.js';
import type { ConversationHistory } from './ports.js';
import type { WorkService } from './work-service.js';

export interface UnrecordedConversations {
  // `reading`: no reading is complete yet. `failed`: the last one failed. Both can lack some.
  state: 'off' | 'reading' | 'failed' | 'complete';
  // Left out while nothing is known.
  days?: Map<string, ConversationUsage[]>;
}

// What the conversations on this computer show, connected with the tasks of the journal.
export class ConversationReports {
  constructor(
    private readonly work: Pick<WorkService, 'sessionTasks'>,
    readonly history: ConversationHistory,
    private readonly timezone: () => Promise<string>,
  ) {}

  // Some agents do not save every amount, so a comparison needs the agents of both periods.
  async usage(days: number) {
    const timezone = await this.timezone();
    const report = await this.history.usage(days, timezone);
    const earlier =
      report.previous &&
      (await this.history.usage(days, timezone, dayStart(shiftDay(report.firstDay, -1), timezone)));
    return { ...report, previousAgents: earlier?.agents.map(({ agent }) => agent) ?? [] };
  }

  // Some agents record without naming their conversation, so its own file counts too.
  async tasks(sessions: readonly string[]) {
    return this.work.sessionTasks(sessions, await this.history.linkedTasks(sessions));
  }

  // The conversations of each day that have no record.
  async withoutRecord(days: readonly string[]): Promise<UnrecordedConversations> {
    this.history.refresh();
    const timezone = await this.timezone();
    const conversations = await Promise.all(
      days.map((day) => this.history.dayConversations(day, timezone)),
    );
    const tasks = await this.tasks(conversations.flat().map(({ session }) => session));
    // Asked last, because only the questions above show that the conversations cannot be read.
    const { enabled, lastReadAt, failed } = await this.history.status();
    if (!enabled) return { state: 'off' };
    if (failed && !lastReadAt) return { state: 'failed' };
    return {
      state: failed ? 'failed' : lastReadAt ? 'complete' : 'reading',
      days: new Map(
        days.map((day, index) => [
          day,
          conversations[index].filter(({ session }) => !tasks.has(session)),
        ]),
      ),
    };
  }
}
