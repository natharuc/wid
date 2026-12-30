import { NetworkFiles } from '../infrastructure/network-files.js';
import { networkConsentSchema } from '../domain/network-snapshot.js';
import { ensureServer } from '../runtime.js';
import { readSelectedUtf8 } from './selected-stdin.js';
import { usageImportSchema } from '../domain/ai-usage.js';
import { z } from 'zod';
import { agentIds } from '../infrastructure/settings.js';

interface NetworkCommandOptions {
  application?: string[];
  'retention-days'?: string;
  consent?: boolean;
  confirm?: boolean;
  agent?: string;
}

export async function networkCommand(
  directory: string,
  command: string | undefined,
  options: NetworkCommandOptions,
) {
  if (process.platform !== 'win32') {
    if (command === 'status')
      return console.log(JSON.stringify({ available: false, state: 'disabled' }));
    throw new Error('Network snapshots require Windows.');
  }
  const files = new NetworkFiles(directory);
  if (command === 'access') return console.log(await files.provisionAccessKey());

  if (command === 'share' || command === 'unshare') {
    const agent = z.enum(agentIds).parse(options.agent);
    const enabled = command === 'share';
    if (enabled && !options.consent)
      throw new Error(
        'Agent clients may send aggregate results to external services. Use --consent to approve this agent.',
      );
    const key = await files.provisionAccessKey();
    const response = await request(
      directory,
      key,
      'agent-access',
      { agent, enabled, consent: enabled ? true : undefined },
      'PUT',
    );
    return console.log(JSON.stringify(await response.json()));
  }

  if (command === 'enable') {
    if (!options.consent)
      throw new Error(
        'Choose exact process names with --application. WID samples TCP connections and local UDP endpoints for those processes in your Windows session. Pass --consent to enable the selected scope.',
      );
    const scope = networkConsentSchema.parse({
      applications: options.application ?? [],
      retentionDays:
        options['retention-days'] === undefined ? undefined : Number(options['retention-days']),
      consent: true,
    });
    console.log(`Approved Windows process scope: ${scope.applications.join(', ')}`);
    await request(directory, await files.provisionAccessKey(), 'enable', scope);
    console.log('Network snapshot recording enabled.');
    return;
  }

  if (command === 'purge' && !options.confirm)
    throw new Error(
      'Pass --confirm to delete stored network snapshots. Pause or disable recording first.',
    );
  if (!command || !['status', 'report', 'pause', 'resume', 'disable', 'purge'].includes(command))
    throw new Error('Use widpad network access|status|enable|pause|resume|disable|report|purge.');
  const key = await files.getAccessKey();
  if (!key) {
    if (command === 'status')
      return console.log(JSON.stringify({ available: true, state: 'disabled' }));
    throw new Error('Run widpad network access in your local terminal to provision owner access.');
  }
  if (command === 'status' || command === 'report') {
    const response = await request(directory, key, command === 'report' ? 'export' : 'status');
    return console.log(JSON.stringify(await response.json(), null, 2));
  }
  const result = await request(
    directory,
    key,
    command,
    command === 'purge' ? { confirm: true } : {},
  );
  if (command === 'purge') return console.log(JSON.stringify(await result.json()));
  console.log('Network collection state updated.');
}

async function request(
  directory: string,
  key: string,
  operation: string,
  input?: unknown,
  method = input === undefined ? 'GET' : 'POST',
) {
  const url = await ensureServer(directory);
  const response = await fetch(`${url}/api/network/${operation}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'X-WID-Client': 'wid',
      'Content-Type': 'application/json',
    },
    body: input === undefined ? undefined : JSON.stringify(input),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(result.error ?? `Network command failed (${response.status}).`);
  }
  return response;
}

export async function aiCommand(
  directory: string,
  command: string | undefined,
  consent: boolean,
  extra: boolean,
) {
  if (extra || (command !== 'import' && command !== 'report'))
    throw new Error(
      'Use widpad ai report or pipe authorized aggregate JSON into widpad ai import --consent.',
    );
  if (process.platform !== 'win32')
    throw new Error('AI reports require the local Windows Network workspace.');
  const files = new NetworkFiles(directory);
  if (command === 'report') {
    const key = await files.getAccessKey();
    if (!key)
      throw new Error(
        'Run widpad network access in your local terminal to provision owner access.',
      );
    const response = await request(directory, key, 'ai?days=30');
    return console.log(JSON.stringify(await response.json(), null, 2));
  }
  if (!consent)
    throw new Error('Pass --consent to import owner-authorized aggregate metric records.');
  const text = await readSelectedUtf8(192 * 1024);
  let records: unknown;
  try {
    records = JSON.parse(text);
  } catch {
    throw new Error('Provide a JSON array of aggregate metric records.');
  }
  const input = usageImportSchema.parse({ consent: true, records });
  const response = await request(directory, await files.provisionAccessKey(), 'metrics', input);
  console.log(JSON.stringify(await response.json(), null, 2));
}

export async function securityReportCommand(directory: string) {
  const key = await new NetworkFiles(directory).getAccessKey();
  if (!key)
    throw new Error('Run widpad network access in your local terminal to provision owner access.');
  const report = await request(directory, key, 'security-export');
  console.log(JSON.stringify(await report.json(), null, 2));
}
