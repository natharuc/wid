import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileText, Pilcrow } from 'lucide-react';
import { NetworkAccessError, checkLocalText, type ProtectionFinding } from './network-api';

const maximumInputBytes = 64 * 1024;
type CheckMode = 'text' | 'file';

async function readSelectedFile(file: File) {
  if (file.size > maximumInputBytes) throw new Error('The file exceeds the 64 KiB limit.');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (text.includes('\u0000')) throw new Error();
    return text;
  } catch {
    throw new Error('Choose a readable UTF-8 text file.');
  }
}

export function LocalProtectionCheck({
  accessKey,
  lock,
}: {
  accessKey: string;
  lock: (message: string) => void;
}) {
  const textInput = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [mode, setMode] = useState<CheckMode>('text');
  const [findings, setFindings] = useState<ProtectionFinding[]>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const file = fileInput.current?.files?.item(0);
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setFindings(undefined);
    setError('');
    setChecking(true);
    try {
      let text: string;
      try {
        if (mode === 'file' && !file) throw new Error('Choose a UTF-8 text file.');
        text = file ? await readSelectedFile(file) : (textInput.current?.value ?? '');
        if (!text.trim()) throw new Error('Enter or select text to check.');
        if (new TextEncoder().encode(text).byteLength > maximumInputBytes)
          throw new Error('Text exceeds the 64 KiB limit.');
      } catch (inputError) {
        if (!signal.aborted) setError((inputError as Error).message);
        return;
      }
      if (signal.aborted) return;
      const result = await checkLocalText(accessKey, text, signal);
      if (signal.aborted) return;
      if (textInput.current) textInput.current.value = '';
      if (fileInput.current) fileInput.current.value = '';
      setFindings(result);
    } catch (failure) {
      if (signal.aborted) return;
      if (failure instanceof NetworkAccessError) lock(failure.message);
      else setError('The text check failed. Try again.');
    } finally {
      if (!signal.aborted) setChecking(false);
      request.current = null;
    }
  }

  function selectMode(next: CheckMode) {
    setMode(next);
    setError('');
    setFindings(undefined);
  }

  return (
    <section className="card bg-base-100 border border-base-300">
      <form className="card-body p-4 sm:p-6 gap-3" onSubmit={submit} autoComplete="off">
        <h2 className="card-title text-base">Check before sharing</h2>
        <p className="text-sm text-base-content/70">
          Check pasted text or a UTF-8 text file up to 64 KiB. WID reports pattern matches by
          category, then clears the input.
        </p>
        <div className="join">
          <button
            type="button"
            className={`btn btn-sm join-item ${mode === 'text' ? 'btn-active' : 'btn-outline'}`}
            aria-pressed={mode === 'text'}
            disabled={checking}
            onClick={() => selectMode('text')}
          >
            <Pilcrow size={15} aria-hidden="true" />
            Paste text
          </button>
          <button
            type="button"
            className={`btn btn-sm join-item ${mode === 'file' ? 'btn-active' : 'btn-outline'}`}
            aria-pressed={mode === 'file'}
            disabled={checking}
            onClick={() => selectMode('file')}
          >
            <FileText size={15} aria-hidden="true" />
            Select file
          </button>
        </div>
        {mode === 'text' ? (
          <label className="fieldset">
            <span className="fieldset-legend">Text to check</span>
            <textarea
              ref={textInput}
              className="textarea w-full min-h-24"
              maxLength={maximumInputBytes}
              spellCheck={false}
              autoComplete="off"
              readOnly={checking}
              required
            />
          </label>
        ) : (
          <label className="fieldset">
            <span className="fieldset-legend">UTF-8 text file</span>
            <input
              ref={fileInput}
              className="file-input w-full"
              type="file"
              disabled={checking}
              required
            />
          </label>
        )}
        <div className="card-actions">
          <button className="btn btn-outline" disabled={checking}>
            {checking ? 'Checking…' : mode === 'text' ? 'Check text' : 'Check file'}
          </button>
        </div>
        {error && (
          <p className="alert alert-error alert-soft text-sm" role="alert">
            {error}
          </p>
        )}
        {findings && <ProtectionFindings findings={findings} />}
      </form>
    </section>
  );
}

function ProtectionFindings({ findings }: { findings: ProtectionFinding[] }) {
  if (findings.length === 0) {
    return (
      <p className="text-sm" role="status">
        No configured patterns matched.
      </p>
    );
  }
  return (
    <div className="alert alert-warning alert-soft text-sm" aria-live="polite">
      <div>
        <p className="font-medium">Review these matches before sharing.</p>
        <ul className="list-disc pl-5 mt-2 space-y-1">
          {findings.map((finding) => (
            <li key={finding.ruleId}>
              <span className="capitalize">{findingCategory(finding.category)}</span>
              {' · '}
              {finding.count} {finding.count === 1 ? 'match' : 'matches'} · {finding.confidence}{' '}
              confidence
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function findingCategory(category: string) {
  if (category === 'cpf' || category === 'cnpj') return category.toUpperCase();
  return category.replace(/[_-]/g, ' ');
}
