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
import { mayContainSensitive } from '../domain/local-protection.js';
import { readOpenCodeMessage, recordReaders } from './ai-history-formats.js';
import type { ReaderSink, ReaderState } from './ai-history-record.js';
import {
  canReadPacked,
  endsRecord,
  findHistoryFiles,
  maximumRecordBytes,
  openOpenCode,
  readRecords,
  type HistoryFile,
} from './ai-history-sources.js';
import {
  AiHistoryStore,
  type FileTotals,
  type ReadableFile,
  type StoredFile,
} from './ai-history-store.js';
import { readSession, workspaceProject } from './ai-history-vscode.js';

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

function collector(
  store: AiHistoryStore,
  file: number,
  key: Buffer,
  now: number,
  plausible: (at: number) => boolean,
): { totals: FileTotals; sink: ReaderSink } {
  const totals: FileTotals = { usage: new Map(), exposures: new Map(), links: new Map() };
  const { usage, exposures, links } = totals;
  return {
    totals,
    sink: {
      first: (id) => store.first(file, id),
      owns: (id) => store.owns(file, id),
      growth: (id, tokens) => store.growth(file, id, tokens),
      count(at, { model, project }, amounts) {
        if (!plausible(at)) return;
        const slot = Math.floor(at / slotMilliseconds);
        const name = JSON.stringify([slot, model, project]);
        let row = usage.get(name);
        if (!row) usage.set(name, (row = { ...noUsage(), slot, model, project }));
        addUsage(row, amounts);
      },
      link(at, task) {
        if (plausible(at)) links.set(task, Math.max(at, links.get(task) ?? 0));
      },
      inspect(origin, at, { project }, value, given) {
        if (!plausible(at)) return;
        collectText(value, (text) => {
          // Most texts of a large record hold nothing, and the full search is slow.
          if (!mayContainSensitive(text)) return;
          for (const { ruleId, fingerprint } of exposedValues(text, key, now, given)) {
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

// A file whose last two reads never ended waits a day, and twice as long after each further one. Its
// own changes do not end the wait, because a conversation in use changes before every pass. The wait
// itself ends, because a computer that is turned off during a read leaves the same note.
const mustWait = ({ times, lastAt }: { times: number; lastAt: number }, now: number) =>
  times > 1 && Math.abs(now - lastAt) < dayMilliseconds * 2 ** (times - 2);

const keyOf = ({ agent, name }: Pick<StoredFile, 'agent' | 'name'>) => `${agent}:${name}`;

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
    const stored = new Map(store.files().map((file) => [keyOf(file), file]));
    const waiting = new Set(
      store
        .unfinishedReads()
        .filter((read) => mustWait(read, now))
        .map(keyOf),
    );
    // Notes why a file is left out, if it is.
    const isReadable = (file: ReadableFile) => {
      const problem = waiting.has(keyOf(file))
        ? 'unfinished'
        : file.packed && !readsPacked
          ? 'compressed'
          : undefined;
      if (problem && stored.get(keyOf(file))?.problem !== problem) store.fail(file, problem);
      return !problem;
    };
    const found = await findHistoryFiles(home);
    const present = new Set(found.map(keyOf));
    const changed: HistoryFile[] = [];
    for (const file of found) {
      const known = stored.get(keyOf(file));
      const unchanged = known
        ? !known.problem &&
          known.packed === file.packed &&
          known.size === file.size &&
          known.modified === file.modified
        : file.modified < oldest;
      if (!unchanged && isReadable(file)) changed.push(file);
    }
    const remaining = (file: HistoryFile) => {
      const known = stored.get(keyOf(file));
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
      const onBytes = (bytes: number) => {
        // Compressed files yield more bytes than their size on disk.
        progress.bytes = Math.min(start + expected, progress.bytes + bytes);
        if (progress.bytes - reported > 64 * 1024 * 1024) {
          reported = progress.bytes;
          onProgress(progress);
        }
      };
      await readSafely(file, () => readFile(file, stored.get(keyOf(file)), onBytes));
      progress.bytes = start + expected;
      progress.files++;
      if (progress.files % 25 === 0) onProgress(progress);
    }
    await readOpenCode();
    store.prune(Math.floor(oldest / slotMilliseconds), oldest, present);
    onProgress({ ...progress, files: progress.totalFiles, bytes: progress.totalBytes });
    return { files: changed.length, bytes: progress.totalBytes };

    // Reads one file in one transaction. What goes wrong with it does not stop the files after it.
    async function readSafely(file: ReadableFile, read: () => Promise<void> | void) {
      try {
        store.startReading(file, now);
        store.begin();
        await read();
        store.endReading(file);
        store.commit();
      } catch (error) {
        // Nothing of a file counts until all of it was read, so the next pass counts it once.
        store.rollback();
        store.endReading(file);
        const { code } = error as NodeJS.ErrnoException;
        // Without its own store the pass cannot go on.
        if (code === 'ERR_SQLITE_ERROR') throw error;
        // A file that an agent is replacing right now is not a problem.
        if (code !== 'ENOENT') store.fail(file, 'unreadable');
      }
    }

    async function readFile(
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
      // VS Code names the file by its session and keeps the folder of the window next to it.
      if (!continues && file.agent === 'vscode') {
        state.session = file.name;
        if (file.workspace) state.project = await workspaceProject(file.workspace);
      }
      const id = store.open(file, !continues);
      const { totals, sink } = collector(store, id, key, now, plausible);
      const read = recordReaders[file.agent as Exclude<HistoryAgent, 'opencode'>]();
      const visit = (line: Buffer) => withinStack(() => read(line, state, sink));
      let position = 0;
      if (file.agent === 'vscode') await readSession(file, visit, onBytes);
      else position = await readRecords(file, continues ? known.position : 0, visit, onBytes);
      const { packed, size, modified } = file;
      store.save(id, { packed, size, modified, position, state }, totals);
    }

    async function readOpenCode() {
      const source = openOpenCode(home, oldest);
      if (!source) return;
      try {
        for (const session of source.sessions) {
          const { id: name, time_updated: modified } = session;
          const file = { agent: 'opencode', name, packed: false, size: 0, modified } as const;
          present.add(keyOf(file));
          const known = stored.get(keyOf(file));
          if (known?.modified === modified && !known.problem) continue;
          if (!plausible(modified) || !isReadable(file)) continue;
          await readSafely(file, () => {
            const state: ReaderState = {
              ...newConversation(),
              session: session.parent_id ?? name,
              project: projectName(session.directory),
              delegated: session.parent_id !== null,
            };
            const id = store.open(file, true);
            const { totals, sink } = collector(store, id, key, now, plausible);
            const messages = source.messages(name);
            for (const { id: message, time_created: createdAt, data } of messages) {
              // Together they are parsed at once, like one record of a file.
              let room = maximumRecordBytes - data.length;
              const parts = source
                .parts(message)
                .map((part) => part.data)
                .filter((part) => (room -= part.length) >= 0);
              withinStack(() =>
                readOpenCodeMessage({ id: message, createdAt, data, parts }, state, sink),
              );
            }
            store.save(id, { ...file, size: messages.length, position: 0, state }, totals);
          });
        }
      } finally {
        source.close();
      }
    }
  } finally {
    store.close();
  }
}
