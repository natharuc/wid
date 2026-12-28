import {
  Bot,
  CalendarDays,
  ChartColumn,
  House,
  ListChecks,
  Settings2,
  ShieldCheck,
} from 'lucide-react';
import { isNetworkPagePath } from './network-routes';

export const pagePaths = {
  overview: '/',
  journal: '/journal',
  tasks: '/tasks',
  usage: '/usage',
  security: '/security',
  agents: '/agents',
  settings: '/settings',
} as const;
export type MainPage = keyof typeof pagePaths;
export type Page = MainPage | 'task' | 'search' | 'network';

// `scoped` pages show only the selected context. The others describe the whole computer.
export const mainPages = [
  { page: 'overview', title: 'Overview', icon: House, scoped: true },
  { page: 'journal', title: 'Journal', icon: CalendarDays, scoped: true },
  { page: 'tasks', title: 'Tasks', icon: ListChecks, scoped: true },
  { page: 'usage', title: 'AI usage', icon: ChartColumn, scoped: false },
  { page: 'security', title: 'Security', icon: ShieldCheck, scoped: false },
  { page: 'agents', title: 'Agents', icon: Bot, scoped: false },
  { page: 'settings', title: 'Settings', icon: Settings2, scoped: false },
] as const satisfies readonly { page: MainPage; title: string; icon: unknown; scoped: boolean }[];

export function pageFromPath(path: string): Page {
  if (/^\/task\/[^/]+\/?$/.test(path)) return 'task';
  if (isNetworkPagePath(path)) return 'network';
  const plain = path.replace(/\/$/, '') || '/';
  if (plain === '/search') return 'search';
  if (plain === '/month') return 'journal';
  return (
    (Object.keys(pagePaths) as MainPage[]).find((page) => pagePaths[page] === plain) ?? 'overview'
  );
}
// The menu entry that stays selected while a page inside it is open.
export const sectionOf = (page: Page): MainPage | undefined =>
  page === 'task'
    ? 'tasks'
    : page === 'network'
      ? 'security'
      : page === 'search'
        ? undefined
        : page;

export const taskPath = (id: number | string) => `/task/${encodeURIComponent(id)}`;
export const dayPath = (day: string) => `/journal?day=${day}`;
