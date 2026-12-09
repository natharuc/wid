import { useEffect, useRef, useState } from 'react';
import {
  exportNetworkFindings,
  NetworkAccessError,
  NetworkConflictError,
  writeNetworkResource,
} from './network-api';

export function useNetworkWrite(lock: (message: string) => void, accessKey: string) {
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => pending.current?.abort(), []);

  async function perform(action: (signal: AbortSignal) => Promise<void>, errorMessage: string) {
    if (pending.current) return false;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
      return !controller.signal.aborted;
    } catch (failure) {
      if (controller.signal.aborted) return false;
      if (failure instanceof NetworkAccessError) lock(failure.message);
      else if (failure instanceof NetworkConflictError)
        setError('This changed in another session. Review the current version and try again.');
      else setError(errorMessage);
      return false;
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function save(path: string, body: unknown, method: 'POST' | 'PUT' = 'POST') {
    return perform(
      (signal) => writeNetworkResource(accessKey, path, body, signal, method),
      'Could not save this change. Check the fields and try again.',
    );
  }
  function exportFindings() {
    return perform((signal) => exportNetworkFindings(accessKey, signal), 'Export failed.');
  }
  return { busy, error, save, exportFindings };
}
