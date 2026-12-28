import { credentialShapes, isPlaceholder } from './credential-shapes.js';

export interface LocalProtectionFinding {
  category:
    | 'private_key'
    | 'credential'
    | 'cpf'
    | 'possible_cpf'
    | 'cnpj'
    | 'email'
    | 'phone'
    | 'payment_card'
    | 'identity_document'
    | 'bank_details'
    | 'health_data'
    | 'confidential_document'
    | 'source_code';
  ruleId: string;
  confidence: 'medium' | 'high';
  count: number;
}

type ContentRule = Omit<LocalProtectionFinding, 'count'> & {
  label?: string;
  candidates: RegExp;
  accepts?: (candidate: string) => boolean;
};

function modulo11Digit(characters: string, weight: (index: number) => number) {
  const sum = Array.from(characters).reduce(
    (total, character, index) => total + (character.charCodeAt(0) - 48) * weight(index),
    0,
  );
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

function validCpf(candidate: string) {
  const digits = candidate.replace(/\D/g, '');
  if (/^(\d)\1+$/.test(digits)) return false;
  const base = digits.slice(0, 9);
  const first = modulo11Digit(base, (index) => 10 - index);
  const second = modulo11Digit(`${base}${first}`, (index) => 11 - index);
  return digits.endsWith(`${first}${second}`);
}

const cpfLabel = /(?<=\bCPF\b[^\r\n\d.!?;]{0,48})/;
const flexibleCpf = /(?<![\w.-])\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?![\w-])/;
const labelledCpfCandidate = cpfLabel.source + flexibleCpf.source;
const formattedCpf = /(?<!\w)\d{3}\.\d{3}\.\d{3}-\d{2}(?![\w-])/;

function cnpjDigit(characters: string) {
  return modulo11Digit(characters, (index) => 2 + ((characters.length - 1 - index) % 8));
}

function validCnpj(candidate: string) {
  const characters = candidate.replace(/[./-]/g, '').toUpperCase();
  if (/^(\d)\1+$/.test(characters)) return false;
  const base = characters.slice(0, 12);
  const first = cnpjDigit(base);
  const second = cnpjDigit(`${base}${first}`);
  return characters.endsWith(`${first}${second}`);
}

