import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { Digest } from './api';
import { fullDay, humanTime } from './format';
import { outcomeLabel } from './labels';

// Plain Markdown, ready for a daily meeting, a message or a time sheet.
export interface DayTime {
  humanMinutes: number;
  minutes: { human_estimated: number };
}
export function summaryText(digest: Digest, time?: DayTime) {
  const recorded = time?.humanMinutes
    ? `, ${humanTime(time.humanMinutes, time.minutes.human_estimated)} of human time`
    : '';
  return [
    `**${fullDay(digest.day)}**${recorded}`,
    '',
    ...digest.items.flatMap((item) => [
      `- ${item.title} (${item.context})`,
      ...item.facts.map(
        (fact) => `  - ${outcomeLabel[fact.outcome]}: ${fact.summary.replace(/\s*\n\s*/g, ' ')}`,
      ),
    ]),
    '',
  ].join('\n');
}

export function CopySummary({ digest, time }: { digest: Digest; time?: DayTime }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = () =>
    navigator.clipboard.writeText(summaryText(digest, time)).then(
      () => setState('copied'),
      () => setState('failed'),
    );
  return (
    <button
      type="button"
      className="btn btn-sm bg-base-100"
      disabled={!digest.items.length}
      onClick={() => void copy()}
    >
      {state === 'copied' ? (
        <Check size={15} aria-hidden="true" />
      ) : (
        <Copy size={15} aria-hidden="true" />
      )}
      <span aria-live="polite">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : 'Copy summary'}
      </span>
    </button>
  );
}
