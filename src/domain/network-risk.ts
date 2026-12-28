import { isIP } from 'node:net';
import { z } from 'zod';
import { aiRuleSchema } from './ai-usage.js';
import { networkApplicationNameSchema } from './network-snapshot.js';
import { destinationKind } from './network-summary.js';
import { contentAlertSchema, maximumContentAlerts } from './content-alert.js';

const unsigned64Max = (1n << 64n) - 1n;
const byteCount = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/, 'Use a decimal byte count.')
  .refine(
    (count) => count.length <= 20 && /^\d+$/.test(count) && BigInt(count) <= unsigned64Max,
    'Byte count exceeds 64 bits.',
  );

const decision = z.enum(['allow', 'review', 'deny']);
const riskStatus = z.enum(['open', 'acknowledged', 'dismissed', 'resolved', 'false_positive']);
const serviceName = aiRuleSchema.shape.service;
const approvalRuleSchema = z.discriminatedUnion('subject', [
  z
    .object({ subject: z.literal('application'), name: networkApplicationNameSchema, decision })
    .strict(),
  z
    .object({
      subject: z.literal('service'),
      name: serviceName.transform((name) => name.toLowerCase()),
      decision,
    })
    .strict(),
]);

function normalizeRuleName(subject: 'application' | 'service', name: string) {
  const normalized = name.trim().toLowerCase();
  return subject === 'application' ? normalized.replace(/\.exe$/, '').trimEnd() : normalized;
}

export const networkRiskPolicySchema = z
  .object({
    revision: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
    cooldownMinutes: z.number().int().min(1).max(1440),
    outboundThresholdBytes: byteCount.nullable().default(null),
    rules: z
      .array(approvalRuleSchema)
      .max(96)
      .refine(
        (rules) =>
          new Set(rules.map(({ subject, name }) => `${subject}:${name}`)).size === rules.length,
        'Each application or service can have one approval rule.',
      ),
  })
  .strict();

export type NetworkRiskPolicy = z.infer<typeof networkRiskPolicySchema>;
export type NetworkApprovalDecision = z.infer<typeof decision>;

export function approvalDecision(
  policy: NetworkRiskPolicy,
  application: string,
  service: string | null,
) {
  const name = normalizeRuleName('application', application);
  const serviceName = service === null ? null : normalizeRuleName('service', service);
  return (
    policy.rules.find((rule) => rule.subject === 'application' && rule.name === name)?.decision ??
    policy.rules.find((rule) => rule.subject === 'service' && rule.name === serviceName)
      ?.decision ??
    'review'
  );
}

export const reviewedRiskSchema = z.object({ status: riskStatus }).strict();
export const maximumRiskFindings = 256;
export const maximumReviewEvents = 24;
export const maximumSeenDestinations = 2000;
export const maximumProcessedSnapshots = 240;

const riskFindingSchema = z
  .object({
    id: z.uuid(),
    ruleId: z.enum([
      'policy-deny',
      'approval-review',
      'new-public-destination',
      'outbound-threshold',
    ]),
    ruleVersion: z.literal(1),
    policyRevision: z.number().int().nonnegative(),
    application: networkApplicationNameSchema,
    service: serviceName.nullable(),
    decision,
    severity: z.enum(['low', 'medium']),
    confidence: z.enum(['low', 'medium', 'high']),
    status: riskStatus,
    observedAt: z.iso.datetime(),
    recordedAt: z.iso.datetime(),
    snapshotId: z.uuid(),
    source: z.enum(['windows-socket-snapshot', 'windows-etw']),
    reason: z.string().min(1).max(240),
    coverage: z
      .object({ truncated: z.boolean(), attributionSkipped: z.number().int().nonnegative() })
      .strict(),
    newDestinationCount: z.number().int().positive().optional(),
    outboundBytes: byteCount.optional(),
    outboundThresholdBytes: byteCount.optional(),
    events: z
      .array(z.object({ status: riskStatus, recordedAt: z.iso.datetime() }).strict())
      .max(maximumReviewEvents),
  })
  .strict();

