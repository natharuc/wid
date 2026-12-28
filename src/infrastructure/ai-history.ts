import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import {
  conversationUsage,
  groupExposures,
  usageRange,
  usageReport,
  type ConversationUsage,
  type ExposureReviews,
} from '../domain/ai-history-report.js';
import type { HistoryAgent } from '../domain/ai-history.js';
import { conversationId } from '../domain/conversation-id.js';
import { identifierSchema, type Identifier } from '../domain/identifier.js';
import type { Task } from '../domain/work.js';
import { localDay } from '../domain/time.js';
import type { HistoryProgress } from './ai-history-pass.js';
import { AiHistoryStore } from './ai-history-store.js';
import { atomicWrite, readOptional } from './settings.js';
import { isSqliteDamage } from './sqlite-damage.js';
import { workerFile } from './worker-file.js';

export const exposureReviewSchema = z.object({
  keys: z.array(z.string().min(1).max(200)).min(1).max(1000),
  state: z.enum(['open', 'resolved', 'dismissed']),
});
const reviewsSchema = z.record(
  z.string(),
  z.object({ state: z.enum(['resolved', 'dismissed']), reviewedAt: z.iso.datetime() }),
);

export interface AiHistoryStatus {
  enabled: boolean;
  reading: boolean;
  progress: HistoryProgress | null;
  lastReadAt: string | null;
  failed: boolean;
  sources: { agent: HistoryAgent; files: number; problems: number; newestAt: string }[];
}

interface AiHistoryOptions {
  directory: string;
  home?: string;
  enabled: () => Promise<boolean>;
  journalKey: () => Promise<string>;
  onError?: (error: unknown) => void;
  intervalMs?: number;
}

