import type { TelemetryAgent } from './ai-telemetry-sources.js';

export type AiUsageAlert =
  | { agent: TelemetryAgent; kind: 'first-use'; observedAt: string }
  | {
      agent: TelemetryAgent;
      kind: 'hourly-threshold';
      observedAt: string;
      windowStart: string;
      windowEnd: string;
      requests: string;
      threshold: number;
    };

export const hourlyRequestThreshold = 100;
export const usageAlertRetentionDays = 31;
export const hourMs = 60 * 60 * 1000;
const hourNanos = BigInt(hourMs) * 1_000_000n;

// A total that straddles a boundary cannot be assigned to either hour.
export function requestWindowStart(start: bigint, end: bigint): string | undefined {
  if (end <= start) return;
  const window = start / hourNanos;
  if ((end - 1n) / hourNanos !== window) return;
  return new Date(Number(window) * hourMs).toISOString();
}
