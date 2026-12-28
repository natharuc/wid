import { z } from 'zod';
import {
  classifyCpfContext,
  contentCategoryDetails,
  type ContentAlertEvidence,
  type ContentProtectionMode,
  type PromptProtectionAgent,
} from '../domain/content-alert.js';
import { detectSelectedContent, localProtectionInputLimit } from '../domain/local-protection.js';
import { JournalKey } from '../infrastructure/journal-key.js';
import { NetworkFiles } from '../infrastructure/network-files.js';
import { promptProtectionSetting, SettingsStore } from '../infrastructure/settings.js';
import { probeService } from '../runtime.js';
import { readSelectedUtf8 } from './selected-stdin.js';

const submission = z.object({ hook_event_name: z.literal('UserPromptSubmit'), prompt: z.string() });

export function inspectAgentPrompt(
  agent: PromptProtectionAgent,
  input: unknown,
  mode: ContentProtectionMode,
) {
  if (mode === 'off') return {};
  const parsed = submission.safeParse(input);
  if (!parsed.success) return {};
  const { prompt } = parsed.data;
  if (Buffer.byteLength(prompt) > localProtectionInputLimit)
    return {
      output: { systemMessage: 'WID skipped this prompt because it exceeds the 64 KiB limit.' },
    };
  // Code is the normal content of a prompt to these agents.
  const detections = detectSelectedContent(prompt).filter(
    ({ finding }) => finding.category !== 'source_code',
  );
  if (!detections.length) return {};
  const categories = [...new Set(detections.map(({ finding }) => finding.category))].map(
    (category) => contentCategoryDetails[category],
  );
  const blocked =
    mode === 'block-critical' && categories.some(({ severity }) => severity === 'Critical');
  const names = categories.map(({ label }) => label.toLowerCase()).join(', ');
  return {
    evidence: {
      agent,
      matches: detections.map(({ finding, firstMatchIndex }) => {
        const { ruleId, count, category } = finding;
        const cpfContext =
          category === 'cpf' || category === 'possible_cpf'
            ? classifyCpfContext(prompt, firstMatchIndex)
            : undefined;
        return cpfContext ? { ruleId, count, cpfContext } : { ruleId, count };
      }),
      outcome: blocked ? 'blocked' : 'flagged',
    } satisfies ContentAlertEvidence,
    output: blocked
      ? {
          decision: 'block',
          reason: 'WID found a possible credential or private key. Remove it before sending.',
        }
      : {
          systemMessage: `WID found possible sensitive content: ${names}. See Alerts on the Security page of WID.`,
        },
  };
}

// The service keeps what a check found. A file written here could stay inside the app that runs
// the agent, where the service cannot see it.
async function publish(
  directory: string,
  port: number,
  path: string,
  key: string | undefined,
  body: unknown,
) {
  const url = `http://127.0.0.1:${port}`;
  if (!key || (await probeService(url, directory)) !== 'own') return false;
  const response = await fetch(url + path, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(1200),
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'X-WID-Client': 'wid',
    },
    body: JSON.stringify(body),
  });
  return response.status === 204;
}

export async function runPromptProtectionHook(agent: PromptProtectionAgent, directory: string) {
  const settings = await new SettingsStore(directory).readForPromptCheck();
  const mode = settings[promptProtectionSetting[agent]];
  if (mode === 'off') return {};
  let input: unknown;
  try {
    // JSON can expand each prompt byte to six ASCII characters.
    input = JSON.parse(await readSelectedUtf8(416 * 1024));
  } catch {
    return {
      systemMessage:
        'WID could not check this prompt because the hook input was invalid or too large.',
    };
  }
  const [output] = await Promise.all([
    checkPrompt(agent, directory, input, settings.port, mode),
    reportCheck(agent, directory, settings.port),
  ]);
  return output;
}

// Agents skip a hook silently when its connection is down, so the Security page shows the last
// check that really ran.
const reportCheck = (agent: PromptProtectionAgent, directory: string, port: number) =>
  new JournalKey(directory)
    .read()
    .then((key) => publish(directory, port, `/api/agent/${agent}/prompt-check`, key, {}))
    .catch(() => false);

export async function checkMcpPrompt(
  agent: PromptProtectionAgent,
  directory: string,
  prompt: string,
) {
  const settings = await new SettingsStore(directory).readForPromptCheck();
  const mode = settings[promptProtectionSetting[agent]];
  // The prompt does not wait for this.
  if (mode !== 'off') void reportCheck(agent, directory, settings.port);
  const input = { hook_event_name: 'UserPromptSubmit', prompt };
  return checkPrompt(agent, directory, input, settings.port, mode);
}

async function checkPrompt(
  agent: PromptProtectionAgent,
  directory: string,
  input: unknown,
  port: number,
  mode: ContentProtectionMode,
) {
  const result = inspectAgentPrompt(agent, input, mode);
  if (!result.evidence) return result.output ?? {};
  const persisted = await new NetworkFiles(directory)
    .getAccessKey()
    .then((key) => publish(directory, port, '/api/network/content-alerts', key, result.evidence))
    .catch(() => false);
  if (persisted || 'decision' in result.output) return result.output;
  return {
    ...result.output,
    systemMessage: 'WID found possible sensitive content. The local alert could not be saved.',
  };
}
