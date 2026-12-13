import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NetworkFinding } from '../src/domain/network-risk.js';
import { AgentNetworkFindings } from '../ui/AgentNetworkFindings.js';
import { networkFindingCopy } from '../ui/network-finding-copy.js';
import { NetworkAlertFeed } from '../ui/NetworkAlertFeed.js';
import { NetworkCallCards } from '../ui/NetworkCallCards.js';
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

test('overview shows request units, recorded zero, and missing coverage distinctly', () => {
  const base = { reportingSources: 0, openRisks: 0, socketObservations: 42 };
  const markup = renderToStaticMarkup(
    createElement(NetworkCallCards, {
      days: 7,
      agents: [
        {
          ...base,
          id: 'github-copilot',
          label: 'GitHub Copilot CLI',
          requests: null,
          requestBasis: 'none',
          callCollection: 'unsupported',
        },
        {
          ...base,
          id: 'gemini-cli',
          label: 'Gemini CLI',
          requests: '0',
          requestBasis: 'automatic',
          callCollection: 'outside-window',
          measurement: {
            source: 'Gemini CLI local telemetry',
            definition: 'Generation requests',
            days: 2,
          },
        },
      ],
    }),
  );
  assert.match(markup, /0<\/strong>.*generation requests/);
  assert.match(markup, /2 of 7 days with reports/);
  assert.match(markup, /No automatic request counter/);
  assert.doesNotMatch(markup, />42</);
  assert.match(markup, /href="\/network\/gemini-cli\?days=7"/);
});

test('the priority feed explains redacted content, grouped network notices and measured usage', () => {
  const markup = renderToStaticMarkup(
    createElement(NetworkAlertFeed, {
      days: 7,
      timezone: 'America/Sao_Paulo',
      overview: true,
      evidence: {
        connectionNotices: [
          finding('a'),
          finding('b'),
          finding('reviewed', { status: 'dismissed', ruleId: 'policy-deny' }),
        ],
        contentAlerts: [
          {
            id: 'content-alert',
            agent: 'codex',
            observedAt,
            outcome: 'flagged',
            matches: [{ ruleId: 'br-cpf-checksum-v1', count: 1, cpfContext: 'self' }],
          },
        ],
        usageAlerts: [
          {
            agent: 'codex',
            kind: 'hourly-threshold',
            observedAt,
            windowStart: '2026-12-09T11:00:00.000Z',
            windowEnd: observedAt,
            requests: '105',
            threshold: 100,
          },
        ],
      },
    }),
  );
  assert.match(markup, /Possible disclosure of your CPF/);
  assert.match(markup, /My CPF is \[redacted\]/);
  assert.match(markup, /passed its checksum.*flagged it before sending/);
  assert.match(markup, /At least 105 API or WebSocket attempts in one hour/);
  assert.match(markup, /2 observations/);
  assert.doesNotMatch(markup, /Activity against local policy/);
  assert.match(markup, /href="\/network\/alerts\?days=7"/);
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
