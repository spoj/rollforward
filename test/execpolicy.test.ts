import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  buildBodyShape,
  buildFormBodyShape,
  isSensitiveKey,
  parseJsonSafe,
  sanitizeUrl,
  scrubText,
} from '../src/redact.ts';
import {
  buildApiRequestDescriptor,
  buildScrubbedBodyPreview,
  extractSemantic,
  extractSemanticWithBody,
  parseSemanticMethods,
} from '../src/extract.ts';
import {
  DEFAULT_DECIDE_MODEL,
  compactDecision,
  computeProjectionHash,
  getExecPolicyScopes,
  getExpressRuleEvaluator,
  loadExecPolicyConfig,
  normalizePathForHash,
  reloadExecPolicyConfig,
  resolveExecPolicyMode,
  setExpressRuleEvaluator,
  shouldObserveAllWrites,
  stage1,
} from '../src/execpolicy.ts';
import { DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD, createDecider, isSystemOneModel } from '../src/decide.ts';
import { initSystem, saveTree } from '../src/system.ts';
import { createInstance, instance, openStore, seriesDir } from '../src/store.ts';
import { jsonLines, messagesFile, readMessages, startMessageStore, storedMessage } from '../src/message-store.ts';
import { askWaitsOn, decidable, namedTo } from '../src/messages.ts';
import { saveSeriesSettings } from '../src/series.ts';
import { types as connectionTypes } from '../src/connections.ts';

test('shared redaction: preserves business identifiers, redacts credential keys (incl. NFKC), builds body/form shapes, and templates query values', () => {
  for (const ok of ['AuthorizationNumber', 'PrimaryKey', 'TrainingSession', 'PassFail', 'Secretary', 'PostalCode']) {
    assert.equal(isSensitiveKey(ok), false, `${ok} preserved`);
  }
  for (const bad of ['Authorization', 'apiKey', 'FormDigestValue', 'passcode', 'verificationCode', 'smsCode', 'authCode', 'userPass', 'userPin', 'sessionKey', 'signingKey', 'token', '\u212Aey', '\u212APassword']) {
    assert.equal(isSensitiveKey(bad), true, `${bad} redacted`);
  }

  const parsed = parseJsonSafe('{"amount": 1.10, "a": 1, "a": 2}');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dupKeys, true);

  assert.deepEqual(
    buildBodyShape({ 'jane@example.com': { total: 42 }, '550e8400-e29b-41d4-a716-446655440000': 'ok', items: [{ id: 1 }] }),
    { '<key>.total': 'number', '<key>': 'string', 'items[].id': 'number' },
  );
  assert.deepEqual(
    buildFormBodyShape('customer=Jane+Lee&page=2&flag=true&empty='),
    { customer: 'string', page: 'number', flag: 'boolean', empty: 'empty' },
  );

  const san = sanitizeUrl('https://portal.example.com/api/orders?customer=Jane%20Lee&verification_code=123456&page=2');
  assert.equal(san.url, 'https://portal.example.com/api/orders?customer=<str>&verification_code=[REDACTED]&page=<num>');
});

test('no-secret-in-output table: secrets and PII never appear in scrubbed text, sanitized URLs, safe projections, or scrubbed bodyPreview', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const mailBody = {
    message: {
      subject: 'Confidential payroll Q4',
      body: { content: 'Salary for Jane Doe is $250,000; token=sk-proj-secret1234567890abcdef' },
      toRecipients: [{ emailAddress: { address: 'cfo@acme.test' } }],
    },
  };
  const builtMail = buildApiRequestDescriptor({
    connection: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(mailBody)),
    bodyComplete: true,
  });
  assert.equal('bodyPreview' in builtMail.descriptor.safe, false, 'bodyPreview must NEVER be on SafeRequestProjection');
  assert.ok(builtMail.bodyPreview && builtMail.bodyPreview.includes('Confidential payroll Q4'));
  assert.ok(builtMail.bodyPreview!.includes('cfo@acme.test'), 'bodyPreview preserves non-secret recipients for Stage 2');
  assert.equal(builtMail.bodyPreview!.includes('sk-proj-secret1234567890abcdef'), false, 'bodyPreview must scrub embedded tokens');

  // SQL & cookie scrubbing: preserves non-secret SQL while scrubbing passwords, tokens, and cookies
  const builtSql = buildApiRequestDescriptor({
    connection: 'dbx', method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({
      warehouse_id: 'wh1',
      statement: "SELECT invoice_id, total FROM ap_invoices WHERE status = 'open'",
      password: 'db-password-secret-999',
      cookie: 'session=cookie-secret-999',
      cookies: { sid: 'cookie-nested-999' },
      headersText: 'Cookie: session=header-cookie-secret-999\r\nSet-Cookie: sid=set-cookie-secret-999',
    })),
    bodyComplete: true,
  });
  assert.equal('bodyPreview' in builtSql.descriptor.safe, false, 'bodyPreview must NEVER be on SafeRequestProjection');
  assert.ok(builtSql.bodyPreview?.includes("SELECT invoice_id, total FROM ap_invoices WHERE status = 'open'"), 'bodyPreview preserves non-secret SQL for Stage 2');
  assert.ok(builtSql.bodyPreview?.includes('wh1'));
  for (const leaked of ['db-password-secret-999', 'cookie-secret-999', 'cookie-nested-999', 'header-cookie-secret-999', 'set-cookie-secret-999']) {
    assert.equal(builtSql.bodyPreview!.includes(leaked), false, `bodyPreview must scrub ${leaked}`);
  }

  const cases: Array<{ name: string; secret: string; output: string }> = [
    { name: 'JWT in scrubText', secret: jwt, output: scrubText(`Authorization: Bearer ${jwt}`).text },
    { name: 'AWS key in scrubText', secret: 'AKIAIOSFODNN7EXAMPLE', output: scrubText('key=AKIAIOSFODNN7EXAMPLE').text },
    { name: 'OpenAI/OpenRouter sk- token', secret: 'sk-proj-secret1234567890abcdef', output: scrubText('token sk-proj-secret1234567890abcdef').text },
    { name: 'SAS sig query param', secret: 'AbCdEfGhIjKlMnOpQrStUvWxYz', output: scrubText('https://blob.core.windows.net/c/f?sig=AbCdEfGhIjKlMnOpQrStUvWxYz').text },
    { name: 'URL query credential value', secret: 'super-secret-otp-999', output: sanitizeUrl('https://portal.example.com/x?verification_code=super-secret-otp-999&sig=AbCdEfGhIjKlMnOpQrStUvWxYz').url },
    { name: 'SafeRequestProjection excludes body content and recipient email', secret: 'cfo@acme.test', output: JSON.stringify(builtMail.descriptor.safe) },
    { name: 'SafeRequestProjection excludes mail subject', secret: 'Confidential payroll Q4', output: JSON.stringify(builtMail.descriptor.safe) },
    { name: 'SafeRequestProjection excludes SQL statement text', secret: 'ap_invoices', output: JSON.stringify(builtSql.descriptor.safe) },
    {
      name: 'bodyPreview scrubs JSON credential keys, form values, XML tags, cookies, and embedded URLs',
      secret: 'top-secret-password-999',
      output: [
        buildScrubbedBodyPreview(Buffer.from(JSON.stringify({ password: 'top-secret-password-999', cookie: 'top-secret-password-999', next: 'https://u:top-secret-password-999@ex.test/?code=top-secret-password-999' })), 'application/json') ?? '',
        buildScrubbedBodyPreview(Buffer.from('apiKey=top-secret-password-999&cookie=top-secret-password-999&item=ok'), 'application/x-www-form-urlencoded') ?? '',
        buildScrubbedBodyPreview(Buffer.from('<auth><password>top-secret-password-999</password><cookie>top-secret-password-999</cookie><item>ok</item></auth>'), 'application/xml') ?? '',
        buildScrubbedBodyPreview(Buffer.from('Cookie: sid=top-secret-password-999\r\nSet-Cookie: tok=top-secret-password-999\r\nSELECT 1'), 'text/plain') ?? '',
      ].join('\n'),
    },
  ];
  const rawPreviewText = buildScrubbedBodyPreview(Buffer.from('Cookie: sid=cookie-tok-1\r\nSet-Cookie: s=cookie-tok-2\r\nSELECT id FROM invoices'), 'text/plain') ?? '';
  assert.ok(rawPreviewText.includes('SELECT id FROM invoices'), 'text/plain preview preserves non-secret SQL');
  assert.equal(rawPreviewText.includes('cookie-tok-1'), false);
  assert.equal(rawPreviewText.includes('cookie-tok-2'), false);
  for (const c of cases) {
    assert.equal(c.output.includes(c.secret), false, `secret must not leak in: ${c.name}`);
  }
});