// Reads the conversation files that agents keep on this computer, in a separate thread and only
// after the person turns it on. The files are never changed.
export class AiHistory {
  private readonly database: string;
  private readonly reviewsPath: string;
  private store: AiHistoryStore | undefined;
  private worker: Worker | undefined;
  private pass: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private progress: HistoryProgress | null = null;
  private lastReadAt = 0;
  private failed = false;
  // Set when a request could not read the store. No other request tries, and waits, until a pass ends
  // well. The pass replaces a damaged store.
  private fault: 'damaged' | 'unreadable' | undefined;
  // No thread starts while the pass is being ended.
  private stopping = false;
  private closed = false;
  private reviewing: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: AiHistoryOptions) {
    this.database = join(options.directory, 'ai-history.sqlite');
    this.reviewsPath = join(options.directory, 'ai-history-reviews.json');
  }

  start() {
    this.timer = setInterval(() => void this.read(), this.options.intervalMs ?? 3 * 60_000);
    this.timer.unref();
    void this.read();
  }

  // Runs one pass at a time. A second caller waits for the pass in progress.
  read(): Promise<void> {
    this.pass ??= this.runPass()
      .then(
        () => {
          if (!this.fault) this.failed = false;
        },
        (error) => {
          // A pass that was ended on purpose did not fail.
          if (this.stopping) return;
          this.failed = true;
          this.options.onError?.(error);
        },
      )
      .finally(() => {
        this.pass = undefined;
        this.worker = undefined;
        this.progress = null;
      });
    return this.pass;
  }

  private async runPass() {
    if (this.closed || !(await this.options.enabled())) return;
    await mkdir(this.options.directory, { recursive: true });
    const key = createHmac('sha256', await this.options.journalKey())
      .update('wid-exposure-fingerprint-v1')
      .digest('hex');
    if (this.fault === 'damaged') await this.discard();
    try {
      await this.readFiles(key);
    } catch (error) {
      if (!isSqliteDamage(error)) throw error;
      this.options.onError?.(error);
      await this.discard();
      await this.readFiles(key);
    }
    // A request can meet damage that this pass did not. The next pass replaces the store.
    if (this.fault === 'damaged') return;
    this.fault = undefined;
    this.lastReadAt = Date.now();
  }

  private readFiles(key: string) {
    return new Promise<void>((done, reject) => {
      if (this.stopping) return reject(new Error('Reading the AI history was turned off.'));
      const worker = new Worker(workerFile('ai-history-worker', import.meta.url), {
        workerData: { home: this.options.home, database: this.database, key },
        // The largest accepted record can take 3.5 GB while it is parsed. When a record does not fit,
        // V8 can end the whole process and not only this thread.
        resourceLimits: { maxOldGenerationSizeMb: 8192 },
      });
      this.worker = worker;
      worker.on('message', (message: { progress?: HistoryProgress }) => {
        if (message.progress) this.progress = message.progress;
      });
      let failure: unknown = new Error('Reading the AI history stopped early.');
      worker.on('error', (error) => {
        failure = error;
      });
      // Before its end, the thread can still have the files open.
      worker.on('exit', (code) => (code === 0 ? done() : reject(failure)));
    });
  }

  private open() {
    if (this.fault) return undefined;
    if (!this.store && existsSync(this.database)) {
      const store = new AiHistoryStore(this.database, { readOnly: true });
      // Another version wrote this file. The next pass starts it again.
      if (store.current) this.store = store;
      else store.close();
    }
    return this.store;
  }

  private release() {
    this.store?.close();
    this.store = undefined;
  }

  // Everything in the store can be read again from the agents' files. What the person decided about
  // the findings is in another file.
  private async discard() {
    // Until the files are gone, nobody may open them.
    this.fault = 'damaged';
    this.release();
    // The write-ahead log goes first, because SQLite would apply it to the next file.
    for (const suffix of ['-wal', '-shm', ''])
      await rm(this.database + suffix, { force: true, maxRetries: 5, retryDelay: 50 });
    this.fault = undefined;
    this.lastReadAt = 0;
  }

  // What the store answers while reading is on. The journal shows it next to its own records, so a
  // store that cannot be read gives no answer and no error. The status asked after it says so.
  private async ask<T>(question: (store: AiHistoryStore) => T): Promise<T | undefined> {
    if (!(await this.options.enabled())) return undefined;
    try {
      const store = this.open();
      return store && question(store);
    } catch (error) {
      this.release();
      this.fault = isSqliteDamage(error) ? 'damaged' : 'unreadable';
      this.failed = true;
      this.lastReadAt = 0;
      this.options.onError?.(error);
      this.refresh();
      return undefined;
    }
  }

  async status(): Promise<AiHistoryStatus> {
    const enabled = await this.options.enabled();
    const sources = await this.ask((store) => store.coverage());
    return {
      enabled,
      reading: this.worker !== undefined,
      progress: this.progress,
      lastReadAt: this.lastReadAt ? new Date(this.lastReadAt).toISOString() : null,
      failed: this.failed,
      sources: (sources ?? []).map(({ newest, ...source }) => ({
        ...source,
        newestAt: new Date(newest).toISOString(),
      })),
    };
  }

  // Someone is looking at the numbers, so bring them up to date without waiting for the timer.
  refresh() {
    if (Date.now() - this.lastReadAt > 45_000) void this.read();
  }

  async usage(days: number, timezone: string, now = Date.now()) {
    const range = usageRange(localDay(now, timezone), days, timezone);
    const stored = await this.ask((store) => ({
      rows: store.usage(range.previousSlot, range.endSlot),
      firstUse: store.firstUse(),
    }));
    return usageReport(stored?.rows ?? [], range, stored?.firstUse ?? new Map());
  }

  // The conversations with these recorded IDs, and those that recorded something on the task.
  async conversations(
    recorded: Iterable<string>,
    task?: Pick<Task, 'id' | 'guid'>,
  ): Promise<ConversationUsage[]> {
    const wanted = new Set([...recorded].map(conversationId));
    const rows = await this.ask((store) => {
      const named = store.sessions().filter((session) => wanted.has(conversationId(session)));
      const names = task ? [String(task.id), ...(task.guid ? [task.guid] : [])] : [];
      return store.sessionUsage([...named, ...store.taskSessions(names)]);
    });
    return conversationUsage(rows ?? []);
  }

  // The tasks on which each conversation recorded something, as its own files show it.
  async linkedTasks(sessions: readonly string[]): Promise<Map<string, Identifier[]>> {
    const links = sessions.length ? await this.ask((store) => store.links(sessions)) : undefined;
    const tasks = new Map<string, Identifier[]>();
    for (const { session, task } of links ?? [])
      tasks.set(session, [...(tasks.get(session) ?? []), identifierSchema.parse(task)]);
    return tasks;
  }

  // The conversations in which a person wrote on a local day, with the amounts of that day.
  async dayConversations(day: string, timezone: string): Promise<ConversationUsage[]> {
    const { firstSlot, endSlot } = usageRange(day, 1, timezone);
    const rows = await this.ask((store) => store.usage(firstSlot, endSlot));
    return conversationUsage(rows ?? []).filter(({ prompts }) => prompts > 0);
  }

  async exposures() {
    const rows = await this.ask((store) => store.exposures());
    return groupExposures(rows ?? [], await this.reviews());
  }

  private async reviews(): Promise<ExposureReviews> {
    const content = await readOptional(this.reviewsPath);
    return content ? reviewsSchema.parse(JSON.parse(content)) : {};
  }

  // One review at a time, so two quick clicks never overwrite each other.
  review(change: z.infer<typeof exposureReviewSchema>) {
    const saved = this.reviewing.then(() => this.saveReview(change));
    this.reviewing = saved.catch(() => undefined);
    return saved;
  }

  private async saveReview({ keys, state }: z.infer<typeof exposureReviewSchema>) {
    const reviews = await this.reviews();
    const reviewedAt = new Date().toISOString();
    for (const key of keys)
      if (state === 'open') delete reviews[key];
      else reviews[key] = { state, reviewedAt };
    await atomicWrite(this.reviewsPath, `${JSON.stringify(reviews, null, 2)}\n`);
  }

  // Ends the pass in progress at once, because reading is something that the person allows. Each
  // file is stored as a whole, so a later pass goes on with the others.
  async stop() {
    const interrupted = this.worker !== undefined;
    this.stopping = true;
    try {
      await this.worker?.terminate();
      await this.pass;
    } finally {
      this.stopping = false;
    }
    this.release();
    // When reading is turned on again, everything written until then is missing.
    this.lastReadAt = 0;
    this.failed = false;
    if (interrupted) this.forgetReading();
  }

  // The store notes the file that is being read, to leave out one that ends the whole process. Here
  // the end was wanted, so the file is not to blame.
  private forgetReading() {
    if (!existsSync(this.database)) return;
    try {
      const store = new AiHistoryStore(this.database);
      try {
        store.forgetReading();
      } finally {
        store.close();
      }
    } catch {
      // The next pass meets the same problem and handles it.
    }
  }

  async erase() {
    await this.stop();
    await this.discard();
    await rm(this.reviewsPath, { force: true });
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.stop();
  }
}
