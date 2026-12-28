import { z } from 'zod';
import { localDay } from '../domain/time.js';
import { readTelemetryPoints } from '../domain/ai-call-telemetry.js';
import {
  telemetryAgents,
  telemetrySources,
  type TelemetryAgent,
} from '../domain/ai-telemetry-sources.js';
import type { StoredUsageRecord } from '../domain/ai-usage.js';
import {
  hourMs,
  hourlyRequestThreshold,
  requestWindowStart,
  usageAlertRetentionDays,
  type AiUsageAlert,
} from '../domain/ai-usage-alert.js';
import { reportWindow } from './ai-reports.js';

const decimal = z.string().regex(/^\d{1,30}$/);
const cursorKey = z.string().regex(/^[a-f0-9]{64}$/);
const dayKey = z.string().regex(/^\d{4}-\d\d-\d\d:(codex|gemini)$/);
const maxCursors = 20_000;
const maximumDelayMs = 24 * 60 * 60 * 1000;
const nanosPerMillisecond = 1_000_000n;

const dailyTotals = z.object({
  requests: decimal.optional(),
  inputTokens: decimal.optional(),
  outputTokens: decimal.optional(),
  cacheTokens: decimal.optional(),
  updatedAt: z.iso.datetime(),
});

const hourlyRequests = z.object({
  requests: decimal,
  observedAt: z.iso.datetime(),
});

export const callTelemetryState = z.object({
  version: z.literal(1),
  cursors: z.record(cursorKey, z.object({ at: decimal, count: decimal })),
  totals: z.record(dayKey, dailyTotals),
  firstRequests: z.partialRecord(z.enum(telemetryAgents), z.iso.datetime().nullable()).optional(),
  hourlyRequests: z
    .partialRecord(z.enum(telemetryAgents), z.record(z.iso.datetime(), hourlyRequests))
    .optional(),
});
export type CallTelemetryState = z.infer<typeof callTelemetryState>;

export interface CallTelemetryStore {
  read(): Promise<CallTelemetryState>;
  save(state: CallTelemetryState): Promise<void>;
}

