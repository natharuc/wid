import { ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import type { PromptProtectionAgent } from '../src/domain/content-alert';
import type { PromptChecks } from './api';
import { formatInstant, timeAgo } from './format';
import { agentName } from './labels';
import { AgentIcon, Panel } from './parts';
import { useService } from './live';
import { usePolling, useResource } from './useResource';

type Check = PromptChecks[PromptProtectionAgent];
export const checkedAgents = (checks: PromptChecks) =>
  Object.entries(checks) as [PromptProtectionAgent, Check][];

// Being turned on is not enough: an agent skips the check without a word when it is not connected.
export function checkState({ mode, checkedAt }: Check) {
  if (mode === 'off') return { icon: ShieldOff, color: 'text-base-content/60', text: 'Off' };
  if (!checkedAt)
    return {
      icon: ShieldAlert,
      color: 'text-amber-600 dark:text-amber-400',
      text: 'On, but no prompt was checked yet',
    };
  return {
    icon: ShieldCheck,
    color: 'text-emerald-600 dark:text-emerald-400',
    text: `Last prompt checked ${timeAgo(checkedAt)}`,
  };
}
const modeText = {
  off: 'Prompts are sent without a check.',
  alert: 'Warns about sensitive content before a prompt is sent.',
  'block-critical': 'Blocks prompts that contain credentials and warns about the rest.',
} satisfies Record<Check['mode'], string>;

const commands = ['claude alert', 'claude block-critical', 'codex alert', 'codex block-critical'];

export function PromptChecksPanel({ timezone }: { timezone: string }) {
  const { command } = useService();
  const checks = useResource<PromptChecks>('prompt-checks');
  usePolling(checks.reload);
  if (!checks.data) return null;
  return (
    <Panel title="Checks before sending">
      <ul className="space-y-4 text-sm">
        {checkedAgents(checks.data).map(([agent, check]) => {
          const { icon: Glyph, color, text } = checkState(check);
          return (
            <li key={agent} className="flex gap-3">
              <span className="mt-0.5">
                <AgentIcon agent={agent} />
              </span>
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">{agentName(agent)}</p>
                <p
                  className="flex items-center gap-1.5"
                  title={check.checkedAt ? formatInstant(check.checkedAt, timezone) : undefined}
                >
                  <Glyph size={15} aria-hidden="true" className={`shrink-0 ${color}`} />
                  {text}
                </p>
                <p className="text-xs text-base-content/70">{modeText[check.mode]}</p>
              </div>
            </li>
          );
        })}
      </ul>
      <details className="text-sm">
        <summary className="w-fit cursor-pointer py-1 text-base-content/70">Change</summary>
        <div className="mt-2 space-y-2 text-base-content/80">
          <p>Run one of these in a terminal, then open a new session of the agent:</p>
          <ul className="space-y-2">
            {commands.map((mode) => (
              <li key={mode}>
                <code className="block rounded-field bg-base-200 px-3 py-2 text-xs wrap-anywhere">
                  {command} security {mode}
                </code>
              </li>
            ))}
          </ul>
          <p>Only the text of the prompt is checked. Files that an agent reads are not.</p>
        </div>
      </details>
    </Panel>
  );
}
