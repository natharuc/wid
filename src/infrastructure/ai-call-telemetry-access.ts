import { createHmac } from 'node:crypto';
import type { TelemetryAgent } from '../domain/ai-telemetry-sources.js';

export const telemetryPath = '/api/local-ai-telemetry';
export const telemetryKeyHeader = 'x-wid-telemetry';

export function telemetryKey(localOwnerKey: string, agent: TelemetryAgent) {
  return createHmac('sha256', localOwnerKey)
    .update(`wid:otlp-metrics:${agent}`)
    .digest('base64url');
}
