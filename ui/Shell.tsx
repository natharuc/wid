import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Menu, Search, X } from 'lucide-react';
import type { ContextSummary } from '../src/domain/context';
import { Brand } from './Brand';
import { CommandPalette } from './CommandPalette';
import { Notices } from './Connection';
import { ContextFilter } from './ContextControls';
import { scopedPath } from './context-scope';
import { useLive, type Connection } from './live';
import { mainPages, pagePaths, sectionOf, type Page } from './navigation';
import { Link, useNavigate, usePlace } from './router';
import { ThemeToggle } from './ThemeToggle';
import { useResource } from './useResource';
import { useTheme } from './useTheme';
import { useWorkContext } from './WorkContext';

const groups = [
  { title: 'My work', pages: ['overview', 'journal', 'tasks'] },
  { title: 'This computer', pages: ['usage', 'security', 'agents', 'settings'] },
] as const;
const serviceState: Record<Connection, { text: string; color: string }> = {
  connecting: { text: 'Connecting…', color: 'status-neutral' },
  online: { text: 'Running on this computer', color: 'status-success' },
  checking: { text: 'Checking this browser…', color: 'status-warning' },
  offline: { text: 'Not responding', color: 'status-warning' },
  denied: { text: 'No access from this browser', color: 'status-warning' },
};
const dockPages = ['overview', 'journal', 'tasks', 'usage', 'security'] as const;
const entry = (page: (typeof mainPages)[number]['page']) =>
  mainPages.find((item) => item.page === page)!;
