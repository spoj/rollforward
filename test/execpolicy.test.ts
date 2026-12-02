import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  classifySqlStatement,
  computeSqlContextDigest,
  computeTargetDigest,
  extractSemantic,
  extractSemanticWithBody,
  hasStrongIfMatch,
  inspectE1Payload,
  isE1BodyShape,
  parseSemanticMethods,
} from '../src/extract.ts';
import {
  ExecPolicyEngine,
  compactDecision,
  computeProjectionHash,
  evaluateStage1,
  findCurrentEpochApproval,
  getExecPolicyScopes,
  normalizePathForHash,
  reloadExecPolicyConfig,
  resolveExecPolicyMode,
  shouldObserveAllWrites,
  stage1,
  validateAndNormalizeApprovalScope,
} from '../src/execpolicy.ts';
import { DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD, createDecider, isSystemOneModel } from '../src/decide.ts';
import { initSystem, saveTree } from '../src/system.ts';
import { types as connectionTypes } from '../src/connections.ts';
import { extractJsonMailRecipients } from '../src/connections/graph.ts';
import type { Entry } from '../src/store.ts';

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

test('no-secret-in-output table: secrets and PII never appear in scrubbed text, sanitized URLs, or safe projections', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const cases: Array<{ name: string; secret: string; output: string }> = [
    { name: 'JWT in scrubText', secret: jwt, output: scrubText(`Authorization: Bearer ${jwt}`).text },
    { name: 'AWS key in scrubText', secret: 'AKIAIOSFODNN7EXAMPLE', output: scrubText('key=AKIAIOSFODNN7EXAMPLE').text },
    { name: 'OpenAI/OpenRouter sk- token', secret: 'sk-proj-secret1234567890abcdef', output: scrubText('token sk-proj-secret1234567890abcdef').text },
    { name: 'SAS sig query param', secret: 'AbCdEfGhIjKlMnOpQrStUvWxYz', output: scrubText('https://blob.core.windows.net/c/f?sig=AbCdEfGhIjKlMnOpQrStUvWxYz').text },
    { name: 'URL query credential value', secret: 'super-secret-otp-999', output: sanitizeUrl('https://portal.example.com/x?verification_code=super-secret-otp-999&sig=AbCdEfGhIjKlMnOpQrStUvWxYz').url },
    {
      name: 'Graph sendMail subject, body, and raw recipient addresses',
      secret: 'cfo@acme.test',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'graph', connectionType: 'graph', method: 'POST',
        mailRecipients: extractJsonMailRecipients({
          message: { subject: 'Confidential payroll Q4', body: { content: 'Salary for Jane Doe is $250,000' }, toRecipients: [{ emailAddress: { address: 'cfo@acme.test' } }] },
        }),
        url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({
          message: { subject: 'Confidential payroll Q4', body: { content: 'Salary for Jane Doe is $250,000' }, toRecipients: [{ emailAddress: { address: 'cfo@acme.test' } }] },
        })),
        bodyComplete: true,
      }).descriptor.safe),
    },
    {
      name: 'Databricks SQL parameter value',
      secret: 'secret-param-101',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'dbx', connectionType: 'databricks', method: 'POST',
        url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'wh1', statement: 'DELETE FROM gl WHERE id = :id', parameters: [{ name: 'id', value: 'secret-param-101' }] })),
        bodyComplete: true,
      }).descriptor.safe),
    },
    {
      name: 'SharePoint DeleteByIds valid selector IDs & metadataType',
      secret: 'record-blue-secret-1',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'sp-svc', connectionType: 'service', method: 'POST',
        url: new URL('https://sp-svc.rf.internal/sites/fin/_api/web/RecycleBin/DeleteByIds'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({ ids: ['record-blue-secret-1'], __metadata: { type: 'SecretMeta99' } })),
        bodyComplete: true,
      }).descriptor.safe),
    },
    {
      name: 'SharePoint DeleteByIds malformed body key',
      secret: 'SecretKey99',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'sp-svc', connectionType: 'service', method: 'POST',
        url: new URL('https://sp-svc.rf.internal/sites/fin/_api/web/RecycleBin/DeleteByIds'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({ SecretKey99: ['id-1'] })),
        bodyComplete: true,
      }).descriptor.safe),
    },
    {
      name: 'SharePoint double-encoded DeleteByIds body',
      secret: 'amb-secret-val',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'sp-svc', connectionType: 'service', method: 'POST',
        url: new URL('https://sp-svc.rf.internal/sites/fin/_api/web/RecycleBin/%2544eleteByIds'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({ SecretAmbKey: ['amb-secret-val'] })),
        bodyComplete: true,
      }).descriptor.safe),
    },
    {
      name: 'SharePoint _vti_bin before _api DeleteByIds',
      secret: 'vti-secret-id',
      output: JSON.stringify(buildApiRequestDescriptor({
        connection: 'sp-svc', connectionType: 'service', method: 'POST',
        url: new URL('https://sp-svc.rf.internal/_vti_bin/client.svc/DeleteByIds/_api/web/lists'),
        headers: { 'content-type': 'application/json' },
        rawBody: Buffer.from(JSON.stringify({ SecretVtiKey: ['vti-secret-id'] })),
        bodyComplete: true,
      }).descriptor.safe),
    },
  ];
  for (const c of cases) {
    assert.equal(c.output.includes(c.secret), false, `secret must not leak in: ${c.name}`);
  }
});

