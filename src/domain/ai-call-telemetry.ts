import { createHash } from 'node:crypto';
import { z } from 'zod';

export const telemetryAgents = ['codex', 'gemini'] as const;
export type TelemetryAgent = (typeof telemetryAgents)[number];

export const telemetrySources = {
  codex: {
    application: 'codex',
    service: 'Codex',
    source: 'Codex local telemetry',
    definition: 'HTTP API attempts, WebSocket requests and per-turn token usage reported by Codex',
  },
  gemini: {
    application: 'gemini-cli',
    service: 'Gemini CLI',
    source: 'Gemini CLI local telemetry',
    definition: 'Generation requests and token usage reported by Gemini CLI',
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
  sum: unsignedInteger.optional(),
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

export type TelemetryMetric = 'requests' | 'inputTokens' | 'outputTokens' | 'cacheTokens';

interface TelemetryPoint {
  key: string;
  metric: TelemetryMetric;
  observedAt: bigint;
  startedAt: bigint;
  count: bigint;
  cumulative: boolean;
}

function orderedAttributes(input: z.infer<typeof attributes>) {
  return [...input].sort((left, right) => left.key.localeCompare(right.key));
}

function usageSeries(agent: TelemetryAgent, name: string, metric: unknown, scope?: string) {
  if (agent === 'codex') {
    if (scope !== 'codex') return undefined;
    if (name === 'codex.api_request' || name === 'codex.websocket.request')
      return { aggregation: counter.safeParse(metric).data?.sum, reading: 'requests' } as const;
    if (name === 'codex.turn.token_usage')
      return {
        aggregation: histogram.safeParse(metric).data?.histogram,
        reading: 'codexTokens',
      } as const;
  }
  if (agent === 'gemini') {
    if (name === 'gen_ai.client.operation.duration')
      return {
        aggregation: histogram.safeParse(metric).data?.histogram,
        reading: 'generationRequests',
      } as const;
    if (name === 'gemini_cli.token.usage')
      return { aggregation: counter.safeParse(metric).data?.sum, reading: 'geminiTokens' } as const;
  }
}

function readPointValue(
  sample: z.infer<typeof point>,
  reading: NonNullable<ReturnType<typeof usageSeries>>['reading'],
): { metric: TelemetryMetric; count: bigint | undefined } | undefined {
  const counterValue = sample.asInt ?? sample.asDouble;
  if (reading === 'requests') return { metric: 'requests', count: counterValue };
  if (reading === 'generationRequests') return { metric: 'requests', count: sample.count };

  const codex = reading === 'codexTokens';
  const key = codex ? 'token_type' : 'type';
  const tokenType = sample.attributes.find((attribute) => attribute.key === key)?.value.stringValue;
  const count = codex ? sample.sum : counterValue;
  if (tokenType === 'input') return { metric: 'inputTokens', count };
  if (tokenType === 'output') return { metric: 'outputTokens', count };
  if (tokenType === (codex ? 'cached_input' : 'cache')) return { metric: 'cacheTokens', count };
}

export function readTelemetryPoints(agent: TelemetryAgent, body: unknown) {
  const { resourceMetrics } = metricsRequest.parse(body);
  const points: TelemetryPoint[] = [];
  for (const { resource, scopeMetrics } of resourceMetrics) {
    for (const { scope, metrics } of scopeMetrics) {
      for (const metric of metrics) {
        const name = metricName.safeParse(metric).data?.name;
        if (!name) continue;
        const series = usageSeries(agent, name, metric, scope?.name);
        if (!series?.aggregation) continue;
        const cumulative =
          series.aggregation.aggregationTemporality === 2 ||
          series.aggregation.aggregationTemporality === 'AGGREGATION_TEMPORALITY_CUMULATIVE';
        for (const item of series.aggregation.dataPoints) {
          const sample = point.safeParse(item).data;
          if (!sample || sample.flags === 1) continue;
          const { startTimeUnixNano: startedAt, timeUnixNano: observedAt } = sample;
          const measured = readPointValue(sample, series.reading);
          if (measured?.count === undefined || startedAt >= observedAt || startedAt === 0n)
            continue;
          const identity = [
            agent,
            name,
            orderedAttributes(resource?.attributes ?? []),
            orderedAttributes(sample.attributes),
            startedAt.toString(),
          ];
          const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
          points.push({
            key,
            metric: measured.metric,
            observedAt,
            startedAt,
            count: measured.count,
            cumulative,
          });
        }
      }
    }
  }
  return points.sort((left, right) =>
    left.observedAt < right.observedAt ? -1 : Number(left.observedAt > right.observedAt),
  );
}
