export interface NetworkStatus {
  available: boolean;
  state: 'disabled' | 'paused' | 'recording';
  applications: string[];
  suggestedApplications: string[];
  retentionDays: number;
  lastObservationAt: string | null;
  lastError: string | null;
}

export interface ObservedSocket {
  application: string;
  protocol: 'tcp' | 'udp';
  localAddress: string;
  localPort: number;
  remoteAddress: string | null;
  remotePort: number | null;
  classification?: { service: string; reason: string } | null;
}

export interface NetworkSnapshot {
  id: string;
  observedAt: string;
  rows: ObservedSocket[];
  truncated: boolean;
  attributionSkipped: number;
}

export class NetworkConflictError extends Error {}

export type NetworkCommand =
  | {
      action: 'enable' | 'approve-applications';
      body: { consent: true; expectedApplications: string[] };
    }
  | { action: 'pause' | 'resume' | 'disable'; body: Record<string, never> }
  | { action: 'purge'; body: { confirm: true } };

const localRequestOptions = {
  mode: 'same-origin',
  credentials: 'omit',
  redirect: 'error',
  cache: 'no-store',
} as const;

let sessionToken: string | undefined;
let pendingSession: Promise<string> | undefined;

function openNetworkSession() {
  pendingSession ??= fetch('/api/network/session', {
    ...localRequestOptions,
    method: 'POST',
    headers: { 'X-WID-Client': 'wid' },
    signal: AbortSignal.timeout(15_000),
  })
    .then(async (response) => {
      if (!response.ok) throw new Error('Could not open the local network session.');
      const { token } = (await response.json()) as { token?: unknown };
      if (typeof token !== 'string' || !token) throw new Error('Invalid local network session.');
      sessionToken = token;
      return token;
    })
    .finally(() => {
      pendingSession = undefined;
    });
  return pendingSession;
}

async function networkRequest(
  path: string,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') headers['X-WID-Client'] = 'wid';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const request = (token: string) =>
    fetch(`/api/network/${path}`, {
      ...localRequestOptions,
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...headers, Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
  const firstToken = sessionToken ?? (await openNetworkSession());
  signal.throwIfAborted();
  let response = await request(firstToken);
  if (response.status === 401) {
    signal.throwIfAborted();
    const currentToken = sessionToken;
    const replacement =
      currentToken && currentToken !== firstToken ? currentToken : await openNetworkSession();
    signal.throwIfAborted();
    response = await request(replacement);
  }
  if (response.status === 409) throw new NetworkConflictError('The network state changed.');
  if (!response.ok) throw new Error('The network request failed.');
  return response;
}

export async function readNetworkResource<T>(path: string, signal: AbortSignal) {
  const response = await networkRequest(path, signal);
  return response.json() as Promise<T>;
}

export async function writeNetworkResource(
  path: string,
  body: unknown,
  signal: AbortSignal,
  method: 'POST' | 'PUT' = 'POST',
) {
  await networkRequest(path, signal, body, method);
}

export async function networkStatus(signal: AbortSignal): Promise<NetworkStatus> {
  return readNetworkResource<NetworkStatus>('status', signal);
}

export async function networkSnapshots(signal: AbortSignal) {
  const { snapshots } = await readNetworkResource<{ snapshots: NetworkSnapshot[] }>(
    'snapshots?limit=20',
    signal,
  );
  return snapshots;
}

export function updateNetworkCollection(command: NetworkCommand, signal: AbortSignal) {
  return writeNetworkResource(command.action, command.body, signal);
}

export interface ProtectionFinding {
  category: string;
  ruleId: string;
  confidence: 'medium' | 'high';
  count: number;
}

export async function checkLocalText(text: string, signal: AbortSignal) {
  const response = await networkRequest('check', signal, { text });
  const result = (await response.json()) as {
    format: 'wid/local-protection/v1';
    findings: ProtectionFinding[];
  };
  return result.findings;
}

export function exportNetworkSummary(signal: AbortSignal) {
  return downloadNetworkReport('export', 'wid-network-summary.json', signal);
}

export function exportNetworkFindings(signal: AbortSignal) {
  return downloadNetworkReport('security-export', 'wid-network-findings.json', signal);
}

async function downloadNetworkReport(path: string, filename: string, signal: AbortSignal) {
  const response = await networkRequest(path, signal);
  const summary: unknown = await response.json();
  if (signal.aborted) return;
  const file = new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(file);
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
