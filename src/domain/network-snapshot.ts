import { isIP } from 'node:net';
import { z } from 'zod';

export const networkSnapshotIntervalMs = 60_000;
export const networkSnapshotLimit = 240;
export const networkRowLimit = 250;
export const networkSnapshotPageLimit = 20;
export const networkPhysicalAdapterLimit = 16;

export const networkApplicationNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/, 'Use an exact process name, without a path.')
  .transform((name) => name.toLowerCase().replace(/\.exe$/, ''))
  .refine((name) => !name.endsWith('.exe') && name.trim() === name, 'Use one exact process name.');
export const maximumNetworkApplications = 24;

const applications = z
  .array(networkApplicationNameSchema)
  .max(maximumNetworkApplications)
  .transform((names) => [...new Set(names)]);
const retentionDays = z.number().int().min(1).max(7);

export const networkConsentSchema = z
  .object({
    applications: applications.refine(
      (names) => names.length > 0,
      'Choose at least one process name.',
    ),
    retentionDays: retentionDays.default(1),
    consent: z.literal(true),
  })
  .strict();

export const networkSettingsSchema = z
  .object({
    version: z.literal(1),
    state: z.enum(['disabled', 'paused', 'recording']),
    applications,
    retentionDays,
    scopeMode: z.enum(['automatic', 'manual']).optional(),
  })
  .strict()
  .refine(
    (settings) =>
      settings.scopeMode === 'automatic' ||
      settings.state === 'disabled' ||
      settings.applications.length > 0,
  );

export type NetworkSettings = z.infer<typeof networkSettingsSchema>;
export const defaultNetworkSettings: NetworkSettings = {
  version: 1,
  state: 'disabled',
  applications: [],
  retentionDays: 1,
};

const address = z
  .string()
  .max(80)
  .refine((value) => isIP(value) !== 0, 'Expected an IP address.');
const port = z.number().int().min(0).max(65535);
const socket = z.object({
  application: networkApplicationNameSchema,
  localAddress: address,
  localPort: port,
});
const observation = z.discriminatedUnion('protocol', [
  socket.extend({ protocol: z.literal('tcp'), remoteAddress: address, remotePort: port }).strict(),
  socket
    .extend({ protocol: z.literal('udp'), remoteAddress: z.null(), remotePort: z.null() })
    .strict(),
]);

const adapterByteCount = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/, 'Use an unsigned decimal byte count.')
  .refine(
    (value) => value.length < 20 || value <= '18446744073709551615',
    'Byte count exceeds 64 bits.',
  );

const physicalAdapterCounter = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    label: z.string().regex(/^Physical adapter \d{1,10}$/),
    receivedBytes: adapterByteCount,
    sentBytes: adapterByteCount,
  })
  .strict();

export type PhysicalAdapterCounter = z.infer<typeof physicalAdapterCounter>;

export const networkCollectionSchema = z
  .object({
    observedAt: z.iso.datetime({ offset: true }).transform((time) => new Date(time).toISOString()),
    rows: z.array(observation).max(networkRowLimit),
    truncated: z.boolean(),
    attributionSkipped: z.number().int().min(0).max(1_000_000),
    adapterCountersAt: z.iso
      .datetime({ offset: true })
      .transform((time) => new Date(time).toISOString())
      .optional(),
    adapterCounters: z
      .array(physicalAdapterCounter)
      .max(networkPhysicalAdapterLimit)
      .refine(
        (counters) => new Set(counters.map(({ id }) => id)).size === counters.length,
        'Each physical adapter requires a unique identifier.',
      )
      .optional(),
  })
  .strict();

export const networkSnapshotSchema = networkCollectionSchema.extend({
  version: z.literal(1),
  source: z.literal('windows-socket-snapshot'),
  id: z.uuid(),
  recordedAt: z.iso.datetime(),
  trafficSessionId: z.uuid().optional(),
});

export type NetworkSnapshot = z.infer<typeof networkSnapshotSchema>;
export type NetworkCollection = z.infer<typeof networkCollectionSchema>;

export function restrictToConsentedApps(
  collection: NetworkCollection,
  applications: readonly string[],
) {
  const allowed = new Set(applications);
  const rows = collection.rows.filter((row) => allowed.has(row.application));
  return {
    ...collection,
    rows,
    attributionSkipped: collection.attributionSkipped + (collection.rows.length - rows.length),
  };
}
