import { isDeepStrictEqual } from 'node:util';
import { findNodeAtLocation, getNodeValue } from 'jsonc-parser';
import { WorkError } from '../domain/work.js';
import { appendValue, readSettings, removeEntry, removeValue, setValue } from './json-settings.js';

export const foreignEntry =
  'A wid entry from another installation already exists. Remove it to use this one.';

export interface ServerEntry {
  command: string | string[];
  args?: string[];
  type?: string;
  tools?: string[];
}

const readConfiguration = (original: string) =>
  readSettings(
    original || '{}',
    'Invalid MCP configuration. Correct the file before enabling WID.',
  );

// OpenCode 1 lists its servers directly under "mcp" and does not start when it finds a "servers"
// group there. OpenCode 2 has the group and still reads the earlier form.
export function openCodeServerPath(original: string) {
  const tree = readConfiguration(original);
  const direct = ['mcp', 'wid'];
  const group = findNodeAtLocation(tree, ['mcp', 'servers']);
  const grouped = group?.type === 'object' && !findNodeAtLocation(group, ['type']);
  return grouped && !findNodeAtLocation(tree, direct) ? ['mcp', 'servers', 'wid'] : direct;
}

export function readServer(original: string, path: string[]): unknown {
  const node = findNodeAtLocation(readConfiguration(original), path);
  return node && getNodeValue(node);
}

export function editServerConfig(
  original: string,
  path: string[],
  entry: ServerEntry | undefined,
  owned: (value: unknown) => boolean,
): string {
  const source = original || '{}';
  const tree = readConfiguration(source);
  for (let length = 1; length < path.length; length++) {
    const parent = findNodeAtLocation(tree, path.slice(0, length));
    if (parent && parent.type !== 'object')
      throw new WorkError('Invalid MCP configuration: the servers section must be an object.');
  }
  const value = readServer(source, path);
  if (!entry) return value !== undefined && owned(value) ? removeEntry(source, path) : original;
  if (value === undefined) return setValue(source, path, entry);
  if (!owned(value)) throw new WorkError(foreignEntry, 409);
  // The person can add options to the entry, such as the tools that it offers.
  const current = value as Record<string, unknown>;
  return Object.entries(entry)
    .filter(
      ([name, wanted]) =>
        !(name in current) ||
        (/^(?:command|args)$/.test(name) && !isDeepStrictEqual(current[name], wanted)),
    )
    .reduce((text, [name, wanted]) => setValue(text, [...path, name], wanted), original);
}

export function editInstructionList(original: string, file: string, listed: boolean): string {
  const source = original || '{}';
  const files = readServer(source, ['instructions']) ?? [];
  if (!Array.isArray(files))
    throw new WorkError('Invalid OpenCode configuration: instructions must be a list.');
  const position = files.indexOf(file);
  if (listed === position >= 0) return original;
  if (listed) return appendValue(source, ['instructions'], file);
  return removeValue(source, files.length > 1 ? ['instructions', position] : ['instructions']);
}
