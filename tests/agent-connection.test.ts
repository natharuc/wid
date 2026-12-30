import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse as parseToml } from 'smol-toml';
import { parse as parseJsonc } from 'jsonc-parser';
import { AgentManager } from '../src/infrastructure/agents.js';
import { agentPaths, isInstalled, usedApplications } from '../src/infrastructure/agent-catalog.js';
import { changeAgentFiles, editAgentFiles } from '../src/infrastructure/agent-files.js';
import { agentIds, replaceFile, SettingsStore } from '../src/infrastructure/settings.js';
import { configureAgentTelemetry } from '../src/infrastructure/agent-telemetry-configuration.js';
import {
  installMcpPromptHook,
  installPromptProtectionHook,
  promptProtectionHookCommand,
  renewHooks,
} from '../src/infrastructure/prompt-protection-config.js';
import { isInstalledProgram } from '../src/infrastructure/windows-runtime.js';

async function temporaryHome(
  work: (context: {
    home: string;
    settings: SettingsStore;
    manager: AgentManager;
    write: (path: string, content?: string) => Promise<string>;
    read: (path: string) => Promise<string>;
  }) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), 'wid-connection-test-'));
  const settings = new SettingsStore(join(home, 'data'));
  try {
    await work({
      home,
      settings,
      manager: new AgentManager(settings, '/wid/cli.js', home, '/node'),
      write: async (path, content = '') => {
        await mkdir(dirname(join(home, path)), { recursive: true });
        await writeFile(join(home, path), content);
        return join(home, path);
      },
      read: (path) => readFile(join(home, path), 'utf8'),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
const missing = (path: string) => assert.rejects(access(path), { code: 'ENOENT' });

test('installed agents are turned on once, and the choice of the person stays', () =>
  temporaryHome(async ({ settings, manager, write, read }) => {
    assert.deepEqual(await manager.connectInstalled(), []);
    await write('.codex/sessions/2026/one.jsonl');
    await write('.claude/projects/one/two.jsonl');
    assert.deepEqual(await manager.connectInstalled(), [{ agent: 'codex' }, { agent: 'claude' }]);
    const codex = parseToml(await read('.codex/config.toml')) as {
      mcp_servers: { wid: { command: string; args: string[] } };
    };
    assert.equal(codex.mcp_servers.wid.command, '/node');
    assert.deepEqual(codex.mcp_servers.wid.args.slice(0, 4), [
      '/wid/cli.js',
      'mcp',
      '--agent',
      'codex',
    ]);
    for (const rules of ['.codex/AGENTS.md', '.claude/CLAUDE.md'])
      assert.match(await read(rules), /^<!-- wid:begin -->\n## WID: personal work journal/);
    assert.deepEqual(await manager.connectInstalled(), []);

    await manager.setEnabled('codex', false);
    assert.deepEqual(await manager.connectInstalled(), []);
    assert.equal((await settings.read()).agents.codex, false);

    // An agent that the person turned off before it was found stays off too.
    await manager.setEnabled('gemini', false);
    await write('.gemini/tmp/one/chats/two.json');
    await write('.local/bin/opencode.exe');
    await write('.local/bin/opencode');
    assert.deepEqual(await manager.connectInstalled(), [{ agent: 'opencode' }]);
    assert.deepEqual((await settings.read()).agents, {
      codex: false,
      claude: true,
      cursor: false,
      copilot: false,
      gemini: false,
      opencode: true,
    });
  }));

test('folders that other programs create are not an installed agent', () =>
  temporaryHome(async ({ home, manager, write }) => {
    // Google Antigravity and the local request counters of WID also use this folder.
    await write('.gemini/settings.json', '{"telemetry":{"enabled":true}}');
    await write('.gemini/antigravity/one.json');
    await write('.cursor/argv.json');
    await write('.copilot/mcp-config.json', '{"mcpServers":{}}');
    await write('.config/opencode/skills/one.md');
    await write('.codex/config.toml');
    assert.deepEqual(await manager.connectInstalled(), []);
    assert.ok((await manager.list()).every((agent) => !agent.detected && !agent.enabled));

    const applicationData = {
      win32: 'AppData/Roaming',
      darwin: 'Library/Application Support',
    }[process.platform as string];
    await write(
      `${applicationData ?? '.config'}/Code/User/globalStorage/github.copilot-chat/one.json`,
    );
    assert.equal(await isInstalled('copilot', home), true);
  }));

test('the desktop app of Replit is known by the file that only it writes', () =>
  temporaryHome(async ({ home, manager, write }) => {
    const folder =
      process.platform === 'win32'
        ? 'AppData/Roaming'
        : process.platform === 'darwin'
          ? 'Library/Application Support'
          : '.config';
    await write(`${folder}/Replit/another-program.json`);
    assert.deepEqual(await usedApplications(home), []);
    await write(`${folder}/Replit/Local State`);
    assert.deepEqual(await usedApplications(home), ['replit']);
    // WID cannot configure it, so it never becomes one of the connected agents.
    assert.deepEqual(await manager.connectInstalled(), []);
  }));

test('a conflict changes nothing, is reported once and ends when it is solved', () =>
  temporaryHome(async ({ settings, manager, write, read }) => {
    await write('.cursor/extensions/extensions.json', '[]');
    const foreign = '{"mcpServers":{"wid":{"command":"other"}}}';
    await write('.cursor/mcp.json', foreign);
    const [failure] = await manager.connectInstalled();
    assert.equal(failure.agent, 'cursor');
    assert.match(failure.problem!, /another installation/);
    assert.deepEqual(await manager.connectInstalled(), []);
    assert.equal(await read('.cursor/mcp.json'), foreign);
    const cursor = async () => (await manager.list()).find(({ id }) => id === 'cursor')!;
    assert.equal((await cursor()).problem, failure.problem);
    assert.equal((await cursor()).enabled, false);

    await write('.cursor/mcp.json', '{"mcpServers":{}}');
    assert.deepEqual(await manager.connectInstalled(), [{ agent: 'cursor' }]);
    assert.equal((await cursor()).problem, null);

    // The entry of someone else is not WID's to remove, and must not keep the agent on.
    await write('.cursor/mcp.json', foreign);
    await manager.setEnabled('cursor', false);
    assert.equal(await read('.cursor/mcp.json'), foreign);
    assert.equal((await settings.read()).agents.cursor, false);

    await manager.setEnabled('claude', true);
    const rules = await read('.claude/CLAUDE.md');
    await write('.claude.json', foreign);
    await manager.setEnabled('claude', false);
    assert.equal(await read('.claude/CLAUDE.md'), rules);
  }));

test('Codex keeps working after it rewrites its file without the comments of WID', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    const args = ['/wid/cli.js', 'mcp', '--agent', 'codex', '--data-dir', settings.directory];
    const before =
      '# Mine\nmodel = "one"\n\n[mcp_servers.first]\nurl = "https://example.com/one"\n';
    const after = '\n# About the last one\n[mcp_servers.last]\nurl = "https://example.com/two"\n';
    const server = (path: string) =>
      `\n[mcp_servers.wid]\ncommand = "/node"\nargs = ${JSON.stringify([path, ...args.slice(1)])}\nstartup_timeout_sec = 20\n`;
    const approval = '\n[mcp_servers.wid.tools.wid_list_tasks]\napproval_mode = "approve"\n';
    const config = '.codex/config.toml';
    const servers = async () =>
      JSON.parse(JSON.stringify(parseToml(await read(config)).mcp_servers)) as Record<
        string,
        Record<string, unknown>
      >;

    await write(config, before + server('/wid/cli.js') + approval + after + '# wid:end\n');
    const rewritten = await read(config);
    await manager.setEnabled('codex', true);
    assert.equal(await read(config), rewritten);
    await manager.setEnabled('codex', false);
    assert.equal(await read(config), before + after);

    // The program of the earlier installation is gone, so its entry is brought up to date.
    await write(config, before + server(join(home, 'removed', 'cli.js')) + approval + after);
    await manager.setEnabled('codex', true);
    assert.deepEqual((await servers()).wid, {
      command: '/node',
      args,
      startup_timeout_sec: 20,
      tools: { wid_list_tasks: { approval_mode: 'approve' } },
    });
    assert.equal(await read(config), before + server('/wid/cli.js') + approval + after);

    // An installation that still exists keeps its entry.
    const other = await write('other/cli.js');
    await write(config, before + server(other) + after);
    await assert.rejects(manager.setEnabled('codex', true), /another installation/);

    // Approvals can stay behind when only the server was removed.
    await write(config, before + approval + after);
    await manager.setEnabled('codex', true);
    assert.deepEqual((await servers()).wid.tools, { wid_list_tasks: { approval_mode: 'approve' } });
    assert.equal((await servers()).wid.command, '/node');
    await manager.setEnabled('codex', false);
    assert.deepEqual(Object.keys(await servers()), ['first', 'last']);

    // A layout that cannot be edited line by line stays as it is.
    const inline = `model = "one"\n[mcp_servers]\nwid = { command = "/old", args = ${JSON.stringify(args)} }\n`;
    await write(config, inline);
    await assert.rejects(manager.setEnabled('codex', true), /cannot change safely/);
    await assert.rejects(manager.setEnabled('codex', false), /cannot change safely/);
    assert.equal(await read(config), inline);
  }));

test('text that looks like the table of WID is never edited', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    const args = ['/wid/cli.js', 'mcp', '--agent', 'codex', '--data-dir', settings.directory];
    const text = 'notes = """\n[mcp_servers.wid]\ncommand = "mine"\n"""\n';
    const config = '.codex/config.toml';
    const source = `${text}\n[mcp_servers.wid]\ncommand = "/old"\nargs = ${JSON.stringify(args)}\n`;
    await write(config, source);
    await assert.rejects(manager.setEnabled('codex', true), /cannot change safely/);
    await assert.rejects(manager.setEnabled('codex', false), /cannot change safely/);
    assert.equal(await read(config), source);

    // What the file holds must not reach the page or the log.
    await write('.codex/sessions/one.jsonl');
    await write(config, 'key = "private-value\n');
    const [failure] = await manager.connectInstalled();
    assert.match(failure.problem!, /^Invalid config\.toml\. Correct the file/);
    await write(join('.cursor', 'extensions', 'extensions.json'), '[]');
    await mkdir(join(home, '.cursor', 'mcp.json'));
    assert.deepEqual(await manager.connectInstalled(), [
      { agent: 'cursor', problem: 'WID could not read mcp.json (EISDIR).' },
    ]);
  }));

