import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultDataDir, agentIds, promptProtectionSetting } from './infrastructure/settings.js';
import { rules } from './infrastructure/agent-rules.js';
import { JournalKey } from './infrastructure/journal-key.js';
import {
  cliPath,
  composition,
  ensureServer,
  isHealthy,
  readDesiredState,
  runServer,
  serviceUrl,
  setDesiredState,
  stopServer,
  supervise,
} from './runtime.js';
import { setTimeout as delay } from 'node:timers/promises';
import { runStdio } from './interface/stdio.js';
import {
  autostartCommand,
  openDashboard,
  runtimeStatus,
  startRuntime,
  stopRuntime,
} from './interface/runtime-commands.js';
import { VERSION } from './version.js';
import { aiCommand, networkCommand, securityReportCommand } from './interface/network-commands.js';
import { securityCommand } from './interface/security-command.js';
import { installWithNpm, runsFromNpx } from './interface/install-command.js';
import {
  contentProtectionMode,
  promptProtectionAgent,
  promptProtectionAgentLabels,
} from './domain/content-alert.js';
import { runPromptProtectionHook } from './interface/prompt-protection-hook.js';
import {
  promptProtectionHookCommand,
  installPromptProtectionHook,
  installMcpPromptHook,
  migrateMcpPromptHook,
} from './infrastructure/prompt-protection-config.js';
import { usesWindowsService } from './infrastructure/windows-runtime.js';

