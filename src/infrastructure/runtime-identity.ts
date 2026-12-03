import { resolve } from 'node:path';
import { createHash } from 'node:crypto';

export function instanceId(directory: string): string {
  const path = resolve(directory);
  const normalized = process.platform === 'win32' ? path.toLowerCase() : path;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 24);
}
