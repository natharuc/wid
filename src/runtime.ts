import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkService } from './application/work-service.js';
import { openDatabase, migrate } from './infrastructure/database.js';
import { SqlWorkStore } from './infrastructure/work-store.js';
import { SettingsStore } from './infrastructure/settings.js';
import { AgentManager } from './infrastructure/agents.js';
import { createApp } from './interface/http.js';
import { instanceId } from './infrastructure/runtime-identity.js';
import { acquireRuntimeLease } from './infrastructure/runtime-lease.js';
import { RuntimeLog, diagnosticError } from './infrastructure/runtime-log.js';
import { readDesiredState } from './infrastructure/runtime-state.js';
import { superviseRuntime, type SupervisorOptions } from './infrastructure/runtime-supervisor.js';
import { WindowsAutostart } from './infrastructure/windows-autostart.js';
import { usesWindowsService } from './infrastructure/windows-runtime.js';
import { NetworkFiles } from './infrastructure/network-files.js';
import { NetworkSnapshots } from './application/network-snapshots.js';
import { WindowsNetworkCollector } from './infrastructure/windows-network-collector.js';
import { PrivateNetworkDirectory } from './infrastructure/private-network-directory.js';
import { AiReports } from './application/ai-reports.js';
import { AiReportFiles } from './infrastructure/ai-report-files.js';
import { NetworkRisk } from './application/network-risk.js';
import { NetworkRiskFiles } from './infrastructure/network-risk-files.js';
import { classifyApplication } from './domain/ai-app-catalog.js';
import { NetworkMcpAccess } from './interface/network-mcp.js';
import { NetworkBrowserSessions } from './interface/network-browser-sessions.js';
import { verifyWindowsPeerOwner } from './infrastructure/windows-peer-owner.js';
import { suggestAgentApplications } from './domain/network-agent-scope.js';
import { AiCallTelemetry } from './application/ai-call-telemetry.js';
import { AiCallTelemetryFiles } from './infrastructure/ai-call-telemetry-files.js';
import {
  configureAgentTelemetry,
  configuredAgentTelemetryApplications,
} from './infrastructure/agent-telemetry-configuration.js';

export { instanceId } from './infrastructure/runtime-identity.js';
export { readDesiredState, setDesiredState } from './infrastructure/runtime-state.js';
export const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));
export function composition(directory: string) {
  const settings = new SettingsStore(directory);
  return { settings, agents: new AgentManager(settings, cliPath) };
}
export async function serviceUrl(directory: string) {
  return `http://127.0.0.1:${(await new SettingsStore(directory).read()).port}`;
}

