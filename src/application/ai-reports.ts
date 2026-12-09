import {
  AI_APP_CATALOG_VERSION,
  bundledAiRules,
  classifyApplication,
} from '../domain/ai-app-catalog.js';
import {
  catalogUpdateSchema,
  usageImportSchema,
  type StoredCatalog,
  type StoredUsageRecord,
} from '../domain/ai-usage.js';
import { localDay } from '../domain/time.js';
import type { NetworkSnapshot } from '../domain/network-snapshot.js';

export interface AiReportStore {
  readCatalog(): Promise<StoredCatalog>;
  saveCatalog(catalog: StoredCatalog): Promise<void>;
  readMetrics(): Promise<StoredUsageRecord[]>;
  saveMetrics(records: StoredUsageRecord[]): Promise<void>;
}

export class AiReportConflict extends Error {}

export function reportWindow(days: number, timezone: string, now = new Date()) {
  const lastDay = localDay(now.toISOString(), timezone);
  const start = new Date(`${lastDay}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - days + 1);
  return { firstDay: start.toISOString().slice(0, 10), lastDay };
}

export class AiReports {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: AiReportStore) {}

  async catalog() {
    const { history } = await this.store.readCatalog();
    const current = history.at(-1);
    return {
      version: AI_APP_CATALOG_VERSION,
      revision: current?.revision ?? 0,
      rules: bundledAiRules,
      custom: current?.rules ?? [],
    };
  }

  async classificationRules() {
    const { custom, rules } = await this.catalog();
    return [...custom, ...rules];
  }

  updateCatalog(input: unknown) {
    const update = catalogUpdateSchema.parse(input);
    return this.serialize(async () => {
      const stored = await this.store.readCatalog();
      const revision = stored.history.at(-1)?.revision ?? 0;
      if (revision !== update.revision)
        throw new AiReportConflict('The AI catalog changed. Refresh it before saving.');
      const history = [
        ...stored.history,
        { ...update, revision: revision + 1, recordedAt: new Date().toISOString() },
      ];
      await this.store.saveCatalog({ version: 1, history: history.slice(-12) });
      return this.catalog();
    });
  }

  importUsage(input: unknown, timezone: string) {
    const { records } = usageImportSchema.parse(input);
    const now = new Date();
    const { firstDay, lastDay } = reportWindow(90, timezone, now);
    return this.serialize(async () => {
      const stored = await this.store.readMetrics();
      const retained = stored.filter((record) => record.day >= firstDay);
      const idFor = ({ source, id }: { source: string; id: string }) =>
        JSON.stringify([source, id]);
      const byId = new Map(retained.map((record) => [idFor(record), record]));
      let added = 0;
      for (const record of records) {
        if (record.day < firstDay || record.day > lastDay)
          throw new AiReportConflict(
            'Usage records must use a non-future local day within the last 90 days.',
          );
        const key = idFor(record);
        const existing = byId.get(key);
        if (existing) {
          const { recordedAt: _recordedAt, ...previous } = existing;
          if (JSON.stringify(previous) !== JSON.stringify(record))
            throw new AiReportConflict('A source record ID was reused with different metrics.');
          continue;
        }
        byId.set(key, { ...record, recordedAt: now.toISOString() });
        added++;
      }
      if (byId.size > 1000)
        throw new AiReportConflict(
          'The local usage store is full. Export and purge old reports before importing more.',
        );
      if (added || retained.length !== stored.length)
        await this.store.saveMetrics([...byId.values()]);
      return { added, duplicates: records.length - added };
    });
  }

  purgeMetrics() {
    return this.serialize(async () => {
      const previous = await this.store.readMetrics();
      await this.store.saveMetrics([]);
      return previous.length;
    });
  }

  async metricsCount() {
    return (await this.store.readMetrics()).length;
  }

  reportedUsage(days: number, timezone: string) {
    return this.serialize(async () => {
      const { firstDay, lastDay } = reportWindow(days, timezone);
      const cutoff = reportWindow(90, timezone).firstDay;
      const all = await this.store.readMetrics();
      const retained = all.filter((record) => record.day >= cutoff);
      if (retained.length !== all.length) await this.store.saveMetrics(retained);
      return retained
        .filter((record) => record.day >= firstDay && record.day <= lastDay)
        .sort((a, b) => b.day.localeCompare(a.day));
    });
  }

  async report(
    snapshots: NetworkSnapshot[],
    days: number,
    timezone: string,
    decision?: (application: string, service: string) => 'allow' | 'review' | 'deny',
  ) {
    const rules = await this.classificationRules();
    type Observation = {
      day: string;
      application: string;
      service: string;
      observations: number;
      firstObservedAt: string;
      lastObservedAt: string;
      approval: 'allow' | 'review' | 'deny';
      ruleId: string;
      reason: string;
      category: string;
      confidence: 'low';
    };
    const observations = new Map<string, Observation>();
    let unattributed = 0;
    for (const snapshot of snapshots) {
      const day = localDay(snapshot.observedAt, timezone);
      for (const { application } of snapshot.rows) {
        const classification = classifyApplication(application, rules);
        if (!classification) {
          unattributed++;
          continue;
        }
        const { service, ruleId, reason, category, confidence } = classification;
        const key = JSON.stringify([day, application, service]);
        const previous = observations.get(key);
        const observed = snapshot.observedAt;
        if (previous) {
          previous.observations++;
          if (observed < previous.firstObservedAt) previous.firstObservedAt = observed;
          if (observed > previous.lastObservedAt) previous.lastObservedAt = observed;
          continue;
        }
        observations.set(key, {
          day,
          application,
          service,
          observations: 1,
          firstObservedAt: observed,
          lastObservedAt: observed,
          approval: decision?.(application, service) ?? 'review',
          ruleId,
          reason,
          category,
          confidence,
        });
      }
    }
    const metrics = await this.reportedUsage(days, timezone);
    return {
      timezone,
      days,
      catalogVersion: AI_APP_CATALOG_VERSION,
      snapshotCount: snapshots.length,
      unattributed,
      observations: [...observations.values()].sort(
        (a, b) => b.day.localeCompare(a.day) || b.observations - a.observations,
      ),
      metrics,
    };
  }

  private serialize<T>(operation: () => Promise<T>) {
    const next = this.queue.then(operation);
    this.queue = next.catch(() => {});
    return next;
  }
}
