import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureServer } from '../runtime.js';
import { makeMcp } from './mcp.js';
import type { Source } from '../domain/work.js';
export async function runStdio(directory: string, agent: string) {
  let url = await ensureServer(directory);
  let generation = 0;
  let recovery: Promise<void> | undefined;

  async function recover(failedGeneration: number) {
    if (failedGeneration !== generation) return;
    recovery ??= ensureServer(directory)
      .then((nextUrl) => {
        url = nextUrl;
        generation++;
      })
      .finally(() => {
        recovery = undefined;
      });
    await recovery;
  }

  async function request(path: string, body?: unknown) {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const send = async () => {
      const response = await fetch(`${url}/api/agent/${agent}/${path}`, {
        method: serialized === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' },
        body: serialized,
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const result = (await response.json().catch(() => ({}))) as { error?: string };
        throw new BackendResponseError(result.error ?? `WID request failed (${response.status}).`);
      }
      return response.json();
    };
    const startedAtGeneration = generation;
    try {
      return await send();
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      await recover(startedAtGeneration);
      // Mutations keep the exact same source, body and idempotency key on the sole retry.
      return send();
    }
  }
  const server = makeMcp(
    {
      create: (input: unknown, source: Source) => request('tasks', { input, source }),
      record: (input: unknown, source: Source) => request('events', { input, source }),
      snapshot: (context) =>
        request(`snapshot${context ? `?context=${encodeURIComponent(context)}` : ''}`),
      day: (day, context) =>
        request(`day/${day}${context ? `?context=${encodeURIComponent(context)}` : ''}`),
      month: (month, context) =>
        request(`month/${month}${context ? `?context=${encodeURIComponent(context)}` : ''}`),
      contexts: () => request('contexts'),
    },
    agent,
  );
  await server.connect(new StdioServerTransport());
}

class BackendResponseError extends Error {}

function isTransportFailure(error: unknown) {
  return (
    !(error instanceof BackendResponseError) &&
    (error instanceof TypeError ||
      (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)))
  );
}
