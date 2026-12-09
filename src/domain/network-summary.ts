import type { NetworkSnapshot } from './network-snapshot.js';

type DestinationKind = 'public' | 'local' | 'loopback' | 'unresolved' | 'special';

function ipv4Kind(address: string): DestinationKind {
  const [first, second, third] = address.split('.').map(Number);
  if (first === 127) return 'loopback';
  if (first === 0) return 'unresolved';
  if (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254) ||
    (first === 100 && second >= 64 && second <= 127)
  )
    return 'local';
  if (
    first >= 224 ||
    (first === 192 && second === 0 && [0, 2].includes(third)) ||
    (first === 198 && [18, 19].includes(second)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113)
  )
    return 'special';
  return 'public';
}

export function destinationKind(address: string | null): DestinationKind {
  if (!address) return 'unresolved';
  const literal = address.toLowerCase().split('%')[0];
  if (!literal.includes(':')) return ipv4Kind(literal);
  const host = new URL(`http://[${literal}]`).hostname.slice(1, -1);
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return 'loopback';
  if (host === '::' || host === '0:0:0:0:0:0:0:0') return 'unresolved';
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (mapped.includes('.')) return ipv4Kind(mapped);
    const [high, low] = mapped.split(':').map((part) => Number.parseInt(part, 16));
    if (Number.isInteger(high) && Number.isInteger(low))
      return ipv4Kind([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  if (/^(?:f[cd]|fe[89ab])/.test(host)) return 'local';
  const [first, second] = host.split(':').map((part) => Number.parseInt(part, 16));
  if (
    (first === 0x2001 && (second <= 0x1ff || second === 0xdb8)) ||
    first === 0x2002 ||
    (first === 0x3fff && second <= 0x0fff)
  )
    return 'special';
  return first >= 0x2000 && first <= 0x3fff ? 'public' : 'special';
}

function increment<Key>(totals: Map<Key, number>, key: Key) {
  totals.set(key, (totals.get(key) ?? 0) + 1);
}

export function summarizeNetwork(
  snapshots: NetworkSnapshot[],
  timezone: string,
  days: number,
  application?: string,
) {
  const protocols = new Map<'tcp' | 'udp', number>();
  const applications = new Map<string, number>();
  const destinations = new Map<string | null, number>();
  const buckets = new Map<string, { hour: string; observations: number; snapshots: number }>();
  for (const snapshot of snapshots) {
    const hour = `${snapshot.observedAt.slice(0, 13)}:00:00.000Z`;
    const bucket = buckets.get(hour) ?? { hour, observations: 0, snapshots: 0 };
    bucket.snapshots++;
    for (const row of snapshot.rows) {
      increment(applications, row.application);
      if (application && row.application !== application) continue;
      increment(protocols, row.protocol);
      increment(destinations, row.remoteAddress);
      bucket.observations++;
    }
    buckets.set(hour, bucket);
  }
  const coverage = {
    snapshotCount: snapshots.length,
    truncatedSnapshots: snapshots.filter((snapshot) => snapshot.truncated).length,
    attributionSkipped: snapshots.reduce(
      (count, snapshot) => count + snapshot.attributionSkipped,
      0,
    ),
    firstObservationAt: snapshots.at(-1)?.observedAt ?? null,
    lastObservationAt: snapshots[0]?.observedAt ?? null,
  };
  return {
    timezone,
    days,
    ...coverage,
    protocols: [...protocols].map(([protocol, observations]) => ({ protocol, observations })),
    applications: [...applications]
      .sort((a, b) => b[1] - a[1])
      .map(([application, observations]) => ({ application, observations })),
    destinations: [...destinations]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50)
      .map(([address, observations]) => ({
        address: address ?? 'Unknown',
        kind: destinationKind(address),
        observations,
      })),
    buckets: [...buckets.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
  };
}
