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
  type ExposureReviews,
} from '../domain/ai-history-report.js';
import type { HistoryAgent } from '../domain/ai-history.js';
import { localDay } from '../domain/time.js';
import type { HistoryProgress } from './ai-history-pass.js';
import { AiHistoryStore } from './ai-history-store.js';
import { atomicWrite, readOptional } from './settings.js';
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
          this.failed = false;
        },
        (error) => {
          this.failed = !this.closed;
          if (!this.closed) this.options.onError?.(error);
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
    if (this.closed) return;
    await new Promise<void>((done, reject) => {
      const worker = new Worker(workerFile('ai-history-worker', import.meta.url), {
        workerData: { home: this.options.home, database: this.database, key },
      });
      this.worker = worker;
      worker.on('message', (message: { progress?: HistoryProgress }) => {
        if (message.progress) this.progress = message.progress;
      });
      worker.on('error', reject);
      worker.on('exit', (code) =>
        code === 0 ? done() : reject(new Error('Reading the AI history stopped early.')),
      );
    });
    this.lastReadAt = Date.now();
  }

  private open() {
    if (!this.store && existsSync(this.database))
      this.store = new AiHistoryStore(this.database, { readOnly: true });
    return this.store;
  }

  async status(): Promise<AiHistoryStatus> {
    const enabled = await this.options.enabled();
    return {
      enabled,
      reading: this.worker !== undefined,
      progress: this.progress,
      lastReadAt: this.lastReadAt ? new Date(this.lastReadAt).toISOString() : null,
      failed: this.failed,
      sources: enabled
        ? (this.open()?.coverage() ?? []).map(({ newest, ...source }) => ({
            ...source,
            newestAt: new Date(newest).toISOString(),
          }))
        : [],
    };
  }

  // Someone is looking at the numbers, so bring them up to date without waiting for the timer.
  refresh() {
    if (Date.now() - this.lastReadAt > 45_000) void this.read();
  }

  async usage(days: number, timezone: string, now = Date.now()) {
    const range = usageRange(localDay(now, timezone), days, timezone);
    const store = (await this.options.enabled()) ? this.open() : undefined;
    return usageReport(
      store?.usage(range.previousSlot, range.endSlot) ?? [],
      range,
      store?.firstUse() ?? new Map(),
    );
  }

  // Agents may add a prefix to the conversation ID that they record.
  async conversations(sessionIds: Iterable<string>) {
    const sessions = [...new Set(sessionIds)].flatMap((id) => {
      const plain = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(id)?.[0];
      return plain && plain !== id ? [id, plain] : [id];
    });
    if (!sessions.length || !(await this.options.enabled())) return [];
    return conversationUsage(this.open()?.sessionUsage(sessions) ?? []);
  }

  async exposures() {
    const store = (await this.options.enabled()) ? this.open() : undefined;
    return groupExposures(store?.exposures() ?? [], await this.reviews());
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

  private async stop() {
    await this.worker?.terminate();
    await this.pass;
    this.store?.close();
    this.store = undefined;
  }

  async erase() {
    await this.stop();
    for (const suffix of ['', '-wal', '-shm'])
      await rm(this.database + suffix, { force: true, maxRetries: 5, retryDelay: 50 });
    await rm(this.reviewsPath, { force: true });
    this.lastReadAt = 0;
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.stop();
  }
}
