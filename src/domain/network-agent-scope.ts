import { networkApplicationNameSchema } from './network-snapshot.js';

interface AgentDetection {
  id: string;
  detected: boolean;
  enabled: boolean;
}

const supportedAgentScopes: ReadonlyMap<string, readonly string[]> = new Map([
  ['codex', ['codex']],
  ['claude', ['claude']],
  ['cursor', ['cursor']],
  ['opencode', ['opencode', 'opencode-cli']],
  ['gemini', ['gemini-cli']],
  ['copilot', ['github-copilot']],
]);

// Shared host names are never sufficient evidence for the reserved CLI scopes.
const distinguishableProcesses = new Set([
  'codex',
  'claude',
  'cursor',
  'opencode',
  'opencode-cli',
  'chatgpt',
  'gemini',
  'deepseek',
  'perplexity',
  'replit',
  'ollama',
  'ollama app',
  'lm studio',
  'llmster',
]);

export function suggestAgentApplications(
  agents: readonly AgentDetection[],
  detectedExecutableNames: readonly string[] = [],
): string[] {
  const applications = new Set<string>();
  for (const agent of agents) {
    if (!agent.detected && !agent.enabled) continue;
    for (const scope of supportedAgentScopes.get(agent.id) ?? []) applications.add(scope);
  }
  for (const executable of detectedExecutableNames) {
    const process = networkApplicationNameSchema.safeParse(executable);
    if (process.success && distinguishableProcesses.has(process.data))
      applications.add(process.data);
  }
  return [...applications].sort();
}
