export interface LocalProtectionFinding {
  category: 'private_key' | 'credential' | 'cpf' | 'cnpj' | 'email' | 'phone' | 'payment_card';
  ruleId: string;
  confidence: 'medium' | 'high';
  count: number;
}

type ContentRule = Omit<LocalProtectionFinding, 'count'> & {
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
    confidence: 'high',
    candidates: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g,
  },
  {
    category: 'credential',
    ruleId: 'database-url-password-v1',
    confidence: 'high',
    candidates:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mssql|mongodb(?:\+srv)?|rediss?):\/\/[^\s:/@?#<>"']{0,128}:[^\s/@?#<>"']{1,256}@[a-z0-9\[]/gi,
  },
  {
    category: 'credential',
    ruleId: 'github-token-shape-v1',
    confidence: 'high',
    candidates: /(?<!\w)(?:gh[pousr]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{40,192})(?!\w)/g,
  },
  {
    category: 'cpf',
    ruleId: 'br-cpf-checksum-v1',
    confidence: 'high',
    candidates: /(?<!\w)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\w)|(?<=\bCPF[: ]{1,4})\d{11}(?!\w)/gi,
    accepts: validCpf,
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
];

export const localProtectionInputLimit = 64 * 1024;

export function checkSelectedText(text: string): LocalProtectionFinding[] {
  const findings: LocalProtectionFinding[] = [];
  for (const { category, ruleId, confidence, candidates, accepts } of contentRules) {
    let count = 0;
    for (const [candidate] of text.matchAll(candidates)) {
      if (!accepts || accepts(candidate)) count++;
    }
    if (count > 0) findings.push({ category, ruleId, confidence, count });
  }
  return findings;
}
