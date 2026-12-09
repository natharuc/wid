import { join } from 'node:path';
import {
  callTelemetryState,
  type CallTelemetryState,
  type CallTelemetryStore,
} from '../application/ai-call-telemetry.js';
import { optionalRegularFile, type PrivateNetworkDirectory } from './private-network-directory.js';
import { atomicWrite } from './settings.js';

export class AiCallTelemetryFiles implements CallTelemetryStore {
  constructor(private readonly directory: PrivateNetworkDirectory) {}

  async read(): Promise<CallTelemetryState> {
    const stored = (await this.directory.exists()) && (await this.readProtectedFile());
    return stored
      ? callTelemetryState.parse(JSON.parse(stored))
      : { version: 1, cursors: {}, totals: {} };
  }

  async save(state: CallTelemetryState) {
    await this.directory.verify();
    await atomicWrite(join(this.directory.path, 'ai-call-telemetry.json'), JSON.stringify(state));
  }

  private async readProtectedFile() {
    await this.directory.verify();
    return optionalRegularFile(
      join(this.directory.path, 'ai-call-telemetry.json'),
      4 * 1024 * 1024,
    );
  }
}
