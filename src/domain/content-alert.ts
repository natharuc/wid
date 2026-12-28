import { z } from 'zod';
import {
  contentRuleCount,
  describeContentRule,
  type LocalProtectionFinding,
} from './local-protection.js';

export const contentProtectionMode = z.enum(['off', 'alert', 'block-critical']);
export type ContentProtectionMode = z.infer<typeof contentProtectionMode>;
export const maximumContentAlerts = 128;
export const promptProtectionAgent = z.enum(['codex', 'claude']);
export type PromptProtectionAgent = z.infer<typeof promptProtectionAgent>;
export const promptProtectionAgentLabels = {
  codex: 'Codex',
  claude: 'Claude Code',
} satisfies Record<PromptProtectionAgent, string>;

const cpfContext = z.enum(['self', 'customer', 'third_person']);

const matchedRule = z
  .strictObject({
    ruleId: z
      .string()
      .max(64)
      .refine((ruleId) => Boolean(describeContentRule(ruleId)), {
        message: 'Unknown content detection rule.',
      }),
    count: z.number().int().min(1).max(65_536),
    cpfContext: cpfContext.optional(),
  })
  .refine(
    ({ ruleId, cpfContext }) => {
      const category = describeContentRule(ruleId)?.category;
      return cpfContext === undefined || category === 'cpf' || category === 'possible_cpf';
    },
    {
      message: 'CPF context applies only to a CPF detection.',
    },
  );

export const contentAlertEvidence = z.strictObject({
  agent: promptProtectionAgent,
  matches: z
    .array(matchedRule)
    .min(1)
    .max(contentRuleCount)
    .refine((matches) => new Set(matches.map(({ ruleId }) => ruleId)).size === matches.length, {
      message: 'Each detection rule may appear only once.',
    }),
  outcome: z.enum(['flagged', 'blocked']),
});

export const contentAlertSchema = contentAlertEvidence.extend({
  id: z.uuid(),
  observedAt: z.iso.datetime(),
  reviewedAt: z.iso.datetime().optional(),
});

export const contentAlertReview = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(maximumContentAlerts),
  reviewed: z.boolean(),
});

export type ContentAlertEvidence = z.infer<typeof contentAlertEvidence>;
export type ContentAlert = z.infer<typeof contentAlertSchema>;

export const contentCategoryDetails = {
  private_key: {
    severity: 'Critical',
    label: 'Private key',
    trigger: 'The prompt contained a recognized private-key marker.',
    review: 'Remove the key material. Rotate the key if it was previously shared.',
  },
  credential: {
    severity: 'Critical',
    label: 'Credential',
    trigger: 'The prompt contained a value matching a known credential pattern.',
    review: 'Replace the credential with a placeholder. Rotate it if it was previously shared.',
  },
  payment_card: {
    severity: 'High',
    label: 'Possible payment card number',
    trigger: 'A number in the prompt matched a payment card pattern and passed its checksum.',
    review: 'Remove or mask the number before sharing.',
  },
  cpf: {
    severity: 'High',
    label: 'Brazilian personal tax ID (CPF)',
    trigger: 'A number in the prompt matched a CPF pattern and passed its checksum.',
    review: 'Remove or mask the ID before sharing.',
  },
  possible_cpf: {
    severity: 'Medium',
    label: 'Possible CPF',
    trigger: 'The prompt labeled a number as CPF and its check digits failed validation.',
    review:
      'The value was labeled CPF, but its check digits did not validate. Remove it if it is personal data.',
  },
  cnpj: {
    severity: 'Medium',
    label: 'Brazilian business tax ID (CNPJ)',
    trigger: 'A number in the prompt matched a CNPJ pattern and passed its checksum.',
    review: 'Check whether the business ID is appropriate to share in this context.',
  },
  email: {
    severity: 'Medium',
    label: 'Email address',
    trigger: 'The prompt contained text in email address format.',
    review: 'Replace personal or internal addresses with examples where possible.',
  },
  phone: {
    severity: 'Medium',
    label: 'Phone number',
    trigger: 'The prompt contained a number in a recognized phone format.',
    review: 'Remove personal or internal numbers before sharing.',
  },
  identity_document: {
    severity: 'High',
    label: 'Possible identity document number',
    trigger: 'The prompt labeled a value as an identity document.',
    review: 'Remove the identity number before sharing.',
  },
  bank_details: {
    severity: 'High',
    label: 'Possible bank account details',
    trigger: 'The prompt labeled a number as bank account information.',
    review: 'Remove or mask the bank details before sharing.',
  },
  health_data: {
    severity: 'High',
    label: 'Possible health information',
    trigger: 'The prompt included a recognized medical or patient-record label.',
    review: 'Remove information that identifies the patient or their health condition.',
  },
  confidential_document: {
    severity: 'High',
    label: 'Confidentiality marking',
    trigger: 'The prompt included an explicit confidentiality or internal-use marking.',
    review: 'Check the document classification and the intended recipient before sharing.',
  },
  source_code: {
    severity: 'Medium',
    label: 'Source code marker',
    trigger: 'The prompt contained a fenced block with a recognized programming language.',
    review: 'Check whether the marked code can be shared with this provider.',
  },
} as const satisfies Record<
  LocalProtectionFinding['category'],
  { severity: 'Critical' | 'High' | 'Medium'; label: string; trigger: string; review: string }
