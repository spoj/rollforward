import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSystem, writeJson } from '../src/system.ts';
import { guardMode, knownRead, type GuardProjection } from '../src/guard-policy.ts';

const dir = mkdtempSync(join(tmpdir(), 'rf-guard-policy-'));
initSystem(dir);
after(() => rmSync(dir, { recursive: true, force: true }));
const owner = 'owner@example.test';
const url = 'https://portal.test/ui/base.css';
const site = { mode: 'enforce', reads: [url] };

test('browser protection requires explicit owner enrolment and an exact catalogue site', () => {
  writeJson('users.json', { [owner]: { role: 'admin', groups: ['pilot'] } });
  delete process.env.RF_BROWSER_GUARD;
  assert.equal(guardMode(owner, 'demo'), undefined);
  process.env.RF_BROWSER_GUARD = JSON.stringify({ demo: site, second: { mode: 'observe' } });
  assert.equal(guardMode(owner, 'demo'), undefined, 'admin alone is not enrolled');
  writeJson('capabilities.json', { 'browser-guard': ['pilot'] });
  assert.equal(guardMode(owner, 'demo'), 'enforce');
  assert.equal(guardMode(owner, 'second'), 'observe');
  assert.equal(guardMode(owner, 'alias'), undefined);
  assert.equal(guardMode(owner, 'constructor'), undefined);
  writeJson('capabilities.json', {});
  assert.equal(guardMode(owner, 'demo'), undefined);
});

test('invalid config cannot silently select legacy behaviour or loosen a site', () => {
  for (const invalid of ['no', 'null', '[]', '{"p":{"mode":"enforce"},"p":{"mode":"observe"}}',
    '{"portal":{"mode":"observe","redds":[]}}', '{"portal":{"mode":"enforced"}}',
    ...['*', 'http://portal.test/path', 'https://portal.test/a/../b', 'https://portal.test/*', url + '?q=1', url + '#a',
      'https://u:p@portal.test/'].map(raw => JSON.stringify({ demo: { ...site, reads: [raw] } }))]) {
    process.env.RF_BROWSER_GUARD = invalid;
    assert.throws(() => guardMode(owner, 'demo'), { status: 503 });
  }
});

test('only an exact reviewed GET may take the read shortcut', () => {
  process.env.RF_BROWSER_GUARD = JSON.stringify({ demo: site });
  const get = { kind: 'http', scheme: 'https', url, method: 'GET', effectiveMethod: 'GET', methodSource: 'wire',
    prefixBytes: 0, isWrite: false, path: '/ui/base.css', authority: 'portal.test' } as GuardProjection;
  assert.equal(knownRead('demo', get), true);
  assert.equal(knownRead('other', get), false);
  for (const change of [{ url: url + '?a=<str>' }, { path: '/ui' }, { scheme: 'http' }, { method: 'POST' },
    { effectiveMethod: 'POST' }, { hdr: {} }, { overrideInvalid: true }, { logoutNav: true }, { prefixBytes: 1 },
    { declaredBytes: 2 }, { bodyPreview: 'a' }, { isWrite: true }, { kind: 'upgrade' }]) {
    assert.equal(knownRead('demo', { ...get, ...change } as GuardProjection), false);
  }
});