test('OpenCode keeps the layout of its version and lists the instructions of WID', () =>
  temporaryHome(async ({ home, manager, write, read }) => {
    const { config, rules } = await agentPaths('opencode', home);
    const file = '.config/opencode/opencode.json';
    assert.equal(config, join(home, file));
    const first =
      '{\n  // Mine\n  "mcp": { "existing": { "type": "remote", "url": "https://example.com" } },\n  "instructions": ["mine.md"]\n}\n';
    await write(file, first);
    await manager.setEnabled('opencode', true);
    const configured = await read(file);
    const { mcp, instructions } = parseJsonc(configured);
    assert.match(configured, /\/\/ Mine/);
    assert.deepEqual(Object.keys(mcp), ['existing', 'wid']);
    assert.equal(mcp.wid.type, 'local');
    assert.deepEqual(mcp.wid.command.slice(0, 5), [
      '/node',
      '/wid/cli.js',
      'mcp',
      '--agent',
      'opencode',
    ]);
    assert.deepEqual(instructions, ['mine.md', rules]);
    assert.match(await readFile(rules!, 'utf8'), /## WID: personal work journal/);
    await manager.setEnabled('opencode', true);
    assert.equal(await read(file), configured);
    await manager.setEnabled('opencode', false);
    assert.deepEqual(parseJsonc(await read(file)), parseJsonc(first));
    await missing(rules!);

    await write(file, '{"mcp":{"servers":{}}}');
    await manager.setEnabled('opencode', true);
    assert.deepEqual(Object.keys(parseJsonc(await read(file)).mcp.servers), ['wid']);
    await manager.setEnabled('opencode', false);
    await missing(config);

    // A server can have this name in version 1.
    await write(file, '{"mcp":{"servers":{"type":"local","command":["mine"]}}}');
    await manager.setEnabled('opencode', true);
    assert.deepEqual(Object.keys(parseJsonc(await read(file)).mcp), ['servers', 'wid']);

    await write(file, '{"instructions":"mine.md"}');
    await assert.rejects(manager.setEnabled('opencode', true), /must be a list/);
    assert.equal(await read(file), '{"instructions":"mine.md"}');
  }));

test('a new start keeps the options and the text that the person added', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    await write('.copilot/copilot-instructions.md', '# Mine\n');
    await manager.setEnabled('copilot', true);
    await manager.setEnabled('cursor', true);
    const config = '.copilot/mcp-config.json';
    const entry = async () => JSON.parse(await read(config)).mcpServers.wid;
    assert.deepEqual((await entry()).tools, ['*']);
    const reduced = {
      mcpServers: { wid: { ...(await entry()), tools: ['wid_list_tasks'], timeout: 9 } },
    };
    await write(config, JSON.stringify(reduced));
    const rules = await read('.copilot/copilot-instructions.md');
    await write(
      '.copilot/copilot-instructions.md',
      rules.replace(/## WID[\s\S]*<!-- wid:end -->/, 'Earlier text\n<!-- wid:end -->') + 'After\n',
    );
    assert.deepEqual(await manager.refresh(), [{ agent: 'cursor' }, { agent: 'copilot' }]);
    assert.equal(await read(config), JSON.stringify(reduced));
    assert.equal(await read('.copilot/copilot-instructions.md'), rules + 'After\n');

    // Without a change, the settings of WID are not written again.
    const file = join(settings.directory, 'settings.json');
    const { ino } = await stat(file, { bigint: true });
    await manager.refresh();
    assert.equal((await stat(file, { bigint: true })).ino, ino);

    // The program moved, for example with a new version of Node.js.
    await write('new/cli.js');
    const moved = new AgentManager(settings, join(home, 'new', 'cli.js'), home, '/new/node');
    await moved.refresh();
    const { command, args, tools, timeout } = await entry();
    assert.deepEqual([command, args[0]], ['/new/node', join(home, 'new', 'cli.js')]);
    assert.deepEqual([tools, timeout], [['wid_list_tasks'], 9]);

    await moved.setEnabled('copilot', false);
    assert.equal(await read('.copilot/copilot-instructions.md'), '# Mine\nAfter\n');
  }));

