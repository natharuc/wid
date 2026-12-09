import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AiReportStore } from '../application/ai-reports.js';
import {
  storedCatalogSchema,
  storedUsageSchema,
  type StoredCatalog,
  type StoredUsageRecord,
} from '../domain/ai-usage.js';
import { optionalRegularFile, PrivateNetworkDirectory } from './private-network-directory.js';
import { atomicWrite } from './settings.js';

export class AiReportFiles implements AiReportStore {
  constructor(private readonly directory: PrivateNetworkDirectory) {}

  async readCatalog(): Promise<StoredCatalog> {
    const content = await this.read('ai-catalog.json', 8 * 1024 * 1024);
    return content ? storedCatalogSchema.parse(JSON.parse(content)) : { version: 1, history: [] };
  }

  async saveCatalog(catalog: StoredCatalog) {
    await this.write('ai-catalog.json', storedCatalogSchema.parse(catalog));
  }

  async readMetrics(): Promise<StoredUsageRecord[]> {
    const content = await this.read('ai-usage.json', 2 * 1024 * 1024);
    return content ? storedUsageSchema.parse(JSON.parse(content)).records : [];
  }

  async saveMetrics(records: StoredUsageRecord[]) {
    await this.cleanInterruptedMetricWrites();
    await this.write('ai-usage.json', storedUsageSchema.parse({ version: 1, records }));
  }

  private async cleanInterruptedMetricWrites() {
    await this.directory.verify();
    const entries = await readdir(this.directory.path, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /^ai-usage\.json\.[a-f0-9-]{36}\.tmp$/.test(entry.name))
        await unlink(join(this.directory.path, entry.name));
    }
  }

  private async read(name: string, maximumBytes: number) {
    if (!(await this.directory.exists())) return undefined;
    await this.directory.verify();
    return optionalRegularFile(join(this.directory.path, name), maximumBytes);
  }

  private async write(name: string, value: unknown) {
    await this.directory.verify();
    await atomicWrite(join(this.directory.path, name), JSON.stringify(value));
  }
}