test('pure transport Stage-1 kernel: 6 transport invariants + write_escalate with zero connector knowledge', () => {
  // Verify src/execpolicy.ts and src/shared/classify.ts contain zero connector/app knowledge
  const epSource = readFileSync(new URL('../src/execpolicy.ts', import.meta.url), 'utf8');
  const classifySource = readFileSync(new URL('../src/shared/classify.ts', import.meta.url), 'utf8');
  for (const forbidden of ['jderest', 'sharepoint', 'databricks', 'graphql', 'sendMail', '_vti_bin', '_api/', 'e1_ais', 'soap', 'odata', 'workbook', 'sql/statements']) {
    assert.equal(epSource.toLowerCase().includes(forbidden.toLowerCase()), false, `execpolicy.ts must not mention ${forbidden}`);
    assert.equal(classifySource.toLowerCase().includes(forbidden.toLowerCase()), false, `shared/classify.ts must not mention ${forbidden}`);
  }

  // 1. method_override_conflict -> deny
  const conflict = buildApiRequestDescriptor({
    connection: 'svc', method: 'POST',
    url: new URL('https://svc.rf.internal/AP/post'),
    headers: { 'x-http-method': 'POST', 'x-method-override': 'DELETE' },
    bodyComplete: true,
  }).descriptor.safe;
  assert.equal(stage1(conflict, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(conflict, { mode: 'enforce' }).ruleId, 'method_override_conflict');

  const invalidOv = buildApiRequestDescriptor({
    connection: 'svc', method: 'GET',
    url: new URL('https://svc.rf.internal/AP/get'),
    headers: { 'x-http-method-override': 'BAD VERB!' },
    bodyComplete: true,
  }).descriptor.safe;
  assert.equal(stage1(invalidOv).action, 'deny');
  assert.equal(stage1(invalidOv).ruleId, 'method_override_conflict');

  // 2. method_override_downgrade -> deny
  const downgrade = buildApiRequestDescriptor({
    connection: 'svc', method: 'POST',
    url: new URL('https://svc.rf.internal/AP/post'),
    headers: { 'x-http-method-override': 'GET' },
    bodyComplete: true,
  }).descriptor.safe;
  assert.equal(downgrade.isWrite, true);
  assert.equal(stage1(downgrade, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(downgrade, { mode: 'enforce' }).ruleId, 'method_override_downgrade');

  // 3. !isWrite -> allow_read
  const read = buildApiRequestDescriptor({
    connection: 'graph', method: 'GET',
    url: new URL('https://graph.microsoft.com/v1.0/me/messages'),
    headers: {}, bodyComplete: true,
  }).descriptor.safe;
  assert.equal(read.isWrite, false);
  assert.equal(stage1(read, { mode: 'enforce' }).action, 'allow');
  assert.equal(stage1(read, { mode: 'enforce' }).ruleId, 'allow_read');

  // 4. write_duplicate_json_keys -> deny (even on safe wire verb escalated via override)
  const overrideDup = buildApiRequestDescriptor({
    connection: 'svc', method: 'GET',
    url: new URL('https://svc.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'x-http-method-override': 'POST' },
    rawBody: Buffer.from('{"a":1,"a":2}'), bodyComplete: true,
  }).descriptor.safe;
  assert.equal(stage1(overrideDup, { mode: 'shadow' }).action, 'deny');
  assert.equal(stage1(overrideDup, { mode: 'shadow' }).ruleId, 'write_duplicate_json_keys');

  // 5. write_body_not_inspected -> deny when transport==='not-read' and declaredBytes !== 0 (including undefined)
  const notReadNonZero = buildApiRequestDescriptor({
    connection: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json', 'content-length': '200' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read',
  }).descriptor.safe;
  assert.equal(stage1(notReadNonZero, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(notReadNonZero, { mode: 'enforce' }).ruleId, 'write_body_not_inspected');

  const notReadChunked = buildApiRequestDescriptor({
    connection: 'svc', method: 'PUT',
    url: new URL('https://svc.rf.internal/AP/upload'),
    headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read', transportReasons: ['prefix-timeout'],
  }).descriptor.safe;
  assert.equal(stage1(notReadChunked, { mode: 'enforce' }).ruleId, 'write_body_not_inspected');

  // declaredBytes === 0 with transport === 'not-read' is NOT blocked by write_body_not_inspected -> write_escalate
  const notReadZero = buildApiRequestDescriptor({
    connection: 'svc', method: 'DELETE',
    url: new URL('https://svc.rf.internal/AP/item/1'),
    headers: { 'content-length': '0' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read',
  }).descriptor.safe;
  assert.equal(stage1(notReadZero, { mode: 'enforce' }).action, 'escalate');
  assert.equal(stage1(notReadZero, { mode: 'enforce' }).ruleId, 'write_escalate');

  // 6a. write_incomplete_body -> decode === 'error'
  const corruptGzip = buildApiRequestDescriptor({
    connection: 'svc', method: 'POST',
    url: new URL('https://svc.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    rawBody: Buffer.from('not-valid-gzip'), bodyComplete: true, transport: 'complete',
  }).descriptor.safe;
  assert.equal(corruptGzip.completeness.decode, 'error');
  assert.equal(stage1(corruptGzip, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(corruptGzip, { mode: 'enforce' }).ruleId, 'write_incomplete_body');

  const unknownEnc = buildApiRequestDescriptor({
    connection: 'svc', method: 'POST',
    url: new URL('https://svc.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip, br' },
    rawBody: Buffer.from('{"a":1}'), bodyComplete: true, transport: 'complete',
  }).descriptor.safe;
  assert.equal(unknownEnc.completeness.decode, 'error');
  assert.equal(stage1(unknownEnc, { mode: 'enforce' }).ruleId, 'write_incomplete_body');

  // 6b. write_incomplete_body -> truncated structured payloads (JSON, JSON-like octet-stream, whitespace prefix, form/xml/text MIME, or explicit 'structured-body' reason)
  for (const [label, ct, enc, raw] of [
    ['truncated application/json', 'application/json', undefined, Buffer.from('{"rows":[' + '{"a":1},'.repeat(200))],
    ['truncated text/plain json', 'text/plain', undefined, Buffer.from('{"extensions":{"persistedQuery":{"version":1}},' + 'x'.repeat(1024))],
    ['truncated octet-stream json prefix', 'application/octet-stream', undefined, Buffer.from('{"a":1,"pad":"' + 'x'.repeat(1024))],
    ['truncated octet-stream whitespace prefix', 'application/octet-stream', undefined, Buffer.from(' '.repeat(1024))],
    ['truncated text/plain BOM + whitespace', 'text/plain', undefined, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(' \t\r\n'.repeat(256))])],
    ['truncated application/x-www-form-urlencoded', 'application/x-www-form-urlencoded', undefined, Buffer.from('a=1&b=2&pad=' + 'x'.repeat(1024))],
    ['truncated application/xml', 'application/xml', undefined, Buffer.from('<root><item>' + 'x'.repeat(1024))],
    ['truncated vendor +xml', 'application/vnd.openxmlformats-officedocument.theme+xml', undefined, Buffer.from('<root><item>' + 'x'.repeat(1024))],
    ['truncated gzip stream', 'application/pdf', 'gzip', gzipSync(Buffer.from('%PDF-1.4\n' + 'x'.repeat(500))).subarray(0, 12)],
  ] as const) {
    const safe = buildApiRequestDescriptor({
      connection: 'svc', method: 'POST',
      url: new URL('https://svc.rf.internal/AP/upload'),
      headers: { 'content-type': ct, ...(enc && { 'content-encoding': enc }), 'content-length': '300000' },
      rawBody: raw, bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
    }).descriptor.safe;
    const dec = stage1(safe, { mode: 'enforce' });
    assert.equal(dec.action, 'deny', label);
    assert.equal(dec.ruleId, 'write_incomplete_body', label);
  }

  // Explicit 'structured-body' reason on truncated projection triggers write_incomplete_body
  const structuredReasonSafe = {
    ...notReadZero,
    declaredBytes: 300000,
    reqType: 'application/octet-stream',
    completeness: { transport: 'truncated' as const, decode: 'truncated' as const, extract: 'partial' as const, reasons: ['structured-body'] },
  };
  assert.equal(stage1(structuredReasonSafe, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(structuredReasonSafe, { mode: 'enforce' }).ruleId, 'write_incomplete_body');

  // 6c. Opaque binary and multipart truncated uploads (>64 KiB) MUST pass through to write_escalate!
  for (const [label, ct, raw] of [
    ['truncated >64 KiB PDF upload', 'application/pdf', Buffer.from('%PDF-1.4\n' + 'x'.repeat(70 * 1024))],
    ['truncated >64 KiB multipart upload', 'multipart/form-data; boundary=----b1', Buffer.from('------b1\r\nContent-Disposition: form-data; name="file"\r\n\r\n' + 'x'.repeat(70 * 1024))],
    ['truncated octet-stream binary', 'application/octet-stream', Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe])],
    ['truncated image/png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ] as const) {
    const safe = buildApiRequestDescriptor({
      connection: 'svc', method: 'PUT',
      url: new URL('https://svc.rf.internal/AP/file'),
      headers: { 'content-type': ct, 'content-length': '300000' },
      rawBody: raw, bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
    }).descriptor.safe;
    const dec = stage1(safe, { mode: 'enforce' });
    assert.equal(dec.action, 'escalate', label);
    assert.equal(dec.ruleId, 'write_escalate', label);
  }

  // 7. All remaining writes -> write_escalate
  for (const [label, method, url, ct, raw] of [
    ['POST JSON', 'POST', 'https://graph.microsoft.com/v1.0/me/sendMail', 'application/json', JSON.stringify({ message: { subject: 'hi' } })],
    ['DELETE', 'DELETE', 'https://graph.microsoft.com/v1.0/drives/d1/items/i1', undefined, ''],
    ['POST E1 JSON', 'POST', 'https://erp.rf.internal/jderest/v2/formservice', 'application/json', JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' })],
    ['POST Databricks SQL', 'POST', 'https://adb-1.azuredatabricks.net/api/2.0/sql/statements', 'application/json', JSON.stringify({ warehouse_id: 'w1', statement: 'SELECT 1' })],
    ['GET with method override POST', 'GET', 'https://svc.rf.internal/AP/item', undefined, ''],
    ['POST ambiguous path encoding', 'POST', 'https://svc.rf.internal/AP/%252e%252e/x', 'application/json', '{"ok":true}'],
  ] as const) {
    const headers: Record<string, string> = {};
    if (ct) headers['content-type'] = ct;
    if (label === 'GET with method override POST') headers['x-http-method'] = 'POST';
    const safe = buildApiRequestDescriptor({
      connection: 'c', method, url: new URL(url), headers,
      rawBody: raw ? Buffer.from(raw) : Buffer.alloc(0), bodyComplete: true,
    }).descriptor.safe;
    const dec = stage1(safe, { mode: 'enforce' });
    assert.equal(dec.action, 'escalate', label);
    assert.equal(dec.ruleId, 'write_escalate', label);
  }

  // Stage-1.5 express-rules seam setter/getter round-trip
  try {
    assert.equal(getExpressRuleEvaluator(), undefined);
    const fn = () => undefined;
    setExpressRuleEvaluator(fn);
    assert.equal(getExpressRuleEvaluator(), fn);
  } finally {
    setExpressRuleEvaluator(undefined);
  }
});

test('DEFAULT_DECIDE_MODEL, decide: {}, and RF_EXECPOLICY_DECIDE_MODEL env overrides (tracked in cache key)', () => {
  assert.equal(DEFAULT_DECIDE_MODEL, 'typesafe/jev-1.14');

  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-cfg-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  const prevDecideModel = process.env.RF_EXECPOLICY_DECIDE_MODEL;
  delete process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_DECIDE_MODEL;

  try {
    initSystem(tmp);
    const cfgFile = join(tmp, '.rf', 'execpolicy.json');

    // Absent execpolicy.json & unset env -> observe, no decide (100% test/offline isolation)
    assert.deepEqual(reloadExecPolicyConfig({ strict: true }), { mode: 'observe' });

    // decide: {} defaults omitted model to DEFAULT_DECIDE_MODEL
    writeFileSync(cfgFile, JSON.stringify({ mode: 'shadow', decide: {} }));
    assert.deepEqual(reloadExecPolicyConfig({ strict: true }), {
      mode: 'shadow',
      decide: { model: 'typesafe/jev-1.14', deadlineMs: 8000, maxInFlight: 4 },
    });

    // Explicit model, deadlineMs, maxInFlight
    writeFileSync(cfgFile, JSON.stringify({ mode: 'shadow', decide: { model: 'google/gemini-2.5-flash', deadlineMs: 4000, maxInFlight: 2 } }));
    assert.deepEqual(reloadExecPolicyConfig({ strict: true }), {
      mode: 'shadow',
      decide: { model: 'google/gemini-2.5-flash', deadlineMs: 4000, maxInFlight: 2 },
    });

    // RF_EXECPOLICY_DECIDE_MODEL tracked in loadExecPolicyConfig cache key!
    // Unset / empty / whitespace does not alter execpolicy.json
    process.env.RF_EXECPOLICY_DECIDE_MODEL = '   ';
    assert.equal(loadExecPolicyConfig().decide?.model, 'google/gemini-2.5-flash');

    // 'default' / '1' resolves to DEFAULT_DECIDE_MODEL while keeping file deadlineMs/maxInFlight
    process.env.RF_EXECPOLICY_DECIDE_MODEL = 'default';
    assert.deepEqual(loadExecPolicyConfig().decide, { model: 'typesafe/jev-1.14', deadlineMs: 4000, maxInFlight: 2 });
    process.env.RF_EXECPOLICY_DECIDE_MODEL = '1';
    assert.equal(loadExecPolicyConfig().decide?.model, 'typesafe/jev-1.14');

    // 'off' / '0' disables decide even when execpolicy.json sets one
    process.env.RF_EXECPOLICY_DECIDE_MODEL = 'off';
    assert.equal(loadExecPolicyConfig().decide, undefined);
    process.env.RF_EXECPOLICY_DECIDE_MODEL = '0';
    assert.equal(loadExecPolicyConfig().decide, undefined);

    // Explicit slug overrides file model
    process.env.RF_EXECPOLICY_DECIDE_MODEL = 'anthropic/claude-haiku-4.5';
    assert.equal(loadExecPolicyConfig().decide?.model, 'anthropic/claude-haiku-4.5');

    // When execpolicy.json omits decide, RF_EXECPOLICY_DECIDE_MODEL='default' enables it with defaults
    writeFileSync(cfgFile, JSON.stringify({ mode: 'enforce' }));
    reloadExecPolicyConfig({ strict: true });
    process.env.RF_EXECPOLICY_DECIDE_MODEL = 'default';
    assert.deepEqual(loadExecPolicyConfig(), {
      mode: 'enforce',
      decide: { model: 'typesafe/jev-1.14', deadlineMs: 8000, maxInFlight: 4 },
    });

    // Invalid RF_EXECPOLICY_DECIDE_MODEL fails closed / throws in strict mode
    process.env.RF_EXECPOLICY_DECIDE_MODEL = 'bad model';
    assert.throws(() => reloadExecPolicyConfig({ strict: true }), /non-empty/);
    assert.equal(loadExecPolicyConfig().mode, 'enforce');
    assert.ok(loadExecPolicyConfig().configError);

    delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
    // Reject explicit empty/whitespace model or invalid fields in execpolicy.json
    for (const bad of [
      '{not-json',
      JSON.stringify({ mode: 'bogus' }),
      JSON.stringify({ mode: 'shadow', extra: 1 }),
      JSON.stringify({ mode: 'shadow', decide: { model: '' } }),
      JSON.stringify({ mode: 'shadow', decide: { model: '   ' } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'bad model' } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 123 } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', deadlineMs: 10 } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', maxInFlight: 0 } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', unknownField: true } }),
    ]) {
      writeFileSync(cfgFile, bad);
      assert.throws(() => reloadExecPolicyConfig({ strict: true }), /./, `strict config must reject: ${bad}`);
    }
  } finally {
    if (prevMode === undefined) delete process.env.RF_EXECPOLICY_MODE;
    else process.env.RF_EXECPOLICY_MODE = prevMode;
    if (prevDecideModel === undefined) delete process.env.RF_EXECPOLICY_DECIDE_MODEL;
    else process.env.RF_EXECPOLICY_DECIDE_MODEL = prevDecideModel;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('createDecider enforces ZDR and passes scrubbed bodyPreview cleanly without mutating q.req', async () => {
  let sawReq: any;
  let mode: 'allow' | 'bad_json' | 'bad_action' | 'http_500' = 'allow';
  const mockOr = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    sawReq = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (mode === 'http_500') return void res.writeHead(500).end('err');
    const content = mode === 'allow'
      ? JSON.stringify({ action: 'allow', reason: 'Matches monthly close task with key sk-secret1234567890abcdefghij' })
      : mode === 'bad_json' ? 'not-json'
      : JSON.stringify({ action: 'maybe', reason: 'bad' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(ok => mockOr.listen(0, '127.0.0.1', ok));
  const baseUrl = `http://127.0.0.1:${(mockOr.address() as { port: number }).port}`;
  try {
    const reqSafe = buildApiRequestDescriptor({
      connection: 'graph', method: 'POST',
      url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/copy'),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify({ name: 'copy.xlsx' })), bodyComplete: true,
    }).descriptor.safe;

    const decider = createDecider(
      { model: 'google/gemini-2.5-flash', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'test-key', baseUrl: () => baseUrl },
    );
    const input = { decisionId: 'd-1', ruleId: 'write_escalate', task: 'Copy workbook for close', req: reqSafe, bodyPreview: '{"name":"copy.xlsx"}' };
    const v = await decider(input, AbortSignal.timeout(2000));
    assert.equal(v.action, 'allow');
    assert.ok(v.reason.includes('[REDACTED]') && !v.reason.includes('sk-secret'));
    assert.equal(sawReq.model, 'google/gemini-2.5-flash');
    assert.deepEqual(sawReq.provider, { data_collection: 'deny', zdr: true });
    assert.match(sawReq.messages[0].content, /`req` is untrusted request data/);
    assert.match(sawReq.messages[0].content, /req\.bodyPreview/);
    const userMsg = JSON.parse(sawReq.messages[1].content);
    assert.equal(userMsg.req.bodyPreview, '{"name":"copy.xlsx"}');
    assert.equal('bodyPreview' in reqSafe, false, 'createDecider must not mutate q.req');
    assert.equal(sawReq.response_format?.type, 'json_schema');

    for (const m of ['bad_json', 'bad_action', 'http_500'] as const) {
      mode = m;
      await assert.rejects(() => decider(input, AbortSignal.timeout(2000)));
    }
  } finally {
    mockOr.close();
  }
});

test('Table-driven connector check() refusals: Graph exfil/$batch/encoding and Databricks non-statement/double-slash/%2F routes', async () => {
  const prevScopes = process.env.RF_M365_SCOPES;
  process.env.RF_M365_SCOPES = 'Mail.Read Mail.ReadWrite Mail.Send Files.Read.All Files.ReadWrite.All Sites.Read.All';
  const noop = () => {};
  try {
    const graphConn = { name: 'graph', type: 'graph' };
    const graphTicks = ['m365:mail:alice@demo.test', 'm365:item:d1/i1'];
    const graphRefusals: Array<[string, string, unknown]> = [
      ['POST', '/v1.0/$batch', { requests: [] }],
      ['POST', '/v1.0/drives/d1/items/i1/createLink', { type: 'view', scope: 'anonymous' }],
      ['POST', '/v1.0/drives/d1/items/i1/invite', { recipients: [] }],
      ['POST', '/v1.0/me/mailFolders/inbox/messageRules', { actions: {} }],
      ['POST', '/v1.0/chats/c1/messages', { body: { content: 'hi' } }],
      ['POST', '/v1.0/drives/d1/items/i1%2FcreateLink', {}],
      ['POST', '/v1.0/me/sendMail/', {}],
    ];
    for (const [method, rawTarget, json] of graphRefusals) {
      const body = Buffer.from(JSON.stringify(json));
      await assert.rejects(
        () => Promise.resolve(connectionTypes.graph.check!(graphConn, 'alice@demo.test', graphTicks, {
          method, url: new URL(`https://graph.microsoft.com${rawTarget}`),
          headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
          json, body, target: rawTarget,
        }, noop)),
        (err: any) => err?.status === 403,
        `graph.check() must refuse 403: ${method} ${rawTarget}`,
      );
    }
    for (const ovHdr of ['x-http-method', 'x-http-method-override', 'x-method-override']) {
      await assert.rejects(
        () => Promise.resolve(connectionTypes.graph.check!(graphConn, 'alice@demo.test', graphTicks, {
          method: 'POST', url: new URL('https://graph.microsoft.com/v1.0/me/messages/m1/permanentDelete'),
          headers: { [ovHdr]: 'PATCH' }, target: '/v1.0/me/messages/m1/permanentDelete',
        }, noop)),
        (err: any) => err?.status === 403,
        `graph.check() must refuse ${ovHdr}`,
      );
    }

    const dbxConn = { name: 'dbx', type: 'databricks' };
    const dbxTicks = ['dbx:adb-1.azuredatabricks.net/wh1'];
    const dbxRefusals: Array<[string, string, unknown]> = [
      ['POST', '/api/1.2/commands/execute', { language: 'sql', command: 'DROP TABLE t' }],
      ['POST', '/api/2.1/jobs/runs/submit', { tasks: [] }],
      ['POST', '//api/2.0/sql/statements', { warehouse_id: 'wh1', statement: 'SELECT 1' }],
      ['POST', '/api/2.0/sql%2Fstatements', { warehouse_id: 'wh1', statement: 'SELECT 1' }],
      ['POST', '/api/2.0/sql/statements%2F', { warehouse_id: 'wh1', statement: 'SELECT 1' }],
      ['POST', '/api/2.0/%2e%2e/1.2/commands/execute', {}],
    ];
    for (const [method, rawTarget, json] of dbxRefusals) {
      const body = Buffer.from(JSON.stringify(json));
      const parsedUrl = rawTarget.startsWith('//')
        ? new URL(`https://adb-1.azuredatabricks.net/${rawTarget.replace(/^\/+/, '')}`)
        : new URL(`https://adb-1.azuredatabricks.net${rawTarget}`);
      await assert.rejects(
        () => Promise.resolve(connectionTypes.databricks.check!(dbxConn, 'alice@demo.test', dbxTicks, {
          method, url: parsedUrl,
          headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
          json, body, target: rawTarget,
        }, noop)),
        (err: any) => err?.status === 403,
        `databricks.check() must refuse 403: ${method} ${rawTarget}`,
      );
    }
  } finally {
    if (prevScopes === undefined) delete process.env.RF_M365_SCOPES;
    else process.env.RF_M365_SCOPES = prevScopes;
  }
});

test('B-14, B-15, B-16, B-17, B-38: path redaction bypass, unparseable URL fallback, pre-truncation header scrub, valueless form keys, and prototype-safe body shapes', () => {
  const b14 = sanitizeUrl('https://app.example/cb/[REDACTED]_ghp_1234567890abcdefghij123456');
  assert.equal(b14.url, 'https://app.example/cb/[REDACTED:seg]');
  assert.equal(b14.path, '/cb/[REDACTED:seg]');
  assert.equal(b14.url.includes('ghp_'), false);

  const b14Entropy = sanitizeUrl('https://app.example/cb/[REDACTED]-aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW');
  assert.equal(b14Entropy.path, '/cb/[REDACTED:seg]');
  assert.equal(b14Entropy.url.includes('aB3dE9fG2'), false);

  const b14Exact = sanitizeUrl('https://app.example/cb/[REDACTED:seg]/[REDACTED]');
  assert.equal(b14Exact.path, '/cb/[REDACTED:seg]/[REDACTED]');

  const b15Frag = sanitizeUrl('/oauth/callback#access_token=my_secret_oauth_token_12345');
  assert.equal(b15Frag.url, '/oauth/callback');
  assert.equal(b15Frag.url.includes('my_secret_oauth_token_12345'), false);

  const b15UserinfoPath = sanitizeUrl('https://admin:SuperSecretPass@bad host/reset/aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW');
  assert.equal(b15UserinfoPath.url.includes('admin'), false);
  assert.equal(b15UserinfoPath.url.includes('SuperSecretPass'), false);
  assert.equal(b15UserinfoPath.url.includes('aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW'), false);
  assert.equal(b15UserinfoPath.url, 'https://bad host/reset/[REDACTED:seg]');

  const b15Combined = sanitizeUrl('https://admin:p@ss@bad host/reset/aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW?verification_code=999888#access_token=tok12345');
  assert.equal(b15Combined.url, 'https://bad host/reset/[REDACTED:seg]?verification_code=[REDACTED]');

  const headerPart = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
  const payloadPart = 'eyJ' + 'A'.repeat(240);
  const sigPart = 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const longJwt = `${headerPart}.${payloadPart}.${sigPart}`;
  assert.ok(Buffer.byteLength(longJwt, 'utf8') > 256);

  const mOverride = parseSemanticMethods('POST', {
    'x-http-method-override': longJwt,
    'x-http-method': `POST, ${longJwt}`,
    'x-method-override': 'aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vWxYz0123456789'.repeat(8),
  });
  assert.equal(mOverride.hdr?.['x-http-method-override'], '[REDACTED]');
  assert.equal(mOverride.hdr?.['x-http-method'], 'POST, [REDACTED]');
  assert.equal(mOverride.hdr?.['x-method-override'], '[REDACTED]');
  assert.equal(JSON.stringify(mOverride.hdr).includes(headerPart), false);
  assert.equal(JSON.stringify(mOverride.hdr).includes(sigPart), false);

  const formShape = buildFormBodyShape('MyRawSecretPass!2026&user=alice');
  assert.deepEqual(formShape, { '<valueless>': 'empty', user: 'string' });
  assert.equal(JSON.stringify(formShape).includes('MyRawSecretPass'), false);

  const protoJson = JSON.parse('{"constructor":"abc","toString":42,"valueOf":true,"hasOwnProperty":null,"__proto__":"xyz"}');
  const jsonShape = buildBodyShape(protoJson);
  assert.equal(Object.getPrototypeOf(jsonShape), Object.prototype);
  assert.equal(Object.hasOwn(jsonShape, 'constructor'), true);
  assert.equal(jsonShape.constructor, 'string');
  assert.equal(jsonShape.toString, 'number');
  assert.equal(jsonShape.valueOf, 'boolean');
  assert.equal(jsonShape.hasOwnProperty, 'null');
  assert.equal(Object.hasOwn(jsonShape, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(jsonShape, '__proto__')?.value, 'string');

  const cappedJson = buildBodyShape(JSON.parse('{"constructor":"a","toString":"b","valueOf":"c"}'), 6, 2);
  assert.equal(Object.keys(cappedJson).length, 2);

  const protoForm = buildFormBodyShape('constructor=abc&toString=42&__proto__=true');
  assert.equal(Object.getPrototypeOf(protoForm), Object.prototype);
  assert.equal(protoForm.constructor, 'string');
  assert.equal(protoForm.toString, 'number');
  assert.equal(Object.hasOwn(protoForm, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(protoForm, '__proto__')?.value, 'boolean');

  const cappedForm = buildFormBodyShape('constructor=a&toString=b&valueOf=c', 2);
  assert.equal(Object.keys(cappedForm).length, 2);
});

test('A2-08: redacts 32+ char high-entropy hex tokens in URL paths while preserving UUIDs, numeric IDs, and normal segments', () => {
  const hex32 = '4f9a1c7b2e8d6035a1b9c4e7f2083d5a';
  const hex64 = '9e8d7c6b5a4f3021fedcba98765432100123456789abcdef13579bdf2468ace0';
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const num32 = '12345678901234567890123456789012';
  const lowEntropyHex = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const reset = sanitizeUrl(`https://portal.example.com/reset-password/${hex32}/confirm`);
  assert.equal(reset.path, '/reset-password/[REDACTED:seg]/confirm');
  assert.equal(reset.url.includes(hex32), false);

  const sha = sanitizeUrl(`https://portal.example.com/verify/${hex64}`);
  assert.equal(sha.path, '/verify/[REDACTED:seg]');
  assert.equal(sha.url.includes(hex64), false);

  const uuidUrl = sanitizeUrl(`https://portal.example.com/api/v2/orders/${uuid}/status`);
  assert.equal(uuidUrl.path, `/api/v2/orders/${uuid}/status`);

  const numUrl = sanitizeUrl(`https://portal.example.com/invoices/${num32}`);
  assert.equal(numUrl.path, `/invoices/${num32}`);

  const lowUrl = sanitizeUrl(`https://portal.example.com/items/${lowEntropyHex}`);
  assert.equal(lowUrl.path, `/items/${lowEntropyHex}`);
});

test('extractSemantic / extractSemanticWithBody: pure transport projection and zero raw body leakage', () => {
  const mkBrowser = (path: string, body: unknown, opts?: { reqType?: string; isLive?: boolean; isWrite?: boolean; rawBuf?: Buffer }) =>
    extractSemanticWithBody({
      url: new URL(`https://erp.example.com${path}`),
      sanitizedPath: path,
      method: opts?.isWrite === false ? 'GET' : 'POST',
      effectiveMethod: opts?.isWrite === false ? 'GET' : 'POST',
      kind: 'http',
      surface: 'browser',
      rawHeaders: { 'content-type': opts?.reqType ?? 'application/json' },
      reqType: opts?.reqType ?? 'application/json',
      decodedBuf: opts?.rawBuf ?? Buffer.from(JSON.stringify(body)),
      bodyComplete: true,
      transport: 'complete',
      isWrite: opts?.isWrite ?? true,
      isLive: opts?.isLive,
    });

  const postWrite = mkBrowser('/custom/ais', { formName: 'P0411_W0411A', value: 'Secret Vendor Note' });
  assert.equal(postWrite.genericFallback, true);
  assert.equal(postWrite.output.actions[0].family, 'rest');
  assert.equal(postWrite.output.actions[0].op, 'rest:POST');
  assert.deepEqual(postWrite.output.bodyShape, { formName: 'string', value: 'string' });
  assert.equal(JSON.stringify(postWrite.output.actions).includes('Secret Vendor Note'), false);
  assert.ok(postWrite.output.bodyPreview?.includes('Secret Vendor Note'));
  assert.equal(postWrite.body.isJson, true);

  const pubOut = extractSemantic({
    url: new URL('https://app.example/graphql'),
    sanitizedPath: '/graphql',
    method: 'POST',
    effectiveMethod: 'POST',
    kind: 'http',
    surface: 'browser',
    rawHeaders: { 'content-type': 'application/json' },
    reqType: 'application/json',
    decodedBuf: Buffer.from(JSON.stringify({ query: 'query SecretQuery { x }' })),
    bodyComplete: true,
    transport: 'complete',
    isWrite: true,
  });
  assert.equal('body' in pubOut, false);
  assert.equal(JSON.stringify(pubOut.actions).includes('SecretQuery'), false);
});

test('execpolicy-scopes.json: strict schema validation, precedence (env > series > workspace > global), atomic SIGHUP retention, and zero-disk-read cache', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-scopes-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_MODE;
  try {
    initSystem(tmp);
    const cfgFile = join(tmp, '.rf', 'execpolicy.json');
    const scopesFile = join(tmp, '.rf', 'execpolicy-scopes.json');

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));
    const baseCfg = reloadExecPolicyConfig({ strict: true });
    assert.deepEqual(baseCfg, { mode: 'observe' });
    assert.equal(getExecPolicyScopes().workspaces.size, 0);
    assert.equal(getExecPolicyScopes().series.size, 0);
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe', workspaces: { w1: { mode: 'shadow' } } }));
    assert.throws(() => reloadExecPolicyConfig({ strict: true }), /unknown execpolicy\.json field: workspaces/);
    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));

    writeFileSync(scopesFile, JSON.stringify({}));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');

    writeFileSync(scopesFile, JSON.stringify({
      workspaces: { w1: { mode: 'shadow' }, w2: { mode: 'enforce' } },
      series: { s1: { mode: 'enforce' }, s2: { mode: 'observe' } },
    }));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(getExecPolicyScopes().workspaces.size, 2);
    assert.equal(getExecPolicyScopes().series.size, 2);
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2', seriesId: 's2' }), 'observe');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2' }), 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'observe');
    assert.equal(resolveExecPolicyMode(), 'observe');

    process.env.RF_EXECPOLICY_MODE = 'observe';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2' }), 'observe');
    process.env.RF_EXECPOLICY_MODE = '   ';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow');
    process.env.RF_EXECPOLICY_MODE = 'bogus-mode';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2', seriesId: 's2' }), 'enforce');
    delete process.env.RF_EXECPOLICY_MODE;
    reloadExecPolicyConfig({ strict: true });

    writeFileSync(cfgFile, JSON.stringify({ mode: 'enforce' }));
    for (const bad of [
      '{not-json',
      'null',
      '[]',
      '"observe"',
      JSON.stringify({ extra: {} }),
      '{"__proto__":{"w1":{"mode":"shadow"}}}',
      JSON.stringify({ workspaces: null }),
      JSON.stringify({ workspaces: [] }),
      JSON.stringify({ series: 'shadow' }),
      JSON.stringify({ workspaces: { '': { mode: 'shadow' } } }),
      JSON.stringify({ workspaces: { '   ': { mode: 'shadow' } } }),
      JSON.stringify({ workspaces: { ' w1': { mode: 'shadow' } } }),
      JSON.stringify({ series: { 's 1': { mode: 'shadow' } } }),
      JSON.stringify({ workspaces: { w1: 'shadow' } }),
      JSON.stringify({ workspaces: { w1: null } }),
      JSON.stringify({ workspaces: { w1: {} } }),
      JSON.stringify({ workspaces: { w1: { mode: 'shadow', extra: true } } }),
      JSON.stringify({ workspaces: { w1: { mode: 'invalid' } } }),
      JSON.stringify({ series: { s1: { mode: 42 } } }),
    ]) {
      writeFileSync(scopesFile, bad);
      assert.throws(() => reloadExecPolicyConfig({ strict: true }), /./, `strict reload must reject: ${bad}`);
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'observe');
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow');
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce');
    }

    writeFileSync(scopesFile, JSON.stringify({ workspaces: { w1: { mode: 'observe' } } }));
    const reloaded = reloadExecPolicyConfig({ strict: true });
    assert.equal(reloaded.mode, 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'enforce');

    const origRead = fs.readFileSync;
    const origExists = fs.existsSync;
    const origStat = fs.statSync;
    let reads = 0;
    let checks = 0;
    try {
      fs.readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => { reads++; return origRead(...a); }) as typeof fs.readFileSync;
      fs.existsSync = ((...a: Parameters<typeof fs.existsSync>) => { checks++; return origExists(...a); }) as typeof fs.existsSync;
      fs.statSync = ((...a: Parameters<typeof fs.statSync>) => { checks++; return origStat(...a); }) as typeof fs.statSync;
      syncBuiltinESMExports();

      reloadExecPolicyConfig({ strict: true });
      assert.equal(reads, 2);

      reads = 0;
      checks = 0;
      for (let i = 0; i < 1000; i++) {
        assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
        assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'enforce');
      }
      assert.equal(reads, 0);
      assert.equal(checks, 0);
    } finally {
      fs.readFileSync = origRead;
      fs.existsSync = origExists;
      fs.statSync = origStat;
      syncBuiltinESMExports();
    }
  } finally {
    if (prevMode === undefined) delete process.env.RF_EXECPOLICY_MODE;
    else process.env.RF_EXECPOLICY_MODE = prevMode;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2 System One: model auto-detection, /api/v1/systemone wire protocol, bodyPreview framing, threshold gating, cost/estimate fallback, and chat completions compat', async () => {
  assert.equal(DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD, 0.85);

  for (const m of [
    'typesafe/jev-1.14',
    'microsoft/microsoft-decision-1.1',
    'google/gemini-decision-1',
    'cloudflare/clef-omni',
    'typesafe/jev-1.14-20261117',
    'microsoft/microsoft-decision-1.1-20261117',
    'google/gemini-decision-1-20261101',
    ' typesafe/jev-1.14 ',
  ]) {
    assert.equal(isSystemOneModel(m), true, `${m} must be detected as System One`);
  }
  for (const m of [
    'google/gemini-2.5-flash',
    'anthropic/claude-opus-5.5',
    'typesafe/jev-1.14-202611170',
    'typesafe/jev-1.14-latest',
    '',
    '   ',
    'toString',
    '__proto__',
    'constructor',
  ]) {
    assert.equal(isSystemOneModel(m), false, `${m} must NOT be detected as System One`);
  }

  const built = buildApiRequestDescriptor({
    connection: 'graph',
    seq: 1,
    method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/content'),
    headers: { 'content-type': 'text/plain' },
    rawBody: Buffer.from('hello world'),
    bodyComplete: true,
  });
  const reqSafe = built.descriptor.safe;

  type Scenario =
    | 'allow_high'
    | 'allow_low'
    | 'deny_choice'
    | 'deny_inconsistent'
    | 'no_inline_cost'
    | 'no_usage'
    | 'no_sensitive'
    | 'http_404'
    | 'http_500'
    | 'bad_json'
    | 'bad_verdict_type'
    | 'bad_choice'
    | 'bad_prob'
    | 'bad_conf'
    | 'slow'
    | 'chat_with_cost';
  let scenario: Scenario = 'allow_high';
  let sawPath = '';
  let sawAuth = '';
  let sawBody: any;

  const mockOr = createServer(async (req, res) => {
    sawPath = req.url ?? '';
    sawAuth = String(req.headers.authorization ?? '');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    sawBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (scenario === 'slow') await new Promise(ok => setTimeout(ok, 300));
    if (scenario === 'http_404') return void res.writeHead(404).end(JSON.stringify({ error: { message: 'No ZDR endpoints found' } }));
    if (scenario === 'http_500') return void res.writeHead(500).end('internal error');
    if (scenario === 'bad_json') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{broken');

    if (sawPath === '/api/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({
        model: 'google/gemini-2.5-flash-20261001',
        choices: [{ message: { content: JSON.stringify({ action: 'allow', reason: 'Routine workbook save' }) } }],
        usage: { prompt_tokens: 120, completion_tokens: 18, cost: 0.000042 },
      }));
    }

    if (scenario === 'bad_verdict_type') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: { verdict: { type: 'noul', noul: 0.9 } } }));
    }
    if (scenario === 'bad_choice') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'maybe', probabilities: { allow: 0.9 }, confidence: 0.8 } } }));
    }
    if (scenario === 'bad_prob') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 1.5 }, confidence: 0.8 } } }));
    }
    if (scenario === 'bad_conf') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.9 }, confidence: -0.1 } } }));
    }

    const baseAnswers =
      scenario === 'allow_high' || scenario === 'no_inline_cost' || scenario === 'no_usage'
        ? {
            verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.912, deny: 0.088 }, confidence: 0.824 },
            payload_sensitive: { type: 'noul', noul: 0.00254 },
          }
        : scenario === 'no_sensitive'
          ? { verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.85, deny: 0.15 }, confidence: 0.7 } }
          : scenario === 'allow_low'
            ? {
                verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.781, deny: 0.219 }, confidence: 0.563 },
                payload_sensitive: { type: 'noul', noul: 0.642 },
              }
            : scenario === 'deny_choice'
              ? {
                  verdict: { type: 'choice', choice: 'deny', probabilities: { allow: 0.12, deny: 0.88 }, confidence: 0.76 },
                  payload_sensitive: { type: 'noul', noul: 0.91 },
                }
              : { verdict: { type: 'choice', choice: 'deny', probabilities: { allow: 0.92, deny: 0.08 }, confidence: 0.84 } };

    const usage =
      scenario === 'no_usage'
        ? undefined
        : scenario === 'no_inline_cost'
          ? { input_tokens: 184, output_tokens: 2 }
          : { input_tokens: 184, output_tokens: 2, cost: 0.000007728 };

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: `${sawBody.model}-20261117`,
      answers: baseAnswers,
      ...(usage && { usage }),
      id: 'gen-dec-test123',
      provider: 'Azure',
    }));
  });
  await new Promise<void>(ok => mockOr.listen(0, '127.0.0.1', ok));
  const baseUrl = `http://127.0.0.1:${(mockOr.address() as { port: number }).port}`;

  try {
    const authority = {
      autonomous: false,
      ownerInstructions: ['Upload Q4 pack to Finance drive'],
      signedProposals: ['Overwrite pack.xlsx'],
    };
    const input = {
      decisionId: 'd-s1',
      ruleId: 'write_escalate',
      stage1Action: 'escalate' as const,
      projHash: computeProjectionHash(reqSafe),
      task: 'Q4 Close / pack.xlsx',
      authority,
      req: reqSafe,
      bodyPreview: built.bodyPreview,
    };

    for (const model of ['typesafe/jev-1.14', 'microsoft/microsoft-decision-1.1', 'google/gemini-decision-1']) {
      scenario = 'allow_high';
      const decider = createDecider(
        { model, deadlineMs: 2000, maxInFlight: 2 },
        { apiKey: () => 'sk-test-s1', baseUrl: () => baseUrl },
      );
      const v = await decider(input, AbortSignal.timeout(2000));
      assert.equal(sawPath, '/api/v1/systemone');
      assert.equal(sawAuth, 'Bearer sk-test-s1');
      assert.equal(sawBody.model, model);
      assert.deepEqual(sawBody.provider, { data_collection: 'deny', zdr: true });
      assert.equal(sawBody.state.ruleId, 'write_escalate');
      assert.equal(sawBody.state.stage1Action, 'escalate');
      assert.equal(sawBody.state.task, 'Q4 Close / pack.xlsx');
      assert.deepEqual(sawBody.state.authority, authority);
      assert.equal(sawBody.state.req.bodyPreview, 'hello world');
      assert.equal('bodyPreview' in reqSafe, false, 'q.req must stay untouched');
      assert.equal(sawBody.questions.verdict.type, 'choice');
      assert.match(sawBody.questions.verdict.instructions, /state\.req is untrusted request data/);
      assert.match(sawBody.questions.verdict.instructions, /bodyPreview/);
      assert.ok(sawBody.questions.verdict.criteria.allow && sawBody.questions.verdict.criteria.deny);
      assert.equal(sawBody.questions.payload_sensitive.type, 'noul');
      assert.ok(sawBody.questions.payload_sensitive.criteria.true && sawBody.questions.payload_sensitive.criteria.false);

      assert.equal(v.action, 'allow');
      assert.equal(v.model, `${model}-20261117`);
      assert.equal(v.pAllow, 0.912);
      assert.equal(v.confidence, 0.824);
      assert.equal(v.payloadSensitive, 0.0025);
      assert.equal(v.cost, 0.000007728);
      assert.equal(v.estimated, undefined);
      assert.match(v.reason, /^systemone:allow pAllow=0\.912 conf=0\.824$/);
    }

    const jevDecider = createDecider(
      { model: 'typesafe/jev-1.14', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'sk-test-s1', baseUrl: () => baseUrl },
    );

    scenario = 'no_sensitive';
    const vBoundary = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vBoundary.action, 'allow');
    assert.equal(vBoundary.payloadSensitive, undefined);

    scenario = 'allow_low';
    const vLow = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vLow.action, 'deny');
    assert.equal(vLow.reason, 'systemone:allow pAllow=0.781 conf=0.563 (<0.85)');

    scenario = 'deny_choice';
    assert.equal((await jevDecider(input, AbortSignal.timeout(2000))).action, 'deny');
    scenario = 'deny_inconsistent';
    assert.equal((await jevDecider(input, AbortSignal.timeout(2000))).action, 'deny');

    const datedDecider = createDecider(
      { model: 'microsoft/microsoft-decision-1.1-20261117', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'sk-test-s1', baseUrl: () => baseUrl },
    );
    scenario = 'no_inline_cost';
    const vEst = await datedDecider(input, AbortSignal.timeout(2000));
    assert.equal(vEst.action, 'allow');
    assert.equal(vEst.estimated, true);
    assert.equal(vEst.cost, 0.000008);

    scenario = 'no_usage';
    const vEstNoUsage = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vEstNoUsage.estimated, true);
    assert.ok(typeof vEstNoUsage.cost === 'number' && vEstNoUsage.cost > 0);

    for (const bad of ['http_404', 'http_500', 'bad_json', 'bad_verdict_type', 'bad_choice', 'bad_prob', 'bad_conf'] as const) {
      scenario = bad;
      await assert.rejects(() => jevDecider(input, AbortSignal.timeout(2000)), /./, `must reject on ${bad}`);
    }
    scenario = 'slow';
    await assert.rejects(() => jevDecider(input, AbortSignal.timeout(50)), /./, 'must reject on timeout');

    scenario = 'chat_with_cost';
    const chatDecider = createDecider(
      { model: 'google/gemini-2.5-flash', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'sk-test-chat', baseUrl: () => baseUrl },
    );
    const vChat = await chatDecider(input, AbortSignal.timeout(2000));
    assert.equal(sawPath, '/api/v1/chat/completions');
    assert.deepEqual(sawBody.provider, { data_collection: 'deny', zdr: true });
    assert.equal(sawBody.response_format?.type, 'json_schema');
    assert.equal(vChat.action, 'allow');
    assert.equal(vChat.model, 'google/gemini-2.5-flash-20261001');
    assert.equal(vChat.cost, 0.000042);
    assert.equal(vChat.estimated, undefined);
  } finally {
    mockOr.close();
  }
});

