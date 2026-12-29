// Uses WID for Test-ServiceInstall.ps1 like a person with several agents: one conversation records
// without a pause, and another one opens every second. A line on the standard input ends it. Then
// it prints what failed, how long WID made the agents wait, and how often node.exe did not start.
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [command, ...args] = process.argv.slice(2);
// Codex gives up on a server that needs longer to start.
const startLimitMs = 10_000;
const began = performance.now();
const failures = [];
const longestMs = { wait: 0, start: 0, away: 0 };
const measure = (name, started) => {
  longestMs[name] = Math.max(longestMs[name], Math.round(performance.now() - started));
};
const fail = (what, error) =>
  failures.push(`${what} at ${Math.round((performance.now() - began) / 1000)} s: ${error.message}`);

async function open() {
  const client = new Client({ name: 'wid-update-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command, args, stderr: 'pipe' });
  let errors = '';
  transport.stderr.on('data', (chunk) => (errors += chunk));
  let startError;
  transport.onerror = (error) => (startError ??= error);
  await client.connect(transport, { timeout: startLimitMs }).catch(async (error) => {
    await client.close();
    throw new Error(`${error.message} ${errors.trim()}`, { cause: startError ?? error });
  });
  const call = async (name, input = {}) => {
    const result = await client.callTool({ name, arguments: input });
    if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text);
  };
  return { client, call, processId: transport.pid };
}

// An agent goes on with the tools that it got, so the new version must accept what they allow.
function refused(before, after, path) {
  if (!after) return [`${path} is gone`];
  const found = [];
  for (const name of ['type', 'format', 'pattern'])
    if (after[name] && after[name] !== before[name]) found.push(`${path} has another ${name}`);
  for (const name of ['maxLength', 'maximum', 'maxItems'])
    if (after[name] < (before[name] ?? Infinity)) found.push(`${path} has a lower ${name}`);
  for (const name of ['minLength', 'minimum', 'minItems'])
    if (after[name] > (before[name] ?? -Infinity)) found.push(`${path} has a higher ${name}`);
  if (after.additionalProperties === false && before.additionalProperties !== false)
    found.push(`${path} refuses other inputs`);
  for (const value of (after.enum && before.enum) || [])
    if (!after.enum.includes(value)) found.push(`${path} refuses ${value}`);
  for (const name of after.required ?? [])
    if (!before.required?.includes(name)) found.push(`${path} now needs ${name}`);
  for (const [name, value] of Object.entries(before.properties ?? {}))
    found.push(...refused(value, after.properties?.[name], `${path}.${name}`));
  if (before.items) found.push(...refused(before.items, after.items, `${path}[]`));
  return found;
}
const inputs = async (client) =>
  new Map((await client.listTools()).tools.map(({ name, inputSchema }) => [name, inputSchema]));

const { client, call, processId } = await open();
const before = await inputs(client);
const { task } = await call('wid_create_task', {
  title: 'Keep WID through an update',
  context: 'Update test',
  idempotencyKey: `update:${processId}:create`,
});
let records = 1;
let conversations = 0;
let retries = 0;
let updating = true;
console.log(JSON.stringify({ processId }));
void once(process.stdin, 'data').then(() => (updating = false));

async function record() {
  while (updating) {
    const started = performance.now();
    await call('wid_record_event', {
      taskId: task.id,
      kind: 'progressed',
      note: `Step ${records}`,
      idempotencyKey: `update:${processId}:${records}`,
    }).then(
      () => records++,
      (error) => fail('A record', error),
    );
    measure('wait', started);
    await delay(100);
  }
}

// Windows cannot start node.exe in the moment in which an update replaces it: the earlier file is
// gone, and then the new one is busy. Only a package with another version of it does that.
async function openWhenReplaced(started) {
  for (;;) {
    try {
      return await open();
    } catch (error) {
      const replaced = ['ENOENT', 'EBUSY'].includes(error.cause.code);
      if (!replaced || performance.now() - started > startLimitMs) throw error;
      retries++;
      await delay(100);
    }
  }
}

async function converse() {
  const started = performance.now();
  try {
    const conversation = await openWhenReplaced(started);
    measure('start', started);
    await conversation.client.listTools();
    await conversation.call('wid_list_contexts');
    await conversation.client.close();
    conversations++;
  } catch (error) {
    fail('A new conversation', error);
  }
}

async function openOthers() {
  const open = [];
  while (updating) {
    open.push(converse());
    await delay(1000);
  }
  await Promise.all(open);
}

async function watch() {
  let answered = performance.now();
  while (updating) {
    await fetch('http://127.0.0.1:4318/health', { signal: AbortSignal.timeout(500) }).then(
      () => {
        measure('away', answered);
        answered = performance.now();
      },
      () => {},
    );
    await delay(100);
  }
}

await Promise.all([record(), openOthers(), watch()]);
const stored = await call('wid_get_task', { taskId: task.id });
if (stored.records !== records)
  failures.push(`${records} records answered, ${stored.records} kept`);
await client.close();
const later = await open();
const after = await inputs(later.client);
for (const [name, input] of before) failures.push(...refused(input, after.get(name), name));
await later.client.close();
console.log(JSON.stringify({ processId, records, conversations, retries, longestMs, failures }));
process.exit();
