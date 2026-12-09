import { useCallback, useEffect, useRef, useState } from 'react';
import {
  exportNetworkSummary,
  NetworkConflictError,
  networkSnapshots,
  networkStatus,
  updateNetworkCollection,
  type NetworkCommand,
  type NetworkSnapshot,
  type NetworkStatus,
} from './network-api';

export function useNetworkSession(includeSnapshots = true) {
  const [status, setStatus] = useState<NetworkStatus>();
  const [snapshots, setSnapshots] = useState<NetworkSnapshot[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [collectionRevision, setCollectionRevision] = useState(0);
  const currentRead = useRef<AbortController | null>(null);
  const currentAction = useRef<AbortController | null>(null);

  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const [nextStatus, nextSnapshots] = await Promise.all([
          networkStatus(signal),
          includeSnapshots ? networkSnapshots(signal) : [],
        ]);
        if (signal.aborted) return;
        setStatus(nextStatus);
        setSnapshots(nextSnapshots);
        setRefreshError('');
      } catch {
        if (!signal.aborted) setRefreshError('Could not refresh network observations.');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [includeSnapshots],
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
      if (action.action === 'export') await exportNetworkSummary(signal);
      else {
        await updateNetworkCollection(action, signal);
        if (action.action === 'purge') setSnapshots([]);
        if (!signal.aborted) setCollectionRevision((revision) => revision + 1);
      }
      return !signal.aborted;
    } catch (error) {
      if (signal.aborted) return false;
      if (error instanceof NetworkConflictError)
        setNotice('Collection state changed. Review the updated settings.');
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

  return {
    status,
    snapshots,
    loading,
    busy,
    notice,
    refreshError,
    collectionRevision,
    refresh,
    run,
  };
}
