import { networkApplicationNameSchema } from './network-snapshot.js';

interface AgentDetection {
  id: string;
  detected: boolean;
  enabled: boolean;
}

const dedicatedAgentProcesses: ReadonlyMap<string, readonly string[]> = new Map([
  ['codex', ['codex']],
  ['claude', ['claude']],
  ['cursor', ['cursor']],
  ['opencode', ['opencode', 'opencode-cli']],
]);

// Gemini's npm command runs under Node. Copilot's Windows name is shared with other products.
const distinguishableProcesses = new Set([
  ...Array.from(dedicatedAgentProcesses.values()).flat(),
  'chatgpt',
  'gemini',
  'deepseek',
  'perplexity',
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
    for (const process of dedicatedAgentProcesses.get(agent.id) ?? []) applications.add(process);
  }
  for (const executable of detectedExecutableNames) {
    const process = networkApplicationNameSchema.safeParse(executable);
    if (process.success && distinguishableProcesses.has(process.data))
      applications.add(process.data);
  }
  return [...applications].sort();
}
