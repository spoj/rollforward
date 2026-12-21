import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isDataLikeKey,
  isSensitiveContainerKey,
  isSensitiveKey,
  isSensitiveValue,
  isTokenShaped,
  redactAuditTarget,
  sanitizeUrl,
  scrubFreeTextSecrets,
  scrubText,
} from '../src/shared/redact.ts';

test('the JWT pattern finishes on 64 KB of repeated _eyJ in linear time, and still redacts real JWTs', () => {
  const t0 = performance.now();
  scrubText('_eyJ'.repeat(16 * 1024));
  assert.ok(performance.now() - t0 < 100, `took ${performance.now() - t0} ms`);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  for (const text of [`Authorization: Bearer ${jwt}`, `id_token=${jwt}`, `see ${jwt} here`, `"${jwt}"`]) {
    const out = scrubText(text).text;
    assert.ok(!out.includes(jwt.split('.')[2]), out);
  }
});

test('scrubs standalone RF personal tokens even in adjacent prose', () => {
  const personal = 'rft_' + 'a_-0'.repeat(8);
  for (const s of [`use ${personal} only in the sandbox`, `copy<${personal}>`, `word${personal}word`]) {
    assert.ok(isSensitiveValue(s));
    assert.ok(!scrubFreeTextSecrets(s).includes(personal));
    assert.match(scrubFreeTextSecrets(s), /\[REDACTED\]/);
  }
  assert.equal(scrubFreeTextSecrets('An rft_ label is not a token'), 'An rft_ label is not a token');
});

