import assert from 'node:assert/strict';
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { openInBrowser } from '../src/infrastructure/browser.js';

test('only a person at a terminal gets a browser', (t) => {
  const { isTTY } = process.stdout;
  t.after(() => {
    process.stdout.isTTY = isTTY;
  });
  const url = 'http://127.0.0.1:4318';
  const opened: (string | undefined)[] = [];
  const start = ((_program: string, args: string[]) => {
    opened.push(args.at(-1));
    const child = Object.assign(new EventEmitter(), { unref() {} });
    process.nextTick(() => child.emit('error', new Error('No browser on this computer.')));
    return child;
  }) as unknown as typeof spawn;

  process.stdout.isTTY = false;
  openInBrowser(url, start);
  assert.deepEqual(opened, []);
  process.stdout.isTTY = true;
  openInBrowser(url, start);
  assert.deepEqual(opened, [url]);
});