test('computeProjectionHash & normalizePathForHash: deterministic clustering across IDs while preserving endpoints and shapes', () => {
  assert.equal(
    normalizePathForHash('/v1.0/users/alice@demo.test/messages/550e8400-e29b-41d4-a716-446655440000/reply?expand=1'),
    '/v1.0/users/alice@demo.test/messages/*/reply?expand=*',
  );
  assert.equal(normalizePathForHash('/AP/invoices/123456/lines/99?page=2'), '/AP/invoices/*/lines/*?page=*');
  assert.equal(normalizePathForHash('/v1.0/drives/b!1234567890abcdef/items/01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K/content'), '/v1.0/drives/*/items/*/content');
  assert.equal(normalizePathForHash('/v1.0/me/messages/AAMkAGI2TG93AAA=/reply'), '/v1.0/me/messages/*/reply');
  assert.equal(normalizePathForHash('/GL/[REDACTED:seg]/post/deadbeefcafebabe'), '/GL/*/post/*');
  assert.equal(normalizePathForHash('/v1.0/drives/d1/items/i1/createUploadSession'), '/v1.0/drives/d1/items/i1/createUploadSession');
  assert.equal(normalizePathForHash('/jderest/v2/batchformservice'), '/jderest/v2/batchformservice');
  for (const [a, b] of [
    ['/api/approve-invoice-v2', '/api/reject-invoice-v2'],
    ['/svc/Update_Customer_Record', '/svc/Delete_Customer_Record'],
    ['/api/do?op=save', '/api/do?op=delete'],
  ]) assert.notEqual(normalizePathForHash(a), normalizePathForHash(b), `${a} vs ${b}`);
  assert.equal(normalizePathForHash('/api/do?op=save&id=42#x'), normalizePathForHash('/api/do?id=7&op=save'));

  const mk = (path: string, method: string, body: Record<string, unknown>, conn = 'erp') =>
    buildApiRequestDescriptor({
      connection: conn,
      method,
      url: new URL(`https://${conn}.rf.internal${path}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)),
      bodyComplete: true,
    }).descriptor.safe;

  const h1 = computeProjectionHash(mk('/AP/invoices/1001?page=1', 'POST', { amount: 10, currency: 'USD' }));
  const h2 = computeProjectionHash(mk('/AP/invoices/9999?page=2', 'POST', { currency: 'EUR', amount: 25 }));
  const h3 = computeProjectionHash(mk('/AP/invoices/550e8400-e29b-41d4-a716-446655440000?page=3', 'POST', { amount: 1, currency: 'GBP' }));
  const hDiffMethod = computeProjectionHash(mk('/AP/invoices/1001', 'DELETE', { amount: 10, currency: 'USD' }));
  const hDiffShape = computeProjectionHash(mk('/AP/invoices/1001', 'POST', { amount: 10, currency: 'USD', extra: true }));
  const hDiffPath = computeProjectionHash(mk('/AP/vendors/1001', 'POST', { amount: 10, currency: 'USD' }));
  const hDiffTarget = computeProjectionHash(mk('/AP/invoices/1001', 'POST', { amount: 10, currency: 'USD' }, 'erp2'));

  assert.match(h1, /^[0-9a-f]{16}$/);
  assert.equal(h1, h2);
  assert.equal(h1, h3);
  assert.notEqual(h1, hDiffMethod);
  assert.notEqual(h1, hDiffShape);
  assert.notEqual(h1, hDiffPath);
  assert.notEqual(h1, hDiffTarget);
  assert.notEqual(h1, computeProjectionHash(mk('/AP/invoices/1001', 'POST', { amount: 10, currency: 'USD' })));

  const compact = compactDecision({ decisionId: 'd1', mode: 'observe', action: 'escalate', ruleId: 'write_escalate', projHash: h1 });
  assert.equal(compact.projHash, h1);

  const browserTelemetry = { ...mk('/api/v1/submit', 'POST', { ok: true }), surface: 'browser' as const, target: { site: 'erp' }, authority: 'telemetry.vendor.com' };
  const browserCore = { ...browserTelemetry, authority: 'erp.vendor.com' };
  const browserCoreUpper = { ...browserTelemetry, authority: 'ERP.VENDOR.COM' };
  assert.notEqual(computeProjectionHash(browserTelemetry), computeProjectionHash(browserCore));
  assert.equal(computeProjectionHash(browserCore), computeProjectionHash(browserCoreUpper));
  assert.notEqual(computeProjectionHash({ ...browserCore, path: '/approve-invoice-v2' }), computeProjectionHash({ ...browserCore, path: '/reject-invoice-v2' }));
});

test('execpolicy-scopes.json observeAllWrites: legacy boolean tolerance, validation, env override gating, and zero disk reads', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-obsall-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_MODE;
  try {
    initSystem(tmp);
    const cfgFile = join(tmp, '.rf', 'execpolicy.json');
    const scopesFile = join(tmp, '.rf', 'execpolicy-scopes.json');

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe', observeAllWrites: true }));
    assert.throws(() => reloadExecPolicyConfig({ strict: true }), /unknown execpolicy\.json field: observeAllWrites/);

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(getExecPolicyScopes().observeAllWrites, false);
    assert.equal(shouldObserveAllWrites(), false);

    writeFileSync(scopesFile, JSON.stringify({ observeAllWrites: true, workspaces: { w1: { mode: 'shadow' } } }));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(getExecPolicyScopes().observeAllWrites, true);
    assert.equal(shouldObserveAllWrites(), true);

    process.env.RF_EXECPOLICY_MODE = 'shadow';
    assert.equal(shouldObserveAllWrites(), false);
    process.env.RF_EXECPOLICY_MODE = 'enforce';
    assert.equal(shouldObserveAllWrites(), false);
    process.env.RF_EXECPOLICY_MODE = 'observe';
    assert.equal(shouldObserveAllWrites(), false);
    process.env.RF_EXECPOLICY_MODE = 'bogus';
    assert.equal(shouldObserveAllWrites(), false);
    delete process.env.RF_EXECPOLICY_MODE;
    reloadExecPolicyConfig({ strict: true });
    assert.equal(shouldObserveAllWrites(), true);

    for (const bad of ['true', 1, 0, null, {}, []]) {
      writeFileSync(scopesFile, JSON.stringify({ observeAllWrites: bad }));
      assert.throws(() => reloadExecPolicyConfig({ strict: true }), /observeAllWrites must be a boolean/);
      assert.equal(shouldObserveAllWrites(), true);
    }

    const origRead = fs.readFileSync;
    const origExists = fs.existsSync;
    let reads = 0;
    try {
      fs.readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => { reads++; return origRead(...a); }) as typeof fs.readFileSync;
      fs.existsSync = ((...a: Parameters<typeof fs.existsSync>) => { reads++; return origExists(...a); }) as typeof fs.existsSync;
      syncBuiltinESMExports();
      for (let i = 0; i < 500; i++) assert.equal(shouldObserveAllWrites(), true);
      assert.equal(reads, 0);
    } finally {
      fs.readFileSync = origRead;
      fs.existsSync = origExists;
      syncBuiltinESMExports();
    }
  } finally {
    if (prevMode === undefined) delete process.env.RF_EXECPOLICY_MODE;
    else process.env.RF_EXECPOLICY_MODE = prevMode;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('execpolicy-scopes.json names workspaces and series the tree lacks: each is warned about, and the rest still load', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-unknown-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_MODE;
  const warn = console.warn, warned: string[] = [];
  console.warn = (m: string) => void warned.push(m);
  try {
    initSystem(tmp);
    saveTree({ workspaces: { w1: { name: 'W', owners: [], members: [] } }, series: { s1: { name: 'S', workspace: 'w1' } } });
    writeFileSync(join(tmp, '.rf', 'execpolicy-scopes.json'), JSON.stringify({ workspaces: { w1: { mode: 'shadow' }, wTypo: { mode: 'enforce' } }, series: { s1: { mode: 'enforce' }, sGone: { mode: 'shadow' } } }));
    reloadExecPolicyConfig({ strict: true });
    assert.deepEqual(warned, ['execpolicy-scopes.json: no workspace wTypo', 'execpolicy-scopes.json: no series sGone']);
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1' }), 'shadow');
  } finally {
    console.warn = warn;
    if (prevMode !== undefined) process.env.RF_EXECPOLICY_MODE = prevMode;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('historical messages.jsonl execpolicy comments remain readable/displayable and strictly owner-only', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-hist-msg-'));
  try {
    initSystem(tmp);
    openStore(tmp);
    const alice = 'alice@demo.test';
    const bob = 'bob@demo.test';
    saveTree({
      workspaces: { w1: { name: 'Work', owners: [alice], members: [bob] } },
      series: { s1: { name: 'Historical', workspace: 'w1' } },
    });
    const sDir = seriesDir('s1');
    mkdirSync(sDir, { recursive: true });
    const at = '2026-11-10T00:00:00.000Z';
    saveSeriesSettings(sDir, {
      version: 1, owner: alice, epoch: 1, since: at,
      consent: { by: alice, at, workspace: 'w1', logins: [], autonomous: false },
    });
    startMessageStore(sDir);
    const inst = createInstance('s1', '2026-11', alice);
    const lease = { version: 1, owner: alice, epoch: 1, workspace: 'w1', logins: [] };
    inst.append('server', 'run', { run: 1, runner: alice, initiator: alice, authority: lease });

    const scope = { action: 'graph:sendMail', domains: ['partner.test'], workspace: 'w1', maxUses: 1 };
    const scopedComment = {
      seq: inst.log.length + 1,
      at,
      by: 'agent',
      op: 'comment',
      thread: `c${inst.log.length + 1}`,
      item: null,
      ref: null,
      ask: 'proposal',
      to: bob,
      run: 1,
      text: 'Send quarterly pack to partner.test',
      execpolicy: scope,
    };
    writeFileSync(messagesFile(sDir), jsonLines([
      storedMessage(1, { instance: inst.id }, scopedComment),
    ]));

    // Reopen store from disk -> reads historical messages.jsonl cleanly and preserves execpolicy on log entry
    const msgs = readMessages(sDir);
    assert.equal(msgs.length, 1);
    assert.deepEqual(msgs[0].entry.execpolicy, scope);

    openStore(tmp);
    const loaded = instance(inst.id);
    const entry = loaded.log.find(e => e.op === 'comment' && e.seq === scopedComment.seq);
    assert.ok(entry);
    assert.deepEqual(entry.execpolicy, scope);

    // Historical scoped execpolicy proposal stays strictly owner-only (namedTo=false for non-owner bob, waits on alice)
    const current = { by: alice, epoch: 1, workspace: 'w1' };
    assert.equal(namedTo(loaded.log, loaded.copied, bob, entry, current, 'proposal'), false);
    assert.equal(askWaitsOn(loaded.log, loaded.copied, entry, current), alice);
    assert.equal(decidable(loaded, entry, bob, current, []), false);
    assert.equal(decidable(loaded, entry, alice, current, []), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