export type NetworkFinding = z.infer<typeof riskFindingSchema>;

export const networkRiskStateSchema = z
  .object({
    version: z.literal(1),
    destinationKey: z.string().regex(/^[a-f0-9]{64}$/),
    policy: networkRiskPolicySchema,
    findings: z.array(riskFindingSchema).max(maximumRiskFindings),
    contentAlerts: z.array(contentAlertSchema).max(maximumContentAlerts).default([]),
    seenDestinations: z
      .array(
        z
          .object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), seenAt: z.iso.datetime() })
          .strict(),
      )
      .max(maximumSeenDestinations),
    processedSnapshots: z.array(z.uuid()).max(maximumProcessedSnapshots),
  })
  .strict();

export type NetworkRiskState = z.infer<typeof networkRiskStateSchema>;

export const measuredOutboundSchema = z
  .object({
    source: z.literal('windows-etw'),
    applications: z
      .array(z.object({ application: networkApplicationNameSchema, bytes: byteCount }).strict())
      .max(24)
      .refine((rows) => new Set(rows.map((row) => row.application)).size === rows.length),
  })
  .strict();

export type MeasuredOutbound = z.infer<typeof measuredOutboundSchema>;

type RiskCandidate = Pick<NetworkFinding, 'ruleId' | 'severity' | 'confidence' | 'reason'> &
  Partial<Pick<NetworkFinding, 'newDestinationCount' | 'outboundBytes' | 'outboundThresholdBytes'>>;

export function evaluateNetworkRisk(evidence: {
  decision: NetworkApprovalDecision;
  service: string | null;
  newDestinationCount: number;
  outboundBytes?: string;
  outboundThresholdBytes: string | null;
}): RiskCandidate[] {
  const candidates: RiskCandidate[] = [];
  if (evidence.decision === 'deny') {
    candidates.push({
      ruleId: 'policy-deny',
      severity: 'medium',
      confidence: 'medium',
      reason:
        'A socket was observed for an application or service marked Deny. Review the local approval rule.',
    });
  }
  if (evidence.decision === 'review' && evidence.service) {
    candidates.push({
      ruleId: 'approval-review',
      severity: 'low',
      confidence: 'low',
      reason:
        'A socket was observed for a process whose name matches an AI catalog entry. Review its approval status.',
    });
  }
  if (evidence.decision !== 'allow' && evidence.newDestinationCount > 0) {
    candidates.push({
      ruleId: 'new-public-destination',
      severity: 'low',
      confidence: 'medium',
      newDestinationCount: evidence.newDestinationCount,
      reason:
        'This application had TCP destinations first seen in the retained history. Review the source snapshot for context.',
    });
  }
  if (
    evidence.outboundBytes !== undefined &&
    evidence.outboundThresholdBytes !== null &&
    BigInt(evidence.outboundBytes) > BigInt(evidence.outboundThresholdBytes)
  ) {
    candidates.push({
      ruleId: 'outbound-threshold',
      severity: 'medium',
      confidence: 'medium',
      outboundBytes: evidence.outboundBytes,
      outboundThresholdBytes: evidence.outboundThresholdBytes,
      reason:
        'Observed outbound bytes exceeded the local threshold for this sample. Review the contributing application.',
    });
  }
  return candidates;
}

export function canonicalPublicDestination(address: string): string | null {
  const literal = address.split('%')[0];
  const version = isIP(literal);
  if (version === 0 || destinationKind(literal) !== 'public') return null;
  if (version === 4) return literal;
  const canonical = new URL(`http://[${literal}]`).hostname.slice(1, -1);
  if (canonical.startsWith('::ffff:')) {
    const [high, low] = canonical
      .slice(7)
      .split(':')
      .map((part) => Number.parseInt(part, 16));
    return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
  }
  return canonical;
}
