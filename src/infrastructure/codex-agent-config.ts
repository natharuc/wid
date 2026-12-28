import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { WorkError } from '../domain/work.js';
import { foreignEntry } from './json-agent-config.js';

type Tables = Record<string, unknown>;
const header = /^[^\S\r\n]*\[/;
const serverHeader = /^\s*\[\s*mcp_servers\s*\.\s*(["']?)wid\1\s*\]/;
// Codex adds tables of its own to the server, such as the approval of a tool.
const serverTables = /^\s*\[\[?\s*mcp_servers\s*\.\s*(["']?)wid\1\s*[.\]]/;
const markers = /^# wid:(?:begin|end)[^\S\r\n]*(?:\r?\n|$)/gm;
const linesOf = (source: string) => source.split(/(?<=\n)/);

const unsafeLayout = 'The wid entry has a layout that WID cannot change safely.';

// The message of the parser quotes the file, which can hold credentials.
function split(source: string, problem: string) {
  let parsed: Tables & { mcp_servers?: Tables };
  try {
    parsed = parse(source);
  } catch {
    throw new WorkError(problem, 409);
  }
  const { mcp_servers: servers = {}, ...settings } = parsed;
  const { wid, ...others } = servers;
  return { wid: wid as Tables | undefined, rest: { ...settings, servers: others } };
}

// Codex can keep the approvals of a server that is gone. They are not an entry.
const isEntry = (wid: Tables | undefined) => wid && ('command' in wid || 'url' in wid);

export function readCodexServer(source: string) {
  const { wid } = split(source, unsafeLayout);
  return isEntry(wid) ? wid : undefined;
}

function withServer(source: string, command: string, args: string) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const table = ['# wid:begin', '[mcp_servers.wid]', command, args, '# wid:end', ''].join(eol);
  return source.trim() ? source.trimEnd() + eol + eol + table : table;
}

function updateServer(source: string, command: string, args: string) {
  let inside = false;
  return linesOf(source)
    .map((line) => {
      if (header.test(line)) inside = serverHeader.test(line);
      if (!inside) return line;
      return line
        .replace(/^[^\S\r\n]*command[^\S\r\n]*=[^\r\n]*/, () => command)
        .replace(/^[^\S\r\n]*args[^\S\r\n]*=[^\r\n]*/, () => args);
    })
    .join('');
}

function withoutServer(source: string) {
  const kept: string[] = [];
  // Comments and empty lines before the next table belong to that table.
  let following: string[] = [];
  let inside = false;
  for (const line of linesOf(source.replace(markers, ''))) {
    if (serverTables.test(line)) {
      if (!inside && kept.at(-1)?.trim() === '') kept.pop();
      inside = true;
      following = [];
    } else if (!inside) kept.push(line);
    else if (header.test(line)) {
      kept.push(...following, line);
      inside = false;
    } else if (/^\s*(?:#|$)/.test(line)) following.push(line);
    else following = [];
  }
  return [...kept, ...(inside ? following : [])].join('');
}

// Codex rewrites this file and can drop comments, so the table is found by its name.
export function editCodexConfig(
  original: string,
  entry: { command: string; args: string[] } | undefined,
  owned: (value: unknown) => boolean,
): string {
  const before = split(original, 'Invalid config.toml. Correct the file before enabling WID.');
  const configured = isEntry(before.wid);
  let updated: string;
  if (!entry) {
    if (!before.wid || (configured && !owned(before.wid))) return original;
    updated = withoutServer(original);
  } else {
    if (configured && !owned(before.wid)) throw new WorkError(foreignEntry, 409);
    const lines = [
      `command = ${JSON.stringify(entry.command)}`,
      `args = ${JSON.stringify(entry.args)}`,
    ] as const;
    if (!configured) updated = withServer(original, ...lines);
    else if (
      before.wid?.command === entry.command &&
      isDeepStrictEqual(before.wid.args, entry.args)
    )
      return original;
    else updated = updateServer(original, ...lines);
  }
  // The rest of the file has to mean the same as before.
  const after = split(updated, unsafeLayout);
  if (
    !isDeepStrictEqual(after.rest, before.rest) ||
    after.wid?.command !== entry?.command ||
    !isDeepStrictEqual(after.wid?.args, entry?.args)
  )
    throw new WorkError(unsafeLayout, 409);
  return updated;
}
