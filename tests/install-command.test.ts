import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installWithNpm, runsFromNpx } from '../src/interface/install-command.js';
import { VERSION } from '../src/version.js';

const question = 'npm root --global';
const installation = `npm install --global --no-audit --no-fund widpad@${VERSION}`;

// Stand-ins for npm and for the program that it installs. Both write down how they were called.
async function computer(
  t: TestContext,
  { installed, running, exitCode = 0 }: { installed?: string; running?: string; exitCode?: number },
) {
  const folder = await mkdtemp(join(tmpdir(), 'wid-install-'));
  t.after(() => rm(folder, { recursive: true }));
  const [calls, npm, global, data] = ['calls.txt', 'npm-cli.js', 'global', 'wid'].map((name) =>
    join(folder, name),
  );
  const wid = join(global, 'widpad');
  const note = (name: string) =>
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, '${name} ' + process.argv.slice(2).join(' ') + '\\n');`;
  const addWid = async (version: string) => {
    await mkdir(join(wid, 'dist', 'server'), { recursive: true });
    await writeFile(join(wid, 'package.json'), JSON.stringify({ version }));
    await writeFile(join(wid, 'dist', 'server', 'cli.js'), note('wid'));
  };
  await addWid(installed ?? VERSION);
  // npm finds WID in this folder, or puts it there.
  if (!installed) await rm(join(wid, 'package.json'));
  await writeFile(
    npm,
    `${note('npm')}
if (process.argv[2] === 'root') console.log(${JSON.stringify(global)});
else process.exit(${exitCode});`,
  );

  const service = createServer((_, response) => response.end(JSON.stringify({ version: running })));
  await once(service.listen(0, '127.0.0.1'), 'listening');
  const { port } = service.address() as AddressInfo;
  if (running) t.after(() => service.close());
  else await once(service.close(), 'close');
  await mkdir(data);
  await writeFile(join(data, 'settings.json'), JSON.stringify({ port }));

  // A test at a terminal must not open the browser of the person.
  const { isTTY } = process.stdout;
  process.stdout.isTTY = false;
  t.after(() => {
    process.stdout.isTTY = isTTY;
  });
  const print = t.mock.method(console, 'log', () => {});
  return {
    data,
    url: `http://127.0.0.1:${port}`,
    options: { npm, windowsService: join(folder, 'no-service.exe') },
    calls: () =>
      readFile(calls, 'utf8').then(
        (text) => text.trim().replaceAll(` --data-dir ${data}`, '').split('\n'),
        () => [],
      ),
    printed: () => print.mock.calls.map((call) => call.arguments.join(' ')).join('\n'),
  };
}

test('npx installs WID for the account and starts that copy', async (t) => {
  const { data, url, options, calls, printed } = await computer(t, {});
  await installWithNpm(data, options);
  assert.deepEqual(await calls(), [question, installation, 'wid start --background']);
  assert.ok(printed().includes(`WID ${VERSION} runs at ${url}\n`));
  // Without this folder, the command would open another WID.
  assert.ok(printed().includes(`run: widpad --data-dir "${data}"\n`));
});

test('npx promises to turn on agents only where WID does it', async (t) => {
  const { data, options, printed } = await computer(t, {});
  const { LOCALAPPDATA, WID_DATA_DIR } = process.env;
  t.after(() => {
    for (const [name, value] of Object.entries({ LOCALAPPDATA, WID_DATA_DIR }))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  // The person chose this folder.
  process.env.WID_DATA_DIR = data;
  await installWithNpm(data, options);
  assert.doesNotMatch(printed(), /agents that it finds/);
  assert.match(printed(), /To open the dashboard again.* run: widpad$/m);
  delete process.env.WID_DATA_DIR;
  process.env.LOCALAPPDATA = dirname(data);
  await installWithNpm(data, options);
  assert.match(printed(), /turns on the agents that it finds/);
});

test('npx updates an earlier version and starts it again', async (t) => {
  const { data, options, calls } = await computer(t, { installed: '0.0.1', running: '0.0.1' });
  await installWithNpm(data, options);
  assert.deepEqual(await calls(), [
    question,
    installation,
    'wid service-stop',
    'wid start --background',
  ]);
});

test('npx only starts the version that is already installed', async (t) => {
  const { data, options, calls } = await computer(t, { installed: VERSION, running: VERSION });
  await installWithNpm(data, options);
  assert.deepEqual(await calls(), [question, 'wid start --background']);
});

test('a failed installation leaves the earlier version running', async (t) => {
  const { data, options, calls } = await computer(t, {
    installed: '0.0.1',
    running: '0.0.1',
    exitCode: 1,
  });
  await assert.rejects(installWithNpm(data, options), /npm did not install WID/);
  assert.deepEqual(await calls(), [question, installation]);
});

test('another package manager gets the two commands', async (t) => {
  const { data, options, calls } = await computer(t, {});
  for (const npm of ['', join('pnpm', 'bin', 'pnpm.cjs')])
    await assert.rejects(
      installWithNpm(data, { ...options, npm }),
      /npm install -g widpad, and then widpad\./,
    );
  assert.deepEqual(await calls(), []);
});

test(
  'npx changes nothing when the Windows installer added WID',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { data, url, options, calls, printed } = await computer(t, {});
    await installWithNpm(data, { ...options, windowsService: options.npm });
    assert.deepEqual(await calls(), []);
    assert.ok(printed().includes(`already on this computer, at ${url}`));
  },
);

test('only npx installs WID by default', () => {
  const program = (...folder: string[]) => join(tmpdir(), ...folder, 'dist', 'server', 'cli.js');
  const installed = program('project', 'node_modules', 'widpad');
  const npx = { npm_command: 'exec' };
  assert.ok(runsFromNpx(program('npm-cache', '_npx', 'a1b2', 'node_modules', 'widpad'), npx));
  assert.ok(runsFromNpx(installed, npx));
  assert.ok(!runsFromNpx(installed, {}));
  // The sources of WID.
  assert.ok(!runsFromNpx(program('wid'), npx));
});