export class AiCallTelemetry {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: CallTelemetryStore,
    private readonly now = () => new Date(),
  ) {}

  ingest(agent: TelemetryAgent, body: unknown, timezone: string, sinceMs: number) {
    const candidates = readTelemetryPoints(agent, body);
    return this.serialize(async () => {
      const now = this.now();
      const earliest = BigInt(now.getTime() - maximumDelayMs) * nanosPerMillisecond;
      const latest = BigInt(now.getTime()) * nanosPerMillisecond;
      const captureStart = BigInt(sinceMs) * nanosPerMillisecond;
      const firstDay = reportWindow(90, timezone, now).firstDay;
      const saved = await this.store.read();
      const cursors = Object.fromEntries(
        Object.entries(saved.cursors).filter(([, point]) => BigInt(point.at) >= earliest),
      );
      const totals = Object.fromEntries(
        Object.entries(saved.totals).filter(([day]) => day.slice(0, 10) >= firstDay),
      );
      const firstRequests = { ...saved.firstRequests };
      // Legacy daily counts have no trustworthy first-use instant.
      if (
        firstRequests[agent] === undefined &&
        Object.entries(saved.totals).some(
          ([key, value]) => key.endsWith(`:${agent}`) && BigInt(value.requests ?? '0') > 0n,
        )
      )
        firstRequests[agent] = null;
      const hourlyCutoff = new Date(
        now.getTime() - usageAlertRetentionDays * 24 * hourMs,
      ).toISOString();
      const hourlyRequests = Object.fromEntries(
        telemetryAgents.map((source) => [
          source,
          Object.fromEntries(
            Object.entries(saved.hourlyRequests?.[source] ?? {}).filter(
              ([windowStart]) => windowStart >= hourlyCutoff,
            ),
          ),
        ]),
      );
      const agentHours = hourlyRequests[agent]!;
      let updated = false;
      let cursorCount = Object.keys(cursors).length;
      for (const point of candidates) {
        if (
          point.observedAt < earliest ||
          point.observedAt <= captureStart ||
          point.observedAt > latest
        )
          continue;
        const prior = cursors[point.key];
        if (
          prior &&
          (point.observedAt <= BigInt(prior.at) ||
            (point.cumulative && point.count < BigInt(prior.count)))
        )
          continue;
        if (!prior && cursorCount >= maxCursors) continue;
        const previous =
          prior && BigInt(prior.at) >= captureStart ? BigInt(prior.count) : undefined;
        const count =
          point.cumulative && previous !== undefined
            ? point.count - previous
            : point.startedAt >= captureStart && point.startedAt >= earliest
              ? point.count
              : undefined;
        cursors[point.key] = { at: point.observedAt.toString(), count: point.count.toString() };
        if (!prior) cursorCount++;
        updated = true;
        if (count === undefined) continue;
        const observedAt = new Date(Number(point.observedAt / nanosPerMillisecond)).toISOString();
        const day = localDay(observedAt, timezone);
        if (point.metric === 'requests' && count > 0n) {
          if (firstRequests[agent] === undefined) firstRequests[agent] = observedAt;
          const start =
            point.cumulative && previous !== undefined && prior
              ? BigInt(prior.at)
              : point.startedAt;
          const windowStart = requestWindowStart(start, point.observedAt);
          if (windowStart) {
            const window = agentHours[windowStart];
            agentHours[windowStart] = {
              requests: (BigInt(window?.requests ?? '0') + count).toString(),
              observedAt: window && window.observedAt > observedAt ? window.observedAt : observedAt,
            };
          }
        }
        const key = `${day}:${agent}`;
        totals[key] = {
          ...totals[key],
          [point.metric]: (BigInt(totals[key]?.[point.metric] ?? '0') + count).toString(),
          updatedAt: now.toISOString(),
        };
      }
      if (updated)
        await this.store.save({ version: 1, cursors, totals, firstRequests, hourlyRequests });
    });
  }

  usageAlerts(days: number, timezone: string): Promise<AiUsageAlert[]> {
    return this.serialize(async () => {
      const { firstDay, lastDay } = reportWindow(days, timezone, this.now());
      const { firstRequests, hourlyRequests } = await this.store.read();
      const inPeriod = (instant: string) => {
        const day = localDay(instant, timezone);
        return day >= firstDay && day <= lastDay;
      };
      const alerts: AiUsageAlert[] = [];
      for (const agent of telemetryAgents) {
        const first = firstRequests?.[agent];
        if (first && inPeriod(first)) alerts.push({ agent, kind: 'first-use', observedAt: first });
        for (const [windowStart, { requests, observedAt }] of Object.entries(
          hourlyRequests?.[agent] ?? {},
        )) {
          if (BigInt(requests) < hourlyRequestThreshold || !inPeriod(observedAt)) continue;
          alerts.push({
            agent,
            kind: 'hourly-threshold',
            observedAt,
            windowStart,
            windowEnd: new Date(Date.parse(windowStart) + hourMs).toISOString(),
            requests,
            threshold: hourlyRequestThreshold,
          });
        }
      }
      return alerts.sort((a, b) => b.observedAt.localeCompare(a.observedAt));
    });
  }

  usage(days: number, timezone: string): Promise<StoredUsageRecord[]> {
    return this.serialize(async () => {
      const { firstDay, lastDay } = reportWindow(days, timezone, this.now());
      const { totals } = await this.store.read();
      return Object.entries(totals).flatMap(([key, total]) => {
        const [day, name] = key.split(':');
        const agent = telemetryAgents.find((value) => value === name);
        if (!agent || day < firstDay || day > lastDay) return [];
        const { service, source, definition } = telemetrySources[agent];
        return [
          {
            id: `wid-telemetry:${key}`,
            day,
            service,
            source,
            definition,
            requests: total.requests ?? null,
            recordedAt: total.updatedAt,
            inputTokens: total.inputTokens ?? null,
            outputTokens: total.outputTokens ?? null,
            cacheTokens: total.cacheTokens ?? null,
            costMinor: null,
            currency: null,
          },
        ];
      });
    });
  }

  // The last value of each counter stays for a day. Without it, the next report of an agent would
  // bring the deleted counts back.
  purge(): Promise<number> {
    return this.serialize(async () => {
      const { cursors, totals, firstRequests } = await this.store.read();
      const counted = telemetryAgents.filter(
        (agent) =>
          firstRequests?.[agent] !== undefined ||
          Object.keys(totals).some((key) => key.endsWith(`:${agent}`)),
      );
      await this.store.save({
        version: 1,
        cursors,
        totals: {},
        // Their first request is over, so the next one must not look like it.
        firstRequests: Object.fromEntries(counted.map((agent) => [agent, null])),
      });
      return Object.keys(totals).length;
    });
  }

  private serialize<T>(action: () => Promise<T>) {
    const pending = this.queue.then(action);
    this.queue = pending.catch(() => {});
    return pending;
  }
}
