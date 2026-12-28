import { randomUUID } from 'node:crypto';
import {
  defaultNetworkSettings,
  maximumNetworkApplications,
  networkCollectionSchema,
  networkConsentSchema,
  networkSnapshotIntervalMs,
  networkSnapshotLimit,
  restrictToConsentedApps,
  type NetworkSettings,
  type NetworkSnapshot,
} from '../domain/network-snapshot.js';
import { localDay } from '../domain/time.js';

export interface NetworkSnapshotStore {
  readSettings(): Promise<NetworkSettings | undefined>;
  saveSettings(settings: NetworkSettings): Promise<void>;
  append(snapshot: NetworkSnapshot, retentionDays: number): Promise<void>;
  list(retentionDays: number, limit: number): Promise<NetworkSnapshot[]>;
  prune(retentionDays: number): Promise<unknown>;
  purge(): Promise<number>;
}

export interface NetworkCollector {
  readonly available: boolean;
  collect(applications: readonly string[], signal: AbortSignal): Promise<unknown>;
}

export class NetworkControlError extends Error {}
// Its message is a fixed text of WID, so the pages can show it.
export class NetworkCollectorError extends Error {}

const legacyAutomaticApplications = ['claude', 'codex', 'cursor', 'opencode', 'opencode-cli'];

function isLegacyAutomaticScope(settings: NetworkSettings) {
  if (settings.scopeMode || settings.state !== 'recording' || settings.retentionDays !== 1)
    return false;
  const legacyApplications = settings.applications.filter(
    (application) => application !== 'gemini-cli' && application !== 'github-copilot',
  );
  return (
    legacyApplications.length === legacyAutomaticApplications.length &&
    legacyAutomaticApplications.every((application) => legacyApplications.includes(application))
  );
}

export class NetworkSnapshots {
  private settings = defaultNetworkSettings;
  private initialized = false;
  private recordingSinceMs = Date.now();
  private trafficSessionId = randomUUID();
  private readonly applicationApprovalTimes = new Map<string, number>();
  private lastError: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private collection: Promise<void> | undefined;
  private abort: AbortController | undefined;

  constructor(
    private readonly collector: NetworkCollector,
    private readonly store: NetworkSnapshotStore,
    private readonly reviewSnapshot?: (snapshot: NetworkSnapshot) => Promise<void>,
    private readonly pruneReviewHistory?: () => Promise<unknown>,
    private readonly detectApplications?: () => Promise<readonly string[]>,
  ) {}

