import { useCallback, useEffect, useRef, useState } from 'react';
import {
  exportNetworkSummary,
  NetworkAccessError,
  networkSnapshots,
  networkStatus,
  updateNetworkCollection,
  type NetworkCommand,
  type NetworkSnapshot,
  type NetworkStatus,
} from './network-api';

export function useNetworkSession(
  accessKey: string,
  initialStatus: NetworkStatus,
  lock: (message: string) => void,
) {
  const [status, setStatus] = useState(initialStatus);
  const [snapshots, setSnapshots] = useState<NetworkSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const currentRead = useRef<AbortController | null>(null);
  const currentAction = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const [nextStatus, nextSnapshots] = await Promise.all([
          networkStatus(accessKey, signal),
          networkSnapshots(accessKey, signal),
        ]);
        if (signal.aborted) return;
        setStatus(nextStatus);
        setSnapshots(nextSnapshots);
        setRefreshError('');
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof NetworkAccessError) lock(error.message);
        else setRefreshError('Could not refresh network observations.');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [accessKey, lock],
  );

  const refresh = useCallback(async () => {
    if (currentAction.current || currentRead.current) return;
    const controller = new AbortController();
    currentRead.current = controller;
    try {
      await load(controller.signal);
    } finally {
      if (currentRead.current === controller) currentRead.current = null;
    }
  }, [load]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => {
      window.clearInterval(timer);
      currentRead.current?.abort();
      currentRead.current = null;
      currentAction.current?.abort();
      currentAction.current = null;
    };
  }, [refresh]);

  async function run(action: NetworkCommand | { action: 'export' }) {
    if (currentAction.current) return false;
    const controller = new AbortController();
    currentAction.current = controller;
    currentRead.current?.abort();
    const { signal } = controller;
    setBusy(true);
    setNotice('');
    try {
      if (action.action === 'export') await exportNetworkSummary(accessKey, signal);
      else {
        await updateNetworkCollection(accessKey, action, signal);
        if (action.action === 'purge') setSnapshots([]);
      }
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      if (error instanceof NetworkAccessError) lock(error.message);
      else
        setNotice(action.action === 'export' ? 'Export failed.' : 'Could not update collection.');
      return false;
    } finally {
      if (!signal.aborted) {
        await load(signal);
        if (!signal.aborted) setBusy(false);
      }
      if (currentAction.current === controller) currentAction.current = null;
    }
  }

  return { status, snapshots, loading, busy, notice, refreshError, refresh, run };
}
