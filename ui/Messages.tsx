import { useEffect, useRef, useState } from 'react';
import { MessageCircle } from 'lucide-react';
import { api, withQuery, type TaskDetail } from './api';
import { formatInstant, plural } from './format';
import { agentName } from './labels';
import { AgentIcon, Panel, Problem } from './parts';

// What the agents on a task wrote to each other. The first one to write is on the left.
export function Messages({
  path,
  page,
  timezone,
}: {
  path: string;
  page: TaskDetail['messages'];
  timezone: string;
}) {
  const [older, setOlder] = useState<TaskDetail['messages']>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const known = new Set(page.messages.map(({ id }) => id));
  // After many new messages the two parts no longer meet, and the button brings back the others.
  const kept = older?.messages.some(({ id }) => known.has(id)) ? older : undefined;
  const messages = [...(kept?.messages ?? []).filter(({ id }) => !known.has(id)), ...page.messages];
  const { earlier } = kept ?? page;
  const newest = messages.at(-1)?.id;
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [newest]);
  if (!messages.length) return null;
  const first = messages[0].source.agent;
  const showEarlier = async () => {
    setBusy(true);
    setError('');
    try {
      const { messages: found, earlier: left } = await api<TaskDetail['messages']>(
        withQuery(`${path}/messages`, { before: messages[0].id, limit: 50 }),
      );
      setOlder({ ...page, messages: [...found, ...messages], earlier: left });
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel
      title="Messages between agents"
      icon={MessageCircle}
      aside={
        <span className="text-sm text-base-content/70">
          {plural(messages.length + earlier, 'message')}
        </span>
      }
    >
      <div
        ref={box}
        role="region"
        aria-label="Messages between agents"
        tabIndex={0}
        className="max-h-128 overflow-y-auto pe-2"
      >
        {earlier > 0 && (
          <button
            type="button"
            className="btn btn-sm mx-auto mb-2 flex"
            disabled={busy}
            onClick={() => void showEarlier()}
          >
            {busy && <span className="loading loading-spinner loading-xs" />}
            Show earlier messages
          </button>
        )}
        {error && <Problem message={error} />}
        <ol>
          {messages.map(({ id, source, sentAt, text }) => (
            <li key={id} className={`chat ${source.agent === first ? 'chat-start' : 'chat-end'}`}>
              <div className="chat-image">
                <AgentIcon agent={source.agent} />
              </div>
              <div className="chat-header text-base-content/70">
                <span className="font-medium">{agentName(source.agent)}</span>
                <time dateTime={sentAt}>{formatInstant(sentAt, timezone)}</time>
              </div>
              <p className="chat-bubble max-w-prose bg-base-200 text-sm leading-relaxed break-words whitespace-pre-wrap text-base-content">
                {text}
              </p>
            </li>
          ))}
        </ol>
      </div>
    </Panel>
  );
}
