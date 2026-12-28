import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promptProtectionAgent, type PromptProtectionAgent } from '../domain/content-alert.js';
import { WorkError } from '../domain/work.js';
import {
  agentIds,
  defaultDataDir,
  promptProtectionSetting,
  type AgentId,
  type Settings,
  type SettingsStore,
} from './settings.js';
import { ruleBlock } from './agent-rules.js';
import { agentCatalog, agentPaths, isInstalled, type AgentPaths } from './agent-catalog.js';
import { editAgentFiles, isSameFile, readAgentFile, type AgentFileEdit } from './agent-files.js';
import { editCodexConfig, readCodexServer } from './codex-agent-config.js';
import {
  editInstructionList,
  editServerConfig,
  openCodeServerPath,
  readServer,
} from './json-agent-config.js';
import { removeAgentTelemetry } from './agent-telemetry-configuration.js';
import {
  editClaudeSessionHook,
  promptHookFile,
  promptProtectionHookCommand,
  removePromptHook,
  renewHooks,
  type HookProgram,
} from './prompt-protection-config.js';
import { usesWindowsService } from './windows-runtime.js';

// The block never crosses a second beginning: without its end, the text below it is the person's.
const ruleText = /<!-- wid:begin -->(?:(?!<!-- wid:begin -->)[\s\S])*?<!-- wid:end -->/;
const ruleMarker = new RegExp(`(?:\\r?\\n)?${ruleText.source}\\r?\\n?`, 'g');

function editRules(original: string, enabled: boolean) {
  if (!enabled) return original.replace(ruleMarker, '');
  // The block keeps its place and takes the line endings that the file already uses.
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const block = ruleBlock.replaceAll('\n', eol);
  if (ruleText.test(original)) return original.replace(ruleText, () => block);
  return (original.trim() ? original.trimEnd() + eol + eol : '') + block + eol;
}

function samePath(value: unknown, path: string) {
  if (typeof value !== 'string') return false;
  const [first, second] = [resolve(value), resolve(path)];
  return process.platform === 'win32'
    ? first.toLowerCase() === second.toLowerCase()
    : first === second;
}

function launchArguments(entry: unknown): unknown[] {
  if (!entry || typeof entry !== 'object') return [];
  const { args, command } = entry as { args?: unknown; command?: unknown };
  if (Array.isArray(args)) return args;
  return Array.isArray(command) ? command.slice(1) : [];
}

// Where an entry keeps its journal. As in the program itself, the option wins over the variable.
function dataFolder(entry: unknown) {
  const option = '--data-dir';
  const folders = launchArguments(entry).flatMap((arg, index, args) => {
    if (arg === option) return [args[index + 1]];
    return typeof arg === 'string' && arg.startsWith(`${option}=`)
      ? [arg.slice(option.length + 1)]
      : [];
  });
  if (folders.length) return folders.at(-1);
  const { env, environment } = (entry ?? {}) as Record<string, Record<string, unknown> | undefined>;
  return (env ?? environment)?.WID_DATA_DIR;
}

const serverPath = (id: AgentId, config: string) =>
  id === 'opencode' ? openCodeServerPath(config) : ['mcpServers', 'wid'];

// Other messages can quote the file, which can hold credentials.
function describeProblem(error: unknown) {
  if (error instanceof WorkError) return error.message;
  const { code } = error as NodeJS.ErrnoException;
  return `WID could not change the configuration${code ? ` (${code})` : ''}.`;
}

export interface AgentConnection {
  agent: AgentId;
  problem?: string;
}

type Ownership = (entry: unknown) => boolean;
type IsWanted = (settings: Settings, id: AgentId) => boolean;

const isNew: IsWanted = ({ agents, switchedAgents }, id) =>
  !agents[id] && !switchedAgents.includes(id);

