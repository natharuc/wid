import { timingSafeEqual } from 'node:crypto';
import { json, Router } from 'express';
import { ZodError } from 'zod';
import type { AiCallTelemetry } from '../application/ai-call-telemetry.js';
import {
  telemetryAgents,
  telemetrySources,
  type TelemetryAgent,
} from '../domain/ai-telemetry-sources.js';
import { telemetryKey, telemetryKeyHeader } from '../infrastructure/ai-call-telemetry-access.js';

export interface AiCallTelemetryHttpOptions {
  telemetry: AiCallTelemetry;
  key: () => Promise<string | undefined>;
  timezone: () => Promise<string>;
  capturePermission: (application: string) => Promise<{ recording: boolean; sinceMs: number }>;
}

export function aiCallTelemetryRouter(options: AiCallTelemetryHttpOptions) {
  const router = Router();
  const readMetrics = json({ limit: '1mb' });
  router.post(
    '/:agent/v1/metrics',
    async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      const agent = telemetryAgents.find((value) => value === req.params.agent);
      if (!agent) return res.sendStatus(404);
      const ownerKey = await options.key();
      const header = req.get(telemetryKeyHeader);
      if (
        !ownerKey ||
        !header ||
        !/^[a-zA-Z0-9_-]{43}$/.test(header) ||
        !timingSafeEqual(Buffer.from(header), Buffer.from(telemetryKey(ownerKey, agent)))
      ) {
        return res.sendStatus(401);
      }
      const { application } = telemetrySources[agent];
      if (!(await options.capturePermission(application)).recording) return res.json({});
      if (!req.is('application/json')) return res.sendStatus(415);
      res.locals.telemetryAgent = agent;
      next();
    },
    readMetrics,
    async (req, res) => {
      const agent = res.locals.telemetryAgent as TelemetryAgent;
      const timezone = await options.timezone();
      const permission = await options.capturePermission(telemetrySources[agent].application);
      if (permission.recording)
        await options.telemetry.ingest(agent, req.body, timezone, permission.sinceMs);
      res.json({});
    },
  );
  router.use((_req, res) => res.sendStatus(404));
  router.use(((error, _req, res, _next) => {
    if (error instanceof ZodError || typeof error?.status === 'number')
      return res.sendStatus(error.status === 413 ? 413 : 400);
    return res.sendStatus(503);
  }) satisfies import('express').ErrorRequestHandler);
  return router;
}
