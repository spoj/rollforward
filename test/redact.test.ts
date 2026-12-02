import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubText } from '../src/shared/redact.ts';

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
