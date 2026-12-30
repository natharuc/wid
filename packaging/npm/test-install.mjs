// Installs the npm package as a person would, for a made-up user in a folder of its own, and updates
// it while an agent uses it. npm asks a small registry on this computer, which has the package under
// test and the published one, and gets everything else from registry.npmjs.org.
// node packaging/npm/test-install.mjs <package file> [--autostart]
// --autostart also tests the scheduled task of Windows, which is outside of that folder.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const windows = process.platform === 'win32';
const [packageFile, autostart] = process.argv.slice(2);
// Many people have a space and an accent in the path of their folder.
const work = await mkdtemp(join(tmpdir(), 'wid João '));
const [home, prefix, project] = ['home', 'npm', 'project'].map((name) => join(work, name));
const data = join(home, ...(windows ? ['AppData', 'Local'] : ['.local', 'share']), 'wid');
const program = join(prefix, ...(windows ? [] : ['lib']), 'node_modules', 'widpad');

const versions = new Map();
// Adds a package file to the registry, as its latest version.
async function offer(file, version) {
  const cwd = await mkdtemp(join(work, 'package-'));
  await copyFile(file, join(cwd, 'wid.tgz'));
  execFileSync('tar', ['-xzf', 'wid.tgz'], { cwd });
  const manifest = JSON.parse(await readFile(join(cwd, 'package', 'package.json'), 'utf8'));
  if (version || manifest.name !== 'widpad') {
    manifest.name = 'widpad';
    manifest.version = version ?? manifest.version;
    await writeFile(join(cwd, 'package', 'package.json'), JSON.stringify(manifest));
  }
  if (version)
    await writeFile(
      join(cwd, 'package', 'dist', 'server', 'version.js'),
      `export const VERSION = '${version}';\n`,
    );
  execFileSync('tar', ['-czf', 'wid.tgz', 'package'], { cwd });
  versions.set(manifest.version, { manifest, content: await readFile(join(cwd, 'wid.tgz')) });
  return manifest.version;
}
const registry = createServer((request, response) => {
  const path = decodeURIComponent(request.url.split('?')[0]);
  const file = /^\/widpad\/-\/widpad-(.+)\.tgz$/.exec(path);
  if (file) return void response.end(versions.get(file[1]).content);
  if (path !== '/widpad')
    return void response
      .writeHead(302, { location: `https://registry.npmjs.org${request.url}` })
      .end();
  const described = [...versions].map(([version, { manifest, content }]) => [
    version,
    {
      ...manifest,
      dist: {
        tarball: `http://${request.headers.host}/widpad/-/widpad-${version}.tgz`,
        integrity: `sha512-${createHash('sha512').update(content).digest('base64')}`,
      },
    },
  ]);
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      name: 'widpad',
      'dist-tags': { latest: described.at(-1)[0] },
      versions: Object.fromEntries(described),
    }),
  );
});
async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await once(server.close(), 'close');
  return port;
}
await once(registry.listen(0, '127.0.0.1'), 'listening');
const url = `http://127.0.0.1:${await freePort()}`;

const system = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramData', 'LANG'];
const systemPath = windows
  ? ['System32', join('System32', 'WindowsPowerShell', 'v1.0')].map((folder) =>
      join(process.env.SystemRoot, folder),
    )
  : ['/usr/bin', '/bin'];
const env = {
  ...Object.fromEntries(system.map((name) => [name, process.env[name] ?? ''])),
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: windows ? join(home, 'AppData', 'Local') : undefined,
  ProgramFiles: join(home, 'Program Files'),
  TEMP: join(home, 'Temp'),
  TMP: join(home, 'Temp'),
  TMPDIR: join(home, 'Temp'),
  PATH: [windows ? prefix : join(prefix, 'bin'), dirname(process.execPath), ...systemPath].join(
    delimiter,
  ),
  npm_config_registry: `http://127.0.0.1:${registry.address().port}/`,
  npm_config_cache: join(work, 'cache'),
  npm_config_prefix: prefix,
  npm_config_update_notifier: 'false',
};
for (const name of Object.keys(env)) if (env[name] === undefined) delete env[name];

