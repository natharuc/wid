import type { HistoryAgent, UsageAmounts } from './ai-history.js';

type Amount = keyof UsageAmounts;

// Token counts that an agent leaves out of its files. They are unknown, not zero.
const unsaved: Partial<Record<HistoryAgent, readonly Amount[]>> = {
  copilot: ['input', 'cached'],
  vscode: ['input', 'cached', 'output'],
};
export const savesAmount = (agent: HistoryAgent, amount: Amount) =>
  !unsaved[agent]?.includes(amount);
// Without any use, zero is a fact.
export const anySaves = (agents: readonly HistoryAgent[], amount: Amount) =>
  !agents.length || agents.some((agent) => savesAmount(agent, amount));

// Most used first. When no agent saved the tokens it wrote, the responses decide.
export function rankUsage<T extends UsageAmounts>(items: readonly T[]) {
  const measure: 'output' | 'responses' = items.some(({ output }) => output > 0)
    ? 'output'
    : 'responses';
  return {
    measure,
    items: [...items].sort((a, b) => b[measure] - a[measure] || b.responses - a.responses),
  };
}
