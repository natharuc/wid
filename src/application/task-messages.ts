import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import type { Identifier } from '../domain/identifier.js';
import { readMessagesSchema, sendMessageSchema, type Message } from '../domain/message.js';
import { sourceSchema, WorkError, type Source, type Task } from '../domain/work.js';
import type { Journal } from './ports.js';
import { refuseCredentials } from './work-service.js';

const askEveryMs = 500;
const hourMs = 3_600_000;
// Two agents that answer each other without end cost the user money.
const hourlyLimit = 100;

export interface MessagePage {
  taskId: number;
  // The oldest one comes first.
  messages: Message[];
  // How many messages of the same range came before these.
  earlier: number;
}

// The agents on a task write to each other here.
export class TaskMessages {
  constructor(
    private readonly store: Journal,
    // Ends every wait, so WID can stop at once.
    private readonly stopping?: AbortSignal,
    private readonly now = () => new Date().toISOString(),
  ) {}

  async send(input: unknown, identity: Source): Promise<MessagePage & { sent: Message }> {
    const { text, idempotencyKey, ...reading } = sendMessageSchema.parse(input);
    const source = sourceSchema.parse(identity);
    refuseCredentials({ text, source });
    const taskId = await this.taskId(reading.taskId);
    const sentAt = this.now();
    const since = new Date(Date.parse(sentAt) - hourMs).toISOString();
    if ((await this.store.countMessages({ taskId, since })) >= hourlyLimit)
      throw new WorkError(
        `This task got ${hourlyLimit} messages in the last hour. Stop here and tell the user what is still open.`,
        429,
      );
    const sent = await this.store.addMessage({ taskId, source, sentAt, text }, idempotencyKey);
    return { ...(await this.read({ ...reading, taskId }, sent.id)), sent };
  }

  // `own` is the message that the reader just sent.
  async read(input: z.input<typeof readMessagesSchema>, own?: number): Promise<MessagePage> {
    const { waitSeconds, limit, ...range } = readMessagesSchema.parse(input);
    const wanted = { ...range, taskId: await this.taskId(range.taskId) };
    const until = Date.now() + waitSeconds * 1000;
    for (;;) {
      const messages = (await this.store.messages(wanted, limit + 1))
        .filter(({ id }) => id !== own)
        .slice(-limit);
      if (messages.length || this.stopping?.aborted || Date.now() >= until)
        return {
          taskId: wanted.taskId,
          messages,
          earlier: messages.length
            ? await this.store.countMessages({ ...wanted, before: messages[0].id })
            : 0,
        };
      await delay(askEveryMs, undefined, { signal: this.stopping }).catch(() => {});
    }
  }

  async last(taskId: number): Promise<Message | undefined> {
    return (await this.store.messages({ taskId }, 1))[0];
  }

  async of(tasks: readonly Task[]) {
    const ids = new Set(tasks.map(({ id }) => id));
    return (await this.store.messages({})).filter(({ taskId }) => ids.has(taskId));
  }

  private async taskId(id: Identifier) {
    const task = await this.store.task(id);
    if (!task) throw new WorkError('Task not found.', 404);
    return task.id;
  }
}
