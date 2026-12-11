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

export function configureMcpPromptHook(
  agent: PromptProtectionAgent,
  original: string,
  existingOnly = false,
) {
  const source = original || '{}\n';
  const errors: ParseError[] = [];
  const config = hookConfig.safeParse(parse(source, errors, { allowTrailingComma: true }));
  if (errors.length || !config.success)
    throw new Error(`${promptProtectionAgentLabels[agent]} hook configuration is invalid.`);
  const handler = {
    type: 'mcp_tool',
    server: 'wid',
    tool: 'wid_check_local_prompt',
    input: { prompt: '${prompt}' },
    timeout: 15,
    statusMessage,
  };
  const groups = config.data.hooks?.UserPromptSubmit;
  const format = { tabSize: 2, insertSpaces: true };
  const matches = (groups ?? []).flatMap((group, groupIndex) =>
    group.hooks.flatMap((hook, hookIndex) =>
      hook.statusMessage === statusMessage ? [{ hook, groupIndex, hookIndex }] : [],
    ),
  );
  if (matches.length > 1) throw new Error('More than one WID content hook is configured.');
  if (!matches.length) {
    if (existingOnly) return original;
    const path = groups ? [...promptHookPath, -1] : promptHookPath;
    return applyEdits(source, modify(source, path, groups ? { hooks: [handler] } : [{ hooks: [handler] }], {
      isArrayInsertion: Boolean(groups),
      formattingOptions: format,
    }));
  }
  const [{ hook, groupIndex, hookIndex }] = matches;
  if (hook.type === 'mcp_tool' && hook.server === handler.server && hook.tool === handler.tool &&
      z.object({ prompt: z.literal(handler.input.prompt) }).safeParse(hook.input).success) return original;
  if (hook.type !== 'command' || typeof hook.command !== 'string' ||
      !hook.command.includes(`'security' '${agent}-hook' '--data-dir'`))
    throw new Error('A WID content hook from another installation is already configured.');
  return applyEdits(source, modify(source, [...promptHookPath, groupIndex, 'hooks', hookIndex], handler, {
    formattingOptions: format,
  }));
}

export async function installPromptProtectionHook(
  agent: PromptProtectionAgent,
  command: string,
  home = homedir(),
) {
  await updateUserPromptHook(agent, (original) => appendPromptProtectionHook(agent, original, command), home);
}

export async function installMcpPromptHook(agent: PromptProtectionAgent, home = homedir()) {
  await updateUserPromptHook(agent, (original) => configureMcpPromptHook(agent, original), home);
}

export async function migrateMcpPromptHook(agent: PromptProtectionAgent, home = homedir()) {
  await updateUserPromptHook(agent, (original) => configureMcpPromptHook(agent, original, true), home);
}

async function updateUserPromptHook(
  agent: PromptProtectionAgent,
  update: (original: string) => string,
  home: string,
) {
  const { directory: defaultDirectory } = await agentPaths(agent, home);
  const directory =
    agent === 'claude' && home === homedir()
      ? process.env.CLAUDE_CONFIG_DIR || defaultDirectory
      : defaultDirectory;
  const path = join(directory, agent === 'codex' ? 'hooks.json' : 'settings.json');
  const read = () => optionalRegularFile(path, 1024 * 1024);
  const original = await read();
  const updated = update(original ?? '');
  if (updated === original) return;
  await mkdir(directory, { recursive: true });
  if ((await read()) !== original) throw new Error('Agent hooks changed. Run setup again.');
  await atomicWrite(path, updated);
}
