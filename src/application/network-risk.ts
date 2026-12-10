import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { classifyApplication } from '../domain/ai-app-catalog.js';
import {
  approvalDecision,
  canonicalPublicDestination,
  evaluateNetworkRisk,
  maximumProcessedSnapshots,
  maximumReviewEvents,
  maximumRiskFindings,
  maximumSeenDestinations,
  measuredOutboundSchema,
  networkRiskPolicySchema,
  reviewedRiskSchema,
  type MeasuredOutbound,
  type NetworkFinding,
  type NetworkRiskState,
} from '../domain/network-risk.js';
import type { NetworkSnapshot } from '../domain/network-snapshot.js';
import { contentAlertEvidence, maximumContentAlerts } from '../domain/content-alert.js';

export interface NetworkRiskStore {
  read(): Promise<NetworkRiskState | undefined>;
  save(state: NetworkRiskState): Promise<void>;
}

export class NetworkRiskError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
  }
}

const millisecondsPerDay = 86_400_000;
const findingRetentionDays = 90;
const destinationRetentionDays = 7;
const bundledAiService = (application: string) => classifyApplication(application)?.service ?? null;

function initialRiskState(): NetworkRiskState {
  return {
    version: 1,
    destinationKey: randomBytes(32).toString('hex'),
    policy: { revision: 0, cooldownMinutes: 60, outboundThresholdBytes: null, rules: [] },
    findings: [],
    contentAlerts: [],
    seenDestinations: [],
    processedSnapshots: [],
  };
}

function retainedFindings(findings: NetworkFinding[], now: number) {
  const cutoff = now - findingRetentionDays * millisecondsPerDay;
  return findings.filter(({ recordedAt }) => Date.parse(recordedAt) >= cutoff);
}

function retainedDestinations(destinations: NetworkRiskState['seenDestinations'], now: number) {
  const cutoff = now - destinationRetentionDays * millisecondsPerDay;
  return destinations.filter(({ seenAt }) => Date.parse(seenAt) >= cutoff);
}

function publicDestinationsByApplication(snapshot: NetworkSnapshot) {
  const byApplication = new Map<string, Set<string>>();
  for (const row of snapshot.rows) {
    let destinations = byApplication.get(row.application);
    if (!destinations) {
      destinations = new Set();
      byApplication.set(row.application, destinations);
    }
    const destination =
      row.remoteAddress !== null ? canonicalPublicDestination(row.remoteAddress) : null;
    if (destination) destinations.add(destination);
  }
  return byApplication;
}

function destinationFingerprint(key: string, application: string, destination: string) {
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(application)
    .update('\0')
    .update(destination)
    .digest('hex');
}

function recordRiskEvidence(
  state: NetworkRiskState,
  snapshot: NetworkSnapshot,
  now: string,
  measured: MeasuredOutbound | undefined,
  identifyService: (application: string) => string | null,
): NetworkRiskState {
  const timestamp = Date.parse(now);
  const findings = retainedFindings(state.findings, timestamp);
  const cooldownCutoff = timestamp - state.policy.cooldownMinutes * 60_000;
  const recentFindings = new Set(
    findings
      .filter((finding) => Date.parse(finding.recordedAt) >= cooldownCutoff)
      .map(({ ruleId, application }) => `${ruleId}:${application}`),
  );
  const seen = new Map(
    retainedDestinations(state.seenDestinations, timestamp).map(({ fingerprint, seenAt }) => [
      fingerprint,
      seenAt,
    ]),
  );
  const outboundByApplication = new Map(
    measured?.applications.map(({ application, bytes }) => [application, bytes]),
  );

  for (const [application, destinations] of publicDestinationsByApplication(snapshot)) {
    let newDestinationCount = 0;
    for (const destination of destinations) {
      const fingerprint = destinationFingerprint(state.destinationKey, application, destination);
      if (!seen.delete(fingerprint)) newDestinationCount++;
      seen.set(fingerprint, now);
    }
    const service = identifyService(application);
    const decision = approvalDecision(state.policy, application, service);
    const candidates = evaluateNetworkRisk({
      decision,
      service,
      newDestinationCount,
      outboundBytes: outboundByApplication.get(application),
      outboundThresholdBytes: state.policy.outboundThresholdBytes,
    });
    for (const candidate of candidates) {
      if (recentFindings.has(`${candidate.ruleId}:${application}`)) continue;
      findings.unshift({
        ...candidate,
        id: randomUUID(),
        ruleVersion: 1,
        policyRevision: state.policy.revision,
        application,
        service,
        decision,
        status: 'open',
        observedAt: snapshot.observedAt,
        recordedAt: now,
        snapshotId: snapshot.id,
        source:
          candidate.ruleId === 'outbound-threshold' ? 'windows-etw' : 'windows-socket-snapshot',
        coverage: {
          truncated: snapshot.truncated,
          attributionSkipped: snapshot.attributionSkipped,
        },
        events: [],
      });
    }
  }
  return {
    ...state,
    findings: findings.slice(0, maximumRiskFindings),
    seenDestinations: [...seen.entries()]
      .slice(-maximumSeenDestinations)
      .map(([fingerprint, seenAt]) => ({ fingerprint, seenAt })),
    processedSnapshots: [snapshot.id, ...state.processedSnapshots].slice(
      0,
      maximumProcessedSnapshots,
    ),
  };
}

