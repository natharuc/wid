import { bundledAiRules, classifyApplication } from './ai-app-catalog.js';
import { telemetryAgents, telemetrySources } from './ai-telemetry-sources.js';
import type { AiCatalogRule, StoredUsageRecord } from './ai-usage.js';
import type { NetworkFinding } from './network-risk.js';
import type { NetworkSnapshot } from './network-snapshot.js';

interface CallAgentIdentity {
  id: string;
  label: string;
}

export type CallCollectionState =
  'unsupported' | 'awaiting' | 'unconfigured' | 'paused' | 'outside-window';

interface CallCollectionStatus {
  capturingApplications: readonly string[];
  configuredApplications: readonly string[];
  previousUsage: readonly StoredUsageRecord[];
}

export interface CallAgentSummary extends CallAgentIdentity {
  requests: string | null;
  reportingSources: number;
  measurement?: { source: string; definition: string; days: number };
  requestBasis: 'automatic' | 'reported' | 'ambiguous' | 'none';
  openRisks: number;
  contentAlertCount?: number;
  socketObservations: number;
  callCollection: CallCollectionState;
}

export interface CallAgentDashboard {
  agent: CallAgentSummary;
  findings: NetworkFinding[];
  usage: StoredUsageRecord[];
}

const clientIdentities: Readonly<Record<string, CallAgentIdentity>> = {
  codex: { id: 'codex', label: 'Codex' },
  'gemini-cli': { id: 'gemini-cli', label: 'Gemini CLI' },
  'github-copilot': { id: 'github-copilot', label: 'GitHub Copilot CLI' },
  claude: { id: 'claude', label: 'Claude Code' },
  cursor: { id: 'cursor', label: 'Cursor' },
  opencode: { id: 'opencode', label: 'OpenCode' },
};

function serviceKey(service: string) {
  return service.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function applicationIdentity(application: string, rules: readonly AiCatalogRule[]) {
  const name = application.toLowerCase().replace(/\.exe$/, '');
  if (name === 'opencode-cli') return clientIdentities.opencode;
  if (Object.hasOwn(clientIdentities, name)) return clientIdentities[name];
  const classification = classifyApplication(application, rules);
  if (classification) {
    return { id: `application:${classification.ruleId}`, label: classification.service };
  }
}

const clientsByService = new Map(
  Object.values(clientIdentities).map((client) => [serviceKey(client.label), client]),
);

function reportIdentity(service: string): CallAgentIdentity {
  const key = serviceKey(service);
  return clientsByService.get(key) ?? { id: `reported:${key}`, label: service };
}

function callCollectionState(
  identity: CallAgentIdentity,
  status?: CallCollectionStatus,
): CallCollectionState {
  const source = telemetryAgents
    .map((agent) => telemetrySources[agent])
    .find(({ application }) => application === identity.id);
  if (!source) return 'unsupported';
  if (!status) return 'unconfigured';
  if (!status.capturingApplications.includes(source.application)) return 'paused';
  if (!status.configuredApplications.includes(source.application)) return 'unconfigured';
  return status.previousUsage.some(
    ({ requests, service }) => requests !== null && service === source.service,
  )
    ? 'outside-window'
    : 'awaiting';
}

interface CallAgentEvidence {
  identity: CallAgentIdentity;
  automaticUsage: StoredUsageRecord[];
  reportedUsage: StoredUsageRecord[];
  findings: NetworkFinding[];
  socketObservations: number;
}

function summarizeRequests({
  automaticUsage,
  reportedUsage,
}: CallAgentEvidence): Pick<
  CallAgentSummary,
  'requests' | 'reportingSources' | 'requestBasis' | 'measurement'
> {
  const hasAutomaticRequests = automaticUsage.some(({ requests }) => requests !== null);
  const records = hasAutomaticRequests ? automaticUsage : reportedUsage;
  const sources = new Set<string>();
  const definitions = new Set<string>();
  const dailyTotals = new Map<string, bigint>();
  let overlappingDays = false;
  for (const { requests, source, definition, day } of records) {
    if (requests === null) continue;
    sources.add(source);
    definitions.add(definition);
    // Two imported rows for the same day may be overlapping reporting scopes.
    if (!hasAutomaticRequests && dailyTotals.has(day)) overlappingDays = true;
    dailyTotals.set(day, (dailyTotals.get(day) ?? 0n) + BigInt(requests));
  }
  if (!sources.size) return { requests: null, reportingSources: 0, requestBasis: 'none' };
  if (sources.size > 1 || definitions.size > 1 || overlappingDays) {
    return { requests: null, reportingSources: sources.size, requestBasis: 'ambiguous' };
  }
  return {
    requests: [...dailyTotals.values()].reduce((total, count) => total + count, 0n).toString(),
    reportingSources: sources.size,
    requestBasis: hasAutomaticRequests ? 'automatic' : 'reported',
    measurement: {
      source: [...sources][0]!,
      definition: [...definitions][0]!,
      days: dailyTotals.size,
    },
  };
}

export function buildAiCallDashboards({
  applications,
  snapshots,
  findings,
  reportedUsage,
  automaticUsage,
  rules = bundledAiRules,
  callCollection,
}: {
  applications: readonly string[];
  snapshots: readonly NetworkSnapshot[];
  findings: readonly NetworkFinding[];
  reportedUsage: readonly StoredUsageRecord[];
  automaticUsage: readonly StoredUsageRecord[];
  rules?: readonly AiCatalogRule[];
  callCollection?: CallCollectionStatus;
}): CallAgentDashboard[] {
  const agents = new Map<string, CallAgentEvidence>();
  function forIdentity(identity: CallAgentIdentity) {
    const existing = agents.get(identity.id);
    if (existing) return existing;
    const entry: CallAgentEvidence = {
      identity,
      automaticUsage: [],
      reportedUsage: [],
      findings: [],
      socketObservations: 0,
    };
    agents.set(identity.id, entry);
    return entry;
  }

  const identitiesByApplication = new Map<string, CallAgentIdentity | undefined>();
  function forApplication(application: string) {
    if (!identitiesByApplication.has(application)) {
      identitiesByApplication.set(application, applicationIdentity(application, rules));
    }
    const identity = identitiesByApplication.get(application);
    return identity ? forIdentity(identity) : undefined;
  }

  for (const application of applications) forApplication(application);
  for (const snapshot of snapshots) {
    for (const { application } of snapshot.rows) {
      const entry = forApplication(application);
      if (entry) entry.socketObservations++;
    }
  }
  for (const finding of findings) forApplication(finding.application)?.findings.push(finding);
  for (const record of reportedUsage)
    forIdentity(reportIdentity(record.service)).reportedUsage.push(record);
  for (const record of automaticUsage)
    forIdentity(reportIdentity(record.service)).automaticUsage.push(record);

  return [...agents.values()]
    .map((entry) => ({
      agent: {
        ...entry.identity,
        ...summarizeRequests(entry),
        openRisks: entry.findings.filter(({ status }) => status === 'open').length,
        socketObservations: entry.socketObservations,
        callCollection: callCollectionState(entry.identity, callCollection),
      },
      findings: [...entry.findings].sort((a, b) => b.observedAt.localeCompare(a.observedAt)),
      usage: [...entry.automaticUsage, ...entry.reportedUsage].sort((a, b) =>
        b.day.localeCompare(a.day),
      ),
    }))
    .sort(
      (a, b) => a.agent.label.localeCompare(b.agent.label) || a.agent.id.localeCompare(b.agent.id),
    );
}
