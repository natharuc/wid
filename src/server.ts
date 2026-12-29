import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TaskMessages } from './application/task-messages.js';
import { WorkService } from './application/work-service.js';
import type { Journal } from './application/ports.js';
import {
  dismissJournalRecovery,
  JournalBackups,
  openJournal,
  readJournalRecovery,
} from './infrastructure/journal.js';
import { AiHistory } from './infrastructure/ai-history.js';
import { protectDataDirectory } from './infrastructure/data-directory.js';
import { JournalKey } from './infrastructure/journal-key.js';
import { readPromptChecks, recordPromptCheck } from './infrastructure/prompt-check-log.js';
import { watchEventLoop } from './infrastructure/runtime-watchdog.js';
import { createApp } from './interface/http.js';
import { instanceId } from './infrastructure/runtime-identity.js';
import { acquireRuntimeLease } from './infrastructure/runtime-lease.js';
import { RuntimeLog, diagnosticError } from './infrastructure/runtime-log.js';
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
import { isInstalledProgram, terminalCommand } from './infrastructure/windows-runtime.js';
import {
  verifyWindowsPeerOwner,
  type TcpPeerEndpoints,
} from './infrastructure/windows-peer-owner.js';
import { suggestAgentApplications } from './domain/network-agent-scope.js';
import { AiCallTelemetry } from './application/ai-call-telemetry.js';
import { AiCallTelemetryFiles } from './infrastructure/ai-call-telemetry-files.js';
import {
  configureAgentTelemetry,
  configuredAgentTelemetryApplications,
} from './infrastructure/agent-telemetry-configuration.js';
import { cliPath, composition, requireRunning } from './runtime.js';
import { VERSION } from './version.js';

