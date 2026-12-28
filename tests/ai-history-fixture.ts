import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AiHistory } from '../src/infrastructure/ai-history.js';

export const uuid = (digit: number) => `${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
export const today = Date.parse('2026-12-20T15:00:00.000Z');
export const at = (minute: number, day = 0) =>
  new Date(today - day * 86_400_000 + minute * 60_000).toISOString();
export const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n';
export const fill = (length: number) =>
  Array.from({ length }, (_, index) => 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1v'[(index * 5 + 2) % 28]).join(
    '',
  );
export const typedSecret = `${'gh'}p_${fill(36)}`;
export const fileSecret = `sk-${'ant'}-api03-${fill(93)}AA`;

const applicationData =
  process.platform === 'win32'
    ? 'AppData/Roaming'
    : process.platform === 'darwin'
      ? 'Library/Application Support'
      : '.config';
export const vsCodeUser = `${applicationData}/Code/User`;
// The sessions of windows without a folder.
export const vsCodeSessions = `${vsCodeUser}/globalStorage/emptyWindowChatSessions`;

// Codex identifiers start with their time of creation. A higher number is a later one.
export const ordered = (number: number) => `0199000${number}-0000-7000-8000-000000000000`;
export const codexHeader = (id: string, extra: object = {}) => ({
  timestamp: at(0),
  type: 'session_meta',
  payload: {
    id,
    session_id: id,
    timestamp: at(0),
    cwd: 'C:\\work\\alpha',
    source: 'cli',
    ...extra,
  },
});

export async function fixture(t: { after: (action: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'wid-ai-history-'));
  const home = join(root, 'home');
  const directory = join(root, 'data');
  let enabled = true;
  const errors: unknown[] = [];
  const history = new AiHistory({
    directory,
    home,
    enabled: async () => enabled,
    journalKey: async () => 'k'.repeat(43),
    onError: (error) => errors.push(error),
  });
  t.after(async () => {
    await history.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const put = async (path: string, content: string | Buffer) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
    return join(home, path);
  };
  return {
    home,
    directory,
    history,
    errors,
    put,
    setEnabled: (value: boolean) => (enabled = value),
    usage: () => history.usage(7, 'America/Sao_Paulo', today),
  };
}