test('removing WID turns off its agents, and a new installation turns them on again', () =>
  temporaryHome(async ({ settings, manager, write, read }) => {
    await write('.codex/sessions/one.jsonl');
    await write('.claude/projects/one/two.jsonl');
    await manager.connectInstalled();
    await manager.setEnabled('claude', false);
    assert.deepEqual(await manager.disconnect(), [{ agent: 'codex' }]);
    assert.equal((await settings.read()).agents.codex, false);
    await assert.rejects(read('.codex/config.toml'), { code: 'ENOENT' });
    assert.deepEqual(await manager.connectInstalled(), [{ agent: 'codex' }]);
    assert.equal((await settings.read()).agents.claude, false);
  }));

test('removing WID takes out its prompt checks and its request metrics, and nothing else', async () => {
  const mine = [{ hooks: [{ type: 'command', command: 'mine' }] }];
  const hooks = JSON.stringify({ hooks: { Stop: mine, UserPromptSubmit: mine } }, null, 2);
  const agents = ['codex', 'gemini'].map((id) => ({ id, detected: true }));
  for (const otel of ['', '[otel]\nenvironment = "dev"\n\n'])
    await temporaryHome(async ({ home, settings, manager, write, read }) => {
      const config = `# Mine\nmodel = "gpt-5.4"\n\n${otel}[projects.one]\ntrust_level = "trusted"\n`;
      await write('.codex/config.toml', config);
      await write('.codex/hooks.json', hooks);
      await write('.claude/settings.json', '{\n  "model": "opus"\n}\n');
      await write('.gemini/settings.json', '{\n  "theme": "Mine"\n}\n');
      for (const agent of ['codex', 'claude'] as const) await manager.setEnabled(agent, true);
      await installMcpPromptHook('codex', home);
      await installPromptProtectionHook('claude', 'wid', home);
      await configureAgentTelemetry({ agents, port: 4318, localOwnerKey: 'key', home });
      await settings.update((current) => ({
        ...current,
        codexContentProtection: 'alert',
        claudeContentProtection: 'block-critical',
      }));
      const files = ['.codex/config.toml', '.codex/hooks.json', '.gemini/settings.json'];
      for (const file of [...files, '.claude/settings.json'])
        assert.match(await read(file), /wid/i);

      // The check needs the MCP entry of the agent. The metrics belong to the network data.
      await manager.setEnabled('claude', false);
      assert.deepEqual(parseJsonc(await read('.claude/settings.json')), { model: 'opus' });
      assert.equal((await settings.read()).claudeContentProtection, 'off');
      for (const file of files) assert.match(await read(file), /wid/i);

      assert.deepEqual(await manager.disconnect(), [{ agent: 'codex' }, { agent: 'gemini' }]);
      assert.equal(await read('.codex/config.toml'), config);
      assert.deepEqual(parseJsonc(await read('.codex/hooks.json')), JSON.parse(hooks));
      assert.deepEqual(parseJsonc(await read('.gemini/settings.json')), { theme: 'Mine' });
      assert.equal((await settings.read()).codexContentProtection, 'off');
    });
});

