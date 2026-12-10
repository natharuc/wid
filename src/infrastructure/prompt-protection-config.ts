import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import {
  promptProtectionAgentLabels,
  type PromptProtectionAgent,
} from '../domain/content-alert.js';
import { agentPaths } from './agent-catalog.js';
import { optionalRegularFile } from './private-network-directory.js';
import { atomicWrite } from './settings.js';

const promptHookPath = ['hooks', 'UserPromptSubmit'];
const statusMessage = 'Checking prompt locally with WID';
const hookGroup = z
  .object({
    hooks: z.array(z.object({ statusMessage: z.string().optional() }).passthrough()),
  })
  .passthrough();
const hookConfig = z
  .object({
    hooks: z
      .object({ UserPromptSubmit: z.array(hookGroup).optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

function powerShellArgument(value: string) {
  if (/[\r\n\u2018-\u201f]/u.test(value))
    throw new Error('The hook path contains unsupported quote or line break characters.');
  return "'" + value.replace(/'/g, "''") + "'";
}

export function promptProtectionHookCommand(
  agent: PromptProtectionAgent,
  nodePath: string,
  cliPath: string,
  dataDirectory: string,
) {
  const args = [nodePath, cliPath, 'security', `${agent}-hook`, '--data-dir', dataDirectory];
  return '& ' + args.map(powerShellArgument).join(' ');
}

export function appendPromptProtectionHook(
  agent: PromptProtectionAgent,
  original: string,
  command: string,
) {
  const source = original || '{}\n';
  const errors: ParseError[] = [];
  const result = hookConfig.safeParse(parse(source, errors, { allowTrailingComma: true }));
  if (errors.length || !result.success)
    throw new Error(`${promptProtectionAgentLabels[agent]} hook configuration is invalid.`);
  const groups = result.data.hooks?.UserPromptSubmit;
  const existing =
    groups?.flatMap(({ hooks }) => hooks.filter((hook) => hook.statusMessage === statusMessage)) ??
    [];
  const shell = agent === 'claude' ? 'powershell' : undefined;
  if (
    existing.length === 1 &&
    existing[0].type === 'command' &&
    existing[0].command === command &&
    existing[0].shell === shell
  )
    return original;
  if (existing.length)
    throw new Error('A WID content hook from another installation is already configured.');
  const group = {
    hooks: [{ type: 'command', command, timeout: 15, statusMessage, ...(shell && { shell }) }],
  };
  const edits = groups
    ? modify(source, [...promptHookPath, -1], group, {
        isArrayInsertion: true,
        formattingOptions: { tabSize: 2, insertSpaces: true },
      })
    : modify(source, promptHookPath, [group], {
        formattingOptions: { tabSize: 2, insertSpaces: true },
      });
  return applyEdits(source, edits);
}

export async function installPromptProtectionHook(
  agent: PromptProtectionAgent,
  command: string,
  home = homedir(),
) {
  const { directory: defaultDirectory } = await agentPaths(agent, home);
  const directory =
    agent === 'claude' && home === homedir()
      ? process.env.CLAUDE_CONFIG_DIR || defaultDirectory
      : defaultDirectory;
  const path = join(directory, agent === 'codex' ? 'hooks.json' : 'settings.json');
  const read = () => optionalRegularFile(path, 1024 * 1024);
  const original = await read();
  const updated = appendPromptProtectionHook(agent, original ?? '', command);
  if (updated === original) return;
  await mkdir(directory, { recursive: true });
  if ((await read()) !== original) throw new Error('Agent hooks changed. Run setup again.');
  await atomicWrite(path, updated);
}
