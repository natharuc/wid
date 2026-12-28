import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { recordSchema } from '../src/domain/work.js';
import { SettingsStore } from '../src/infrastructure/settings.js';
import { AgentManager } from '../src/infrastructure/agents.js';
import { SqliteWorkStore } from '../src/infrastructure/sqlite-work-store.js';
import { TaskMessages } from '../src/application/task-messages.js';
import { WorkService } from '../src/application/work-service.js';
import { createApp } from '../src/interface/http.js';
import { makeMcp } from '../src/interface/mcp.js';
import type { WorkGateway } from '../src/interface/views.js';

test('real MCP roundtrip, cumulative day/month totals, agent gate and localhost protection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-http-test-'));
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  const webPath = join(directory, '.installed', 'web');
  await mkdir(join(webPath, 'agents'), { recursive: true });
  await writeFile(join(webPath, 'index.html'), '<!doctype html><title>WID test shell</title>');
  await writeFile(
    join(webPath, 'agents', 'copilot.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const settings = new SettingsStore(directory);
  await settings.update((current) => ({ ...current, agents: { ...current.agents, codex: true } }));
  const app = createApp({
    work: new WorkService(store, () => '2026-11-25T15:00:00Z'),
    messages: new TaskMessages(store),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', directory),
    webPath,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = new Client({ name: 'wid-test', version: '1.0.0' });
  try {
    const pages = await Promise.all(
      [
        '/network',
        '/network/codex?days=7',
        '/network/ai-usage',
        '/network/connections',
        '/network/traffic',
        '/network/data-protection',
        '/network/alerts',
        '/network/policy',
        '/network/text-check',
        '/network/agent/policy',
      ].map((path) => fetch(`${url}${path}`)),
    );
    for (const page of pages) {
      assert.equal(page.status, 200);
      assert.equal(await page.text(), '<!doctype html><title>WID test shell</title>');
    }
    assert.equal(
      (
        await fetch(`${url}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
    assert.equal(
      (await fetch(`${url}/api/tasks`, { headers: { Origin: 'https://evil.example' } })).status,
      403,
    );
    const badHost = await new Promise<number | undefined>((done, reject) => {
      const req = request(`${url}/health`, { headers: { Host: 'evil.example' } }, (response) => {
        response.resume();
        done(response.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);
    // The notice about replaced settings stays until the person has seen it.
    const damagedSettings = async () =>
      (await (await fetch(`${url}/api/status`)).json()).damagedSettings;
    assert.equal(await damagedSettings(), null);
    await settings.update((current) => ({ ...current, damagedFile: 'settings.json.damaged' }));
    assert.equal(await damagedSettings(), 'settings.json.damaged');
    const seen = await fetch(`${url}/api/recovery`, {
      method: 'DELETE',
      headers: { 'X-WID-Client': 'wid' },
    });
    assert.equal(seen.status, 204);
    assert.equal(await damagedSettings(), null);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/codex`)));
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 12);
    const createTool = tools.tools.find((tool) => tool.name === 'wid_create_task')!;
    const contextInput = (
      createTool.inputSchema.properties as Record<string, { type?: string; enum?: unknown }>
    ).context;
    assert.equal(contextInput.type, 'string');
    assert.equal(contextInput.enum, undefined);
    const decode = (result: unknown) =>
      JSON.parse((result as { content: { text: string }[] }).content[0].text);
    const created = decode(
      await client.callTool({
        name: 'wid_create_task',
        arguments: {
          title: 'MCP test',
          references: [
            {
              label: 'Tracking item',
              url: 'https://dev.azure.com/example/project/_workitems/edit/123',
            },
          ],
          idempotencyKey: 'mcp-create',
          sessionId: 'conversation-1',
        },
      }),
    );
    assert.equal(created.event.source.agent, 'codex');
    for (const minutes of [40, 90]) {
      const result = await client.callTool({
        name: 'wid_estimate_day',
        arguments: {
          taskId: created.task.id,
          day: '2026-11-25',
          minutes,
          basis: 'Conversation indicates work, excluding long tool wait.',
          confidence: 'medium',
          idempotencyKey: `estimate-${minutes}`,
        },
      });
      assert.equal(result.isError, undefined);
    }
    const monthly = decode(
      await client.callTool({ name: 'wid_report_month', arguments: { month: '2026-11' } }),
    );
    assert.equal(monthly.totals.humanMinutes, 90);
    assert.equal(monthly.totals.estimatedMinutes, 90);
    assert.equal(monthly.coveredDays, 1);
    const daily = decode(
      await client.callTool({ name: 'wid_report_day', arguments: { day: '2026-11-25' } }),
    );
    assert.equal(daily.tasks, 1);
    assert.equal(daily.humanMinutes, 90);
    assert.equal(daily.work[0].title, 'MCP test');
    assert.equal(daily.work[0].minutes.humanMinutes, 90);
    const exported = (await (await fetch(`${url}/api/export`)).json()) as {
      events: unknown[];
      format: string;
    };
    assert.equal(exported.format, 'wid/v2');
    assert.equal(exported.events.length, 3);
    const other = decode(
      await client.callTool({
        name: 'wid_create_task',
        arguments: {
          title: 'Other context',
          context: 'Research / Café',
          idempotencyKey: 'context-create',
        },
      }),
    );
    assert.equal(other.task.context, 'Research / Café');
    const groups = decode(await client.callTool({ name: 'wid_list_contexts', arguments: {} }));
    assert.ok(groups.some((group: { name: string }) => group.name === 'Research / Café'));
    const isolated = decode(
      await client.callTool({
        name: 'wid_report_month',
        arguments: { month: '2026-11', context: 'Research / Café' },
      }),
    );
    assert.equal(isolated.totals.humanMinutes, 0);
    const moved = decode(
      await client.callTool({
        name: 'wid_record_event',
        arguments: {
          taskId: created.task.id,
          kind: 'context_changed',
          context: 'Research / Café',
          note: 'Context assigned by the agent.',
          idempotencyKey: 'context-move',
        },
      }),
    );
    assert.equal(moved.event.previousContext, 'OUTROS');
    assert.equal(moved.task.id, created.task.id);
    const scoped = decode(
      await client.callTool({
        name: 'wid_report_month',
        arguments: { month: '2026-11', context: 'research / cafe' },
      }),
    );
    assert.equal(scoped.totals.humanMinutes, 90);
    const oldScope = decode(
      await client.callTool({
        name: 'wid_report_month',
        arguments: { month: '2026-11', context: 'OUTROS' },
      }),
    );
    assert.equal(oldScope.totals.humanMinutes, 0);
    const listed = decode(
      await client.callTool({
        name: 'wid_list_tasks',
        arguments: { context: 'Research / Café', limit: 1 },
      }),
    );
    assert.equal(listed.total, 2);
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.nextOffset, 1);
    const viaStdioApi = (await (
      await fetch(`${url}/api/agent/codex/tasks?context=${encodeURIComponent('Research / Café')}`)
    ).json()) as { tasks: unknown[] };
    assert.equal(viaStdioApi.tasks.length, 2);
    const near = decode(
      await client.callTool({ name: 'wid_list_tasks', arguments: { query: 'mcp dashboard' } }),
    );
    assert.equal(near.tasks[0].id, created.task.id);
    assert.match(near.note, /No task has every term/);
    const filteredExport = (await (await fetch(`${url}/api/export?context=OUTROS`)).json()) as {
      tasks: unknown[];
      events: unknown[];
    };
    assert.equal(filteredExport.tasks.length, 0);
    assert.equal(filteredExport.events.length, 0);
    const addedReference = await client.callTool({
      name: 'wid_record_event',
      arguments: {
        taskId: created.task.id,
        kind: 'references_added',
        references: [{ label: 'Discussion', url: 'https://example.slack.com/archives/C1/p123' }],
        note: 'Existing discussion',
        idempotencyKey: 'add-reference',
      },
    });
    assert.equal(addedReference.isError, undefined);
    const detail = (await (await fetch(`${url}/api/tasks/${created.task.id}`)).json()) as {
      task: { references: unknown[] };
      events: { taskId: number }[];
      records: number;
      next: number | null;
      totals: { humanMinutes: number };
    };
    assert.equal(detail.records, 5);
    const firstPage = (await (
      await fetch(`${url}/api/tasks/${created.task.id}?events=2`)
    ).json()) as { events: { kind: string }[]; next: number };
    assert.deepEqual(
      firstPage.events.map((event) => event.kind),
      ['references_added', 'context_changed'],
    );
    const nextPage = (await (
      await fetch(`${url}/api/tasks/${created.task.id}?events=2&before=${firstPage.next}`)
    ).json()) as { events: { kind: string }[]; next: number };
    assert.deepEqual(
      nextPage.events.map((event) => event.kind),
      ['effort', 'effort'],
    );
    assert.equal(detail.task.references.length, 2);
    const scopedDetail = await fetch(
      `${url}/api/tasks/${created.task.id}?context=${encodeURIComponent('research / cafe')}`,
    );
    assert.equal(scopedDetail.status, 200);
    const wrongContext = await fetch(`${url}/api/tasks/${created.task.id}?context=OUTROS`);
    assert.equal(wrongContext.status, 404);
    assert.deepEqual(await wrongContext.json(), { error: 'Task not found in this context.' });
    assert.equal(detail.totals.humanMinutes, 90);
    assert.ok(detail.events.every((event) => event.taskId === created.task.id));
    assert.equal((await fetch(`${url}/api/tasks/${randomUUID()}`)).status, 404);
    assert.equal((await fetch(`${url}/api/tasks/invalid-id`)).status, 400);
    const page = await fetch(`${url}/task/${created.task.id}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /WID test shell/);
    assert.equal((await fetch(`${url}/tasks`)).status, 200);
    const networkPage = await fetch(`${url}/network`);
    assert.equal(networkPage.status, 200);
    assert.match(await networkPage.text(), /WID test shell/);
    const agentsPage = await fetch(`${url}/agents?context=Research`, { redirect: 'manual' });
    assert.equal(agentsPage.status, 200);
    assert.equal((await fetch(`${url}/agents/copilot.svg`)).status, 200);
    assert.equal((await fetch(`${url}/assets/missing.js`)).status, 404);
    const recordTool = tools.tools.find((tool) => tool.name === 'wid_record_event')!;
    const recordProperties = recordTool.inputSchema.properties as Record<
      string,
      { enum?: string[] }
    >;
    assert.ok(recordProperties.kind.enum?.includes('historical_note'));
    await client.callTool({
      name: 'wid_record_event',
      arguments: {
        taskId: created.task.id,
        kind: 'completed',
        note: 'Current completion',
        idempotencyKey: 'history-fixture-complete',
      },
    });
    const historyInput = {
      taskId: created.task.id,
      kind: 'historical_note',
      note: 'Past fact, time unknown',
      occurredAt: '2026-11-04T01:15:00Z',
      references: [{ label: 'Source', url: 'https://example.com/evidence' }],
      idempotencyKey: 'history-mcp',
    };
    const history = decode(
      await client.callTool({ name: 'wid_record_event', arguments: historyInput }),
    );
    assert.equal(history.task.status, 'completed');
    assert.equal(history.event.kind, 'historical_note');
    assert.equal(
      decode(await client.callTool({ name: 'wid_record_event', arguments: historyInput })).event.id,
      history.event.id,
    );
    const missingDate = await client.callTool({
      name: 'wid_record_event',
      arguments: { ...historyInput, occurredAt: undefined, idempotencyKey: 'history-missing-date' },
    });
    assert.equal(missingDate.isError, true);
    const historicDay = decode(
      await client.callTool({
        name: 'wid_report_day',
        arguments: { day: '2026-11-03', context: 'Research / Café' },
      }),
    );
    assert.equal(historicDay.events, 1);
    assert.equal(historicDay.humanMinutes, 0);
    const historicMonth = decode(
      await client.callTool({
        name: 'wid_report_month',
        arguments: { month: '2026-11', context: 'Research / Café' },
      }),
    );
    assert.equal(historicMonth.totals.humanMinutes, 90);
    const historyDetail = (await (await fetch(`${url}/api/tasks/${created.task.id}`)).json()) as {
      events: { kind: string; references?: { label: string }[] }[];
      task: { status: string };
    };
    assert.equal(historyDetail.task.status, 'completed');
    assert.equal(
      historyDetail.events.find((event) => event.kind === 'historical_note')?.references?.[0].label,
      'Source',
    );
    assert.ok(recordProperties.kind.enum?.includes('work_recorded'));
    assert.ok(recordTool.inputSchema.properties?.work);
    const observed = {
      taskId: created.task.id,
      kind: 'work_recorded',
      note: 'Test result produced by the agent; human participation was not observed.',
      work: {
        day: '2026-11-23',
        summary: 'Validated the receipts flow with automated tests.',
        outcome: 'delivered',
        actor: 'agent',
        evidence: [
          {
            id: 'observation:test-result:1',
            kind: 'tool_result',
            summary: 'The test run completed without failures.',
            sourceId: 'fixture-test-result',
          },
        ],
        episode: {
          id: 'episode:automated-validation',
          phase: 'validation',
          window: { startedAt: '2026-11-23T09:00:00-03:00', endedAt: '2026-11-23T09:45:00-03:00' },
        },
      },
      references: [{ label: 'Test report', url: 'https://example.com/test-result' }],
      idempotencyKey: 'structured-work-mcp',
    };
    const workResult = await client.callTool({ name: 'wid_record_event', arguments: observed });
    assert.equal(workResult.isError, undefined);
    const registered = decode(workResult);
    assert.equal(registered.task.status, 'completed');
    const stored = decode(
      await client.callTool({
        name: 'wid_get_task',
        arguments: { taskId: created.task.id, events: 1 },
      }),
    );
    assert.equal(stored.events[0].id, registered.event.id);
    assert.equal(stored.events[0].work.actor, 'agent');
    assert.equal(stored.events[0].work.evidence[0].id, 'observation:test-result:1');
    const searched = (await (await fetch(`${url}/api/search?query=receipts`)).json()) as {
      matches: { eventId: string; excerpt: { text: string; match: boolean }[] }[];
    };
    assert.equal(searched.matches[0].eventId, registered.event.id);
    assert.ok(searched.matches[0].excerpt.some((part) => part.match && part.text === 'receipts'));
    const digestDay = decode(
      await client.callTool({
        name: 'wid_report_day',
        arguments: { day: '2026-11-23', context: 'Research / Café' },
      }),
    );
    assert.equal(digestDay.humanTimeRecorded, false);
    assert.equal(digestDay.humanMinutes, 0);
    assert.equal(digestDay.work[0].facts[0].summary, observed.work.summary);
    assert.deepEqual(digestDay.work[0].facts[0].evidenceIds, ['observation:test-result:1']);
    const detailWithDigest = (await (
      await fetch(
        `${url}/api/tasks/${created.task.id}?context=${encodeURIComponent('Research / Café')}`,
      )
    ).json()) as { digest: { day: string; items: { facts: { eventId: string }[] }[] }[] };
    assert.equal(
      detailWithDigest.digest.find((item) => item.day === '2026-11-23')?.items[0].facts[0].eventId,
      registered.event.id,
    );
    const conflicting = await client.callTool({
      name: 'wid_record_event',
      arguments: {
        ...observed,
        work: {
          ...observed.work,
          evidence: [
            { ...observed.work.evidence[0], summary: 'Another observation under the same ID' },
          ],
        },
        idempotencyKey: 'conflicting-observation',
      },
    });
    assert.equal(conflicting.isError, true);
    const fakeHuman = await client.callTool({
      name: 'wid_record_event',
      arguments: {
        ...observed,
        work: { ...observed.work, actor: 'human' },
        idempotencyKey: 'unsupported-human-attribution',
      },
    });
    assert.equal(fakeHuman.isError, true);
    await settings.update((current) => ({
      ...current,
      agents: { ...current.agents, codex: false },
    }));
    assert.equal((await fetch(`${url}/api/agent/codex/tasks`)).status, 403);
    assert.equal(
      (
        await fetch(`${url}/mcp/codex`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
    assert.equal((await fetch(`${url}/api/does-not-exist`)).status, 404);
    assert.equal(
      (
        await fetch(`${url}/api/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' },
          body: JSON.stringify({ title: 'API task', idempotencyKey: randomUUID() }),
        })
      ).status,
      201,
    );
  } finally {
    await client.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an agent reads why WID refused an input, but nothing internal about a failure', async () => {
  const gateway = {
    record: async (input: unknown) => recordSchema.parse(input),
    contexts: async () => {
      throw new Error('unable to open database file C:\\private\\journal.sqlite');
    },
  } as unknown as WorkGateway;
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await makeMcp(gateway, 'codex').connect(far);
  await client.connect(near);
  const refusal = async (name: string, input = {}) => {
    const { isError, content } = await client.callTool({ name, arguments: input });
    assert.equal(isError, true);
    return (content as { text: string }[])[0].text;
  };
  try {
    const input = { taskId: 1, kind: 'work_recorded', note: 'No work.', idempotencyKey: 'refused' };
    assert.equal(
      await refusal('wid_record_event', input),
      'work: work_recorded requires a summary and evidence in work.',
    );
    assert.equal(
      await refusal('wid_list_contexts'),
      'Local operation failed. Check the configuration and try again.',
    );
  } finally {
    await client.close();
  }
});

