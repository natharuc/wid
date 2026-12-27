import assert from 'node:assert/strict';
import test from 'node:test';
import { pageFromPath, sectionOf } from '../ui/navigation';
import { navigationTarget } from '../ui/router';
import {
  legacyNetworkHref,
  networkAgentHref,
  networkPageHref,
  readNetworkRoute,
} from '../ui/network-routes';

test('links open without a reload only for ordinary same-tab navigation to WID pages', () => {
  const current = 'http://127.0.0.1:4318/network/codex';
  const click = {
    button: 0,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
  };
  for (const href of ['/network/traffic?days=7', '/tasks?status=open&context=', '/task/abc'])
    assert.equal(navigationTarget(href, current, click), href);
  assert.equal(navigationTarget('/network/alerts', current, click, '_self'), '/network/alerts');
  for (const nativeClick of [
    { ...click, ctrlKey: true },
    { ...click, metaKey: true },
    { ...click, shiftKey: true },
    { ...click, altKey: true },
    { ...click, button: 1 },
    { ...click, defaultPrevented: true },
  ]) {
    assert.equal(navigationTarget('/network/traffic', current, nativeClick), undefined);
  }
  for (const href of [
    '/api/network/status',
    '/mcp/codex',
    '/wid-app.svg',
    '/network#old-link',
    'http://localhost:4318/network/traffic',
    'http://127.0.0.1:1234/network',
    'https://[malformed/network',
  ]) {
    assert.equal(navigationTarget(href, current, click), undefined);
  }
  assert.equal(navigationTarget('/network/traffic', current, click, '_blank'), undefined);
  assert.equal(navigationTarget('/network/traffic', current, click, undefined, true), undefined);
});

test('each address opens its page and keeps the menu section selected', () => {
  const sections = {
    '/': 'overview',
    '/journal': 'journal',
    '/month': 'journal',
    '/tasks/': 'tasks',
    '/task/abc': 'tasks',
    '/usage': 'usage',
    '/security': 'security',
    '/network/alerts': 'security',
    '/search': undefined,
    '/agents': 'agents',
    '/settings': 'settings',
  };
  for (const [path, section] of Object.entries(sections))
    assert.equal(sectionOf(pageFromPath(path)), section, path);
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
