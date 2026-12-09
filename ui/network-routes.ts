import type { ReportDays } from './NetworkReportTable';

const networkPages = {
  overview: '/network',
  usage: '/network/ai-usage',
  connections: '/network/connections',
  traffic: '/network/traffic',
  protection: '/network/data-protection',
  alerts: '/network/alerts',
  policy: '/network/policy',
  check: '/network/text-check',
} as const;

export type NetworkScreen = keyof typeof networkPages;
export type NetworkRoute =
  { page: NetworkScreen; days: ReportDays } | { page: 'agent'; agentId: string; days: ReportDays };

const agentPagePattern = /^\/network\/(?:agent\/)?([^/]+)\/?$/;

export function isNetworkPagePath(pathname: string): boolean {
  return /^\/network\/?$/.test(pathname) || agentPagePattern.test(pathname);
}

function reportDays(value: string | null): ReportDays {
  if (value === '7') return 7;
  if (value === '30') return 30;
  return 1;
}

function withReportWindow(path: string, days: ReportDays) {
  return days === 1 ? path : `${path}?days=${days}`;
}

export function networkPageHref(page: NetworkScreen, days: ReportDays = 1) {
  return withReportWindow(networkPages[page], days);
}

export function networkAgentHref(agentId: string, days: ReportDays = 1) {
  const segment = encodeURIComponent(agentId);
  const direct = `${networkPages.overview}/${segment}`;
  const path = (Object.values(networkPages) as readonly string[]).includes(direct)
    ? `${networkPages.overview}/agent/${segment}`
    : direct;
  return withReportWindow(path, days);
}

export function readNetworkRoute(pathname: string, search: string): NetworkRoute {
  const path = pathname.replace(/\/$/, '');
  const days = reportDays(new URLSearchParams(search).get('days'));
  const page = (Object.keys(networkPages) as NetworkScreen[]).find(
    (screen) => networkPages[screen] === path,
  );
  if (page) return { page, days };
  const resource = agentPagePattern.exec(path)?.[1];
  if (resource) {
    try {
      return { page: 'agent', agentId: decodeURIComponent(resource), days };
    } catch {
      return { page: 'overview', days };
    }
  }
  return { page: 'overview', days };
}

export function legacyNetworkHref({ pathname, hash }: Pick<Location, 'pathname' | 'hash'>) {
  if (pathname !== '/network' && pathname !== '/network/') return undefined;
  const legacyPages: ReadonlyMap<string, NetworkScreen> = new Map([
    ['#network', 'overview'],
    ['#ai-usage', 'usage'],
    ['#data-protection', 'protection'],
    ['#network-alerts', 'alerts'],
    ['#network-policy', 'policy'],
    ['#local-data-check', 'check'],
  ]);
  const page = legacyPages.get(hash);
  if (page) return networkPageHref(page);
  const match = /^#agent\/([^/?]+)(?:\?(.*))?$/.exec(hash);
  if (!match) return undefined;
  try {
    const days = reportDays(new URLSearchParams(match[2]).get('days'));
    return networkAgentHref(decodeURIComponent(match[1]), days);
  } catch {
    return undefined;
  }
}