export class NetworkRisk {
  private queue: Promise<unknown> = Promise.resolve();
  private persistedState: NetworkRiskState | undefined;

  constructor(
    private readonly store: NetworkRiskStore,
    private readonly now = () => new Date().toISOString(),
  ) {}

  policy() {
    return this.serialize(async () => (await this.load()).policy);
  }

  replacePolicy(input: unknown) {
    const policy = networkRiskPolicySchema.parse(input);
    return this.serialize(async () => {
      const current = await this.load();
      if (policy.revision !== current.policy.revision)
        throw new NetworkRiskError('Approval rules changed. Reload them before saving.', 409);
      const next = { ...policy, revision: current.policy.revision + 1 };
      await this.save({ ...current, policy: next });
      return next;
    });
  }

  observe(snapshot: NetworkSnapshot, input?: MeasuredOutbound, identifyService = bundledAiService) {
    const measured = input === undefined ? undefined : measuredOutboundSchema.parse(input);
    return this.serialize(async () => {
      const state = await this.load();
      if (state.processedSnapshots.includes(snapshot.id)) return;
      await this.save(recordRiskEvidence(state, snapshot, this.now(), measured, identifyService));
    });
  }

  findings(limit = maximumRiskFindings) {
    return this.serialize(async () => {
      const state = await this.pruneExpired(await this.load());
      return state.findings.slice(0, Math.min(maximumRiskFindings, Math.max(0, limit)));
    });
  }

  contentAlerts() {
    return this.serialize(async () => (await this.pruneExpired(await this.load())).contentAlerts);
  }

  recordContentAlert(input: unknown) {
    const evidence = contentAlertEvidence.parse(input);
    return this.serialize(async () => {
      const state = await this.load();
      const observedAt = this.now();
      const alert = { ...evidence, id: randomUUID(), observedAt };
      const cutoff = Date.parse(observedAt) - findingRetentionDays * millisecondsPerDay;
      const retained = state.contentAlerts.filter(
        (previous) => Date.parse(previous.observedAt) >= cutoff,
      );
      await this.save({
        ...state,
        contentAlerts: [alert, ...retained].slice(0, maximumContentAlerts),
      });
    });
  }

  review(id: string, input: unknown) {
    const { status } = reviewedRiskSchema.parse(input);
    return this.serialize(async () => {
      const state = await this.pruneExpired(await this.load());
      const finding = state.findings.find((candidate) => candidate.id === id);
      if (!finding) throw new NetworkRiskError('Network finding not found.', 404);
      if (finding.status === status) return finding;
      if (finding.events.length >= maximumReviewEvents)
        throw new NetworkRiskError('This finding has reached its review history limit.', 409);
      const updated = {
        ...finding,
        status,
        events: [...finding.events, { status, recordedAt: this.now() }],
      };
      await this.save({
        ...state,
        findings: state.findings.map((candidate) => (candidate.id === id ? updated : candidate)),
      });
      return updated;
    });
  }

  prune() {
    return this.serialize(async () => {
      await this.pruneExpired(await this.load());
    });
  }

  purgeFindings() {
    return this.serialize(async () => {
      const state = await this.load();
      if (
        state.findings.length ||
        state.contentAlerts.length ||
        state.seenDestinations.length ||
        state.processedSnapshots.length
      )
        await this.save({ ...initialRiskState(), policy: state.policy });
      return state.findings.length + state.contentAlerts.length;
    });
  }

  private async pruneExpired(state: NetworkRiskState) {
    const now = Date.parse(this.now());
    const findings = retainedFindings(state.findings, now);
    const contentAlerts = state.contentAlerts.filter(
      ({ observedAt }) => Date.parse(observedAt) >= now - findingRetentionDays * millisecondsPerDay,
    );
    const seenDestinations = retainedDestinations(state.seenDestinations, now);
    if (
      findings.length === state.findings.length &&
      contentAlerts.length === state.contentAlerts.length &&
      seenDestinations.length === state.seenDestinations.length
    )
      return state;
    const retained = { ...state, findings, contentAlerts, seenDestinations };
    await this.save(retained);
    return retained;
  }

  private async load() {
    return (this.persistedState ??= (await this.store.read()) ?? initialRiskState());
  }

  private async save(state: NetworkRiskState) {
    await this.store.save(state);
    this.persistedState = state;
  }

  private serialize<T>(operation: () => Promise<T>) {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => {});
    return next;
  }
}