test('nothing stays of a file that held only what WID wrote', () =>
  temporaryHome(async ({ home, manager }) => {
    const agentFiles = async () =>
      (await readdir(home, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile() && basename(entry.parentPath) !== 'data')
        .map(({ name }) => name);
    for (const id of agentIds) {
      await manager.setEnabled(id, true);
      assert.notDeepEqual(await agentFiles(), []);
      await manager.setEnabled(id, false);
      assert.deepEqual(await agentFiles(), []);
    }
    for (const id of agentIds) await manager.setEnabled(id, true);
    await installMcpPromptHook('codex', home);
    await installPromptProtectionHook('claude', 'wid', home);
    const agents = agentIds.map((id) => ({ id, detected: true }));
    await configureAgentTelemetry({ agents, port: 4318, localOwnerKey: 'key', home });
    assert.equal((await manager.disconnect()).length, agentIds.length);
    assert.deepEqual(await agentFiles(), []);
  }));

test('a switch of the person during a pass stays', () =>
  temporaryHome(async ({ settings, manager, write }) => {
    await write('.codex/sessions/one.jsonl');
    const pass = manager.connectInstalled();
    await manager.setEnabled('codex', false);
    assert.deepEqual(await pass, []);
    assert.equal((await settings.read()).agents.codex, false);
    await manager.setEnabled('codex', true);
    const refresh = manager.refresh();
    await manager.setEnabled('codex', false);
    assert.deepEqual(await refresh, []);
    assert.equal((await settings.read()).agents.codex, false);
  }));

test('text in another encoding is refused and stays as it is', () =>
  temporaryHome(async ({ home, manager, write }) => {
    await write('.claude/projects/one/two.jsonl');
    const rules = join(home, '.claude', 'CLAUDE.md');
    for (const content of [
      Buffer.from('# Regras\nAten\u00e7\u00e3o\n', 'latin1'),
      Buffer.from('\ufeff# Mine\n', 'utf16le'),
      Buffer.from('# Mine\n', 'utf16le'),
    ]) {
      await writeFile(rules, content);
      await assert.rejects(manager.setEnabled('claude', true), {
        message: 'CLAUDE.md is not UTF-8 text, so WID does not change it.',
      });
      assert.deepEqual(await readFile(rules), content);
      await missing(join(home, '.claude.json'));
      // It holds nothing of WID, so it cannot keep the agent on.
      await manager.setEnabled('claude', false);
      assert.deepEqual(await readFile(rules), content);
    }
    await writeFile(rules, Buffer.from('<!-- wid:begin -->', 'utf16le'));
    await assert.rejects(manager.setEnabled('claude', false), /not UTF-8/);

    // Windows PowerShell begins UTF-8 files with a mark.
    await writeFile(rules, '\ufeff# Aten\u00e7\u00e3o\n');
    const config = await write('.claude.json', '\ufeff{"starts":1}');
    await write('.claude/settings.json', '\n');
    await manager.setEnabled('claude', true);
    await installPromptProtectionHook('claude', 'wid', home);
    const [mark, ...text] = await readFile(config, 'utf8');
    assert.equal(mark, '\ufeff');
    assert.deepEqual(Object.keys(JSON.parse(text.join('')).mcpServers), ['wid']);
    await manager.setEnabled('claude', false);
    assert.equal(await readFile(rules, 'utf8'), '\ufeff# Aten\u00e7\u00e3o\n');
    assert.doesNotMatch(await readFile(config, 'utf8'), /wid/i);
    for (const file of [rules, config]) await writeFile(file, '\ufeff');
    await manager.setEnabled('claude', true);
    await manager.setEnabled('claude', false);
    for (const file of [rules, config]) await missing(file);
  }));

test('a failed change comes back, except what the agent wrote in the meantime', () =>
  temporaryHome(async ({ write, read }) => {
    const [first, second, third] = await Promise.all(
      ['one', 'two', 'three'].map((name) => write(name, 'before')),
    );
    await assert.rejects(
      changeAgentFiles([
        { path: first, before: 'before', after: 'after' },
        { path: second, before: 'before', after: 'after' },
        {
          path: third,
          get before() {
            writeFileSync(second, 'saved by the agent');
            return 'other';
          },
          after: 'after',
        },
      ]),
      { message: 'three changed in the meantime. Try again.' },
    );
    assert.deepEqual(await Promise.all(['one', 'two', 'three'].map(read)), [
      'before',
      'saved by the agent',
      'before',
    ]);
  }));

test('an edit starts again when the agent saves its file at the same moment', () =>
  temporaryHome(async ({ write, read }) => {
    const path = await write('settings', '0');
    let saves = 0;
    const edit = (text: string) => {
      if (saves < 2) writeFileSync(path, `${++saves}`);
      return `${text} and WID`;
    };
    assert.equal(await editAgentFiles([{ path, edit }]), true);
    assert.equal(await read('settings'), '2 and WID');
    assert.equal(await editAgentFiles([{ path, edit: (text) => text }]), false);

    const always = (text: string) => {
      writeFileSync(path, `${++saves}`);
      return `${text} and WID`;
    };
    await assert.rejects(editAgentFiles([{ path, edit: always }]), /changed in the meantime/);
    assert.equal(await read('settings'), `${saves}`);
  }));

test(
  'a file that the agent saves while WID waits for it stays as the agent saved it',
  { skip: process.platform !== 'win32' },
  () =>
    temporaryHome(async ({ write, read }) => {
      const [source, target] = [await write('new', 'WID'), await write('settings', 'before')];
      // WID cannot replace a read-only file. The agent opened it earlier, so it can still save.
      const agent = await open(target, 'r+');
      await chmod(target, 0o444);
      const check = async () => {
        if ((await read('settings')) !== 'before') throw new Error('changed');
      };
      const replaced = assert.rejects(replaceFile(source, target, check), /changed/);
      await delay(10);
      await agent.writeFile('saved by the agent');
      await agent.close();
      await chmod(target, 0o666);
      await replaced;
      assert.equal(await read('settings'), 'saved by the agent');
    }),
);

test(
  'a read-only file keeps its agent as it was, and the removal still cleans the others',
  { skip: process.platform !== 'win32' },
  () =>
    temporaryHome(async ({ home, settings, manager, write, read }) => {
      await write('.claude/projects/one/two.jsonl');
      await write('.claude.json', '{"starts":1}');
      const rules = await write('.claude/CLAUDE.md', '# Mine\n');
      const problem =
        /^WID could not change CLAUDE\.md \(E[A-Z]+\)\. Check whether it is read-only\.$/;
      await chmod(rules, 0o444);
      const [failure] = await manager.connectInstalled();
      assert.match(failure.problem!, problem);
      assert.equal(await read('.claude.json'), '{"starts":1}');

      // WID tries again every minute, so the other files must not be written and put back.
      await chmod(rules, 0o666);
      await chmod(join(home, '.claude.json'), 0o444);
      const { ino } = await stat(rules, { bigint: true });
      await assert.rejects(manager.setEnabled('claude', true), /\.claude\.json \(E[A-Z]+\)/);
      assert.equal((await stat(rules, { bigint: true })).ino, ino);
      await chmod(join(home, '.claude.json'), 0o666);
      await manager.setEnabled('claude', true);
      await manager.setEnabled('cursor', true);
      await chmod(rules, 0o444);
      const [claude, cursor] = await manager.disconnect();
      assert.equal(claude.agent, 'claude');
      assert.match(claude.problem!, problem);
      assert.deepEqual(cursor, { agent: 'cursor' });
      assert.deepEqual(parseJsonc(await read('.claude.json')), { starts: 1 });
      await missing(join(home, '.cursor', 'mcp.json'));
      assert.equal((await settings.read()).agents.cursor, false);
      await chmod(rules, 0o666);
    }),
);

test('a file that agents share through a link stays shared', () =>
  temporaryHome(async ({ home, manager, write, read }) => {
    const shared = await write('rules.md', '# Shared\n');
    await mkdir(join(home, '.codex'));
    await mkdir(join(home, '.claude'));
    await link(shared, join(home, '.codex', 'AGENTS.md'));
    await link(shared, join(home, '.claude', 'CLAUDE.md'));
    await manager.setEnabled('codex', true);
    await manager.setEnabled('claude', true);
    const text = await read('rules.md');
    assert.equal(text.split('<!-- wid:begin -->').length, 2);
    assert.equal(await read('.codex/AGENTS.md'), text);
    await manager.setEnabled('codex', false);
    assert.equal(await read('.claude/CLAUDE.md'), text);
    await manager.setEnabled('claude', false);
    assert.equal((await stat(shared)).nlink, 3);
    assert.equal(await read('.claude/CLAUDE.md'), '# Shared\n');

    await writeFile(shared, '');
    await manager.setEnabled('codex', true);
    await manager.setEnabled('codex', false);
    assert.equal((await stat(shared)).nlink, 3);
    assert.equal(await read('rules.md'), '');
  }));

test('rules below a block without its end belong to the person', () =>
  temporaryHome(async ({ manager, write, read }) => {
    const mine = '# Mine\n\n<!-- wid:begin -->\n## WID\nShorter.\n\n# Also mine\nKeep this.\n';
    await write('.claude/CLAUDE.md', mine);
    await manager.setEnabled('claude', true);
    const enabled = await read('.claude/CLAUDE.md');
    assert.ok(enabled.startsWith(mine));
    await manager.refresh();
    assert.equal(await read('.claude/CLAUDE.md'), enabled);
    await manager.setEnabled('claude', false);
    assert.equal(await read('.claude/CLAUDE.md'), mine);
  }));

test('an entry for another data folder is another installation, until the program is removed', () =>
  temporaryHome(async ({ home, settings, manager, read }) => {
    const other = new AgentManager(
      new SettingsStore(join(home, 'other')),
      '/wid/cli.js',
      home,
      '/node',
    );
    await other.setEnabled('codex', true);
    const [config, rules] = [await read('.codex/config.toml'), await read('.codex/AGENTS.md')];
    await assert.rejects(manager.setEnabled('codex', true), /another installation/);
    assert.deepEqual(await manager.disconnect(), []);
    assert.equal(await read('.codex/config.toml'), config);
    assert.equal(await read('.codex/AGENTS.md'), rules);

    const { WID_DATA_DIR: configured } = process.env;
    process.env.WID_DATA_DIR = settings.directory;
    try {
      assert.deepEqual(await manager.disconnect(), [{ agent: 'codex' }]);
    } finally {
      if (configured === undefined) delete process.env.WID_DATA_DIR;
      else process.env.WID_DATA_DIR = configured;
    }
    await missing(join(home, '.codex', 'config.toml'));
    await missing(join(home, '.codex', 'AGENTS.md'));
  }));

test('an entry can name its data folder in three ways, and stays as the person wrote it', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    const start = ['/wid/cli.js', 'mcp', '--agent'];
    const mine = join(home, 'mine');
    await write('.claude/projects/one/two.jsonl');
    for (const [args, env, own] of [
      [[`--data-dir=${mine}`], undefined, false],
      [[], { WID_DATA_DIR: mine }, false],
      [[], { WID_DATA_DIR: settings.directory }, true],
      [['--data-dir', settings.directory], { WID_DATA_DIR: mine }, true],
      [['--data-dir', settings.directory, `--data-dir=${mine}`], undefined, false],
    ] as const) {
      const entry = { command: '/node', args: [...start, 'claude', ...args], env };
      const config = JSON.stringify({ mcpServers: { wid: entry } });
      await write('.claude.json', config);
      const turnedOn = manager.setEnabled('claude', true);
      if (own) await turnedOn;
      else {
        await assert.rejects(turnedOn, /another installation/);
        assert.equal(await read('.claude.json'), config);
      }
    }
    await write(
      '.config/opencode/opencode.json',
      JSON.stringify({
        mcp: {
          wid: { command: ['/node', ...start, 'opencode'], environment: { WID_DATA_DIR: mine } },
        },
      }),
    );
    await assert.rejects(manager.setEnabled('opencode', true), /another installation/);
  }));