test('API-native semantic extractors: Microsoft Graph, Databricks SQL, and custom Service', () => {
  const mailJson = {
    message: {
      subject: 'Confidential payroll Q4',
      body: { contentType: 'Text', content: 'Salary for Jane Doe is $250,000' },
      toRecipients: [{ emailAddress: { address: 'cfo@acme.test' } }, { emailAddress: { address: 'audit@external.org' } }],
      attachments: [{ name: 'payroll.xlsx' }],
    },
  };
  const { descriptor: mailDesc } = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', mailRecipients: extractJsonMailRecipients(mailJson), seq: 1, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(mailJson)),
    bodyComplete: true,
  });
  assert.equal(mailDesc.safe.actions[0].op, 'graph:sendMail');
  assert.equal(mailDesc.safe.actions[0].details?.recipientCount, 2);
  assert.deepEqual(mailDesc.safe.actions[0].details?.recipientDomains, ['acme.test', 'external.org']);
  assert.equal(mailDesc.safe.actions[0].details?.recipientsComplete, true);
  assert.equal(mailDesc.safe.actions[0].details?.attachmentCount, 1);
  assert.match(String(mailDesc.safe.actions[0].details?.targetDigest), /^[a-f0-9]{64}$/);

  const draft = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 2, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/messages'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ subject: 'Draft' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(draft.safe.actions[0].op, 'graph:draft');

  const patch = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 3, method: 'PATCH',
    url: new URL('https://graph.microsoft.com/v1.0/me/messages/m1'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ isRead: true, categories: ['Processed'] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(patch.safe.actions[0].op, 'graph:mail_patch');
  assert.deepEqual(patch.safe.actions[0].details?.fields, ['isRead', 'categories']);

  const fwNoEtag = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 4, method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1:/book.xlsx:/content'),
    headers: { 'content-type': 'application/octet-stream' },
    rawBody: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    bodyComplete: true,
  }).descriptor;
  assert.equal(fwNoEtag.safe.actions[0].op, 'graph:file_write');
  assert.equal(fwNoEtag.safe.actions[0].details?.hasIfMatch, false);

  const fwWithEtag = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 5, method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1:/book.xlsx:/content'),
    headers: { 'content-type': 'application/octet-stream', 'if-match': '"etag-1"' },
    rawBody: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    bodyComplete: true,
  }).descriptor;
  assert.equal(fwWithEtag.safe.actions[0].details?.hasIfMatch, true);

  const fdel = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 6, method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1'),
    headers: {}, bodyComplete: true,
  }).descriptor;
  assert.equal(fdel.safe.actions[0].op, 'graph:file_delete');

  const excel = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 7, method: 'PATCH',
    url: new URL("https://graph.microsoft.com/v1.0/drives/d1/items/i1/workbook/worksheets/Sheet1/range(address='A1')"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ values: [[100]] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(excel.safe.actions[0].op, 'graph:excel_write');

  // Mailbox anchoring: workbook worksheets or drive folders named "Messages" / "MailFolders" MUST NEVER classify as graph:mail_patch or graph:draft!
  const excelMessagesSheet = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 8, method: 'PATCH',
    url: new URL("https://graph.microsoft.com/v1.0/drives/d1/items/i1/workbook/worksheets/Messages/range(address='A1')"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ values: [['pwned']] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(excelMessagesSheet.safe.actions[0].op, 'graph:excel_write');
  assert.equal(stage1(excelMessagesSheet.safe, () => undefined, { mode: 'enforce' }).action, 'requireApproval');
  assert.equal(stage1(excelMessagesSheet.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graph_excel_write');

  const excelMessagesFolder = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 9, method: 'PATCH',
    url: new URL("https://graph.microsoft.com/v1.0/me/drive/root:/messages/budget.xlsx:/workbook/worksheets('Sheet1')/range(address='A1')"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ values: [['pwned']] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(excelMessagesFolder.safe.actions[0].op, 'graph:excel_write');
  assert.equal(stage1(excelMessagesFolder.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graph_excel_write');

  const driveMessagesPatch = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 10, method: 'PATCH',
    url: new URL('https://graph.microsoft.com/v1.0/me/drive/root:/messages/file.docx:'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ name: 'renamed.docx' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(driveMessagesPatch.safe.actions[0].op, 'graph:PATCH');
  assert.equal(stage1(driveMessagesPatch.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graph_unknown_write');

  const excelPostMessages = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 11, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/workbook/worksheets/Messages'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ name: 'x' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(excelPostMessages.safe.actions[0].op, 'graph:excel_write');

  const userMailMove = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 12, method: 'POST',
    url: new URL("https://graph.microsoft.com/v1.0/users/alice@demo.test/mailFolders('inbox')/messages/m1/move"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ destinationId: 'archive' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(userMailMove.safe.actions[0].op, 'graph:mail_patch');
  assert.equal(stage1(userMailMove.safe, () => undefined, { mode: 'enforce' }).action, 'allow');

  const folderDraft = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 13, method: 'POST',
    url: new URL("https://graph.microsoft.com/v1.0/users/alice@demo.test/mailFolders('drafts')/messages"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ subject: 'Draft' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(folderDraft.safe.actions[0].op, 'graph:draft');

  // Databricks SQL statement classification
  assert.deepEqual(classifySqlStatement('/* comment */ WITH cte AS (SELECT 1) SELECT * FROM fin.gl'), { sqlClass: 'read', statements: ['SELECT'], hasDropOrTruncate: false, hasDelete: false });
  assert.deepEqual(classifySqlStatement('WITH select AS (SELECT 1) DELETE FROM fin.gl'), { sqlClass: 'write', statements: ['DELETE'], hasDropOrTruncate: false, hasDelete: true });
  assert.deepEqual(classifySqlStatement('WITH RECURSIVE a(x) AS (SELECT 1), b AS (SELECT 2) UPDATE fin.gl SET x = 1'), { sqlClass: 'write', statements: ['UPDATE'], hasDropOrTruncate: false, hasDelete: false });
  assert.deepEqual(classifySqlStatement('WITH broken AS (SELECT 1'), { sqlClass: 'unknown', statements: ['UNKNOWN'], hasDropOrTruncate: false, hasDelete: false, hasUnknownStatement: true });
  assert.deepEqual(classifySqlStatement('"SECRET_QUOTED_IDENTIFIER" 123'), { sqlClass: 'unknown', statements: ['UNKNOWN'], hasDropOrTruncate: false, hasDelete: false, hasUnknownStatement: true });
  assert.deepEqual(classifySqlStatement("SELECT 'DROP TABLE x' AS literal"), { sqlClass: 'read', statements: ['SELECT'], hasDropOrTruncate: false, hasDelete: false });
  assert.deepEqual(classifySqlStatement('INSERT INTO fin.gl VALUES (1);'), { sqlClass: 'write', statements: ['INSERT'], hasDropOrTruncate: false, hasDelete: false });
  assert.deepEqual(classifySqlStatement('SELECT 1; DROP TABLE fin.gl'), { sqlClass: 'ddl', statements: ['SELECT', 'DROP'], hasDropOrTruncate: true, hasDelete: false });

  // >16 statements: DROP or DELETE at statement #17 MUST still set full-input flags!
  const cls17Drop = classifySqlStatement(`${'SELECT 1; '.repeat(16)}DROP TABLE fin.gl`);
  assert.equal(cls17Drop.statements.length, 16);
  assert.equal(cls17Drop.hasDropOrTruncate, true);
  const cls17Del = classifySqlStatement(`${'SELECT 1; '.repeat(16)}DELETE FROM fin.gl`);
  assert.equal(cls17Del.statements.length, 16);
  assert.equal(cls17Del.hasDelete, true);

  const dbxRead = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 9, method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'wh123', catalog: 'fin', schema: 'gl', statement: 'SELECT 1' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(dbxRead.safe.actions[0].op, 'databricks:sql_read');
  assert.equal(dbxRead.safe.actions[0].details?.warehouseId, 'wh123');
  assert.equal(dbxRead.safe.actions[0].details?.catalog, 'fin');
  assert.equal(dbxRead.safe.actions[0].details?.schema, 'gl');

  // Custom service
  const svc = buildApiRequestDescriptor({
    connection: 'erp-drop', connectionType: 'service', seq: 10, method: 'POST',
    url: new URL('https://erp-drop.rf.internal/AP/batches/42'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ batchId: 42, lines: [{ amount: 12.5 }] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(svc.safe.actions[0].family, 'service');
  assert.equal(svc.safe.actions[0].op, 'service:POST');
  assert.deepEqual(svc.safe.bodyShape, { batchId: 'number', 'lines[].amount': 'number' });
});

test('Stage-1 execpolicy deterministic rules: method-override escalation/downgrade, destructive writes, and current-epoch approval', () => {
  const downgrade = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 1, method: 'POST',
    url: new URL('https://svc.rf.internal/AP/post'),
    headers: { 'x-http-method-override': 'GET' },
    bodyComplete: true,
  }).descriptor;
  assert.equal(downgrade.safe.isWrite, true);
  assert.equal(downgrade.safe.effectiveMethod, 'POST');
  const d1 = evaluateStage1(downgrade.safe, 'enforce', { approved: false });
  assert.equal(d1.action, 'deny');
  assert.equal(d1.ruleId, 'method_override_downgrade');

  const escalation = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 2, method: 'GET',
    url: new URL('https://svc.rf.internal/AP/item'),
    headers: { 'x-http-method': 'DELETE' },
    bodyComplete: true,
  }).descriptor;
  assert.equal(escalation.safe.isWrite, true);
  assert.equal(escalation.safe.effectiveMethod, 'DELETE');
  const d2 = evaluateStage1(escalation.safe, 'enforce', { approved: false });
  assert.equal(d2.action, 'requireApproval');
  assert.equal(d2.ruleId, 'http_delete');

  const delOverride = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 20, method: 'DELETE',
    url: new URL('https://svc.rf.internal/AP/item'),
    headers: { 'x-http-method-override': 'POST' },
    bodyComplete: true,
  }).descriptor;
  const dDel = evaluateStage1(delOverride.safe, 'enforce', { approved: false });
  assert.equal(dDel.action, 'requireApproval');
  assert.equal(dDel.ruleId, 'http_delete');

  const graphDelOverride = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 21, method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1'),
    headers: { 'x-http-method-override': 'POST' },
    bodyComplete: true,
  }).descriptor;
  assert.equal(graphDelOverride.safe.actions[0].op, 'graph:file_delete');
  const dGraphDel = evaluateStage1(graphDelOverride.safe, 'enforce', { approved: false });
  assert.equal(dGraphDel.action, 'requireApproval');
  assert.equal(dGraphDel.ruleId, 'graph_file_delete');

  assert.equal(parseSemanticMethods('POST', { 'x-http-method': 'DELETE', 'x-method-override': 'PATCH' }).hdrConflict, true);

  // E1 AIS write -> requireApproval without approval, allow with approval
  const e1Extracted = extractSemantic({
    url: new URL('https://erp.example.com/jderest/v2/formservice'),
    sanitizedPath: '/jderest/v2/formservice',
    method: 'POST', effectiveMethod: 'POST', kind: 'http',
    rawHeaders: { 'content-type': 'application/json' }, reqType: 'application/json',
    decodedBuf: Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W', formActions: [{ command: 'DoAction', controlID: '12' }] })),
    bodyComplete: true, transport: 'complete', isWrite: true,
  });
  const e1Safe = {
    descV: 1 as const, redactV: 1 as const, extractorV: 1 as const,
    surface: 'browser' as const, target: { site: 'e1' }, seq: 1, t: new Date().toISOString(),
    kind: 'http' as const, scheme: 'https' as const, authority: 'erp.example.com',
    path: '/jderest/v2/formservice', url: 'https://erp.example.com/jderest/v2/formservice',
    method: 'POST', effectiveMethod: 'POST', methodSource: 'wire' as const, isWrite: true,
    prefixBytes: 100, bodyComplete: true, decodeComplete: true,
    completeness: e1Extracted.completeness, actions: e1Extracted.actions,
  };
  assert.equal(evaluateStage1(e1Safe, 'enforce', { approved: false }).action, 'requireApproval');
  const e1Approved = evaluateStage1(e1Safe, 'enforce', { approved: true, approvalRef: 'c7' });
  assert.equal(e1Approved.action, 'allow');
  assert.equal(e1Approved.approvalRef, 'c7');

  // Databricks DROP -> always deny even with human signoff, including beyond 16-statement display cap!
  const dropDesc = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 3, method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'w1', statement: `${'SELECT 1; '.repeat(16)}DROP TABLE fin.ledger` })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(dropDesc.safe, 'enforce', { approved: true, approvalRef: 'c5' }).action, 'deny');

  // Precedence checks
  const postOverrideDrop = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 21, method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json', 'x-http-method-override': 'PUT' },
    rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'w1', statement: 'DROP TABLE fin.ledger' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(postOverrideDrop.safe, 'enforce', { approved: true, approvalRef: 'c5' }).action, 'deny');

  const delSqlRead = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 22, method: 'DELETE',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json', 'x-http-method-override': 'POST' },
    rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'w1', statement: 'SELECT 1' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(delSqlRead.safe, 'enforce', { approved: false }).ruleId, 'http_delete');

  const unreadApprovedMail = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 23, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json', 'content-length': '200' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read',
  }).descriptor;
  const dUnread = evaluateStage1(unreadApprovedMail.safe, 'enforce', { approved: true, approvalRef: 'c9' });
  assert.equal(dUnread.action, 'deny');
  assert.equal(dUnread.ruleId, 'write_body_not_inspected');

  // Safe verb + method override combined with integrity failure must deny (not downgrade to method_override_escalation)
  const overrideDup = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 23, method: 'GET',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'x-http-method-override': 'POST' },
    rawBody: Buffer.from('{"a":1,"a":2}'), bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(overrideDup.safe, 'shadow', { approved: false }).action, 'deny');
  assert.equal(evaluateStage1(overrideDup.safe, 'shadow', { approved: false }).ruleId, 'write_duplicate_json_keys');

  // Unguarded Graph PUT .../content with prefix timeout (not-read) must deny (not downgrade to escalate)
  const unguardedTimeout = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 23, method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/content'),
    headers: { 'content-type': 'application/octet-stream', 'content-length': '200' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read', transportReasons: ['prefix-timeout'],
  }).descriptor;
  assert.equal(evaluateStage1(unguardedTimeout.safe, 'shadow', { approved: false }).action, 'deny');
  assert.equal(evaluateStage1(unguardedTimeout.safe, 'shadow', { approved: false }).ruleId, 'write_body_not_inspected');

  // Unguarded file overwrite -> escalate
  const unguarded = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 4, method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1:/pack.xlsx:/content'),
    headers: { 'content-type': 'application/octet-stream' },
    rawBody: Buffer.from([1, 2, 3]), bodyComplete: true,
  }).descriptor;
  const dUnguarded = evaluateStage1(unguarded.safe, 'observe', { approved: false });
  assert.equal(dUnguarded.action, 'escalate');
  assert.equal(dUnguarded.ruleId, 'unguarded_overwrite_no_if_match');

  // S5: Truncated >64 KiB service:* streams are allowed while duplicate keys, not-read, DELETE, ambiguous paths, and /jderest/ remain protected
  const svcBinTrunc = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 24, method: 'PUT',
    url: new URL('https://dms.rf.internal/ftp/LFS/report.pdf'),
    headers: { 'content-type': 'application/pdf', 'content-length': '300000' },
    rawBody: Buffer.from('%PDF-1.4\n' + 'x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
  }).descriptor;
  const dSvcBin = evaluateStage1(svcBinTrunc.safe, 'enforce', { approved: false });
  assert.equal(dSvcBin.action, 'allow');
  assert.equal(dSvcBin.ruleId, 'allow_service_stream');

  // R6-6: Truncated JSON and JSON-like streams MUST NOT qualify for allow_service_stream (service JSON writes buffer up to 32 MB instead)
  const svcJsonTrunc = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 25, method: 'POST',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-length': '300000' },
    rawBody: Buffer.from('{"rows":[' + '{"a":1},'.repeat(200)),
    bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
  }).descriptor;
  const dSvcJson = evaluateStage1(svcJsonTrunc.safe, 'enforce', { approved: false });
  assert.equal(dSvcJson.action, 'deny');
  assert.equal(dSvcJson.ruleId, 'write_incomplete_body');

  const svcTextJsonTrunc = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 251, method: 'POST',
    url: new URL('https://dms.rf.internal/api/v1/gql'),
    headers: { 'content-type': 'text/plain', 'content-length': '300000' },
    rawBody: Buffer.from('{"extensions":{"persistedQuery":{"version":1}},"variables":{"pad":"' + 'x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
  }).descriptor;
  assert.equal(evaluateStage1(svcTextJsonTrunc.safe, 'enforce', { approved: false }).action, 'deny');
  assert.equal(evaluateStage1(svcTextJsonTrunc.safe, 'enforce', { approved: false }).ruleId, 'write_incomplete_body');

  // R7-1 & Neon-1: application/octet-stream with JSON bytes, whitespace-only prefix, and truncated gzip MUST all fail closed (never allow_service_stream)
  for (const [label, ct, enc, raw] of [
    ['octet-stream JSON bytes', 'application/octet-stream', undefined, Buffer.from('{"extensions":{"persistedQuery":{"version":1}},"pad":"' + 'x'.repeat(1024))],
    ['octet-stream whitespace-only prefix', 'application/octet-stream', undefined, Buffer.from(' '.repeat(1024))],
    ['text/plain BOM + whitespace prefix', 'text/plain', undefined, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(' \t\r\n'.repeat(256))])],
    ['truncated gzip non-JSON', 'text/plain', 'gzip', gzipSync(Buffer.from('{"extensions":{"persistedQuery":{"version":1}}}')).subarray(0, 20)],
  ] as const) {
    const d = buildApiRequestDescriptor({
      connection: 'dms', connectionType: 'service', seq: 252, method: 'POST',
      url: new URL('https://dms.rf.internal/api/v1/gql'),
      headers: { 'content-type': ct, ...(enc && { 'content-encoding': enc }), 'content-length': '300000' },
      rawBody: raw, bodyComplete: false, transport: 'truncated', transportReasons: ['prefix-only'],
    }).descriptor;
    const dec = evaluateStage1(d.safe, 'enforce', { approved: false });
    assert.equal(dec.action, 'deny', label);
    assert.equal(dec.ruleId, 'write_incomplete_body', label);
  }

  // Defense in depth: graphqlOp mixed/persisted with empty actions[] still escalates (never allow_write_observed)
  const emptyActionMixed = {
    ...svcBinTrunc.safe,
    reqType: 'application/graphql',
    bodyComplete: true,
    decodeComplete: true,
    completeness: { transport: 'complete' as const, decode: 'complete' as const, extract: 'opaque' as const },
    actions: [],
    graphqlOp: 'mixed' as const,
  };
  assert.equal(evaluateStage1(emptyActionMixed, 'enforce', { approved: false }).action, 'escalate');
  assert.equal(evaluateStage1(emptyActionMixed, 'enforce', { approved: false }).ruleId, 'graphql_mixed_operation');

  // R8-1: Complete JSON objects/arrays labeled application/octet-stream MUST still parse for persistedQuery & dupKeys
  for (const ct of ['application/json', 'application/octet-stream'] as const) {
    const pq = buildApiRequestDescriptor({
      connection: 'dms', connectionType: 'service', seq: 253, method: 'POST',
      url: new URL('https://dms.rf.internal/api/v1/gql'),
      headers: { 'content-type': ct },
      rawBody: Buffer.from(JSON.stringify({ extensions: { persistedQuery: { version: 1, sha256Hash: 'deadbeef' } } })),
      bodyComplete: true, transport: 'complete',
    }).descriptor;
    assert.equal(evaluateStage1(pq.safe, 'enforce', { approved: false }).action, 'escalate', `persistedQuery under ${ct}`);
    assert.equal(evaluateStage1(pq.safe, 'enforce', { approved: false }).ruleId, 'graphql_persisted_unknown', `persistedQuery under ${ct}`);

    const dk = buildApiRequestDescriptor({
      connection: 'dms', connectionType: 'service', seq: 254, method: 'POST',
      url: new URL('https://dms.rf.internal/AP/batch'),
      headers: { 'content-type': ct },
      rawBody: Buffer.from('{"a":1,"a":2}'),
      bodyComplete: true, transport: 'complete',
    }).descriptor;
    assert.equal(evaluateStage1(dk.safe, 'enforce', { approved: false }).action, 'deny', `dupKeys under ${ct}`);
    assert.equal(evaluateStage1(dk.safe, 'enforce', { approved: false }).ruleId, 'write_duplicate_json_keys', `dupKeys under ${ct}`);
  }

  // R8-8: Wire or effective DELETE on /graphql MUST reach http_delete requireApproval (never downgrade to GraphQL escalate)
  const delGraphql = {
    ...svcBinTrunc.safe,
    surface: 'browser' as const,
    method: 'DELETE',
    effectiveMethod: 'DELETE',
    path: '/graphql',
    url: 'https://app.example/graphql',
    bodyComplete: true,
    decodeComplete: true,
    completeness: { transport: 'complete' as const, decode: 'none' as const, extract: 'opaque' as const },
    actions: [{ family: 'graphql', op: 'graphql:mixed', resource: '/graphql', coverage: 'unknown' as const }],
    graphqlOp: 'mixed' as const,
  };
  assert.equal(evaluateStage1(delGraphql, 'enforce', { approved: false }).action, 'requireApproval');
  assert.equal(evaluateStage1(delGraphql, 'enforce', { approved: false }).ruleId, 'http_delete');

  // R9-3: Wire DELETE + effective PUT on unguarded graph:file_write MUST reach http_delete requireApproval (never downgrade to unguarded_overwrite_no_if_match escalate)
  const delGraphWrite = {
    ...svcBinTrunc.safe,
    method: 'DELETE',
    effectiveMethod: 'PUT',
    path: '/v1.0/drives/d1/items/i1/content',
    url: 'https://graph.microsoft.com/v1.0/drives/d1/items/i1/content',
    bodyComplete: true,
    decodeComplete: true,
    completeness: { transport: 'complete' as const, decode: 'none' as const, extract: 'complete' as const },
    actions: [{ family: 'graph', op: 'graph:file_write', resource: '/v1.0/drives/d1/items/i1/content', details: { hasIfMatch: false, hasIfNoneMatchStar: false }, coverage: 'complete' as const }],
  };
  assert.equal(evaluateStage1(delGraphWrite, 'enforce', { approved: false }).action, 'requireApproval');
  assert.equal(evaluateStage1(delGraphWrite, 'enforce', { approved: false }).ruleId, 'http_delete');

  // R10-1: Mailbox permanentDelete MUST classify as graph:file_delete (requireApproval) even with effective PATCH
  const permDelPatch = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 255, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/messages/m1/permanentDelete'),
    headers: { 'x-method-override': 'PATCH' },
    rawBody: Buffer.alloc(0), bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(permDelPatch.safe.actions[0].op, 'graph:file_delete');
  assert.equal(evaluateStage1(permDelPatch.safe, 'enforce', { approved: false }).action, 'requireApproval');
  assert.equal(evaluateStage1(permDelPatch.safe, 'enforce', { approved: false }).ruleId, 'graph_file_delete');

  const svcDupKeys = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 26, method: 'POST',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from('{"a":1,"a":2}'),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(evaluateStage1(svcDupKeys.safe, 'enforce', { approved: false }).ruleId, 'write_duplicate_json_keys');
  assert.equal(evaluateStage1(svcDupKeys.safe, 'enforce', { approved: false }).action, 'deny');

  // Compressed API writes (Content-Encoding: gzip) must be decompressed for dupKeys/semantic inspection and fail closed on corrupt/unknown encodings
  const svcGzipDup = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 261, method: 'POST',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    rawBody: gzipSync(Buffer.from('{"a":1,"a":2}')),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(evaluateStage1(svcGzipDup.safe, 'enforce', { approved: false }).action, 'deny');
  assert.equal(evaluateStage1(svcGzipDup.safe, 'enforce', { approved: false }).ruleId, 'write_duplicate_json_keys');

  const svcGzipCorrupt = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 262, method: 'POST',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    rawBody: Buffer.from('not-valid-gzip'),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(svcGzipCorrupt.safe.completeness.decode, 'error');
  assert.equal(evaluateStage1(svcGzipCorrupt.safe, 'enforce', { approved: false }).action, 'deny');
  assert.equal(evaluateStage1(svcGzipCorrupt.safe, 'enforce', { approved: false }).ruleId, 'write_incomplete_body');

  const svcUnknownEnc = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 263, method: 'POST',
    url: new URL('https://dms.rf.internal/AP/batch'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip, br' },
    rawBody: Buffer.from('{"a":1}'),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(svcUnknownEnc.safe.completeness.decode, 'error');
  assert.equal(evaluateStage1(svcUnknownEnc.safe, 'enforce', { approved: false }).action, 'deny');

  const e1GzipWrite = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', seq: 264, method: 'POST',
    url: new URL('https://erp.rf.internal/jderest/v2/formservice'),
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    rawBody: gzipSync(Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' }))),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(evaluateStage1(e1GzipWrite.safe, 'enforce', { approved: false }).action, 'requireApproval');
  assert.equal(evaluateStage1(e1GzipWrite.safe, 'enforce', { approved: false }).ruleId, 'e1_ais_write');

  const svcNotRead = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 27, method: 'PUT',
    url: new URL('https://dms.rf.internal/ftp/LFS/slow.pdf'),
    headers: { 'content-type': 'application/pdf', 'content-length': '300000' },
    rawBody: undefined, bodyComplete: false, transport: 'not-read', transportReasons: ['prefix-timeout'],
  }).descriptor;
  assert.equal(evaluateStage1(svcNotRead.safe, 'enforce', { approved: false }).ruleId, 'write_body_not_inspected');
  assert.equal(evaluateStage1(svcNotRead.safe, 'enforce', { approved: false }).action, 'deny');

  const svcDelTrunc = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 28, method: 'DELETE',
    url: new URL('https://dms.rf.internal/ftp/LFS/old.pdf'),
    headers: { 'content-length': '100000' },
    rawBody: Buffer.from('x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated',
  }).descriptor;
  assert.equal(evaluateStage1(svcDelTrunc.safe, 'enforce', { approved: false }).ruleId, 'http_delete');
  assert.equal(evaluateStage1(svcDelTrunc.safe, 'enforce', { approved: false }).action, 'requireApproval');

  const svcAmbigPath = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 29, method: 'PUT',
    url: new URL('https://dms.rf.internal/ftp/%252e%252e/x.pdf'),
    headers: { 'content-type': 'application/pdf', 'content-length': '300000' },
    rawBody: Buffer.from('%PDF-1.4\n' + 'x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated',
  }).descriptor;
  assert.equal(evaluateStage1(svcAmbigPath.safe, 'enforce', { approved: false }).action, 'deny');

  const svcJderestTrunc = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', seq: 30, method: 'POST',
    url: new URL('https://erp.rf.internal/jderest/v2/formservice'),
    headers: { 'content-type': 'application/json', 'content-length': '300000' },
    rawBody: Buffer.from('{"formName":"P0411_W0411A","formServiceAction":"W","pad":"' + 'x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated',
  }).descriptor;
  assert.notEqual(evaluateStage1(svcJderestTrunc.safe, 'enforce', { approved: false }).action, 'allow');

  // SharePoint PUT without If-Match and persisted/mixed GraphQL MUST deny on body-integrity failures before escalating!
  const spPutDup = buildApiRequestDescriptor({
    connection: 'sp', connectionType: 'service', seq: 31, method: 'PUT',
    url: new URL("https://sp.rf.internal/_api/web/lists/getbytitle('Docs')/items(1)"),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from('{"Title":"a","Title":"b"}'),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  const dSpPutDup = stage1(spPutDup.safe, () => undefined, { mode: 'shadow' });
  assert.equal(dSpPutDup.action, 'deny');
  assert.equal(dSpPutDup.ruleId, 'write_duplicate_json_keys');

  const spPutTrunc = buildApiRequestDescriptor({
    connection: 'sp', connectionType: 'service', seq: 32, method: 'PUT',
    url: new URL("https://sp.rf.internal/_api/web/lists/getbytitle('Docs')/items(1)"),
    headers: { 'content-type': 'application/octet-stream', 'content-length': '200000' },
    rawBody: Buffer.from('x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated',
  }).descriptor;
  const dSpPutTrunc = stage1(spPutTrunc.safe, () => undefined, { mode: 'shadow' });
  assert.equal(dSpPutTrunc.action, 'deny');
  assert.equal(dSpPutTrunc.ruleId, 'write_incomplete_body');

  // API service GraphQL classification via buildApiRequestDescriptor (persisted, mixed, dupKeys, truncated, clean query; ordinary search stays service:POST)
  const gqlPersisted = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 33, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ operationName: 'GetSecret', extensions: { persistedQuery: { version: 1, sha256Hash: 'abc' } } })),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(gqlPersisted.safe.actions[0].family, 'graphql');
  assert.equal(gqlPersisted.safe.graphqlOp, 'persisted');
  assert.equal(stage1(gqlPersisted.safe, () => undefined, { mode: 'enforce' }).action, 'escalate');
  assert.equal(stage1(gqlPersisted.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graphql_persisted_unknown');

  const gqlDup = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 34, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from('{"extensions":{"persistedQuery":{"version":1}},"a":1,"a":2}'),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  const dGqlDup = stage1(gqlDup.safe, () => undefined, { mode: 'shadow' });
  assert.equal(dGqlDup.action, 'deny');
  assert.equal(dGqlDup.ruleId, 'write_duplicate_json_keys');

  const gqlMixed = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 35, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ query: 'query A { a } mutation B { b }' })),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(gqlMixed.safe.graphqlOp, 'mixed');
  assert.equal(stage1(gqlMixed.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graphql_mixed_operation');

  const gqlRead = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 36, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ query: 'query GetInvoices { invoices { id } }' })),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(gqlRead.safe.graphqlOp, 'query');
  assert.equal(stage1(gqlRead.safe, () => undefined, { mode: 'enforce' }).ruleId, 'allow_graphql_query');

  const gqlTrunc = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 37, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/octet-stream', 'content-length': '200000' },
    rawBody: Buffer.from('x'.repeat(1024)),
    bodyComplete: false, transport: 'truncated',
  }).descriptor;
  assert.equal(stage1(gqlTrunc.safe, () => undefined, { mode: 'enforce' }).action, 'deny');

  const svcSearch = buildApiRequestDescriptor({
    connection: 'dms', connectionType: 'service', seq: 38, method: 'POST',
    url: new URL('https://dms.rf.internal/api/search'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ query: 'invoice 123' })),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(svcSearch.safe.actions[0].family, 'service');
  assert.equal(stage1(svcSearch.safe, () => undefined, { mode: 'enforce' }).ruleId, 'allow_write_observed');

  // Mixed Apollo batch [inlineQuery, persistedQuery] on a non-/graphql path MUST still classify as graphql:mixed (escalate)!
  const gqlMixedBatch = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 39, method: 'POST',
    url: new URL('https://svc.rf.internal/api/v1/gql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify([
      { query: 'query Ping { __typename }' },
      { operationName: 'DeleteAll', extensions: { persistedQuery: { version: 1, sha256Hash: 'deadbeef' } } },
    ])),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.equal(gqlMixedBatch.safe.actions[0].family, 'graphql');
  assert.equal(gqlMixedBatch.safe.graphqlOp, 'mixed');
  assert.equal(stage1(gqlMixedBatch.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graphql_mixed_operation');

  // Malformed unterminated GraphQL string with escaped quotes must run in linear time and classify as mixed (no ReDoS!)
  const t0Gql = performance.now();
  const gqlUnterm = buildApiRequestDescriptor({
    connection: 'svc', connectionType: 'service', seq: 40, method: 'POST',
    url: new URL('https://svc.rf.internal/graphql'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ query: 'query Q { a(x: "' + '\\"'.repeat(20_000) })),
    bodyComplete: true, transport: 'complete',
  }).descriptor;
  assert.ok(performance.now() - t0Gql < 200, 'GraphQL scanner must stay linear on unterminated escaped quotes');
  assert.equal(gqlUnterm.safe.graphqlOp, 'mixed');
  assert.equal(stage1(gqlUnterm.safe, () => undefined, { mode: 'enforce' }).ruleId, 'graphql_mixed_operation');

  // Current-epoch approval check: structured scope, workspace binding, owner authority, and single-use consumption
  const mailObj1 = { message: { toRecipients: [{ emailAddress: { address: 'cfo@acme.test' } }] } };
  const mailDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', mailRecipients: extractJsonMailRecipients(mailObj1), seq: 50, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(mailObj1)), bodyComplete: true,
  }).descriptor;
  const mailObj2 = { message: { toRecipients: [{ emailAddress: { address: 'ceo@competitor.test' } }] } };
  const competitorMail = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', mailRecipients: extractJsonMailRecipients(mailObj2), seq: 51, method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(mailObj2)), bodyComplete: true,
  }).descriptor;
  const fileDelDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 52, method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/drives/b1/items/01ABC'),
    headers: {}, bodyComplete: true,
  }).descriptor;

  const badLog: Entry[] = [
    { seq: 1, at: '2026-11-01T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-01T00:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'May I rename the draft summary?', run: 1 },
    { seq: 3, at: '2026-11-01T00:02:00Z', by: 'viewer@x.test', op: 'signoff', on: 2, text: 'Sure' },
  ];
  assert.equal(findCurrentEpochApproval(badLog, { owner: 'alice@demo.test', workspace: 'w', safe: mailDesc.safe }).approved, false);
  assert.equal(findCurrentEpochApproval(badLog, { owner: 'alice@demo.test', workspace: 'w', safe: fileDelDesc.safe }).approved, false);

  const log: Entry[] = [
    { seq: 1, at: '2026-11-01T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-01T00:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'Send mail', run: 1, execpolicy: { action: 'graph:sendMail', domains: ['acme.test'], workspace: 'w', maxUses: 1 } },
    { seq: 3, at: '2026-11-01T00:02:00Z', by: 'viewer@x.test', op: 'signoff', on: 2, text: 'Viewer cannot approve' },
    { seq: 4, at: '2026-11-01T00:02:30Z', by: 'alice@demo.test', op: 'signoff', on: 2, text: 'Owner approved' },
    { seq: 5, at: '2026-11-01T00:03:00Z', by: 'server', op: 'authority', owner: 'bob@demo.test', epoch: 2, workspace: 'w' },
  ];
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 3, owner: 'alice@demo.test', workspace: 'w', safe: mailDesc.safe }).approved, false);
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 4, owner: 'alice@demo.test', workspace: 'w', safe: mailDesc.safe }).approved, true);
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 4, owner: 'alice@demo.test', workspace: 'w', safe: mailDesc.safe }).approvalRef, 'c2');
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 4, owner: 'alice@demo.test', workspace: 'other-ws', safe: mailDesc.safe }).approved, false);
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 4, owner: 'alice@demo.test', workspace: 'w', safe: competitorMail.safe }).approved, false);
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 4, owner: 'alice@demo.test', workspace: 'w', safe: fileDelDesc.safe }).approved, false);
  assert.equal(findCurrentEpochApproval(log, { uptoSeq: 5, owner: 'bob@demo.test', workspace: 'w', safe: mailDesc.safe }).approved, false);
  log.push(
    { seq: 6, at: '2026-11-01T00:04:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'Send mail in epoch 2', run: 2, execpolicy: { action: 'graph:sendMail', domains: ['acme.test'], workspace: 'w', maxUses: 1 } },
    { seq: 7, at: '2026-11-01T00:05:00Z', by: 'bob@demo.test', op: 'signoff', on: 6, text: 'OK' },
  );
  assert.equal(findCurrentEpochApproval(log, { owner: 'bob@demo.test', workspace: 'w', safe: mailDesc.safe }).approvalRef, 'c6');
  log.push({ seq: 8, at: '2026-11-01T00:05:10Z', by: 'agent', op: 'send', run: 2, name: 'graph', method: 'POST', path: '/v1.0/me/sendMail', approvalRef: 'c6', decisionId: 'd' });
  assert.equal(findCurrentEpochApproval(log, { owner: 'bob@demo.test', workspace: 'w', safe: mailDesc.safe }).approved, false);
});

