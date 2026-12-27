import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function run(body: string) {
  const directory = await mkdtemp(join(tmpdir(), 'wid-watchdog-'));
  const file = join(directory, 'fixture.mjs');
  const module = pathToFileURL(resolve('src/infrastructure/runtime-watchdog.ts')).href;
  await writeFile(
    file,
    `import { watchEventLoop } from ${JSON.stringify(module)};
     const stop = watchEventLoop(${JSON.stringify(directory)}, { checkIntervalMs: 100, missedChecks: 8 });
     ${body}`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', file], { stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  const started = Date.now();
  const [code, signal] = await once(child, 'exit');
  clearTimeout(timer);
  const log = await readFile(join(directory, 'logs', 'backend.jsonl'), 'utf8').catch(() => '');
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  return { code, signal, log, milliseconds: Date.now() - started };
}

test('a process whose event loop stops is ended and leaves a diagnostic', async () => {
  const result = await run('setTimeout(() => { for (;;); }, 300);');
  assert.notEqual(result.code, 0);
  assert.ok(result.milliseconds < 15_000, 'ended by the watchdog, not by the test timeout');
  assert.match(result.log, /backend_unresponsive/);
});

test('long but finite work and a normal exit are left alone', async () => {
  const result = await run(`
    let rounds = 0;
    const timer = setInterval(() => {
      const until = Date.now() + 350;
      while (Date.now() < until);
      if (++rounds === 6) { clearInterval(timer); stop(); }
    }, 20);`);
  assert.equal(result.code, 0);
  assert.equal(result.log, '');
});
