import { createReadStream } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import * as zlib from 'node:zlib';
import type { HistoryAgent } from '../domain/ai-history.js';

export interface HistoryFile {
  agent: HistoryAgent;
  // Stays the same when an agent compresses or archives the file.
  name: string;
  location: string;
  packed: boolean;
  size: number;
  modified: number;
  delegated: boolean;
}

export const canReadPacked = typeof zlib.createZstdDecompress === 'function';
const maximumRecordBytes = 64 * 1024 * 1024;

async function filesUnder(root: string, accept: (path: string) => boolean) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(accept);
  const found = await Promise.all(
    paths.map(async (location) => {
      const info = await stat(location).catch(() => undefined);
      return info ? [{ location, size: info.size, modified: info.mtimeMs }] : [];
    }),
  );
  return found.flat();
}

// Only the current user's own folder is searched. Custom locations follow each agent's variable.
export function historyRoots(home = homedir()) {
  const own = home === homedir();
  const configured = (name: string, preset: string) => (own && process.env[name]) || preset;
  return {
    codex: configured('CODEX_HOME', join(home, '.codex')),
    claude: configured('CLAUDE_CONFIG_DIR', join(home, '.claude')),
    copilot: configured('COPILOT_HOME', join(home, '.copilot')),
    opencode: join(configured('XDG_DATA_HOME', join(home, '.local', 'share')), 'opencode'),
  } satisfies Record<HistoryAgent, string>;
}

export async function findHistoryFiles(home?: string): Promise<HistoryFile[]> {
  const roots = historyRoots(home);
  const [codex, claude, copilot] = await Promise.all([
    Promise.all(
      ['sessions', 'archived_sessions'].map((folder) =>
        filesUnder(join(roots.codex, folder), (path) => /\.jsonl(?:\.zst)?$/.test(path)),
      ),
    ),
    filesUnder(join(roots.claude, 'projects'), (path) => path.endsWith('.jsonl')),
    filesUnder(join(roots.copilot, 'session-state'), (path) => basename(path) === 'events.jsonl'),
  ]);
  const files = [
    ...codex.flat().map((file): HistoryFile => {
      const packed = file.location.endsWith('.zst');
      return {
        ...file,
        agent: 'codex',
        packed,
        name: basename(file.location, packed ? '.zst' : ''),
        delegated: false,
      };
    }),
    ...claude.map((file): HistoryFile => ({
      ...file,
      agent: 'claude',
      packed: false,
      name: relative(roots.claude, file.location),
      delegated: basename(file.location).startsWith('agent-'),
    })),
    ...copilot.map((file): HistoryFile => ({
      ...file,
      agent: 'copilot',
      packed: false,
      name: basename(dirname(file.location)),
      delegated: false,
    })),
  ];
  // While an agent compresses a file, both copies exist. The newest one wins.
  const newest = new Map<string, HistoryFile>();
  for (const file of files) {
    const key = `${file.agent}:${file.name}`;
    const known = newest.get(key);
    if (!known || known.modified < file.modified) newest.set(key, file);
  }
  return [...newest.values()].sort((a, b) => b.modified - a.modified);
}

export async function endsRecord(location: string, position: number) {
  if (position === 0) return true;
  const file = await open(location, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1), 0, 1, position - 1);
    return bytesRead === 1 && buffer[0] === 10;
  } finally {
    await file.close();
  }
}

// Visits every complete line after `position` and returns where the next read continues.
export async function readRecords(
  { location, packed }: Pick<HistoryFile, 'location' | 'packed'>,
  position: number,
  visit: (line: Buffer) => void,
  onBytes: (bytes: number) => void = () => {},
) {
  const source = createReadStream(location, { start: position, highWaterMark: 1024 * 1024 });
  const input = packed ? source.pipe(zlib.createZstdDecompress()) : source;
  if (packed) source.on('error', (error) => input.destroy(error));
  let parts: Buffer[] = [];
  let pending = 0;
  let oversized = false;
  let next = position;
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const tail = chunk.subarray(start, end);
        const length = pending + tail.length;
        if (!oversized && length) visit(parts.length ? Buffer.concat([...parts, tail]) : tail);
        next += length + 1;
        parts = [];
        pending = 0;
        oversized = false;
        start = end + 1;
      }
      const rest = chunk.subarray(start);
      pending += rest.length;
      oversized ||= pending > maximumRecordBytes;
      if (oversized) parts = [];
      else if (rest.length) parts.push(Buffer.from(rest));
      onBytes(chunk.length);
    }
  } finally {
    source.destroy();
  }
  return next;
}
