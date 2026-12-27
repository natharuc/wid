import { useSyncExternalStore } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';
const storageKey = 'wid.theme';
const systemDark = () => matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();
let choice = savedChoice();

function savedChoice(): ThemeChoice {
  try {
    const theme = localStorage.getItem(storageKey);
    return theme === 'business' ? 'dark' : theme === 'corporate' ? 'light' : 'system';
  } catch {
    return 'system';
  }
}
function apply() {
  const dark = choice === 'dark' || (choice === 'system' && systemDark().matches);
  document.documentElement.dataset.theme = dark ? 'business' : 'corporate';
  for (const listener of listeners) listener();
}
function changeTheme(next: ThemeChoice) {
  choice = next;
  try {
    if (next === 'system') localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, next === 'dark' ? 'business' : 'corporate');
  } catch {
    // The choice still applies to this page.
  }
  apply();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  const system = systemDark();
  system.addEventListener('change', apply);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) system.removeEventListener('change', apply);
  };
}

// The button in the header and the settings page always agree.
export function useTheme() {
  const theme = useSyncExternalStore(subscribe, () => choice);
  const dark = useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset.theme === 'business',
  );
  return { theme, dark, changeTheme };
}
