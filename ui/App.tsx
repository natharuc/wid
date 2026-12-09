import { useState } from 'react';
import { Info, X } from 'lucide-react';
import { localDay, isCalendarDay } from '../src/domain/time';
import { MonthView } from './MonthView';
import { DayOverview } from './DayOverview';
import { ActivityView } from './ActivityView';
import { AgentsView, SettingsView } from './SettingsView';
import { Shell } from './Shell';
import { pageFromPath, type Page } from './navigation';
import { TaskDetailPage } from './TaskDetailPage';
import { useDashboard } from './useDashboard';
import { useWorkContext } from './WorkContext';
import { DayDetails } from './DayDetails';
import { CalendarDayModal } from './CalendarDayModal';
import { NetworkPage } from './NetworkView';

export function App() {
  const page = pageFromPath(window.location.pathname);
  return page === 'network' ? <NetworkPage /> : <WorkDashboard page={page} />;
}

function WorkDashboard({ page }: { page: Exclude<Page, 'network'> }) {
  const requestedDay = new URLSearchParams(window.location.search).get('day') ?? '';
  const [day, setDay] = useState(
    isCalendarDay(requestedDay) ? requestedDay : localDay(new Date().toISOString()),
  );
  const [month, setMonth] = useState(day.slice(0, 7));
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const { context } = useWorkContext();
  const {
    snapshot,
    settings,
    agents,
    contexts,
    daily,
    monthly,
    notice,
    setNotice,
    loading,
    reload,
  } = useDashboard(day, month, context);
  const timezone = settings?.timezone ?? 'America/Sao_Paulo';
  return (
    <>
      <Shell page={page} taskCount={snapshot.tasks.length} timezone={timezone} contexts={contexts}>
        {notice && (
          <div className="alert alert-soft alert-info" role="status">
            <Info size={20} />
            <span>{notice}</span>
            <button
              className="btn btn-ghost btn-sm btn-square"
              aria-label="Dismiss notice"
              onClick={() => setNotice('')}
            >
              <X size={16} />
            </button>
          </div>
        )}
        {loading ? (
          <div className="flex items-center gap-3 py-16" role="status">
            <span className="loading loading-spinner loading-sm" />
            Loading records…
          </div>
        ) : (
          <>
            {page === 'day' && (
              <DayOverview daily={daily} day={day} setDay={setDay} timezone={timezone} />
            )}
            {page === 'day' && daily && (
              <DayDetails day={day} daily={daily} snapshot={snapshot} timezone={timezone} />
            )}
            {page === 'tasks' && (
              <ActivityView
                page={page}
                day={day}
                snapshot={snapshot}
                daily={daily}
                timezone={timezone}
              />
            )}
            {page === 'month' && monthly && (
              <MonthView
                monthly={monthly}
                month={month}
                setMonth={setMonth}
                openDay={setSelectedDay}
                context={context}
              />
            )}
            {page === 'agents' && (
              <AgentsView agents={agents} reload={reload} reportError={setNotice} />
            )}
            {page === 'settings' && settings && (
              <SettingsView settings={settings} onSaved={reload} />
            )}
            {page === 'task' && <TaskDetailPage taskId={window.location.pathname.split('/')[2]} />}
          </>
        )}
      </Shell>
      {page === 'month' && selectedDay && (
        <CalendarDayModal
          key={`${context}:${selectedDay}`}
          day={selectedDay}
          context={context}
          timezone={timezone}
          onClose={() => setSelectedDay(null)}
        />
      )}
    </>
  );
}
