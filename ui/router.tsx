import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type ReactNode,
} from 'react';

export interface Place {
  pathname: string;
  search: string;
}
export type Navigate = (href: string, options?: { replace?: boolean }) => void;

const Router = createContext<{ place: Place; navigate: Navigate } | null>(null);
const currentPlace = (): Place => ({
  pathname: window.location.pathname,
  search: window.location.search,
});

// Returns the page to open without a reload, or undefined when the browser must follow the link.
export function navigationTarget(
  href: string,
  current: string,
  event: Pick<
    MouseEvent,
    'button' | 'defaultPrevented' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'
  >,
  target?: string,
  download = false,
) {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    download ||
    (target && target.toLowerCase() !== '_self')
  )
    return undefined;
  try {
    const source = new URL(current);
    const destination = new URL(href, source);
    if (
      destination.origin !== source.origin ||
      destination.hash ||
      /^\/(?:api|mcp|assets)(?:\/|$)|\.\w+$/.test(destination.pathname)
    )
      return undefined;
    return `${destination.pathname}${destination.search}`;
  } catch {
    return undefined;
  }
}

const pageOf = (search: string) => new URLSearchParams(search).get('page');

export function RouterProvider({ children }: { children: ReactNode }) {
  const [place, setPlace] = useState(currentPlace);
  useEffect(() => {
    const restore = () => setPlace(currentPlace());
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  const navigate = useCallback<Navigate>((href, { replace = false } = {}) => {
    const { pathname, search } = window.location;
    if (href === `${pathname}${search}`) return;
    window.history[replace ? 'replaceState' : 'pushState'](null, '', href);
    const next = currentPlace();
    setPlace(next);
    if (!replace && (next.pathname !== pathname || pageOf(next.search) !== pageOf(search)))
      window.scrollTo(0, 0);
  }, []);
  const value = useMemo(() => ({ place, navigate }), [place, navigate]);
  return <Router.Provider value={value}>{children}</Router.Provider>;
}

export const usePlace = () => useContext(Router)?.place ?? currentPlace();
export function useNavigate(): Navigate {
  const router = useContext(Router);
  if (!router) throw new Error('RouterProvider required');
  return router.navigate;
}

export function Link({
  href,
  onClick,
  target,
  download,
  ...props
}: ComponentPropsWithoutRef<'a'> & { href: string }) {
  const router = useContext(Router);
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event);
    if (!router) return;
    const next = navigationTarget(
      href,
      window.location.href,
      event,
      target,
      event.currentTarget.hasAttribute('download'),
    );
    if (!next) return;
    event.preventDefault();
    router.navigate(next);
  }
  return <a {...props} href={href} target={target} download={download} onClick={follow} />;
}