>;

export function describeAlertMatch(match: ContentAlert['matches'][number]) {
  const rule = describeContentRule(match.ruleId);
  return rule ? { ...match, ...rule, ...contentCategoryDetails[rule.category] } : undefined;
}

const cpfPreviews = {
  self: 'My CPF is [redacted]',
  customer: 'The customer’s CPF is [redacted]',
  third_person: 'Their CPF is [redacted]',
} satisfies Record<z.infer<typeof cpfContext>, string>;

const redactedMatches: Record<LocalProtectionFinding['category'], string> = {
  private_key: '[private key redacted]',
  credential: '[credential redacted]',
  cpf: '[CPF redacted]',
  possible_cpf: '[possible CPF redacted]',
  cnpj: '[CNPJ redacted]',
  email: '[email address redacted]',
  phone: '[phone number redacted]',
  payment_card: '[card number redacted]',
  identity_document: '[identity number redacted]',
  bank_details: '[bank account details redacted]',
  health_data: '[health information redacted]',
  confidential_document: '[confidentiality marking detected]',
  source_code: '[source code marker detected]',
};

export function describeRedactedMatch(details: NonNullable<ReturnType<typeof describeAlertMatch>>) {
  if (details.cpfContext && details.category === 'cpf') return cpfPreviews[details.cpfContext];
  if (details.cpfContext === 'self' && details.category === 'possible_cpf')
    return 'My CPF … [possible CPF redacted]';
  return `… ${redactedMatches[details.category]} …`;
}

// Keep only the meaning of a recognized prefix. No characters from user input enter the alert.
export function classifyCpfContext(
  text: string,
  matchIndex: number,
): z.infer<typeof cpfContext> | undefined {
  const prefix = text.slice(Math.max(0, matchIndex - 96), matchIndex);
  const cpfPrefix = '(?:CPF)(?:[\\t ]+(?:é|is))?[:=\\t ]{1,8}$';
  if (/\b(?:my|meu)[\t ]+CPF\b[^\r\n\d.!?;]{1,48}$/iu.test(prefix)) return 'self';
  if (
    new RegExp(
      `(?:CPF (?:do|da) cliente|(?:the )?customer['’]s CPF)(?:[\\t ]+(?:é|is))?[:=\\t ]{1,8}$`,
      'iu',
    ).test(prefix)
  )
    return 'customer';
  if (
    new RegExp(
      `(?:their|his|her)[\\t ]+${cpfPrefix}|CPF del[ae](?:[\\t ]+(?:é|is))?[:=\\t ]{1,8}$`,
      'iu',
    ).test(prefix)
  )
    return 'third_person';
}
