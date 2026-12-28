import type { Digest } from './api';
import { CopyButton } from './CopyButton';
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

export const CopySummary = ({ digest, time }: { digest: Digest; time?: DayTime }) => (
  <CopyButton
    label="Copy summary"
    text={() => summaryText(digest, time)}
    disabled={!digest.items.length}
  />
);
