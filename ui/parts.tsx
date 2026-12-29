import { useEffect, type ComponentType, type ReactNode } from 'react';
import {
  Ban,
  ChevronLeft,
  ChevronRight,
  CircleCheckBig,
  CircleDashed,
  CircleSlash,
  History,
  RefreshCw,
  TrendingUp,
  TriangleAlert,
  type LucideProps,
} from 'lucide-react';
import type { Fact, Status } from './api';
import { agentIcon, agentName, alertTone, outcomeLabel, statusBadge, statusLabel } from './labels';
import { count } from './format';
import { useConnection } from './live';
import { Link, useNavigate } from './router';

type Icon = ComponentType<LucideProps>;

export function PageHeader({
  title,
  detail,
  children,
}: {
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">{title}</h1>
        {detail && <p className="text-sm text-base-content/70">{detail}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}

export function Panel({
  title,
  icon: Glyph,
  aside,
  children,
  className = '',
}: {
  title?: ReactNode;
  icon?: Icon;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`card border border-base-content/15 bg-base-100 ${className}`}>
      <div className="card-body gap-4 p-4 sm:p-5">
        {(title || aside) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {title && (
              <h2 className="flex items-center gap-2 font-semibold">
                {Glyph && <Glyph size={17} aria-hidden="true" className="text-base-content/60" />}
                {title}
              </h2>
            )}
            {aside}
          </div>
        )}
        {children}
      </div>
    </section>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div role="status" className="flex items-center gap-3 py-10 text-sm text-base-content/70">
      <span className="loading loading-spinner loading-sm" />
      {label}
    </div>
  );
}

export function Problem({ message, retry }: { message: string; retry?: () => void }) {
  // One notice at the top already covers the whole page.
  const connection = useConnection();
  if (connection === 'offline' || connection === 'checking') return null;
  return (
    <div role="alert" className={`alert ${alertTone.warning}`}>
      <TriangleAlert size={18} aria-hidden="true" />
      <span>{message}</span>
      {retry && (
        <button type="button" className="btn btn-sm" onClick={retry}>
          <RefreshCw size={14} aria-hidden="true" />
          Try again
        </button>
      )}
    </div>
  );
}

export function Empty({
  icon: Glyph,
  title,
  children,
}: {
  icon: Icon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <Glyph size={28} aria-hidden="true" className="text-base-content/40" />
      <p className="font-medium">{title}</p>
      {children && <div className="max-w-md text-sm text-base-content/70">{children}</div>}
    </div>
  );
}

export function StatusBadge({ status }: { status: Status }) {
  return (
    <span className={`badge badge-sm whitespace-nowrap ${statusBadge[status]}`}>
      {statusLabel[status]}
    </span>
  );
}

const outcomeMark: Record<Fact['outcome'], { icon: Icon; color: string }> = {
  delivered: { icon: CircleCheckBig, color: 'text-emerald-600 dark:text-emerald-400' },
  advanced: { icon: TrendingUp, color: 'text-sky-600 dark:text-sky-400' },
  planned: { icon: CircleDashed, color: 'text-base-content/60' },
  blocked: { icon: Ban, color: 'text-amber-600 dark:text-amber-400' },
  cancelled: { icon: CircleSlash, color: 'text-base-content/60' },
  recorded: { icon: History, color: 'text-base-content/60' },
};
export function OutcomeMark({ outcome }: { outcome: Fact['outcome'] }) {
  const { icon: Glyph, color } = outcomeMark[outcome];
  return (
    <span title={outcomeLabel[outcome]} className={`shrink-0 ${color}`}>
      <Glyph size={17} aria-hidden="true" />
      <span className="sr-only">{outcomeLabel[outcome]}: </span>
    </span>
  );
}

export function AgentIcon({ agent, large = false }: { agent: string; large?: boolean }) {
  const size = large ? 'size-10 p-2' : 'size-5 p-0.5';
  const icon = agentIcon(agent);
  if (!icon)
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center rounded-sm border border-base-content/15 bg-base-200 text-xs ${size}`}
      >
        {agent.slice(0, 1).toUpperCase()}
      </span>
    );
  return (
    <span
      className={`inline-flex shrink-0 rounded-sm border border-base-content/15 bg-white ${size}`}
      title={agentName(agent)}
    >
      <img src={icon} alt="" className="size-full object-contain" />
    </span>
  );
}

// A step that is not possible is a disabled button, because the keyboard still follows a link.
export function StepLink({
  href,
  disabled,
  label,
  children,
}: {
  href: string;
  disabled: boolean;
  label?: string;
  children: ReactNode;
}) {
  const look = { className: 'btn btn-sm join-item bg-base-100', 'aria-label': label };
  return disabled ? (
    <button type="button" disabled {...look}>
      {children}
    </button>
  ) : (
    <Link href={href} {...look}>
      {children}
    </Link>
  );
}

export function Pager({
  page,
  pageSize,
  total,
  stale,
  pathOf,
}: {
  page: number;
  pageSize: number;
  total: number;
  // The total still belongs to an earlier list.
  stale: boolean;
  pathOf: (page: number) => string;
}) {
  const navigate = useNavigate();
  const last = Math.max(1, Math.ceil(total / pageSize));
  // The list may have become shorter than the page in the address.
  useEffect(() => {
    if (!stale && page > last) navigate(pathOf(last), { replace: true });
  }, [stale, page, last]);
  if (last === 1 || page > last) return null;
  return (
    <nav
      aria-label="Pages"
      className="flex items-center justify-between gap-3 border-t border-base-content/15 pt-3 text-sm"
    >
      <span className="tabular-nums text-base-content/70">
        {count((page - 1) * pageSize + 1)}–{count(Math.min(page * pageSize, total))} of{' '}
        {count(total)}
      </span>
      <div className="join">
        <StepLink href={pathOf(page - 1)} disabled={page === 1}>
          <ChevronLeft size={15} aria-hidden="true" />
          Newer
        </StepLink>
        <StepLink href={pathOf(page + 1)} disabled={page === last}>
          Older
          <ChevronRight size={15} aria-hidden="true" />
        </StepLink>
      </div>
    </nav>
  );
}

// One choice of a few, shown side by side.
export function Choices<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: ReactNode }[];
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="join -m-1 max-w-full overflow-x-auto p-1">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          className={`btn btn-sm join-item ${option.value === value ? 'btn-active' : 'bg-base-100 font-normal'}`}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
