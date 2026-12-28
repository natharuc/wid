import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { promptProtectionAgent } from '../domain/content-alert.js';
import { JournalKey } from '../infrastructure/journal-key.js';
import { NetworkFiles } from '../infrastructure/network-files.js';
import type { AgentId } from '../infrastructure/settings.js';
import { ensureServer, probeService, serviceUrl } from '../runtime.js';
import { VERSION } from '../version.js';
import { makeMcp, promptCheckTool } from './mcp.js';
import { checkMcpPrompt } from './prompt-protection-hook.js';
import type { WorkGateway } from './views.js';

const listTimeoutMs = 5000;
// A tool waits up to 50 seconds for the message of another agent.
const callTimeoutMs = 65_000;

// An agent keeps this process while a conversation is open, also when an update replaces WID. So it
// has no rules of its own: it passes every call on, and the installed version decides which tools
// there are, what they accept and what they answer.
export async function runStdio(
  directory: string,
  agent: AgentId,
  connectBackend: (directory: string) => Promise<string> = ensureServer,
) {
  const own = await ownTools(directory, agent);
  const journalKey = () => new JournalKey(directory).read();
  const networkFiles = new NetworkFiles(directory);
  let url = await serviceUrl(directory);
  let generation = 0;
  let recovery: Promise<void> | undefined;
  // Only these get the network owner key. Every other call carries the journal key.
  let networkTools = new Set<string>();
  // What the agent got last, and the version of the service that gave it.
  let known: { tools?: Tool[]; version?: string } = {};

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

  async function send<T>(
    method: 'tools/list' | 'tools/call',
    params: object,
    key: string | undefined,
  ) {
    const response = await fetch(`${url}/mcp/${agent}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(method === 'tools/list' ? listTimeoutMs : callTimeoutMs),
    });
    const { result, error } = (await response.json().catch((problem) => {
      if (response.ok) throw problem;
      return {};
    })) as { result?: T; error?: string | { message: string } };
    if (!result)
      throw new ServiceError(
        (typeof error === 'string' ? error : error?.message) ??
          `WID request failed (${response.status}).`,
      );
    return { result, version: response.headers.get('x-wid-version') ?? undefined };
  }

  async function call(params: { name: string }) {
    const startedAtGeneration = generation;
    const attempt = async () =>
      send<CallToolResult>(
        'tools/call',
        params,
        await (networkTools.has(params.name) ? networkFiles.getAccessKey() : journalKey()),
      );
    try {
      if ((await probeService(url, directory)) !== 'own')
        throw new TypeError('WID does not answer.');
      return await attempt();
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      await recover(startedAtGeneration);
      // The sole retry sends the same call again, with the same idempotency key.
      return attempt();
    }
  }

  // An agent gives up on a server that starts slowly, so this does not wait for the service.
  async function currentTools(): Promise<{ tools: Tool[]; version?: string }> {
    const { tools: ownList } = await own.listTools();
    try {
      if ((await probeService(url, directory)) !== 'own') return { tools: ownList };
      const list = (key: string | undefined) => send<{ tools: Tool[] }>('tools/list', {}, key);
      const { result: work, version } = await list(await journalKey());
      // An optional network service or key cannot disable the work journal.
      const all = await networkFiles
        .getAccessKey()
        .then(async (key) => (key ? (await list(key)).result : work))
        .catch(() => work);
      const workNames = new Set(work.tools.map(({ name }) => name));
      networkTools = new Set(
        all.tools.map(({ name }) => name).filter((name) => !workNames.has(name)),
      );
      return {
        tools: [...all.tools, ...ownList.filter(({ name }) => name === promptCheckTool)],
        version,
      };
    } catch {
      return { tools: ownList };
    }
  }

  const server = new Server(
    { name: 'wid', version: VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions: own.getInstructions() },
  );

  // After an update, the agent still has the tools of the earlier version.
  async function announceTools(version: string) {
    const { tools } = known;
    known = { tools, version };
    const current = (await currentTools()).tools;
    if (!isDeepStrictEqual(plain(current), plain(tools))) await server.sendToolListChanged();
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    known = await currentTools();
    return { tools: known.tools };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const request = { name: params.name, arguments: params.arguments };
    // This one works without the service.
    if (request.name === promptCheckTool) return (await own.callTool(request)) as CallToolResult;
    try {
      const { result, version } = await call(request);
      if (known.tools && version && version !== known.version)
        void announceTools(version).catch(() => {});
      return result;
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: (error as Error).message }] };
    }
  });
  await server.connect(new StdioServerTransport());
  // Starts WID where no Windows service does it. A call that comes meanwhile waits for the same.
  void recover(generation).catch(() => {});
}

// The tools of this version. They describe WID while the service is away, and check a prompt even
// then. The other calls never run here.
async function ownTools(directory: string, agent: AgentId) {
  const protectionAgent = promptProtectionAgent.safeParse(agent);
  const client = new Client({ name: 'wid', version: VERSION });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await makeMcp(
    {} as WorkGateway,
    agent,
    undefined,
    protectionAgent.success
      ? (prompt) => checkMcpPrompt(protectionAgent.data, directory, prompt)
      : undefined,
  ).connect(far);
  await client.connect(near);
  return client;
}

// Only what JSON can say about a value.
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

class ServiceError extends Error {}

function isTransportFailure(error: unknown) {
  return (
    !(error instanceof ServiceError) &&
    (error instanceof TypeError ||
      (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)))
  );
}