  start() {
    if (!this.collector.available || this.timer) return;
    this.trafficSessionId = randomUUID();
    this.timer = setInterval(() => this.sample(), networkSnapshotIntervalMs);
    this.timer.unref();
    this.sample();
  }

  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.abort?.abort();
    await this.collection;
    await this.queue;
  }

  status() {
    return this.serialize(async () => {
      await this.loadSettings();
      const [latest] = this.collector.available
        ? await this.store.list(this.settings.retentionDays, 1)
        : [];
      return {
        available: this.collector.available,
        state: this.settings.state,
        applications: this.settings.applications,
        scopeMode: this.settings.scopeMode ?? 'manual',
        retentionDays: this.settings.retentionDays,
        lastObservationAt: latest?.observedAt ?? null,
        lastError: this.lastError,
      };
    });
  }

  capturePermission(application: string) {
    return this.serialize(async () => {
      await this.loadSettings();
      return {
        recording:
          this.collector.available &&
          this.settings.state === 'recording' &&
          this.settings.applications.includes(application),
        sinceMs: this.applicationApprovalTimes.get(application) ?? this.recordingSinceMs,
      };
    });
  }

  async enable(input: unknown) {
    const consent = networkConsentSchema.parse(input);
    await this.serialize(async () => {
      await this.loadSettings();
      this.requireWindows();
      if (this.settings.state !== 'disabled')
        throw new NetworkControlError('Disable recording before changing the approved scope.');
      await this.save({
        version: 1,
        state: 'recording',
        applications: consent.applications,
        retentionDays: consent.retentionDays,
        scopeMode: 'manual',
      });
    });
    this.sample();
  }

  async enableAutomatically() {
    await this.serialize(async () => {
      await this.loadSettings();
      this.requireWindows();
      if (!this.detectApplications)
        throw new NetworkControlError('Automatic application detection is unavailable.');
      if (this.settings.state !== 'disabled')
        throw new NetworkControlError('Collection must be disabled before switching scope.');
      await this.save({ ...this.settings, state: 'recording', scopeMode: 'automatic' });
    });
    this.sample();
  }

  async changeState(action: 'pause' | 'resume' | 'disable') {
    await this.serialize(async () => {
      await this.loadSettings();
      this.requireWindows();
      const state = this.settings.state;
      if (action === 'disable') {
        await this.save({ ...this.settings, state: 'disabled', applications: [] });
      } else if (action === 'pause' && state === 'recording') {
        await this.save({ ...this.settings, state: 'paused' });
      } else if (action === 'resume' && state === 'paused') {
        await this.save({ ...this.settings, state: 'recording' });
      } else {
        throw new NetworkControlError(`Cannot ${action} while network collection is ${state}.`);
      }
    });
    if (action === 'resume') this.sample();
  }

  list(limit: number) {
    return this.serialize(async () => {
      await this.loadSettings();
      return this.store.list(this.settings.retentionDays, limit);
    });
  }

  purge(purgeRelated?: () => Promise<unknown>) {
    return this.serialize(async () => {
      await this.loadSettings();
      if (this.settings.state === 'recording')
        throw new NetworkControlError('Pause or disable recording before deleting snapshots.');
      const removed = await this.store.purge();
      await purgeRelated?.();
      return removed;
    });
  }

  async exportAggregates(timezone: string) {
    const snapshots = await this.list(networkSnapshotLimit);
    type Aggregate = {
      day: string;
      application: string;
      protocol: 'tcp' | 'udp';
      observations: number;
    };
    const totals = new Map<string, Aggregate>();
    for (const snapshot of snapshots) {
      const day = localDay(snapshot.observedAt, timezone);
      for (const { application, protocol } of snapshot.rows) {
        const key = JSON.stringify([day, application, protocol]);
        const existing = totals.get(key);
        if (existing) existing.observations++;
        else totals.set(key, { day, application, protocol, observations: 1 });
      }
    }
    return {
      format: 'wid/network-aggregate/v1',
      timezone,
      metric: 'socket-snapshot-observations',
      snapshotCount: snapshots.length,
      truncatedSnapshots: snapshots.filter((snapshot) => snapshot.truncated).length,
      attributionSkipped: snapshots.reduce(
        (count, snapshot) => count + snapshot.attributionSkipped,
        0,
      ),
      firstObservationAt: snapshots.at(-1)?.observedAt ?? null,
      lastObservationAt: snapshots[0]?.observedAt ?? null,
      aggregates: [...totals.values()],
    };
  }

  private sample() {
    if (!this.timer || this.collection) return;
    this.collection = this.collectOnce()
      .catch((error) => {
        this.lastError =
          error instanceof NetworkCollectorError
            ? error.message
            : 'Network collection or storage is unavailable. Check Windows permissions and the collection scope.';
      })
      .finally(() => {
        this.collection = undefined;
      });
  }

  private async collectOnce() {
    const shouldDetect = await this.serialize(async () => {
      await this.loadSettings();
      return this.settings.state === 'recording' && this.settings.scopeMode === 'automatic';
    });
    const detected = shouldDetect ? await this.detectApplications?.() : undefined;
    const request = await this.serialize(async () => {
      await this.store.prune(this.settings.retentionDays);
      try {
        await this.pruneReviewHistory?.();
      } catch {
        this.lastError = 'Review history could not be pruned.';
      }
      if (!this.timer || this.settings.state !== 'recording') return undefined;
      if (detected && this.settings.scopeMode === 'automatic') {
        const applications = [...new Set([...this.settings.applications, ...detected])].slice(
          0,
          maximumNetworkApplications,
        );
        if (applications.length > this.settings.applications.length)
          await this.save({ ...this.settings, applications });
      }
      this.abort = new AbortController();
      return { signal: this.abort.signal, applications: this.settings.applications };
    });
    if (!request) return;
    const { signal, applications } = request;
    try {
      const result = await this.collector.collect(applications, signal);
      if (signal.aborted) return;
      const collection = restrictToConsentedApps(
        networkCollectionSchema.parse(result),
        applications,
      );
      await this.serialize(async () => {
        if (signal.aborted) return;
        const snapshot: NetworkSnapshot = {
          ...collection,
          version: 1,
          source: 'windows-socket-snapshot',
          id: randomUUID(),
          recordedAt: new Date().toISOString(),
          ...(collection.adapterCounters?.length
            ? { trafficSessionId: this.trafficSessionId }
            : {}),
        };
        await this.store.append(snapshot, this.settings.retentionDays);
        this.lastError = null;
        try {
          await this.reviewSnapshot?.(snapshot);
        } catch {
          this.lastError = 'The snapshot was recorded. Its review findings could not be updated.';
        }
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.abort = undefined;
    }
  }

  private async save(settings: NetworkSettings) {
    await this.store.saveSettings(settings);
    this.abort?.abort();
    const now = Date.now();
    if (settings.state !== this.settings.state) {
      this.recordingSinceMs = now;
      this.trafficSessionId = randomUUID();
      this.applicationApprovalTimes.clear();
    } else {
      for (const application of settings.applications) {
        if (!this.settings.applications.includes(application))
          this.applicationApprovalTimes.set(application, now);
      }
    }
    this.settings = settings;
    this.lastError = null;
  }

  private async loadSettings() {
    if (this.initialized || !this.collector.available) return;
    const stored = await this.store.readSettings();
    if (stored) {
      this.settings = stored;
      if (this.detectApplications && isLegacyAutomaticScope(stored))
        await this.save({ ...stored, scopeMode: 'automatic' });
    } else if (this.detectApplications) {
      await this.save({ ...defaultNetworkSettings, state: 'recording', scopeMode: 'automatic' });
    }
    this.initialized = true;
  }

  private requireWindows() {
    if (!this.collector.available)
      throw new NetworkControlError('Network snapshots require Windows.');
  }

  private serialize<T>(operation: () => Promise<T>) {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => {});
    return next;
  }
}
