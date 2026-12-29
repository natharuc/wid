import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api, type ServiceStatus } from './api';
import { RequestError } from './session';

export type Connection = 'connecting' | 'online' | 'offline' | 'checking' | 'denied';
interface Live {
  status?: ServiceStatus;
  connection: Connection;
  problem: string;
  // The server runs another version than the one that sent this page.
  updated: boolean;
  refresh: () => Promise<void>;
}
export const LiveStatus = createContext<Live | undefined>(undefined);

// What WID said about this browser. Any other failure means that it did not answer.
const refusals: Record<number, Connection> = { 403: 'denied', 503: 'checking' };
export const connectionAfter = (error: Error): Connection =>
  (error instanceof RequestError && refusals[error.status]) || 'offline';

// One small request tells whether anything changed. Pages load data again only when it did.
export function LiveProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ServiceStatus>();
  const [connection, setConnection] = useState<Connection>('connecting');
  const [problem, setProblem] = useState('');
  const firstVersion = useRef<string>(undefined);
  const active = useRef<Promise<void>>(undefined);
  // Texts such as "5 minutes ago" move on without new data.
  const [minute, setMinute] = useState(0);

  const refresh = useCallback(() => {
    active.current ??= api<ServiceStatus>('status')
      .then(
        (next) => {
          firstVersion.current ??= next.version;
          setStatus((previous) =>
            previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
          );
          setConnection('online');
          setProblem('');
        },
        (error: Error) => {
          setConnection(connectionAfter(error));
          setProblem(error.message);
        },
      )
      .finally(() => {
        active.current = undefined;
      });
    return active.current;
  }, []);

  const wait = connection === 'online' ? 10_000 : 4_000;
  useEffect(() => {
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      setMinute(Math.floor(Date.now() / 60_000));
      void refresh();
    };
    check();
    const timer = window.setInterval(check, wait);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [refresh, wait]);

  const updated = !!status && !!firstVersion.current && status.version !== firstVersion.current;
  const value = useMemo(
    () => ({ status, connection, problem, updated, refresh }),
    [status, connection, problem, updated, refresh, minute],
  );
  return <LiveStatus.Provider value={value}>{children}</LiveStatus.Provider>;
}

export function useLive(): Live {
  const live = useContext(LiveStatus);
  if (!live) throw new Error('LiveProvider required');
  return live;
}
// Undefined where no provider watches the service.
export const useConnection = () => useContext(LiveStatus)?.connection;
// For pages, which are only shown after the first answer.
export function useService(): ServiceStatus {
  const { status } = useLive();
  if (!status) throw new Error('WID status required');
  return status;
}
