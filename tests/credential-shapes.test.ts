import { test } from 'node:test';
import assert from 'node:assert/strict';
import { credentialShapes } from '../src/domain/credential-shapes.js';
import {
  checkSelectedText,
  credentialMatches,
  detectCredentials,
  mayContainSensitive,
} from '../src/domain/local-protection.js';

// Values are assembled at run time so the repository never contains a string shaped like a secret.
const alphabet = 'aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW0xYz';
const fill = (length: number, characters = alphabet) =>
  Array.from({ length }, (_, index) => characters[(index * 7 + 3) % characters.length]).join('');
const lower = 'a1b2c3d4e5f60718';
const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ234567';

const samples: Record<string, string[]> = {
  'anthropic-key-v1': [`sk-${'ant'}-api03-${fill(93)}AA`],
  'openai-key-v1': [
    `sk-${'proj'}-${fill(120)}`,
    `sk-${fill(20)}${'T3Blbk'}FJ${fill(20)}`,
    `sk-${'svcacct'}-${fill(60)}`,
  ],
  'ai-provider-key-v1': [
    `sk-${'or'}-v1-${fill(64, lower)}`,
    `${'gsk'}_${fill(52)}`,
    `${'hf'}_${fill(34, 'aBcDeFgHiJkLmNoP')}`,
  ],
  'aws-access-key-v1': [`${'AKIA'}${fill(16, upper)}`],
  'azure-storage-key-v1': [
    `DefaultEndpointsProtocol=https;AccountName=demo;${'AccountKey'}=${fill(86)}==;`,
  ],
  'azure-shared-signature-v1': [
    `https://demo.blob.core.windows.net/a?sv=2024-01-01&${'sig'}=${fill(43)}%3D`,
  ],
  'azure-client-secret-v1': [`abc8${'Q'}~${fill(34)}`],
  'azure-devops-token-v1': [`${fill(76)}${'AZ'}DO${fill(4)}`],
  'connection-string-password-v1': [
    `Server=db.internal;Database=app;User Id=sa;${'Password'}=${fill(14)};Encrypt=true`,
  ],
  'url-password-v1': [`https://deploy:${fill(18)}@git.internal/repo.git`],
  'slack-token-v1': [
    `${'xoxb'}-${fill(40, '0123456789')}-${fill(24)}`,
    `https://hooks.${'slack'}.com/services/${fill(9, upper)}/${fill(11, upper)}/${fill(24)}`,
  ],
  'discord-token-v1': [`M${fill(23)}.${fill(6)}.${fill(30)}`],
  'telegram-token-v1': [`${fill(9, '123456789')}:${'AA'}${fill(33)}`],
  'payment-provider-key-v1': [`${'sk'}_live_${fill(40)}`, `${'whsec'}_${fill(40)}`],
  'gitlab-token-v1': [`${'glpat'}-${fill(20)}`],
  'package-registry-token-v1': [`${'npm'}_${fill(36)}`],
  'google-oauth-secret-v1': [`${'GOCSPX'}-${fill(28)}`],
  'platform-token-v1': [
    `${'dop'}_v1_${fill(64, lower)}`,
    `${'SG'}.${fill(22)}.${fill(43)}`,
    `${'sbp'}_${fill(40, lower)}`,
  ],
  'signed-token-v1': [`${'eyJ'}${fill(40)}.${'eyJ'}${fill(120)}.${fill(43)}`],
};

test('every provider rule recognizes its format inside ordinary text', () => {
  assert.deepEqual(Object.keys(samples).sort(), credentialShapes.map((s) => s.ruleId).sort());
  for (const { ruleId, label } of credentialShapes)
    for (const sample of samples[ruleId]) {
      const text = `the deploy failed with "${sample}" in the log`;
      const found = checkSelectedText(text).find((finding) => finding.ruleId === ruleId);
      assert.ok(found, `${ruleId} did not match`);
      assert.equal(found.count, 1, ruleId);
      const labels = detectCredentials(text);
      assert.ok(labels.includes(label), ruleId);
      assert.equal(labels.join().includes(sample), false);
    }
});

test('the quick test never hides a value that a rule would report', () => {
  const others = [
    `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----`,
    `postgres://app:${fill(12)}@db.internal/app`,
    `${'gh'}p_${fill(36)}`,
    `${'AI'}za${fill(35)}`,
    `Authorization: Bearer ${fill(40)}`,
    '529.982.247-25',
    '4111 1111 1111 1111',
  ];
  for (const sample of [...Object.values(samples).flat(), ...others]) {
    const line = JSON.stringify({ payload: { output: `x ${sample} y` } });
    assert.ok(credentialMatches(`x ${sample} y`).length > 0, sample.slice(0, 12));
    assert.equal(mayContainSensitive(line), true, sample.slice(0, 12));
  }
  assert.equal(mayContainSensitive('ordinary build output, 12 files changed'), false);
});

test('placeholders, identifiers and look-alikes are not reported as credentials', () => {
  const ordinary = [
    `sk-${'ant'}-api03-your-key-goes-here-example-placeholder-value`,
    `${'sk'}_test_${fill(40)}`,
    `${'AKIA'}IOSFODNN7EXAMPLE`,
    `https://deploy:\${TOKEN}@git.internal/repo.git`,
    `https://user:<password>@host/`,
    'Server=db;Database=app;User Id=sa;Password={0};',
    'Server=db;Database=app;User Id=sa;Password=$(DbPassword);',
    'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
    'commit 851bc97f3a0c4d1e9b2a7c6d5e4f3a2b1c0d9e8f',
    '9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
    'https://example.com/a?signature=short&sig=abc',
    'package-lock.json integrity sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    'the gsk_ prefix and the glpat- prefix are documented',
    'M.a.b and N.c.d',
  ];
  for (const text of ordinary) assert.deepEqual(detectCredentials(text), [], text);
});

test('credential rules stay fast on hostile and repetitive input', () => {
  const size = 64 * 1024;
  const hostile = [
    'Server=a;'.repeat(size / 9),
    'server ='.repeat(size / 8),
    `${'eyJ'}${'a'.repeat(1900)}.`.repeat(size / 1904),
    'https://a:'.repeat(size / 10),
    'sk-'.repeat(size / 3),
    'A'.repeat(size),
    '-_'.repeat(size / 2),
    '=;=;'.repeat(size / 4),
    'password='.repeat(size / 9),
    'host=;pwd ='.repeat(size / 11),
  ];
  for (const text of hostile) {
    const started = performance.now();
    detectCredentials(text);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `${text.slice(0, 12)} took ${Math.round(elapsed)} ms`);
  }
});