test('the checks before each prompt follow WID to another folder', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    const mine = { hooks: [{ type: 'command', command: 'mine' }] };
    const files = { codex: '.codex/hooks.json', claude: '.claude/settings.json' };
    const oldProgram = await write("it's old/cli.js");
    const old = new AgentManager(settings, oldProgram, home, '/old/node');
    const check = (agent: keyof typeof files, node: string, program: string) =>
      promptProtectionHookCommand(agent, node, program, settings.directory);
    const commands = async (agent: keyof typeof files, event: string) =>
      (JSON.parse(await read(files[agent])).hooks[event] ?? []).flatMap(
        ({ hooks }: { hooks: { command: string }[] }) => hooks.map(({ command }) => command),
      );
    for (const agent of ['codex', 'claude'] as const) {
      await write(files[agent], JSON.stringify({ hooks: { UserPromptSubmit: [mine] } }));
      await old.setEnabled(agent, true);
      await installPromptProtectionHook(agent, check(agent, '/old/node', oldProgram), home);
    }
    await old.installClaudeHook(true);
    const before = await read(files.claude);

    // Both programs exist for a while, for example during a change from npm to the installer.
    assert.equal((await manager.refresh()).filter(({ problem }) => problem).length, 2);
    assert.equal(await read(files.claude), before);
    await rm(join(home, '.codex', 'config.toml'));
    await manager.setEnabled('codex', true);
    assert.deepEqual(await commands('codex', 'UserPromptSubmit'), [
      'mine',
      check('codex', '/old/node', oldProgram),
    ]);
    await rm(oldProgram);
    assert.deepEqual(await manager.refresh(true), [{ agent: 'claude' }]);
    await manager.refresh();
    assert.deepEqual(await manager.refresh(true), []);
    for (const agent of ['codex', 'claude'] as const)
      assert.deepEqual(await commands(agent, 'UserPromptSubmit'), [
        'mine',
        check(agent, '/node', '/wid/cli.js'),
      ]);
    assert.deepEqual(await commands('claude', 'SessionStart'), [
      '"/node" "/wid/cli.js" hook claude',
    ]);

    // The removal also finds a reminder that no start brought up to date.
    await manager.setEnabled('claude', false);
    await write(files.claude, before);
    await manager.setEnabled('claude', false);
    assert.deepEqual(JSON.parse(await read(files.claude)), { hooks: { UserPromptSubmit: [mine] } });
    await write(files.claude, before);

    // The Windows service checks and reminds through MCP. The hooks of the person stay.
    const service = JSON.parse(renewHooks('claude', await read(files.claude), () => true));
    assert.deepEqual(Object.keys(service.hooks), ['UserPromptSubmit']);
    assert.deepEqual(service.hooks.UserPromptSubmit[0], mine);
    assert.equal(service.hooks.UserPromptSubmit[1].hooks[0].type, 'mcp_tool');
    const other = await read(files.claude);
    assert.equal(
      renewHooks('claude', other, () => false),
      other,
    );

    // A check for another journal is another installation, even after its program is gone.
    const foreign = promptProtectionHookCommand('codex', '/node', '/gone/cli.js', join(home, 'b'));
    await rm(join(home, files.codex));
    await installPromptProtectionHook('codex', foreign, home);
    await manager.setEnabled('codex', true);
    assert.deepEqual(await commands('codex', 'UserPromptSubmit'), [foreign]);
  }));

