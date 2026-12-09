import { useEffect, useState } from 'react';
import { NetworkAccessError, readNetworkResource } from './network-api';

interface ReportResult<T> {
  path: string;
  data?: T;
  failed: boolean;
}

export function useNetworkReport<T>(
  accessKey: string,
  path: string,
  lock: (message: string) => void,
  revision?: string,
) {
  const [result, setResult] = useState<ReportResult<T>>();
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active: AbortController | undefined;
    async function load() {
      if (active) return;
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      try {
        const data = await readNetworkResource<T>(accessKey, path, signal);
        if (!signal.aborted) setResult({ path, data, failed: false });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof NetworkAccessError) lock(error.message);
        else
          setResult((previous) => ({
            path,
            data: previous?.path === path ? previous.data : undefined,
            failed: true,
          }));
      } finally {
        active = undefined;
      }
    }
    void load();
    const poll = window.setInterval(() => void load(), 20_000);
    return () => {
      window.clearInterval(poll);
      active?.abort();
    };
  }, [accessKey, path, lock, reload, revision]);
  const current = result?.path === path ? result : undefined;
  return {
    data: current?.data,
    failed: current?.failed === true,
    loading: !current,
    refresh: () => setReload((version) => version + 1),
  };
}
