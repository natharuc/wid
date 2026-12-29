import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ServiceStatus } from '../ui/api.js';
import { ConnectionScreen, Notices } from '../ui/Connection.js';
import { connectionAfter, LiveStatus, type Connection } from '../ui/live.js';
import { openSession } from '../ui/session.js';

const refused = 'Open WID from a browser running in your Windows session.';

test('a page waits for its turn and keeps an unfinished check apart from a refusal', async (t) => {
  const answers: [number, object][] = [
    [503, { error: 'WID is busy. Try again shortly.', busy: true }],
    [503, { error: 'Windows has not confirmed this browser yet. Try again shortly.' }],
    [403, { error: refused }],
    [200, { token: 'wid-browser.synthetic' }],
  ];
  const request = t.mock.method(globalThis, 'fetch', async () => {
    const [status, answer] = answers.shift()!;
    return new Response(JSON.stringify(answer), { status });
  });
  const open = () => openSession('session').catch((error: Error) => connectionAfter(error));

  assert.equal(await open(), 'checking');
  assert.equal(request.mock.callCount(), 2);
  assert.equal(await open(), 'denied');
  assert.equal(await open(), 'wid-browser.synthetic');
  assert.equal(request.mock.callCount(), 4);
  assert.equal(connectionAfter(new TypeError('fetch failed')), 'offline');
});

test('the page says that WID is still checking the browser and keeps its content', () => {
  const markup = (view: ComponentType, connection: Connection, status?: ServiceStatus) =>
    renderToStaticMarkup(
      createElement(
        LiveStatus.Provider,
        {
          value: {
            status,
            connection,
            problem: refused,
            updated: false,
            refresh: async () => {},
          },
        },
        createElement(view),
      ),
    );
  const checking = markup(ConnectionScreen, 'checking');
  assert.match(checking, /WID is still checking this browser.*This page tries again by itself\./s);
  assert.doesNotMatch(checking, /cannot open WID|not responding|Windows session/);
  assert.match(checking, /logs\/backend\.jsonl.*gives the reason/s);
  assert.match(
    markup(ConnectionScreen, 'denied'),
    /This browser cannot open WID.*Windows session/s,
  );
  assert.match(markup(ConnectionScreen, 'offline'), /WID is not responding/);

  const status = { version: '1.0.0', timezone: 'America/Sao_Paulo' } as ServiceStatus;
  assert.match(markup(Notices, 'checking', status), /still checking this browser\. Trying again\./);
  assert.match(markup(Notices, 'offline', status), /not responding\. Trying again\./);
  assert.equal(markup(Notices, 'online', status), '');
  assert.equal(markup(Notices, 'checking'), '');
});