test('consolidated redaction preserves identifiers, catches generic digest/token/cookie/API keys/PEM/Bearer, OData u!, and nested URLs', () => {
  for (const ok of ['CustomerBillingAddress', 'FinancialManagementReport', 'AuthorizationNumber', 'PrimaryKey', 'OrderCode', 'jasserver']) {
    assert.equal(isSensitiveKey(ok), false, `${ok} is not sensitive`);
  }
  assert.equal(isDataLikeKey('CustomerBillingAddress'), false);
  assert.equal(isDataLikeKey('FinancialManagementReport'), false);

  for (const bad of ['FormDigestValue', 'X-RequestDigest', 'jas_token', 'password', 'cookie', 'access_token', 'client_secret', 'code_verifier']) {
    assert.equal(isSensitiveKey(bad), true, `${bad} is sensitive`);
  }
  for (const container of ['tokens', 'secrets', 'credentials', 'cookies']) {
    assert.equal(isSensitiveContainerKey(container), true);
  }
  assert.equal(isSensitiveContainerKey('max_tokens'), false);

  const pem = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8=\n-----END PRIVATE KEY-----';
  for (const [label, input, secret] of [
    ['Bearer', 'Authorization: Bearer mySecretToken1234', 'mySecretToken1234'],
    ['AWS', 'aws=AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['GitHub', 'ghp_1234567890abcdefghij123456', 'ghp_1234567890abcdefghij123456'],
    ['OpenAI', 'sk-proj-secret1234567890abcdef', 'sk-proj-secret1234567890abcdef'],
    ['Google', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGt', 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGt'],
    ['PEM', pem, 'MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8='],
  ] as const) {
    assert.equal(scrubText(input).text.includes(secret), false, `${label} scrubbed`);
    assert.equal(isSensitiveValue(input), true, `${label} sensitive`);
  }

  assert.equal(isTokenShaped('1795854411021-rxoxzj4atlebmv9s1ho0'), true);
  assert.equal(isTokenShaped('550e8400-e29b-41d4-a716-446655440000'), false);

  const shareTok = 'u!' + Buffer.from('https://share.test/doc?sig=AbCdEfGhIjKlMnOpQrStUvWxYz').toString('base64url');
  assert.equal(redactAuditTarget(`/v1.0/shares/${shareTok}/driveItem?page=2`), '/v1.0/shares/[REDACTED:seg]/driveItem?page=2');
  assert.equal(redactAuditTarget('https://alice:SuperPass@bad host/reset/aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW?next=https%3A%2F%2Fa.test%2F%3Fclient_secret%3Dxyz&page=1#frag'), 'https://bad host/reset/[REDACTED:seg]?next=[REDACTED]&page=1');
  assert.equal(sanitizeUrl('https://alice:SuperPass@bad host/reset/4f9a1c7b2e8d6035a1b9c4e7f2083d5a?page=1&verification_code=1234#frag').url, 'https://bad host/reset/[REDACTED:seg]?page=<num>&verification_code=[REDACTED]');
});

test('redacts JSESSIONID, __REQUESTDIGEST, matrix jsessionid, delimiter-prefixed JWTs in O(N), u! outside paths, and Bearer with ~', () => {
  assert.equal(isSensitiveKey('JSESSIONID'), true);
  assert.equal(isSensitiveKey('JsessionId'), true);
  assert.equal(isSensitiveKey('__REQUESTDIGEST'), true);
  assert.equal(redactAuditTarget('/app/login;jsessionid=SESS1234?JSESSIONID=SESS5678&__REQUESTDIGEST=DIG999'), '/app/login;jsessionid=[REDACTED]?JSESSIONID=[REDACTED]&__REQUESTDIGEST=[REDACTED]');
  assert.equal(redactAuditTarget('/app/login%3Bjsessionid%3DSESS1234'), '/app/login%3Bjsessionid=[REDACTED]');
  assert.equal(redactAuditTarget('/app/login%3BJsessionId=SESS1234'), '/app/login%3BJsessionId=[REDACTED]');
  assert.equal(sanitizeUrl('https://portal.test/app/login;jsessionid=SESS1234').path, '/app/login;jsessionid=[REDACTED]');
  assert.equal(sanitizeUrl('https://portal.test/docs/a%3Bb').path, '/docs/a%3Bb');
  assert.equal(sanitizeUrl('https://portal.test/docs/a;b').path, '/docs/a;b');

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  assert.equal(redactAuditTarget(`/files/report-${jwt}`).includes('dozjgNry'), false);
  assert.equal(redactAuditTarget(`/files/report_${jwt}`).includes('dozjgNry'), false);
  assert.equal(scrubText(`prefix-${jwt} prefix_${jwt}`).text.includes('dozjgNry'), false);
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const wsJwt = `${hdr}.${Buffer.from(JSON.stringify({ sub: 'example' }, null, 2)).toString('base64url')}.SigPartExample12345`;
  const shortJwt = `${hdr}.${Buffer.from(JSON.stringify({ i: 1 })).toString('base64url')}.SigPartExample12345`;
  assert.equal(scrubText(wsJwt).text, '[REDACTED]');
  assert.equal(scrubText(shortJwt).text, '[REDACTED]');
  const t0 = performance.now();
  scrubText('.eyJ'.repeat(16 * 1024));
  assert.ok(performance.now() - t0 < 100);

  const prose = scrubFreeTextSecrets('Use password=demo peach pie\nCookie: JSESSIONID=DemoOnly42\n__REQUESTDIGEST=Dig42\nUpgrade to Basic plan');
  assert.equal(prose.includes('peach'), false);
  assert.equal(prose.includes('DemoOnly42'), false);
  assert.equal(prose.includes('Dig42'), false);
  assert.ok(prose.includes('Basic plan'), 'ordinary Basic prose preserved');
  assert.equal(scrubText('Basic dXNlcjpwYXNz').text, '[REDACTED]');

  const qJson = encodeURIComponent(JSON.stringify({ password: 'QueryJsonPw42', keep: 1 }));
  assert.equal(redactAuditTarget(`/api?context=${qJson}`).includes('QueryJsonPw42'), false);

  const shareTok = 'u!' + Buffer.from('https://share.test/doc?sig=AbCdEfGhIjKlMnOpQrStUvWxYz').toString('base64url');
  assert.equal(redactAuditTarget(`/api/open?ref=${shareTok}`).includes(shareTok), false);
  assert.equal(scrubText(`link ${shareTok}`).text.includes(shareTok), false);

  assert.equal(scrubText('Authorization: Bearer abc~syntheticExample').text.includes('syntheticExample'), false);
  assert.equal(scrubText('Authorization: Bearer tok').text.includes('tok'), false);
});