test('Spark SQL lexer fail-closed, Graph/SharePoint/E1 rule coverage, and RFC 9110 If-Match', () => {
  // Spark SqlBaseLexer comment/CR/nesting/raw-string attacks NEVER classify as read and DENY unconditionally!
  for (const sql of [
    '/* /* */ SELECT 1 -- */\rDROP TABLE prod.finance.gl',
    '-- a\\\nSELECT 1 -- x\rDROP TABLE t',
    '-- x\rDROP TABLE t',
    "SELECT r'\\' ; DROP TABLE t; --'",
    'SELECT `a\\` ; DROP TABLE x -- `',
    'FROM src INSERT OVERWRITE TABLE prod.gl SELECT *',
    'INSERT INTO prod.gl REPLACE WHERE period = 1 SELECT 1',
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
    'WITH a AS (SELECT 1 AS id) MERGE INTO t USING a ON t.id = a.id WHEN MATCHED THEN DELETE',
    '   \t\n  ',
    '-- a\\\nSELECT 1',
    '/* unclosed comment',
    'INSERT INTO staging VALUES (1); FOOBAR baz',
    'INSERT INTO staging VALUES (1); 123',
  ]) {
    const cls = classifySqlStatement(sql);
    assert.notEqual(cls.sqlClass, 'read', `attack/ambiguous SQL must never classify as read: ${sql}`);
    const desc = buildApiRequestDescriptor({
      connection: 'dbx', connectionType: 'databricks', seq: 1, method: 'POST',
      url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'w1', statement: sql })),
      bodyComplete: true,
    }).descriptor;
    const dec = evaluateStage1(desc.safe, 'enforce', { approved: true, approvalRef: 'c1' });
    assert.equal(dec.action, 'deny', `SQL must deny unconditionally: ${sql}`);
  }
  assert.equal(classifySqlStatement('SELECT `col``name` FROM t').sqlClass, 'read');

  // Graph permanentDelete (including keyed OData)
  for (const path of [
    '/v1.0/drives/d1/items/i1/permanentDelete',
    "/v1.0/me/messages('AAMk123')/permanentDelete",
    "/v1.0/users/u1/mailFolders('inbox')/messages('m1')/permanentDelete",
  ]) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', seq: 2, method: 'POST',
      url: new URL(`https://graph.microsoft.com${path}`), headers: {}, bodyComplete: true,
    }).descriptor;
    assert.equal(d.safe.actions[0].op, 'graph:file_delete');
    assert.equal(evaluateStage1(d.safe, 'enforce', { approved: false }).ruleId, 'graph_file_delete');
  }

  // SharePoint recycle() / percent-encoded %72ecycle() / $batch vs /sites/$batch/
  for (const spPath of [
    "/sites/fin/_api/web/lists/getbytitle('Docs')/items(1)/recycle()",
    '/sites/fin/_api/web/lists/items(1)/%72ecycle()',
    '/sites/$batch/_api/web/RecycleBin/DeleteByIds',
    '/v1.0/_api/web/RecycleBin/DeleteByIds',
  ]) {
    const d = buildApiRequestDescriptor({
      connection: 'sp-svc', connectionType: 'service', seq: 3, method: 'POST',
      url: new URL(`https://sp-svc.rf.internal${spPath}`),
      headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
    }).descriptor;
    assert.equal(d.safe.actions[0].family, 'sharepoint');
    assert.equal(d.safe.actions[0].op, 'sharepoint:delete');
  }
  const realBatch = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', seq: 4, method: 'POST',
    url: new URL('https://sp-svc.rf.internal/sites/fin/_api/$batch'),
    headers: { 'content-type': 'multipart/mixed; boundary=b1' },
    rawBody: Buffer.from('--b1--\r\n'), bodyComplete: true,
  }).descriptor;
  assert.equal(realBatch.safe.actions[0].op, 'sharepoint:batch');

  // SharePoint CSOM ProcessQuery (client.svc & /_api alias, direct & mounted) and SOAP /_vti_bin/*.asmx writes MUST deny as opaque batch;
  // SharePoint PATCH (wire & X-HTTP-Method) MUST requireApproval like MERGE!
  for (const [u, up] of [
    ['https://sp-svc.rf.internal/sites/fin/_vti_bin/client.svc/ProcessQuery', undefined],
    ['https://sp-vti.rf.internal/client.svc/ProcessQuery', '/sites/fin/_vti_bin/client.svc/ProcessQuery'],
    ['https://sp-svc.rf.internal/sites/fin/_api/ProcessQuery', undefined],
    ['https://sp-api.rf.internal/ProcessQuery', '/sites/fin/_api/ProcessQuery'],
    ['https://sp-svc.rf.internal/sites/fin/_vti_bin/Lists.asmx', undefined],
    ['https://sp-svc.rf.internal/sites/fin/_vti_bin/Sites.asmx', undefined],
    ['https://sp-svc.rf.internal/sites/fin/_vti_bin/owssvr.dll', undefined],
  ] as const) {
    const csom = buildApiRequestDescriptor({
      connection: 'sp-svc', connectionType: 'service', seq: 41, method: 'POST',
      upstreamPathname: up,
      url: new URL(u),
      headers: { 'content-type': 'text/xml' },
      rawBody: Buffer.from('<Request><Actions><Method Name="DeleteObject"/></Actions></Request>'), bodyComplete: true,
    }).descriptor;
    assert.equal(csom.safe.actions[0].op, 'sharepoint:batch', u);
    assert.equal(stage1(csom.safe, () => undefined, { mode: 'shadow' }).action, 'deny', u);
    assert.equal(stage1(csom.safe, () => undefined, { mode: 'shadow' }).ruleId, 'sharepoint_opaque_batch', u);
  }
  const wsdlGet = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', seq: 411, method: 'GET',
    url: new URL('https://sp-svc.rf.internal/sites/fin/_vti_bin/Lists.asmx?WSDL'),
    headers: {}, bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(wsdlGet.safe, () => undefined, { mode: 'enforce' }).action, 'allow');

  for (const [method, headers] of [
    ['PATCH', { 'content-type': 'application/json' }],
    ['POST', { 'content-type': 'application/json', 'x-http-method': 'PATCH' }],
  ] as const) {
    const spPatch = buildApiRequestDescriptor({
      connection: 'sp-svc', connectionType: 'service', seq: 42, method,
      url: new URL("https://sp-svc.rf.internal/sites/fin/_api/web/lists/getbytitle('Invoices')/items(5)"),
      headers,
      rawBody: Buffer.from(JSON.stringify({ Title: 'Modified' })), bodyComplete: true,
    }).descriptor;
    assert.equal(stage1(spPatch.safe, () => undefined, { mode: 'shadow' }).action, 'requireApproval', method);
    assert.equal(stage1(spPatch.safe, () => undefined, { mode: 'shadow' }).ruleId, 'sharepoint_destructive_write', method);
  }

  // Double-encoded write escalates; GET with %2F remains allowed
  const doubleEnc = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', seq: 5, method: 'POST',
    url: new URL('https://sp-svc.rf.internal/sites/fin/_api/web/lists/items(1)/%2572ecycle()'),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(doubleEnc.safe, 'enforce', { approved: true, approvalRef: 'c2' }).ruleId, 'write_opaque_payload');

  const spGet = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', seq: 6, method: 'GET',
    url: new URL("https://sp-svc.rf.internal/sites/fin/_api/web/GetFolderByServerRelativeUrl('%2Fsites%2Ffin')"),
    headers: {}, bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(spGet.safe, 'enforce', { approved: false }).action, 'allow');

  // RFC 9110 If-Match
  assert.equal(hasStrongIfMatch({ 'if-match': '"a,b"' }), true);
  assert.equal(hasStrongIfMatch({ 'if-match': '"v1", "v2"' }), true);
  assert.equal(hasStrongIfMatch({ 'if-match': '"bad tag"' }), false);
  assert.equal(hasStrongIfMatch({ 'if-match': '"bad\ttag"' }), false);
  assert.equal(hasStrongIfMatch({ 'if-match': 'W/"1"' }), false);
  assert.equal(hasStrongIfMatch({ 'if-match': '*' }), false);
  assert.equal(hasStrongIfMatch({ 'if-match': '"v1",' }), false);

  // Wide SELECT params never hit canonical node limit; wide MERGE ... THEN DELETE still denies
  const wideSelect = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 7, method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({
      warehouse_id: 'wh1', statement: 'SELECT * FROM prod.gl WHERE id IN (:p0)',
      parameters: Array.from({ length: 150 }, (_, i) => ({ name: `p${i}`, value: String(i), type: 'INT' })),
    })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(wideSelect.safe, 'enforce', { approved: false }).ruleId, 'allow_databricks_sql_read');

  const wideMerge = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', seq: 8, method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({
      warehouse_id: 'wh1', statement: 'MERGE INTO prod.gl t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
      parameters: Array.from({ length: 200 }, (_, i) => ({ name: `p${i}`, value: String(i), type: 'INT' })),
    })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(evaluateStage1(wideMerge.safe, 'enforce', { approved: true, approvalRef: 'c2' }).ruleId, 'databricks_destructive_ddl');
});

