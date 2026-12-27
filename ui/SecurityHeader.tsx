import { PageHeader } from './parts';
import { pagePaths } from './navigation';
import { networkPageHref } from './network-routes';
import { Link } from './router';

const tabs = [
  { id: 'exposures', title: 'Exposed credentials', href: pagePaths.security },
  { id: 'alerts', title: 'Alerts', href: networkPageHref('alerts') },
  { id: 'check', title: 'Check a text', href: networkPageHref('check') },
  { id: 'network', title: 'Network', href: networkPageHref('overview') },
] as const;
export type SecurityTab = (typeof tabs)[number]['id'];

export function SecurityHeader({ current }: { current: SecurityTab }) {
  return (
    <div className="space-y-3">
      <PageHeader title="Security" />
      <nav
        aria-label="Security"
        className="tabs tabs-border flex-nowrap overflow-x-auto [scrollbar-width:none]"
      >
        {tabs.map(({ id, title, href }) => (
          <Link
            key={id}
            href={href}
            className={`tab shrink-0 whitespace-nowrap ${id === current ? 'tab-active' : 'text-base-content/75'}`}
            aria-current={id === current ? 'page' : undefined}
          >
            {title}
          </Link>
        ))}
      </nav>
    </div>
  );
}