export async function runServer(directory: string) {
  await requireRunning(directory);
  const lease = await acquireRuntimeLease(directory, 'service');
  const log = new RuntimeLog(directory, undefined, 'backend');
  const journalKey = new JournalKey(directory);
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
  let journal: Journal | undefined;
  await log.write('backend_starting', { version: VERSION });
  const stopWatchdog = watchEventLoop(directory);
  try {
    await requireRunning(directory);
    const damagedFile = await settings.replaceDamaged();
    if (damagedFile) await log.write('settings_replaced', { damagedFile });
    const config = await settings.read();
    const windows = process.platform === 'win32';
    const standardFolder =
      resolve(directory).toLowerCase() ===
      resolve(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'wid').toLowerCase();
    const defaultInstall = windows && standardFolder;
    // A folder that the person chose keeps the permissions it has.
    if (defaultInstall)
      await protectDataDirectory(directory).catch((error) =>
        log.write('data_directory_permissions_failed', diagnosticError(error)),
      );
    await journalKey.provision();
    journal = await openJournal(directory, log);
    await requireRunning(directory);
    const store = journal;
    const backups = new JournalBackups(directory, store);
    const backUp = () =>
      backups.run().catch((error) => log.write('journal_backup_failed', diagnosticError(error)));
    const stopping = new AbortController();
    const work = new WorkService(store, undefined, async () => (await settings.read()).timezone);
    const messages = new TaskMessages(store, stopping.signal);
    const aiHistory = new AiHistory({
      directory,
      enabled: async () => (await settings.read()).aiHistory,
      journalKey: () => journalKey.provision(),
      onError: (error) => void log.write('ai_history_read_failed', diagnosticError(error)),
    });
    let closing = false;
    let networkSetup: Promise<void> | undefined;
    // Reported once, because the setup runs again every minute.
    let telemetryProblems: string[] = [];
    const configureTelemetry = async () => {
      const localOwnerKey = await networkFiles.getAccessKey();
      if (!localOwnerKey) return;
      const eligible = [];
      for (const agent of await agents.list()) {
        if (!agent.detected || (agent.id !== 'codex' && agent.id !== 'gemini')) continue;
        const application = agent.id === 'gemini' ? 'gemini-cli' : agent.id;
        if ((await network.capturePermission(application)).recording) eligible.push(agent);
      }
      const results = await configureAgentTelemetry({
        agents: eligible,
        port: config.port,
        localOwnerKey,
      });
      const problems = results.filter(({ configured }) => !configured).map(({ agent }) => agent);
      for (const agent of problems)
        if (!telemetryProblems.includes(agent))
          await log.write('local_call_telemetry_setup_failed', { agent });
      telemetryProblems = problems;
    };
    let refreshed = false;
    const connectAgents = async () => {
      if (!isInstalledProgram(cliPath)) return;
      // The first pass goes through every agent that is on, and only its problems are worth a line.
      const updated = await agents.refresh(refreshed);
      const connections = updated.filter(({ problem }) => problem || refreshed);
      refreshed = true;
      if (standardFolder) connections.push(...(await agents.connectInstalled()));
      for (const { agent, problem } of connections)
        await log.write(problem ? 'agent_connection_failed' : 'agent_connected', {
          agent,
          problem,
        });
    };
    let agentSetup: Promise<void> | undefined;
    // One step after the other, because both can edit the configuration of the same agent.
    const setUpAgents = () => {
      if (closing || agentSetup) return;
      agentSetup = connectAgents()
        .catch((error) => log.write('agent_connection_failed', diagnosticError(error)))
        .then(() => (defaultInstall ? configureTelemetry() : undefined))
        .catch(() => log.write('local_call_telemetry_setup_failed'))
        .finally(() => {
          agentSetup = undefined;
        });
    };
    const initializeNetwork = () => {
      if (!windows) return Promise.resolve();
      networkSetup ??= networkFiles
        .provisionAccessKey(stopping.signal)
        .then(() => {
          if (!closing) network.start();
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
      stopping.abort();
      clearInterval(agentTimer);
      clearInterval(backupTimer);
      await log.write('backend_stopping', { reason });
      const drained = new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done())),
      );
      // An answer that was still open leaves its connection behind, which would hold the end back.
      const idle = setInterval(() => server.closeIdleConnections(), 100);
      await drained.finally(() => clearInterval(idle));
      await networkSetup?.catch(() => {});
      await agentSetup;
      await network.close();
      await aiHistory.close();
      await store.close();
      await log.write('backend_stopped', { reason });
      await lease.release();
      stopWatchdog();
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
    let browserProblem = false;
    const verifyBrowser = async (peer: TcpPeerEndpoints) => {
      try {
        const verified = await verifyWindowsPeerOwner(peer);
        browserProblem = false;
        return verified;
      } catch (error) {
        // The page asks again every few seconds.
        if (!browserProblem) {
          browserProblem = true;
          await log.write('browser_check_unfinished', diagnosticError(error));
        }
        throw error;
      }
    };
    // Other systems have no peer check yet, so any local browser may open a session there.
    const browserSessions = new NetworkBrowserSessions(windows ? verifyBrowser : async () => true);
    const app = createApp({
      access: {
        // The network owner key also proves access to the user's private files.
        authorizes: async (header) =>
          (await journalKey.authorizes(header)) ||
          (await networkFiles.authorizes(header).catch(() => false)),
        prove: (challenge) => journalKey.prove(challenge),
        browserSessions,
      },
      journalRecovery: {
        read: () => readJournalRecovery(directory),
        dismiss: () => dismissJournalRecovery(directory),
      },
      work,
      messages,
      settings,
      agents,
      aiHistory,
      promptChecks: {
        read: () => readPromptChecks(directory),
        record: (agent) => recordPromptCheck(directory, agent),
      },
      instanceId: instanceId(directory),
      webPath: fileURLToPath(new URL('../web/', import.meta.url)),
      command: terminalCommand(cliPath),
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
        browserSessions: windows ? browserSessions : undefined,
        initializeNetwork,
        suggestedApplications: detectNetworkApplications,
        automaticUsage: windows
          ? (days, timezone) => callTelemetry.usage(days, timezone)
          : undefined,
        usageAlerts: windows
          ? (days, timezone) => callTelemetry.usageAlerts(days, timezone)
          : undefined,
        purgeAutomaticUsage: windows ? () => callTelemetry.purge() : undefined,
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
    // Windows can refuse the private folder for a moment, so a failed setup is tried again.
    let networkProblem = false;
    const setUp = () =>
      void initializeNetwork()
        .then(
          () => {
            networkProblem = false;
          },
          async (error) => {
            if (networkProblem) return;
            networkProblem = true;
            await log.write('network_setup_unavailable', diagnosticError(error));
          },
        )
        .finally(setUpAgents);
    const agentTimer = setInterval(setUp, 60_000);
    agentTimer.unref();
    setUp();
    void backUp();
    aiHistory.start();
    const backupTimer = setInterval(backUp, 2 * 60 * 60 * 1000);
    backupTimer.unref();
    await log.write('backend_listening', { port: config.port, instanceId: instanceId(directory) });
    console.log(`WID http://127.0.0.1:${config.port}\nData: ${directory}`);
  } catch (error) {
    await log.write('backend_start_failed', diagnosticError(error));
    await journal?.close();
    await lease.release();
    stopWatchdog();
    throw error;
  }
}
