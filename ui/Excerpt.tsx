import type { TextSegment } from '../src/domain/search';

export function Excerpt({ segments }: { segments: TextSegment[] }) {
  return segments.map(({ text, match }, index) =>
    match ? (
      <mark key={index} className="rounded-xs bg-amber-200 px-0.5 text-black">
        {text}
      </mark>
    ) : (
      text
    ),
  );
}
