import {
  createContext,
  useContext,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { isNetworkPagePath } from './network-routes';

const NetworkNavigation = createContext<((href: string) => void) | null>(null);

export function NetworkNavigationProvider({
  navigate,
  children,
}: {
  navigate: (href: string) => void;
  children: ReactNode;
}) {
  return <NetworkNavigation.Provider value={navigate}>{children}</NetworkNavigation.Provider>;
}

export function networkNavigationTarget(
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
      !isNetworkPagePath(destination.pathname)
    )
      return undefined;
    return `${destination.pathname}${destination.search}`;
  } catch {
    return undefined;
  }
}

export function NetworkLink({
  href,
  onClick,
  target,
  download,
  ...props
}: ComponentPropsWithoutRef<'a'> & { href: string }) {
  const navigate = useContext(NetworkNavigation);
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    onClick?.(event);
    if (!navigate) return;
    const next = networkNavigationTarget(
      href,
      window.location.href,
      event,
      target,
      event.currentTarget.hasAttribute('download'),
    );
    if (!next) return;
    event.preventDefault();
    navigate(next);
  }
  return <a {...props} href={href} target={target} download={download} onClick={follow} />;
}
