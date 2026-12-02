import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pylib } from '../src/runner.ts';

test("a series' .pylib loses what would shadow the modules Python imports as it starts, and its listing escapes what would break its lines", t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-pylib-')), lib = join(tmp, '.pylib');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const d of ['encodings', 'pkg', 'site']) mkdirSync(join(lib, d), { recursive: true });
  for (const f of ['encodings/__init__.py', 'site/__init__.py', 'linecache.py', 'apport_python_hook.py', 'sysconfig.py', '_sitebuiltins.py', 'os.py', 'sitecustomize.py', 'x.pth', 'pkg/__init__.py', 'pkg/linecache.py', 'a\tb\n2\t9\t2026-01-01T00:00:00.000Z', 'c\\n'])
    writeFileSync(join(lib, f), 'x');
  pylib(lib, tmp);
  for (const f of ['encodings', 'site', 'linecache.py', 'apport_python_hook.py', 'sysconfig.py', '_sitebuiltins.py', 'os.py', 'sitecustomize.py', 'x.pth']) assert.ok(!existsSync(join(lib, f)), f);
  assert.ok(existsSync(join(lib, 'pkg/linecache.py')), "a package's own module of that name stays");
  const paths = readFileSync(join(tmp, 'pylib.tsv'), 'utf8').trimEnd().split('\n').map(l => l.split('\t')[0]);
  assert.deepEqual(paths, ['a\\tb\\n2\\t9\\t2026-01-01T00:00:00.000Z', 'c\\\\n', 'pkg/__init__.py', 'pkg/linecache.py']);
});

test("a .pylib's listing stops at 100,000 entries, and says so", t => {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-pylib-')), lib = join(tmp, '.pylib');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (let d = 0; d < 11; d++) {
    mkdirSync(join(lib, `d${d}`), { recursive: true });
    for (let f = 0; f < 10_000; f++) writeFileSync(join(lib, `d${d}`, `${f}`), '');
  }
  const started = performance.now();
  pylib(lib, tmp);
  const lines = readFileSync(join(tmp, 'pylib.tsv'), 'utf8').trimEnd().split('\n');
  assert.ok(lines.length <= 100_001, String(lines.length));
  assert.equal(lines.at(-1), '\t\tthe listing stops at 100000 entries');
  assert.ok(performance.now() - started < 10_000);
});
