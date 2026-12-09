import { json, Router } from 'express';
import { z } from 'zod';
import { NetworkControlError, type NetworkSnapshots } from '../application/network-snapshots.js';
import { AiReportConflict, reportWindow, type AiReports } from '../application/ai-reports.js';
import { AI_APP_CATALOG_VERSION, classifyApplication } from '../domain/ai-app-catalog.js';
import {
  maximumNetworkApplications,
  networkApplicationNameSchema,
  networkSnapshotLimit,
  networkSnapshotPageLimit,
} from '../domain/network-snapshot.js';
import { summarizeNetwork } from '../domain/network-summary.js';
import { summarizeNetworkOverview } from '../domain/network-overview.js';
import { localDay } from '../domain/time.js';
import { NetworkRiskError, type NetworkRisk } from '../application/network-risk.js';
import { approvalDecision, maximumRiskFindings } from '../domain/network-risk.js';
import { agentIds, type AgentId } from '../infrastructure/settings.js';
import {
  networkMcpAggregate,
  networkMcpDays,
  networkMcpKind,
  type NetworkMcpAccess,
  type NetworkMcpDays,
  type NetworkMcpKind,
} from './network-mcp.js';
import { checkSelectedText, localProtectionInputLimit } from '../domain/local-protection.js';
import type { NetworkBrowserSessions } from './network-browser-sessions.js';

export interface NetworkHttpOptions {
  network: NetworkSnapshots;
  authorizes: (header: string | undefined) => Promise<boolean>;
  timezone: () => Promise<string>;
  ai?: AiReports;
  risk?: NetworkRisk;
  agentAccess?: NetworkMcpAccess;
  agentEnabled?: (agent: AgentId) => Promise<boolean>;
  browserSessions?: NetworkBrowserSessions;
  initializeNetwork?: () => Promise<void>;
  suggestedApplications?: () => Promise<string[]>;
}

const reportDays = z.enum(['1', '7', '30']).default('1').transform(Number);
const automaticCollectionConsent = z
  .object({
    consent: z.literal(true),
    expectedApplications: z
      .array(networkApplicationNameSchema)
      .min(1)
      .max(maximumNetworkApplications),
  })
  .strict();

export async function networkAgentGranted(options: NetworkHttpOptions, agent: AgentId) {
  return (
    Boolean(await options.agentEnabled?.(agent)) &&
    Boolean(await options.agentAccess?.grants(agent))
  );
}

export async function networkAgentReport(
  options: NetworkHttpOptions,
  agent: AgentId,
  kind: NetworkMcpKind,
  days: NetworkMcpDays,
) {
  if (!(await networkAgentGranted(options, agent))) return undefined;
  const report = await networkMcpAggregate(kind, days, {
    snapshots: await options.network.list(networkSnapshotLimit),
    timezone: await options.timezone(),
    ai: options.ai,
    findings: kind === 'security' ? await options.risk?.findings() : undefined,
  });
  return (await networkAgentGranted(options, agent)) ? report : undefined;
}

