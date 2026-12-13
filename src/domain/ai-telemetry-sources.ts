export const telemetryAgents = ['codex', 'gemini'] as const;
export type TelemetryAgent = (typeof telemetryAgents)[number];

export const telemetrySources = {
  codex: {
    application: 'codex',
    service: 'Codex',
    source: 'Codex local telemetry',
    definition: 'HTTP API attempts, WebSocket requests and per-turn token usage reported by Codex',
    requestLabel: { singular: 'API or WebSocket attempt', plural: 'API or WebSocket attempts' },
  },
  gemini: {
    application: 'gemini-cli',
    service: 'Gemini CLI',
    source: 'Gemini CLI local telemetry',
    definition: 'Generation requests and token usage reported by Gemini CLI',
    requestLabel: { singular: 'generation request', plural: 'generation requests' },
  },
} as const;
