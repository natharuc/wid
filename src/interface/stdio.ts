import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureServer, probeService } from '../runtime.js';
import { JournalKey } from '../infrastructure/journal-key.js';
import { NetworkFiles } from '../infrastructure/network-files.js';
import type { AgentId } from '../infrastructure/settings.js';
import { makeMcp } from './mcp.js';
import type { NetworkMcpGateway } from './network-mcp.js';
import type { Source } from '../domain/work.js';
import { promptProtectionAgent } from '../domain/content-alert.js';
import { checkMcpPrompt } from './prompt-protection-hook.js';

const requestTimeoutMs = 15_000;
const waiting = ({ waitSeconds }: { waitSeconds: number }) => requestTimeoutMs + waitSeconds * 1000;

export async function runStdio(
  directory: string,
  agent: AgentId,
  connectBackend: (directory: string) => Promise<string> = ensureServer,
) {
  let url = await connectBackend(directory);
  const journalKey = new JournalKey(directory);
  let generation = 0;
  let recovery: Promise<void> | undefined;

  async function recover(failedGeneration: number) {
    if (failedGeneration !== generation) return;
    recovery ??= connectBackend(directory)
      .then((nextUrl) => {
        url = nextUrl;
        generation++;
      })
      .finally(() => {
        recovery = undefined;
      });
    await recovery;
  }

  async function request(
    path: string,
    body?: unknown,
    networkKey?: string,
    timeoutMs = requestTimeoutMs,
  ) {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const send = async () => {
      const key = networkKey ?? (await journalKey.read());
      const response = await fetch(`${url}${path}`, {
        method: serialized === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-WID-Client': 'wid',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        redirect: 'error',
        body: serialized,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const result = (await response.json().catch(() => ({}))) as { error?: string };
        throw new BackendResponseError(result.error ?? `WID request failed (${response.status}).`);
      }
      return response.json();
    };
    const startedAtGeneration = generation;
    try {
      if ((await probeService(url, directory)) !== 'own')
        throw new TypeError('WID does not answer.');
      return await send();
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      await recover(startedAtGeneration);
      // Mutations keep the exact same source, body and idempotency key on the sole retry.
      return send();
    }
  }
  async function networkGateway(): Promise<NetworkMcpGateway | undefined> {
    try {
      const key = await new NetworkFiles(directory).getAccessKey();
      if (!key) return undefined;
      const path = `/api/network/agent/${agent}`;
      const access = await request(`${path}/access`, undefined, key, 2000);
      if (access?.granted !== true) return undefined;
      return {
        report: (kind, days) => request(`${path}/${kind}?days=${days}`, undefined, key),
      };
    } catch {
      // An optional network service or key cannot disable the work journal.
      return undefined;
    }
  }
  const workPath = `/api/agent/${agent}`;
  const protectionAgent = promptProtectionAgent.safeParse(agent);
  const server = makeMcp(
    {
      create: (input: unknown, source: Source) => request(`${workPath}/tasks`, { input, source }),
      record: (input: unknown, source: Source) => request(`${workPath}/events`, { input, source }),
      tasks: (input) => request(`${workPath}/tasks${query(input)}`),
      task: (id, input) => request(`${workPath}/tasks/${id}${query(input)}`),
      sendMessage: (input, source) =>
        request(`${workPath}/messages`, { input, source }, undefined, waiting(input)),
      readMessages: ({ taskId, ...input }) =>
        request(
          `${workPath}/tasks/${taskId}/messages${query(input)}`,
          undefined,
          undefined,
          waiting(input),
        ),
      search: (input) => request(`${workPath}/search${query(input)}`),
      day: (day, context) => request(`${workPath}/day/${day}${query({ context })}`),
      month: (month, context) => request(`${workPath}/month/${month}${query({ context })}`),
      contexts: () => request(`${workPath}/contexts`),
      usage: (input) => request(`${workPath}/usage${query(input)}`),
    },
    agent,
    await networkGateway(),
    protectionAgent.success
      ? (prompt) => checkMcpPrompt(protectionAgent.data, directory, prompt)
      : undefined,
  );
  await server.connect(new StdioServerTransport());
}

class BackendResponseError extends Error {}

function query(input: Record<string, unknown>) {
  const values = new URLSearchParams();
  for (const [name, value] of Object.entries(input))
    if (value !== undefined) values.set(name, String(value));
  return values.size ? `?${values}` : '';
}

function isTransportFailure(error: unknown) {
  return (
    !(error instanceof BackendResponseError) &&
    (error instanceof TypeError ||
      (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)))
  );
}
