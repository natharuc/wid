import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { WorkEvent } from './api';
import { formatDay, formatInstant } from './format';
import { agentName, evidenceLabel, phaseLabel } from './labels';
import { useResource } from './useResource';

// The summary of a day carries no evidence, so the complete record is read only when it is opened.
export function RecordEvidence({
  eventId,
  evidenceCount,
  timezone,
}: {
  eventId: number;
  evidenceCount: number;
  timezone: string;
}) {
  const [open, setOpen] = useState(false);
  const record = useResource<WorkEvent>(open ? `events/${eventId}` : undefined);
  return (
    <details className="text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="w-fit cursor-pointer py-1 text-xs text-base-content/70 hover:text-base-content">
        {evidenceCount ? `Evidence (${evidenceCount})` : 'Source record'}
      </summary>
      {record.loading && (
        <p role="status" className="py-2 text-xs">
          Loading…
        </p>
      )}
      {record.error && (
        <p role="alert" className="py-2 text-xs">
          {record.error}
        </p>
      )}
      {record.data && <EvidenceContent event={record.data} timezone={timezone} />}
    </details>
  );
}

export function EvidenceContent({ event, timezone }: { event: WorkEvent; timezone: string }) {
  const { work } = event;
  return (
    <div className="mt-2 space-y-3 border-l-2 border-base-content/15 pl-4">
      {work ? (
        <ul className="space-y-3">
          {work.evidence.map((item) => (
            <li key={item.id} className="space-y-0.5">
              <p className="text-xs font-medium text-base-content/70">
                {evidenceLabel[item.kind]} ·{' '}
                {item.occurredAt
                  ? formatInstant(item.occurredAt, timezone)
                  : item.day
                    ? `${formatDay(item.day)}, time not provided`
                    : 'original time not provided'}
              </p>
              <p className="leading-relaxed break-words whitespace-pre-wrap">{item.summary}</p>
              {item.sourceId && (
                <p className="text-xs break-all text-base-content/70">Source: {item.sourceId}</p>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="leading-relaxed break-words whitespace-pre-wrap">{event.note}</p>
      )}
      {work?.episode && (
        <p className="text-xs text-base-content/70">
          {phaseLabel[work.episode.phase]}
          {work.episode.window &&
            `, conversation from ${formatInstant(work.episode.window.startedAt, timezone)} to ${formatInstant(work.episode.window.endedAt, timezone)}. This window is not a measured human duration.`}
        </p>
      )}
      {event.references?.map((reference) => (
        <a
          key={reference.url}
          href={reference.url}
          target="_blank"
          rel="noopener noreferrer"
          className="link mr-3 inline-flex items-center gap-1 break-words"
        >
          {reference.label}
          <ArrowUpRight size={12} aria-hidden="true" className="shrink-0" />
        </a>
      ))}
      <RecordIdentity event={event} timezone={timezone} />
    </div>
  );
}

export function RecordIdentity({ event, timezone }: { event: WorkEvent; timezone: string }) {
  const { source, work } = event;
  const rows = [
    ['Record', `#${event.id}`],
    ['Corrects', event.correctsEventId && `#${event.correctsEventId}`],
    ['Conversation', source.sessionId],
    ['Chat', source.chatUrl],
    ...(work?.evidence.map((item) => ['Evidence', item.id]) ?? []),
    ['Episode', work?.episode?.id],
  ].filter(([, value]) => value);
  return (
    <details className="text-xs text-base-content/70">
      <summary className="w-fit cursor-pointer py-1">
        Recorded by {agentName(source.agent)} on {formatInstant(event.recordedAt, timezone)}
      </summary>
      <dl className="mt-1 space-y-0.5">
        {rows.map(([name, value], index) => (
          <div key={index} className="flex gap-2">
            <dt className="shrink-0">{name}</dt>
            <dd className="break-all">{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
