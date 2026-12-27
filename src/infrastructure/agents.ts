import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { parse } from 'smol-toml';
import { WorkError } from '../domain/work.js';
import {
  agentIds,
  atomicWrite,
  readOptional,
  type AgentId,
  type SettingsStore,
} from './settings.js';
import { ruleBlock } from './agent-rules.js';
import { agentCatalog, agentPaths, exists, hasCopilotExtension } from './agent-catalog.js';
import { editServerConfig } from './json-agent-config.js';
import { usesWindowsService } from './windows-runtime.js';

const tomlMarker = /(?:\r?\n)?# wid:begin\r?\n[\s\S]*?# wid:end\r?\n?/g;
const ruleMarker = /(?:\r?\n)?<!-- wid:begin -->\r?\n[\s\S]*?<!-- wid:end -->\r?\n?/g;
// The added block takes the line endings that the file already uses.
const appendBlock = (original: string, clean: string, block: string) =>
  clean.trimEnd() + `\n\n${block}\n`.replaceAll('\n', original.includes('\r\n') ? '\r\n' : '\n');

export class AgentManager {
  constructor(
    private readonly settings: SettingsStore,
    private readonly cliPath: string,
    private readonly home = homedir(),
    private readonly nodePath = process.execPath,
  ) {}
  async list() {
    const settings = await this.settings.read();
    return Promise.all(
      agentIds.map(async (id) => {
        const paths = await agentPaths(id, this.home);
        const installed =
          (await exists(paths.config)) ||
          (await exists(paths.directory)) ||
          (id === 'copilot' && (await hasCopilotExtension(this.home))) ||
          (await this.onPath(id === 'claude' ? 'claude' : id));
        return {
          id,
          ...agentCatalog[id],
          detected: installed,
          enabled: settings.agents[id],
          rules: paths.rules ? 'Global instructions' : 'MCP instructions',
          hook: id === 'claude' ? 'SessionStart (opt-in CLI)' : null,
          configPath: paths.config,
        };
      }),
    );
  }
  async setEnabled(id: AgentId, enabled: boolean, migrateLegacyWindows = false) {
    return this.settings.update(async (settings) => {
      const paths = await agentPaths(id, this.home);
      if (paths.conflict) throw new WorkError(paths.conflict, 409);
      const original = await readOptional(paths.config);
      const entry = {
        command: this.nodePath,
        args: [this.cliPath, 'mcp', '--agent', id, '--data-dir', this.settings.directory],
      };
      const isOwned = (value: unknown) => this.ownedEntry(value) ||
        (migrateLegacyWindows && this.legacyWindowsEntry(value, id));
      let updated: string;
      if (id === 'codex') {
        const prior = (
          parse(original || '').mcp_servers as Record<string, { args?: unknown[] }> | undefined
        )?.wid;
        if (original.includes('# wid:begin') && prior && !isOwned(prior))
          throw new WorkError('A wid entry from another installation already exists.', 409);
        const clean = original.replace(tomlMarker, '');
        const parsed = parse(clean || '');
        const unmarked = (parsed.mcp_servers as Record<string, unknown> | undefined)?.wid;
        if (enabled && unmarked && migrateLegacyWindows && isOwned(unmarked)) {
          const table = /(^\[mcp_servers\.wid\][^\S\r\n]*\r?\n)([\s\S]*?)(?=^\[|(?![\s\S]))/m;
          let updatedTable = false;
          updated = original.replace(table, (_table, header: string, body: string) => {
            const command = /^[ \t]*command[ \t]*=[^\r\n]*/m;
            const args = /^[ \t]*args[ \t]*=[^\r\n]*/m;
            if (!command.test(body) || !args.test(body))
              throw new WorkError('Cannot migrate an unsupported WID MCP table layout.', 409);
            updatedTable = true;
            return header + body.replace(command, () => `command = ${JSON.stringify(entry.command)}`)
              .replace(args, () => `args = ${JSON.stringify(entry.args)}`);
          });
          if (!updatedTable) throw new WorkError('Cannot locate the WID MCP table.', 409);
        } else if (unmarked) {
          throw new WorkError(
            'A wid MCP entry that does not belong to this installation already exists. Preserve or rename that entry.',
            409,
          );
        } else {
          updated = enabled
            ? appendBlock(
                original,
                clean,
                `# wid:begin\n[mcp_servers.wid]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n# wid:end`,
              )
            : clean;
        }
        parse(updated);
      } else {
        const configured =
          id === 'copilot'
            ? { ...entry, type: 'local', tools: ['*'] }
            : id === 'opencode'
              ? { type: 'local', command: [entry.command, ...entry.args] }
              : entry;
        updated = editServerConfig(
          original,
          paths.serverPath,
          enabled ? configured : undefined,
          isOwned,
        );
      }
      const changes = [{ path: paths.config, before: original, after: updated }];
      if (paths.rules) {
        const before = await readOptional(paths.rules);
        const clean = before.replace(ruleMarker, '');
        changes.push({
          path: paths.rules,
          before,
          after: enabled ? appendBlock(before, clean, ruleBlock) : clean,
        });
      }
      await this.applyChanges(changes.filter((change) => change.before !== change.after));
      settings.agents[id] = enabled;
      return settings;
    });
  }
  async installClaudeHook(enabled: boolean) {
    if (enabled && usesWindowsService())
      throw new WorkError('The Windows service supplies session instructions through MCP.', 409);
    const path = join(this.home, '.claude', 'settings.json');
    const before = await readOptional(path);
    const parsed = before ? JSON.parse(before) : {};
    const command = `"${this.nodePath}" "${this.cliPath}" hook claude`;
    parsed.hooks ??= {};
    const existing = parsed.hooks.SessionStart ?? [];
    const clean = existing.filter(
      (item: { hooks?: { command?: string }[] }) =>
        !item.hooks?.some((hook) => hook.command === command),
    );
    parsed.hooks.SessionStart = enabled
      ? [
          ...clean,
          { matcher: 'startup|resume|compact', hooks: [{ type: 'command', command, timeout: 5 }] },
        ]
      : clean;
    await this.applyChanges([{ path, before, after: JSON.stringify(parsed, null, 2) + '\n' }]);
  }
  private ownedEntry(value: unknown) {
    if (!value || typeof value !== 'object') return false;
    const entry = value as { args?: unknown[]; command?: unknown };
    return (
      entry.args?.[0] === this.cliPath ||
      (Array.isArray(entry.command) && entry.command[1] === this.cliPath)
    );
  }
  private legacyWindowsEntry(value: unknown, agent: AgentId) {
    if (!value || typeof value !== 'object' || !process.env.APPDATA) return false;
    const entry = value as { args?: unknown[]; command?: unknown };
    const args = entry.args ?? (Array.isArray(entry.command) ? entry.command.slice(1) : []);
    const legacy = join(process.env.APPDATA, 'npm', 'node_modules', '@natharuc', 'wid', 'dist', 'server', 'cli.js');
    const samePath = (a: unknown, b: string) =>
      typeof a === 'string' && resolve(a).toLowerCase() === resolve(b).toLowerCase();
    return args.length === 6 && samePath(args[0], legacy) && args[1] === 'mcp' &&
      args[2] === '--agent' && args[3] === agent && args[4] === '--data-dir' &&
      samePath(args[5], this.settings.directory);
  }
  private async onPath(name: string) {
    for (const directory of (process.env.PATH ?? '').split(
      process.platform === 'win32' ? ';' : ':',
    )) {
      for (const extension of process.platform === 'win32'
        ? ['.exe', '.cmd', '.ps1', '.bat']
        : [''])
        if (await exists(join(directory, name + extension))) return true;
    }
    return false;
  }
  private async applyChanges(changes: { path: string; before: string; after: string }[]) {
    const applied: typeof changes = [];
    try {
      for (const change of changes) {
        if ((await readOptional(change.path)) !== change.before)
          throw new WorkError('Configuration changed by another process. Try again.', 409);
        await mkdir(dirname(change.path), { recursive: true });
        await atomicWrite(change.path, change.after);
        applied.push(change);
      }
    } catch (error) {
      for (const change of applied.reverse()) await atomicWrite(change.path, change.before);
      throw error;
    }
  }
}
