import type { NetworkSnapshot } from './network-snapshot.js';

interface ReportedRequestCount {
  requests: string | null;
  source: string;
}

interface FindingStatus {
  status: string;
}

function summarizeSocketObservations(snapshots: readonly NetworkSnapshot[]) {
  const applications = new Set<string>();
  const destinations = new Set<string>();
  let socketObservations = 0;
  let truncatedSnapshots = 0;
  let attributionSkipped = 0;
  let latestObservationAt: string | null = null;
  for (const snapshot of snapshots) {
    socketObservations += snapshot.rows.length;
    if (snapshot.truncated) truncatedSnapshots++;
    attributionSkipped += snapshot.attributionSkipped;
    if (
      latestObservationAt === null ||
      Date.parse(snapshot.observedAt) > Date.parse(latestObservationAt)
    )
      latestObservationAt = snapshot.observedAt;
    for (const { application, remoteAddress } of snapshot.rows) {
      applications.add(application);
      if (remoteAddress !== null) destinations.add(remoteAddress);
    }
  }
  const observed = snapshots.length > 0;
  return {
    snapshotCount: snapshots.length,
    socketObservations: observed ? socketObservations : null,
    observedApplications: observed ? applications.size : null,
    observedDestinations: observed ? destinations.size : null,
    truncatedSnapshots,
    attributionSkipped,
    latestObservationAt,
    coverage: observed ? ('partial' as const) : ('unknown' as const),
  };
}

function summarizeReportedRequests(metrics: readonly ReportedRequestCount[]) {
  const sources = new Set<string>();
  let total: bigint | null = null;
  for (const { requests, source } of metrics) {
    if (requests === null) continue;
    total = (total ?? 0n) + BigInt(requests);
    sources.add(source);
  }
  return {
    reportedAiRequests: total?.toString() ?? null,
    reportingSources: sources.size,
  };
}

export function summarizeNetworkOverview(
  snapshots: readonly NetworkSnapshot[],
  metrics: readonly ReportedRequestCount[],
  findings: readonly FindingStatus[],
  days: number,
) {
  return {
    days,
    ...summarizeSocketObservations(snapshots),
    ...summarizeReportedRequests(metrics),
    openRisks:
      snapshots.length || findings.length
        ? findings.filter(({ status }) => status === 'open').length
        : null,
    confirmedExposures: null,
  };
}
