import { createReadStream, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import type { HistoryAgent } from '../domain/ai-history.js';

export interface HistoryFile {
  agent: HistoryAgent;
  // Stays the same when an agent compresses, archives, copies or converts the file.
  name: string;
  location: string;
  packed: boolean;
  size: number;
  created: number;
  modified: number;
  delegated: boolean;
  // The storage folder of the VS Code workspace where the conversation began.
  workspace?: string;
}

export const canReadPacked = typeof zlib.createZstdDecompress === 'function';
export const maximumRecordBytes = 64 * 1024 * 1024;

async function filesUnder(root: string, accept: (path: string) => boolean) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(accept);
  const found = await Promise.all(
    paths.map(async (location) => {
      const info = await stat(location).catch(() => undefined);
      if (!info) return [];
      const { size, birthtimeMs, mtimeMs: modified } = info;
      // A copied file keeps its last change and gets a new creation. Some systems have none.
      return [{ location, size, created: Math.min(birthtimeMs || modified, modified), modified }];
    }),
  );
  return found.flat();
}

// Only the current user's own folder is searched. Custom locations follow each agent's variable.
export function historyRoots(home = homedir()) {
  const own = home === homedir();
  const configured = (name: string, preset: string) => (own && process.env[name]) || preset;
  const applicationData = () => {
    if (process.platform === 'win32')
      return configured('APPDATA', join(home, 'AppData', 'Roaming'));
    if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
    return configured('XDG_CONFIG_HOME', join(home, '.config'));
  };
  return {
    codex: configured('CODEX_HOME', join(home, '.codex')),
    claude: configured('CLAUDE_CONFIG_DIR', join(home, '.claude')),
    copilot: configured('COPILOT_HOME', join(home, '.copilot')),
    vscode: applicationData(),
    opencode: join(configured('XDG_DATA_HOME', join(home, '.local', 'share')), 'opencode'),
  } satisfies Record<HistoryAgent, string>;
}

async function findVsCodeSessions(root: string) {
  const sessions = async (folder: string, workspace?: string) =>
    (await filesUnder(folder, (path) => /\.jsonl?$/.test(path))).map((file): HistoryFile => ({
      ...file,
      agent: 'vscode',
      packed: false,
      name: basename(file.location, extname(file.location)),
      delegated: false,
      workspace,
    }));
  const found = await Promise.all(
    ['Code', 'Code - Insiders'].map(async (edition) => {
      const user = join(root, edition, 'User');
      const storage = join(user, 'workspaceStorage');
      const workspaces = await readdir(storage).catch(() => []);
      return Promise.all([
        // Windows without a folder.
        sessions(join(user, 'globalStorage', 'emptyWindowChatSessions')),
        ...workspaces.map((id) => sessions(join(storage, id, 'chatSessions'), join(storage, id))),
      ]);
    }),
  );
  return found.flat(2);
}

export async function findHistoryFiles(home?: string): Promise<HistoryFile[]> {
  const roots = historyRoots(home);
  const [codex, claude, copilot, vscode] = await Promise.all([
    Promise.all(
      ['sessions', 'archived_sessions'].map((folder) =>
        filesUnder(join(roots.codex, folder), (path) => /\.jsonl(?:\.zst)?$/.test(path)),
      ),
    ),
    filesUnder(join(roots.claude, 'projects'), (path) => path.endsWith('.jsonl')),
    filesUnder(join(roots.copilot, 'session-state'), (path) => basename(path) === 'events.jsonl'),
    findVsCodeSessions(roots.vscode),
  ]);
  const others = [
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
    ...copilot.map((file): HistoryFile => ({
      ...file,
      agent: 'copilot',
      packed: false,
      name: basename(dirname(file.location)),
      delegated: false,
    })),
    ...vscode,
  ];
  const files = [
    // What two files share counts in the one that is read first, so the origin of a fork, which is
    // the older one, comes before it.
    ...claude
      .map((file): HistoryFile => ({
        ...file,
        agent: 'claude',
        packed: false,
        name: relative(roots.claude, file.location),
        delegated: basename(file.location).startsWith('agent-'),
      }))
      .sort((a, b) => a.created - b.created),
    ...others.sort((a, b) => b.modified - a.modified),
  ];
  // While an agent compresses a file, both copies exist. VS Code copies the sessions of a window
  // when it opens another folder. The newest copy wins, and the oldest tells where it began.
  const newest = new Map<string, HistoryFile>();
  for (const file of files) {
    const key = `${file.agent}:${file.name}`;
    const known = newest.get(key);
    if (!known) newest.set(key, file);
    else if (file.workspace) known.workspace = file.workspace;
  }
  return [...newest.values()];
}

// OpenCode keeps its conversations in a database. Nothing is returned when there is none in use, or
// when another version has other tables: its numbers are then simply absent.
export function openOpenCode(home: string | undefined, oldest: number) {
  const path = join(historyRoots(home).opencode, 'opencode.db');
  let database: DatabaseSync | undefined;
  try {
    if (statSync(path).mtimeMs < oldest) return undefined;
    database = new DatabaseSync(path, { readOnly: true });
    database.exec('PRAGMA busy_timeout = 2000');
    const messages = database.prepare(
      `SELECT id, time_created, data FROM message
       WHERE session_id = ? AND length(data) <= ${maximumRecordBytes} ORDER BY time_created`,
    );
    const parts = database.prepare('SELECT data FROM part WHERE message_id = ? AND data NOT NULL');
    return {
      sessions: database
        .prepare('SELECT id, directory, parent_id, time_updated FROM session')
        .all() as {
        id: string;
        directory: string | null;
        parent_id: string | null;
        time_updated: number;
      }[],
      messages: (session: string) =>
        rowsOf<{ id: string; time_created: number; data: string }>(messages, session),
      parts: (message: string) => rowsOf<{ data: string }>(parts, message),
      close: () => database?.close(),
    };
  } catch {
    database?.close();
    return undefined;
  }
}

// Damage in the database of an agent is a problem of one conversation. Without this it would look
// like damage in the store of this program, because both give the same kind of error.
function rowsOf<T>(statement: StatementSync, id: string) {
  try {
    return statement.all(id) as T[];
  } catch (cause) {
    throw new Error('The database of the agent cannot be read.', { cause });
  }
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

// Visits every complete line after `position` and returns where the next read continues. A line over
// the limit is skipped, or given to `readLarge` as its start and end in the file.
export async function readRecords(
  { location, packed }: Pick<HistoryFile, 'location' | 'packed'>,
  position: number,
  visit: (line: Buffer) => void,
  onBytes: (bytes: number) => void = () => {},
  {
    limit = maximumRecordBytes,
    readLarge,
  }: { limit?: number; readLarge?: (start: number, end: number) => Promise<void> } = {},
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
        if (oversized) await readLarge?.(next, next + length);
        else if (length) visit(parts.length ? Buffer.concat([...parts, tail]) : tail);
        next += length + 1;
        parts = [];
        pending = 0;
        oversized = false;
        start = end + 1;
      }
      const rest = chunk.subarray(start);
      pending += rest.length;
      oversized ||= pending > limit;
      if (oversized) parts = [];
      else if (rest.length) parts.push(Buffer.from(rest));
      onBytes(chunk.length);
    }
  } finally {
    source.destroy();
  }
  return next;
}
