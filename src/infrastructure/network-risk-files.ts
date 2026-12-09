import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { NetworkRiskStore } from '../application/network-risk.js';
import { networkRiskStateSchema, type NetworkRiskState } from '../domain/network-risk.js';
import { optionalRegularFile, PrivateNetworkDirectory } from './private-network-directory.js';
import { atomicWrite } from './settings.js';

const riskFilename = 'risk.json';
const riskFileLimit = 2 * 1024 * 1024;
const interruptedRiskWrite = /^risk\.json\.[a-f0-9-]{36}\.tmp$/;

export class NetworkRiskFiles implements NetworkRiskStore {
  private readonly directory: PrivateNetworkDirectory;

  constructor(dataDirectory: string) {
    this.directory = new PrivateNetworkDirectory(dataDirectory);
  }

  async read() {
    if (!(await this.directory.exists())) return undefined;
    await this.directory.verify();
    await this.cleanInterruptedWrites();
    const document = await optionalRegularFile(
      join(this.directory.path, riskFilename),
      riskFileLimit,
    );
    return document === undefined ? undefined : networkRiskStateSchema.parse(JSON.parse(document));
  }

  async save(state: NetworkRiskState) {
    await this.directory.verify();
    const content = JSON.stringify(networkRiskStateSchema.parse(state));
    if (Buffer.byteLength(content, 'utf8') > riskFileLimit)
      throw new Error('Network security history exceeds the storage limit.');
    await atomicWrite(join(this.directory.path, riskFilename), content);
  }

  private async cleanInterruptedWrites() {
    const entries = await readdir(this.directory.path, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !interruptedRiskWrite.test(entry.name)) continue;
      try {
        await unlink(join(this.directory.path, entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
