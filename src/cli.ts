import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultDataDir, agentIds } from './infrastructure/settings.js';
import { rules } from './infrastructure/agent-rules.js';
import { composition, ensureServer, runServer, supervise } from './runtime.js';
import { runStdio } from './interface/stdio.js';
import {
  autostartCommand,
  runtimeStatus,
  startRuntime,
  stopRuntime,
} from './interface/runtime-commands.js';
import { VERSION } from './version.js';
import { aiCommand, networkCommand, securityReportCommand } from './interface/network-commands.js';
import { securityCommand } from './interface/security-command.js';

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
  const [command = 'start', target] = positionals;
  const { settings, agents } = composition(directory);
  if (values.help || command === 'help')
    return console.log(
      `wid — what I did?\n\nwid start [--background]   Local dashboard and MCP; resumes a stopped service\nwid autostart install|status|remove  Windows user startup and supervision\nwid supervise            Run the background supervisor in the foreground\nwid setup                Detect agents; no automatic config writes\nwid agent <${agentIds.join('|')}> [--disable]\nwid hook-install claude [--disable]  Optional SessionStart reminder\nwid mcp --agent <id>      MCP stdio; recovers the local server if needed\nwid report [YYYY-MM]     Recorded human time and coverage\nwid network access|status|enable|pause|resume|disable|report|purge\nwid network enable --application <name> [--retention-days 1-7] --consent\nwid security check       Check explicitly selected UTF-8 text piped into stdin\nwid status\nwid stop                 Pause automatic recovery and stop the local server\n\n--data-dir <path>         Persistent data directory\nWID_DATABASE_URL         Optional external PostgreSQL database\nLocal service, no telemetry or transcript collection.`,
    );
  switch (command) {
    case 'setup':
      await settings.update((current) => current);
      console.table(await agents.list());
      console.log('Use wid agent <id> or the dashboard to activate WID.');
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
    case 'autostart':
      await autostartCommand(directory, target);
      break;
    case 'agent': {
      const id = z.enum(agentIds).parse(target);
      await agents.setEnabled(id, !values.disable);
      if (id === 'claude' && values.disable) await agents.installClaudeHook(false);
      console.log(`${id}: ${values.disable ? 'disabled' : 'enabled'}. Open a new agent session.`);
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
      const response = await fetch(`${url}/api/month/${encodeURIComponent(month)}`);
      if (!response.ok) throw new Error('Use YYYY-MM for the report month.');
      console.log(JSON.stringify(await response.json(), null, 2));
      break;
    }
    case 'network':
      await networkCommand(directory, target, values);
      break;
    case 'ai':
      await aiCommand(directory, target, !!values.consent, positionals.length > 2);
      break;
    case 'security':
      if (target === 'report' && positionals.length === 2) await securityReportCommand(directory);
      else await securityCommand(target, positionals.length > 2);
      break;
    case 'status':
      await runtimeStatus(directory);
      break;
    case 'stop':
      await stopRuntime(directory);
      break;
    default:
      throw new Error('Unknown command. Use wid --help.');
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
