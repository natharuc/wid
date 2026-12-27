import { useState } from 'react';
import { Bot } from 'lucide-react';
import { alertTone } from './labels';
import { api, type Agent } from './api';
import { formatInstant, timeAgo } from './format';
import { useService } from './live';
import { AgentIcon, Empty, Loading, PageHeader, Panel, Problem } from './parts';
import { useResource } from './useResource';

export function AgentsPage() {
  const { timezone, revision } = useService();
  const agents = useResource<Agent[]>('agents', revision);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const toggle = async (agent: Agent) => {
    setBusy(agent.id);
    setNotice('');
    setError('');
    try {
      await api(`agents/${agent.id}`, { method: 'PUT', body: { enabled: !agent.enabled } });
      setNotice(
        agent.enabled
          ? `${agent.name} no longer uses WID.`
          : `${agent.name} can use WID. Open a new session of ${agent.name} to connect it.`,
      );
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy('');
      agents.reload();
    }
  };
  const detected = agents.data?.filter((agent) => agent.detected || agent.enabled) ?? [];
  const others = agents.data?.filter((agent) => !agent.detected && !agent.enabled) ?? [];
  const list = (items: Agent[]) => (
    <ul className="divide-y divide-base-content/15">
      {items.map((agent) => (
        <AgentRow
          key={agent.id}
          agent={agent}
          timezone={timezone}
          busy={!!busy}
          toggle={() => void toggle(agent)}
        />
      ))}
    </ul>
  );
  return (
    <>
      <PageHeader title="Agents" />
      {agents.error && <Problem message={agents.error} retry={agents.reload} />}
      {error && <Problem message={error} />}
      {notice && (
        <p role="status" className={`alert ${alertTone.good}`}>
          {notice}
        </p>
      )}
      {agents.loading && <Loading label="Looking for agents…" />}
      {agents.data && (
        <Panel title="On this computer" icon={Bot} className="max-w-3xl">
          {detected.length ? (
            list(detected)
          ) : (
            <Empty icon={Bot} title="No supported agent was found">
              WID works with Codex, Claude Code, Cursor, GitHub Copilot, Gemini CLI and OpenCode.
            </Empty>
          )}
          <p className="text-xs text-base-content/70">
            Turning on an agent adds WID to its MCP configuration and, for Codex and Claude Code, a
            marked block to its global instructions. Turning it off removes only that.
          </p>
          {others.length > 0 && (
            <details>
              <summary className="cursor-pointer py-1 text-sm text-base-content/70">
                Not found ({others.length})
              </summary>
              <div className="mt-3">{list(others)}</div>
            </details>
          )}
        </Panel>
      )}
    </>
  );
}

function AgentRow({
  agent,
  timezone,
  busy,
  toggle,
}: {
  agent: Agent;
  timezone: string;
  busy: boolean;
  toggle: () => void;
}) {
  return (
    <li className="flex items-center gap-4 py-3 first:pt-0 last:pb-0">
      <AgentIcon agent={agent.id} large />
      <div className="min-w-0 flex-1 space-y-0.5">
        <h3 className="font-medium">{agent.name}</h3>
        <p
          className="text-sm text-base-content/80"
          title={agent.lastRecordAt ? formatInstant(agent.lastRecordAt, timezone) : undefined}
        >
          {agent.lastRecordAt
            ? `Last record ${timeAgo(agent.lastRecordAt)}`
            : agent.enabled
              ? 'No records yet'
              : agent.description}
        </p>
        <p className="text-xs break-all text-base-content/70">{agent.configPath}</p>
      </div>
      <input
        type="checkbox"
        role="switch"
        className="toggle toggle-success shrink-0"
        aria-label={`Use WID in ${agent.name}`}
        checked={agent.enabled}
        disabled={busy}
        onChange={toggle}
      />
    </li>
  );
}
