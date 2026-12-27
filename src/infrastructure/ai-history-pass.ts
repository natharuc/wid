import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  addUsage,
  collectText,
  exposedValues,
  newConversation,
  noUsage,
  projectName,
  slotMilliseconds,
  type HistoryAgent,
} from '../domain/ai-history.js';
import {
  readOpenCodeMessage,
  recordReaders,
  type ReaderSink,
  type ReaderState,
} from './ai-history-formats.js';
import {
  canReadPacked,
  endsRecord,
  findHistoryFiles,
  historyRoots,
  readRecords,
  type HistoryFile,
} from './ai-history-sources.js';
import {
  AiHistoryStore,
  type ExposureTotals,
  type StoredFile,
  type UsageTotals,
} from './ai-history-store.js';

export const historyRetentionDays = 400;
const dayMilliseconds = 86_400_000;

export interface HistoryProgress {
  files: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
}

export interface HistoryPassOptions {
  home?: string;
  database: string;
  key: Buffer;
  now?: number;
  readsPacked?: boolean;
  onProgress?: (progress: HistoryProgress) => void;
}

interface Collected {
  usage: UsageTotals;
  exposures: ExposureTotals;
  sink: ReaderSink;
}

function collector(
  store: AiHistoryStore,
  file: number,
  key: Buffer,
  now: number,
  plausible: (at: number) => boolean,
): Collected {
  const usage: UsageTotals = new Map();
  const exposures: ExposureTotals = new Map();
  return {
    usage,
    exposures,
    sink: {
      first: (id) => store.first(file, id),
      growth: (id, tokens) => store.growth(file, id, tokens),
      count(at, { model, project }, amounts) {
        if (!plausible(at)) return;
        const slot = Math.floor(at / slotMilliseconds);
        const name = JSON.stringify([slot, model, project]);
        let row = usage.get(name);
        if (!row) usage.set(name, (row = { ...noUsage(), slot, model, project }));
        addUsage(row, amounts);
      },
      inspect(origin, at, { project }, value) {
        if (!plausible(at)) return;
        collectText(value, (text) => {
          for (const { ruleId, fingerprint } of exposedValues(text, key, now)) {
            const name = JSON.stringify([ruleId, origin, fingerprint, project]);
            const row = exposures.get(name);
            if (row) {
              row.matches++;
              row.firstAt = Math.min(row.firstAt, at);
              row.lastAt = Math.max(row.lastAt, at);
            } else
              exposures.set(name, {
                rule: ruleId,
                origin,
                fingerprint,
                project,
                matches: 1,
                firstAt: at,
                lastAt: at,
              });
          }
        });
      },
    },
  };
}

