import type { ReactNode } from 'react';
import { alertTone } from './labels';
import { useNetworkReport } from './useNetworkReport';

export function NetworkPurgeConfirmation<Preview>({
  path,
  describe,
  cancel,
  confirm,
  action,
  busy,
}: {
  path: string;
  describe: (preview: Preview) => ReactNode;
  cancel: () => void;
  confirm: () => Promise<void>;
  action: string;
  busy: boolean;
}) {
  const preview = useNetworkReport<Preview>(path);
  return (
    <div className={`alert text-sm ${alertTone.warning}`}>
      <div className="space-y-3">
        {preview.loading && <p role="status">Loading removal preview…</p>}
        {preview.failed && <p role="alert">Could not load the removal preview.</p>}
        {preview.data && <p>{describe(preview.data)}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-sm" onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-error btn-sm"
            onClick={() => void confirm()}
            disabled={busy || preview.loading || preview.failed}
          >
            {action}
          </button>
        </div>
      </div>
    </div>
  );
}
