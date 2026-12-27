import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { promptProtectionAgent, type PromptProtectionAgent } from '../domain/content-alert.js';
import { atomicWrite, readOptional } from './settings.js';

const checkSchema = z.object({ checkedAt: z.iso.datetime() });
const writeInterval = 30_000;
const written = new Map<string, number>();
const pathOf = (directory: string, agent: PromptProtectionAgent) =>
  join(directory, `prompt-check-${agent}.json`);

// Only the service writes here. The agents tell it when a check ran.
export async function recordPromptCheck(
  directory: string,
  agent: PromptProtectionAgent,
  now = Date.now(),
) {
  const path = pathOf(directory, agent);
  if (now - (written.get(path) ?? 0) < writeInterval) return;
  written.set(path, now);
  await mkdir(directory, { recursive: true });
  await atomicWrite(path, `${JSON.stringify({ checkedAt: new Date(now).toISOString() })}\n`);
}

export async function readPromptChecks(directory: string) {
  const entries = await Promise.all(
    promptProtectionAgent.options.map(async (agent) => {
      const content = await readOptional(pathOf(directory, agent)).catch(() => '');
      let checkedAt: string | null = null;
      try {
        checkedAt = checkSchema.parse(JSON.parse(content)).checkedAt;
      } catch {
        // A missing or unreadable file only means that no check is known.
      }
      return [agent, checkedAt] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<PromptProtectionAgent, string | null>;
}