const help = `WID — what I did?

widpad                       Open the dashboard; starts WID when it is not running
npx widpad@latest            Install or update WID with npm, start it and open the dashboard
widpad start [--background]  Local dashboard and MCP; resumes a stopped service
widpad autostart install|status|repair|remove  Windows user startup and supervision
widpad supervise             Run the background supervisor in the foreground
widpad setup                 Show the agents on this computer
widpad agent <${agentIds.join('|')}> [--disable]
widpad disconnect            Turn off every agent before removing WID; keeps the journal
widpad hook-install claude [--disable]  Optional SessionStart reminder
widpad mcp --agent <id>      MCP stdio; recovers the local server if needed
widpad report [YYYY-MM]      Recorded human time and coverage
widpad access                Print the local key for clients that use the HTTP address
widpad network access|status|enable|pause|resume|disable|report|purge
widpad network enable --application <name> [--retention-days 1-7] --consent
widpad network share|unshare --agent <id> [--consent]  Totals that an agent may read
widpad ai report|import      Request totals; import reads JSON from stdin with --consent
widpad security check        Check explicitly selected UTF-8 text piped into stdin
widpad security report       Alerts and coverage as JSON
widpad security <codex|claude> <off|alert|block-critical>  Check prompts before they are sent
widpad status                Address, state, data folder and logs
widpad stop                  Pause automatic recovery and stop the local server

--data-dir <path>            Persistent data directory
WID_DATABASE_URL             Optional external PostgreSQL database
Local service. It sends none of your data.`;

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      application: { type: 'string', multiple: true },
      'retention-days': { type: 'string' },
      consent: { type: 'boolean' },
      confirm: { type: 'boolean' },
      agent: { type: 'string' },
      background: { type: 'boolean' },
      disable: { type: 'boolean' },
      help: { type: 'boolean' },
      version: { type: 'boolean' },
    },
  });
  const directory = resolve(values['data-dir'] ?? defaultDataDir());
  if (values.version) return console.log(VERSION);
  const [command = runsFromNpx(cliPath) ? 'install' : 'open', target] = positionals;
  const { settings, agents } = composition(directory);
  if (values.help || command === 'help') return console.log(help);
  switch (command) {
    case 'install':
      await installWithNpm(directory);
      break;
    case 'open':
      await openDashboard(directory);
      break;
    case 'setup':
      await settings.update((current) => current);
      console.table(await agents.list());
      console.log(
        'WID turns on each agent that it finds, once. Use widpad agent <id> [--disable] or the dashboard to change one.',
      );
      break;
    case 'start':
      await startRuntime(directory, !!values.background);
      break;
    case 'supervise':
      await supervise(directory);
      break;
    case 'serve':
      await runServer(directory);
      break;
    case 'service-run':
      while ((await readDesiredState(directory)) === 'stopped') await delay(1000);
      await runServer(directory);
      break;
    case 'service-stop':
      await stopServer(directory);
      break;
    case 'service-resume':
      await setDesiredState(directory, 'running');
      break;
    case 'service-migrate-agents': {
      if (!usesWindowsService())
        throw new Error('Run this command with the installed Windows service runtime.');
      const config = await settings.read();
      const failures: string[] = [];
      for (const agent of agentIds) {
        const protectionAgent = promptProtectionAgent.safeParse(agent);
        const protectionEnabled =
          protectionAgent.success &&
          config[promptProtectionSetting[protectionAgent.data]] !== 'off';
        try {
          if (config.agents[agent] || protectionEnabled) await agents.setEnabled(agent, true, true);
          if (protectionAgent.success) {
            if (protectionEnabled) await installMcpPromptHook(protectionAgent.data);
            else await migrateMcpPromptHook(protectionAgent.data);
          }
        } catch (error) {
          failures.push(`${agent}: ${error instanceof Error ? error.message : error}`);
        }
      }
      if (failures.length)
        throw new Error(`Some agent settings were not updated. ${failures.join(' ')}`);
      break;
    }
    case 'autostart':
      await autostartCommand(directory, target);
      break;
    case 'agent': {
      const id = z.enum(agentIds).parse(target);
      await agents.setEnabled(id, !values.disable);
      console.log(`${id}: ${values.disable ? 'disabled' : 'enabled'}. Open a new agent session.`);
      break;
    }
    case 'disconnect': {
      if (await isHealthy(await serviceUrl(directory), directory))
        throw new Error('Stop WID first. While it runs, it turns on the agents that it finds.');
      await settings.replaceDamaged();
      const connections = await agents.disconnect();
      for (const { agent, problem } of connections)
        console.log(`${agent}: ${problem ?? 'WID removed'}`);
      if (connections.some(({ problem }) => problem)) process.exitCode = 1;
      break;
    }
    case 'hook-install':
      if (target !== 'claude') throw new Error('Only Claude Code SessionStart is supported.');
      await agents.installClaudeHook(!values.disable);
      console.log(`Claude SessionStart reminder ${values.disable ? 'removed' : 'installed'}.`);
      break;
    case 'hook': {
      if (target !== 'claude') throw new Error('Unknown hook.');
      const active = (await settings.read()).agents.claude;
      console.log(
        JSON.stringify(
          active
            ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rules } }
            : {},
        ),
      );
      break;
    }
    case 'mcp':
      await runStdio(directory, z.enum(agentIds).parse(values.agent));
      break;
    case 'report': {
      const url = await ensureServer(directory);
      const timezone = (await settings.read()).timezone;
      const month =
        target ??
        new Intl.DateTimeFormat('sv-SE', {
          timeZone: timezone,
          year: 'numeric',
          month: '2-digit',
        }).format(new Date());
      const response = await fetch(`${url}/api/month/${encodeURIComponent(month)}`, {
        headers: { Authorization: `Bearer ${await new JournalKey(directory).read()}` },
      });
      if (!response.ok) throw new Error('Use YYYY-MM for the report month.');
      console.log(JSON.stringify(await response.json(), null, 2));
      break;
    }
    case 'access': {
      const key = await new JournalKey(directory).read();
      if (!key)
        throw new Error('WID creates the local key when it starts. Start it and try again.');
      console.log(key);
      break;
    }
    case 'network':
      await networkCommand(directory, target, values);
      break;
    case 'ai':
      await aiCommand(directory, target, !!values.consent, positionals.length > 2);
      break;
    case 'security': {
      const hookAgent =
        target?.endsWith('-hook') && promptProtectionAgent.safeParse(target.slice(0, -5));
      const promptAgent = promptProtectionAgent.safeParse(target);
      if (hookAgent && hookAgent.success && positionals.length === 2)
        console.log(JSON.stringify(await runPromptProtectionHook(hookAgent.data, directory)));
      else if (promptAgent.success && positionals.length === 3) {
        const agent = promptAgent.data;
        const mode = contentProtectionMode.parse(positionals[2]);
        if (mode !== 'off') {
          if (process.platform !== 'win32') throw new Error('WID content hooks require Windows.');
          if (usesWindowsService()) await installMcpPromptHook(agent);
          else
            await installPromptProtectionHook(
              agent,
              promptProtectionHookCommand(agent, process.execPath, cliPath, directory),
            );
        }
        await settings.update((current) => ({
          ...current,
          [promptProtectionSetting[agent]]: mode,
        }));
        console.log(`${promptProtectionAgentLabels[agent]} prompt protection is set to ${mode}.`);
        if (mode !== 'off' && agent === 'codex')
          console.log('Review the WID hook in Codex before it can run.');
        if (mode !== 'off' && agent === 'claude')
          console.log('Checks apply to local Claude Code sessions.');
      } else if (target === 'report' && positionals.length === 2)
        await securityReportCommand(directory);
      else await securityCommand(target, positionals.length > 2);
      break;
    }
    case 'status':
      await runtimeStatus(directory);
      break;
    case 'stop':
      await stopRuntime(directory);
      break;
    default:
      throw new Error('Unknown command. Use widpad --help.');
  }
}
main().catch((error) => {
  console.error(
    error instanceof z.ZodError
      ? error.issues.map((issue) => issue.message).join('; ')
      : (error as Error).message,
  );
  process.exitCode = 1;
});