const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function Shell({ page, children }: { page: Page; children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const { dark, changeTheme } = useTheme();
  const { status, connection } = useLive();
  const { context, href } = useWorkContext();
  const { pathname, search } = usePlace();
  const navigate = useNavigate();
  const contexts = useResource<ContextSummary[]>(status && 'contexts', status?.revision);
  const main = useRef<HTMLElement>(null);
  const section = sectionOf(page);
  const scoped = page === 'search' || page === 'settings' || (section && entry(section).scoped);

  useEffect(() => {
    const open = (event: KeyboardEvent) => {
      const shortcut = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
      if (!shortcut && (event.key !== '/' || event.ctrlKey || isTyping(event.target))) return;
      event.preventDefault();
      setSearching(true);
    };
    window.addEventListener('keydown', open);
    return () => window.removeEventListener('keydown', open);
  }, []);
  // Screen readers and the keyboard continue from the new page, not from the old link.
  // On the same page, this matters only when the control that was used is gone.
  const visited = useRef(`${pathname}${search}`);
  const visitedPath = useRef(pathname);
  useEffect(() => {
    if (visited.current === `${pathname}${search}`) return;
    visited.current = `${pathname}${search}`;
    const moved = visitedPath.current !== pathname;
    visitedPath.current = pathname;
    if (moved || document.activeElement === document.body)
      main.current?.focus({ preventScroll: true });
  }, [pathname, search]);

  const selectContext = (next: string) =>
    navigate(scopedPath(page === 'task' ? '/tasks' : `${pathname}${withoutPage(search)}`, next));
  const link = (item: ReturnType<typeof entry>) =>
    item.scoped || item.page === 'settings' ? href(pagePaths[item.page]) : pagePaths[item.page];

  return (
    <div className="drawer lg:drawer-open">
      <input
        id="navigation"
        type="checkbox"
        className="drawer-toggle"
        checked={menuOpen}
        onChange={(event) => setMenuOpen(event.target.checked)}
        aria-label="Navigation menu"
      />
      <div className="drawer-content flex min-h-screen min-w-0 flex-col bg-base-200/60 pb-20 lg:pb-0">
        <header className="sticky top-0 z-30 flex min-h-16 flex-wrap items-center gap-2 border-b border-base-content/15 bg-base-100 px-3 py-2 sm:px-6">
          <button
            type="button"
            className="btn btn-square btn-ghost lg:hidden"
            aria-label="Open menu"
            onClick={() => setMenuOpen(true)}
          >
            <Menu size={20} />
          </button>
          <Link href={href('/')} aria-label="WID home" className="lg:hidden">
            <Brand dark={dark} compact />
          </Link>
          <div className="order-last w-full sm:order-none sm:w-auto">
            {scoped ? (
              <ContextFilter
                contexts={contexts.data ?? []}
                value={context}
                onChange={selectContext}
              />
            ) : (
              <span className="hidden text-sm text-base-content/70 sm:inline">
                This computer, all contexts
              </span>
            )}
          </div>
          <span className="flex-1" />
          <button
            type="button"
            className="btn bg-base-100 font-normal"
            aria-label="Search"
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K"
            onClick={() => setSearching(true)}
          >
            <Search size={16} aria-hidden="true" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="kbd kbd-sm hidden sm:inline-flex">Ctrl K</kbd>
          </button>
          <ThemeToggle dark={dark} onChange={(next) => changeTheme(next ? 'dark' : 'light')} />
        </header>
        <Notices />
        <main
          ref={main}
          tabIndex={-1}
          className="mx-auto w-full max-w-screen-2xl flex-1 space-y-5 p-4 outline-none sm:p-6"
        >
          {children}
        </main>
      </div>
      <aside className="drawer-side z-40">
        <label htmlFor="navigation" aria-label="Close menu" className="drawer-overlay" />
        <div className="flex min-h-full w-60 flex-col border-r border-base-content/15 bg-base-100">
          <div className="flex h-16 items-center justify-between px-3">
            <Link href={href('/')} aria-label="WID home">
              <Brand dark={dark} />
            </Link>
            <button
              type="button"
              className="btn btn-ghost btn-square btn-sm lg:hidden"
              aria-label="Close menu"
              onClick={() => setMenuOpen(false)}
            >
              <X size={18} />
            </button>
          </div>
          <nav aria-label="Main navigation" className="px-2">
            <ul className="menu w-full gap-0.5">
              {groups.map((group) => (
                <li key={group.title}>
                  <h2 className="menu-title text-base-content/70">{group.title}</h2>
                  <ul className="m-0 p-0 before:hidden">
                    {group.pages.map((name) => {
                      const item = entry(name);
                      const selected = section === name;
                      return (
                        <li key={name}>
                          <Link
                            href={link(item)}
                            onClick={() => setMenuOpen(false)}
                            className={selected ? 'menu-active' : ''}
                            aria-current={selected ? 'page' : undefined}
                          >
                            <item.icon size={17} aria-hidden="true" />
                            {item.title}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              ))}
            </ul>
          </nav>
          <div className="mt-auto space-y-2 p-5 text-xs text-base-content/70">
            <p className="flex items-center gap-2">
              <span className={`status ${serviceState[connection].color}`} aria-hidden="true" />
              {serviceState[connection].text}
            </p>
            <a
              href="https://github.com/natharuc/wid"
              target="_blank"
              rel="noreferrer"
              className="link link-hover inline-flex items-center gap-1"
            >
              WID {status?.version}
              <ArrowUpRight size={12} aria-hidden="true" />
            </a>
          </div>
        </div>
      </aside>
      <nav aria-label="Main pages" className="dock z-30 border-base-content/15 lg:hidden">
        {dockPages.map((name) => {
          const item = entry(name);
          return (
            <Link
              key={name}
              href={link(item)}
              className={section === name ? 'dock-active' : ''}
              aria-current={section === name ? 'page' : undefined}
            >
              <item.icon size={19} aria-hidden="true" />
              <span className="dock-label">{item.title}</span>
            </Link>
          );
        })}
      </nav>
      {searching && <CommandPalette onClose={() => setSearching(false)} />}
    </div>
  );
}

// A page number belongs to the list of the previous context.
function withoutPage(search: string) {
  const query = new URLSearchParams(search);
  query.delete('page');
  const text = query.toString();
  return text ? `?${text}` : '';
}
