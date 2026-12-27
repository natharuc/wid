import type { ContextSummary } from '../src/domain/context';
import { contextKey } from '../src/domain/context';

export function ContextFilter({
  contexts,
  value,
  onChange,
}: {
  contexts: ContextSummary[];
  value: string;
  onChange: (value: string) => void;
}) {
  const known = contexts.find((item) => contextKey(item.name) === contextKey(value));
  return (
    <label className="flex items-center gap-2">
      <span className="hidden text-sm text-base-content/70 xl:inline">Context</span>
      <select
        className={`select w-full sm:w-auto sm:max-w-64 ${value ? 'select-primary' : ''}`}
        aria-label="Work context"
        value={known?.name ?? value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">All contexts</option>
        {value && !known && <option value={value}>{value} (0)</option>}
        {contexts.map((context) => (
          <option value={context.name} key={contextKey(context.name)}>
            {context.name} ({context.taskCount})
          </option>
        ))}
      </select>
    </label>
  );
}