export async function probeService(
  url: string,
  directory: string,
): Promise<'own' | 'foreign' | 'unavailable'> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(700) });
    try {
      const result = (await response.json()) as { service?: string; instanceId?: string };
      return response.ok && result.service === 'wid' && result.instanceId === instanceId(directory)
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

async function requireRunning(directory: string) {
  if ((await readDesiredState(directory)) === 'stopped')
    throw new Error('WID was stopped explicitly. Run wid start to resume it.');
}

export async function runServer(directory: string) {
  await requireRunning(directory);
  const lease = await acquireRuntimeLease(directory, 'service');
  const log = new RuntimeLog(directory, undefined, 'backend');
  const networkFiles = new NetworkFiles(directory);
  const privateNetwork = new PrivateNetworkDirectory(directory);
  const ai = new AiReports(new AiReportFiles(privateNetwork));
  const callTelemetry = new AiCallTelemetry(new AiCallTelemetryFiles(privateNetwork));
  const risk = new NetworkRisk(new NetworkRiskFiles(directory));
  const { settings, agents } = composition(directory);
  const detectNetworkApplications = async () => suggestAgentApplications(await agents.list());
  const network = new NetworkSnapshots(
    new WindowsNetworkCollector(),
    networkFiles,
    async (snapshot) => {
      const rules = await ai.classificationRules();
      await risk.observe(
        snapshot,
        undefined,
        (application) => classifyApplication(application, rules)?.service ?? null,
      );
    },
    () => risk.prune(),
    detectNetworkApplications,
  );
  let database: Awaited<ReturnType<typeof openDatabase>> | undefined;
  await log.write('backend_starting');
  try {
    await requireRunning(directory);
    const config = await settings.read();
    database = await openDatabase(join(directory, 'postgres'), process.env.WID_DATABASE_URL);
    await migrate(database);
    await requireRunning(directory);
    const work = new WorkService(
      new SqlWorkStore(database),
      undefined,
      async () => (await settings.read()).timezone,
    );
    let closing = false;
    let networkSetup: Promise<void> | undefined;
    let telemetrySetup: Promise<void> | undefined;
    const windows = process.platform === 'win32';
    const defaultInstall =
      windows &&
      resolve(directory).toLowerCase() ===
        resolve(
          process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'),
          'wid',
        ).toLowerCase();
    const configureTelemetry = () => {
      if (!defaultInstall || closing || telemetrySetup) return;
      telemetrySetup = (async () => {
        const localOwnerKey = await networkFiles.getAccessKey();
        if (!localOwnerKey) return;
        const installed = await agents.list();
        const eligible = [];
        for (const agent of installed) {
          if (!agent.detected || (agent.id !== 'codex' && agent.id !== 'gemini')) continue;
          const application = agent.id === 'gemini' ? 'gemini-cli' : agent.id;
          if ((await network.capturePermission(application)).recording) eligible.push(agent);
        }
        const results = await configureAgentTelemetry({
          agents: eligible,
          port: config.port,
          localOwnerKey,
        });
        for (const result of results) {
          if (!result.configured)
            await log.write('local_call_telemetry_setup_failed', { agent: result.agent });
        }
      })()
        .catch(() => log.write('local_call_telemetry_setup_failed'))
        .finally(() => {
          telemetrySetup = undefined;
        });
    };
    let telemetryTimer: NodeJS.Timeout | undefined;
    const initializeNetwork = () => {
      if (!windows) return Promise.resolve();
      networkSetup ??= networkFiles
        .provisionAccessKey()
        .then(() => {
          if (!closing) {
            network.start();
            configureTelemetry();
            if (defaultInstall) {
              telemetryTimer = setInterval(configureTelemetry, 60_000);
              telemetryTimer.unref();
            }
          }
        })
        .catch((error) => {
          networkSetup = undefined;
          throw error;
        });
      return networkSetup;
    };
    const close = async (reason: string) => {
      if (closing) return;
      closing = true;
      clearInterval(telemetryTimer);
      await log.write('backend_stopping', { reason });
      const drained = new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      );
      server.closeIdleConnections();
      await drained;
      await networkSetup?.catch(() => {});
      await telemetrySetup;
      await network.close();
      await database!.close();
      await log.write('backend_stopped', { reason });
      await lease.release();
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
      process.exitCode = 0;
    };
    const interrupt = () => {
      void close('SIGINT');
    };
    const terminate = () => {
      void close('SIGTERM');
    };
    const app = createApp({
      work,
      settings,
      agents,
      instanceId: instanceId(directory),
      webPath: fileURLToPath(new URL('../web/', import.meta.url)),
      aiCallTelemetry: windows
        ? {
            telemetry: callTelemetry,
            key: () => networkFiles.getAccessKey(),
            timezone: async () => (await settings.read()).timezone,
            capturePermission: (application) => network.capturePermission(application),
          }
        : undefined,
      network: {
        network,
        ai,
        risk,
        promptProtectionModes: async () => {
          const { codexContentProtection, claudeContentProtection } = await settings.read();
          return { codex: codexContentProtection, claude: claudeContentProtection };
        },
        agentAccess: new NetworkMcpAccess(privateNetwork),
        agentEnabled: async (agent) => (await settings.read()).agents[agent],
        authorizes: (header) => networkFiles.authorizes(header),
        timezone: async () => (await settings.read()).timezone,
        browserSessions:
          process.platform === 'win32'
            ? new NetworkBrowserSessions(verifyWindowsPeerOwner)
            : undefined,
        initializeNetwork,
        suggestedApplications: detectNetworkApplications,
        automaticUsage: windows
          ? (days, timezone) => callTelemetry.usage(days, timezone)
          : undefined,
        usageAlerts: windows ? (days, timezone) => callTelemetry.usageAlerts(days, timezone) : undefined,
        configuredTelemetryApplications: windows
          ? async () => {
              const key = await networkFiles.getAccessKey();
              return key ? configuredAgentTelemetryApplications(config.port, key) : [];
            }
          : undefined,
      },
      onShutdown: () => {
        void close('shutdown_requested');
      },
    });
    const server = app.listen(config.port, '127.0.0.1');
    await new Promise<void>((done, reject) => {
      server.once('listening', done);
      server.once('error', reject);
    });
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    void initializeNetwork().catch(() => log.write('network_setup_unavailable'));
    await log.write('backend_listening', { port: config.port, instanceId: instanceId(directory) });
    console.log(`WID http://127.0.0.1:${config.port}\nData: ${directory}`);
  } catch (error) {
    await log.write('backend_start_failed', diagnosticError(error));
    await database?.close();
    await lease.release();
    throw error;
  }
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
  const log = new RuntimeLog(directory);
  const managedByWindows = usesWindowsService();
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
  if (managedByWindows) {
    await log.write('windows_service_readiness_requested');
  } else if (autostart && (await autostart.status()).installed) {
    await log.write('scheduled_supervisor_start_requested');
    await autostart.start();
  } else {
    await log.write('background_start_requested');
    const child = spawn(
      options.nodePath ?? process.execPath,
      [...(options.nodeArgs ?? []), executable, 'serve', '--data-dir', resolve(directory)],
      { detached: true, windowsHide: true, stdio: 'ignore', env: process.env },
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
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    await requireRunning(directory);
    if (failure) throw failure;
    const state = await probeService(url, directory);
    if (state === 'own') return url;
    if (state === 'foreign')
      throw new Error('Another application acquired the WID port. Its process was preserved.');
    await delay(options.pollIntervalMs ?? 250);
  }
  await log.write('background_start_timeout');
  if (managedByWindows) {
    throw new Error('The WID Windows service did not become ready. Check its status in Windows Services.');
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
    headers: { 'X-WID-Client': 'wid' },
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
