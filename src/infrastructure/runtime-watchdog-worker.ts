import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { workerData } from 'node:worker_threads';
import type { WatchdogOptions } from './runtime-watchdog.js';

const { beats, directory, checkIntervalMs, missedChecks } = workerData as WatchdogOptions & {
  beats: Int32Array;
};
let previous = Atomics.load(beats, 0);
let missed = 0;

// Counting checks instead of clock time keeps a sleeping computer from looking like a hang.
setInterval(() => {
  const current = Atomics.load(beats, 0);
  missed = current === previous ? missed + 1 : 0;
  previous = current;
  if (missed < missedChecks) return;
  try {
    mkdirSync(join(directory, 'logs'), { recursive: true });
    appendFileSync(
      join(directory, 'logs', 'backend.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event: 'backend_unresponsive', action: 'process ended for automatic recovery' })}\n`,
    );
  } finally {
    process.kill(process.pid, 'SIGKILL');
  }
}, checkIntervalMs);
