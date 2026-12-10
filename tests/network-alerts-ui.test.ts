import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NetworkFinding } from '../src/domain/network-risk.js';
import { AgentNetworkFindings } from '../ui/AgentNetworkFindings.js';
import { networkFindingCopy } from '../ui/network-finding-copy.js';
import { NetworkCallAgentView } from '../ui/NetworkCallAgentView.js';

const observedAt = '2026-12-09T12:00:00.000Z';

function finding(id: string, overrides: Partial<NetworkFinding> = {}): NetworkFinding {
  return {
    id,
    application: 'codex',
    service: 'Codex',
    ruleId: 'approval-review',
    ruleVersion: 1,
    policyRevision: 1,
    decision: 'review',
    severity: 'low',
    confidence: 'low',
    status: 'open',
    observedAt,
    recordedAt: observedAt,
    snapshotId: '2a4c0346-94a5-4741-8666-47df97695f81',
    source: 'windows-socket-snapshot',
    reason: 'Network evidence for review.',
    coverage: { truncated: false, attributionSkipped: 0 },
    events: [],
    ...overrides,
  };
}

function renderFindings(findings: NetworkFinding[]) {
  return renderToStaticMarkup(
    createElement(AgentNetworkFindings, { findings, timezone: 'America/Sao_Paulo' }),
  );
}

test('agent alert groups count open findings and preserve their evidence in collapsed details', () => {
  const policyAlerts = Array.from({ length: 6 }, (_, index) => finding(`policy-${index}`));
  const addressAlerts = Array.from({ length: 3 }, (_, index) =>
    finding(`address-${index}`, { ruleId: 'new-public-destination', newDestinationCount: 1 }),
  );
  const reviewed = finding('reviewed', {
    ruleId: 'policy-deny',
    status: 'acknowledged',
    reason: 'Already reviewed evidence.',
  });
  const markup = renderFindings([...policyAlerts, ...addressAlerts, reviewed]);

  assert.match(markup, />6 observations</);
  assert.match(markup, />3 observations</);
  assert.equal(markup.match(/<details(?:\s|>)/g)?.length, 2);
  assert.doesNotMatch(markup, /<details[^>]*\sopen(?:\s|=|>)/);
  assert.match(markup, /<time dateTime="2026-12-09T12:00:00.000Z"/i);
  assert.match(markup, />1 new public address in this sample\.</);
  assert.match(markup, /href="\/network\/policy"/);
  assert.match(markup, /href="\/network\/alerts"/);
  assert.ok(markup.includes(networkFindingCopy['approval-review'].label));
  assert.ok(markup.includes(networkFindingCopy['new-public-destination'].label));
  assert.ok(!markup.includes(networkFindingCopy['policy-deny'].label));
  assert.doesNotMatch(markup, /Already reviewed evidence/);
});

test('outbound alert evidence retains exact decimal bytes and measured source', () => {
  const markup = renderFindings([
    finding('traffic', {
      ruleId: 'outbound-threshold',
      severity: 'medium',
      source: 'windows-etw',
      outboundBytes: '9007199254740997',
      outboundThresholdBytes: '1024',
    }),
  ]);

  assert.match(markup, />medium severity</);
  assert.match(markup, /9,007,199,254,740,997 outbound bytes measured against a 1,024 byte limit/);
  assert.match(markup, />Windows ETW</);
});

test('agent details link back to Network with the same report period', () => {
  const markup = renderToStaticMarkup(
    createElement(NetworkCallAgentView, {
      agentId: 'codex',
      days: 7,
      onDaysChange() {},
      timezone: 'America/Sao_Paulo',
    }),
  );

  assert.match(markup, /href="\/network\?days=7"/);
  assert.doesNotMatch(markup, /href="#/);
});
