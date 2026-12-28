import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { NetworkRisk } from '../src/application/network-risk.js';
import { NetworkSnapshots } from '../src/application/network-snapshots.js';
import { describeAlertMatch, describeRedactedMatch } from '../src/domain/content-alert.js';
import { networkRiskStateSchema, type NetworkRiskState } from '../src/domain/network-risk.js';
import {
  appendPromptProtectionHook,
  configureMcpPromptHook,
  promptProtectionHookCommand,
} from '../src/infrastructure/prompt-protection-config.js';
import { inspectAgentPrompt } from '../src/interface/prompt-protection-hook.js';
import { networkRouter } from '../src/interface/network-http.js';

const fakeKey = `ghp_${'TestOnly123A'.repeat(3)}`;
const prompt = ['CONFIDENCIAL', '```ts', 'const sample = true;', '```', fakeKey].join('\n');
const hookInput = { hook_event_name: 'UserPromptSubmit', prompt, transcript_path: 'ignored' };
const testAuthorization = 'Bearer test-only-owner-token';
const inspectCodexPrompt = inspectAgentPrompt.bind(null, 'codex');

test('Codex prompt checks separate severity and hook decision without echoing content', () => {
  assert.deepEqual(inspectCodexPrompt(hookInput, 'off'), {});
  const alert = inspectCodexPrompt(hookInput, 'alert');
  assert.equal(alert.evidence?.outcome, 'flagged');
  assert.ok(alert.output && 'systemMessage' in alert.output);
  assert.deepEqual(
    alert.evidence?.matches.map((match) => describeAlertMatch(match)?.severity),
    ['Critical', 'High'],
  );
  // Code is the normal content of a prompt to these agents.
  const code = ['```ts', 'const sample = true;', '```'].join('\n');
  assert.deepEqual(inspectCodexPrompt({ ...hookInput, prompt: code }, 'block-critical'), {});
  assert.deepEqual(inspectCodexPrompt(hookInput, 'block-critical').evidence?.outcome, 'blocked');
  assert.deepEqual(
    inspectCodexPrompt({ ...hookInput, prompt: 'CONFIDENTIAL' }, 'block-critical').evidence
      ?.outcome,
    'flagged',
  );
  assert.equal(
    inspectCodexPrompt({ ...hookInput, prompt: 'é'.repeat(33_000) }, 'alert').evidence,
    undefined,
  );
  assert.deepEqual(inspectCodexPrompt({ ...hookInput, hook_event_name: 'Stop' }, 'alert'), {});
  for (const value of [fakeKey, 'const sample', 'ignored']) {
    assert.equal(JSON.stringify(alert).includes(value), false);
  }
});

test('redacted message previews retain recognized CPF context and never retain adjacent text', () => {
  const taxId = '11144477735';
  const privateText = 'Private fixture words';
  const input = { ...hookInput, prompt: `Meu CPF é ${taxId}. ${privateText}` };
  const result = inspectCodexPrompt(input, 'alert');
  const match = result.evidence?.matches.find(({ ruleId }) => ruleId === 'br-cpf-checksum-v1');
  assert.ok(match);
  const details = describeAlertMatch(match);
  assert.ok(details);
  assert.equal(describeRedactedMatch(details), 'My CPF is [redacted]');
  assert.equal(JSON.stringify(result).includes(taxId), false);
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assert.equal(
    inspectCodexPrompt({ ...input, prompt: `The customer’s CPF is ${taxId}` }, 'alert').evidence
      ?.matches[0].cpfContext,
    'customer',
  );
  assert.equal(
    inspectCodexPrompt({ ...input, prompt: 'My CPF is 11144477736' }, 'alert').evidence?.matches[0]
      .ruleId,
    'br-cpf-labelled-unverified-v1',
  );
});

test('Claude Code flags a value resembling CPF in natural language without retaining digits', () => {
  const fixtureValue = '111444777-36';
  const clause = 'text outside the preview';
  const result = inspectAgentPrompt(
    'claude',
    { ...hookInput, prompt: `Look at my CPF right here ${fixtureValue}. ${clause}` },
    'block-critical',
  );
  assert.equal(result.evidence?.agent, 'claude');
  assert.equal(result.evidence.outcome, 'flagged');
  const details = describeAlertMatch(result.evidence.matches[0]);
  assert.equal(details?.label, 'Possible CPF');
  assert.equal(details.severity, 'Medium');
  assert.equal(describeRedactedMatch(details), 'My CPF … [possible CPF redacted]');
  assert.equal(JSON.stringify(result).includes(fixtureValue), false);
  assert.equal(JSON.stringify(result).includes(clause), false);
  assert.equal(
    inspectAgentPrompt(
      'claude',
      { ...hookInput, prompt: `Reference number ${fixtureValue}` },
      'alert',
    ).evidence,
    undefined,
  );
});