// A record can be nested too deeply to be searched. It must not hide the rest of its conversation.
function withinStack(read: () => void) {
  try {
    read();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

// Reads what changed since the last pass. Each file is stored in one transaction, so an
// interrupted pass repeats only the file it was reading.
export async function runHistoryPass({
  home,
  database,
  key,
  now = Date.now(),
  readsPacked = canReadPacked,
  onProgress = () => {},
}: HistoryPassOptions) {
  const store = new AiHistoryStore(database);
  try {
    const oldest = now - historyRetentionDays * dayMilliseconds;
    // A wrong clock or a damaged record can give any date.
    const plausible = (at: number) => at >= oldest && at <= now + dayMilliseconds;
    const stored = new Map(store.files().map((file) => [`${file.agent}:${file.name}`, file]));
    const found = await findHistoryFiles(home);
    const present = new Set(found.map((file) => `${file.agent}:${file.name}`));
    const changed: HistoryFile[] = [];
    for (const file of found) {
      const known = stored.get(`${file.agent}:${file.name}`);
      const unchanged = known
        ? !known.problem &&
          known.packed === file.packed &&
          known.size === file.size &&
          known.modified === file.modified
        : file.modified < oldest;
      if (unchanged) continue;
      if (readsPacked || !file.packed) changed.push(file);
      else if (known?.problem !== 'compressed') store.fail(file, 'compressed');
    }
    const remaining = (file: HistoryFile) => {
      const known = stored.get(`${file.agent}:${file.name}`);
      return file.packed || !known || known.packed || known.position > file.size
        ? file.size
        : file.size - known.position;
    };
    const progress: HistoryProgress = {
      files: 0,
      totalFiles: changed.length,
      bytes: 0,
      totalBytes: changed.reduce((total, file) => total + remaining(file), 0),
    };
    onProgress(progress);
    let reported = 0;
    for (const file of changed) {
      const start = progress.bytes;
      const expected = remaining(file);
      await readFile(store, file, stored.get(`${file.agent}:${file.name}`), (bytes) => {
        // Compressed files yield more bytes than their size on disk.
        progress.bytes = Math.min(start + expected, progress.bytes + bytes);
        if (progress.bytes - reported > 64 * 1024 * 1024) {
          reported = progress.bytes;
          onProgress(progress);
        }
      });
      progress.bytes = start + expected;
      progress.files++;
      if (progress.files % 25 === 0) onProgress(progress);
    }
    readOpenCode(store, stored, present);
    store.prune(Math.floor(oldest / slotMilliseconds), oldest, present);
    onProgress({ ...progress, files: progress.totalFiles, bytes: progress.totalBytes });
    return { files: changed.length, bytes: progress.totalBytes };

    async function readFile(
      target: AiHistoryStore,
      file: HistoryFile,
      known: StoredFile | undefined,
      onBytes: (bytes: number) => void,
    ) {
      const continues =
        known !== undefined &&
        known.position > 0 &&
        !known.packed &&
        !file.packed &&
        known.position <= file.size &&
        (await endsRecord(file.location, known.position).catch(() => false));
      const state: ReaderState = continues
        ? { ...newConversation(), ...known.state }
        : { ...newConversation(), delegated: file.delegated };
      target.begin();
      try {
        const id = target.open(file, !continues);
        const { usage, exposures, sink } = collector(target, id, key, now, plausible);
        const read = recordReaders[file.agent as Exclude<HistoryAgent, 'opencode'>];
        let position = continues ? known.position : 0;
        try {
          position = await readRecords(
            file,
            position,
            (line) => withinStack(() => read(line, state, sink)),
            onBytes,
          );
        } catch (error) {
          // Nothing of a file counts until all of it was read, so the next pass counts it once.
          target.rollback();
          // A file that an agent is replacing right now is not a problem.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') target.fail(file, 'unreadable');
          return;
        }
        const { packed, size, modified } = file;
        target.save(id, { packed, size, modified, position, state }, usage, exposures);
        target.commit();
      } catch (error) {
        target.rollback();
        throw error;
      }
    }

    function readOpenCode(
      target: AiHistoryStore,
      known: Map<string, StoredFile>,
      seen: Set<string>,
    ) {
      const path = join(historyRoots(home).opencode, 'opencode.db');
      if (!existsSync(path) || statSync(path).mtimeMs < oldest) return;
      let source: DatabaseSync | undefined;
      try {
        source = new DatabaseSync(path, { readOnly: true });
        source.exec('PRAGMA busy_timeout = 2000');
        const sessions = source
          .prepare('SELECT id, directory, parent_id, time_created, time_updated FROM session')
          .all() as {
          id: string;
          directory: string | null;
          parent_id: string | null;
          time_created: number;
          time_updated: number;
        }[];
        const messages = source.prepare(
          'SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created',
        );
        const parts = source.prepare('SELECT data FROM part WHERE message_id = ?');
        for (const session of sessions) {
          const name = `opencode:${session.id}`;
          seen.add(name);
          const previous = known.get(name);
          if (previous?.modified === session.time_updated && !previous.problem) continue;
          if (!plausible(session.time_updated)) continue;
          const state: ReaderState = {
            ...newConversation(),
            session: session.parent_id ?? session.id,
            project: projectName(session.directory),
            delegated: session.parent_id !== null,
          };
          target.transaction(() => {
            const id = target.open({ agent: 'opencode', name: session.id }, true);
            const { usage, exposures, sink } = collector(target, id, key, now, plausible);
            const rows = messages.all(session.id) as {
              id: string;
              time_created: number;
              data: string;
            }[];
            for (const row of rows)
              withinStack(() =>
                readOpenCodeMessage(
                  {
                    id: row.id,
                    createdAt: row.time_created,
                    data: row.data,
                    parts: (parts.all(row.id) as { data: string }[]).map((part) => part.data),
                  },
                  state,
                  sink,
                ),
              );
            target.save(
              id,
              {
                packed: false,
                size: rows.length,
                modified: session.time_updated,
                position: 0,
                state,
              },
              usage,
              exposures,
            );
          });
        }
      } catch {
        // Another version of OpenCode may use other tables. Its numbers are then simply absent.
      } finally {
        source?.close();
      }
    }
  } finally {
    store.close();
  }
}
