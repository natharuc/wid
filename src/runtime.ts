import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { SettingsStore } from './infrastructure/settings.js';
import { AgentManager } from './infrastructure/agents.js';
import { JournalKey } from './infrastructure/journal-key.js';
import { instanceId } from './infrastructure/runtime-identity.js';
import { RuntimeLog, diagnosticError } from './infrastructure/runtime-log.js';
import { readDesiredState } from './infrastructure/runtime-state.js';
import { superviseRuntime, type SupervisorOptions } from './infrastructure/runtime-supervisor.js';
import { WindowsAutostart } from './infrastructure/windows-autostart.js';
import { terminalCommand, usesWindowsService } from './infrastructure/windows-runtime.js';

export { instanceId } from './infrastructure/runtime-identity.js';
export { readDesiredState, setDesiredState } from './infrastructure/runtime-state.js';
export const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
export function composition(directory: string) {
  const settings = new SettingsStore(directory);
  return { settings, agents: new AgentManager(settings, cliPath) };
}
export async function serviceUrl(directory: string) {
  return `http://127.0.0.1:${await new SettingsStore(directory).readPort()}`;
}

// Another program can listen on the port while WID is stopped. The answer proves that the service
// holds the local key, before any key or record is sent to it.
export async function probeService(
  url: string,
  directory: string,
  timeoutMs = 700,
): Promise<'own' | 'foreign' | 'unavailable'> {
  const challenge = randomBytes(24).toString('base64url');
  try {
    const response = await fetch(`${url}/health`, {
      headers: { 'X-WID-Challenge': challenge },
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      const result = (await response.json()) as {
        service?: string;
        instanceId?: string;
        proof?: unknown;
      };
      return response.ok &&
        result.service === 'wid' &&
        result.instanceId === instanceId(directory) &&
        (await new JournalKey(directory).accepts(challenge, result.proof))
        ? 'own'
        : 'foreign';
    } catch {
      return 'foreign';
    }
  } catch {
    return 'unavailable';
  }
}
export async function isHealthy(url: string, directory?: string) {
  if (directory) return (await probeService(url, directory)) === 'own';
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(700) });
    return response.ok && ((await response.json()) as { service?: string }).service === 'wid';
  } catch {
    return false;
  }
}

export async function requireRunning(directory: string) {
  if ((await readDesiredState(directory)) === 'stopped')
    throw new Error(
      `WID was stopped explicitly. Run ${terminalCommand(cliPath)} start to resume it.`,
    );
}

// Agent processes import this module, so the server and its dependencies load only on demand.
export async function runServer(directory: string) {
  const server = await import('./server.js');
  return server.runServer(directory);
}

export interface EnsureOptions {
  cliPath?: string;
  nodePath?: string;
  nodeArgs?: string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  autostart?: Pick<WindowsAutostart, 'status' | 'start'> | false;
}
export async function ensureServer(directory: string, options: EnsureOptions = {}) {
  await requireRunning(directory);
  const url = await serviceUrl(directory);
  const health = await probeService(url, directory);
  if (health === 'own') return url;
  if (health === 'foreign')
    throw new Error(
      'Another application or WID data directory is using this port. Its process was preserved.',
    );
  const executable = options.cliPath ?? cliPath;
  if (executable.endsWith('.ts') && !options.nodeArgs?.length)
    throw new Error('Run npm run build before starting in the background.');
  const managedByWindows = usesWindowsService();
  // An agent can run inside an app that keeps new files to itself. The service has its own log.
  const log = managedByWindows ? undefined : new RuntimeLog(directory);
  const autostart =
    managedByWindows || options.autostart === false
      ? undefined
      : (options.autostart ??
        (process.platform === 'win32'
          ? new WindowsAutostart({
              directory,
              nodePath: options.nodePath ?? process.execPath,
              cliPath: executable,
              instanceId: instanceId(directory),
            })
          : undefined));
  let failure: Error | undefined;
  if (log && autostart && (await autostart.status()).installed) {
    await log.write('scheduled_supervisor_start_requested');
    await autostart.start();
  } else if (log) {
    await log.write('background_start_requested');
    const node = options.nodePath ?? process.execPath;
    const child = spawn(
      node,
      [...(options.nodeArgs ?? []), executable, 'serve', '--data-dir', resolve(directory)],
      {
        // Windows lets nobody delete the folder in which a program runs, and an agent runs in a
        // project. The folder of Node.js is in use anyway.
        cwd: dirname(node),
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: process.env,
      },
    );
    child.once('error', (error) => {
      failure = error;
      void log.write('background_spawn_failed', diagnosticError(error)).catch(() => {});
    });
    child.once('exit', (code, signal) => {
      void log
        .write('background_backend_exited', { childPid: child.pid, code, signal })
        .catch(() => {});
    });
    child.unref();
  }
  // Many agents end a call that takes a minute.
  const deadline = Date.now() + (options.timeoutMs ?? 50_000);
  while (Date.now() < deadline) {
    await requireRunning(directory);
    if (failure) throw failure;
    const state = await probeService(url, directory);
    if (state === 'own') return url;
    if (state === 'foreign')
      throw new Error('Another application acquired the WID port. Its process was preserved.');
    await delay(options.pollIntervalMs ?? 250);
  }
  await log?.write('background_start_timeout');
  if (managedByWindows) {
    throw new Error(
      'WID does not answer. Its Windows service can be installing an update, so try again in a minute. If it still does not answer, check the WID service in Windows Services.',
    );
  }
  throw new Error(
    'WID did not start. Check logs/backend.jsonl and logs/client.jsonl in its data directory for startup diagnostics.',
  );
}

export async function stopServer(directory: string): Promise<boolean> {
  const url = await serviceUrl(directory);
  const state = await probeService(url, directory);
  if (state === 'foreign')
    throw new Error('The WID port belongs to another instance; its process was preserved.');
  if (state === 'unavailable') return false;
  const response = await fetch(`${url}/api/shutdown`, {
    method: 'POST',
    headers: {
      'X-WID-Client': 'wid',
      Authorization: `Bearer ${await new JournalKey(directory).read()}`,
    },
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('WID rejected the graceful shutdown request.');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lockExists = await access(join(directory, 'service.lock')).then(
      () => true,
      (error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!lockExists && !(await isHealthy(url, directory))) return true;
    await delay(100);
  }
  throw new Error(
    'WID shutdown has not finished. Preserve its data directory and inspect logs/backend.jsonl.',
  );
}

export async function supervise(
  directory: string,
  options: Partial<Omit<SupervisorOptions, 'probe' | 'stop'>> = {},
): Promise<void> {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const url = await serviceUrl(directory);
  try {
    await superviseRuntime(directory, {
      ...options,
      cliPath: options.cliPath ?? cliPath,
      signal,
      probe: () => probeService(url, directory),
      stop: () => stopServer(directory),
    });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
