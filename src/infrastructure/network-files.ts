import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  networkSettingsSchema,
  networkSnapshotLimit,
  networkSnapshotSchema,
  type NetworkSettings,
  type NetworkSnapshot,
} from '../domain/network-snapshot.js';
import type { NetworkSnapshotStore } from '../application/network-snapshots.js';
import { atomicWrite } from './settings.js';
import { optionalRegularFile, PrivateNetworkDirectory } from './private-network-directory.js';

const accessKeyPattern = /^[A-Za-z0-9_-]{43}$/;
const snapshotFilename = /^snapshot-(\d{13})-[a-f0-9-]{36}\.json$/;
const interruptedWrite =
  /^(?:settings\.json|snapshot-\d{13}-[a-f0-9-]{36}\.json)\.[a-f0-9-]{36}\.tmp$/;
const millisecondsPerDay = 86_400_000;
const maximumSnapshotBytes = 128 * 1024;
const snapshotReadBatchSize = 8;

export class NetworkFiles implements NetworkSnapshotStore {
  private readonly directory: PrivateNetworkDirectory;

  constructor(private readonly dataDirectory: string) {
    this.directory = new PrivateNetworkDirectory(dataDirectory);
  }

  async getAccessKey() {
    if (!(await this.directory.exists())) return undefined;
    await this.directory.verify();
    const content = await optionalRegularFile(this.path('access.key'), 128);
    if (content === undefined) return undefined;
    const key = content.trim();
    if (!accessKeyPattern.test(key)) throw new Error('Invalid local network access key.');
    return key;
  }

  async provisionAccessKey(signal?: AbortSignal) {
    await mkdir(this.dataDirectory, { recursive: true });
    await this.directory.create(signal);
    const existing = await this.getAccessKey();
    if (existing) return existing;
    const key = randomBytes(32).toString('base64url');
    try {
      await writeFile(this.path('access.key'), `${key}\n`, { flag: 'wx', mode: 0o600 });
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const concurrent = await this.getAccessKey();
      if (!concurrent) throw new Error('Could not read the provisioned network access key.');
      return concurrent;
    }
  }

  async authorizes(header: string | undefined) {
    const submitted = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!submitted) return false;
    const key = await this.getAccessKey();
    return key !== undefined && timingSafeEqual(Buffer.from(submitted), Buffer.from(key));
  }

  async readSettings(): Promise<NetworkSettings | undefined> {
    if (!(await this.getAccessKey())) return undefined;
    const content = await optionalRegularFile(this.path('settings.json'), 4096);
    return content === undefined ? undefined : networkSettingsSchema.parse(JSON.parse(content));
  }

  async saveSettings(settings: NetworkSettings) {
    await this.directory.verify();
    await atomicWrite(
      this.path('settings.json'),
      JSON.stringify(networkSettingsSchema.parse(settings)),
    );
  }

  async append(snapshot: NetworkSnapshot, retentionDays: number) {
    await this.prune(retentionDays, networkSnapshotLimit - 1);
    const filename = `snapshot-${Date.parse(snapshot.recordedAt)}-${snapshot.id}.json`;
    if (!snapshotFilename.test(filename)) throw new Error('Invalid network snapshot filename.');
    const content = JSON.stringify(networkSnapshotSchema.parse(snapshot));
    if (Buffer.byteLength(content, 'utf8') > maximumSnapshotBytes)
      throw new Error('Network snapshot exceeds the storage limit.');
    await atomicWrite(this.path(filename), content);
  }

  async list(retentionDays: number, limit: number) {
    const selected = (await this.prune(retentionDays)).slice(0, limit);
    const snapshots: NetworkSnapshot[] = [];
    for (let offset = 0; offset < selected.length; offset += snapshotReadBatchSize) {
      const batch = selected.slice(offset, offset + snapshotReadBatchSize);
      const contents = await Promise.all(
        batch.map((name) => optionalRegularFile(this.path(name), maximumSnapshotBytes)),
      );
      for (const content of contents) {
        if (content !== undefined) snapshots.push(networkSnapshotSchema.parse(JSON.parse(content)));
      }
    }
    return snapshots;
  }

  async prune(retentionDays: number, limit = networkSnapshotLimit) {
    const filenames = await this.snapshotFiles();
    const cutoff = Date.now() - retentionDays * millisecondsPerDay;
    const retained: string[] = [];
    for (const name of filenames) {
      const recordedAt = Number(snapshotFilename.exec(name)?.[1]);
      if (recordedAt >= cutoff && retained.length < limit) retained.push(name);
      else await this.deleteSnapshot(name);
    }
    return retained;
  }

  async purge() {
    const filenames = await this.snapshotFiles();
    for (const name of filenames) await this.deleteSnapshot(name);
    return filenames.length;
  }

  private async snapshotFiles() {
    if (!(await this.directory.exists())) return [];
    await this.directory.verify();
    const files = await readdir(this.directory.path, { withFileTypes: true });
    for (const entry of files) {
      if (entry.isFile() && interruptedWrite.test(entry.name))
        await this.deleteSnapshot(entry.name);
    }
    return files
      .filter((entry) => entry.isFile() && snapshotFilename.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse();
  }

  private async deleteSnapshot(name: string) {
    try {
      await unlink(this.path(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private path(name: string) {
    return join(this.directory.path, name);
  }
}
