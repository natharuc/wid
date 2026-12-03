import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, readOptional } from './settings.js';

export type DesiredState = 'running' | 'stopped';

export async function readDesiredState(directory: string): Promise<DesiredState> {
  const content = await readOptional(join(directory, 'service-state.json'));
  if (!content) return 'running';
  const value = JSON.parse(content) as { version?: number; desired?: unknown };
  if (value.version !== 1 || !['running', 'stopped'].includes(String(value.desired)))
    throw new Error('Invalid WID service-state.json. Preserve it and check the desired state.');
  return value.desired as DesiredState;
}

export async function setDesiredState(directory: string, desired: DesiredState): Promise<void> {
  await mkdir(directory, { recursive: true });
  await atomicWrite(
    join(directory, 'service-state.json'),
    JSON.stringify({ version: 1, desired, updatedAt: new Date().toISOString() }) + '\n',
  );
}
