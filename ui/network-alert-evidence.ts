import type { AiUsageAlert } from '../src/domain/ai-usage-alert';
import { telemetrySources } from '../src/domain/ai-telemetry-sources';
import {
  describeAlertMatch,
  describeRedactedMatch,
  promptProtectionAgentLabels,
} from '../src/domain/content-alert';
import type { ContentAlert } from '../src/domain/content-alert';
import type { NetworkFinding } from '../src/domain/network-risk';
import { networkFindingCopy } from './network-finding-copy';
import { observationTime } from './NetworkSnapshots';

const numberFormat = new Intl.NumberFormat('en');
const priorities = { Critical: 5, High: 4, Medium: 3, Low: 2, Info: 1 };

export interface AlertEvidence {
  key: string;
  observedAt: string;
  agent: string;
  agentId?: string;
  kind: 'Content' | 'Usage' | 'Connection';
  severity: keyof typeof priorities;
  title: string;
  reason: string;
  source: string;
  nextStep: string;
  preview?: string;
}

interface AlertGroup extends AlertEvidence {
  occurrences: number;
}

export function groupNetworkAlerts(
  {
    contentAlerts = [],
    connectionNotices = [],
    usageAlerts = [],
  }: {
    contentAlerts?: readonly ContentAlert[];
    connectionNotices?: readonly NetworkFinding[];
    usageAlerts?: readonly AiUsageAlert[];
  },
  timezone: string,
): AlertGroup[] {
  const groups = new Map<string, AlertGroup>();
  for (const row of [
    ...contentAlerts.flatMap(contentEvidence),
    ...connectionNotices.filter(({ status }) => status === 'open').map(connectionEvidence),
    ...usageAlerts.map((alert) => usageEvidence(alert, timezone)),
  ]) {
    const prior = groups.get(row.key);
    const latest = !prior || prior.observedAt < row.observedAt ? row : prior;
    groups.set(row.key, { ...latest, occurrences: (prior?.occurrences ?? 0) + 1 });
  }
  return [...groups.values()].sort(
    (a, b) =>
      priorities[b.severity] - priorities[a.severity] ||
      b.observedAt.localeCompare(a.observedAt) ||
      a.key.localeCompare(b.key),
  );
}

function contentEvidence(alert: ContentAlert): AlertEvidence[] {
  return alert.matches.flatMap((match) => {
    const details = describeAlertMatch(match);
    if (!details) return [];
    const ownCpf = details.category === 'cpf' && details.cpfContext === 'self';
    return [
      {
        key: `content:${alert.agent}:${match.ruleId}:${alert.outcome}:${details.cpfContext ?? ''}`,
        agent: promptProtectionAgentLabels[alert.agent],
        agentId: alert.agent,
        observedAt: alert.observedAt,
        kind: 'Content',
        severity: details.severity,
        title: ownCpf ? 'Possible disclosure of your CPF' : details.label,
        reason: `${details.trigger} ${
          alert.outcome === 'blocked'
            ? 'WID requested a block before sending.'
            : 'WID flagged it before sending.'
        }`,
        source: 'Local prompt protection hook',
        nextStep: details.review,
        preview: describeRedactedMatch(details),
      },
    ];
  });
}

function connectionEvidence(finding: NetworkFinding): AlertEvidence {
  const copy = networkFindingCopy[finding.ruleId];
  const name = finding.service ?? finding.application;
  const evidence =
    finding.outboundBytes !== undefined && finding.outboundThresholdBytes !== undefined
      ? `${numberFormat.format(BigInt(finding.outboundBytes))} bytes measured against a ${numberFormat.format(BigInt(finding.outboundThresholdBytes))} byte limit.`
      : finding.newDestinationCount
        ? `${numberFormat.format(finding.newDestinationCount)} new public ${finding.newDestinationCount === 1 ? 'address' : 'addresses'} since this notice opened.`
        : '';
  return {
    key: `connection:${finding.application}:${finding.ruleId}`,
    agent: name,
    observedAt: finding.observedAt,
    kind: 'Connection',
    severity: finding.severity === 'medium' ? 'Medium' : 'Low',
    title: copy.label,
    reason: evidence ? `${copy.description} ${evidence}` : copy.description,
    source: finding.source === 'windows-etw' ? 'Windows ETW' : 'Windows socket snapshot',
    nextStep: copy.review,
  };
}

function usageEvidence(alert: AiUsageAlert, timezone: string): AlertEvidence {
  const source = telemetrySources[alert.agent];
  const threshold = alert.kind === 'hourly-threshold' ? alert : undefined;
  return {
    key: threshold ? `usage:${alert.agent}:${threshold.windowStart}` : `first-use:${alert.agent}`,
    agent: source.service,
    agentId: source.application,
    observedAt: alert.observedAt,
    kind: 'Usage',
    severity: threshold ? 'Medium' : 'Info',
    title: threshold ? 'Hourly usage threshold reached' : 'First measured use',
    reason: threshold
      ? `At least ${numberFormat.format(BigInt(threshold.requests))} ${source.requestLabel.plural} in one hour. The alert threshold is ${numberFormat.format(threshold.threshold)}.`
      : `WID recorded its first positive ${source.requestLabel.singular} count for this agent.`,
    source: threshold
      ? `${source.source} · ${observationTime(threshold.windowStart, timezone)} – ${observationTime(threshold.windowEnd, timezone)}`
      : source.source,
    nextStep: threshold
      ? 'Check whether the activity matches the work you expected during this hour.'
      : 'Open the agent’s usage records to see what its counter measures.',
  };
}
