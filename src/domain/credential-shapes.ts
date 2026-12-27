export interface CredentialShape {
  ruleId: string;
  label: string;
  candidates: RegExp;
}

// Provider formats with a fixed marker. A value without a recognizable marker is left to the
// labelled rules, because guessing from randomness alone produces mostly false alarms.
export const credentialShapes: readonly CredentialShape[] = [
  {
    ruleId: 'anthropic-key-v1',
    label: 'Anthropic key',
    candidates: /(?<![\w-])sk-ant-[a-z]{3,8}\d{2}-[\w-]{32,200}(?![\w-])/g,
  },
  {
    ruleId: 'openai-key-v1',
    label: 'OpenAI key',
    candidates:
      /(?<![\w-])sk-(?:(?:proj|svcacct|admin)-[\w-]{40,220}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})(?![\w-])/g,
  },
  {
    ruleId: 'ai-provider-key-v1',
    label: 'AI provider key',
    candidates:
      /(?<![\w-])(?:sk-or-v1-[0-9a-f]{64}|gsk_[A-Za-z0-9]{52}|xai-[A-Za-z0-9]{80}|pplx-[A-Za-z0-9]{48,64}|r8_[A-Za-z0-9]{37}|hf_[A-Za-z]{34})(?![\w-])/g,
  },
  {
    ruleId: 'aws-access-key-v1',
    label: 'AWS access key',
    candidates: /(?<!\w)(?:AKIA|ASIA)[A-Z2-7]{16}(?!\w)/g,
  },
  {
    ruleId: 'azure-storage-key-v1',
    label: 'Azure account key',
    candidates: /(?<=\b(?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{42,86}={1,2}/g,
  },
  {
    ruleId: 'azure-shared-signature-v1',
    label: 'Azure shared access signature',
    candidates: /(?<=[?&;]sig=)[A-Za-z0-9%+/]{40,120}(?:%3D|=)/gi,
  },
  {
    ruleId: 'azure-client-secret-v1',
    label: 'Azure client secret',
    candidates: /(?<![\w~.-])[\w~.-]{3}\dQ~[\w~.-]{31,34}(?![\w~.-])/g,
  },
  {
    ruleId: 'azure-devops-token-v1',
    label: 'Azure DevOps token',
    candidates: /(?<!\w)[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}(?!\w)/g,
  },
  {
    ruleId: 'connection-string-password-v1',
    label: 'Database connection string',
    candidates:
      /(?<=\b(?:server|data source|host|addr|address)[ ]?=[^;\r\n]{1,160};[^\r\n]{0,300}?\b(?:password|pwd)[ ]?=[ ]?)[^\s;"'<{$%*]{4,128}/gi,
  },
  {
    ruleId: 'url-password-v1',
    label: 'Password inside a URL',
    candidates: /(?<=\bhttps?:\/\/[^\s:/@?#<>"'{}$]{1,64}:)[^\s/@?#<>"'{}$*]{4,128}(?=@[a-z0-9])/gi,
  },
  {
    ruleId: 'slack-token-v1',
    label: 'Slack token',
    candidates:
      /(?<![\w-])(?:xox[abeoprs]-[A-Za-z0-9-]{20,250}|xapp-\d-[A-Za-z0-9-]{20,250})(?![\w-])|https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9+/]{40,90}/g,
  },
  {
    ruleId: 'discord-token-v1',
    label: 'Discord token',
    candidates:
      /(?<![\w-])[MNO][\w-]{23,25}\.[\w-]{6}\.[\w-]{27,38}(?![\w-])|https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[\w-]{60,72}/g,
  },
  {
    ruleId: 'telegram-token-v1',
    label: 'Telegram bot token',
    candidates: /(?<!\w)\d{8,10}:AA[\w-]{33}(?![\w-])/g,
  },
  {
    ruleId: 'payment-provider-key-v1',
    label: 'Payment provider key',
    candidates:
      /(?<!\w)(?:(?:sk|rk)_live_[A-Za-z0-9]{20,247}|whsec_[A-Za-z0-9+/]{32,64}|APP_USR-\d{10,20}-\d{6}-[a-f0-9]{32}-\d{5,12})(?!\w)/g,
  },
  {
    ruleId: 'gitlab-token-v1',
    label: 'GitLab token',
    candidates: /(?<![\w-])gl(?:pat|dt|ft|rt|ptt|cbt|oas|agent|soat)-[\w.-]{20,120}(?![\w-])/g,
  },
  {
    ruleId: 'package-registry-token-v1',
    label: 'Package registry token',
    candidates: /(?<!\w)(?:npm_[A-Za-z0-9]{36}|pypi-AgEIcHlwaS5vcmc[\w-]{50,200})(?![\w-])/g,
  },
  {
    ruleId: 'google-oauth-secret-v1',
    label: 'Google OAuth secret',
    candidates: /(?<![\w-])(?:GOCSPX-[\w-]{28}|ya29\.[\w-]{40,400}|1\/\/0[\w-]{40,160})(?![\w-])/g,
  },
  {
    ruleId: 'platform-token-v1',
    label: 'Platform token',
    candidates:
      /(?<![\w-])(?:do[opr]_v1_[a-f0-9]{64}|sbp_[a-f0-9]{40}|sb_secret_[\w-]{20,80}|lin_api_[A-Za-z0-9]{40}|ntn_[A-Za-z0-9]{40,60}|figd_[\w-]{40,80}|SG\.[\w-]{22}\.[\w-]{43}|AGE-SECRET-KEY-1[0-9A-Z]{58})(?![\w-])/g,
  },
  {
    ruleId: 'signed-token-v1',
    label: 'Signed access token (JWT)',
    candidates: /(?<![\w.-])eyJ[\w-]{10,2000}\.eyJ[\w-]{10,6000}\.[\w-]{20,1000}(?![\w-])/g,
  },
];

const placeholderText =
  /example|placeholder|redacted|changeme|your[_-]|dummy|sample|xxxx|0000000|1234567890abcdef|\.\.\.|\*\*\*/i;

// Documentation samples and repeated filler are not secrets.
export function isPlaceholder(candidate: string) {
  return placeholderText.test(candidate) || new Set(candidate.slice(-24)).size < 4;
}
