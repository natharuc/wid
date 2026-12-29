import { lazy, Suspense, useEffect } from 'react';
import { AgentsPage } from './AgentsPage';
import { ConnectionScreen } from './Connection';
import { JournalPage } from './JournalPage';
import { useLive } from './live';
import { mainPages, pageFromPath, type Page } from './navigation';
import { OverviewPage } from './OverviewPage';
import { PageBoundary } from './PageBoundary';
import { Loading } from './parts';
import { usePlace } from './router';
import { SearchPage } from './SearchPage';
import { SecurityPage } from './SecurityPage';
import { SettingsPage } from './SettingsPage';
import { Shell } from './Shell';
import { TaskPage } from './TaskPage';
import { TasksPage } from './TasksPage';
import { UsagePage } from './UsagePage';

// The network reports are opened less often and bring their own rules and schemas.
const NetworkPage = lazy(() =>
  import('./NetworkView').then((module) => ({ default: module.NetworkPage })),
);

const titles: Partial<Record<Page, string>> = {
  ...Object.fromEntries(mainPages.map(({ page, title }) => [page, title])),
  task: 'Task',
  search: 'Search',
  network: 'Security',
};

export function App() {
  const { pathname, search } = usePlace();
  const { status } = useLive();
  // Links saved from earlier versions open a day on the first page.
  const page =
    pathname === '/' && new URLSearchParams(search).has('day') ? 'journal' : pageFromPath(pathname);
  useEffect(() => {
    document.title = `${titles[page]} · WID`;
  }, [page]);
  return (
    <Shell page={page}>
      {status ? (
        <PageBoundary path={`${pathname}${search}`}>
          <Content page={page} path={pathname} />
        </PageBoundary>
      ) : (
        <ConnectionScreen />
      )}
    </Shell>
  );
}

function Content({ page, path }: { page: Page; path: string }) {
  switch (page) {
    case 'overview':
      return <OverviewPage />;
    case 'journal':
      return <JournalPage />;
    case 'tasks':
      return <TasksPage />;
    case 'task':
      return <TaskPage key={path} taskId={path.split('/')[2]} />;
    case 'search':
      return <SearchPage />;
    case 'usage':
      return <UsagePage />;
    case 'security':
      return <SecurityPage />;
    case 'network':
      return (
        <Suspense fallback={<Loading />}>
          <NetworkPage />
        </Suspense>
      );
    case 'agents':
      return <AgentsPage />;
    case 'settings':
      return <SettingsPage />;
  }
}
