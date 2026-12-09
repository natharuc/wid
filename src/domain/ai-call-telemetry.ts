import { createHash } from 'node:crypto';
import { z } from 'zod';

export const telemetryAgents = ['codex', 'gemini'] as const;
export type TelemetryAgent = (typeof telemetryAgents)[number];

export const telemetrySources = {
  codex: {
    application: 'codex',
    service: 'Codex',
    source: 'Codex local telemetry',
    definition: 'HTTP API attempts and WebSocket requests reported by Codex',
  },
  gemini: {
    application: 'gemini-cli',
    service: 'Gemini CLI',
    source: 'Gemini CLI local telemetry',
    definition: 'Generation requests reported by Gemini CLI',
  },
} as const;

const unsignedInteger = z
  .union([z.string().regex(/^\d{1,20}$/), z.number().int().nonnegative()])
  .transform((value) => BigInt(value));
const attribute = z.object({ key: z.string(), value: z.record(z.string(), z.unknown()) });
const attributes = z.array(attribute).max(100).default([]);
const point = z.object({
  startTimeUnixNano: unsignedInteger,
  timeUnixNano: unsignedInteger,
  asInt: unsignedInteger.optional(),
  asDouble: unsignedInteger.optional(),
  count: unsignedInteger.optional(),
  attributes,
  flags: z.number().int().optional(),
});
const aggregation = z.object({
  aggregationTemporality: z.union([
    z.literal(1),
    z.literal(2),
    z.literal('AGGREGATION_TEMPORALITY_DELTA'),
    z.literal('AGGREGATION_TEMPORALITY_CUMULATIVE'),
  ]),
  dataPoints: z.array(z.unknown()).max(512),
});
const metricsRequest = z.object({
  resourceMetrics: z
    .array(
      z.object({
        resource: z.object({ attributes }).optional(),
        scopeMetrics: z
          .array(
            z.object({
              scope: z.object({ name: z.string() }).optional(),
              metrics: z.array(z.unknown()).max(256),
            }),
          )
          .max(32),
      }),
    )
    .max(16),
});
const metricName = z.object({ name: z.string() });
const histogram = z.object({ histogram: aggregation });
const counter = z.object({ sum: aggregation.extend({ isMonotonic: z.literal(true) }) });

export interface RequestCounterPoint {
  key: string;
  observedAt: bigint;
  startedAt: bigint;
  count: bigint;
  cumulative: boolean;
}

function orderedAttributes(input: z.infer<typeof attributes>) {
  return [...input].sort((left, right) => left.key.localeCompare(right.key));
}

function requestAggregation(agent: TelemetryAgent, name: string, metric: unknown, scope?: string) {
  if (agent === 'gemini' && name === 'gen_ai.client.operation.duration')
    return histogram.safeParse(metric).data?.histogram;
  if (
    agent === 'codex' &&
    scope === 'codex' &&
    (name === 'codex.api_request' || name === 'codex.websocket.request')
  )
    return counter.safeParse(metric).data?.sum;
  return undefined;
}

export function readRequestCounterPoints(agent: TelemetryAgent, body: unknown) {
  const { resourceMetrics } = metricsRequest.parse(body);
  const points: RequestCounterPoint[] = [];
  for (const { resource, scopeMetrics } of resourceMetrics) {
    for (const { scope, metrics } of scopeMetrics) {
      for (const metric of metrics) {
        const name = metricName.safeParse(metric).data?.name;
        if (!name) continue;
        const series = requestAggregation(agent, name, metric, scope?.name);
        if (!series) continue;
        const cumulative =
          series.aggregationTemporality === 2 ||
          series.aggregationTemporality === 'AGGREGATION_TEMPORALITY_CUMULATIVE';
        for (const item of series.dataPoints) {
          const sample = point.safeParse(item).data;
          if (!sample || sample.flags === 1) continue;
          const { startTimeUnixNano: startedAt, timeUnixNano: observedAt } = sample;
          const count = agent === 'gemini' ? sample.count : (sample.asInt ?? sample.asDouble);
          if (count === undefined || startedAt >= observedAt || startedAt === 0n) continue;
          const identity = [
            agent,
            name,
            orderedAttributes(resource?.attributes ?? []),
            orderedAttributes(sample.attributes),
            startedAt.toString(),
          ];
          const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
          points.push({ key, observedAt, startedAt, count, cumulative });
        }
      }
    }
  }
  return points.sort((left, right) =>
    left.observedAt < right.observedAt ? -1 : Number(left.observedAt > right.observedAt),
  );
}
