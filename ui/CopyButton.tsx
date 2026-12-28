import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function CopyButton({
  label,
  text,
  disabled = false,
}: {
  label: string;
  text: () => string;
  disabled?: boolean;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = () =>
    navigator.clipboard.writeText(text()).then(
      () => setState('copied'),
      () => setState('failed'),
    );
  return (
    <button
      type="button"
      className="btn btn-sm bg-base-100"
      disabled={disabled}
      onClick={() => void copy()}
    >
      {state === 'copied' ? (
        <Check size={15} aria-hidden="true" />
      ) : (
        <Copy size={15} aria-hidden="true" />
      )}
      <span aria-live="polite">
        {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : label}
      </span>
    </button>
  );
}