test('a conversation that was opened with 0.14.0 goes on recording', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'wid-http-earlier-'));
  const store = new SqliteWorkStore(join(directory, 'journal.sqlite'));
  const settings = new SettingsStore(directory);
  await settings.update((current) => ({ ...current, agents: { ...current.agents, codex: true } }));
  const server = createApp({
    work: new WorkService(store),
    messages: new TaskMessages(store),
    settings,
    agents: new AgentManager(settings, '/wid/cli.js', directory),
    webPath: directory,
  }).listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/agent/codex`;
  // The requests of that version: a body with the input and the source, or only an address.
  const ask = async (path: string, input?: Record<string, unknown>) => {
    const source = { agent: 'codex', sessionId: 'earlier' };
    const response = await fetch(url + path, {
      method: input ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'X-WID-Client': 'wid' },
      body: input && JSON.stringify({ input, source }),
    });
    const answer = await response.json();
    assert.ok(response.ok, JSON.stringify(answer));
    return answer;
  };
  const { task } = await ask('/tasks', {
    title: 'Earlier',
    context: 'QA',
    idempotencyKey: 'create',
  });
  const { event } = await ask('/events', {
    taskId: task.id,
    kind: 'progressed',
    note: 'Recorded by an earlier program.',
    idempotencyKey: 'record',
  });
  assert.deepEqual([event.kind, event.source.sessionId], ['progressed', 'earlier']);
  const message = {
    taskId: task.id,
    text: 'Hello',
    limit: 20,
    waitSeconds: 0,
    idempotencyKey: 'm',
  };
  assert.equal((await ask('/messages', message)).sent, 1);
  assert.equal((await ask(`/tasks/${task.id}/messages?waitSeconds=0&limit=20`)).messages.length, 1);
  assert.equal((await ask(`/tasks/${task.id}?events=20`)).records, 2);
  assert.equal((await ask('/tasks?query=earlier&limit=20')).tasks[0].id, task.id);
  assert.equal((await ask('/search?query=recorded&limit=20')).matches.length, 1);
  assert.deepEqual(await ask('/contexts'), [{ name: 'QA', taskCount: 1 }]);
  assert.equal((await ask(`/day/${event.recordedAt.slice(0, 10)}?context=QA`)).context, 'QA');
  assert.equal(
    (await ask(`/month/${event.recordedAt.slice(0, 7)}`)).month,
    event.recordedAt.slice(0, 7),
  );
  assert.ok(await ask('/usage?days=7'));
});
