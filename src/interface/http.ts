import express from 'express';
import { resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ConversationReports } from '../application/conversation-reports.js';
import type { TaskMessages } from '../application/task-messages.js';
import type { WorkService } from '../application/work-service.js';
import { identifierSchema } from '../domain/identifier.js';
import { readMessagesSchema } from '../domain/message.js';
import { contextSchema, daySchema, localDay, sourceSchema, WorkError } from '../domain/work.js';
import {
  agentIds,
  promptProtectionSetting,
  type AgentId,
  type SettingsStore,
} from '../infrastructure/settings.js';
import type { AgentManager } from '../infrastructure/agents.js';
import type { JournalRecovery } from '../infrastructure/journal.js';
import { exposureReviewSchema, type AiHistory } from '../infrastructure/ai-history.js';
import { promptProtectionAgent, type PromptProtectionAgent } from '../domain/content-alert.js';
import { makeMcp } from './mcp.js';
import { VERSION } from '../version.js';
import {
  networkAgentGranted,
  networkAgentReport,
  networkRouter,
  type NetworkHttpOptions,
} from './network-http.js';
import type { NetworkMcpGateway } from './network-mcp.js';
import {
  aiCallTelemetryRouter,
  type AiCallTelemetryHttpOptions,
} from './ai-call-telemetry-http.js';
import { telemetryPath } from '../infrastructure/ai-call-telemetry-access.js';
import { authorizationOf, openBrowserSession, type LocalAccess } from './local-access.js';
import {
  agentGateway,
  countByDay,
  recentEvents,
  searchQuerySchema,
  statusesOf,
  summarizeDigest,
  taskEventsSchema,
  taskQuerySchema,
  usageQuerySchema,
} from './views.js';

const securityHeaders = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