test('sensitive context detectors classify labelled identity, bank, health and credentials', () => {
  const examples = [
    'RG: 00.000.000-X',
    'Bank account: 00000-0',
    'Medical diagnosis: synthetic clinical text',
    'Verification code: 000000',
  ];
  const result = inspectCodexPrompt({ ...hookInput, prompt: examples.join('\n') }, 'alert');
  assert.deepEqual(result.evidence?.matches.map(({ ruleId }) => ruleId).sort(), [
    'labelled-bank-details-v1',
    'labelled-health-information-v1',
    'labelled-identity-document-v1',
    'labelled-one-time-code-v1',
  ]);
  for (const secret of ['00.000.000-X', '00000-0', 'synthetic clinical text', '000000']) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test('Codex hook setup preserves other hooks, is idempotent and refuses identity conflicts', () => {
  const command = promptProtectionHookCommand(
    'codex',
    'C:/Program Files/node.exe',
    "C:/it's wid/cli.js",
    'C:/data',
  );
  assert.match(command, /^& 'C:\/Program Files\/node\.exe' 'C:\/it''s wid\/cli\.js'/);
  assert.throws(() =>
    promptProtectionHookCommand('codex', 'C:/node.exe', 'C:/’unsafe/cli.js', 'C:/data'),
  );
  const original =
    '{\n  // keep this comment\n  "hooks": {"UserPromptSubmit": [{"hooks":[{"type":"command","command":"another"}]}],"Stop":[] }\n}';
  const configured = appendPromptProtectionHook('codex', original, command);
  assert.match(configured, /keep this comment/);
  assert.match(configured, /"command":\s*"another"/);
  assert.match(configured, /"Stop":\s*\[\]/);
  assert.equal(appendPromptProtectionHook('codex', configured, command), configured);
  assert.throws(
    () => appendPromptProtectionHook('codex', configured, 'different command'),
    /another installation/,
  );
  assert.throws(
    () => appendPromptProtectionHook('codex', '{"hooks":{"UserPromptSubmit":{}}}', command),
    /invalid/,
  );
});

test('Claude Code prompt hook preserves unrelated settings and selects PowerShell', () => {
  const command = promptProtectionHookCommand('claude', 'C:/node.exe', 'C:/wid/cli.js', 'C:/data');
  const original =
    '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"existing"}]}]},"permissions":{"deny":["Read(.env)"]}}';
  const configured = appendPromptProtectionHook('claude', original, command);
  assert.equal(appendPromptProtectionHook('claude', configured, command), configured);
  const result = JSON.parse(configured);
  assert.equal(result.hooks.UserPromptSubmit[0].hooks[0].shell, 'powershell');
  assert.match(result.hooks.UserPromptSubmit[0].hooks[0].command, /'security' 'claude-hook'/);
  assert.deepEqual(result.hooks.SessionStart, JSON.parse(original).hooks.SessionStart);
  assert.deepEqual(result.permissions, JSON.parse(original).permissions);
});

test('Windows service migration replaces WID prompt commands with shell-free MCP hooks', () => {
  for (const agent of ['codex', 'claude'] as const) {
    const original =
      '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"other"}]}]}}';
    const command = promptProtectionHookCommand(agent, 'C:/node.exe', 'C:/wid/cli.js', 'C:/data');
    const previous = appendPromptProtectionHook(agent, original, command);
    const migrated = configureMcpPromptHook(agent, previous, true);
    const groups = JSON.parse(migrated).hooks.UserPromptSubmit;
    assert.deepEqual(groups[0].hooks, [{ type: 'command', command: 'other' }]);
    assert.equal(groups[1].hooks[0].type, 'mcp_tool');
    assert.equal(groups[1].hooks[0].tool, 'wid_check_local_prompt');
    assert.equal(groups[1].hooks[0].input.prompt, '${prompt}');
    assert.equal(groups[1].hooks[0].shell, undefined);
    assert.equal(configureMcpPromptHook(agent, migrated), migrated);
    assert.equal(configureMcpPromptHook(agent, original, true), original);
  }
});

test('the local owner endpoint stores and exports only allowed alert metadata', async (t) => {
  let state: NetworkRiskState | undefined;
  const now = Date.now();
  let clock = now - 2 * 86_400_000;
  const risk = new NetworkRisk(
    {
      async read() {
        return state;
      },
      async save(updated) {
        state = networkRiskStateSchema.parse(updated);
      },
    },
    () => new Date(clock).toISOString(),
  );
  const evidence = inspectCodexPrompt(hookInput, 'alert').evidence!;
  await risk.recordContentAlert(evidence);
  clock = now;
  const network = new NetworkSnapshots(
    {
      available: false,
      async collect() {
        return undefined;
      },
    },
    {
      async readSettings() {
        return undefined;
      },
      async saveSettings() {},
      async append() {},
      async list() {
        return [];
      },
      async prune() {},
      async purge() {
        return 0;
      },
    },
  );
  const app = express();
  let mode: 'off' | 'alert' = 'off';
  app.use(
    networkRouter({
      network,
      risk,
      promptProtectionModes: async () => ({ codex: mode, claude: 'alert' }),
      authorizes: async (header) => header === testAuthorization,
      timezone: async () => 'America/Sao_Paulo',
      suggestedApplications: async () => ['codex'],
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: testAuthorization, 'content-type': 'application/json' };
  const send = async (body: unknown, extraHeaders: HeadersInit = headers) => {
    const response = await fetch(base + '/content-alerts', {
      method: 'POST',
      headers: extraHeaders,
      body: JSON.stringify(body),
    });
    const responseBody = await response.text();
    assert.equal(responseBody.includes(fakeKey), false);
    return response.status;
  };
  assert.equal(await send(evidence, { 'content-type': 'application/json' }), 401);
  assert.equal(await send(evidence, { ...headers, origin: base }), 403);
  assert.equal(await send({ ...evidence, prompt }), 400);
  assert.equal(await send({ ...evidence, matches: [{ ruleId: fakeKey, count: 1 }] }), 400);
  assert.equal(
    await send({ ...evidence, matches: [{ ...evidence.matches[0], cpfContext: 'self' }] }),
    400,
  );
  assert.equal(
    await send({ ...evidence, matches: [{ ...evidence.matches[0], preview: prompt }] }),
    400,
  );
  assert.equal(await send(evidence), 409);
  mode = 'alert';
  assert.equal(await send(evidence), 204);
  assert.equal((await fetch(base + '/content-alerts')).status, 401);
  const read = (path: string) => fetch(base + path, { headers }).then((result) => result.json());
  assert.equal((await read('/content-alerts?days=1')).alerts.length, 1);
  assert.equal((await read('/content-alerts?days=7')).alerts.length, 2);
  assert.equal((await read('/call-agents/codex?days=1')).agent.contentAlertCount, 1);
  assert.equal(await send({ ...evidence, agent: 'claude' }), 204);
  assert.equal((await read('/call-agents/claude?days=1')).agent.contentAlertCount, 1);
  const claudeReport = await read('/content-alerts?days=7&agent=claude');
  assert.deepEqual(
    claudeReport.alerts.map(({ agent }: { agent: string }) => agent),
    ['claude'],
  );
  assert.equal(claudeReport.modes.claude, 'alert');
  const review = (body: unknown) =>
    fetch(base + '/content-alerts/review', {
      method: 'POST',
      headers: { ...headers, 'x-wid-client': 'wid' },
      body: JSON.stringify(body),
    }).then(({ status }) => status);
  const [{ id }] = claudeReport.alerts;
  assert.throws(() => risk.reviewContentAlerts({ ids: [id], reviewed: 'yes' }));
  assert.equal(await review({ ids: [id], reviewed: true }), 204);
  const reviewedReport = await read('/content-alerts?days=7&agent=claude');
  assert.equal(reviewedReport.alerts[0].reviewedAt, new Date(now).toISOString());
  assert.equal((await read('/call-agents/claude?days=1')).agent.contentAlertCount, 0);
  assert.equal((await read('/call-agents/codex?days=1')).agent.contentAlertCount, 1);
  assert.equal((await read('/monitoring?days=1')).contentAlerts.length, 1);
  assert.equal(await review({ ids: [id], reviewed: false }), 204);
  assert.equal((await read('/call-agents/claude?days=1')).agent.contentAlertCount, 1);

  const exported = await read('/security-export');
  assert.equal(exported.contentAlerts.length, 3);
  assert.equal(JSON.stringify(exported).includes(fakeKey), false);
  assert.equal(JSON.stringify(state).includes(fakeKey), false);
  assert.equal(await risk.purgeFindings(), 3);
});
