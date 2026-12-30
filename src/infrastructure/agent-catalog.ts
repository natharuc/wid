import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentId } from './settings.js';

// globalRules: the agent reads WID's instructions from a global file. The others receive them from
// the MCP server. Copilot and OpenCode 1 do not pass the instructions of a server to the model.
export const agentCatalog: Record<
  AgentId,
  { name: string; description: string; globalRules?: boolean }
> = {
  codex: { name: 'Codex', description: 'App and CLI', globalRules: true },
  claude: { name: 'Claude Code', description: 'App, terminal and extensions', globalRules: true },
  cursor: { name: 'Cursor', description: 'Editor and CLI' },
  copilot: { name: 'GitHub Copilot', description: 'CLI, app and VS Code', globalRules: true },
  gemini: { name: 'Gemini CLI', description: 'Terminal' },
  opencode: { name: 'OpenCode', description: 'Terminal and app', globalRules: true },
};
export async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// Custom locations follow each agent's variable, which describes only the current user's folder.
function locations(home: string) {
  const own = home === homedir();
  const configured = (name: string, preset: string) => (own && process.env[name]) || preset;
  return {
    codex: configured('CODEX_HOME', join(home, '.codex')),
    claude: configured('CLAUDE_CONFIG_DIR', join(home, '.claude')),
    // Claude Code keeps this file beside its folder, or inside a custom one.
    claudeConfig: join(configured('CLAUDE_CONFIG_DIR', home), '.claude.json'),
    copilot: configured('COPILOT_HOME', join(home, '.copilot')),
    opencode: join(configured('XDG_CONFIG_HOME', join(home, '.config')), 'opencode'),
    opencodeData: join(configured('XDG_DATA_HOME', join(home, '.local', 'share')), 'opencode'),
    applicationData:
      process.platform === 'win32'
        ? configured('APPDATA', join(home, 'AppData', 'Roaming'))
        : process.platform === 'darwin'
          ? join(home, 'Library', 'Application Support')
          : configured('XDG_CONFIG_HOME', join(home, '.config')),
    localApplicationData: configured('LOCALAPPDATA', join(home, 'AppData', 'Local')),
    // A folder of the network that does not answer takes 21 seconds for each question.
    path: own
      ? (process.env.PATH ?? '')
          .split(delimiter)
          .filter((folder) => folder && !folder.startsWith('\\\\'))
      : [],
  };
}

const programs: Record<AgentId, readonly string[]> = {
  codex: ['codex'],
  claude: ['claude'],
  cursor: ['cursor', 'cursor-agent'],
  copilot: ['copilot'],
  gemini: ['gemini'],
  opencode: ['opencode'],
};

async function anyExists(paths: readonly string[]) {
  for (const path of paths) if (await exists(path)) return true;
  return false;
}

// The folder of an agent proves nothing: WID and other programs also write there. This looks for
// what only the agent itself writes, and then for its program.
export async function isInstalled(id: AgentId, home = homedir()): Promise<boolean> {
  const at = locations(home);
  const written: Record<AgentId, readonly string[]> = {
    codex: [join(at.codex, 'sessions')],
    claude: [join(at.claude, 'projects')],
    cursor: [join(home, '.cursor', 'extensions')],
    copilot: [
      join(at.copilot, 'session-state'),
      ...['Code', 'Code - Insiders'].map((editor) =>
        join(at.applicationData, editor, 'User', 'globalStorage', 'github.copilot-chat'),
      ),
    ],
    gemini: [join(home, '.gemini', 'tmp')],
    opencode: [join(at.opencodeData, 'opencode.db'), join(at.opencodeData, 'storage')],
  };
  if (await anyExists(written[id])) return true;
  const windows = process.platform === 'win32';
  // The service can start with an older PATH than the terminal in which an agent was installed.
  const folders = [
    ...at.path,
    join(home, '.local', 'bin'),
    ...(windows
      ? [join(at.applicationData, 'npm'), join(at.localApplicationData, 'cursor-agent')]
      : []),
  ];
  return anyExists(
    folders.flatMap((folder) =>
      programs[id].flatMap((program) =>
        (windows ? ['.exe', '.cmd'] : ['']).map((extension) => join(folder, program + extension)),
      ),
    ),
  );
}

// Apps that WID recognizes on the network and cannot configure. The agent of Replit runs in the
// cloud, so its desktop app is the only part of it on this computer.
export async function usedApplications(home = homedir()): Promise<string[]> {
  const { applicationData } = locations(home);
  return (await exists(join(applicationData, 'Replit', 'Local State'))) ? ['replit'] : [];
}

export interface AgentPaths {
  config: string;
  directory: string;
  // The global instructions that receive WID's block.
  rules?: string;
  // OpenCode reads this file only when its configuration lists it.
  listedRules?: boolean;
  // Only OpenCode can have two settings files.
  otherConfig?: string;
  conflict?: string;
}

export async function agentPaths(id: AgentId, home: string): Promise<AgentPaths> {
  const at = locations(home);
  if (id === 'codex')
    return {
      directory: at.codex,
      config: join(at.codex, 'config.toml'),
      rules: join(at.codex, 'AGENTS.md'),
    };
  if (id === 'claude')
    return {
      directory: at.claude,
      config: at.claudeConfig,
      rules: join(at.claude, 'CLAUDE.md'),
    };
  if (id === 'cursor') {
    const directory = join(home, '.cursor');
    return { directory, config: join(directory, 'mcp.json') };
  }
  if (id === 'copilot')
    return {
      directory: at.copilot,
      config: join(at.copilot, 'mcp-config.json'),
      rules: join(at.copilot, 'copilot-instructions.md'),
    };
  if (id === 'gemini') {
    const directory = join(home, '.gemini');
    return { directory, config: join(directory, 'settings.json') };
  }
  const json = join(at.opencode, 'opencode.json');
  const jsonc = join(at.opencode, 'opencode.jsonc');
  const [hasJson, hasJsonc] = await Promise.all([exists(json), exists(jsonc)]);
  return {
    directory: at.opencode,
    config: hasJsonc ? jsonc : json,
    // A global AGENTS.md would hide the CLAUDE.md that OpenCode reads when there is none.
    rules: join(at.opencode, 'wid.md'),
    listedRules: true,
    ...(hasJson &&
      hasJsonc && {
        otherConfig: json,
        conflict:
          'OpenCode: both opencode.json and opencode.jsonc exist. Consolidate the configuration before enabling WID.',
      }),
  };
}
