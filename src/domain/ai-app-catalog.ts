import type { AiCatalogRule } from './ai-usage.js';

export const AI_APP_CATALOG_VERSION = 5;
export const bundledAiRules: readonly AiCatalogRule[] = [
  {
    id: 'chatgpt',
    service: 'ChatGPT',
    aliases: ['chatgpt'],
    domains: ['chatgpt.com'],
    category: 'desktop',
  },
  {
    id: 'openai-api',
    service: 'OpenAI API',
    aliases: [],
    domains: ['api.openai.com'],
    category: 'api-gateway',
  },
  { id: 'codex', service: 'Codex', aliases: ['codex'], domains: [], category: 'ide-cli' },
  {
    id: 'claude',
    service: 'Claude',
    aliases: ['claude'],
    domains: ['claude.ai', 'api.anthropic.com'],
    category: 'desktop',
  },
  {
    id: 'cursor',
    service: 'Cursor',
    aliases: ['cursor'],
    domains: ['api2.cursor.sh'],
    category: 'ide-cli',
  },
  {
    id: 'copilot',
    service: 'GitHub Copilot',
    aliases: ['github-copilot'],
    domains: ['githubcopilot.com'],
    category: 'ide-cli',
  },
  {
    id: 'gemini',
    service: 'Gemini',
    aliases: ['gemini', 'gemini-cli'],
    domains: ['gemini.google.com', 'generativelanguage.googleapis.com'],
    category: 'ide-cli',
  },
  {
    id: 'deepseek',
    service: 'DeepSeek',
    aliases: ['deepseek'],
    domains: ['chat.deepseek.com', 'api.deepseek.com'],
    category: 'browser',
  },
  {
    id: 'perplexity',
    service: 'Perplexity',
    aliases: ['perplexity'],
    domains: ['www.perplexity.ai', 'api.perplexity.ai'],
    category: 'browser',
  },
  { id: 'opencode', service: 'OpenCode', aliases: ['opencode'], domains: [], category: 'ide-cli' },
  {
    id: 'replit',
    service: 'Replit',
    aliases: ['replit'],
    domains: ['replit.com'],
    category: 'desktop',
  },
  {
    id: 'ollama',
    service: 'Ollama',
    aliases: ['ollama', 'ollama app'],
    domains: [],
    category: 'local-inference',
  },
  {
    id: 'lm-studio',
    service: 'LM Studio',
    aliases: ['lm studio', 'llmster'],
    domains: [],
    category: 'local-inference',
  },
];

function processName(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, '');
}

export function classifyApplication(
  application: string,
  rules: readonly AiCatalogRule[] = bundledAiRules,
) {
  const alias = processName(application);
  const rule = rules.find((candidate) =>
    candidate.aliases.some((name) => processName(name) === alias),
  );
  return rule
    ? {
        service: rule.service,
        reason: `Exact process name match in the AI app catalog (v${AI_APP_CATALOG_VERSION}).`,
        ruleId: rule.id,
        category: rule.category,
        confidence: 'low' as const,
      }
    : null;
}

export function classifyObservedDomain(
  domain: string,
  rules: readonly AiCatalogRule[] = bundledAiRules,
) {
  const hostname = domain.toLowerCase().replace(/\.$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(hostname))
    return null;
  const matches = rules.flatMap((rule) =>
    rule.domains
      .filter((name) => hostname === name || hostname.endsWith(`.${name}`))
      .map((name) => ({ rule, name })),
  );
  const match = matches.sort((a, b) => b.name.length - a.name.length)[0];
  return match
    ? {
        service: match.rule.service,
        ruleId: match.rule.id,
        category: match.rule.category,
        confidence: 'medium' as const,
        reason: `Observed DNS name matched a catalog domain (v${AI_APP_CATALOG_VERSION}).`,
      }
    : null;
}