test('a conversation from an earlier version uses the settings of a later one', () =>
  temporaryHome(async ({ settings, write }) => {
    const later = {
      port: 4400,
      claudeContentProtection: 'block-critical',
      agents: { codex: true, later: { mode: 'new' } },
      switchedAgents: ['later'],
      timezone: 'Mars/Olympus_Mons',
    };
    await write('data/settings.json', JSON.stringify(later));
    await assert.rejects(settings.read());
    assert.equal(await settings.readPort(), 4400);
    assert.deepEqual(await settings.readForPromptCheck(), {
      port: 4400,
      codexContentProtection: 'off',
      claudeContentProtection: 'block-critical',
    });
    // A mode that this version does not know must not turn the check off without a word.
    await write('data/settings.json', JSON.stringify({ claudeContentProtection: 'later' }));
    await assert.rejects(settings.readForPromptCheck());
  }));

test('damaged settings are kept aside, and WID can still start and leave the agents', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    await write('.claude/projects/one/two.jsonl');
    assert.equal(await settings.replaceDamaged(), undefined);
    for (const damage of [
      '\0'.repeat(300),
      '{"port": 43',
      '{"port":1}',
      '{"agents":{"codex":7}}',
    ]) {
      await manager.setEnabled('claude', true);
      await write('data/settings.json', damage);
      await assert.rejects(settings.read());
      assert.equal(await settings.readPort(), 4318);
      const damagedFile = await settings.replaceDamaged();
      assert.equal(await read(join('data', damagedFile!)), damage);
      assert.equal((await settings.read()).damagedFile, damagedFile);
      assert.deepEqual(await manager.disconnect(), [{ agent: 'claude' }]);
      await missing(join(home, '.claude.json'));
    }
  }));

