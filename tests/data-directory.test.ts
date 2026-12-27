import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPrivateAccess, protectDataDirectory } from '../src/infrastructure/data-directory.js';

const windows = process.platform === 'win32';
const icacls = (...parameters: string[]) =>
  execFileSync('C:\\Windows\\System32\\icacls.exe', parameters, { windowsHide: true });

test('a folder counts as private only with exactly the expected accounts', () => {
  const user = 'S-1-5-21-1-2-3-1001';
  const list = (...accounts: string[]) =>
    `D:PAI${accounts.map((account) => `(A;OICI;FA;;;${account})`).join('')}`;
  assert.equal(isPrivateAccess(list(user, 'SY', 'BA'), user), true);
  assert.equal(isPrivateAccess(list('SY', 'BA'), user), false);
  assert.equal(isPrivateAccess(list(user, 'SY', 'BA', 'BU'), user), false);
  assert.equal(isPrivateAccess(list(user, 'SY', 'BA').replace('D:P', 'D:'), user), false);
  assert.equal(isPrivateAccess(list(user, 'SY', 'BA').replace('FA', 'FR'), user), false);
  // Windows shortens the identifier of the built-in Administrator.
  assert.equal(isPrivateAccess(list('LA', 'SY', 'BA'), 'S-1-5-21-1-2-3-500'), true);
  assert.equal(isPrivateAccess(list('LA', 'SY', 'BA'), user), false);
});

test(
  'only this user, the system and administrators can open the data directory',
  {
    skip: !windows,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'wid-data-directory-'));
    const access = async (path: string) => {
      const file = join(root, 'access.txt');
      icacls(path, '/save', file, '/q');
      const list = (await readFile(file, 'utf16le')).match(/\([^)]*\)/g) ?? [];
      await rm(file);
      return list.map((entry) => {
        const [type, flags, rights, , , account] = entry.slice(1, -1).split(';');
        return { type, inherited: flags.includes('ID'), rights, account };
      });
    };
    try {
      const directory = join(root, 'wid with a space');
      const owned = join(directory, 'network');
      const key = join(directory, 'journal.key');
      await mkdir(owned, { recursive: true });
      await writeFile(key, 'synthetic');
      // One account from the parent folder and one added to the folder itself.
      icacls(root, '/grant', '*S-1-5-32-545:(OI)(CI)M');
      icacls(directory, '/grant', '*S-1-5-32-546:(OI)(CI)M');
      // One more only on a file inside.
      icacls(key, '/grant', '*S-1-5-32-547:M');
      icacls(owned, '/inheritance:r', '/grant:r', `*S-1-5-32-544:(OI)(CI)F`);
      icacls(owned, '/grant', `${process.env.USERNAME}:(OI)(CI)F`);
      const ownedBefore = await access(owned);
      const outsiders = (list: { account: string }[]) =>
        list.filter(({ account }) => ['BU', 'BG', 'PU'].includes(account));
      assert.equal(outsiders(await access(key)).length, 3);

      assert.equal(await protectDataDirectory(directory), true);

      const folder = await access(directory);
      assert.deepEqual(
        folder.map(({ type, inherited, rights }) => ({ type, inherited, rights })),
        Array.from({ length: 3 }, () => ({ type: 'A', inherited: false, rights: 'FA' })),
      );
      const accounts = folder.map(({ account }) => account);
      assert.equal(new Set([...accounts, 'SY', 'BA']).size, 3);
      assert.equal(outsiders(folder).length, 0);
      // What was already inside follows, and a folder with its own list keeps it.
      assert.deepEqual(
        (await access(key)).map(({ account }) => account).sort(),
        folder.map(({ account }) => account).sort(),
      );
      assert.deepEqual(await access(owned), ownedBefore);
      assert.equal(await readFile(key, 'utf8'), 'synthetic');
      await writeFile(join(directory, 'later.txt'), 'synthetic');
      assert.equal(outsiders(await access(join(directory, 'later.txt'))).length, 0);

      assert.equal(await protectDataDirectory(directory), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
