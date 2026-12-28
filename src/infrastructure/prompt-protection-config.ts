import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import {
  promptProtectionAgentLabels,
  type PromptProtectionAgent,
} from '../domain/content-alert.js';
import { WorkError } from '../domain/work.js';
import { agentPaths } from './agent-catalog.js';
import { editAgentFiles } from './agent-files.js';
import { appendValue, removeValue, setValue } from './json-settings.js';

type HookEvent = 'UserPromptSubmit' | 'SessionStart';
const promptHookPath = ['hooks', 'UserPromptSubmit'];
const statusMessage = 'Checking prompt locally with WID';
const isPromptHook = (hook: { statusMessage?: string }) => hook.statusMessage === statusMessage;
const hookGroups = z.array(
  z.object({ hooks: z.array(z.object({ statusMessage: z.string().optional() }).passthrough()) }),
);
const hookConfig = z.object({ hooks: z.record(z.string(), z.unknown()).default({}) });
type Hook = z.infer<typeof hookGroups>[number]['hooks'][number];

// Without a command, the check runs through the MCP server.
const checkHook = (agent: PromptProtectionAgent, command?: string): Hook =>
  command === undefined
    ? {
        type: 'mcp_tool',
        server: 'wid',
        tool: 'wid_check_local_prompt',
        input: { prompt: '${prompt}' },
        timeout: 15,
        statusMessage,
      }
    : {
        type: 'command',
        command,
        timeout: 15,
        statusMessage,
        ...(agent === 'claude' && { shell: 'powershell' }),
      };
const reminderHook = (command: string): Hook => ({ type: 'command', command, timeout: 5 });

export interface HookProgram {
  cliPath: string;
  // The reminder names no data folder.
  dataDirectory?: string;
}
const checkCommand =
  /^& '(?:[^']|'')+' '((?:[^']|'')+)' 'security' '\w+-hook' '--data-dir' '((?:[^']|'')+)'$/;
