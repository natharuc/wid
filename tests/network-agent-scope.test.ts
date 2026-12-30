import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestAgentApplications } from '../src/domain/network-agent-scope.js';

test('known native process aliases follow detected or enabled agents without adding shared hosts', () => {
  const entries = [
    { id: 'opencode', detected: true, enabled: true },
    { id: 'gemini', detected: true, enabled: true },
    { id: 'codex', detected: false, enabled: true },
    { id: 'copilot', detected: true, enabled: true },
    { id: 'cursor', detected: false, enabled: false },
    { id: 'claude', detected: true, enabled: false },
    { id: 'custom', detected: true, enabled: true },
  ];
  const expected = ['claude', 'codex', 'gemini-cli', 'github-copilot', 'opencode', 'opencode-cli'];
  assert.deepEqual(suggestAgentApplications(entries), expected);
  assert.deepEqual(suggestAgentApplications([...entries].reverse()), expected);
});

test('exact detected executable names can supplement agent visibility without broadening the scope to browsers or generic runtimes', () => {
  const executableNames = [
    'ChatGPT.exe',
    ' GEMINI.EXE ',
    ' Ollama App.exe ',
    'ollama app',
    'Replit.exe',
    'Codex.EXE',
    'codex.exe.exe',
    'node.exe',
    'powershell.exe',
    'cmd.exe',
    'msedge.exe',
    'Code.exe',
    'copilot.exe',
    'gemini-cli.exe',
    'github-copilot.exe',
    'cursor-helper.exe',
    'C:\\Programs\\opencode.exe',
  ];
  assert.deepEqual(
    suggestAgentApplications([{ id: 'codex', detected: true, enabled: true }], executableNames),
    ['chatgpt', 'codex', 'gemini', 'ollama app', 'replit'],
  );
});

test('a host with no recognized evidence has no automatic collection scope', () => {
  assert.deepEqual(suggestAgentApplications([]), []);
  assert.deepEqual(suggestAgentApplications([], ['Code', 'Copilot', 'gemini.cmd']), []);
});
