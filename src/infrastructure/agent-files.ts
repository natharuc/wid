import { isUtf8 } from 'node:buffer';
import {
  access,
  constants,
  lstat,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkError } from '../domain/work.js';
import { replaceFile } from './settings.js';

export interface AgentFileEdit {
  path: string;
  edit: (text: string) => string;
  // Only for what WID wrote earlier. A file that never names WID stays closed to such an edit,
  // whatever its encoding and its layout.
  onlyIfNamed?: boolean;
}
interface AgentFileChange {
  path: string;
  before: string;
  after: string;
}

const attempts = 10;
const attemptDelayMs = 50;
// Some editors begin a UTF-8 file with this mark. A parser can refuse it.
const byteOrderMark = '\ufeff';
// What is left of a settings file that held only an entry of WID.
const emptyObject = /^\s*\{\s*\}\s*$/;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

class ChangedFileError extends WorkError {
  constructor(path: string) {
    super(`${basename(path)} changed in the meantime. Try again.`, 409);
  }
}
function cannotChange(path: string, error: unknown) {
  const code = codeOf(error);
  const advice = code === 'EPERM' || code === 'EACCES' ? ' Check whether it is read-only.' : '';
  return new WorkError(`WID could not change ${basename(path)} (${code}).${advice}`, 409);
}

async function readBytes(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return Buffer.alloc(0);
    throw new WorkError(`WID could not read ${basename(path)} (${codeOf(error)}).`, 409);
  }
}

// These files belong to the person. Text in another encoding would come back damaged.
function decode(path: string, content: Buffer) {
  if (!isUtf8(content) || content.includes(0))
    throw new WorkError(`${basename(path)} is not UTF-8 text, so WID does not change it.`, 409);
  return content.toString('utf8');
}

export async function readAgentFile(path: string) {
  const text = decode(path, await readBytes(path));
  return text.startsWith(byteOrderMark) ? text.slice(1) : text;
}

// UTF-16 has a zero byte beside each of these letters.
const namesWid = (content: Buffer) => /wid/i.test(content.toString('latin1').replaceAll('\0', ''));

async function find(path: string) {
  const entry = await lstat(path).catch((error) => {
    if (codeOf(error) !== 'ENOENT') throw error;
  });
  if (!entry) return { target: path, mode: 0o600, linked: false, hardLinked: false };
  const linked = entry.isSymbolicLink();
  const target = linked ? await realpath(path) : path;
  const { mode, nlink } = await stat(target);
  return { target, mode, linked, hardLinked: nlink > 1 };
}

// Agents can share one file through a link.
export async function isSameFile(first: string, second: string) {
  const [one, other] = await Promise.all(
    [first, second].map((path) => stat(path, { bigint: true }).catch(() => undefined)),
  );
  return !!one && !!other && one.dev === other.dev && one.ino === other.ino;
}

// Replaces the text only while the file still has the one that the change started from. A file that
// the person shares between agents through a link stays shared.
async function changeAgentFile({ path, before, after }: AgentFileChange) {
  const requireUnchanged = async () => {
    if (decode(path, await readBytes(path)) !== before) throw new ChangedFileError(path);
  };
  try {
    const { target, mode, linked, hardLinked } = await find(path);
    await requireUnchanged();
    // Nothing is left in it, or it did not exist before WID.
    if ((!after || emptyObject.test(after)) && !linked && !hardLinked)
      return await rm(target, { force: true });
    if (hardLinked) return await writeFile(target, after, { flush: true });
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, after, { mode, flush: true });
      // The agent can hold its file open for a moment and save it before the next attempt.
      await replaceFile(temporary, target, requireUnchanged);
    } finally {
      await rm(temporary, { force: true });
    }
  } catch (error) {
    throw error instanceof WorkError ? error : cannotChange(path, error);
  }
}

// All the files or none. What another program wrote in the meantime stays.
export async function changeAgentFiles(changes: AgentFileChange[]) {
  const done: AgentFileChange[] = [];
  try {
    for (const change of changes) {
      await changeAgentFile(change);
      done.push(change);
    }
  } catch (error) {
    for (const { path, before, after } of done.reverse())
      await changeAgentFile({ path, before: after, after: before }).catch(() => {});
    throw error;
  }
}

async function planChange({ path, edit, onlyIfNamed }: AgentFileEdit) {
  const content = await readBytes(path);
  if (onlyIfNamed && !namesWid(content)) return undefined;
  const before = decode(path, content);
  const mark = before.startsWith(byteOrderMark) ? byteOrderMark : '';
  const text = before.slice(mark.length);
  const source = text.trim() ? text : '';
  const edited = edit(source);
  return edited === source ? undefined : { path, before, after: edited && mark + edited };
}

// A protected file is found before the first write. WID tries again later, and would otherwise
// write the other files and undo that each time.
async function requireWritable(path: string) {
  await access(path, constants.W_OK).catch((error) => {
    if (codeOf(error) !== 'ENOENT') throw cannotChange(path, error);
  });
}

// Edits all the files or none, and says whether anything changed. An agent can save its file at the
// same moment. The edits then start again from the new text.
export async function editAgentFiles(edits: AgentFileEdit[]) {
  for (let attempt = 1; ; attempt++) {
    try {
      const changes: AgentFileChange[] = [];
      for (const edit of edits) {
        const change = await planChange(edit);
        if (change) changes.push(change);
      }
      for (const { path } of changes) await requireWritable(path);
      await changeAgentFiles(changes);
      return changes.length > 0;
    } catch (error) {
      if (!(error instanceof ChangedFileError) || attempt === attempts) throw error;
      await delay(attemptDelayMs);
    }
  }
}
