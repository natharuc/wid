import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

async function run(program: string, parameters: string[]) {
  const path = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', program);
  const { stdout } = await execute(path, parameters, {
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  });
  return stdout;
}

async function readAccessList(directory: string) {
  const folder = await mkdtemp(join(tmpdir(), 'wid-permissions-'));
  try {
    const file = join(folder, 'access.txt');
    await run('icacls.exe', [directory, '/save', file, '/q']);
    return /D:.*/.exec(await readFile(file, 'utf16le'))?.[0].trim() ?? '';
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function isPrivateAccess(access: string, user: string) {
  // Windows writes the built-in Administrator as LA instead of its identifier.
  const entries = (access.match(/\([^)]*\)/g) ?? []).map((entry) =>
    user.endsWith('-500') ? entry.replace(/;LA\)$/, `;${user})`) : entry,
  );
  const wanted = [user, 'SY', 'BA'].map((account) => `(A;OICI;FA;;;${account})`);
  return (
    access.startsWith('D:P') &&
    entries.length === wanted.length &&
    wanted.every((entry) => entries.includes(entry))
  );
}

// Only this user, the Windows service and administrators may open the journal and its key. Other
// local accounts, such as those an agent uses to isolate commands, can have the whole profile.
export async function protectDataDirectory(directory: string) {
  const user = /"(S-1-[\d-]+)"/.exec(await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']))?.[1];
  if (!user) throw new Error('Could not identify the current Windows user.');
  if (isPrivateAccess(await readAccessList(directory), user)) return false;
  // Entries that other programs added to this folder leave only with a reset.
  await run('icacls.exe', [directory, '/reset', '/q']);
  await run('icacls.exe', [
    directory,
    '/inheritance:r',
    '/grant:r',
    ...[user, 'S-1-5-18', 'S-1-5-32-544'].map((account) => `*${account}:(OI)(CI)F`),
    '/q',
  ]);
  // The rest only inherits. `network` has a stricter list, which its owner verifies.
  for (const name of await readdir(directory)) {
    if (name === 'network') continue;
    // A file may disappear meanwhile. The folder itself is already private.
    await run('icacls.exe', [join(directory, name), '/reset', '/t', '/c', '/l', '/q']).catch(
      () => {},
    );
  }
  return true;
}