// Types a command in a terminal of that user.
async function type(line, cwd = home) {
  const child = spawn(line, { cwd, env, shell: true, windowsHide: true });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => (output += chunk));
  child.stdin.end();
  const [code] = await once(child, 'exit');
  await delay(200);
  assert.equal(code, 0, `${line}\n${output}`);
  return output.trim();
}
const health = (address = url) =>
  fetch(`${address}/health`).then(
    async (response) => (await response.json()).version,
    () => 'no answer',
  );
const files = {
  '.codex/config.toml': '# Mine\nmodel = "gpt-5.4"\n',
  '.codex/sessions/one.jsonl': '',
  '.claude/projects/one/two.jsonl': '',
};
const codexFile = () => readFile(join(home, '.codex', 'config.toml'), 'utf8');
async function agentsUseWid() {
  for (let attempt = 0; attempt < 240; attempt++) {
    const { agents } = JSON.parse(await readFile(join(data, 'settings.json'), 'utf8'));
    if (agents?.codex && agents.claude) return;
    await delay(250);
  }
  assert.fail('WID did not turn on Codex and Claude Code.');
}
async function openSession() {
  const client = new Client({ name: 'wid-npm-test', version: '1.0.0' });
  const args = [join(program, 'dist', 'server', 'cli.js'), 'mcp', '--agent', 'codex'];
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args, env, cwd: project }),
  );
  const call = async (name, input) => {
    const result = await client.callTool({ name, arguments: input });
    assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
    return JSON.parse(result.content[0].text);
  };
  return { call, close: () => client.close() };
}
async function remove() {
  await type('widpad stop');
  await type('widpad disconnect');
  await type('npm uninstall -g widpad');
  assert.equal(await codexFile(), files['.codex/config.toml']);
  assert.ok(!existsSync(program));
}

async function test(name, action) {
  const began = performance.now();
  await action();
  console.log(`pass  ${name} (${((performance.now() - began) / 1000).toFixed(1)} s)`);
}

