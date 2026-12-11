import { createServer, createConnection, type Server } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { instanceId } from './runtime-identity.js';
import { runWindowsRuntime, windowsRuntimeExecutable } from './windows-runtime.js';

const execute = promisify(execFile);
export type RuntimeLeaseOwner = { pid: number; token: string; birth?: string };
type ProcessIdentity = { alive: boolean; birth?: string; startedAt?: number };

async function processIdentity(pid: number): Promise<ProcessIdentity> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { alive: false };
    return { alive: true };
  }
  try {
    if (process.platform === 'win32') {
      const nativeRuntime = windowsRuntimeExecutable();
      if (nativeRuntime) {
        const birth = JSON.parse(await runWindowsRuntime(nativeRuntime, ['birth', String(pid)], {
          timeout: 5000,
        })) as string;
        return { alive: true, birth, startedAt: Date.parse(birth) };
      }
      const command = `$p=Get-Process -Id ${pid} -ErrorAction Stop;$p.StartTime.ToUniversalTime().ToString('O')`;
      const { stdout } = await execute(
        win32.join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: 5000 },
      );
      const birth = stdout.trim();
      return { alive: true, birth, startedAt: Date.parse(birth) };
    }
    if (process.platform === 'linux') {
      const [details, boot] = await Promise.all([
        readFile(`/proc/${pid}/stat`, 'utf8'),
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      ]);
      const ticks = details
        .slice(details.lastIndexOf(')') + 2)
        .trim()
        .split(/\s+/)[19];
      return { alive: true, birth: `${boot.trim()}:${ticks}` };
    }
    const { stdout } = await execute('ps', ['-p', String(pid), '-o', 'lstart='], {
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 3000,
    });
    return { alive: true, birth: stdout.trim(), startedAt: Date.parse(stdout.trim()) };
  } catch {
    return { alive: true };
  }
}

async function optionalText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function retireMetadata(folder: string): Promise<void> {
  const entries = await readdir(folder);
  if (entries.some((name) => !['pid', 'owner.json'].includes(name)))
    throw new Error('WID lock contains unexpected files; refusing to remove them.');
  for (const entry of entries) await unlink(join(folder, entry));
  await rmdir(folder);
}

async function prepareMetadata(folder: string): Promise<void> {
  try {
    await mkdir(folder);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const pid = Number(await optionalText(join(folder, 'pid')));
  const ownerText = await optionalText(join(folder, 'owner.json'));
  const owner = ownerText ? (JSON.parse(ownerText) as RuntimeLeaseOwner) : undefined;
  if (Number.isInteger(pid) && pid > 0) {
    const current = await processIdentity(pid);
    const sameBirth = !owner?.birth || !current.birth || owner.birth === current.birth;
    const legacyReused =
      !owner &&
      current.startedAt !== undefined &&
      current.startedAt > (await stat(join(folder, 'pid'))).mtimeMs;
    if (current.alive && sameBirth && !legacyReused)
      throw new Error(
        `WID lock is owned by a live process (${pid}); no process or data was removed.`,
      );
  } else if (Date.now() - (await stat(folder)).mtimeMs < 30_000) {
    throw new Error('WID lock initialization is in progress; retry shortly.');
  }
  await retireMetadata(folder);
  await mkdir(folder);
}

function ipcPath(directory: string, role: string): string {
  const name = `wid-${instanceId(directory)}-${role}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  return join(tmpdir(), `${name}.sock`);
}

async function prepareUnixSocket(path: string): Promise<void> {
  if (process.platform === 'win32' || process.platform === 'linux') return;
  const existing = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!existing) return;
  if (!existing.isSocket()) throw new Error('The WID IPC path is not a socket; preserving it.');
  const active = await new Promise<boolean>((done) => {
    const connection = createConnection(path);
    connection.once('connect', () => {
      connection.destroy();
      done(true);
    });
    connection.once('error', (error: NodeJS.ErrnoException) => done(error.code !== 'ECONNREFUSED'));
    connection.setTimeout(1000, () => {
      connection.destroy();
      done(true);
    });
  });
  if (active) throw new Error('Another WID process owns the local IPC endpoint.');
  const current = await stat(path);
  if (current.ino !== existing.ino) throw new Error('WID IPC ownership changed; retry shortly.');
  await unlink(path);
}

export async function acquireRuntimeLease(directory: string, role: 'service' | 'supervisor') {
  await mkdir(directory, { recursive: true });
  const path = ipcPath(directory, role);
  await prepareUnixSocket(path);
  const owner: RuntimeLeaseOwner = {
    pid: process.pid,
    token: randomUUID(),
    birth: (await processIdentity(process.pid)).birth,
  };
  const server: Server = createServer((socket) => {
    socket.on('error', () => {});
    socket.end(JSON.stringify(owner));
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.removeListener('error', reject);
      done();
    });
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE')
      throw new Error(`A WID ${role} process already owns this data directory.`);
    throw error;
  });
  const folder = join(directory, `${role}.lock`);
  try {
    await prepareMetadata(folder);
    await writeFile(join(folder, 'pid'), String(owner.pid));
    await writeFile(join(folder, 'owner.json'), JSON.stringify(owner));
  } catch (error) {
    await new Promise<void>((done) => server.close(() => done()));
    throw error;
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        const stored = JSON.parse(
          (await optionalText(join(folder, 'owner.json'))) || '{}',
        ) as RuntimeLeaseOwner;
        if (stored.token === owner.token) await retireMetadata(folder);
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
      }
    },
  };
}

export async function runtimeLeaseOwner(
  directory: string,
  role: 'service' | 'supervisor',
): Promise<RuntimeLeaseOwner | undefined> {
  const folder = join(directory, `${role}.lock`);
  let owner: RuntimeLeaseOwner;
  try {
    owner = JSON.parse(await readFile(join(folder, 'owner.json'), 'utf8')) as RuntimeLeaseOwner;
    if (
      !Number.isInteger(owner.pid) ||
      owner.pid <= 0 ||
      typeof owner.token !== 'string' ||
      !owner.token ||
      Number(await readFile(join(folder, 'pid'), 'utf8')) !== owner.pid
    )
      return undefined;
    process.kill(owner.pid, 0);
  } catch {
    return undefined;
  }
  // The kernel endpoint proves that this lease generation is still active, even after PID reuse.
  return new Promise((done) => {
    const connection = createConnection(ipcPath(directory, role));
    let content = '';
    const finish = (result?: RuntimeLeaseOwner) => {
      connection.destroy();
      done(result);
    };
    connection.on('data', (chunk: Buffer) => {
      content += chunk.toString();
      if (content.length > 2048) finish();
    });
    connection.once('end', () => {
      try {
        const active = JSON.parse(content) as RuntimeLeaseOwner;
        finish(active.pid === owner.pid && active.token === owner.token ? owner : undefined);
      } catch {
        finish();
      }
    });
    connection.once('error', () => finish());
    connection.setTimeout(1000, () => finish());
  });
}
