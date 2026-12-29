import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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
  // Turned on or off at least once, by WID or by the person. WID turns on only the others.
  switchedAgents: z.array(z.enum(agentIds)).default([]),
  // The settings that WID could not read and replaced, until the person has seen the notice.
  damagedFile: z.string().optional(),
});
export type Settings = z.infer<typeof settingsSchema>;
// A conversation can be open since an earlier version and find the settings of a later one, so it
// looks at nothing else.
const portSchema = settingsSchema.pick({ port: true });
const promptCheckSchema = settingsSchema.pick({
  port: true,
  codexContentProtection: true,
  claudeContentProtection: true,
});
const standardDataDir = () =>
  join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'wid');
export const defaultDataDir = () => process.env.WID_DATA_DIR ?? standardDataDir();
// WID turns on agents by itself only in this folder, not in one that the person chose.
export const isStandardDataDir = (directory: string) =>
  resolve(directory).toLowerCase() === resolve(standardDataDir()).toLowerCase();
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
    // Without the flush, a power failure can leave a file full of zeros.
    await writeFile(temp, content, { mode: 0o600, flush: true });
    await replaceFile(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

const sharingRetryDelaysMs = [25, 75, 200, 400];

export async function replaceFile(
  source: string,
  target: string,
  check: () => Promise<void> = async () => {},
) {
  for (let attempt = 0; ; attempt++) {
    await check();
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

const isDamage = (error: unknown) => error instanceof SyntaxError || error instanceof z.ZodError;

export class SettingsStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly path: string;
  constructor(readonly directory: string) {
    this.path = join(directory, 'settings.json');
  }
  private async content(): Promise<unknown> {
    return JSON.parse((await readOptional(this.path)) || '{}');
  }
  async read(): Promise<Settings> {
    return settingsSchema.parse(await this.content());
  }
  // The server replaces damaged settings when it starts, and then it uses the usual port.
  async readPort(): Promise<number> {
    try {
      return portSchema.parse(await this.content()).port;
    } catch (error) {
      if (!isDamage(error)) throw error;
      return portSchema.parse({}).port;
    }
  }
  async readForPromptCheck() {
    return promptCheckSchema.parse(await this.content());
  }
  // Something outside of WID damaged the file, for example a power failure. It is kept aside, and
  // WID starts with its usual settings.
  async replaceDamaged() {
    try {
      await this.read();
      return undefined;
    } catch (error) {
      if (!isDamage(error)) throw error;
    }
    const damagedFile = `settings.json.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await rename(this.path, join(this.directory, damagedFile));
    await this.update((settings) => ({ ...settings, damagedFile }));
    return damagedFile;
  }
  async update(action: (settings: Settings) => Promise<Settings> | Settings) {
    const next = this.queue.then(async () => {
      await mkdir(this.directory, { recursive: true });
      const settings = settingsSchema.parse(await action(await this.read()));
      const content = JSON.stringify(settings, null, 2) + '\n';
      if (content !== (await readOptional(this.path))) await atomicWrite(this.path, content);
      return settings;
    });
    this.queue = next.catch(() => {});
    return next;
  }
}
