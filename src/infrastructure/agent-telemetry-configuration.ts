import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { parse, type ParseError } from 'jsonc-parser';
import { WorkError } from '../domain/work.js';
import {
  telemetryAgents,
  telemetrySources,
  type TelemetryAgent,
} from '../domain/ai-telemetry-sources.js';
import { telemetryKey, telemetryKeyHeader, telemetryPath } from './ai-call-telemetry-access.js';
import { agentPaths } from './agent-catalog.js';
import { editAgentFiles, readAgentFile } from './agent-files.js';
import { removeValue, setValue } from './json-settings.js';

const clientHeader = 'x-wid-client';
const metricsComment = '# WID local request metrics';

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
  const exporter = `metrics_exporter = { otlp-http = { endpoint = ${JSON.stringify(endpoint + '/v1/metrics')}, protocol = "json", headers = { "${clientHeader}" = "wid", "${telemetryKeyHeader}" = ${JSON.stringify(key)} } } }`;
  const eol = config.includes('\r\n') ? '\r\n' : '\n';
  const marker = `${metricsComment}${eol}${exporter}${eol}`;
  let result: string;
  if (!otel) result = `${config.trimEnd()}${eol}${eol}[otel]${eol}${marker}`;
  else {
    const header = /^[\t ]*\[[\t ]*otel[\t ]*\][\t ]*(?:#[^\r\n]*)?\r?\n/m.exec(config);
    if (!header) return config;
    const end = header.index + header[0].length;
    result = config.slice(0, end) + marker + config.slice(end);
  }
  // Text that only looks like the table must not receive the metrics.
  const { otel: updated, ...rest } = parseToml(result) as { otel?: Record<string, unknown> };
  const { metrics_exporter: added, ...others } = updated ?? {};
  const same = isDeepStrictEqual({ ...rest, otel: others }, { ...parsed, otel: { ...otel } });
  return added && same ? result : config;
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
    otlpHeaders: { [clientHeader]: 'wid', [telemetryKeyHeader]: key },
    logPrompts: false,
    traces: false,
  };
  return setValue(config || '{}\n', ['telemetry'], telemetry);
}

function removeCodexMetrics(config: string) {
  const parsed = parseToml(config);
  const { metrics_exporter: exporter, ...others } = (parsed.otel ?? {}) as {
    metrics_exporter?: { 'otlp-http'?: { headers?: Record<string, unknown> } };
  };
  if (exporter?.['otlp-http']?.headers?.[clientHeader] !== 'wid') return config;
  const lines = config.split(/(?<=\n)/);
  const start = lines.findIndex((line) => /^\s*\[\s*otel\s*\]/.test(line));
  const next = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  const end = next < 0 ? lines.length : next;
  const kept = lines
    .slice(start + 1, end)
    .filter((line) => !/^\s*metrics_exporter\s*=/.test(line) && line.trim() !== metricsComment);
  const empty = !kept.some((line) => line.trim());
  const before = lines.slice(0, start);
  if (empty && before.at(-1)?.trim() === '') before.pop();
  const updated = [...before, ...(empty ? kept : [lines[start], ...kept]), ...lines.slice(end)];
  // The rest of the file has to mean the same as before.
  const { otel, ...rest } = parseToml(updated.join(''));
  if (
    start < 0 ||
    !isDeepStrictEqual({ ...rest, otel: { ...(otel as object) } }, { ...parsed, otel: others })
  )
    throw new WorkError('The metrics of WID have a layout that WID cannot remove safely.', 409);
  return updated.join('');
}

function removeGeminiMetrics(config: string) {
  const telemetry = parse(config, [], { allowTrailingComma: true })?.telemetry;
  if (telemetry?.otlpHeaders?.[clientHeader] !== 'wid') return config;
  return removeValue(config, ['telemetry']);
}

// Only the metrics that WID added itself, for its removal.
export function removeAgentTelemetry(agent: TelemetryAgent, config: string) {
  const updated = agent === 'codex' ? removeCodexMetrics(config) : removeGeminiMetrics(config);
  return updated.trim() ? updated : '';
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
      const endpoint = localEndpoint(port, agent);
      const key = telemetryKey(localOwnerKey, agent);
      const addMetrics = agent === 'codex' ? addCodexMetrics : addGeminiMetrics;
      const edit = (original: string) => addMetrics(original, endpoint, key);
      if (await editAgentFiles([{ path: config, edit }])) results.push({ agent, configured: true });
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
        const source = await readAgentFile(config);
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
