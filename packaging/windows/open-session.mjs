// Uses WID for Test-ServiceInstall.ps1 like a person with several agents: one conversation records
// without a pause, and another one opens every second. A line on the standard input ends it. Then
// it prints what failed and how long WID made the agents wait.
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
  await client.connect(transport, { timeout: startLimitMs }).catch(async (error) => {
    await client.close();
    throw new Error(`${error.message} ${errors.trim()}`);
  });
  const call = async (name, input = {}) => {
    const result = await client.callTool({ name, arguments: input });
    if (result.isError) throw new Error(`${name}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text);
  };
  return { client, call, processId: transport.pid };
}

const { client, call, processId } = await open();
const { task } = await call('wid_create_task', {
  title: 'Keep WID through an update',
  context: 'Update test',
  idempotencyKey: `update:${processId}:create`,
});
let records = 1;
let conversations = 0;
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

async function converse() {
  const started = performance.now();
  try {
    const conversation = await open();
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
console.log(JSON.stringify({ processId, records, conversations, longestMs, failures }));
process.exit();