function validPaymentCard(candidate: string) {
  const digits = candidate.replace(/\D/g, '');
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    const digit = Number(digits[index]);
    const doubled = (digits.length - 1 - index) % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

const contentRules: readonly ContentRule[] = [
  {
    category: 'private_key',
    ruleId: 'private-key-header-v1',
    label: 'Private key',
    confidence: 'high',
    candidates:
      /-----BEGIN (?:(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g,
  },
  {
    category: 'credential',
    ruleId: 'database-url-password-v1',
    label: 'Password inside a database URL',
    confidence: 'high',
    candidates:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mssql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:/@?#<>"']{0,128}:[^\s/@?#<>"']{1,256}@[a-z0-9\[]/gi,
  },
  {
    category: 'credential',
    ruleId: 'github-token-shape-v1',
    label: 'GitHub token',
    confidence: 'high',
    candidates: /(?<!\w)(?:gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{40,192})(?!\w)/g,
  },
  {
    category: 'credential',
    ruleId: 'google-api-key-shape-v1',
    label: 'Google API key',
    confidence: 'high',
    candidates: /(?<![\w-])AIza[a-zA-Z0-9_-]{35}(?![\w-])/g,
  },
  ...credentialShapes.map((shape): ContentRule => ({
    category: 'credential',
    confidence: 'high',
    accepts: (candidate) => !isPlaceholder(candidate),
    ...shape,
  })),
  {
    category: 'credential',
    ruleId: 'authorization-bearer-v1',
    label: 'Bearer token',
    confidence: 'high',
    accepts: (candidate) => !isPlaceholder(candidate),
    candidates:
      /(?<=\bauthorization[\t ]{0,4}:[\t ]{0,4}bearer[\t ]{1,4})[a-z0-9_.~+/=-]{12,512}(?![a-z0-9_.~+/=-])/gi,
  },
  {
    category: 'credential',
    ruleId: 'assigned-secret-v1',
    label: 'Labelled password or secret',
    confidence: 'medium',
    candidates:
      /(?<=\b(?:password|senha|api[_ -]?key|client[_ -]?secret|aws_secret_access_key)[\t ]{0,4}[:=][\t ]{0,4}["']?)[a-z0-9!@#$%^&*_.~+/=-]{8,256}(?![a-z0-9!@#$%^&*_.~+/=-])/gi,
    accepts: (candidate) =>
      !/^(?:redacted|changeme|your[_-]|placeholder|example|test[_-]|x{8,})/i.test(candidate),
  },
  {
    category: 'credential',
    ruleId: 'labelled-one-time-code-v1',
    label: 'One-time code',
    confidence: 'medium',
    candidates:
      /(?<=\b(?:otp|2fa code|verification code|código de verificação)[\t ]{0,4}[:=][\t ]{0,4})\d{6,8}(?!\d)/gi,
  },
  {
    category: 'cpf',
    ruleId: 'br-cpf-checksum-v1',
    confidence: 'high',
    candidates: new RegExp(`${formattedCpf.source}|${labelledCpfCandidate}`, 'giu'),
    accepts: validCpf,
  },
  {
    category: 'possible_cpf',
    ruleId: 'br-cpf-labelled-unverified-v1',
    confidence: 'medium',
    candidates: new RegExp(labelledCpfCandidate, 'giu'),
    accepts: (candidate) =>
      !validCpf(candidate) && !/^(\d)\1{10}$/.test(candidate.replace(/\D/g, '')),
  },
  {
    category: 'cnpj',
    ruleId: 'br-cnpj-checksum-v1',
    confidence: 'high',
    candidates:
      /(?<!\w)[a-z0-9]{2}\.[a-z0-9]{3}\.[a-z0-9]{3}\/[a-z0-9]{4}-\d{2}(?!\w)|(?<=\bCNPJ[: ]{1,5})[a-z0-9]{12}\d{2}(?!\w)/gi,
    accepts: validCnpj,
  },
  {
    category: 'email',
    ruleId: 'email-shape-v1',
    confidence: 'medium',
    candidates:
      /(?<![\w.+'%/:-])[a-z0-9][a-z0-9_.+'%-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,63}(?![\w-])/gi,
  },
  {
    category: 'phone',
    ruleId: 'br-phone-format-v1',
    confidence: 'medium',
    candidates: /(?<!\w)(?:\+55[ ]?)?\([1-9]\d\)[ ]?(?:9\d{4}|[2-5]\d{3})-\d{4}(?!\w)/g,
  },
  {
    category: 'payment_card',
    ruleId: 'payment-card-luhn-v1',
    confidence: 'medium',
    candidates: /(?<![\w-])(?:\d{4}([ -])\d{4}\1\d{4}\1\d{4}|\d{13,19})(?![\w-])/g,
    accepts: validPaymentCard,
  },
  {
    category: 'identity_document',
    ruleId: 'labelled-identity-document-v1',
    confidence: 'medium',
    candidates:
      /(?<=\b(?:passport|passaporte|CNH|RG)[\t ]{0,4}[:=][\t ]{0,4})[a-z]{0,3}\d[0-9. -]{3,15}[0-9x](?!\w)/gi,
  },
  {
    category: 'bank_details',
    ruleId: 'labelled-bank-details-v1',
    confidence: 'medium',
    candidates:
      /(?<=\b(?:bank account|conta bancária|conta corrente|agência bancária)[\t ]{0,4}[:=][\t ]{0,4})\d[0-9. -]{2,20}\d(?!\w)/gi,
  },
  {
    category: 'health_data',
    ruleId: 'labelled-health-information-v1',
    confidence: 'medium',
    candidates:
      /(?<=\b(?:medical diagnosis|diagnóstico médico|patient record|prontuário médico)[\t ]{0,4}[:=][\t ]{0,4})[^\s\r\n][^\r\n]{2,95}/gi,
    accepts: (candidate) => !/^\[|^(?:redacted|unknown|none|example)\b/i.test(candidate),
  },
  {
    category: 'confidential_document',
    ruleId: 'document-classification-marking-v1',
    confidence: 'medium',
    candidates:
      /^[\t ]*(?:(?:classification|classificação)[\t ]*:[\t ]*)?(?:confidential|confidencial|internal use only|uso interno)\b[\t .!\u2013\u2014-]*$/gim,
  },
  {
    category: 'source_code',
    ruleId: 'language-marked-code-fence-v1',
    confidence: 'medium',
    candidates:
      /^[\t ]*(?:```|~~~)(?:javascript|js|typescript|tsx?|jsx|python|py|csharp|cs|java|cpp|c\+\+|go|rust|rs|ruby|rb|php|sql|bash|sh|powershell|ps1|html|css)[\t ]*\r?$/gim,
  },
];

export const localProtectionInputLimit = 64 * 1024;

export function describeContentRule(ruleId: string) {
  const rule = contentRules.find((candidate) => candidate.ruleId === ruleId);
  if (rule)
    return {
      ruleId: rule.ruleId,
      category: rule.category,
      confidence: rule.confidence,
      ...(rule.label ? { ruleLabel: rule.label } : {}),
    };
}
export const contentRuleCount = contentRules.length;

const credentialRules = contentRules.filter(
  ({ category, confidence }) =>
    confidence === 'high' && (category === 'credential' || category === 'private_key'),
);

const personalRules = contentRules.filter(
  ({ ruleId }) => ruleId === 'br-cpf-checksum-v1' || ruleId === 'payment-card-luhn-v1',
);
const historyRules = [
  ...credentialRules.map((rule) => ({ ...rule, personal: false })),
  // Unformatted digit runs are mostly identifiers in tool output, so they are left out here.
  ...personalRules.map((rule) => ({
    ...rule,
    personal: true,
    accepts: (candidate: string) => /[ .-]/.test(candidate) && rule.accepts!(candidate),
  })),
];

export interface SensitiveMatch {
  ruleId: string;
  personal: boolean;
  value: string;
  index: number;
}

// The caller must reduce each value to a keyed fingerprint or a count, and never keep it.
export function credentialMatches(text: string): SensitiveMatch[] {
  return historyRules.flatMap(({ ruleId, personal, candidates, accepts }) =>
    [...text.matchAll(candidates)]
      .filter(([value]) => !accepts || accepts(value))
      .map((match) => ({ ruleId, personal, value: match[0], index: match.index })),
  );
}

// A quick test for text that cannot contain anything credentialMatches would report.
export const mayContainSensitive = (text: string) => sensitiveHint.test(text);
const sensitiveHint =
  /PRIVATE KEY|:\/\/[^\s/@"<>]{0,300}:[^\s/@"<>]{1,300}@|gh[pousr]_\w{30}|github_pat_|AIza[\w-]{30}|sk-[\w-]{30}|gsk_\w{40}|xai-\w{40}|pplx-\w{40}|r8_\w{30}|hf_\w{30}|A(?:KI|SI)A[A-Z2-7]{16}|(?:AccountKey|SharedAccessKey)=|[?&;]sig=|\dQ~|AZDO|(?:password|pwd) ?=|xox[abeoprs]-|xapp-\d|hooks\.slack\.com|\.[\w-]{6}\.[\w-]{27}|discord(?:app)?\.com\/api\/webhooks|\d:AA[\w-]{33}|[sr]k_live_|whsec_|APP_USR-|gl(?:pat|dt|ft|rt|ptt|cbt|oas|agent|soat)-|npm_\w{36}|pypi-Ag|GOCSPX-|ya29\.|1\/\/0[\w-]{40}|do[opr]_v1_|sbp_|sb_secret_|lin_api_|ntn_|figd_|SG\.[\w-]{22}\.|AGE-SECRET-KEY|eyJ[\w-]{10,2000}\.eyJ|bearer[ \t\\]|\d{3}\.\d{3}\.\d{3}-\d{2}|CPF\b[^\r\n\d.!?;]{0,200}\d{3}|\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}/i;

// Names of the recognized credential types in a text. The values never leave this function.
export function detectCredentials(text: string): string[] {
  return credentialRules
    .filter(({ candidates, accepts }) =>
      [...text.matchAll(candidates)].some(([candidate]) => !accepts || accepts(candidate)),
    )
    .map(({ label, ruleId }) => label ?? ruleId);
}

export function checkSelectedText(text: string): LocalProtectionFinding[] {
  return detectSelectedContent(text).map(({ finding }) => finding);
}

export function detectSelectedContent(text: string) {
  const detections: { finding: LocalProtectionFinding; firstMatchIndex: number }[] = [];
  for (const { category, ruleId, confidence, candidates, accepts } of contentRules) {
    let count = 0;
    let firstMatchIndex = 0;
    for (const match of text.matchAll(candidates)) {
      if (accepts && !accepts(match[0])) continue;
      if (count === 0) firstMatchIndex = match.index;
      count++;
    }
    if (count > 0) {
      detections.push({ finding: { category, ruleId, confidence, count }, firstMatchIndex });
    }
  }
  return detections;
}