const reminderCommand = /^"[^"]+" "([^"]+[\\/]cli\.js)" hook claude$/;

// What a command of WID starts, or nothing for any other hook.
function readProgram({ command }: Hook): HookProgram | undefined {
  if (typeof command !== 'string') return undefined;
  const check = checkCommand.exec(command)?.map((part) => part.replaceAll("''", "'"));
  const [, cliPath, dataDirectory] = check ?? reminderCommand.exec(command) ?? [];
  return cliPath ? { cliPath, dataDirectory } : undefined;
}

function readHooks(agent: PromptProtectionAgent, source: string, event: HookEvent) {
  const errors: ParseError[] = [];
  const config = hookConfig.safeParse(parse(source, errors, { allowTrailingComma: true }));
  const groups = hookGroups.safeParse(config.data?.hooks[event] ?? []);
  if (errors.length || !config.success || !groups.success)
    throw new WorkError(`${promptProtectionAgentLabels[agent]} hook configuration is invalid.`);
  return { groups: groups.data, events: Object.keys(config.data.hooks) };
}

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
  const { groups } = readHooks(agent, source, 'UserPromptSubmit');
  const existing = groups.flatMap(({ hooks }) => hooks.filter(isPromptHook));
  const wanted = checkHook(agent, command);
  if (
    existing.length === 1 &&
    existing[0].type === wanted.type &&
    existing[0].command === command &&
    existing[0].shell === wanted.shell
  )
    return original;
  if (existing.length)
    throw new Error('A WID content hook from another installation is already configured.');
  return appendValue(source, promptHookPath, { hooks: [wanted] });
}

export function configureMcpPromptHook(
  agent: PromptProtectionAgent,
  original: string,
  existingOnly = false,
) {
  const source = original || '{}\n';
  const { groups } = readHooks(agent, source, 'UserPromptSubmit');
  const handler = checkHook(agent);
  const matches = groups.flatMap((group, groupIndex) =>
    group.hooks.flatMap((hook, hookIndex) =>
      isPromptHook(hook) ? [{ hook, groupIndex, hookIndex }] : [],
    ),
  );
  if (matches.length > 1) throw new Error('More than one WID content hook is configured.');
  if (!matches.length)
    return existingOnly ? original : appendValue(source, promptHookPath, { hooks: [handler] });
  const [{ hook, groupIndex, hookIndex }] = matches;
  if (
    hook.type === 'mcp_tool' &&
    hook.server === handler.server &&
    hook.tool === handler.tool &&
    isDeepStrictEqual(hook.input, handler.input)
  )
    return original;
  if (
    hook.type !== 'command' ||
    typeof hook.command !== 'string' ||
    !hook.command.includes(`'security' '${agent}-hook' '--data-dir'`)
  )
    throw new Error('A WID content hook from another installation is already configured.');
  return setValue(source, [...promptHookPath, groupIndex, 'hooks', hookIndex], handler);
}

// What is empty without the hook goes too.
function removeHooks(
  agent: PromptProtectionAgent,
  original: string,
  event: HookEvent,
  isOwn: (hook: Hook) => boolean,
) {
  const { groups, events } = readHooks(agent, original, event);
  const own = groups.map(({ hooks }) => hooks.map(isOwn));
  if (!own.flat().includes(true)) return original;
  if (own.flat().every(Boolean))
    return removeValue(original, events.length > 1 ? ['hooks', event] : ['hooks']);
  let updated = original;
  // From the last one to the first, so that the positions stay valid.
  for (let group = own.length - 1; group >= 0; group--) {
    if (own[group].length && own[group].every(Boolean))
      updated = removeValue(updated, ['hooks', event, group]);
    else
      for (let hook = own[group].length - 1; hook >= 0; hook--)
        if (own[group][hook])
          updated = removeValue(updated, ['hooks', event, group, 'hooks', hook]);
  }
  return updated;
}

// The check of either kind.
export function removePromptHook(agent: PromptProtectionAgent, original: string) {
  if (!original.includes(statusMessage)) return original;
  return removeHooks(agent, original, 'UserPromptSubmit', isPromptHook);
}

export function editClaudeSessionHook(original: string, command: string, enabled: boolean) {
  const isOwn = (hook: Hook) => hook.command === command;
  if (!enabled)
    return original.includes(' hook claude')
      ? removeHooks('claude', original, 'SessionStart', isOwn)
      : original;
  const source = original || '{}\n';
  const { groups } = readHooks('claude', source, 'SessionStart');
  if (groups.some(({ hooks }) => hooks.some(isOwn))) return original;
  return appendValue(source, ['hooks', 'SessionStart'], {
    matcher: 'startup|resume|compact',
    hooks: [reminderHook(command)],
  });
}

// After a move of WID, its hooks start a program that is gone, and no prompt is checked any more.
// Without commands, the Windows service takes over: it checks and reminds through MCP.
export function renewHooks(
  agent: PromptProtectionAgent,
  original: string,
  isMoved: (program: HookProgram) => boolean,
  commands?: { check: string; reminder: string },
) {
  const renew = (source: string, event: HookEvent, wanted?: Hook) => {
    const isOld = (hook: Hook) => {
      const program = readProgram(hook);
      return !!program && hook.command !== wanted?.command && isMoved(program);
    };
    let groups: z.infer<typeof hookGroups>;
    try {
      ({ groups } = readHooks(agent, source, event));
    } catch {
      return source; // The agent cannot run these hooks either.
    }
    if (!wanted) return removeHooks(agent, source, event, isOld);
    let updated = source;
    for (const [group, { hooks }] of groups.entries())
      for (const [position, hook] of hooks.entries())
        if (isOld(hook))
          updated = setValue(updated, ['hooks', event, group, 'hooks', position], wanted);
    return updated;
  };
  const checked = renew(original, 'UserPromptSubmit', checkHook(agent, commands?.check));
  return renew(checked, 'SessionStart', commands && reminderHook(commands.reminder));
}

export function promptHookFile(agent: PromptProtectionAgent, directory: string) {
  return join(directory, agent === 'codex' ? 'hooks.json' : 'settings.json');
}

export async function installPromptProtectionHook(
  agent: PromptProtectionAgent,
  command: string,
  home = homedir(),
) {
  await updateUserPromptHook(
    agent,
    (original) => appendPromptProtectionHook(agent, original, command),
    home,
  );
}

export async function installMcpPromptHook(agent: PromptProtectionAgent, home = homedir()) {
  await updateUserPromptHook(agent, (original) => configureMcpPromptHook(agent, original), home);
}

export async function migrateMcpPromptHook(agent: PromptProtectionAgent, home = homedir()) {
  await updateUserPromptHook(
    agent,
    (original) => configureMcpPromptHook(agent, original, true),
    home,
  );
}

async function updateUserPromptHook(
  agent: PromptProtectionAgent,
  update: (original: string) => string,
  home: string,
) {
  const { directory } = await agentPaths(agent, home);
  await editAgentFiles([{ path: promptHookFile(agent, directory), edit: update }]);
}
