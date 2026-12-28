import { z } from 'zod';
import { identifierSchema } from './identifier.js';
import { calendarDaySchema } from './work-evidence.js';

const safeLabel = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N} ._()@/+:-]+$/u);
const counter = z
  .string()
  .refine(
    (value) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n,
    'Use a nonnegative decimal integer in the signed 64-bit range.',
  );

export const usageRecordSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._:-]+$/),
    day: calendarDaySchema,
    service: safeLabel,
    source: safeLabel,
    definition: safeLabel,
    model: safeLabel.optional(),
    taskId: identifierSchema.optional(),
    requests: counter.nullable(),
    inputTokens: counter.nullable(),
    outputTokens: counter.nullable(),
    cacheTokens: counter.nullable(),
    costMinor: counter.nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
  })
  .strict()
  .refine(
    (record) => (record.costMinor === null) === (record.currency === null),
    'Provide both costMinor and currency, or null for both.',
  )
  .refine(
    (record) =>
      [
        record.requests,
        record.inputTokens,
        record.outputTokens,
        record.cacheTokens,
        record.costMinor,
      ].some((value) => value !== null),
    'Provide at least one reported metric.',
  );

export type UsageRecord = z.infer<typeof usageRecordSchema>;

export const usageImportSchema = z
  .object({ consent: z.literal(true), records: z.array(usageRecordSchema).min(1).max(100) })
  .strict();
export const storedUsageSchema = z
  .object({
    version: z.literal(1),
    records: z.array(usageRecordSchema.extend({ recordedAt: z.iso.datetime() })).max(1000),
  })
  .strict();
export type StoredUsageRecord = z.infer<typeof storedUsageSchema>['records'][number];

export const aiRuleSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[a-z0-9-]+$/),
    service: safeLabel,
    aliases: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9][a-z0-9._ -]{0,63}$/),
      )
      .max(24),
    domains: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .max(253)
          .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/),
      )
      .max(24),
    category: z.enum(['browser', 'desktop', 'ide-cli', 'api-gateway', 'local-inference']),
  })
  .strict()
  .refine(
    (rule) => rule.aliases.length > 0 || rule.domains.length > 0,
    'Provide an app alias or domain.',
  );

export type AiCatalogRule = z.infer<typeof aiRuleSchema>;
export const catalogUpdateSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    rules: z.array(aiRuleSchema).max(64),
  })
  .strict()
  .superRefine(({ rules }, context) => {
    const ids = new Set<string>();
    const aliases = new Set<string>();
    const domains = new Set<string>();
    for (const rule of rules) {
      if (
        ids.has(rule.id) ||
        rule.aliases.some((name) => aliases.has(name.replace(/\.exe$/, ''))) ||
        new Set(rule.aliases.map((name) => name.replace(/\.exe$/, ''))).size !==
          rule.aliases.length ||
        rule.domains.some((domain) => domains.has(domain)) ||
        new Set(rule.domains).size !== rule.domains.length
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Custom catalog rule IDs, aliases and domains must be unique.',
        });
        break;
      }
      ids.add(rule.id);
      for (const name of rule.aliases) aliases.add(name.replace(/\.exe$/, ''));
      for (const domain of rule.domains) domains.add(domain);
    }
  });
export type CatalogRevision = z.infer<typeof catalogUpdateSchema>;
export const storedCatalogSchema = z.object({
  version: z.literal(1),
  history: z.array(catalogUpdateSchema.safeExtend({ recordedAt: z.iso.datetime() })).max(12),
});
export type StoredCatalog = {
  version: 1;
  history: Array<CatalogRevision & { recordedAt: string }>;
};
