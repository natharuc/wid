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

const timeoutsMs = {
  // An agent gives up on a server that starts slowly.
  'tools/list': { proof: 700, answer: 5000 },
  // A tool waits up to 50 seconds for the message of another agent.
  'tools/call': { proof: 5000, answer: 65_000 },
};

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
  let recovery: Promise<void> | undefined;
  let announcement: Promise<void> | undefined;
  // Only these get the network owner key. Every other call carries the journal key.
  let networkTools = new Set<string>();
  // What the agent got last, and the version of the service that gave it.
  let known: { tools?: Tool[]; version?: string } = {};

  // Starts WID where no Windows service does it, or waits for the service.
  const recover = () =>
    (recovery ??= connectBackend(directory)
      .then((found) => {
        url = found;
      })
      .finally(() => {
        recovery = undefined;
      }));

  async function send<T>(method: keyof typeof timeoutsMs, params: object, key: string | undefined) {
    const { proof, answer } = timeoutsMs[method];
    // Another program can have taken the port since the last request.
    if ((await probeService(url, directory, proof)) !== 'own')
      throw new TypeError('WID does not answer.');
    const response = await fetch(`${url}/mcp/${agent}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(answer),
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
    const attempt = async () =>
      send<CallToolResult>(
        'tools/call',
        params,
        await (networkTools.has(params.name) ? networkFiles.getAccessKey() : journalKey()),
      );
    try {
      return await attempt();
    } catch (error) {
      if (!isTransportFailure(error)) throw error;
      await recover();
      // The sole retry sends the same call again, with the same idempotency key.
      return attempt();
    }
  }

  // Without a version, the service did not answer, and these are the tools of this program.
  async function currentTools(): Promise<{ tools: Tool[]; version?: string }> {
    const { tools: ownList } = await own.listTools();
    const list = (key: string | undefined) => send<{ tools: Tool[] }>('tools/list', {}, key);
    try {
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
  async function announceTools() {
    const { tools, version } = await currentTools();
    // The next call tries again.
    if (!version) return;
    const changed = !isDeepStrictEqual(plain(tools), plain(known.tools));
    known.version = version;
    if (changed) await server.sendToolListChanged();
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
        announcement ??= announceTools()
          .catch(() => {})
          .finally(() => {
            announcement = undefined;
          });
      return result;
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: (error as Error).message }] };
    }
  });
  await server.connect(new StdioServerTransport());
  // The agent does not wait for this. A call that needs WID meanwhile does.
  void recover().catch(() => {});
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
