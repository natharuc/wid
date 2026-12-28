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
import {
  contentAlertEvidence,
  contentAlertReview,
  maximumContentAlerts,
} from '../domain/content-alert.js';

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
// An open notice of these rules is brought up to date, because a second one would say nothing new.
const standingRules = new Set<NetworkFinding['ruleId']>([
  'approval-review',
  'new-public-destination',
]);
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

function withDestinations<T extends Pick<NetworkFinding, 'newDestinationCount'>>(
  finding: T,
  count = 0,
): T {
  return count
    ? { ...finding, newDestinationCount: (finding.newDestinationCount ?? 0) + count }
    : finding;
}

function retainedFindings(findings: NetworkFinding[], now: number) {
  const cutoff = now - findingRetentionDays * millisecondsPerDay;
  const retained: NetworkFinding[] = [];
  const open = new Map<string, number>();
  for (const finding of findings) {
    if (Date.parse(finding.recordedAt) < cutoff) continue;
    const { ruleId, application, status, events } = finding;
    if (status !== 'open' || events.length || !standingRules.has(ruleId)) {
      retained.push(finding);
      continue;
    }
    // Versions before 0.14 repeated these notices for each hour that a program ran.
    const notice = `${ruleId}:${application}`;
    const newest = open.get(notice);
    if (newest === undefined) open.set(notice, retained.push(finding) - 1);
    else retained[newest] = withDestinations(retained[newest], finding.newDestinationCount);
  }
  return retained;
}

function withReview(
  finding: NetworkFinding,
  status: NetworkFinding['status'],
  recordedAt: string,
): NetworkFinding {
  return { ...finding, status, events: [...finding.events, { status, recordedAt }] };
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
    const newDestinations: string[] = [];
    for (const destination of destinations) {
      const fingerprint = destinationFingerprint(state.destinationKey, application, destination);
      if (!seen.delete(fingerprint)) newDestinations.push(fingerprint);
      seen.set(fingerprint, now);
    }
    const service = identifyService(application);
    const decision = approvalDecision(state.policy, application, service);
    const candidates = evaluateNetworkRisk({
      decision,
      service,
      newDestinationCount: newDestinations.length,
      outboundBytes: outboundByApplication.get(application),
      outboundThresholdBytes: state.policy.outboundThresholdBytes,
    });
    for (const candidate of candidates) {
      const current = {
        ...candidate,
        ruleVersion: 1 as const,
        policyRevision: state.policy.revision,
        application,
        service,
        decision,
        status: 'open' as const,
        observedAt: snapshot.observedAt,
        recordedAt: now,
        snapshotId: snapshot.id,
        source:
          candidate.ruleId === 'outbound-threshold'
            ? ('windows-etw' as const)
            : ('windows-socket-snapshot' as const),
        coverage: {
          truncated: snapshot.truncated,
          attributionSkipped: snapshot.attributionSkipped,
        },
      };
      const position = findings.findIndex(
        (finding) => finding.ruleId === candidate.ruleId && finding.application === application,
      );
      const previous = findings[position];
      if (previous?.status === 'open' && standingRules.has(candidate.ruleId)) {
        findings.splice(position, 1);
        findings.unshift({
          ...withDestinations(current, previous.newDestinationCount),
          id: previous.id,
          events: previous.events,
        });
        continue;
      }
      // Whoever reviewed the notice of a program without a rule knows about the program.
      const known =
        candidate.ruleId === 'approval-review' && previous && previous.status !== 'resolved';
      if (known || (previous && Date.parse(previous.recordedAt) >= cooldownCutoff)) {
        // These addresses stay new, so the next notice counts them.
        if (candidate.ruleId === 'new-public-destination')
          for (const fingerprint of newDestinations) seen.delete(fingerprint);
        continue;
      }
      findings.unshift({ ...current, id: randomUUID(), events: [] });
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
      // A rule answers the question of the notice.
      const answered = ({ ruleId, status, application, service, events }: NetworkFinding) => {
        if (status !== 'open' || events.length >= maximumReviewEvents) return false;
        const decision = approvalDecision(next, application, service);
        return ruleId === 'approval-review'
          ? decision !== 'review'
          : ruleId === 'new-public-destination' && decision === 'allow';
      };
      const now = this.now();
      await this.save({
        ...current,
        policy: next,
        findings: current.findings.map((finding) =>
          answered(finding) ? withReview(finding, 'resolved', now) : finding,
        ),
      });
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

  reviewContentAlerts(input: unknown) {
    const { ids, reviewed } = contentAlertReview.parse(input);
    return this.serialize(async () => {
      const state = await this.pruneExpired(await this.load());
      const reviewedAt = reviewed ? this.now() : undefined;
      await this.save({
        ...state,
        contentAlerts: state.contentAlerts.map((alert) =>
          ids.includes(alert.id) ? { ...alert, reviewedAt } : alert,
        ),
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
      const updated = withReview(finding, status, this.now());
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
