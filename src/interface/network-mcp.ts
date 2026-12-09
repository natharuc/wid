import { join } from 'node:path';
import { z } from 'zod';
import { reportWindow, type AiReports } from '../application/ai-reports.js';
import { classifyApplication } from '../domain/ai-app-catalog.js';
import type { NetworkFinding } from '../domain/network-risk.js';
import type { NetworkSnapshot } from '../domain/network-snapshot.js';
import { localDay } from '../domain/time.js';
import {
  optionalRegularFile,
  type PrivateNetworkDirectory,
} from '../infrastructure/private-network-directory.js';
import { agentIds, atomicWrite, type AgentId } from '../infrastructure/settings.js';

const sharingSchema = z
  .object({
    version: z.literal(1),
    agents: z.array(z.enum(agentIds)).max(agentIds.length),
  })
  .strict();

const sharingChangeSchema = z
  .object({
    agent: z.enum(agentIds),
    enabled: z.boolean(),
    consent: z.literal(true).optional(),
  })
  .strict()
  .refine(({ enabled, consent }) => !enabled || consent === true, {
    message: 'Explicit consent is required to share aggregate network reports with an agent.',
  });

export class NetworkMcpAccess {
  private pendingChange: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly directory: Pick<PrivateNetworkDirectory, 'path' | 'exists' | 'verify'>,
  ) {}

  async read(): Promise<z.infer<typeof sharingSchema>> {
    if (!(await this.directory.exists())) return { version: 1, agents: [] };
    await this.directory.verify();
    const content = await optionalRegularFile(this.filename, 4096);
    return content === undefined
      ? { version: 1, agents: [] }
      : sharingSchema.parse(JSON.parse(content));
  }

  async grants(agent: AgentId) {
    return (await this.read()).agents.includes(agent);
  }

  set(input: unknown) {
    const change = sharingChangeSchema.parse(input);
    const update = this.pendingChange.then(async () => {
      const current = await this.read();
      if (current.agents.includes(change.agent) === change.enabled) return current;
      await this.directory.verify();
      const agents = change.enabled
        ? [...current.agents, change.agent]
        : current.agents.filter((agent) => agent !== change.agent);
      const next = sharingSchema.parse({ version: 1, agents });
      await atomicWrite(this.filename, JSON.stringify(next));
      return next;
    });
    this.pendingChange = update.catch(() => {});
    return update;
  }

  private get filename() {
    return join(this.directory.path, 'mcp-access.json');
  }
}

export const networkMcpDays = z.union([z.literal(1), z.literal(7), z.literal(30)]);
export const networkMcpKind = z.enum(['network', 'ai', 'security']);
export type NetworkMcpKind = z.infer<typeof networkMcpKind>;
export type NetworkMcpDays = z.infer<typeof networkMcpDays>;

export interface NetworkMcpGateway {
  report(kind: NetworkMcpKind, days: NetworkMcpDays): Promise<unknown>;
}

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const scope = {
  days: networkMcpDays,
  coverage: z.enum(['partial', 'unknown']),
  snapshots: count,
  truncatedSnapshots: count,
  attributionSkipped: count,
};

// Parse again at the transport boundary before writing any response to an agent.
export const networkMcpReportSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('network'),
      ...scope,
      tcpObservations: count,
      udpObservations: count,
      uploadedBytes: z.null(),
      downloadedBytes: z.null(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ai'),
      ...scope,
      identifiedObservations: count,
      unclassifiedObservations: count,
      identifiedServiceCount: count,
      requests: z.null(),
      inputTokens: z.null(),
      outputTokens: z.null(),
      cacheTokens: z.null(),
      cost: z.null(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('security'),
      ...scope,
      findings: count.nullable(),
      openFindings: count.nullable(),
      confirmedExposures: z.null(),
    })
    .strict(),
]);

export async function networkMcpAggregate(
  kind: NetworkMcpKind,
  days: NetworkMcpDays,
  input: {
    snapshots: NetworkSnapshot[];
    timezone: string;
    ai?: Pick<AiReports, 'classificationRules'>;
    findings?: NetworkFinding[];
  },
) {
  const { firstDay, lastDay } = reportWindow(days, input.timezone);
  const inWindow = (timestamp: string) => {
    const day = localDay(timestamp, input.timezone);
    return day >= firstDay && day <= lastDay;
  };
  const samples = input.snapshots.filter(({ observedAt }) => inWindow(observedAt));
  const coverage = {
    days,
    coverage: samples.length ? 'partial' : 'unknown',
    snapshots: samples.length,
    truncatedSnapshots: samples.filter(({ truncated }) => truncated).length,
    attributionSkipped: samples.reduce(
      (total, { attributionSkipped }) => total + attributionSkipped,
      0,
    ),
  };

  if (kind === 'security') {
    const findings = input.findings?.filter(({ observedAt }) => inWindow(observedAt));
    return networkMcpReportSchema.parse({
      kind,
      ...coverage,
      findings: findings?.length ?? null,
      openFindings: findings?.filter(({ status }) => status === 'open').length ?? null,
      confirmedExposures: null,
    });
  }
  const rows = samples.flatMap((sample) => sample.rows);
  if (kind === 'network') {
    const tcpObservations = rows.filter(({ protocol }) => protocol === 'tcp').length;
    return networkMcpReportSchema.parse({
      kind,
      ...coverage,
      tcpObservations,
      udpObservations: rows.length - tcpObservations,
      uploadedBytes: null,
      downloadedBytes: null,
    });
  }

  const rules = await input.ai?.classificationRules();
  const services = new Set<string>();
  let identifiedObservations = 0;
  for (const { application } of rows) {
    const classification = classifyApplication(application, rules);
    if (!classification) continue;
    services.add(classification.ruleId);
    identifiedObservations++;
  }
  return networkMcpReportSchema.parse({
    kind,
    ...coverage,
    identifiedObservations,
    unclassifiedObservations: rows.length - identifiedObservations,
    identifiedServiceCount: services.size,
    requests: null,
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    cost: null,
  });
}