export class AgentManager {
  private readonly problems = new Map<AgentId, string>();
  constructor(
    private readonly settings: SettingsStore,
    private readonly cliPath: string,
    private readonly home = homedir(),
    private readonly nodePath = process.execPath,
  ) {}
  // One agent after the other: a slow folder in PATH then holds a single file thread of Node.
  async list() {
    const settings = await this.settings.read();
    const agents = [];
    for (const id of agentIds) {
      const paths = await agentPaths(id, this.home);
      agents.push({
        id,
        ...agentCatalog[id],
        detected: await isInstalled(id, this.home),
        enabled: settings.agents[id],
        problem: this.problems.get(id) ?? null,
        rules: paths.rules ? 'Global instructions' : 'MCP instructions',
        hook: id === 'claude' ? 'SessionStart (opt-in CLI)' : null,
        configPath: paths.config,
      });
    }
    return agents;
  }
  // A new version of WID can bring other instructions, and its program can be in another folder.
  // What failed can work later, for example when a file is no longer read-only.
  async refresh(onlyFailed = false) {
    const { agents } = await this.settings.read();
    return this.turnOn(
      agentIds.filter((id) => agents[id] && (!onlyFailed || this.problems.has(id))),
      (settings, id) => settings.agents[id],
    );
  }
  // Turns on each installed agent once. What was switched before stays as the person left it.
  async connectInstalled() {
    const settings = await this.settings.read();
    const installed: AgentId[] = [];
    for (const id of agentIds)
      if (isNew(settings, id) && (await isInstalled(id, this.home))) installed.push(id);
    return this.turnOn(installed, isNew);
  }
  // Takes everything that WID added out of the agents, for the removal of WID. It also works
  // without the settings of WID, and a file that cannot be changed does not keep the others.
  async disconnect() {
    const { agents, switchedAgents } = await this.settings.read();
    // The program goes away, so no entry of it can stay, whatever its data folder.
    const wholeProgram = samePath(this.settings.directory, defaultDataDir());
    const connections: AgentConnection[] = [];
    for (const agent of agentIds) {
      const paths = await agentPaths(agent, this.home);
      const isOwned: Ownership = (entry) =>
        (wholeProgram && samePath(launchArguments(entry)[0], this.cliPath)) ||
        this.isOwned(entry, agent);
      const foreign = !agents[agent] && (await this.hasForeignEntry(agent, paths, isOwned));
      const removals = foreign ? [] : this.removals(agent, paths, isOwned);
      if (agent === 'codex' || agent === 'gemini')
        removals.push({
          path: paths.config,
          edit: (text) => removeAgentTelemetry(agent, text),
          onlyIfNamed: true,
        });
      const problems = new Set<string>();
      let found = agents[agent];
      for (const removal of removals) {
        try {
          if (await editAgentFiles([removal])) found = true;
        } catch (error) {
          problems.add(describeProblem(error));
        }
      }
      if (problems.size) connections.push({ agent, problem: [...problems].join(' ') });
      else if (found) connections.push({ agent });
    }
    await this.settings.update((settings) => {
      for (const { agent, problem } of connections) if (!problem) this.markOff(settings, agent);
      // The next installation turns these agents on again, but not one that the person turned off.
      settings.switchedAgents = switchedAgents.filter((id) => !agents[id]);
      return settings;
    });
    return connections;
  }
  // Repeated problems are left out, so that a pass every minute reports each one once.
  private async turnOn(ids: AgentId[], isWanted: IsWanted) {
    const connections: AgentConnection[] = [];
    for (const agent of ids) {
      try {
        let connected = false;
        await this.settings.update(async (settings) => {
          // The person can switch the agent while this pass runs.
          connected = isWanted(settings, agent);
          if (connected) await this.connect(settings, agent);
          return settings;
        });
        if (connected) connections.push({ agent });
      } catch (error) {
        const problem = describeProblem(error);
        if (this.problems.get(agent) !== problem) connections.push({ agent, problem });
        this.problems.set(agent, problem);
      }
    }
    return connections;
  }
  async setEnabled(id: AgentId, enabled: boolean, migrateLegacyWindows = false) {
    return this.settings.update(async (settings) => {
      if (enabled) await this.connect(settings, id, migrateLegacyWindows);
      else {
        const paths = await agentPaths(id, this.home);
        const isOwned: Ownership = (entry) => this.isOwned(entry, id);
        // With an entry of another installation, the instructions and the check are its own too.
        if (!(await this.hasForeignEntry(id, paths, isOwned))) {
          const shared = await this.sharesRules(settings, id, paths);
          await editAgentFiles(this.removals(id, paths, isOwned, shared));
        }
        this.markOff(settings, id);
        this.markSwitched(settings, id);
      }
      return settings;
    });
  }
  // Two agents can read one file of instructions through a link. The other one still needs them.
  private async sharesRules(settings: Settings, id: AgentId, { rules }: AgentPaths) {
    for (const other of agentIds) {
      if (!rules || other === id || !settings.agents[other]) continue;
      const paths = await agentPaths(other, this.home);
      if (paths.rules && (await isSameFile(rules, paths.rules))) return true;
    }
    return false;
  }
  private async connect(settings: Settings, id: AgentId, migrateLegacyWindows = false) {
    const paths = await agentPaths(id, this.home);
    if (paths.conflict) throw new WorkError(paths.conflict, 409);
    const isOwned: Ownership = (entry) => this.isOwned(entry, id, migrateLegacyWindows);
    const edits: AgentFileEdit[] = [];
    if (paths.rules) edits.push({ path: paths.rules, edit: (text) => editRules(text, true) });
    const checked = promptProtectionAgent.safeParse(id);
    if (checked.success)
      edits.push({
        path: promptHookFile(checked.data, paths.directory),
        edit: (text) => this.renewHooks(checked.data, text),
        onlyIfNamed: true,
      });
    edits.push({
      path: paths.config,
      edit: (text) => this.editConfig(id, paths, text, true, isOwned),
    });
    await editAgentFiles(edits);
    settings.agents[id] = true;
    this.markSwitched(settings, id);
  }
  private markSwitched(settings: Settings, id: AgentId) {
    this.problems.delete(id);
    settings.switchedAgents = [...new Set([...settings.switchedAgents, id])];
  }
  private markOff(settings: Settings, id: AgentId) {
    settings.agents[id] = false;
    // Without its MCP entry, the agent cannot run the check of WID before each prompt.
    const checked = promptProtectionAgent.safeParse(id);
    if (checked.success) settings[promptProtectionSetting[checked.data]] = 'off';
  }
  // The agent itself writes to its settings file, so that one comes last here and in connect.
  private removals(id: AgentId, paths: AgentPaths, isOwned: Ownership, keepsRules = false) {
    const removals: AgentFileEdit[] = [];
    const remove = (path: string, edit: AgentFileEdit['edit']) =>
      removals.push({ path, edit, onlyIfNamed: true });
    if (paths.rules && !keepsRules) remove(paths.rules, (text) => editRules(text, false));
    const checked = promptProtectionAgent.safeParse(id);
    if (checked.success)
      remove(promptHookFile(checked.data, paths.directory), (text) => {
        const updated = removePromptHook(checked.data, text);
        return id === 'claude' ? this.editReminder(updated, false) : updated;
      });
    for (const path of [paths.otherConfig, paths.config])
      if (path) remove(path, (text) => this.editConfig(id, paths, text, false, isOwned));
    return removals;
  }
  private editConfig(
    id: AgentId,
    paths: AgentPaths,
    original: string,
    enabled: boolean,
    isOwned: Ownership,
  ) {
    const command = this.nodePath;
    const args = [this.cliPath, 'mcp', '--agent', id, '--data-dir', this.settings.directory];
    if (id === 'codex')
      return editCodexConfig(original, enabled ? { command, args } : undefined, isOwned);
    const entry =
      id === 'opencode'
        ? { type: 'local', command: [command, ...args] }
        : { command, args, ...(id === 'copilot' && { type: 'local', tools: ['*'] }) };
    const updated = editServerConfig(
      original,
      serverPath(id, original),
      enabled ? entry : undefined,
      isOwned,
    );
    return paths.listedRules && paths.rules
      ? editInstructionList(updated, paths.rules, enabled)
      : updated;
  }
  private get reminder() {
    return `"${this.nodePath}" "${this.cliPath}" hook claude`;
  }
  private editReminder(text: string, enabled: boolean) {
    return editClaudeSessionHook(this.renewHooks('claude', text), this.reminder, enabled);
  }
  private renewHooks(agent: PromptProtectionAgent, text: string) {
    const isMoved = ({ cliPath, dataDirectory }: HookProgram) =>
      (dataDirectory === undefined || samePath(dataDirectory, this.settings.directory)) &&
      (samePath(cliPath, this.cliPath) || !existsSync(cliPath));
    if (usesWindowsService()) return renewHooks(agent, text, isMoved);
    const { nodePath, cliPath, reminder } = this;
    const check = promptProtectionHookCommand(agent, nodePath, cliPath, this.settings.directory);
    return renewHooks(agent, text, isMoved, { check, reminder });
  }
  async installClaudeHook(enabled: boolean) {
    if (enabled && usesWindowsService())
      throw new WorkError('The Windows service supplies session instructions through MCP.', 409);
    const path = promptHookFile('claude', (await agentPaths('claude', this.home)).directory);
    await editAgentFiles([{ path, edit: (text) => this.editReminder(text, enabled) }]);
  }
  private async hasForeignEntry(id: AgentId, paths: AgentPaths, isOwned: Ownership) {
    for (const path of [paths.otherConfig, paths.config]) {
      if (!path) continue;
      try {
        const config = await readAgentFile(path);
        const entry =
          id === 'codex' ? readCodexServer(config) : readServer(config, serverPath(id, config));
        if (entry !== undefined && !isOwned(entry)) return true;
      } catch {
        // A file that cannot be read shows no other installation.
      }
    }
    return false;
  }
  // An entry for another data folder is another installation, even when it starts this program.
  private isOwned(entry: unknown, agent: AgentId, migrateLegacyWindows = false) {
    const args = launchArguments(entry);
    const folder = dataFolder(entry);
    return (
      (samePath(args[0], this.cliPath) &&
        (folder === undefined || samePath(folder, this.settings.directory))) ||
      this.removedInstallation(args, agent) ||
      (migrateLegacyWindows && this.legacyWindowsEntry(args, agent))
    );
  }
  // The same journal, but the program is gone, for example after a change from npm to the MSI.
  private removedInstallation(args: unknown[], agent: AgentId) {
    return this.widArguments(args, agent) && !existsSync(args[0] as string);
  }
  private legacyWindowsEntry(args: unknown[], agent: AgentId) {
    const { APPDATA: applicationData } = process.env;
    if (!applicationData || !this.widArguments(args, agent)) return false;
    return ['@natharuc/wid', 'wid-diary'].some((name) =>
      samePath(
        args[0],
        join(applicationData, 'npm', 'node_modules', name, 'dist', 'server', 'cli.js'),
      ),
    );
  }
  private widArguments(args: unknown[], agent: AgentId) {
    return (
      args.length === 6 &&
      typeof args[0] === 'string' &&
      args.slice(1, 5).join(' ') === `mcp --agent ${agent} --data-dir` &&
      samePath(args[5], this.settings.directory)
    );
  }
}