export function createApp(options: {
  work: WorkService;
  messages: TaskMessages;
  settings: SettingsStore;
  agents: AgentManager;
  webPath: string;
  // How this installation is called in a terminal.
  command?: string;
  // Without it, every local program can use the service. The installed server always sets it.
  access?: LocalAccess;
  journalRecovery?: {
    read: () => Promise<JournalRecovery | null>;
    dismiss: () => Promise<void>;
  };
  aiHistory?: AiHistory;
  promptChecks?: {
    read: () => Promise<Record<PromptProtectionAgent, string | null>>;
    record: (agent: PromptProtectionAgent) => Promise<void>;
  };
  onShutdown?: () => void;
  instanceId?: string;
  network?: NetworkHttpOptions;
  aiCallTelemetry?: AiCallTelemetryHttpOptions;
}) {
  const { work, messages, settings, agents } = options;
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const allowed = new Set([
      `127.0.0.1:${req.socket.localPort}`,
      `localhost:${req.socket.localPort}`,
    ]);
    if (!allowed.has(req.headers.host ?? ''))
      return res.status(403).json({ error: 'Localhost host required' });
    const origin = req.headers.origin;
    if (origin && ![...allowed].some((host) => origin === `http://${host}`))
      return res.status(403).json({ error: 'Cross-origin requests are not allowed' });
    if (req.headers['sec-fetch-site'] === 'cross-site')
      return res.status(403).json({ error: 'Cross-site requests are not allowed' });
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
    next();
  });
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-wid-client'] !== 'wid')
      return res.status(403).json({ error: 'WID client header required' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // These two prove access on their own, with the network owner key or a telemetry key.
  if (options.network) app.use('/api/network', networkRouter(options.network));
  if (options.aiCallTelemetry)
    app.use(telemetryPath, aiCallTelemetryRouter(options.aiCallTelemetry));
  if (options.access) {
    app.post('/api/session', openBrowserSession(options.access));
    const authorize = authorizationOf(options.access);
    app.use(['/api', '/mcp'], async (req, res, next) => {
      const caller = await authorize(req);
      if (!caller)
        return res.status(401).json({
          error: /^\/(?:api\/agent|mcp)\//.test(req.originalUrl)
            ? 'WID now requires local access. Restart this agent session to reconnect.'
            : 'A local WID session is required.',
        });
      res.locals.caller = caller;
      next();
    });
  }
  app.use(express.json({ limit: '128kb' }));
  app.get('/health', async (req, res) => {
    const challenge = req.get('x-wid-challenge');
    const prove = options.access?.prove;
    res.json({
      service: 'wid',
      version: VERSION,
      instanceId: options.instanceId,
      ...(prove && /^[\w-]{16,64}$/.test(challenge ?? '')
        ? { proof: await prove(challenge!) }
        : {}),
    });
  });
  const timezone = async () => (await settings.read()).timezone;
  const history = options.aiHistory;
  const conversations = history && new ConversationReports(work, history, timezone);
  const gateway = agentGateway(work, messages, timezone, conversations);
  // A conversation without a record belongs to no context.
  const unrecorded = async (days: readonly string[], context?: string) =>
    context ? null : ((await conversations?.withoutRecord(days)) ?? { state: 'off' as const });
  const enabled = async (agent: string) => {
    if (!agentIds.includes(agent as AgentId) || !(await settings.read()).agents[agent as AgentId])
      throw new WorkError('Agent is disabled in WID.', 403);
  };
  app.all('/mcp/:agent', async (req, res) => {
    const agent = String(req.params.agent) as AgentId;
    await enabled(agent);
    const network = options.network;
    const authorization = req.get('authorization');
    let networkGateway: NetworkMcpGateway | undefined;
    if (network && authorization) {
      const granted = await (async () =>
        (await network.authorizes(authorization)) &&
        (await networkAgentGranted(network, agent)))().catch(() => false);
      if (granted) {
        res.setHeader('Cache-Control', 'no-store');
        networkGateway = {
          report: async (kind, days) => {
            if (!(await network.authorizes(authorization)))
              throw new Error('The network access key was rejected.');
            return networkAgentReport(network, agent, kind, days);
          },
        };
      }
    }
    const server = makeMcp(gateway, agent, networkGateway);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    // An open conversation learns from this that WID was updated.
    res.setHeader('X-WID-Version', VERSION);
    await transport.handleRequest(req, res, req.body);
  });
  const queryContext = (req: express.Request) => contextSchema.optional().parse(req.query.context);
  app.get('/api/status', async (_req, res) => {
    const { timezone: zone, damagedFile } = await settings.read();
    res.json({
      version: VERSION,
      command: options.command ?? 'wid',
      revision: await work.revision(),
      timezone: zone,
      today: localDay(new Date().toISOString(), zone),
      recovery: (await options.journalRecovery?.read()) ?? null,
      damagedSettings: damagedFile ?? null,
    });
  });
  app.delete('/api/recovery', async (_req, res) => {
    await options.journalRecovery?.dismiss();
    await settings.update((current) => ({ ...current, damagedFile: undefined }));
    res.status(204).end();
  });
  app.get('/api/contexts', async (_req, res) => res.json(await work.contexts()));
  app.get('/api/overview', async (req, res) => {
    const days = z.coerce.number().int().min(1).max(31).default(14).parse(req.query.days);
    const context = queryContext(req);
    const overview = await work.overview(days, context);
    const found = await unrecorded(
      overview.days.map(({ day }) => day),
      context,
    );
    res.json({
      ...overview,
      digests: overview.digests.map(summarizeDigest),
      withoutRecord: found && {
        state: found.state,
        days: found.days ? countByDay(found.days) : {},
      },
    });
  });
  app.get('/api/tasks', async (req, res) => {
    const { query, context, status, limit, offset } = taskQuerySchema.parse(req.query);
    res.json(
      await work.listTasks(
        { context, statuses: statusesOf(status), ...(query ? { text: query } : {}) },
        { limit, offset },
      ),
    );
  });
  app.get('/api/tasks/:id', async (req, res) => {
    const detail = await work.detail(
      identifierSchema.parse(req.params.id),
      await timezone(),
      queryContext(req),
    );
    const sessions = detail.events.flatMap(({ source }) => source.sessionId ?? []);
    res.json({
      ...detail,
      conversations: (await history?.conversations(sessions, detail.task)) ?? [],
      messages: await messages.read({ taskId: detail.task.id }),
      digest: detail.digest.map(summarizeDigest),
      records: detail.events.length,
      ...recentEvents(detail.events, taskEventsSchema.parse(req.query)),
    });
  });
  app.get('/api/tasks/:id/messages', async (req, res) =>
    res.json(
      await messages.read(readMessagesSchema.parse({ ...req.query, taskId: req.params.id })),
    ),
  );
  app.get('/api/events/:id', async (req, res) =>
    res.json(await work.event(identifierSchema.parse(req.params.id))),
  );
  app.get('/api/search', async (req, res) => {
    const { query, context, agent, from, to, limit, offset } = searchQuerySchema.parse(req.query);
    res.json(
      await work.search(query, { context, agent, firstDay: from, lastDay: to }, { limit, offset }),
    );
  });
  app.get('/api/day/:day', async (req, res) => {
    const day = daySchema.parse(req.params.day);
    const context = queryContext(req);
    const [report, found] = await Promise.all([work.day(day, context), unrecorded([day], context)]);
    res.json({
      ...report,
      digest: summarizeDigest(report.digest),
      withoutRecord: found && {
        state: found.state,
        conversations: found.days?.get(day) ?? [],
      },
    });
  });
  app.get('/api/month/:month', async (req, res) => {
    const { tasks, ...report } = await work.month(req.params.month, queryContext(req));
    res.json({ ...report, tasks: tasks.length });
  });
  if (history && conversations) {
    app.get('/api/usage', async (req, res) => {
      const days = z.coerce.number().int().min(1).max(366).default(14).parse(req.query.days);
      history.refresh();
      const report = await conversations.usage(days);
      const recent = report.conversations.slice(0, 25);
      const tasks = await conversations.tasks(recent.map(({ session }) => session));
      res.json({
        // Asked last, because only the questions above show that the store cannot be read.
        status: await history.status(),
        ...report,
        conversations: recent.map((conversation) => ({
          ...conversation,
          tasks: tasks.get(conversation.session) ?? [],
        })),
      });
    });
    // Only the person decides that conversations are read. A program with the key cannot.
    app.post('/api/usage/settings', async (req, res) => {
      if (res.locals.caller === 'program')
        return res.status(403).json({ error: 'Change this in the WID dashboard.' });
      const change = z
        .discriminatedUnion('enabled', [
          z.strictObject({ enabled: z.literal(true), consent: z.literal(true) }),
          z.strictObject({ enabled: z.literal(false), erase: z.boolean().default(false) }),
        ])
        .parse(req.body);
      await settings.update((current) => ({ ...current, aiHistory: change.enabled }));
      if (change.enabled) void history.read();
      else if (change.erase) await history.erase();
      else await history.stop();
      res.json(await history.status());
    });
    app.get('/api/exposures', async (_req, res) => {
      history.refresh();
      const exposures = await history.exposures();
      const tasks = await conversations.tasks(
        exposures.flatMap((exposure) => exposure.conversations.map(({ session }) => session)),
      );
      res.json({
        status: await history.status(),
        exposures: exposures.map((exposure) => ({
          ...exposure,
          conversations: exposure.conversations.map((conversation) => ({
            ...conversation,
            tasks: tasks.get(conversation.session) ?? [],
          })),
        })),
      });
    });
    app.post('/api/exposures/review', async (req, res) => {
      await history.review(exposureReviewSchema.parse(req.body));
      res.status(204).end();
    });
  }
  if (options.promptChecks) {
    const checks = options.promptChecks;
    app.get('/api/prompt-checks', async (_req, res) => {
      const [checkedAt, current] = await Promise.all([checks.read(), settings.read()]);
      res.json(
        Object.fromEntries(
          promptProtectionAgent.options.map((agent) => [
            agent,
            { mode: current[promptProtectionSetting[agent]], checkedAt: checkedAt[agent] },
          ]),
        ),
      );
    });
    // Prompt checks work without the journal, so this comes before the rule for agents turned off.
    app.post('/api/agent/:agent/prompt-check', async (req, res) => {
      await checks.record(promptProtectionAgent.parse(req.params.agent));
      res.status(204).end();
    });
  }
  app.get('/api/export', async (req, res) => {
    const context = queryContext(req);
    const snapshot = await work.snapshot(context);
    res.setHeader('Content-Disposition', 'attachment; filename="wid-export.json"');
    res.json({
      format: 'wid/v2',
      exportedAt: new Date().toISOString(),
      timezone: await timezone(),
      context: context ?? null,
      ...snapshot,
      messages: await messages.of(snapshot.tasks),
    });
  });
  app.post('/api/tasks', async (req, res) =>
    res.status(201).json(await work.create(req.body, { agent: 'dashboard' })),
  );
  app.post('/api/events', async (req, res) =>
    res.status(201).json(await work.record(req.body, { agent: 'dashboard' })),
  );
  app.get('/api/settings', async (_req, res) => res.json(await settings.read()));
  app.put('/api/settings', async (req, res) => {
    const input = z
      .object({
        timezone: z.string().optional(),
      })
      .strict()
      .parse(req.body);
    res.json(await settings.update((current) => ({ ...current, ...input })));
  });
  app.get('/api/agents', async (_req, res) => {
    const [clients, lastRecords] = await Promise.all([agents.list(), work.lastRecords()]);
    res.json(
      clients.map((client) => ({
        ...client,
        lastRecordAt: lastRecords.get(client.id) ?? null,
      })),
    );
  });
  app.put('/api/agents/:agent', async (req, res) => {
    const id = z.enum(agentIds).parse(req.params.agent);
    const input = z.object({ enabled: z.boolean() }).parse(req.body);
    await agents.setEnabled(id, input.enabled);
    res.json({
      agents: await agents.list(),
      message: 'Open a new agent session to load the configuration.',
    });
  });
  // Conversations that were opened with 0.14.0 use these addresses until they are closed. The later
  // ones use /mcp.
  app.use('/api/agent/:agent', async (req, _res, next) => {
    await enabled(String(req.params.agent));
    next();
  });
  app.get('/api/agent/:agent/contexts', async (_req, res) => res.json(await gateway.contexts()));
  app.get('/api/agent/:agent/tasks', async (req, res) =>
    res.json(await gateway.tasks(taskQuerySchema.parse(req.query))),
  );
  app.get('/api/agent/:agent/tasks/:id', async (req, res) =>
    res.json(await gateway.task(req.params.id, taskEventsSchema.parse(req.query))),
  );
  app.get('/api/agent/:agent/tasks/:id/messages', async (req, res) =>
    res.json(
      await gateway.readMessages(readMessagesSchema.parse({ ...req.query, taskId: req.params.id })),
    ),
  );
  app.get('/api/agent/:agent/search', async (req, res) =>
    res.json(await gateway.search(searchQuerySchema.parse(req.query))),
  );
  app.get('/api/agent/:agent/day/:day', async (req, res) =>
    res.json(await gateway.day(req.params.day, queryContext(req))),
  );
  app.get('/api/agent/:agent/month/:month', async (req, res) =>
    res.json(await gateway.month(req.params.month, queryContext(req))),
  );
  app.get('/api/agent/:agent/usage', async (req, res) =>
    res.json(await gateway.usage(usageQuerySchema.parse(req.query))),
  );
  app.post('/api/agent/:agent/tasks', async (req, res) =>
    res.json(
      await gateway.create(
        req.body.input,
        sourceSchema.parse({ ...req.body.source, agent: req.params.agent }),
      ),
    ),
  );
  app.post('/api/agent/:agent/events', async (req, res) =>
    res.json(
      await gateway.record(
        req.body.input,
        sourceSchema.parse({ ...req.body.source, agent: req.params.agent }),
      ),
    ),
  );
  app.post('/api/agent/:agent/messages', async (req, res) =>
    res.json(
      await gateway.sendMessage(
        req.body.input,
        sourceSchema.parse({ ...req.body.source, agent: req.params.agent }),
      ),
    ),
  );
  app.post('/api/shutdown', (_req, res) => {
    if (res.locals.caller === 'browser')
      return res.status(403).json({ error: 'Stop WID with the wid stop command.' });
    res.json({ stopped: true });
    setTimeout(() => options.onShutdown?.(), 50);
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Endpoint not found.' }));
  app.get(
    [
      '/tasks',
      '/month',
      '/journal',
      '/search',
      '/usage',
      '/security',
      '/agents',
      '/settings',
      '/network',
      '/network/:page',
      '/network/agent/:id',
      '/task/:id',
    ],
    (_req, res) => res.sendFile('index.html', { root: resolve(options.webPath) }),
  );
  // File names in /assets change with their content, so a browser may keep them.
  app.use(
    express.static(resolve(options.webPath), {
      setHeaders: (res, path) =>
        res.setHeader(
          'Cache-Control',
          /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache',
        ),
    }),
  );
  app.use(
    (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (error instanceof ZodError)
        return res.status(400).json({
          error: error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; '),
        });
      if (error instanceof WorkError)
        return res.status(error.status).json({ error: error.message });
      if (error instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON.' });
      if ((error as { type?: unknown } | null)?.type === 'entity.too.large')
        return res.status(413).json({
          error: 'This request is too large. Send less than 128 KB, for example a shorter summary.',
        });
      // Never expose SQL, connection strings, local configuration contents or submitted data.
      console.error('WID operation failed:', error instanceof Error ? error.name : 'UnknownError');
      res
        .status(500)
        .json({ error: 'Local operation failed. Check the configuration and try again.' });
    },
  );
  return app;
}
