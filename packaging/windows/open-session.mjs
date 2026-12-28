// An open agent session for Test-ServiceInstall.ps1. It uses WID without a pause until a line
// arrives on the standard input, then once more, and prints what WID answered.
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [command, ...args] = process.argv.slice(2);
const client = new Client({ name: 'wid-update-test', version: '1.0.0' });
const transport = new StdioClientTransport({ command, args });
const ask = async () => {
  const result = await client.callTool({ name: 'wid_list_contexts', arguments: {} });
  return result.isError ? result.content[0].text : 'ok';
};
const report = (values) => console.log(JSON.stringify({ processId: transport.pid, ...values }));

await client.connect(transport);
report({ answer: await ask() });
let updating = true;
void once(process.stdin, 'data').then(() => (updating = false));
const during = {};
while (updating) {
  const answer = await ask();
  during[answer] = (during[answer] ?? 0) + 1;
  await delay(100);
}
report({ answer: await ask(), during });
await client.close();
process.exit();
