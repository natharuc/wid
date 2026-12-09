import assert from 'node:assert/strict';
import test from 'node:test';
import { pageFromPath } from '../ui/navigation';
import { networkNavigationTarget } from '../ui/NetworkLink';
import {
  legacyNetworkHref,
  networkAgentHref,
  networkPageHref,
  readNetworkRoute,
} from '../ui/network-routes';

test('network links intercept only ordinary same-tab navigation to WID network pages', () => {
  const current = 'http://127.0.0.1:4318/network/codex';
  const click = {
    button: 0,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
  };
  assert.equal(
    networkNavigationTarget('/network/traffic?days=7', current, click),
    '/network/traffic?days=7',
  );
  assert.equal(
    networkNavigationTarget('/network/alerts', current, click, '_self'),
    '/network/alerts',
  );
  for (const nativeClick of [
    { ...click, ctrlKey: true },
    { ...click, metaKey: true },
    { ...click, shiftKey: true },
    { ...click, altKey: true },
    { ...click, button: 1 },
    { ...click, defaultPrevented: true },
  ]) {
    assert.equal(networkNavigationTarget('/network/traffic', current, nativeClick), undefined);
  }
  for (const href of [
    '/tasks',
    '/api/network/status',
    '/network#old-link',
    'http://localhost:4318/network/traffic',
    'http://127.0.0.1:1234/network',
    'https://[malformed/network',
  ]) {
    assert.equal(networkNavigationTarget(href, current, click), undefined);
  }
  assert.equal(networkNavigationTarget('/network/traffic', current, click, '_blank'), undefined);
  assert.equal(
    networkNavigationTarget('/network/traffic', current, click, undefined, true),
    undefined,
  );
});

test('network paths round-trip report windows and agent identities', () => {
  assert.equal(networkPageHref('traffic', 7), '/network/traffic?days=7');
  assert.equal(networkAgentHref('codex', 30), '/network/codex?days=30');
  assert.deepEqual(readNetworkRoute('/network/codex', '?days=30'), {
    page: 'agent',
    agentId: 'codex',
    days: 30,
  });
  assert.deepEqual(readNetworkRoute('/network/traffic', '?days=30'), { page: 'traffic', days: 30 });
  assert.deepEqual(readNetworkRoute('/network/agent/traffic', ''), {
    page: 'agent',
    agentId: 'traffic',
    days: 1,
  });
  assert.equal(networkAgentHref('traffic'), '/network/agent/traffic');
  assert.equal(pageFromPath('/network/codex'), 'network');
  const reported = new URL(networkAgentHref('reported:provider/model', 7), 'http://127.0.0.1');
  assert.deepEqual(readNetworkRoute(reported.pathname, reported.search), {
    page: 'agent',
    agentId: 'reported:provider/model',
    days: 7,
  });
});

test('legacy network bookmarks move to paths while keeping their window', () => {
  assert.equal(
    legacyNetworkHref({ pathname: '/network', hash: '#agent/codex?days=7' }),
    '/network/codex?days=7',
  );
  assert.equal(
    legacyNetworkHref({ pathname: '/network', hash: '#data-protection' }),
    '/network/data-protection',
  );
  assert.equal(
    legacyNetworkHref({ pathname: '/network/codex', hash: '#data-protection' }),
    undefined,
  );
  assert.equal(legacyNetworkHref({ pathname: '/network', hash: '#agent/%ZZ?days=7' }), undefined);
});
