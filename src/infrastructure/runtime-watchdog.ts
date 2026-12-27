import { url as inspectorUrl } from 'node:inspector';
import { Worker } from 'node:worker_threads';
import { workerFile } from './worker-file.js';

export interface WatchdogOptions {
  directory: string;
  checkIntervalMs: number;
  missedChecks: number;
}

// The service manager restarts a process that ends, but cannot see one that stopped answering.
// A separate thread ends this process when its event loop makes no progress for a minute.
export function watchEventLoop(
  directory: string,
  { checkIntervalMs = 5000, missedChecks = 12 }: Partial<WatchdogOptions> = {},
) {
  // A debugger pauses the event loop on purpose.
  if (inspectorUrl()) return () => {};
  const beats = new Int32Array(new SharedArrayBuffer(4));
  const timer = setInterval(() => Atomics.add(beats, 0, 1), Math.min(1000, checkIntervalMs / 2));
  timer.unref();
  const worker = new Worker(workerFile('runtime-watchdog-worker', import.meta.url), {
    workerData: { beats, directory, checkIntervalMs, missedChecks },
  });
  worker.unref();
  worker.on('error', () => clearInterval(timer));
  return () => {
    clearInterval(timer);
    void worker.terminate();
  };
}