try {
  for (const folder of [prefix, project, data, env.TEMP]) await mkdir(folder, { recursive: true });
  await writeFile(join(data, 'settings.json'), JSON.stringify({ port: Number(new URL(url).port) }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
  }
  // Until 0.15, the package had another name.
  const published = await (await fetch('https://registry.npmjs.org/wid-diary/latest')).json();
  const publishedFile = join(work, 'published.tgz');
  const download = await fetch(published.dist.tarball);
  await writeFile(publishedFile, Buffer.from(await download.arrayBuffer()));
  const version = await offer(packageFile);

  await test('npx installs WID, starts it and shows the address', async () => {
    const output = await type('npx --yes widpad@latest');
    console.log(output.replace(/^/gm, '      '));
    assert.ok(output.includes(`WID ${version} runs at ${url}`));
    assert.match(output, /^To open the dashboard again.* run: widpad$/m);
    assert.equal(await health(), version);
    assert.equal(await type('widpad --version'), version);
  });
  await test('the dashboard opens in a browser of this user', async () => {
    assert.match(await (await fetch(url)).text(), /id="root"/);
    const headers = { 'X-WID-Client': 'wid', Origin: url, 'Sec-Fetch-Site': 'same-origin' };
    const answer = await fetch(`${url}/api/session`, { method: 'POST', headers });
    const { token, error } = await answer.json();
    assert.equal(answer.status, 200, error);
    const status = await fetch(`${url}/api/status`, {
      headers: { 'X-WID-Client': 'wid', Authorization: `Bearer ${token}` },
    });
    assert.equal(status.status, 200);
  });
  await test('WID turns on the agents, and they use the installed copy', async () => {
    await agentsUseWid();
    const entry = (await codexFile()).replaceAll('\\\\', '\\');
    assert.ok(entry.includes(join(program, 'dist', 'server', 'cli.js')), entry);
  });
  await test('the same command only shows the address when WID runs', async () => {
    // Without a version, npx runs the installed copy.
    for (const command of ['npx --yes widpad@latest', 'npx --yes widpad']) {
      const output = await type(command);
      assert.ok(output.includes(`runs at ${url}`) && !output.includes('Installing'), output);
    }
  });
  await test('widpad shows the address, and starts WID when it is stopped', async () => {
    assert.equal(await type('widpad'), `WID runs at ${url}`);
    await type('widpad stop');
    assert.equal(await health(), 'no answer');
    assert.equal(await type('widpad'), `WID runs at ${url}`);
    assert.equal(await health(), version);
  });
  if (!windows)
    await test('at a terminal, npx and widpad open the dashboard', async () => {
      const mac = process.platform === 'darwin';
      const opener = join(prefix, 'bin', mac ? 'open' : 'xdg-open');
      await writeFile(opener, '#!/bin/sh\necho "$1" >> "$HOME/opened"\n', { mode: 0o755 });
      // Node.js gives a program a socket as its input, and the script of macOS accepts only a pipe.
      const atTerminal = (command) =>
        mac ? `true | script -q /dev/null ${command}` : `script -qec "${command}" /dev/null`;
      for (const command of ['npx --yes widpad@latest', 'widpad']) await type(atTerminal(command));
      assert.equal(await readFile(join(home, 'opened'), 'utf8'), `${url}\n${url}\n`);
    });
  await test('an agent starts WID after a restart of the computer', async () => {
    await type('widpad service-stop');
    assert.equal(await health(), 'no answer');
    const { call, close } = await openSession();
    await call('wid_list_contexts', {});
    await close();
    assert.equal(await health(), version);
  });
  await test('WID leaves nothing in the agents when it is removed', remove);

  await offer(publishedFile);
  // Before 0.15, WID did not start on a computer with many PowerShell modules, as those of GitHub.
  if (published.version.startsWith('0.14.')) env.PSModulePath = '';
  await type(`npm install -g widpad@${published.version}`);
  await type(`node "${join(program, 'bin', 'wid.mjs')}" start --background`);
  assert.equal(await health(), published.version);
  await agentsUseWid();
  const next = await offer(packageFile, '99.0.0');
  await test(`npx updates the published ${published.version} while an agent records`, async () => {
    const { call, close } = await openSession();
    const { task } = await call('wid_create_task', {
      title: 'Keep WID through an update',
      context: 'Update test',
      idempotencyKey: 'npm:create',
    });
    delete env.PSModulePath;
    let updating = true;
    const update = type('npx --yes widpad@latest').finally(() => (updating = false));
    let records = 1;
    let longest = 0;
    do {
      const began = performance.now();
      await call('wid_record_event', {
        taskId: task.id,
        kind: 'progressed',
        note: `Step ${records}`,
        idempotencyKey: `npm:${records}`,
      });
      records++;
      longest = Math.max(longest, performance.now() - began);
      await delay(100);
    } while (updating);
    assert.ok((await update).includes(`WID ${next} runs at ${url}`));
    assert.equal(await health(), next);
    assert.equal((await call('wid_get_task', { taskId: task.id })).records, records);
    await close();
    console.log(`      ${records} records, longest wait ${(longest / 1000).toFixed(1)} s`);
  });
  await remove();

  await test('npm install only downloads WID, and npx starts it from that folder', async () => {
    await writeFile(join(project, 'package.json'), '{ "name": "my-project", "private": true }');
    await type('npm install widpad', project);
    assert.equal(await health(), 'no answer');
    await type('npx widpad', project);
    // WID does not depend on that folder, and Windows lets the person delete it.
    await rm(project, { recursive: true });
    assert.equal(await type('widpad --version'), next);
    assert.equal(await health(), next);
  });

  if (autostart)
    await test('npx updates WID while its scheduled task runs', async () => {
      const folder = join(work, 'scheduled');
      const port = await freePort();
      await mkdir(folder);
      await writeFile(join(folder, 'settings.json'), JSON.stringify({ port }));
      const option = `--data-dir "${folder}"`;
      await type(`widpad autostart install ${option}`);
      try {
        const later = await offer(packageFile, '99.1.0');
        await type(`npx --yes widpad@latest ${option}`);
        assert.equal(await health(`http://127.0.0.1:${port}`), later);
      } finally {
        await type(`widpad autostart remove ${option}`);
      }
    });
} finally {
  if (existsSync(program)) await remove();
  registry.close();
  registry.closeAllConnections();
  // On Windows, this fails while a program of WID still runs in the folder.
  await rm(work, { recursive: true, maxRetries: 10, retryDelay: 500 });
}