test('the removal also works without the settings of WID and with both OpenCode files', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    const file = '.config/opencode/opencode.json';
    for (const agent of ['opencode', 'copilot', 'cursor'] as const)
      await manager.setEnabled(agent, true);
    await write(`${file}c`, '{\n  // Mine\n  "model": "one/two",\n}\n');
    await assert.rejects(manager.setEnabled('opencode', true), /both opencode/);
    await manager.setEnabled('opencode', false);
    await missing(join(home, file));
    await missing(join(home, '.config', 'opencode', 'wid.md'));

    await rm(join(settings.directory, 'settings.json'));
    assert.deepEqual(await manager.disconnect(), [{ agent: 'cursor' }, { agent: 'copilot' }]);
    for (const name of [
      'cursor/mcp.json',
      'copilot/mcp-config.json',
      'copilot/copilot-instructions.md',
    ])
      await missing(join(home, `.${name}`));
    assert.deepEqual(await manager.disconnect(), []);
  }));

test('only an installed program is connected by itself', () => {
  const root = process.platform === 'win32' ? 'C:\\Users\\one' : '/home/one';
  const program = (...path: string[]) => join(root, ...path, 'dist', 'server', 'cli.js');
  assert.ok(isInstalledProgram(program('npm', 'node_modules', 'widpad')));
  assert.ok(isInstalledProgram(program('npm', 'node_modules', '@natharuc', 'wid')));
  for (const path of [
    program('wid'),
    program('node_modules', 'widpad', 'nested', 'copy'),
    program('npm-cache', '_npx', 'a1b2', 'node_modules', 'widpad'),
    program('.cache', 'pnpm', 'dlx-12', 'node_modules', 'widpad'),
    join(root, 'wid', 'node_modules', '.wid-stdio-test-1', 'cli.js'),
    join(root, 'wid', 'src', 'cli.js'),
  ])
    assert.ok(!isInstalledProgram(path), path);
});

test('an invalid file without anything of WID does not keep an agent on', () =>
  temporaryHome(async ({ home, settings, manager, write, read }) => {
    await write('.cursor/mcp.json', '{ "mcpServers": ');
    await manager.setEnabled('cursor', false);
    assert.equal(await read('.cursor/mcp.json'), '{ "mcpServers": ');
    assert.ok((await settings.read()).switchedAgents.includes('cursor'));

    // The check before each prompt does not depend on what the other events hold.
    await write('.claude/settings.json', '{"hooks":{"SessionStart":["mine"]}}');
    await installPromptProtectionHook('claude', 'wid', home);
    assert.match(await read('.claude/settings.json'), /with WID/);
    await manager.setEnabled('claude', false);
    assert.deepEqual(parseJsonc(await read('.claude/settings.json')), {
      hooks: { SessionStart: ['mine'] },
    });
  }));
