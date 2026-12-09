export interface NetworkStatus {
  available: boolean;
  state: 'disabled' | 'paused' | 'recording';
  applications: string[];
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

export class NetworkAccessError extends Error {}
export class NetworkConflictError extends Error {}

export type NetworkCommand =
  | { action: 'enable'; body: { applications: string[]; retentionDays: number; consent: true } }
  | { action: 'pause' | 'resume' | 'disable'; body: Record<string, never> }
  | { action: 'purge'; body: { confirm: true } };

async function networkRequest(
  key: string,
  path: string,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-WID-Client'] = 'wid';
  }
  const response = await fetch(`/api/network/${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers,
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (response.status === 401) throw new NetworkAccessError('The access key was rejected.');
  if (response.status === 409) throw new NetworkConflictError('The network state changed.');
  if (!response.ok) throw new Error('The network request failed.');
  return response;
}

export async function readNetworkResource<T>(key: string, path: string, signal: AbortSignal) {
  const response = await networkRequest(key, path, signal);
  return response.json() as Promise<T>;
}

export async function writeNetworkResource(
  key: string,
  path: string,
  body: unknown,
  signal: AbortSignal,
  method: 'POST' | 'PUT' = 'POST',
) {
  await networkRequest(key, path, signal, body, method);
}

export async function networkStatus(key: string, signal: AbortSignal): Promise<NetworkStatus> {
  return readNetworkResource<NetworkStatus>(key, 'status', signal);
}

export async function networkSnapshots(key: string, signal: AbortSignal) {
  const { snapshots } = await readNetworkResource<{ snapshots: NetworkSnapshot[] }>(
    key,
    'snapshots?limit=20',
    signal,
  );
  return snapshots;
}

export function updateNetworkCollection(key: string, command: NetworkCommand, signal: AbortSignal) {
  return writeNetworkResource(key, command.action, command.body, signal);
}

export interface ProtectionFinding {
  category: string;
  ruleId: string;
  confidence: 'medium' | 'high';
  count: number;
}

export async function checkLocalText(key: string, text: string, signal: AbortSignal) {
  const response = await networkRequest(key, 'check', signal, { text });
  const result = (await response.json()) as {
    format: 'wid/local-protection/v1';
    findings: ProtectionFinding[];
  };
  return result.findings;
}

export function exportNetworkSummary(key: string, signal: AbortSignal) {
  return downloadNetworkReport(key, 'export', 'wid-network-summary.json', signal);
}

export function exportNetworkFindings(key: string, signal: AbortSignal) {
  return downloadNetworkReport(key, 'security-export', 'wid-network-findings.json', signal);
}

async function downloadNetworkReport(
  key: string,
  path: string,
  filename: string,
  signal: AbortSignal,
) {
  const response = await networkRequest(key, path, signal);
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
