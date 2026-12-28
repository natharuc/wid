import { isDeepStrictEqual } from 'node:util';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  getNodeValue,
  modify,
  parseTree,
  type JSONPath,
  type ModificationOptions,
  type Node,
  type ParseError,
} from 'jsonc-parser';
import { WorkError } from '../domain/work.js';

// Changes in the settings files of agents. The person can have comments, trailing commas and a
// layout of their own in them, and all of that stays.

type Json = any;

export function readSettings(source: string, problem = 'The file is not valid JSON.'): Node {
  const errors: ParseError[] = [];
  const tree = parseTree(source, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== 'object') throw new WorkError(problem);
  return tree;
}

const valueOf = (source: string): Json =>
  JSON.parse(JSON.stringify(getNodeValue(readSettings(source))));
const find = (settings: Json, path: JSONPath): Json =>
  path.reduce((part, name) => part?.[name], settings);

// The result has to mean what was asked for. This also refuses a file that repeats a name.
function verified(before: string, after: string, change: (settings: Json) => void) {
  const expected = valueOf(before);
  change(expected);
  if (!isDeepStrictEqual(valueOf(after), expected))
    throw new WorkError('The settings have a layout that WID cannot change safely.', 409);
  return after;
}

function write(source: string, path: JSONPath, value: unknown, options?: ModificationOptions) {
  readSettings(source);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol };
  return applyEdits(source, modify(source, path, value, { formattingOptions, ...options }));
}

export function setValue(source: string, path: JSONPath, value: unknown) {
  return verified(source, write(source, path, value), (settings) => {
    const parent = path.slice(0, -1).reduce((part, name) => (part[name] ??= {}), settings);
    parent[path.at(-1)!] = value;
  });
}

export function appendValue(source: string, path: JSONPath, value: unknown) {
  if (!find(valueOf(source), path)) return setValue(source, path, [value]);
  const updated = write(source, [...path, -1], value, { isArrayInsertion: true });
  return verified(source, updated, (settings) => find(settings, path).push(value));
}

function commaAfter(source: string, position: number) {
  const scanner = createScanner(source, true);
  scanner.setPosition(position);
  scanner.scan();
  return source[scanner.getTokenOffset()] === ',' ? scanner.getTokenOffset() : -1;
}

// The removal of jsonc-parser drops comments and leaves an invalid file after a trailing comma.
export function removeValue(source: string, path: JSONPath) {
  const remove = (settings: Json) => {
    const parent = find(settings, path.slice(0, -1));
    if (Array.isArray(parent)) parent.splice(path.at(-1) as number, 1);
    else if (parent) delete parent[path.at(-1)!];
  };
  const node = findNodeAtLocation(readSettings(source), path);
  if (!node) return verified(source, source, remove);
  const item = node.parent!.type === 'property' ? node.parent! : node;
  const siblings = item.parent!.children!;
  const previous = siblings[siblings.indexOf(item) - 1];
  const end = item.offset + item.length;
  let before = source.slice(0, item.offset);
  let after = source.slice(end);
  const next = commaAfter(source, end);
  const last = previous ? commaAfter(source, previous.offset + previous.length) : -1;
  if (next >= 0) after = source.slice(end, next) + source.slice(next + 1);
  else if (last >= 0) {
    const between = source.slice(last + 1, item.offset);
    before = source.slice(0, last) + (between.trim() ? between : '');
  }
  // The line goes too when nothing else is on it.
  if (/^[^\S\r\n]*(?:\r?\n|$)/.test(after)) before = before.replace(/\r?\n[^\S\r\n]*$/, '');
  else if (/[\s[{]$/.test(before)) after = after.replace(/^[^\S\r\n]+/, '');
  return verified(source, before + after, remove);
}

// Also takes out each group that is empty without the value. A comment keeps its group.
export function removeEntry(source: string, path: JSONPath): string {
  const updated = removeValue(source, path);
  const groupPath = path.slice(0, -1);
  const group = groupPath.length && findNodeAtLocation(readSettings(updated), groupPath);
  if (!group) return updated;
  const [name] = group.parent!.children!;
  const value = updated.slice(name.offset + name.length, group.offset + group.length);
  return /^\s*:\s*\{\s*\}$/.test(value) ? removeEntry(updated, groupPath) : updated;
}
