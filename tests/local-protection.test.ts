import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSelectedText } from '../src/domain/local-protection.js';
import { AI_APP_CATALOG_VERSION, classifyApplication } from '../src/domain/ai-app-catalog.js';

test('a voluntary check returns counts and fixed detector metadata without sensitive input', () => {
  const privateKeyHeader = '-----BEGIN OPENSSH PRIVATE KEY-----';
  const fakeToken = `ghp_${'TestOnly123A'.repeat(3)}`;
  const fakeUrl = 'postgres://fixture:example-password@db.example.test/work';
  const email = 'fictional-person@example.test';
  const phone = '+55 (99) 90000-0000';
  const input = [privateKeyHeader, fakeToken, fakeToken, fakeUrl, email, phone].join('\n');
  const findings = checkSelectedText(input);

  assert.deepEqual(findings, [
    { category: 'private_key', ruleId: 'private-key-header-v1', confidence: 'high', count: 1 },
    { category: 'credential', ruleId: 'database-url-password-v1', confidence: 'high', count: 1 },
    { category: 'credential', ruleId: 'github-token-shape-v1', confidence: 'high', count: 2 },
    { category: 'email', ruleId: 'email-shape-v1', confidence: 'medium', count: 1 },
    { category: 'phone', ruleId: 'br-phone-format-v1', confidence: 'medium', count: 1 },
  ]);
});

test('CPF, numeric and alphanumeric CNPJ, and card rules require valid check digits', () => {
  const input = [
    '111.444.777-35, 111.444.777-36, 000.000.000-00, CPF: 11144477735',
    '11.222.333/0001-81, 11.222.333/0001-80, 12.ABC.345/01DE-35, CNPJ: 12abc34501de35',
    '4242 4242 4242 4242, 4242424242424243, 0000000000000000',
  ].join('\n');

  assert.deepEqual(checkSelectedText(input), [
    { category: 'cpf', ruleId: 'br-cpf-checksum-v1', confidence: 'high', count: 2 },
    { category: 'cnpj', ruleId: 'br-cnpj-checksum-v1', confidence: 'high', count: 3 },
    { category: 'payment_card', ruleId: 'payment-card-luhn-v1', confidence: 'medium', count: 1 },
  ]);
});

test('ordinary text, public keys and username-only database URLs do not match', () => {
  assert.deepEqual(
    checkSelectedText(
      'See ghp_placeholder, -----BEGIN PUBLIC KEY-----, and postgres://fixture@localhost/database.',
    ),
    [],
  );
});

test('AI classification uses exact process aliases and reports the evidence rule version', () => {
  assert.deepEqual(classifyApplication('  OLLAMA APP.EXE '), {
    service: 'Ollama',
    reason: `Exact process name match in the AI app catalog (v${AI_APP_CATALOG_VERSION}).`,
    ruleId: 'ollama',
    category: 'local-inference',
    confidence: 'low',
  });
  assert.equal(classifyApplication('llmster')?.service, 'LM Studio');
  assert.equal(classifyApplication('Codex.exe')?.service, 'Codex');
  assert.equal(classifyApplication('Replit.exe')?.service, 'Replit');
  assert.equal(classifyApplication('gemini-cli')?.service, 'Gemini');
  assert.equal(classifyApplication('github-copilot')?.service, 'GitHub Copilot');
  for (const application of [
    'msedge.exe',
    'node.exe',
    'electron.exe',
    'copilot.exe',
    'not-codex.exe',
    'cursor-helper',
    'C:\\unverified\\ChatGPT.exe',
    'constructor',
  ]) {
    assert.equal(classifyApplication(application), null, application);
  }
});
