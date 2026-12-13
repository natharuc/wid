import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { parse as parseToml } from 'smol-toml';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import {
  telemetryAgents,
  telemetrySources,
  type TelemetryAgent,
} from '../domain/ai-telemetry-sources.js';
import { telemetryKey, telemetryKeyHeader, telemetryPath } from './ai-call-telemetry-access.js';
import { agentPaths } from './agent-catalog.js';
import { atomicWrite } from './settings.js';
import { optionalRegularFile } from './private-network-directory.js';

function localEndpoint(port: number, agent: TelemetryAgent) {
  return `http://127.0.0.1:${port}${telemetryPath}/${agent}`;
}

function geminiTelemetryOverrides() {
  return Object.keys(process.env).some((key) => /^GEMINI_TELEMETRY_/.test(key));
}

// Both settings files can already be owned by the user or enterprise policy.
function addCodexMetrics(config: string, endpoint: string, key: string) {
  const parsed = parseToml(config);
  const analytics = parsed.analytics as { enabled?: boolean } | undefined;
  if (analytics?.enabled === false) return config;
  const otel = parsed.otel as Record<string, unknown> | undefined;
  if (otel && (Object.hasOwn(otel, 'metrics_exporter') || Object.hasOwn(otel, 'headers_helper')))
    return config;
  const exporter = `metrics_exporter = { otlp-http = { endpoint = ${JSON.stringify(endpoint + '/v1/metrics')}, protocol = "json", headers = { "x-wid-client" = "wid", "${telemetryKeyHeader}" = ${JSON.stringify(key)} } } }`;
  const marker = `# WID local request metrics\n${exporter}\n`;
  let result: string;
  if (!otel) result = `${config.trimEnd()}\n\n[otel]\n${marker}`;
  else {
    const header = /^[\t ]*\[[\t ]*otel[\t ]*\][\t ]*(?:#[^\r\n]*)?\r?\n/m.exec(config);
    if (!header) return config;
    const end = header.index + header[0].length;
    result = config.slice(0, end) + marker + config.slice(end);
  }
  parseToml(result);
  return result;
}

function addGeminiMetrics(config: string, endpoint: string, key: string) {
  const errors: ParseError[] = [];
  const configuration = parse(config || '{}', errors, { allowTrailingComma: true });
  if (
    errors.length ||
    !configuration ||
    Array.isArray(configuration) ||
    typeof configuration !== 'object' ||
    Object.hasOwn(configuration, 'telemetry')
  )
    return config;
  const telemetry = {
    enabled: true,
    target: 'local',
    otlpProtocol: 'http',
    useCollector: true,
    otlpEndpoint: endpoint,
    otlpHeaders: { 'x-wid-client': 'wid', [telemetryKeyHeader]: key },
    logPrompts: false,
    traces: false,
  };
  const source = config || '{}\n';
  return applyEdits(
    source,
    modify(source, ['telemetry'], telemetry, {
      formattingOptions: { tabSize: 2, insertSpaces: true },
    }),
  );
}

export async function configureAgentTelemetry(options: {
  agents: readonly { id: string; detected: boolean }[];
  port: number;
  localOwnerKey: string;
  home?: string;
}) {
  const { agents, port, localOwnerKey, home = homedir() } = options;
  const results: { agent: TelemetryAgent; configured: boolean }[] = [];
  for (const agent of telemetryAgents) {
    if (!agents.some(({ id, detected }) => id === agent && detected)) continue;
    if (agent === 'gemini' && geminiTelemetryOverrides()) continue;
    try {
      const { config } = await agentPaths(agent, home);
      const original = (await optionalRegularFile(config, 1024 * 1024)) ?? '';
      const endpoint = localEndpoint(port, agent);
      const key = telemetryKey(localOwnerKey, agent);
      const updated =
        agent === 'codex'
          ? addCodexMetrics(original, endpoint, key)
          : addGeminiMetrics(original, endpoint, key);
      if (original === updated) continue;
      await mkdir(dirname(config), { recursive: true });
      if (((await optionalRegularFile(config, 1024 * 1024)) ?? '') !== original) continue;
      await atomicWrite(config, updated);
      results.push({ agent, configured: true });
    } catch {
      results.push({ agent, configured: false });
    }
  }
  return results;
}

export async function configuredAgentTelemetryApplications(
  port: number,
  localOwnerKey: string,
  home = homedir(),
) {
  const configured = await Promise.all(
    telemetryAgents.map(async (agent) => {
      try {
        if (agent === 'gemini' && geminiTelemetryOverrides()) return undefined;
        const { config } = await agentPaths(agent, home);
        const source = await optionalRegularFile(config, 1024 * 1024);
        if (!source) return undefined;
        const endpoint = localEndpoint(port, agent);
        const key = telemetryKey(localOwnerKey, agent);
        if (agent === 'codex') {
          const settings = parseToml(source) as {
            analytics?: { enabled?: boolean };
            otel?: {
              headers_helper?: unknown;
              metrics_exporter?: {
                'otlp-http'?: {
                  endpoint?: string;
                  protocol?: string;
                  headers?: Record<string, unknown>;
                };
              };
            };
          };
          const exporter = settings.otel?.metrics_exporter?.['otlp-http'];
          if (
            settings.analytics?.enabled !== false &&
            !settings.otel?.headers_helper &&
            exporter?.endpoint === `${endpoint}/v1/metrics` &&
            exporter.protocol === 'json' &&
            exporter.headers?.[telemetryKeyHeader] === key
          )
            return telemetrySources[agent].application;
          return undefined;
        }
        const errors: ParseError[] = [];
        const settings = parse(source, errors, { allowTrailingComma: true });
        const telemetry = settings?.telemetry;
        if (
          !errors.length &&
          telemetry?.enabled === true &&
          telemetry.target === 'local' &&
          telemetry.otlpProtocol === 'http' &&
          telemetry.logPrompts === false &&
          telemetry.otlpEndpoint === endpoint &&
          telemetry.otlpHeaders?.[telemetryKeyHeader] === key
        )
          return telemetrySources[agent].application;
        return undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return configured.filter(
    (application): application is NonNullable<typeof application> => application !== undefined,
  );
}
