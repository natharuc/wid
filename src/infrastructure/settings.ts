import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { contentProtectionMode, type PromptProtectionAgent } from '../domain/content-alert.js';
export const agentIds = ['codex', 'claude', 'cursor', 'copilot', 'gemini', 'opencode'] as const;
export type AgentId = (typeof agentIds)[number];
export const promptProtectionSetting = {
  codex: 'codexContentProtection',
  claude: 'claudeContentProtection',
} as const satisfies Record<PromptProtectionAgent, string>;
export const settingsSchema = z.object({
  port: z.number().int().min(1024).max(65535).default(4318),
  codexContentProtection: contentProtectionMode.default('off'),
  claudeContentProtection: contentProtectionMode.default('off'),
  // Reading the conversation files of local agents starts only after the person allows it.
  aiHistory: z.boolean().default(false),
  timezone: z
    .string()
    .default('America/Sao_Paulo')
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
  agents: z
    .object({
      codex: z.boolean().default(false),
      claude: z.boolean().default(false),
      cursor: z.boolean().default(false),
      copilot: z.boolean().default(false),
      gemini: z.boolean().default(false),
      opencode: z.boolean().default(false),
    })
    .prefault({}),
});
export type Settings = z.infer<typeof settingsSchema>;
export function defaultDataDir() {
  return (
    process.env.WID_DATA_DIR ??
    join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'wid')
  );
}
export async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}
export async function atomicWrite(path: string, content: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { mode: 0o600 });
    await replaceFile(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

const sharingRetryDelaysMs = [25, 75, 200, 400];

async function replaceFile(source: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryDelay = sharingRetryDelaysMs[attempt];
      if (
        process.platform !== 'win32' ||
        retryDelay === undefined ||
        !['EACCES', 'EPERM', 'EBUSY'].includes(code ?? '')
      ) {
        throw error;
      }
      await delay(retryDelay);
    }
  }
}

export class SettingsStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly directory: string) {}
  async read(): Promise<Settings> {
    const content = await readOptional(join(this.directory, 'settings.json'));
    return settingsSchema.parse(content ? JSON.parse(content) : {});
  }
  async update(action: (settings: Settings) => Promise<Settings> | Settings) {
    const next = this.queue.then(async () => {
      await mkdir(this.directory, { recursive: true });
      const settings = settingsSchema.parse(await action(await this.read()));
      await atomicWrite(
        join(this.directory, 'settings.json'),
        JSON.stringify(settings, null, 2) + '\n',
      );
      return settings;
    });
    this.queue = next.catch(() => {});
    return next;
  }
}