export function networkRouter(options: NetworkHttpOptions) {
  const { network, authorizes, timezone, ai, risk, agentAccess, browserSessions } = options;
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.post('/session', async (req, res) => {
    const authority = req.get('host') ?? '';
    if (req.get('origin') !== `http://${authority}` || req.get('sec-fetch-site') !== 'same-origin')
      return res.status(403).json({ error: 'Open Network in the local WID dashboard.' });
    if (!browserSessions)
      return res.status(501).json({ error: 'Automatic network access requires Windows.' });
    const session = await browserSessions.open(req.socket, authority);
    if (session.state === 'denied')
      return res
        .status(403)
        .json({ error: 'Open Network from a browser running in your Windows session.' });
    if (session.state === 'busy')
      return res.status(503).json({ error: 'Network access is busy. Try again shortly.' });
    await options.initializeNetwork?.();
    if (req.socket.destroyed) return;
    res.json({ token: session.token });
  });
  router.use(async (req, res, next) => {
    const authorization = req.get('authorization');
    if (await authorizes(authorization)) {
      res.locals.ownerKey = true;
      return next();
    }
    if (browserSessions?.authorizes(authorization, req.get('host') ?? '')) return next();
    return res.status(401).json({ error: 'A local network session is required.' });
  });
  router.use(['/agent-access', '/agent'], (_req, res, next) => {
    if (res.locals.ownerKey) return next();
    res.status(401).json({ error: 'This route requires local agent access.' });
  });
  // A UTF-8 byte can require six JSON bytes when escaped as a control character.
  router.use(json({ limit: '400kb' }));
  router.get('/status', async (_req, res) => {
    const status = await network.status();
    const suggestedApplications = status.available
      ? ((await options.suggestedApplications?.()) ?? [])
      : [];
    res.json({ ...status, suggestedApplications });
  });
  if (agentAccess) {
    router.get('/agent-access', async (_req, res) => res.json(await agentAccess.read()));
    router.put('/agent-access', async (req, res) => res.json(await agentAccess.set(req.body)));
    router.get('/agent/:agent/access', async (req, res) => {
      const agent = z.enum(agentIds).parse(req.params.agent);
      res.json({ granted: await networkAgentGranted(options, agent) });
    });
    router.get('/agent/:agent/:report', async (req, res) => {
      const agent = z.enum(agentIds).parse(req.params.agent);
      const kind = networkMcpKind.parse(req.params.report);
      const days = networkMcpDays.parse(reportDays.parse(req.query.days));
      const report = await networkAgentReport(options, agent, kind, days);
      return report
        ? res.json(report)
        : res.status(403).json({ error: 'Aggregate reports are disabled for this agent.' });
    });
  }
  router.get('/snapshots', async (req, res) => {
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(networkSnapshotPageLimit)
      .default(networkSnapshotPageLimit)
      .parse(req.query.limit);
    const snapshots = await network.list(limit);
    const rules = await ai?.classificationRules();
    res.json({
      catalogVersion: AI_APP_CATALOG_VERSION,
      snapshots: snapshots.map((snapshot) => ({
        ...snapshot,
        rows: snapshot.rows.map((row) => ({
          ...row,
          classification: classifyApplication(row.application, rules),
        })),
      })),
    });
  });
  const snapshotsFor = async (days: number, zone: string) => {
    const { firstDay, lastDay } = reportWindow(days, zone);
    return (await network.list(networkSnapshotLimit)).filter((snapshot) => {
      const day = localDay(snapshot.observedAt, zone);
      return day >= firstDay && day <= lastDay;
    });
  };
  router.get('/summary', async (req, res) => {
    const days = reportDays.parse(req.query.days);
    const application = networkApplicationNameSchema.optional().parse(req.query.application);
    const zone = await timezone();
    res.json(summarizeNetwork(await snapshotsFor(days, zone), zone, days, application));
  });
  router.get('/overview', async (req, res) => {
    const days = reportDays.parse(req.query.days);
    const zone = await timezone();
    const { firstDay, lastDay } = reportWindow(days, zone);
    const [snapshots, metrics, findings] = await Promise.all([
      snapshotsFor(days, zone),
      ai?.reportedUsage(days, zone) ?? [],
      risk?.findings() ?? [],
    ]);
    const windowFindings = findings.filter(({ observedAt }) => {
      const day = localDay(observedAt, zone);
      return day >= firstDay && day <= lastDay;
    });
    res.json(summarizeNetworkOverview(snapshots, metrics, windowFindings, days));
  });
  if (ai) {
    router.get('/catalog', async (_req, res) => res.json(await ai.catalog()));
    router.put('/catalog', async (req, res) => res.json(await ai.updateCatalog(req.body)));
    router.get('/ai', async (req, res) => {
      const days = reportDays.parse(req.query.days);
      const zone = await timezone();
      const policy = await risk?.policy();
      const decide = policy
        ? (application: string, service: string) => approvalDecision(policy, application, service)
        : undefined;
      res.json(await ai.report(await snapshotsFor(days, zone), days, zone, decide));
    });
    router.post('/metrics', async (req, res) =>
      res.json(await ai.importUsage(req.body, await timezone())),
    );
    router.get('/metrics/purge-preview', async (_req, res) =>
      res.json({ records: await ai.metricsCount() }),
    );
    router.post('/metrics/purge', async (req, res) => {
      z.object({ confirm: z.literal(true) })
        .strict()
        .parse(req.body);
      res.json({ removed: await ai.purgeMetrics() });
    });
  }
  router.get('/purge-preview', async (_req, res) => {
    res.json({
      snapshots: (await network.list(networkSnapshotLimit)).length,
      findings: (await risk?.findings())?.length ?? 0,
    });
  });
  if (risk) {
    router.get('/rules', async (_req, res) => res.json(await risk.policy()));
    router.put('/rules', async (req, res) => res.json(await risk.replacePolicy(req.body)));
    router.get('/findings', async (req, res) => {
      const limit = z.coerce
        .number()
        .int()
        .min(1)
        .max(maximumRiskFindings)
        .default(100)
        .parse(req.query.limit);
      res.json({ findings: await risk.findings(limit) });
    });
    router.post('/findings/:id', async (req, res) =>
      res.json(await risk.review(z.uuid().parse(req.params.id), req.body)),
    );
    router.get('/security-export', async (_req, res) => {
      res.setHeader('Content-Disposition', 'attachment; filename="wid-network-findings.json"');
      const findings = (await risk.findings()).map(
        ({ snapshotId: _snapshotId, ...finding }) => finding,
      );
      res.json({ format: 'wid/network-findings/v1', findings });
    });
  }
  router.get('/export', async (_req, res) => {
    res.setHeader('Content-Disposition', 'attachment; filename="wid-network-aggregate.json"');
    res.json(await network.exportAggregates(await timezone()));
  });
  router.post('/enable', async (req, res) => {
    if (res.locals.ownerKey) {
      await network.enable(req.body);
    } else {
      const { expectedApplications } = automaticCollectionConsent.parse(req.body);
      const applications = (await options.suggestedApplications?.()) ?? [];
      if (JSON.stringify(applications) !== JSON.stringify(expectedApplications))
        throw new NetworkControlError('Detected applications changed. Review the updated list.');
      const { retentionDays } = await network.status();
      await network.enable({ applications, retentionDays, consent: true });
    }
    res.status(204).end();
  });
  router.post('/approve-applications', async (req, res) => {
    const { expectedApplications } = automaticCollectionConsent.parse(req.body);
    const detectedApplications = (await options.suggestedApplications?.()) ?? [];
    await network.approveDetectedApplications(detectedApplications, expectedApplications);
    res.status(204).end();
  });
  for (const action of ['pause', 'resume', 'disable'] as const) {
    router.post(`/${action}`, async (_req, res) => {
      await network.changeState(action);
      res.status(204).end();
    });
  }
  router.post('/purge', async (req, res) => {
    z.object({ confirm: z.literal(true) })
      .strict()
      .parse(req.body);
    res.json({ removed: await network.purge(risk ? () => risk.purgeFindings() : undefined) });
  });
  router.post('/check', (req, res) => {
    const { text } = z
      .object({ text: z.string().min(1).max(localProtectionInputLimit) })
      .strict()
      .parse(req.body);
    if (Buffer.byteLength(text) > localProtectionInputLimit)
      return res.status(400).json({ error: 'Text is limited to 64 KiB of UTF-8.' });
    res.json({ format: 'wid/local-protection/v1', findings: checkSelectedText(text) });
  });
  router.use(((error: unknown, _req, res, next) => {
    if (error instanceof NetworkRiskError)
      return res.status(error.status).json({ error: error.message });
    if (error instanceof NetworkControlError || error instanceof AiReportConflict)
      return res.status(409).json({ error: error.message });
    if (
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      error.type === 'entity.too.large'
    )
      return res.status(413).json({ error: 'Network request body is too large.' });
    next(error);
  }) satisfies import('express').ErrorRequestHandler);
  return router;
}
