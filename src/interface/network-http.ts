import { json, Router } from 'express';
import { z } from 'zod';
import { NetworkControlError, type NetworkSnapshots } from '../application/network-snapshots.js';
import { AiReportConflict, reportWindow, type AiReports } from '../application/ai-reports.js';
import { AI_APP_CATALOG_VERSION, classifyApplication } from '../domain/ai-app-catalog.js';
import { buildAiCallDashboards } from '../domain/ai-call-dashboard.js';
import { telemetrySources } from '../domain/ai-telemetry-sources.js';
import type { AiUsageAlert } from '../domain/ai-usage-alert.js';
import type { StoredUsageRecord } from '../domain/ai-usage.js';
import {
  networkApplicationNameSchema,
  networkSnapshotLimit,
  networkSnapshotPageLimit,
} from '../domain/network-snapshot.js';
import { summarizeNetwork } from '../domain/network-summary.js';
import { summarizeNetworkOverview } from '../domain/network-overview.js';
import { summarizeMachineTraffic } from '../domain/machine-network-traffic.js';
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
import {
  contentAlertEvidence,
  promptProtectionAgent,
  type ContentProtectionMode,
  type PromptProtectionAgent,
} from '../domain/content-alert.js';

export interface NetworkHttpOptions {
  network: NetworkSnapshots;
  authorizes: (header: string | undefined) => Promise<boolean>;
  timezone: () => Promise<string>;
  ai?: AiReports;
  automaticUsage?: (days: number, timezone: string) => Promise<StoredUsageRecord[]>;
  usageAlerts?: (days: number, timezone: string) => Promise<AiUsageAlert[]>;
  configuredTelemetryApplications?: () => Promise<readonly string[]>;
  risk?: NetworkRisk;
  agentAccess?: NetworkMcpAccess;
  agentEnabled?: (agent: AgentId) => Promise<boolean>;
  browserSessions?: NetworkBrowserSessions;
  initializeNetwork?: () => Promise<void>;
  suggestedApplications?: () => Promise<string[]>;
  promptProtectionModes?: () => Promise<Record<PromptProtectionAgent, ContentProtectionMode>>;
}