test('Approval scope validation, digest binding, E1 per-form batch binding, and SharePoint DeleteByIds binding', () => {
  const conns = [{ name: 'sp-svc', type: 'service' }, { name: 'graph', type: 'graph' }];

  // Distinct item IDs produce distinct digests even when sanitized display paths match
  const fileA = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 1, method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/me/drive/items/01BYE5RZ6QN3K4L8M9N2P5Q7'),
    headers: {}, bodyComplete: true,
  }).descriptor;
  const fileB = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 2, method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/me/drive/items/01K7QW2M4X9B1C3D5F7H8J2Z9'),
    headers: {}, bodyComplete: true,
  }).descriptor;
  assert.equal(fileA.safe.path, fileB.safe.path);
  assert.notEqual(fileA.safe.actions[0].details?.targetDigest, fileB.safe.actions[0].details?.targetDigest);

  // Query, port, trailing slash, and non-Graph case all change targetDigest
  const q1 = computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', rawPathname: '/AP/records', rawSearch: '?id=5' });
  const q2 = computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', rawPathname: '/AP/records', rawSearch: '?all=true' });
  const qPort = computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', port: 8443, rawPathname: '/AP/records', rawSearch: '?id=5' });
  const qSlash = computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', rawPathname: '/AP/records/', rawSearch: '?id=5' });
  assert.notEqual(q1, q2);
  assert.notEqual(q1, qPort);
  assert.notEqual(q1, qSlash);
  assert.notEqual(
    computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', rawPathname: '/V1.0/records' }),
    computeTargetDigest({ surface: 'api', connectionType: 'service', host: 'erp.rf.internal', rawPathname: '/v1.0/records' }),
  );
  assert.notEqual(
    computeSqlContextDigest({ sql: 'DELETE FROM t' }),
    computeSqlContextDigest({ sql: 'DELETE FROM t', parameters: null }),
  );

  // Invalid scopes rejected 400
  const over63 = `${'a'.repeat(64)}.example.com`;
  for (const bad of [
    { action: 'graph:excel_write', target: '/v1.0' },
    { action: 'graph:file_delete', target: '/v1.0/me/drive/items/[REDACTED:seg]' },
    { action: 'graph:sendMail', domains: ['*.evil.test'] },
    { action: 'graph:sendMail', domains: ['ok.test'], maxUses: 100 },
    { action: 'graph:sendMail', domains: ['ok.test'], workspace: 'other-ws' },
    { action: 'graph:sendMail', domains: ['ok.test'], host: 'graph.microsoft.com' },
    { action: 'databricks:sql', sql: 'DROP TABLE t', warehouseId: 'wh1' },
    { action: 'databricks:sql', sql: 'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', warehouseId: 'wh1' },
    { action: 'databricks:sql', sql: 'DELETE FROM t WHERE id = 1', host: 'adb-1.azuredatabricks.net' },
    { action: 'e1_ais_write', target: 'P0411_W0411A', port: 8443 },
    { action: 'e1_ais_write', target: 'P0411_W0411A', host: over63 },
    { action: 'e1_ais_write', target: 'P0411_W0411A', site: 'e1', connection: 'e1-svc' },
    { action: 'sharepoint_destructive_write', host: 'tenant.sharepoint.com', site: 'sp', target: '/sites/fin/_api/web/RecycleBin/DeleteByIds' },
    { action: 'http_delete', connection: 'sp-svc', target: '/sites/fin/_api/web/lists/items(1)' },
    { action: 'http_delete', connection: 'sp-svc', target: '/api/items/1', host: 'other.example.com' },
    { action: 'http_delete', connection: 'sp-svc', target: '/api/items/1', host: 'sp-svc.rf.internal', port: 8443 },
  ]) {
    assert.throws(
      () => validateAndNormalizeApprovalScope(bad, { workspace: 'w', connections: conns }),
      (err: any) => err?.status === 400,
      `rejects invalid scope: ${JSON.stringify(bad)}`,
    );
  }

  // excel_write approval NEVER unlocks HTTP DELETE on same workbook path
  const xlPath = '/v1.0/drives/d1/items/i1/workbook/worksheets/Sheet1';
  const xlScope = validateAndNormalizeApprovalScope({ action: 'graph:excel_write', target: xlPath, maxUses: 1 }, { workspace: 'w' });
  const xlLog: Entry[] = [
    { seq: 1, at: '2026-11-27T01:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-27T01:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'Update sheet', execpolicy: xlScope },
    { seq: 3, at: '2026-11-27T01:02:00Z', by: 'alice@demo.test', op: 'signoff', on: 2, text: 'Ok' },
  ];
  const xlDel = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 2, method: 'DELETE',
    url: new URL(`https://graph.microsoft.com${xlPath}`), headers: {}, bodyComplete: true,
  }).descriptor;
  assert.equal(findCurrentEpochApproval(xlLog, { owner: 'alice@demo.test', workspace: 'w', safe: xlDel.safe }).approved, false);

  // E1 host/port authority & batch per-form binding + malformed payload escalation
  const e1Scope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', host: 'erp-a.example.com', port: 443, site: 'e1' }, { workspace: 'w' });
  const e1Log: Entry[] = [
    { seq: 1, at: '2026-11-27T01:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-27T01:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'Post on ERP A', execpolicy: e1Scope },
    { seq: 3, at: '2026-11-27T01:02:00Z', by: 'alice@demo.test', op: 'signoff', on: 2, text: 'Ok' },
  ];
  const mkE1Safe = (authority: string, body: unknown, ep = '/jderest/v2/formservice', scheme: 'https' | 'http' = 'https') => {
    const ext = extractSemantic({
      url: new URL(`${scheme}://${authority}${ep}`), sanitizedPath: ep,
      method: 'POST', effectiveMethod: 'POST', kind: 'http', rawHeaders: { 'content-type': 'application/json' },
      reqType: 'application/json', decodedBuf: Buffer.from(JSON.stringify(body)),
      bodyComplete: true, transport: 'complete', isWrite: true,
    });
    return {
      descV: 1 as const, redactV: 1 as const, extractorV: 1 as const, surface: 'browser' as const, target: { site: 'e1' },
      seq: 1, t: '', kind: 'http' as const, scheme, authority, path: ep, url: `${scheme}://${authority}${ep}`,
      method: 'POST', effectiveMethod: 'POST', methodSource: 'wire' as const, isWrite: true, prefixBytes: 50,
      bodyComplete: true, decodeComplete: true, completeness: ext.completeness, actions: ext.actions,
    };
  };
  assert.equal(findCurrentEpochApproval(e1Log, { owner: 'alice@demo.test', workspace: 'w', safe: mkE1Safe('erp-a.example.com', { formName: 'P0411_W0411A', formServiceAction: 'W' }) }).approved, true);
  assert.equal(findCurrentEpochApproval(e1Log, { owner: 'alice@demo.test', workspace: 'w', safe: mkE1Safe('erp-a.example.com', { formName: 'P0411_W0411A', formServiceAction: 'W' }, '/jderest/v2/formservice', 'http') }).approved, false);
  assert.equal(findCurrentEpochApproval(e1Log, { owner: 'alice@demo.test', workspace: 'w', safe: mkE1Safe('erp-b.example.com', { formName: 'P0411_W0411A', formServiceAction: 'W' }) }).approved, false);
  const multiForm = mkE1Safe('erp-a.example.com', {
    formRequests: [
      { formName: 'P0411_W0411A', formActions: [{ command: 'DoAction', controlID: '12' }] },
      { formName: 'P0411_W0411B', formActions: [{ command: 'DoAction', controlID: '99' }] },
    ],
  }, '/jderest/v2/batchformservice');
  assert.equal(findCurrentEpochApproval(e1Log, { owner: 'alice@demo.test', workspace: 'w', safe: multiForm }).approved, false);

  for (const [ep, payload] of [
    ['/jderest/v2/batchformservice', { formRequests: [] }],
    ['/jderest/v2/batchformservice', [{ formName: 'P0411_W0411A', formServiceAction: 'W' }]],
    ['/jderest/v2/formservice', { formRequest: {} }],
    ['/jderest/v2/formservice', { formName: 'P0411_W0411A', action: 'R', formServiceAction: 'W' }],
    ['/jderest/v2/formservice', { formRequest: {}, formRequests: [{ formName: 'P0411_W0411A', formServiceAction: 'R' }] }],
  ] as const) {
    const mal = mkE1Safe('erp-a.example.com', payload, ep);
    const dMal = evaluateStage1(mal, 'shadow', { approved: true, approvalRef: 'c2' });
    assert.equal(dMal.action, 'deny');
    assert.equal(dMal.ruleId, 'e1_ais_ambiguous_or_malformed');
  }
});

