import type { HistoryAgent } from '../src/domain/ai-history';
import type { StructuredWork, WorkEpisode, WorkEvidence } from '../src/domain/work-evidence';
import type { DigestFact } from '../src/domain/work-digest';
import type { Status, WorkEvent } from '../src/domain/work';

type Outcome = DigestFact['outcome'];

export const statusLabel: Record<Status, string> = {
  planned: 'Planned',
  active: 'In progress',
  blocked: 'Blocked',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
// The soft badges and alerts of the themes are too light to read, so the text has its own color.
export const badgeTone = {
  good: 'badge-soft badge-success text-emerald-800 dark:text-emerald-300',
  info: 'badge-soft badge-info text-sky-800 dark:text-sky-300',
  warning: 'badge-soft badge-warning text-amber-800 dark:text-amber-300',
  danger: 'badge-soft badge-error text-red-800 dark:text-red-300',
};
export const alertTone = {
  good: 'alert-soft alert-success text-emerald-900 dark:text-emerald-200',
  info: 'alert-soft alert-info text-sky-900 dark:text-sky-200',
  warning: 'alert-soft alert-warning text-amber-900 dark:text-amber-200',
  danger: 'alert-soft alert-error text-red-900 dark:text-red-200',
};
export const textTone = {
  warning: 'text-amber-700 dark:text-amber-400',
  danger: 'text-red-700 dark:text-red-400',
};
export const statusBadge: Record<Status, string> = {
  planned: 'badge-ghost',
  active: badgeTone.info,
  blocked: badgeTone.warning,
  completed: badgeTone.good,
  cancelled: 'badge-ghost',
};
export const kindLabel: Record<WorkEvent['kind'], string> = {
  planned: 'Intention recorded',
  started: 'Work started',
  progressed: 'Progress recorded',
  blocked: 'Blocker',
  decided: 'Decision',
  completed: 'Task completed',
  cancelled: 'Task cancelled',
  effort: 'Time recorded',
  corrected: 'Correction',
  context_changed: 'Context changed',
  references_added: 'References added',
  historical_note: 'Historical note',
  work_recorded: 'Work recorded',
};
export const outcomeLabel: Record<Outcome, string> = {
  planned: 'Planned',
  advanced: 'Advanced',
  delivered: 'Delivered',
  blocked: 'Blocked',
  cancelled: 'Cancelled',
  recorded: 'Earlier record',
};
export const actorLabel: Record<StructuredWork['actor'], string> = {
  human: 'You',
  agent: 'Agent',
  joint: 'You and AI',
  unknown: 'Actor unknown',
};
export const evidenceLabel: Record<WorkEvidence['kind'], string> = {
  human_message: 'User message',
  agent_message: 'Agent message',
  tool_result: 'Tool result',
  user_report: 'User report',
};
export const phaseLabel: Record<WorkEpisode['phase'], string> = {
  definition: 'Definition',
  review: 'Review',
  decision: 'Decision',
  validation: 'Validation',
  execution: 'Execution',
  other: 'Other participation',
};
export const effortLabel = {
  human_estimated: 'Human estimate',
  human_measured: 'Measured human time',
  agent_run: 'Agent runtime',
  wait: 'Waiting',
} as const;

const agentNames: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  copilot: 'GitHub Copilot',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  vscode: 'GitHub Copilot in VS Code',
};
export const agentName = (agent: string) => agentNames[agent] ?? agent;
// GitHub Copilot keeps the conversations of its CLI and of VS Code in different files.
export const sourceName = (agent: HistoryAgent) =>
  agent === 'copilot' ? 'GitHub Copilot CLI' : agentName(agent);
export const agentIcon = (agent: string) =>
  agent in agentNames ? `/agents/${agent === 'vscode' ? 'copilot' : agent}.svg` : undefined;
