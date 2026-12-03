import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireRuntimeLease } from './runtime-lease.js';
import { RuntimeLog, diagnosticError } from './runtime-log.js';
import { readDesiredState } from './runtime-state.js';

export interface SupervisorOptions {
  cliPath: string;
  nodePath?: string;
  nodeArgs?: string[];
  signal: AbortSignal;
  pollIntervalMs?: number;
  startupTimeoutMs?: number;
  minimumBackoffMs?: number;
  maximumBackoffMs?: number;
  probe: () => Promise<'own' | 'foreign' | 'unavailable'>;
  stop: () => Promise<boolean>;
}
type OwnedChild = {
  process: ChildProcess;
  startedAt: number;
  exited: boolean;
  done: Promise<void>;
};

async function sleep(milliseconds: number, signal: AbortSignal) {
  await delay(milliseconds, undefined, { signal }).catch((error) => {
    if ((error as Error).name !== 'AbortError') throw error;
  });
}

async function stopOwned(child: OwnedChild, options: SupervisorOptions, log: RuntimeLog) {
  if (child.exited) return;
  if ((await options.probe()) === 'own') {
    try {
      await options.stop();
    } catch (error) {
      await log.write('owned_backend_shutdown_failed', diagnosticError(error));
    }
  }
  if (!child.exited) {
    child.process.kill('SIGTERM');
    await Promise.race([child.done, delay(3000)]);
  }
  if (!child.exited) {
    await log.write('owned_backend_forced_exit', { childPid: child.process.pid });
    child.process.kill('SIGKILL');
    await Promise.race([child.done, delay(3000)]);
  }
  if (!child.exited)
    throw new Error('The supervised backend did not exit; refusing another database owner.');
}

export async function superviseRuntime(
  directory: string,
  options: SupervisorOptions,
): Promise<void> {
  const lease = await acquireRuntimeLease(directory, 'supervisor');
  const log = new RuntimeLog(directory, undefined, 'supervisor');
  const poll = options.pollIntervalMs ?? 5000;
  const minimumBackoff = options.minimumBackoffMs ?? 1000;
  const maximumBackoff = options.maximumBackoffMs ?? 30_000;
  let child: OwnedChild | undefined;
  let retryAt = 0;
  let backoff = minimumBackoff;
  let previous = '';
  let unhealthy = 0;
  await log.write('supervisor_started');
  try {
    while (!options.signal.aborted) {
      try {
        const desired = await readDesiredState(directory);
        if (desired === 'stopped') {
          if (child && !child.exited) await stopOwned(child, options, log);
          else if ((await options.probe()) === 'own') await options.stop();
          if (previous !== 'paused') await log.write('supervisor_paused');
          previous = 'paused';
          await sleep(poll, options.signal);
          continue;
        }
        const health = await options.probe();
        if (health === 'own') {
          if (previous !== 'healthy')
            await log.write('backend_healthy', {
              childPid: child?.process.pid,
              adopted: !child || child.exited,
            });
          previous = 'healthy';
          unhealthy = 0;
          backoff = minimumBackoff;
        } else if (health === 'foreign') {
          if (previous !== 'foreign')
            await log.write('foreign_port_owner', { action: 'preserved' });
          previous = 'foreign';
        } else if (child && !child.exited) {
          unhealthy++;
          if (
            Date.now() - child.startedAt > (options.startupTimeoutMs ?? 30_000) &&
            unhealthy >= 3
          ) {
            await log.write('owned_backend_unhealthy', { childPid: child.process.pid });
            await stopOwned(child, options, log);
            retryAt = Date.now() + backoff;
            backoff = Math.min(backoff * 2, maximumBackoff);
          }
          previous = 'starting';
        } else if (Date.now() >= retryAt) {
          await log.write('backend_start_requested');
          const process = spawn(
            options.nodePath ?? globalThis.process.execPath,
            [...(options.nodeArgs ?? []), options.cliPath, 'serve', '--data-dir', directory],
            {
              windowsHide: true,
              stdio: ['ignore', 'ignore', 'ignore'],
              env: globalThis.process.env,
            },
          );
          const owned: OwnedChild = {
            process,
            startedAt: Date.now(),
            exited: false,
            done: Promise.resolve(),
          };
          owned.done = new Promise<void>((done) => {
            process.once('error', (error) => {
              owned.exited = true;
              void log.write('backend_spawn_failed', diagnosticError(error)).catch(() => {});
              done();
            });
            process.once('exit', (code, signal) => {
              owned.exited = true;
              retryAt = Date.now() + backoff;
              backoff = Math.min(backoff * 2, maximumBackoff);
              void log
                .write('backend_exited', { childPid: process.pid, code, signal })
                .catch(() => {});
              done();
            });
          });
          child = owned;
          unhealthy = 0;
          previous = 'starting';
        }
      } catch (error) {
        await log.write('supervision_error', diagnosticError(error));
        await sleep(Math.max(poll, minimumBackoff), options.signal);
      }
      await sleep(poll, options.signal);
    }
  } finally {
    try {
      if (child && !child.exited) await stopOwned(child, options, log);
      await log.write('supervisor_stopped');
    } finally {
      await lease.release();
    }
  }
}