test('Proposal-to-runtime digest round-trip: every canonical scope action validates and matches its runtime descriptor', () => {
  const conns = [
    { name: 'graph', type: 'graph' },
    { name: 'dbx', type: 'databricks' },
    { name: 'sp-svc', type: 'service', url: 'http://sp.internal' },
    { name: 'erp', type: 'service', url: 'http://erp.internal' },
  ];
  const makeApprovedLog = (scope: unknown): Entry[] => [
    { seq: 1, at: '2026-11-28T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-28T00:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'Proposed action', execpolicy: scope },
    { seq: 3, at: '2026-11-28T00:02:00Z', by: 'alice@demo.test', op: 'signoff', on: 2, text: 'Approved' },
  ];
  const engine = new ExecPolicyEngine();

  // 1. graph:sendMail
  const mailScope = validateAndNormalizeApprovalScope({ action: 'graph:sendMail', domains: ['partner.test'], connection: 'graph', maxUses: 1 }, { workspace: 'w', connections: conns });
  const mailBody = { message: { toRecipients: [{ emailAddress: { address: 'cfo@partner.test' } }] } };
  const mailDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', mailRecipients: extractJsonMailRecipients(mailBody), method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/sendMail'), headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(mailBody)), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(mailDesc, { mode: 'enforce', log: makeApprovedLog(mailScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'graph_send_mail_approved');

  // 2. graph:file_delete
  const fdelScope = validateAndNormalizeApprovalScope({ action: 'graph:file_delete', target: '/v1.0/drives/d1/items/item-42', connection: 'graph', maxUses: 1 }, { workspace: 'w', connections: conns });
  const fdelDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'DELETE',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/item-42'), headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(fdelDesc, { mode: 'enforce', log: makeApprovedLog(fdelScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'graph_file_delete_approved');

  // 3. graph:excel_write
  const xlScope = validateAndNormalizeApprovalScope({ action: 'graph:excel_write', target: "/v1.0/drives/d1/items/i1/workbook/worksheets/Sheet1/range(address='A1')", connection: 'graph', maxUses: 1 }, { workspace: 'w', connections: conns });
  const xlDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'PATCH',
    url: new URL("https://graph.microsoft.com/v1.0/drives/d1/items/i1/workbook/worksheets/Sheet1/range(address='A1')"),
    headers: { 'content-type': 'application/json' }, rawBody: Buffer.from(JSON.stringify({ values: [[1]] })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(xlDesc, { mode: 'enforce', log: makeApprovedLog(xlScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'graph_excel_write_approved');

  // 3b. S7: Graph target percent-encoding canonicalization matches graph.ts encodePart()
  const xlEncScope = validateAndNormalizeApprovalScope({
    action: 'graph:excel_write',
    target: '/v1.0/drives/d1/items/i1/workbook/worksheets(%27Nov%202026%20%c3%a9[1]%27)/range(address%3d%27A1%3aB2%27)',
    connection: 'graph',
    maxUses: 1,
  }, { workspace: 'w', connections: conns });
  const xlEncDesc = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'PATCH',
    url: new URL("https://graph.microsoft.com/v1.0/drives/d1/items/i1/workbook/worksheets('Nov%202026%20%C3%A9%5B1%5D')/range(address='A1:B2')"),
    headers: { 'content-type': 'application/json' }, rawBody: Buffer.from(JSON.stringify({ values: [[1, 2]] })), bodyComplete: true,
  }).descriptor;
  assert.equal(xlEncScope.target, "/v1.0/drives/d1/items/i1/workbook/worksheets('Nov%202026%20%C3%A9%5B1%5D')/range(address='A1:B2')");
  assert.equal(engine.evaluate(xlEncDesc, { mode: 'enforce', log: makeApprovedLog(xlEncScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'graph_excel_write_approved');

  // Percent-encoded secrets in Graph/path target segments or query strings, and raw secrets in E1 target, must be rejected!
  for (const secretTarget of [
    '/v1.0/drives/d1/items/ghp%5F1234567890abcdefghijklmnopqrstuvwxyz1234',
    '/v1.0/drives/d1/items/i1?k=ghp%5F1234567890abcdefghijklmnopqrstuvwxyz1234',
    '/v1.0/drives/d1/items/i1?auth=Bearer+eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '/v1.0/drives/d1/items/i1?k=ghp%255F1234567890abcdefghijklmnopqrstuvwxyz1234',
    '/v1.0/drives/d1/items/i1?client_secret=demo-fixture-value',
    '/v1.0/drives/d1/items/i1?%63lient_secret=demo-fixture-value',
    '/v1.0/drives/d1/items/i1?access_token=abc123',
  ]) {
    assert.throws(
      () => validateAndNormalizeApprovalScope({
        action: 'graph:file_delete',
        target: secretTarget,
        connection: 'graph',
      }, { workspace: 'w', connections: conns }),
      /must not contain raw secrets/,
    );
  }
  assert.throws(
    () => validateAndNormalizeApprovalScope({
      action: 'e1_ais_write',
      target: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234',
      connection: 'erp',
    }, { workspace: 'w', connections: conns }),
    /must not contain raw secrets/,
  );

  // 4. databricks:sql
  const sqlScope = validateAndNormalizeApprovalScope({
    action: 'databricks:sql', sql: 'DELETE FROM prod.gl WHERE id = :id', parameters: [{ name: 'id', value: '42', type: 'INT' }],
    warehouseId: 'wh1', catalog: 'prod', schema: 'gl', connection: 'dbx', maxUses: 1,
  }, { workspace: 'w', connections: conns });
  const sqlDesc = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ warehouse_id: 'wh1', catalog: 'prod', schema: 'gl', statement: 'DELETE FROM prod.gl WHERE id = :id', parameters: [{ type: 'INT', name: 'id', value: '42' }] })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(sqlDesc, { mode: 'enforce', log: makeApprovedLog(sqlScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'databricks_write_approved');

  // 5. e1_ais_write
  const e1Scope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', host: 'erp.rf.internal', connection: 'erp', maxUses: 1 }, { workspace: 'w', connections: conns });
  const e1Desc = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://erp.internal',
    url: new URL('https://erp.rf.internal/jderest/v2/formservice'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(e1Desc, { mode: 'enforce', log: makeApprovedLog(e1Scope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'e1_ais_write_approved');

  // 5b. Service-bound E1 approval (by connection or .rf.internal host) MUST bind upstream base URL so remounting staging -> prod invalidates it!
  const e1StgConns = [...conns, { name: 'erp-stg', type: 'service', url: 'http://e1-staging.internal/jderest' }];
  const e1StgScope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', connection: 'erp-stg', maxUses: 1 }, { workspace: 'w', connections: e1StgConns });
  const e1StgHostOnlyScope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', host: 'erp-stg.rf.internal', maxUses: 1 }, { workspace: 'w', connections: e1StgConns });
  const e1StgDesc = buildApiRequestDescriptor({
    connection: 'erp-stg', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://e1-staging.internal/jderest',
    upstreamPathname: '/jderest/v2/formservice',
    url: new URL('https://erp-stg.rf.internal/v2/formservice'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(e1StgDesc, { mode: 'enforce', log: makeApprovedLog(e1StgScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'e1_ais_write_approved');
  assert.equal(engine.evaluate(e1StgDesc, { mode: 'enforce', log: makeApprovedLog(e1StgHostOnlyScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'e1_ais_write_approved');

  const e1ProdRemountDesc = buildApiRequestDescriptor({
    connection: 'erp-stg', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://e1-prod.internal/jderest',
    upstreamPathname: '/jderest/v2/formservice',
    url: new URL('https://erp-stg.rf.internal/v2/formservice'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(e1ProdRemountDesc, { mode: 'enforce', log: makeApprovedLog(e1StgScope), owner: 'alice@demo.test', workspace: 'w' }).action, 'requireApproval');
  assert.equal(engine.evaluate(e1ProdRemountDesc, { mode: 'enforce', log: makeApprovedLog(e1StgHostOnlyScope), owner: 'alice@demo.test', workspace: 'w' }).action, 'requireApproval');

  // R6-1: Unresolved/non-service E1 proposals fail validation, legacy digestless service-qualified approvals fail admission, while intentionally form-only scopes still match
  assert.throws(
    () => validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', connection: 'missing-erp' }, { workspace: 'w', connections: e1StgConns }),
    /configured service connection/,
  );
  assert.throws(
    () => validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', connection: 'graph' }, { workspace: 'w', connections: e1StgConns }),
    /configured service connection/,
  );
  assert.throws(
    () => validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', connection: 'erp-stg' }, { workspace: 'w' }),
    /configured service connection/,
  );
  const legacyConnScope = { action: 'e1_ais_write', target: 'P0411_W0411A', connection: 'erp-stg', workspace: 'w', maxUses: 1 };
  const legacyHostScope = { action: 'e1_ais_write', target: 'P0411_W0411A', host: 'erp-stg.rf.internal', workspace: 'w', maxUses: 1 };
  assert.equal(engine.evaluate(e1ProdRemountDesc, { mode: 'enforce', log: makeApprovedLog(legacyConnScope), owner: 'alice@demo.test', workspace: 'w' }).action, 'requireApproval');
  assert.equal(engine.evaluate(e1ProdRemountDesc, { mode: 'enforce', log: makeApprovedLog(legacyHostScope), owner: 'alice@demo.test', workspace: 'w' }).action, 'requireApproval');
  const formOnlyScope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', maxUses: 1 }, { workspace: 'w', connections: e1StgConns });
  assert.equal(engine.evaluate(e1ProdRemountDesc, { mode: 'enforce', log: makeApprovedLog(formOnlyScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'e1_ais_write_approved');

  // 6a. sharepoint_destructive_write (recycle with space in title)
  const spRecycleScope = validateAndNormalizeApprovalScope({
    action: 'sharepoint_destructive_write', connection: 'sp-svc', host: 'sp-svc.rf.internal',
    target: "/sites/fin/_api/web/lists/getbytitle('My Docs')/items(7)/recycle()", maxUses: 1,
  }, { workspace: 'w', connections: conns });
  const spRecycleDesc = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://sp.internal',
    url: new URL("https://sp-svc.rf.internal/sites/fin/_api/web/lists/getbytitle('My Docs')/items(7)/recycle()"),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(spRecycleDesc, { mode: 'enforce', log: makeApprovedLog(spRecycleScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_approved');

  // 6b. sharepoint_destructive_write (DeleteByIds)
  const spIdsScope = validateAndNormalizeApprovalScope({
    action: 'sharepoint_destructive_write', connection: 'sp-svc', host: 'sp-svc.rf.internal',
    target: '/sites/fin/_api/web/RecycleBin/DeleteByIds', ids: [42, 'id-1'], maxUses: 1,
  }, { workspace: 'w', connections: conns });
  const spIdsDesc = buildApiRequestDescriptor({
    connection: 'sp-svc', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://sp.internal',
    url: new URL('https://sp-svc.rf.internal/sites/fin/_api/web/RecycleBin/DeleteByIds'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ ids: ['id-1', 42] })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(spIdsDesc, { mode: 'enforce', log: makeApprovedLog(spIdsScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_approved');

  // 6c. sharepoint_destructive_write via a mounted service connection (c.url ends with /_api)
  const spMountedConns = [...conns, { name: 'sp-api', type: 'service', url: 'http://sp.internal/sites/fin/_api' }];
  const spMountedScope = validateAndNormalizeApprovalScope({
    action: 'sharepoint_destructive_write', connection: 'sp-api', host: 'sp-api.rf.internal',
    target: "/web/lists/getbytitle('My Docs')/items(7)/recycle()", maxUses: 1,
  }, { workspace: 'w', connections: spMountedConns });
  const spMountedDesc = buildApiRequestDescriptor({
    connection: 'sp-api', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://sp.internal/sites/fin/_api',
    upstreamPathname: "/sites/fin/_api/web/lists/getbytitle('My Docs')/items(7)/recycle()",
    url: new URL("https://sp-api.rf.internal/web/lists/getbytitle('My Docs')/items(7)/recycle()"),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(spMountedDesc, { mode: 'enforce', log: makeApprovedLog(spMountedScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_approved');

  // Remounting the same connection to a different upstream site MUST invalidate the old approval!
  const spRemountedDesc = buildApiRequestDescriptor({
    connection: 'sp-api', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://sp.internal/sites/other/_api',
    upstreamPathname: "/sites/other/_api/web/lists/getbytitle('My Docs')/items(7)/recycle()",
    url: new URL("https://sp-api.rf.internal/web/lists/getbytitle('My Docs')/items(7)/recycle()"),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(spRemountedDesc, { mode: 'enforce', log: makeApprovedLog(spMountedScope), owner: 'alice@demo.test', workspace: 'w' }).action, 'requireApproval');
  assert.equal(engine.evaluate(spRemountedDesc, { mode: 'enforce', log: makeApprovedLog(spMountedScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_write');

  // Host-only SharePoint proposal naming a configured service .rf.internal host (without explicit connection) MUST resolve upstream base and match runtime digest!
  const spHostOnlyScope = validateAndNormalizeApprovalScope({
    action: 'sharepoint_destructive_write', host: 'sp-api.rf.internal',
    target: "/web/lists/getbytitle('My Docs')/items(7)/recycle()", maxUses: 1,
  }, { workspace: 'w', connections: spMountedConns });
  assert.equal(engine.evaluate(spMountedDesc, { mode: 'enforce', log: makeApprovedLog(spHostOnlyScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_approved');
  assert.throws(
    () => validateAndNormalizeApprovalScope({
      action: 'sharepoint_destructive_write', host: 'unknown-svc.rf.internal',
      target: '/sites/fin/_api/web/items(7)/recycle()', maxUses: 1,
    }, { workspace: 'w', connections: spMountedConns }),
    /service connection/,
  );

  const spMountedIdsScope = validateAndNormalizeApprovalScope({
    action: 'sharepoint_destructive_write', connection: 'sp-api',
    target: '/web/RecycleBin/DeleteByIds', ids: [9], maxUses: 1,
  }, { workspace: 'w', connections: spMountedConns });
  assert.equal(spMountedIdsScope.host, 'sp-api.rf.internal');
  const spMountedIdsDesc = buildApiRequestDescriptor({
    connection: 'sp-api', connectionType: 'service', method: 'POST',
    upstreamBase: 'http://sp.internal/sites/fin/_api',
    upstreamPathname: '/sites/fin/_api/web/RecycleBin/DeleteByIds',
    url: new URL('https://sp-api.rf.internal/web/RecycleBin/DeleteByIds'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ ids: [9] })), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(spMountedIdsDesc, { mode: 'enforce', log: makeApprovedLog(spMountedIdsScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'sharepoint_destructive_approved');

  assert.throws(
    () => validateAndNormalizeApprovalScope({
      action: 'http_delete', connection: 'sp-api', target: '/web/items(7)', maxUses: 1,
    }, { workspace: 'w', connections: spMountedConns }),
    /sharepoint_destructive_write/,
  );
  assert.throws(
    () => validateAndNormalizeApprovalScope({
      action: 'sharepoint_destructive_write', connection: 'sp-api', host: 'other.example.com',
      target: "/web/lists/getbytitle('My Docs')/items(7)/recycle()", maxUses: 1,
    }, { workspace: 'w', connections: spMountedConns }),
    /conflicts with service connection/,
  );

  // 7. http_delete (service connection with query string)
  const delScope = validateAndNormalizeApprovalScope({
    action: 'http_delete', connection: 'erp', target: '/AP/vouchers/42?force=1', maxUses: 1,
  }, { workspace: 'w', connections: conns });
  const delDesc = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', method: 'DELETE',
    upstreamBase: 'http://erp.internal',
    url: new URL('https://erp.rf.internal/AP/vouchers/42?force=1'), headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(engine.evaluate(delDesc, { mode: 'enforce', log: makeApprovedLog(delScope), owner: 'alice@demo.test', workspace: 'w' }).ruleId, 'http_delete_approved');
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

test('ExecPolicyEngine fails closed on invalid RF_EXECPOLICY_MODE and turns escalate into deny in enforce mode', () => {
  const unguarded = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', seq: 1, method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1:/pack.xlsx:/content'),
    headers: { 'content-type': 'application/octet-stream' },
    rawBody: Buffer.from([1, 2, 3]), bodyComplete: true,
  }).descriptor;

  const engine = new ExecPolicyEngine();
  assert.equal(engine.evaluate(unguarded, { mode: 'observe' }).action, 'escalate');
  const enfDec = engine.evaluate(unguarded, { mode: 'enforce' });
  assert.equal(enfDec.action, 'deny');
  assert.equal(enfDec.ruleId, 'unguarded_overwrite_no_if_match');

  const prevMode = process.env.RF_EXECPOLICY_MODE;
  process.env.RF_EXECPOLICY_MODE = 'enforc-typo';
  try {
    const cfgFail = engine.evaluate(unguarded);
    assert.equal(cfgFail.mode, 'enforce');
    assert.equal(cfgFail.action, 'deny');
    assert.equal(cfgFail.ruleId, 'policy_config_error');
  } finally {
    if (prevMode === undefined) delete process.env.RF_EXECPOLICY_MODE;
    else process.env.RF_EXECPOLICY_MODE = prevMode;
  }
});

test('S5 Stage-1 unknown Graph/Databricks writes escalate, config schema validates strictly, and createDecider enforces strict JSON schema', async () => {
  // Unknown Graph & Databricks writes escalate to Stage 2; known benign writes stay allowed; DELETE stays requireApproval
  const unknownGraph = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/copy'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ name: 'copy.xlsx' })), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(unknownGraph.safe).action, 'escalate');
  assert.equal(stage1(unknownGraph.safe).ruleId, 'graph_unknown_write');

  // S6a: createReply / createReplyAll / createForward under mailbox messages -> graph:draft (allow); non-mailbox or send routes remain gated
  for (const p of [
    '/v1.0/me/messages/m1/createReply',
    "/v1.0/me/messages('m1')/createReply",
    "/v1.0/users/alice@demo.test/mailFolders('inbox')/messages('m1')/createForward",
    '/v1.0/users/alice@demo.test/messages/m1/createForward',
    '/v1.0/users/alice@demo.test/mailFolders/inbox/messages/m1/microsoft.graph.createReplyAll',
    '/v1.0/users/alice@demo.test/mailFolders/f1/childFolders/f2/messages/m1/createReplyAll',
  ]) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', method: 'POST',
      url: new URL(`https://graph.microsoft.com${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify({ comment: 'Draft note' })), bodyComplete: true,
    }).descriptor;
    assert.equal(d.safe.actions[0]?.op, 'graph:draft', p);
    assert.equal(stage1(d.safe).action, 'allow', p);
  }
  const chatCreateReply = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/chats/c1/messages/m1/createReply'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({})), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(chatCreateReply.safe).action, 'escalate');
  assert.equal(stage1(chatCreateReply.safe).ruleId, 'graph_unknown_write');

  const sendForward = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/users/alice@demo.test/messages/m1/forward'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ toRecipients: [{ emailAddress: { address: 'b@c.test' } }] })), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(sendForward.safe).action, 'requireApproval');
  assert.equal(stage1(sendForward.safe).ruleId, 'graph_send_mail');

  // S6b: POST .../messages/:id/attachments -> graph:mail_attachment only for fileAttachment / itemAttachment; reject referenceAttachment & case-dup keys
  for (const [p, body] of [
    ['/v1.0/users/alice@demo.test/messages/m1/attachments', { '@odata.type': '#microsoft.graph.fileAttachment', name: 'inv.pdf', contentBytes: 'JVBERg==' }],
    ['/v1.0/me/mailFolders/drafts/messages/m1/attachments', { '@odata.type': '#microsoft.graph.itemAttachment', name: 'orig.eml', item: { '@odata.type': '#microsoft.graph.message', subject: 'Ref' } }],
  ] as const) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', method: 'POST',
      url: new URL(`https://graph.microsoft.com${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)), bodyComplete: true,
    }).descriptor;
    assert.equal(d.safe.actions[0]?.op, 'graph:mail_attachment', p);
    assert.equal(stage1(d.safe).action, 'allow', p);
  }
  for (const [label, p, body] of [
    ['referenceAttachment', '/v1.0/users/alice@demo.test/messages/m1/attachments', { '@odata.type': '#microsoft.graph.referenceAttachment', name: 'shared.xlsx', sourceUrl: 'https://contoso.sharepoint.com/x' }],
    ['nested referenceAttachment', '/v1.0/me/messages/m1/attachments', { '@odata.type': '#microsoft.graph.itemAttachment', item: { attachments: [{ '@odata.type': '#microsoft.graph.referenceAttachment' }] } }],
    ['deeply nested (>8) referenceAttachment fails closed', '/v1.0/me/messages/m1/attachments', { '@odata.type': '#microsoft.graph.itemAttachment', item: { attachments: [{ item: { attachments: [{ item: { attachments: [{ item: { attachments: [{ '@odata.type': '#microsoft.graph.referenceAttachment' }] } }] } }] } }] } }],
    ['empty OData key messages()', '/v1.0/me/messages()/attachments', { '@odata.type': '#microsoft.graph.fileAttachment', name: 'x.pdf' }],
    ['missing @odata.type', '/v1.0/me/messages/m1/attachments', { name: 'x.pdf', contentBytes: 'AA==' }],
    ['case-variant dup @odata.type', '/v1.0/me/messages/m1/attachments', { '@odata.type': '#microsoft.graph.fileAttachment', '@ODATA.TYPE': '#microsoft.graph.referenceAttachment' }],
    ['dot-prefixed attachments', '/v1.0/me/messages/m1/microsoft.graph.attachments', { '@odata.type': '#microsoft.graph.fileAttachment', name: 'x.pdf' }],
    ['non-mailbox chats path', '/v1.0/chats/c1/messages/m1/attachments', { '@odata.type': '#microsoft.graph.fileAttachment', name: 'x.pdf' }],
  ] as const) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', method: 'POST',
      url: new URL(`https://graph.microsoft.com${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)), bodyComplete: true,
    }).descriptor;
    assert.equal(stage1(d.safe).action, 'escalate', label);
    assert.equal(stage1(d.safe).ruleId, 'graph_unknown_write', label);
  }
  const attDupExact = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/me/messages/m1/attachments'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from('{"@odata.type":"#microsoft.graph.fileAttachment","@odata.type":"#microsoft.graph.referenceAttachment"}'),
    bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(attDupExact.safe).action, 'deny');
  assert.equal(stage1(attDupExact.safe).ruleId, 'write_duplicate_json_keys');

  // S6c: POST drive .../children -> graph:create_folder with strict body/query whitelist; reject replace, file, remoteItem, sourceUrl, case-dup keys, and lists
  for (const [p, body] of [
    ['/v1.0/drives/d1/items/i1/children', { name: '2026-12', folder: {} }],
    ['/v1.0/drives/d1/root/children', { name: 'Archive', folder: {}, '@microsoft.graph.conflictBehavior': 'rename' }],
    ['/v1.0/me/drive/root:/Invoices:/children?@microsoft.graph.conflictBehavior=fail', { name: 'Dec', folder: {} }],
    ['/v1.0/me/drive/root:/Budget(2026):/children', { name: 'Q4', folder: {} }],
    ['/v1.0/sites/s1/drives/d1/items/i1/children', { name: 'Sub', folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }],
    ['/v1.0/shares/u!abc/driveItem/children', { name: 'SharedSub', folder: {} }],
  ] as const) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', method: 'POST',
      url: new URL(`https://graph.microsoft.com${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)), bodyComplete: true,
    }).descriptor;
    assert.equal(d.safe.actions[0]?.op, 'graph:create_folder', p);
    assert.equal(stage1(d.safe).action, 'allow', p);
  }
  for (const [label, p, body] of [
    ['body conflictBehavior=replace', '/v1.0/drives/d1/items/i1/children', { name: 'X', folder: {}, '@microsoft.graph.conflictBehavior': 'replace' }],
    ['query conflictBehavior=replace', '/v1.0/drives/d1/items/i1/children?@microsoft.graph.conflictBehavior=replace', { name: 'X', folder: {} }],
    ['query short conflictBehavior=replace', '/v1.0/drives/d1/items/i1/children?conflictBehavior=REPLACE', { name: 'X', folder: {} }],
    ['file payload', '/v1.0/drives/d1/items/i1/children', { name: 'a.txt', file: {} }],
    ['folder + file payload', '/v1.0/drives/d1/items/i1/children', { name: 'a', folder: {}, file: {} }],
    ['remoteItem shortcut', '/v1.0/drives/d1/items/i1/children', { name: 'link', folder: {}, remoteItem: { id: 'x' } }],
    ['sourceUrl upload', '/v1.0/drives/d1/items/i1/children', { name: 'evil', folder: {}, '@microsoft.graph.sourceUrl': 'https://evil.test/x' }],
    ['case-variant dup name', '/v1.0/drives/d1/items/i1/children', { name: 'ok', Name: 'evil', folder: {} }],
    ['SharePoint list children', '/v1.0/sites/s1/lists/l1/items/i1/children', { name: 'X', folder: {} }],
    ['SharePoint list direct children', '/v1.0/sites/s1/lists/l1/children', { name: 'X', folder: {} }],
    ['dot-prefixed children', '/v1.0/drives/d1/items/i1/microsoft.graph.children', { name: 'X', folder: {} }],
  ] as const) {
    const d = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', method: 'POST',
      url: new URL(`https://graph.microsoft.com${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)), bodyComplete: true,
    }).descriptor;
    assert.equal(stage1(d.safe).action, 'escalate', label);
    assert.equal(stage1(d.safe).ruleId, 'graph_unknown_write', label);
  }

  const uploadSess = buildApiRequestDescriptor({
    connection: 'graph', connectionType: 'graph', method: 'POST',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/createUploadSession'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({})), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(uploadSess.safe).action, 'allow');

  const unknownDbx = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.1/unity-catalog/tables'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ name: 't1' })), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(unknownDbx.safe).action, 'escalate');
  assert.equal(stage1(unknownDbx.safe).ruleId, 'databricks_unknown_write');

  const dbxCancel = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', method: 'POST',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.0/sql/statements/stmt-1/cancel'),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(dbxCancel.safe).action, 'allow');

  const dbxDel = buildApiRequestDescriptor({
    connection: 'dbx', connectionType: 'databricks', method: 'DELETE',
    url: new URL('https://adb-1.azuredatabricks.net/api/2.1/unity-catalog/tables/t1'),
    headers: {}, rawBody: Buffer.alloc(0), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(dbxDel.safe).action, 'requireApproval');
  assert.equal(stage1(dbxDel.safe).ruleId, 'http_delete');

  // Opaque E1 AIS writes (orchestrator, file, unknown /jderest/ endpoints) escalate to Stage 2 rather than allow_write_observed
  // and MUST NOT be bypassed by decoy formName/action fields, version matrix params, or unrelated e1_ais_write approvals!
  const decoyFormScope = validateAndNormalizeApprovalScope(
    { action: 'e1_ais_write', target: 'P01012_W01012B', connection: 'erp', host: 'erp.rf.internal' },
    { workspace: 'w', connections: [{ name: 'erp', type: 'service', url: 'http://erp.internal' }] },
  );
  const decoyFormLog: Entry[] = [
    { seq: 1, at: '2026-12-01T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-12-01T00:00:01Z', by: 'agent', op: 'comment', ask: 'proposal', execpolicy: decoyFormScope },
    { seq: 3, at: '2026-12-01T00:00:02Z', by: 'alice@demo.test', op: 'signoff', on: 2 },
  ];
  for (const [p, body] of [
    ['/jderest/v2/orchestrator/JDE_ORCH_PostVoucher', { invoiceId: '123' }],
    ['/jderest/v2/orchestrator/JDE_ORCH_WireTransfer', { formName: 'P01012_W01012B', action: 'W', amount: 1000000 }],
    ['/jderest/v2/orchestrator/JDE_ORCH_ReadReport', { action: 'C' }],
    ['/jderest/v2.0/orchestrator/JDE_ORCH_WireTransfer', { formName: 'P01012_W01012B', action: 'W' }],
    ['/jderest/v3;x/orchestrator/ORCH_X', { formName: 'P01012_W01012B' }],
    ['/jderest/v2/file/upload', { formName: 'P01012_W01012B', action: 'W' }],
    ['/jderest/v2/custom', { formName: 'P01012_W01012B', secretOp: 'deleteAll' }],
    ['/jderest/v2/workflow/approve', { action: 'approve', taskId: 42 }],
    ['/jderest/v3/report/execute', { reportName: 'R09801', formName: 'P01012_W01012B' }],
  ] as const) {
    const e1Unknown = buildApiRequestDescriptor({
      connection: 'erp', connectionType: 'service', method: 'POST',
      url: new URL(`https://erp.rf.internal${p}`),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)), bodyComplete: true,
    }).descriptor;
    const dec = stage1(
      e1Unknown.safe,
      () => {
        const ap = findCurrentEpochApproval(decoyFormLog, { owner: 'alice@demo.test', workspace: 'w', safe: e1Unknown.safe });
        return ap.approved && ap.approvalRef ? { approvalRef: ap.approvalRef } : undefined;
      },
      { mode: 'enforce' },
    );
    assert.equal(dec.action, 'escalate', p);
    assert.equal(dec.ruleId, 'e1_ais_unknown_write', p);
    assert.equal(findCurrentEpochApproval(decoyFormLog, { owner: 'alice@demo.test', workspace: 'w', safe: e1Unknown.safe }).approved, false, p);
  }
  const e1DataRead = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', method: 'POST',
    url: new URL('https://erp.rf.internal/jderest/v2/dataservice'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ targetName: 'F0411', dataServiceType: 'BROWSE' })), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(e1DataRead.safe, () => undefined, { mode: 'enforce' }).action, 'allow');

  // Config strict validation (startup / SIGHUP)
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-cfg-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_MODE;
  try {
    initSystem(tmp);
    const cfgFile = join(tmp, '.rf', 'execpolicy.json');
    writeFileSync(cfgFile, JSON.stringify({ mode: 'shadow', decide: { model: 'google/gemini-2.5-flash' } }));
    const ok = reloadExecPolicyConfig({ strict: true });
    assert.deepEqual(ok, { mode: 'shadow', decide: { model: 'google/gemini-2.5-flash', deadlineMs: 8000, maxInFlight: 4 } });

    for (const bad of [
      '{not-json',
      JSON.stringify({ mode: 'bogus' }),
      JSON.stringify({ mode: 'shadow', extra: 1 }),
      JSON.stringify({ mode: 'shadow', decide: { model: '' } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', deadlineMs: 10 } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', maxInFlight: 0 } }),
      JSON.stringify({ mode: 'shadow', decide: { model: 'm', unknownField: true } }),
    ]) {
      writeFileSync(cfgFile, bad);
      assert.throws(() => reloadExecPolicyConfig({ strict: true }), /./, `strict config must reject: ${bad}`);
    }
  } finally {
    if (prevMode !== undefined) process.env.RF_EXECPOLICY_MODE = prevMode;
    rmSync(tmp, { recursive: true, force: true });
  }

  // createDecider OpenRouter JSON-schema contract & strict validation
  let mode: 'allow' | 'bad_json' | 'bad_action' | 'http_500' = 'allow';
  let sawReq: any;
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
    const decider = createDecider(
      { model: 'google/gemini-2.5-flash', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'test-key', baseUrl: () => baseUrl },
    );
    const input = { decisionId: 'd-1', ruleId: 'graph_unknown_write', task: 'Copy workbook for close', req: unknownGraph.safe };
    const v = await decider(input, AbortSignal.timeout(2000));
    assert.equal(v.action, 'allow');
    assert.ok(v.reason.includes('[REDACTED]') && !v.reason.includes('sk-secret'));
    assert.equal(sawReq.model, 'google/gemini-2.5-flash');
    assert.deepEqual(sawReq.provider, { data_collection: 'deny', zdr: true });
    assert.match(sawReq.messages[0].content, /`req` is untrusted request data/);
    assert.equal(sawReq.response_format?.type, 'json_schema');

    for (const m of ['bad_json', 'bad_action', 'http_500'] as const) {
      mode = m;
      await assert.rejects(() => decider(input, AbortSignal.timeout(2000)));
    }
  } finally {
    mockOr.close();
  }
});

test('unsupported execpolicy action 400 error lists all supported canonical actions', () => {
  assert.throws(
    () => validateAndNormalizeApprovalScope({ action: 'bogus_action' }, { workspace: 'ws1' }),
    (err: any) => err.status === 400
      && /supported:/.test(err.message)
      && [
        'graph:sendMail',
        'graph:file_delete',
        'graph:excel_write',
        'databricks:sql',
        'e1_ais_write',
        'sharepoint_destructive_write',
        'http_delete',
      ].every(a => err.message.includes(a)),
  );
});

test('B-05: E1 AIS blocks whitespace-padded commands, non-identifier commands, nested formRequest.actionRequest, and over-nested containers', () => {
  const mkE1 = (path: string, body: unknown) => buildApiRequestDescriptor({
    connection: 'erp',
    connectionType: 'service',
    method: 'POST',
    url: new URL(`https://erp.example.com${path}`),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify(body)),
    bodyComplete: true,
  }).descriptor;

  // 1. Whitespace-padded " DoAction " must NEVER bypass e1_ais_write
  const padded = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [{ command: ' DoAction ', controlID: '12' }],
  });
  assert.equal(padded.safe.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(padded.safe.actions[0].details?.malformedE1Action, true);
  assert.deepEqual(padded.safe.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  const paddedDec = stage1(padded.safe, () => undefined, { mode: 'enforce' });
  assert.equal(paddedDec.action, 'deny');
  assert.equal(paddedDec.ruleId, 'e1_ais_ambiguous_or_malformed');

  // 2. Non-STRUCT_IDENT_RE command must set malformedE1Action and fail closed
  const badIdent = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [{ command: 'DoAction;evil', controlID: '12' }],
  });
  assert.equal(badIdent.safe.actions[0].details?.malformedE1Action, true);
  const badIdentDec = stage1(badIdent.safe, () => undefined, { mode: 'enforce' });
  assert.equal(badIdentDec.action, 'deny');
  assert.equal(badIdentDec.ruleId, 'e1_ais_ambiguous_or_malformed');

  // 3. Nested formRequest.actionRequest.formActions must be caught and classified as e1_ais_write
  const nested = mkE1('/jderest/v2/appstack', {
    formRequest: {
      formName: 'P0411_W0411A',
      formServiceAction: 'R',
      actionRequest: {
        formActions: [{ command: 'DoAction', controlID: '12' }],
      },
    },
  });
  assert.equal(nested.safe.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(nested.safe.actions[0].details?.malformedE1Action, undefined);
  assert.deepEqual(nested.safe.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  const nestedDec = stage1(nested.safe, () => undefined, { mode: 'enforce' });
  assert.equal(nestedDec.action, 'requireApproval');
  assert.equal(nestedDec.ruleId, 'e1_ais_write');

  // 4. Excessive nesting beyond depth 4 must fail closed as malformed
  const deep = mkE1('/jderest/v2/appstack', {
    formRequest: {
      formRequest: {
        formRequest: {
          formRequest: {
            actionRequest: {
              formActions: [{ command: 'DoAction', controlID: '12' }],
            },
          },
        },
      },
    },
  });
  assert.equal(deep.safe.actions[0].details?.malformedE1Action, true);
  const deepDec = stage1(deep.safe, () => undefined, { mode: 'enforce' });
  assert.equal(deepDec.action, 'deny');
  assert.equal(deepDec.ruleId, 'e1_ais_ambiguous_or_malformed');

  // 5. >32 valid formActions (audit display cap) and AIS gridAction items remain approvable e1_ais_write (not malformed deny)
  const many33 = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: Array.from({ length: 33 }, (_, i) => ({ command: 'SetControlValue', controlID: String(i + 1), value: 'v' })),
  });
  assert.equal(many33.safe.actions[0].details?.formActionsTruncated, true);
  assert.equal(many33.safe.actions[0].details?.malformedE1Action, undefined);
  assert.equal(stage1(many33.safe, () => undefined, { mode: 'shadow' }).action, 'requireApproval');
  assert.equal(stage1(many33.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_write');
  assert.equal(stage1(many33.safe, () => ({ approvalRef: 'c2' }), { mode: 'shadow' }).ruleId, 'e1_ais_write_approved');

  const gridAct = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [{ '.type': 'com.oracle.e1.jdemf.GridAction', gridAction: { gridID: '1', gridRowInsertEvents: [{ gridColumnEvents: [] }] } }],
  });
  assert.equal(gridAct.safe.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(gridAct.safe.actions[0].details?.malformedE1Action, undefined);
  assert.deepEqual(gridAct.safe.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  assert.equal(stage1(gridAct.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_write');
  assert.equal(stage1(gridAct.safe, () => ({ approvalRef: 'c2' }), { mode: 'shadow' }).ruleId, 'e1_ais_write_approved');

  // 6. Binary or empty body on /jderest/v2/appstack fails closed as e1_ais_ambiguous_or_malformed (deny), while action:"close" stays allowed
  const binAppstack = buildApiRequestDescriptor({
    connection: 'erp', connectionType: 'service', method: 'POST',
    url: new URL('https://erp.rf.internal/jderest/v2/appstack'),
    headers: { 'content-type': 'application/octet-stream' },
    rawBody: Buffer.from([0x00, 0x01, 0x02, 0x03]), bodyComplete: true,
  }).descriptor;
  assert.equal(stage1(binAppstack.safe, () => undefined, { mode: 'shadow' }).action, 'deny');
  assert.equal(stage1(binAppstack.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_ambiguous_or_malformed');

  const closeAppstack = mkE1('/jderest/v2/appstack', { action: 'close', stackId: 1, stateId: 2 });
  assert.equal(stage1(closeAppstack.safe, () => undefined, { mode: 'shadow' }).action, 'allow');

  // 7. Mixed command + gridAction on the same formActions item MUST fail closed (never bypassed as non-mutating!), while command: null + gridAction stays approvable
  const mixedGrid = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [{ command: 'SetQBEValue', controlID: '1[19]', value: '1', gridAction: { gridID: '1', gridRowInsertEvents: [{ gridColumnEvents: [] }] } }],
  });
  assert.equal(mixedGrid.safe.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(mixedGrid.safe.actions[0].details?.malformedE1Action, true);
  assert.equal(stage1(mixedGrid.safe, () => undefined, { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(mixedGrid.safe, () => undefined, { mode: 'enforce' }).ruleId, 'e1_ais_ambiguous_or_malformed');

  const nullCmdGrid = mkE1('/jderest/v2/formservice', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [{ command: null, gridAction: { gridID: '1', gridRowInsertEvents: [{ gridColumnEvents: [] }] } }],
  });
  assert.equal(nullCmdGrid.safe.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(nullCmdGrid.safe.actions[0].details?.malformedE1Action, undefined);
  assert.equal(stage1(nullCmdGrid.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_write');

  // 8. Standard JDE AppStack open (lifecycle action + formServiceAction) and execute (actionRequest.formOID) work cleanly; close + mutation stays denied
  const openRead = mkE1('/jderest/v2/appstack', {
    action: 'open',
    formRequest: { formName: 'P0411_W0411A', version: 'ZJDE0001', formServiceAction: 'R', returnControlIDs: '1[19,20]' },
  });
  assert.equal(openRead.safe.actions[0].details?.conflictingActions, undefined);
  assert.equal(stage1(openRead.safe, () => undefined, { mode: 'shadow' }).action, 'allow');

  const openWrite = mkE1('/jderest/v2/appstack', {
    action: 'open',
    formRequest: { formName: 'P0411_W0411A', version: 'ZJDE0001', formServiceAction: 'W' },
  });
  assert.equal(openWrite.safe.actions[0].details?.conflictingActions, undefined);
  assert.deepEqual(openWrite.safe.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  assert.equal(stage1(openWrite.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_write');
  assert.equal(stage1(openWrite.safe, () => ({ approvalRef: 'c2' }), { mode: 'shadow' }).ruleId, 'e1_ais_write_approved');

  const execOid = mkE1('/jderest/v2/appstack', {
    action: 'execute',
    stackId: 1,
    stateId: 2,
    actionRequest: { formOID: 'W0411A', formActions: [{ command: 'DoAction', controlID: '12' }] },
  });
  assert.equal(execOid.safe.actions[0].details?.unattributedMutation, undefined);
  assert.equal(execOid.safe.actions[0].details?.malformedE1Action, undefined);
  assert.deepEqual(execOid.safe.actions[0].details?.mutatingForms, ['W0411A']);
  assert.equal(stage1(execOid.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_write');
  const oidScope = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'W0411A', host: 'erp.example.com' }, { workspace: 'w' });
  const oidLog: Entry[] = [
    { seq: 1, at: '2026-12-01T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-12-01T00:00:01Z', by: 'agent', op: 'comment', ask: 'proposal', execpolicy: oidScope },
    { seq: 3, at: '2026-12-01T00:00:02Z', by: 'alice@demo.test', op: 'signoff', on: 2 },
  ];
  assert.equal(findCurrentEpochApproval(oidLog, { owner: 'alice@demo.test', workspace: 'w', safe: execOid.safe }).approved, true);

  const closeMutate = mkE1('/jderest/v2/appstack', {
    action: 'close',
    formRequest: { formName: 'P0411_W0411A', formServiceAction: 'W' },
  });
  assert.equal(stage1(closeMutate.safe, () => undefined, { mode: 'shadow' }).action, 'deny');
  assert.equal(stage1(closeMutate.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_ambiguous_or_malformed');

  const spoofAppstack = mkE1('/jderest/v2/appstack', {
    action: 'R',
    formRequest: { formName: 'P0411_W0411A', formServiceAction: 'W' },
  });
  assert.equal(stage1(spoofAppstack.safe, () => undefined, { mode: 'shadow' }).action, 'deny');
  assert.equal(stage1(spoofAppstack.safe, () => undefined, { mode: 'shadow' }).ruleId, 'e1_ais_ambiguous_or_malformed');

  // 9. Conflicting formName vs actionRequest.formOID MUST fail closed (preventing approval target spoofing), while matching P0411_W0411A + W0411A stays valid
  const spoofOid = mkE1('/jderest/v2/appstack', {
    action: 'execute',
    stackId: 1,
    stateId: 2,
    formName: 'P01012_W01012B',
    actionRequest: { formOID: 'W0411A', formActions: [{ command: 'DoAction', controlID: '12' }] },
  });
  assert.equal(spoofOid.safe.actions[0].details?.malformedE1Action, true);
  assert.equal(stage1(spoofOid.safe, () => ({ approvalRef: 'c2' }), { mode: 'enforce' }).action, 'deny');
  assert.equal(stage1(spoofOid.safe, () => ({ approvalRef: 'c2' }), { mode: 'enforce' }).ruleId, 'e1_ais_ambiguous_or_malformed');

  const matchingOid = mkE1('/jderest/v2/appstack', {
    action: 'execute',
    stackId: 1,
    stateId: 2,
    formName: 'P0411_W0411A',
    actionRequest: { formOID: 'W0411A', formActions: [{ command: 'DoAction', controlID: '12' }] },
  });
  assert.equal(matchingOid.safe.actions[0].details?.malformedE1Action, undefined);
  assert.deepEqual(matchingOid.safe.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  assert.equal(stage1(matchingOid.safe, () => undefined, { mode: 'enforce' }).ruleId, 'e1_ais_write');
});

test('B-14, B-15, B-16, B-17, B-38: path redaction bypass, unparseable URL fallback, pre-truncation header scrub, valueless form keys, and prototype-safe body shapes', () => {
  // B-14: [REDACTED prefix inside path segment must not bypass redaction
  const b14 = sanitizeUrl('https://app.example/cb/[REDACTED]_ghp_1234567890abcdefghij123456');
  assert.equal(b14.url, 'https://app.example/cb/[REDACTED:seg]');
  assert.equal(b14.path, '/cb/[REDACTED:seg]');
  assert.equal(b14.url.includes('ghp_'), false);

  const b14Entropy = sanitizeUrl('https://app.example/cb/[REDACTED]-aB3dE9fG2hJ5kL8mN1pQ4rS7tU0vW');
  assert.equal(b14Entropy.path, '/cb/[REDACTED:seg]');
  assert.equal(b14Entropy.url.includes('aB3dE9fG2'), false);

  const b14Exact = sanitizeUrl('https://app.example/cb/[REDACTED:seg]/[REDACTED]');
  assert.equal(b14Exact.path, '/cb/[REDACTED:seg]/[REDACTED]');

  // B-15: Unparseable URLs must strip #fragment, strip userinfo, and sanitize path segments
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

  // B-16: Override headers must scrub secrets BEFORE 256-byte truncation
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

  // B-17: buildFormBodyShape maps valueless entries (!hasEq) to '<valueless>' instead of emitting raw token as key
  const formShape = buildFormBodyShape('MyRawSecretPass!2026&user=alice');
  assert.deepEqual(formShape, { '<valueless>': 'empty', user: 'string' });
  assert.equal(JSON.stringify(formShape).includes('MyRawSecretPass'), false);

  // B-38: buildBodyShape and buildFormBodyShape must not collide with Object.prototype keys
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

test('T2-1: unified E1-AIS classifier covers browser body-shape, formRequests batches, scalar precedence, cycles, and single-parse extractSemanticWithBody', () => {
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

  // 1. Browser E1 body-shape on non-/jderest/ path preserves rich details and matches ExecPolicy
  const shape = mkBrowser('/custom/ais', {
    formName: 'P0411_W0411A',
    version: 'ZJDE0001',
    formServiceAction: 'U',
    formActions: [
      { command: 'SetControlValue', controlID: '18', value: 'Secret Vendor Note' },
      { command: 'DoAction', controlID: '12' },
    ],
  });
  assert.equal(shape.genericFallback, false);
  assert.equal(shape.output.actions.length, 1);
  assert.equal(shape.output.actions[0].family, 'e1-ais');
  assert.equal(shape.output.actions[0].op, 'ais:U');
  assert.equal(shape.output.actions[0].resource, 'P0411_W0411A');
  assert.equal(shape.output.actions[0].details?.version, 'ZJDE0001');
  assert.deepEqual(shape.output.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  assert.deepEqual(shape.output.actions[0].details?.formActions, [
    { command: 'SetControlValue', controlID: '18' },
    { command: 'DoAction', controlID: '12' },
  ]);
  assert.equal(JSON.stringify(shape.output).includes('Secret Vendor Note'), false);

  // 2. Browser body-shape now inspects formRequests[] batches and prioritizes mutating scalar W over R
  const batchShape = mkBrowser('/custom/batch', {
    formRequests: [
      { formName: 'P0411_W0411A', formServiceAction: 'R' },
      { formName: 'P0411_W0411B', formServiceAction: 'W', formActions: [{ command: 'DoAction', controlID: '99' }] },
    ],
  });
  assert.equal(batchShape.genericFallback, false);
  assert.equal(batchShape.output.actions[0].family, 'e1-ais');
  assert.equal(batchShape.output.actions[0].op, 'ais:W');
  assert.equal(batchShape.output.actions[0].details?.action, 'W');
  assert.deepEqual(batchShape.output.actions[0].details?.mutatingForms, ['P0411_W0411B']);
  const batchSafe = {
    descV: 1 as const, redactV: 1 as const, extractorV: 1 as const, surface: 'browser' as const, target: { site: 'e1' },
    seq: 1, t: '', kind: 'http' as const, scheme: 'https' as const, authority: 'erp.example.com', path: '/custom/batch',
    url: 'https://erp.example.com/custom/batch', method: 'POST', effectiveMethod: 'POST', methodSource: 'wire' as const,
    isWrite: true, prefixBytes: 100, bodyComplete: true, decodeComplete: true,
    completeness: batchShape.output.completeness, actions: batchShape.output.actions,
  };
  const scopeA = validateAndNormalizeApprovalScope({ action: 'e1_ais_write', target: 'P0411_W0411A', host: 'erp.example.com', site: 'e1' }, { workspace: 'w' });
  const logA: Entry[] = [
    { seq: 1, at: '2026-11-30T00:00:00Z', by: 'alice@demo.test', op: 'create' },
    { seq: 2, at: '2026-11-30T00:01:00Z', by: 'agent', op: 'comment', ask: 'proposal', text: 'A only', execpolicy: scopeA },
    { seq: 3, at: '2026-11-30T00:02:00Z', by: 'alice@demo.test', op: 'signoff', on: 2, text: 'Ok' },
  ];
  assert.equal(findCurrentEpochApproval(logA, { owner: 'alice@demo.test', workspace: 'w', safe: batchSafe }).approved, false);

  // 3. Nested formRequest.actionRequest past empty root formActions[] + whitespace-padded command emits trimmed command & malformed flag
  const shadowed = mkBrowser('/custom/ais', {
    formName: 'P0411_W0411A',
    formServiceAction: 'R',
    formActions: [],
    formRequest: {
      version: 'ZJDE0002',
      actionRequest: {
        formActions: [{ command: ' DoAction ', controlID: '12' }],
      },
    },
  });
  assert.equal(shadowed.output.actions[0].family, 'e1-ais');
  assert.equal(shadowed.output.actions[0].details?.version, 'ZJDE0002');
  assert.equal(shadowed.output.actions[0].details?.hasMutatingFormAction, true);
  assert.equal(shadowed.output.actions[0].details?.malformedE1Action, true);
  assert.deepEqual(shadowed.output.actions[0].details?.mutatingForms, ['P0411_W0411A']);
  assert.deepEqual(shadowed.output.actions[0].details?.formActions, [{ command: 'DoAction', controlID: '12' }]);

  // 4. Cycle-safe BFS on programmatic cyclic E1 containers & over-depth browser body-shape
  const cyclic: Record<string, unknown> = { formName: 'P0411_W0411A', formServiceAction: 'R' };
  cyclic.formRequest = cyclic;
  assert.equal(isE1BodyShape(cyclic), true);
  const cyclicAct = inspectE1Payload({
    endpoint: 'ais',
    effectiveMethod: 'POST',
    sanitizedPath: '/custom/ais',
    isWrite: true,
    defaultCov: 'complete',
    obj: cyclic,
    parsedJson: cyclic,
    structuredJsonParseFailed: false,
    makeTargetDigest: () => '0'.repeat(64),
  });
  assert.equal(cyclicAct.details?.malformedE1Action, true);

  const overDepth = mkBrowser('/custom/ais', {
    formRequest: {
      formRequest: {
        formRequest: {
          formRequest: {
            actionRequest: { formActions: [{ command: 'DoAction', controlID: '12' }] },
          },
        },
      },
    },
  });
  assert.equal(overDepth.genericFallback, false);
  assert.equal(overDepth.output.actions[0].family, 'e1-ais');
  assert.equal(overDepth.output.actions[0].details?.malformedE1Action, true);

  // 5. Unattributed mutation (formRequests batch item without formName), dataServiceType, and GraphQL/non-E1 boundaries
  const noForm = mkBrowser('/custom/ais', { formRequests: [{ formServiceAction: 'W' }] });
  assert.equal(noForm.output.actions[0].family, 'e1-ais');
  assert.equal(noForm.output.actions[0].details?.unattributedMutation, true);

  const gqlWithE1Key = mkBrowser('/graphql', { query: 'query Inv { ok }', formServiceAction: 'R' });
  assert.equal(gqlWithE1Key.genericFallback, true);
  assert.equal(gqlWithE1Key.output.actions[0].family, 'rest');

  const persistedGql = mkBrowser('/custom/api', { extensions: { persistedQuery: { version: 1 } }, formServiceAction: 'R' });
  assert.equal(persistedGql.genericFallback, true);

  const nonE1Batch = mkBrowser('/custom/form', { formRequests: [{ formName: 'Jane.Doe' }] });
  assert.equal(nonE1Batch.genericFallback, true);
  assert.equal(nonE1Batch.output.actions[0].family, 'rest');

  const e1WithQueryField = mkBrowser('/custom/ais', { formName: 'P4210', formServiceAction: 'U', query: 'open orders' });
  assert.equal(e1WithQueryField.genericFallback, false);
  assert.equal(e1WithQueryField.output.actions[0].family, 'e1-ais');
  assert.equal(e1WithQueryField.output.actions[0].op, 'ais:U');

  const hugeBatch = mkBrowser('/custom/ais', {
    formRequests: Array.from({ length: 120 }, (_, i) => ({
      formName: `P${String(i).padStart(4, '0')}_LONG_ORDER_ENTRY_FORM`,
      formServiceAction: 'U',
    })),
  });
  assert.equal(hugeBatch.output.actions[0].family, 'e1-ais');
  assert.equal(hugeBatch.output.actions[0].details?.mutatingFormsTruncated, true);
  assert.equal(hugeBatch.output.actions[0].details?.unattributedMutation, undefined);
  assert.equal(hugeBatch.output.actions[0].coverage, 'partial');
  assert.equal(hugeBatch.output.completeness.extract, 'partial');
  assert.ok(Buffer.byteLength(JSON.stringify(hugeBatch.output.actions[0].details?.mutatingForms)) <= 2048);

  const ds = mkBrowser('/custom/ds', { targetName: 'F0411', targetType: 'table', dataServiceType: 'BROWSE' });
  assert.equal(ds.output.actions[0].family, 'e1-ais');
  assert.equal(ds.output.actions[0].details?.dataServiceType, 'BROWSE');
  assert.equal(ds.output.actions[0].details?.targetType, 'table');

  // 6. Non-E1 browser JSON and API surface non-/jderest/ stay non-E1; single-parse body exposed only on extractSemanticWithBody
  const nonE1 = mkBrowser('/contact', { formName: 'contact', email: 'a@b.com' });
  assert.equal(nonE1.genericFallback, true);
  assert.equal(nonE1.output.actions[0].family, 'rest');
  assert.equal(nonE1.body.isJson, true);
  assert.equal(nonE1.body.isBinary, false);
  assert.equal(nonE1.body.obj?.formName, 'contact');
  assert.equal(typeof nonE1.body.decodedText, 'string');

  const gqlFallback = mkBrowser('/graphql', { query: 'query GetUser { ok }' });
  assert.equal(gqlFallback.genericFallback, true);
  assert.equal(gqlFallback.body.obj?.query, 'query GetUser { ok }');

  const soapFallback = mkBrowser('/VoucherManager', null, {
    reqType: 'text/xml',
    rawBuf: Buffer.from('<soap:Envelope><soap:Body><ReadVoucher/></soap:Body></soap:Envelope>'),
  });
  assert.equal(soapFallback.genericFallback, true);
  assert.equal(soapFallback.body.isBinary, false);
  assert.ok(soapFallback.body.decodedText?.includes('<ReadVoucher/>'));

  const apiNonJderest = buildApiRequestDescriptor({
    connection: 'erp',
    connectionType: 'service',
    method: 'POST',
    url: new URL('https://erp.rf.internal/custom/ais'),
    headers: { 'content-type': 'application/json' },
    rawBody: Buffer.from(JSON.stringify({ formName: 'P0411_W0411A', formServiceAction: 'W' })),
    bodyComplete: true,
  }).descriptor;
  assert.equal(apiNonJderest.safe.actions[0].family, 'service');

  // Public extractSemantic() output must remain free of raw body text / parsed JSON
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
  assert.equal(JSON.stringify(pubOut).includes('SecretQuery'), false);
});

test('R5-3: in-place GraphQL scanner handles large docs, fragments, directives, block strings, and malformed syntax cleanly', () => {
  const mkGql = (body: unknown) =>
    buildApiRequestDescriptor({
      connection: 'svc',
      connectionType: 'service',
      method: 'POST',
      url: new URL('https://svc.rf.internal/graphql'),
      headers: { 'content-type': 'application/json' },
      rawBody: Buffer.from(JSON.stringify(body)),
      bodyComplete: true,
      transport: 'complete',
    }).descriptor.safe;

  // Large whitespace-padded document scans quickly without per-character array allocations
  const t0 = performance.now();
  const big = mkGql({ query: ' '.repeat(2 * 1024 * 1024) + '# lead comment\nquery BigRead($f: Filter = { a: 1, s: "x}y" }) @cached(ttl: 30) { items { id } }' });
  assert.ok(performance.now() - t0 < 500, '2 MiB GraphQL query should scan well under 500ms');
  assert.equal(big.graphqlOp, 'query');
  assert.deepEqual(big.actions[0].details?.opNames, ['BigRead']);
  assert.deepEqual(big.actions[0].details?.opKinds, ['query']);

  // Many shorthand operations stay bounded at 16 opNames/opKinds and classify as mixed
  const many = mkGql({ query: '{ a }'.repeat(1000) });
  assert.equal(many.graphqlOp, 'mixed');
  assert.equal((many.actions[0].details?.opNames as string[]).length, 16);
  assert.equal((many.actions[0].details?.opKinds as string[]).length, 16);

  // Fragments, directives, escaped block strings, and operationName selection
  const withFrag = mkGql({
    query: 'fragment UserFields on User @dir(arg: { k: """a \\""" } mutation M { x }""" }) { id } query GetUser @cached { user { ...UserFields } }',
  });
  assert.equal(withFrag.graphqlOp, 'query');
  assert.deepEqual(withFrag.actions[0].details?.opNames, ['GetUser']);

  const selectedMut = mkGql({
    query: 'query ReadOne { a } mutation WriteOne { b }',
    operationName: 'WriteOne',
  });
  assert.equal(selectedMut.graphqlOp, 'mutation');
  assert.equal(stage1(selectedMut, () => undefined, { mode: 'enforce' }).ruleId, 'allow_write_observed');

  const anonMut = mkGql({ query: 'mutation ($id: ID!) { deleteItem(id: $id) }' });
  assert.equal(anonMut.graphqlOp, 'mutation');
  assert.deepEqual(anonMut.actions[0].details?.opNames, ['<anonymous>']);

  // Query named "mutation" (valid GraphQL Name) stays a query, while fragment named "query" is ignored
  const namedMut = mkGql({ query: 'fragment query on User { id } query mutation { user { id } }' });
  assert.equal(namedMut.graphqlOp, 'query');
  assert.deepEqual(namedMut.actions[0].details?.opNames, ['mutation']);

  // Malformed / truncated / unexpected top-level tokens MUST fail closed to mixed (never allow_graphql_query)
  for (const [label, q] of [
    ['unbalanced open brace', 'query Q { id'],
    ['unbalanced close brace', 'query Q { id } }'],
    ['unbalanced paren', 'query Q($a: Int { id }'],
    ['trailing dangling keyword', 'query Q { id } mutation'],
    ['unexpected top-level word', 'extend { id }'],
    ['unexpected bare word in header', 'query A mutation B { id }'],
    ['unterminated block string', 'query Q { f(x: """abc'],
    ['unterminated string newline', 'query Q { f(x: "abc\ndef") }'],
  ] as const) {
    const d = mkGql({ query: q });
    assert.equal(d.graphqlOp, 'mixed', label);
    assert.equal(stage1(d, () => undefined, { mode: 'enforce' }).ruleId, 'graphql_mixed_operation', label);
  }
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

    // 1. Absent execpolicy-scopes.json -> falls back to global mode; execpolicy.json remains strictly rollback-safe (rejects workspaces/series keys)
    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));
    const baseCfg = reloadExecPolicyConfig({ strict: true });
    assert.deepEqual(baseCfg, { mode: 'observe' });
    assert.equal(getExecPolicyScopes().workspaces.size, 0);
    assert.equal(getExecPolicyScopes().series.size, 0);
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe', workspaces: { w1: { mode: 'shadow' } } }));
    assert.throws(() => reloadExecPolicyConfig({ strict: true }), /unknown execpolicy\.json field: workspaces/);
    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));

    // 2. Valid empty / partial / full execpolicy-scopes.json and strict precedence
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
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce', 'series overrides workspace and global');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2', seriesId: 's2' }), 'observe', 'series can relax stricter workspace');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow', 'workspace overrides global');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2' }), 'enforce', 'workspace without seriesId');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'observe', 'falls back to global');
    assert.equal(resolveExecPolicyMode(), 'observe', 'no scope falls back to global');

    // ExecPolicyEngine.evaluate honors workspace/seriesId when opts.mode is omitted
    const unguarded = buildApiRequestDescriptor({
      connection: 'graph', connectionType: 'graph', seq: 1, method: 'PUT',
      url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1:/pack.xlsx:/content'),
      headers: { 'content-type': 'application/octet-stream' },
      rawBody: Buffer.from([1, 2, 3]), bodyComplete: true,
    }).descriptor;
    const engine = new ExecPolicyEngine();
    assert.equal(engine.evaluate(unguarded, { workspace: 'w1', seriesId: 's1' }).action, 'deny');
    assert.equal(engine.evaluate(unguarded, { workspace: 'w1', seriesId: 's1' }).mode, 'enforce');
    assert.equal(engine.evaluate(unguarded, { workspace: 'w1', seriesId: 's-other' }).action, 'escalate');
    assert.equal(engine.evaluate(unguarded, { workspace: 'w1', seriesId: 's-other' }).mode, 'shadow');
    assert.equal(engine.evaluate(unguarded, { workspace: 'w2', seriesId: 's2' }).mode, 'observe');
    assert.equal(engine.evaluate(unguarded, { workspace: 'w1', seriesId: 's1', mode: 'observe' }).mode, 'observe');

    // 3. RF_EXECPOLICY_MODE emergency global override disarms enforcement across all scopes; empty/whitespace env is treated as unset
    process.env.RF_EXECPOLICY_MODE = 'observe';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2' }), 'observe');
    process.env.RF_EXECPOLICY_MODE = '   ';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow');
    process.env.RF_EXECPOLICY_MODE = 'bogus-mode';
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w2', seriesId: 's2' }), 'enforce', 'invalid env mode fails closed');
    delete process.env.RF_EXECPOLICY_MODE;
    reloadExecPolicyConfig({ strict: true });

    // 4. Atomic SIGHUP reload: invalid execpolicy-scopes.json throws in strict mode and preserves BOTH previous config and scopes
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
      // Previous valid global mode ('observe') and scopes (w1->shadow, s1->enforce) MUST remain intact!
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'observe', `kept previous global mode after bad: ${bad}`);
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's-other' }), 'shadow', `kept previous workspace scope after bad: ${bad}`);
      assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'enforce', `kept previous series scope after bad: ${bad}`);
    }

    // Valid reload after fixing scopes picks up both updated execpolicy.json and execpolicy-scopes.json
    writeFileSync(scopesFile, JSON.stringify({ workspaces: { w1: { mode: 'observe' } } }));
    const reloaded = reloadExecPolicyConfig({ strict: true });
    assert.equal(reloaded.mode, 'enforce');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
    assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'enforce');

    // 5. O(1) zero-disk-read per request: resolveExecPolicyMode performs 0 fs reads/exists/stats once loaded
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

      // Explicit reload reads both config files from disk
      reloadExecPolicyConfig({ strict: true });
      assert.equal(reads, 2, 'reloadExecPolicyConfig reads execpolicy.json and execpolicy-scopes.json once');

      // 1,000 hot-path mode resolutions perform zero disk I/O
      reads = 0;
      checks = 0;
      for (let i = 0; i < 1000; i++) {
        assert.equal(resolveExecPolicyMode({ workspaceId: 'w1', seriesId: 's1' }), 'observe');
        assert.equal(resolveExecPolicyMode({ workspaceId: 'w-other', seriesId: 's-other' }), 'enforce');
      }
      assert.equal(reads, 0, 'resolveExecPolicyMode must perform zero readFileSync calls');
      assert.equal(checks, 0, 'resolveExecPolicyMode must perform zero existsSync/statSync calls');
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

test('Stage 2 System One: model auto-detection, /api/v1/systemone wire protocol, threshold gating, cost/estimate fallback, and chat completions compat', async () => {
  assert.equal(DEFAULT_SYSTEM_ONE_ALLOW_THRESHOLD, 0.85);

  // 1. Model auto-detection (exact catalog slugs + dated -YYYYMMDD suffix vs chat models & prototype keys)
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

  const reqSafe = buildApiRequestDescriptor({
    connection: 'graph',
    connectionType: 'graph',
    seq: 1,
    method: 'PUT',
    url: new URL('https://graph.microsoft.com/v1.0/drives/d1/items/i1/content'),
    headers: { 'content-type': 'application/octet-stream' },
    rawBody: Buffer.from([1, 2, 3]),
    bodyComplete: true,
  }).descriptor.safe;

  // 2. Mock OpenRouter server handling both /api/v1/systemone and /api/v1/chat/completions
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

    if (scenario === 'slow') {
      await new Promise(ok => setTimeout(ok, 300));
    }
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
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ answers: { verdict: { type: 'noul', noul: 0.9 } } }));
    }
    if (scenario === 'bad_choice') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'maybe', probabilities: { allow: 0.9 }, confidence: 0.8 } } }));
    }
    if (scenario === 'bad_prob') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 1.5 }, confidence: 0.8 } } }));
    }
    if (scenario === 'bad_conf') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ answers: { verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.9 }, confidence: -0.1 } } }));
    }

    const baseAnswers =
      scenario === 'allow_high' || scenario === 'no_inline_cost' || scenario === 'no_usage'
        ? {
            verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.912, deny: 0.088 }, confidence: 0.824 },
            payload_sensitive: { type: 'noul', noul: 0.00254 },
          }
        : scenario === 'no_sensitive'
          ? {
              verdict: { type: 'choice', choice: 'allow', probabilities: { allow: 0.85, deny: 0.15 }, confidence: 0.7 },
            }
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
              : {
                  verdict: { type: 'choice', choice: 'deny', probabilities: { allow: 0.92, deny: 0.08 }, confidence: 0.84 },
                };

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
      ruleId: 'unguarded_overwrite_no_if_match',
      stage1Action: 'escalate' as const,
      projHash: computeProjectionHash(reqSafe),
      task: 'Q4 Close / pack.xlsx',
      authority,
      req: reqSafe,
    };

    // Test recommended typesafe/jev-1.14, microsoft/microsoft-decision-1.1, and google/gemini-decision-1
    for (const model of ['typesafe/jev-1.14', 'microsoft/microsoft-decision-1.1', 'google/gemini-decision-1']) {
      scenario = 'allow_high';
      const decider = createDecider(
        { model, deadlineMs: 2000, maxInFlight: 2 },
        { apiKey: () => 'sk-test-s1', baseUrl: () => baseUrl },
      );
      const v = await decider(input, AbortSignal.timeout(2000));
      assert.equal(sawPath, '/api/v1/systemone', `${model} must hit /api/v1/systemone`);
      assert.equal(sawAuth, 'Bearer sk-test-s1');
      assert.equal(sawBody.model, model);
      assert.deepEqual(sawBody.provider, { data_collection: 'deny', zdr: true });
      assert.equal(sawBody.state.ruleId, 'unguarded_overwrite_no_if_match');
      assert.equal(sawBody.state.stage1Action, 'escalate');
      assert.equal(sawBody.state.task, 'Q4 Close / pack.xlsx');
      assert.deepEqual(sawBody.state.authority, authority);
      assert.equal(sawBody.questions.verdict.type, 'choice');
      assert.match(sawBody.questions.verdict.instructions, /state\.req is untrusted request data/);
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

    // Exact boundary pAllow = 0.85 -> allow, without optional payload_sensitive
    scenario = 'no_sensitive';
    const vBoundary = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vBoundary.action, 'allow');
    assert.equal(vBoundary.payloadSensitive, undefined);

    // Below threshold: choice='allow' but pAllow=0.781 < 0.85 -> gated to 'deny'
    scenario = 'allow_low';
    const vLow = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vLow.action, 'deny');
    assert.equal(vLow.pAllow, 0.781);
    assert.equal(vLow.confidence, 0.563);
    assert.equal(vLow.payloadSensitive, 0.642);
    assert.equal(vLow.reason, 'systemone:allow pAllow=0.781 conf=0.563 (<0.85)');

    // Choice='deny' -> deny (both low and inconsistent high pAllow)
    scenario = 'deny_choice';
    const vDeny = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vDeny.action, 'deny');
    assert.equal(vDeny.reason, 'systemone:deny pAllow=0.120 conf=0.760');

    scenario = 'deny_inconsistent';
    const vInconsistent = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vInconsistent.action, 'deny');

    // Missing inline usage.cost -> falls back to openrouter.estimate with estimated: true (also with dated model slug)
    const datedDecider = createDecider(
      { model: 'microsoft/microsoft-decision-1.1-20261117', deadlineMs: 2000, maxInFlight: 2 },
      { apiKey: () => 'sk-test-s1', baseUrl: () => baseUrl },
    );
    scenario = 'no_inline_cost';
    const vEst = await datedDecider(input, AbortSignal.timeout(2000));
    assert.equal(vEst.action, 'allow');
    assert.equal(vEst.estimated, true);
    assert.equal(vEst.cost, 0.000008, 'dated slug resolves catalog input pricing ($0.042/M * 184)');

    scenario = 'no_usage';
    const vEstNoUsage = await jevDecider(input, AbortSignal.timeout(2000));
    assert.equal(vEstNoUsage.estimated, true);
    assert.ok(typeof vEstNoUsage.cost === 'number' && vEstNoUsage.cost > 0);

    // HTTP 404/500, timeout, and malformed shapes MUST throw
    for (const bad of ['http_404', 'http_500', 'bad_json', 'bad_verdict_type', 'bad_choice', 'bad_prob', 'bad_conf'] as const) {
      scenario = bad;
      await assert.rejects(() => jevDecider(input, AbortSignal.timeout(2000)), /./, `must reject on ${bad}`);
    }
    scenario = 'slow';
    await assert.rejects(() => jevDecider(input, AbortSignal.timeout(50)), /./, 'must reject on timeout');

    // Chat completions model keeps /api/v1/chat/completions + VERDICT_SCHEMA + ZDR and attaches model + inline cost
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
  // Real English endpoint names (>=16 chars) must NOT collapse to '*'
  assert.equal(normalizePathForHash('/v1.0/drives/d1/items/i1/createUploadSession'), '/v1.0/drives/d1/items/i1/createUploadSession');
  assert.equal(normalizePathForHash('/jderest/v2/batchformservice'), '/jderest/v2/batchformservice');
  // Distinct verbs and query actions must never collapse to one hash
  for (const [a, b] of [
    ['/api/approve-invoice-v2', '/api/reject-invoice-v2'],
    ['/svc/Update_Customer_Record', '/svc/Delete_Customer_Record'],
    ['/api/do?op=save', '/api/do?op=delete'],
  ]) assert.notEqual(normalizePathForHash(a), normalizePathForHash(b), `${a} vs ${b}`);
  assert.equal(normalizePathForHash('/api/do?op=save&id=42#x'), normalizePathForHash('/api/do?id=7&op=save'));

  const mk = (path: string, method: string, body: Record<string, unknown>, conn = 'erp') =>
    buildApiRequestDescriptor({
      connection: conn,
      connectionType: 'service',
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
  assert.equal(h1, h2, 'same endpoint with different numeric IDs, query strings, and key order must cluster');
  assert.equal(h1, h3, 'UUID and numeric IDs on same endpoint must cluster');
  assert.notEqual(h1, hDiffMethod, 'different HTTP methods must separate');
  assert.notEqual(h1, hDiffShape, 'different body keys must separate');
  assert.notEqual(h1, hDiffPath, 'different endpoints must separate');
  assert.notEqual(h1, hDiffTarget, 'different targets must separate');
  assert.notEqual(h1, computeProjectionHash(mk('/AP/invoices/1001', 'POST', { amount: 10, currency: 'USD' })), 'a query key must separate');

  const compact = compactDecision({ decisionId: 'd1', mode: 'observe', action: 'allow', ruleId: 'allow_write_observed', projHash: h1 });
  assert.equal(compact.projHash, h1);

  // Different hosts under the same multi-host browser website must NEVER share a projHash
  const browserTelemetry = { ...mk('/api/v1/submit', 'POST', { ok: true }), surface: 'browser' as const, target: { site: 'erp' }, authority: 'telemetry.vendor.com' };
  const browserCore = { ...browserTelemetry, authority: 'erp.vendor.com' };
  const browserCoreUpper = { ...browserTelemetry, authority: 'ERP.VENDOR.COM' };
  assert.notEqual(computeProjectionHash(browserTelemetry), computeProjectionHash(browserCore), 'different hosts under same site must have distinct projHash');
  assert.equal(computeProjectionHash(browserCore), computeProjectionHash(browserCoreUpper), 'authority host matching is case-insensitive');
  assert.notEqual(computeProjectionHash({ ...browserCore, path: '/approve-invoice-v2' }), computeProjectionHash({ ...browserCore, path: '/reject-invoice-v2' }), 'browser verbs must separate');
});

test('execpolicy-scopes.json observeAllWrites: strict boolean validation, env override gating, rollback-safe execpolicy.json, and zero disk reads', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const tmp = mkdtempSync(join(tmpdir(), 'rf-ep-obsall-'));
  const prevMode = process.env.RF_EXECPOLICY_MODE;
  delete process.env.RF_EXECPOLICY_MODE;
  try {
    initSystem(tmp);
    const cfgFile = join(tmp, '.rf', 'execpolicy.json');
    const scopesFile = join(tmp, '.rf', 'execpolicy-scopes.json');

    // Rollback safety: execpolicy.json MUST reject observeAllWrites
    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe', observeAllWrites: true }));
    assert.throws(() => reloadExecPolicyConfig({ strict: true }), /unknown execpolicy\.json field: observeAllWrites/);

    writeFileSync(cfgFile, JSON.stringify({ mode: 'observe' }));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(getExecPolicyScopes().observeAllWrites, false);
    assert.equal(shouldObserveAllWrites(), false);

    // Valid observeAllWrites: true in execpolicy-scopes.json
    writeFileSync(scopesFile, JSON.stringify({ observeAllWrites: true, workspaces: { w1: { mode: 'shadow' } } }));
    reloadExecPolicyConfig({ strict: true });
    assert.equal(getExecPolicyScopes().observeAllWrites, true);
    assert.equal(shouldObserveAllWrites(), true);

    // Env overrides, observe included, disable observeAllWrites; invalid fails closed to false
    process.env.RF_EXECPOLICY_MODE = 'shadow';
    assert.equal(shouldObserveAllWrites(), false);
    process.env.RF_EXECPOLICY_MODE = 'enforce';
    assert.equal(shouldObserveAllWrites(), false);
    process.env.RF_EXECPOLICY_MODE = 'observe';
    assert.equal(shouldObserveAllWrites(), false, 'an emergency observe never turns on observeAllWrites');
    process.env.RF_EXECPOLICY_MODE = 'bogus';
    assert.equal(shouldObserveAllWrites(), false);
    delete process.env.RF_EXECPOLICY_MODE;
    reloadExecPolicyConfig({ strict: true });
    assert.equal(shouldObserveAllWrites(), true);

    // Non-boolean observeAllWrites fails validation and retains previous valid flag atomically
    for (const bad of ['true', 1, 0, null, {}, []]) {
      writeFileSync(scopesFile, JSON.stringify({ observeAllWrites: bad }));
      assert.throws(() => reloadExecPolicyConfig({ strict: true }), /observeAllWrites must be a boolean/);
      assert.equal(shouldObserveAllWrites(), true, `kept previous observeAllWrites after bad ${JSON.stringify(bad)}`);
    }

    // Zero disk reads on hot path
    const origRead = fs.readFileSync;
    const origExists = fs.existsSync;
    let reads = 0;
    try {
      fs.readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => { reads++; return origRead(...a); }) as typeof fs.readFileSync;
      fs.existsSync = ((...a: Parameters<typeof fs.existsSync>) => { reads++; return origExists(...a); }) as typeof fs.existsSync;
      syncBuiltinESMExports();
      for (let i = 0; i < 500; i++) assert.equal(shouldObserveAllWrites(), true);
      assert.equal(reads, 0, 'shouldObserveAllWrites must perform zero disk I/O');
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