const reportDays = z.enum(['1', '7', '30']).default('1').transform(Number);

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
  if (risk && options.promptProtectionModes) {
    const readModes = options.promptProtectionModes;
    router.post('/content-alerts', json({ limit: '4kb' }), async (req, res) => {
      if (!res.locals.ownerKey || req.get('origin') || req.get('sec-fetch-site'))
        return res.status(403).json({ error: 'This route requires a local agent hook.' });
      const evidence = contentAlertEvidence.safeParse(req.body);
      if (!evidence.success)
        return res.status(400).json({ error: 'Send only recognized content alert metadata.' });
      if ((await readModes())[evidence.data.agent] === 'off')
        return res.status(409).json({ error: 'Content alerts are disabled.' });
      await risk.recordContentAlert(evidence.data);
      return res.status(204).end();
    });
    router.get('/content-alerts', async (req, res) => {
      const days = reportDays.parse(req.query.days);
      const agent = promptProtectionAgent.optional().parse(req.query.agent);
      const [zone, alerts, modes] = await Promise.all([
        timezone(),
        risk.contentAlerts(),
        readModes(),
      ]);
      const { firstDay, lastDay } = reportWindow(days, zone);
      res.json({
        mode: modes[agent ?? 'codex'],
        modes,
        alerts: alerts.filter(({ agent: source, observedAt }) => {
          const day = localDay(observedAt, zone);
          return (!agent || agent === source) && day >= firstDay && day <= lastDay;
        }),
      });
    });
  }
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
  router.get('/traffic', async (req, res) => {
    const days = reportDays.parse(req.query.days);
    const [zone, snapshots] = await Promise.all([timezone(), network.list(networkSnapshotLimit)]);
    res.json(summarizeMachineTraffic(snapshots, zone, days));
  });
  async function overviewEvidence(days: number, zone: string, automaticWindow = days) {
    const { firstDay, lastDay } = reportWindow(days, zone);
    const isInWindow = (day: string) => day >= firstDay && day <= lastDay;
    const [snapshots, reportedUsage, automaticUsage, findings] = await Promise.all([
      snapshotsFor(days, zone),
      ai?.reportedUsage(days, zone) ?? [],
      options.automaticUsage?.(automaticWindow, zone) ?? [],
      risk?.findings() ?? [],
    ]);
    return {
      snapshots,
      reportedUsage,
      automaticUsage: automaticUsage.filter(({ day }) => isInWindow(day)),
      automaticHistory: automaticUsage,
      findings: findings.filter(({ observedAt }) => isInWindow(localDay(observedAt, zone))),
    };
  }

  router.get('/overview', async (req, res) => {
    const days = reportDays.parse(req.query.days);
    const zone = await timezone();
    const { snapshots, reportedUsage, automaticUsage, findings } = await overviewEvidence(
      days,
      zone,
    );
    const report = summarizeNetworkOverview(snapshots, reportedUsage, findings, days);
    if (!options.automaticUsage) return res.json(report);
    const automatic = summarizeNetworkOverview([], automaticUsage, [], days);
    const definitions = new Set(
      automaticUsage
        .filter(({ requests }) => requests !== null)
        .map(({ definition }) => definition),
    );
    res.json({
      ...report,
      automaticAiRequests: definitions.size > 1 ? null : automatic.reportedAiRequests,
      automaticReportingSources: automatic.reportingSources,
    });
  });

  async function callAgentDashboards(days: number) {
    const zone = await timezone();
    const [
      evidence,
      status,
      suggested,
      rules,
      configuredApplications,
      contentAlerts,
      usageAlerts,
      promptModes,
    ] = await Promise.all([
      overviewEvidence(days, zone, 90),
      network.status(),
      options.suggestedApplications?.() ?? [],
      ai?.classificationRules(),
      options.configuredTelemetryApplications?.() ?? [],
      risk?.contentAlerts() ?? [],
      options.usageAlerts?.(days, zone) ?? [],
      options.promptProtectionModes?.(),
    ]);
    const { firstDay, lastDay } = reportWindow(days, zone);
    const recentContentAlerts = contentAlerts.filter(({ observedAt }) => {
      const day = localDay(observedAt, zone);
      return day >= firstDay && day <= lastDay;
    });
    const contentAlertCounts = new Map<string, number>();
    for (const { agent } of recentContentAlerts) {
      contentAlertCounts.set(agent, (contentAlertCounts.get(agent) ?? 0) + 1);
    }
    const dashboards = buildAiCallDashboards({
      ...evidence,
      applications: [...status.applications, ...suggested, ...contentAlertCounts.keys()],
      rules,
      callCollection: {
        capturingApplications: status.state === 'recording' ? status.applications : [],
        configuredApplications,
        previousUsage: evidence.automaticHistory,
      },
    });
    return {
      dashboards: dashboards.map((dashboard) => ({
        ...dashboard,
        agent: {
          ...dashboard.agent,
          contentAlertCount: contentAlertCounts.get(dashboard.agent.id) ?? 0,
        },
      })),
      contentAlerts: recentContentAlerts,
      findings: evidence.findings,
      usageAlerts,
      promptModes,
      metrics: summarizeNetworkOverview(evidence.snapshots, [], evidence.findings, days),
    };
  }

  router.get('/monitoring', async (req, res) => {
    const { dashboards, findings, metrics, contentAlerts, usageAlerts, promptModes } =
      await callAgentDashboards(reportDays.parse(req.query.days));
    res.json({
      agents: dashboards.map(({ agent }) => agent),
      connectionNotices: findings.filter(({ status }) => status === 'open'),
      contentAlerts,
      usageAlerts,
      promptModes,
      metrics,
    });
  });
  router.get('/usage-alerts', async (req, res) => {
    const days = reportDays.parse(req.query.days);
    res.json({ usageAlerts: (await options.usageAlerts?.(days, await timezone())) ?? [] });
  });
  router.get('/call-agents', async (req, res) => {
    const { dashboards } = await callAgentDashboards(reportDays.parse(req.query.days));
    res.json({ agents: dashboards.map(({ agent }) => agent) });
  });
  router.get('/call-agents/:id', async (req, res) => {
    const id = z.string().min(1).max(256).parse(req.params.id);
    const { dashboards, usageAlerts } = await callAgentDashboards(reportDays.parse(req.query.days));
    const dashboard = dashboards.find(({ agent }) => agent.id === id);
    if (!dashboard) return res.status(404).json({ error: 'AI agent not found.' });
    res.json({
      ...dashboard,
      usageAlerts: usageAlerts.filter(({ agent }) => telemetrySources[agent].application === id),
    });
  });
  if (ai) {
    router.get('/catalog', async (_req, res) => res.json(await ai.catalog()));
    router.put('/catalog', async (req, res) => res.json(await ai.updateCatalog(req.body)));
    router.get('/ai', async (req, res) => {
      const days = reportDays.parse(req.query.days);
      const zone = await timezone();
      const [policy, snapshots, automaticMetrics] = await Promise.all([
        risk?.policy(),
        snapshotsFor(days, zone),
        options.automaticUsage?.(days, zone) ?? [],
      ]);
      const decide = policy
        ? (application: string, service: string) => approvalDecision(policy, application, service)
        : undefined;
      res.json({ ...(await ai.report(snapshots, days, zone, decide)), automaticMetrics });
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
      findings:
        ((await risk?.findings())?.length ?? 0) + ((await risk?.contentAlerts())?.length ?? 0),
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
      if (req.query.days === undefined) return res.json({ findings: await risk.findings(limit) });
      const days = reportDays.parse(req.query.days);
      const zone = await timezone();
      const { firstDay, lastDay } = reportWindow(days, zone);
      const findings = (await risk.findings()).filter(({ observedAt }) => {
        const day = localDay(observedAt, zone);
        return day >= firstDay && day <= lastDay;
      });
      res.json({ findings: findings.slice(0, limit) });
    });
    router.post('/findings/:id', async (req, res) =>
      res.json(await risk.review(z.uuid().parse(req.params.id), req.body)),
    );
    router.get('/security-export', async (_req, res) => {
      res.setHeader('Content-Disposition', 'attachment; filename="wid-network-findings.json"');
      const findings = (await risk.findings()).map(
        ({ snapshotId: _snapshotId, ...finding }) => finding,
      );
      res.json({
        format: 'wid/network-findings/v1',
        findings,
        contentAlerts: await risk.contentAlerts(),
      });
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
      z.strictObject({}).parse(req.body);
      await network.enableAutomatically();
    }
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
