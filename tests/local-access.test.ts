import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { AiHistory } from '../src/infrastructure/ai-history.js';
import { JournalKey } from '../src/infrastructure/journal-key.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { createApp } from '../src/interface/http.js';
import { NetworkBrowserSessions } from '../src/interface/network-browser-sessions.js';

test('the journal key is created once and compared exactly', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keys = await Promise.all(
    Array.from({ length: 5 }, () => new JournalKey(directory).provision()),
  );
  assert.equal(new Set(keys).size, 1);
  assert.deepEqual(await readdir(directory), ['journal.key']);
  const access = new JournalKey(directory);
  assert.equal(await access.authorizes(`Bearer ${keys[0]}`), true);
  for (const header of [undefined, '', keys[0], `Bearer ${'A'.repeat(43)}`, `Bearer ${keys[0]}A`])
    assert.equal(await access.authorizes(header), false);
  const proof = await access.prove('challenge');
  assert.equal(await access.accepts('challenge', proof), true);
  for (const [challenge, answer] of [
    ['other', proof],
    ['challenge', keys[0]],
    ['challenge', undefined],
  ] as const)
    assert.equal(await access.accepts(challenge, answer), false);
  await writeFile(join(directory, 'journal.key'), 'short');
  await assert.rejects(new JournalKey(directory).read(), /invalid/);
  assert.equal(await readFile(join(directory, 'journal.key'), 'utf8'), 'short');
  // Only the service replaces it, and keeps what was there.
  const replaced = await new JournalKey(directory).provision();
  assert.notEqual(replaced, keys[0]);
  assert.equal(await new JournalKey(directory).read(), replaced);
  assert.equal(await readFile(join(directory, 'journal.key.invalid'), 'utf8'), 'short');
});

test('journal, agent and MCP routes require a verified browser or the local key', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-access-'));
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  const settings = new SettingsStore(directory);
  await settings.update((current) => ({ ...current, agents: { ...current.agents, codex: true } }));
  const key = new JournalKey(directory);
  let peerOwned = false;
  let answered = true;
  let stopped = 0;
  const aiHistory = new AiHistory({
    directory,
    home: directory,
    enabled: async () => (await settings.read()).aiHistory,
    journalKey: () => key.provision(),
  });
  const app = createApp({
    work: new WorkService(store),
    messages: new TaskMessages(store),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', directory),
    aiHistory,
    webPath: directory,
    access: {
      authorizes: (header) => key.authorizes(header),
      prove: (challenge) => key.prove(challenge),
      browserSessions: new NetworkBrowserSessions(async () => {
        if (!answered) throw new Error('Windows did not answer in time.');
        return peerOwned;
      }),
    },
    onShutdown: () => stopped++,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await aiHistory.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const wid = { 'X-WID-Client': 'wid' };
  const status = async (path: string, init?: RequestInit) => (await fetch(url + path, init)).status;

  assert.equal(await status('/health'), 200);
  const health = async (headers: Record<string, string>) =>
    (await (await fetch(`${url}/health`, { headers })).json()) as { proof?: string };
  const challenge = 'a-challenge-of-the-program';
  const { proof } = await health({ 'X-WID-Challenge': challenge });
  assert.equal(await new JournalKey(directory).accepts(challenge, proof), true);
  assert.equal((await health({})).proof, undefined);
  for (const path of [
    '/api/status',
    '/api/tasks',
    '/api/export',
    '/api/settings',
    '/api/agents',
    '/api/agent/codex/tasks',
    '/mcp/codex',
  ])
    assert.equal(await status(path), 401, path);
  const outdated = await fetch(`${url}/api/agent/codex/contexts`);
  assert.match(((await outdated.json()) as { error: string }).error, /Restart this agent session/);
  assert.equal(await status('/api/shutdown', { method: 'POST', headers: wid }), 401);

  const program = { Authorization: `Bearer ${await key.provision()}`, ...wid };
  assert.equal(await status('/api/tasks', { headers: program }), 200);
  assert.equal(await status('/api/agent/codex/tasks', { headers: program }), 200);
  const large = await fetch(`${url}/api/agent/codex/tasks`, {
    method: 'POST',
    headers: { ...program, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'x'.repeat(200_000) }),
  });
  assert.equal(large.status, 413);
  assert.match(((await large.json()) as { error: string }).error, /too large/);

  const open = (origin = url, headers: Record<string, string> = wid) =>
    fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { ...headers, Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
    });
  const refusal = await open();
  assert.equal(refusal.status, 403);
  assert.match(((await refusal.json()) as { error: string }).error, /your Windows session/);
  peerOwned = true;
  // No answer from Windows is neither a session nor a refusal, and the next request asks again.
  answered = false;
  const unfinished = await open();
  assert.equal(unfinished.status, 503);
  assert.deepEqual(await unfinished.json(), {
    error: 'Windows has not confirmed this browser yet. Try again shortly.',
  });
  answered = true;
  assert.equal((await open('http://localhost:1')).status, 403);
  const session = await open();
  assert.equal(session.status, 200);
  assert.equal(session.headers.get('cache-control'), 'no-store');
  const browser = {
    Authorization: `Bearer ${((await session.json()) as { token: string }).token}`,
    ...wid,
  };
  const page = await fetch(`${url}/api/tasks`, { headers: browser });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  // The key of a program does not count as the decision of the person.
  const allow = (headers: Record<string, string>) =>
    status('/api/usage/settings', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, consent: true }),
    });
  assert.equal(await allow(program), 403);
  assert.equal((await settings.read()).aiHistory, false);
  assert.equal(await allow(browser), 200);
  assert.equal((await settings.read()).aiHistory, true);
  // A verified browser keeps its session without another check. Anyone else is checked again.
  peerOwned = false;
  const kept = (await (await open(url, browser)).json()) as { token: string };
  assert.equal(`Bearer ${kept.token}`, browser.Authorization);
  assert.equal(
    (await open(url, { ...browser, Authorization: `${browser.Authorization}A` })).status,
    403,
  );
  assert.equal((await open(url, program)).status, 403);
  assert.equal((await open('http://localhost:1', browser)).status, 403);
  assert.equal(await status('/api/shutdown', { method: 'POST', headers: browser }), 403);
  assert.equal(await status('/api/shutdown', { method: 'POST', headers: program }), 200);
  await new Promise((done) => setTimeout(done, 120));
  assert.equal(stopped, 1);
});
