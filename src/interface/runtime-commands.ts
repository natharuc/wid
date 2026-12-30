import { join } from 'node:path';
import { openInBrowser } from '../infrastructure/browser.js';
import { WindowsAutostart } from '../infrastructure/windows-autostart.js';
import { usesWindowsService } from '../infrastructure/windows-runtime.js';
import { runtimeLeaseOwner } from '../infrastructure/runtime-lease.js';
import { setTimeout as delay } from 'node:timers/promises';
import {
  cliPath,
  ensureServer,
  instanceId,
  isHealthy,
  readDesiredState,
  runServer,
  serviceUrl,
  setDesiredState,
  stopServer,
} from '../runtime.js';

function autostart(directory: string) {
  return new WindowsAutostart({
    directory,
    nodePath: process.execPath,
    cliPath,
    instanceId: instanceId(directory),
  });
}

type AutostartManager = Pick<WindowsAutostart, 'status' | 'install' | 'start' | 'stop'>;
type SupervisorOwner = { pid: number; token: string };

interface AutostartInstallOptions {
  ensureServer?: typeof ensureServer;
  stopServer?: typeof stopServer;
  supervisorOwner?: (directory: string) => Promise<SupervisorOwner | undefined>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export async function installAutostart(
  directory: string,
  manager: AutostartManager,
  options: AutostartInstallOptions = {},
) {
  const owner = options.supervisorOwner ?? ((path) => runtimeLeaseOwner(path, 'supervisor'));
  const inspect = async () => {
    const [status, supervisor] = await Promise.all([manager.status(), owner(directory)]);
    return { status, supervisor };
  };
  const previous = await inspect();
  const desired = await readDesiredState(directory);
  const ready = (current: Awaited<ReturnType<typeof inspect>>) =>
    current.status.installed &&
    current.status.running &&
    current.supervisor !== undefined &&
    current.supervisor.token !== previous.supervisor?.token;
  await manager.install();
  try {
    if (previous.status.running) {
      await setDesiredState(directory, 'stopped');
      await (options.stopServer ?? stopServer)(directory);
      await manager.stop();
    }
    await setDesiredState(directory, 'running');
    await manager.start();
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    let current = await inspect();
    while (!ready(current)) {
      if (Date.now() >= deadline)
        throw new Error(
          'WID scheduled supervisor did not become ready. Check the scheduled task and logs/supervisor.jsonl in its data directory.',
        );
      await delay(options.pollIntervalMs ?? 250);
      current = await inspect();
    }
    const url = await (options.ensureServer ?? ensureServer)(directory);
    current = await inspect();
    if (!ready(current))
      throw new Error('WID scheduled supervisor stopped before installation was confirmed.');
    return { ...current.status, url };
  } catch (error) {
    try {
      await setDesiredState(directory, desired);
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        'WID autostart installation failed and its previous desired state could not be restored.',
      );
    }
    throw error;
  }
}

export async function startRuntime(directory: string, background: boolean) {
  await setDesiredState(directory, 'running');
  if (
    background ||
    usesWindowsService() ||
    (process.platform === 'win32' && (await autostart(directory).status()).installed)
  )
    console.log(await ensureServer(directory));
  else await runServer(directory);
}

// What a person types to see WID, also after a stop or a restart of the computer.
export async function openDashboard(directory: string) {
  await setDesiredState(directory, 'running');
  const url = await ensureServer(directory);
  console.log(`WID runs at ${url}`);
  openInBrowser(url);
}

export async function stopRuntime(directory: string) {
  await setDesiredState(directory, 'stopped');
  console.log((await stopServer(directory)) ? 'WID stopped.' : 'WID is already stopped.');
}

export async function runtimeStatus(directory: string) {
  const url = await serviceUrl(directory);
  console.log({
    url,
    running: await isHealthy(url, directory),
    desired: await readDesiredState(directory),
    directory,
    logs: join(directory, 'logs'),
  });
}

export async function autostartCommand(directory: string, command?: string) {
  if (usesWindowsService()) {
    throw new Error('The MSI manages WID through Windows Services.');
  }
  const manager = autostart(directory);
  if (command === 'status') {
    console.log({ ...(await manager.status()), desired: await readDesiredState(directory) });
    return;
  }
  if (command === 'repair') {
    console.log(await manager.repair());
    return;
  }
  if (command === 'remove') {
    await manager.status();
    await setDesiredState(directory, 'stopped');
    await stopServer(directory);
    console.log(await manager.remove());
    return;
  }
  if (command !== 'install')
    throw new Error('Use widpad autostart install, status, repair or remove.');
  if (process.env.WID_DATABASE_URL)
    throw new Error(
      'Autostart does not persist database credentials. Remove the process-only WID_DATABASE_URL setting before installing embedded-database autostart.',
    );
  if (cliPath.endsWith('.ts')) throw new Error('Run npm run build before installing autostart.');
  console.log(await installAutostart(directory, manager));
}
