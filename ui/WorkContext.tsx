import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { CONTEXT_STORAGE_KEY, scopedPath, selectedContext } from './context-scope';
import { usePlace } from './router';

interface WorkScope {
  context: string;
  href: (path: string) => string;
}
const WorkContext = createContext<WorkScope | undefined>(undefined);
const saved = () => {
  try {
    return localStorage.getItem(CONTEXT_STORAGE_KEY);
  } catch {
    return null;
  }
};

// The address decides the context. Pages without one keep the last selection.
export function WorkContextProvider({ children }: { children: ReactNode }) {
  const { search } = usePlace();
  const [selection, setSelection] = useState(saved);
  const context = selectedContext(search, selection);
  useEffect(() => {
    setSelection(context);
    try {
      localStorage.setItem(CONTEXT_STORAGE_KEY, context);
    } catch {
      // The address preserves the scope without storage.
    }
  }, [context]);
  const href = useCallback((path: string) => scopedPath(path, context), [context]);
  const value = useMemo(() => ({ context, href }), [context, href]);
  return <WorkContext.Provider value={value}>{children}</WorkContext.Provider>;
}
export function useWorkContext(): WorkScope {
  const scope = useContext(WorkContext);
  if (!scope) throw new Error('WorkContextProvider required');
  return scope;
}
