import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

type Detail = string | number | boolean | null | undefined;

export function safeDiagnostic(value: string): string {
  return value
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, '[redacted URL]')
    .replace(
      /\b(?:password|passwd|secret|token|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi,
      '[redacted credential]',
    )
    .replace(/[\r\n\u0000]/g, ' ')
    .slice(0, 1000);
}

export class RuntimeLog {
  private queue: Promise<void> = Promise.resolve();
  private failureReported = false;
  constructor(
    private readonly directory: string,
    private readonly maximumBytes = 256 * 1024,
    private readonly role: 'backend' | 'supervisor' | 'client' = 'client',
  ) {}

  write(event: string, details: Record<string, Detail> = {}): Promise<void> {
    const next = this.queue.then(async () => {
      const folder = join(this.directory, 'logs');
      const file = join(folder, `${this.role}.jsonl`);
      await mkdir(folder, { recursive: true });
      const content =
        JSON.stringify({
          at: new Date().toISOString(),
          pid: process.pid,
          event,
          ...Object.fromEntries(
            Object.entries(details).map(([key, value]) => [
              key,
              typeof value === 'string' ? safeDiagnostic(value) : value,
            ]),
          ),
        }) + '\n';
      const size = await stat(file).then(
        (value) => value.size,
        (error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
          throw error;
        },
      );
      if (size + Buffer.byteLength(content) > this.maximumBytes) {
        await unlink(`${file}.2`).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await rename(`${file}.1`, `${file}.2`).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await rename(file, `${file}.1`).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      await appendFile(file, content, { mode: 0o600 });
    });
    this.queue = next.catch((error: NodeJS.ErrnoException) => {
      if (!this.failureReported) {
        this.failureReported = true;
        console.error(
          `WID diagnostic logging is unavailable (${error.code ?? 'unknown error'}). Check the logs directory permissions.`,
        );
      }
    });
    return this.queue;
  }
}

export function diagnosticError(error: unknown): Record<string, Detail> {
  const value = error as NodeJS.ErrnoException;
  return {
    error: error instanceof Error ? error.name : 'UnknownError',
    code: typeof value?.code === 'string' ? value.code : undefined,
    message: safeDiagnostic(error instanceof Error ? error.message : 'Unknown runtime failure'),
  };
}
