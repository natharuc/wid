import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { useConnection } from './live';
import { RequestError } from './session';

// Recent replies, so returning to a page shows its content at once while it is checked again.
const remembered = new Map<string, unknown>();
const maximumReplies = 40;
function remember(path: string, data: unknown) {
  remembered.delete(path);
  remembered.set(path, data);
  if (remembered.size > maximumReplies) remembered.delete(remembered.keys().next().value!);
}

export interface Resource<T> {
  data?: T;
  error?: string;
  // The service answered that this does not exist.
  missing?: boolean;
  loading: boolean;
  // The data belongs to the previous path and stays visible until the new reply arrives.
  stale: boolean;
  reload: () => void;
}

// Loads again when the path or the revision changes. Without a path, nothing is requested.
export function useResource<T>(
  path: string | undefined,
  revision?: string | number,
  { keep = false }: { keep?: boolean } = {},
): Resource<T> {
  const [state, setState] = useState<{
    path?: string;
    data?: T;
    error?: string;
    missing?: boolean;
  }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal }).then(
      (data) => {
        if (controller.signal.aborted) return;
        remember(path, data);
        setState({ path, data });
      },
      (error: Error) => {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          path,
          data: previous.path === path ? previous.data : (remembered.get(path) as T | undefined),
          error: error.message,
          missing: error instanceof RequestError && error.status === 404,
        }));
      },
    );
    return () => controller.abort();
  }, [path, revision, attempt]);
  const reload = useCallback(() => setAttempt((count) => count + 1), []);
  const connection = useConnection();
  const failed = state.error !== undefined;
  useEffect(() => {
    if (connection === 'online' && failed) reload();
    // Only when the service answers again. Other failures wait for the person.
  }, [connection, reload]);
  if (!path) return { loading: false, stale: false, reload };
  if (state.path === path)
    return {
      data: state.data,
      error: state.error,
      missing: state.missing,
      loading: false,
      stale: false,
      reload,
    };
  const known = remembered.get(path) as T | undefined;
  const data = known ?? (keep ? state.data : undefined);
  return {
    data,
    loading: data === undefined,
    stale: known === undefined && data !== undefined,
    reload,
  };
}

// Checks again while the page is visible, and as soon as someone returns to it.
export function usePolling(reload: () => void, wait = 60_000) {
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === 'visible') reload();
    };
    const timer = window.setInterval(check, wait);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [reload, wait]);
}

// Waits for a pause in typing before a search starts.
export function useDebounced<T>(value: T, wait = 180): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), wait);
    return () => window.clearTimeout(timer);
  }, [value, wait]);
  return settled;
}

// A search field and the search in the address, which also changes without typing.
export function useSearchText(query: string, search: (query: string) => void) {
  const [text, setText] = useState(query);
  const typed = useDebounced(text.trim(), 250);
  const sent = useRef(query);
  useEffect(() => {
    if (typed === query) return;
    sent.current = typed;
    search(typed);
    // Only typing starts a search.
  }, [typed]);
  useEffect(() => {
    // The answer to an earlier letter must not undo the letters typed after it.
    if (query === sent.current) return;
    sent.current = query;
    setText(query);
  }, [query]);
  return [text, setText] as const;
}
