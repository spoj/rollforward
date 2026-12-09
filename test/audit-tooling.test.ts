import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { userland } from '../src/sandbox.ts';

const execFileP = promisify(execFile);

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const previewPy = join(app, 'src', 'preview.py');
const runAgentPython = (args: string[], opts: Parameters<typeof spawnSync>[2] = {}) => spawnSync('bwrap', [
  '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', ...userland(), '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
  '--ro-bind', previewPy, '/preview.py', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8', '--', '/opt/venv/bin/python', ...args,
], opts);
const rfAgent = join(app, 'src', 'rf.ts');
const rfPeople = join(app, 'src', 'rf-people.ts');
const rfBundle = join(app, 'cli', 'rf.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'rf-audit-tooling-'));
const home = join(tmp, 'home');
let srv: Server;
let base = '';

const stubSchedules = [
  {
    id: 'w1',
    target: 's1',
    targetLabel: 'Monthly',
    at: '2026-12-01T01:00:00.000Z',
    monthly: { kind: 'workday', n: 1 },
    times: ['09:00', '15:00'],
    tz: 'Asia/Hong_Kong',
    paused: true,
    from: 'alice@example.test',
    text: 'Run monthly close',
  },
  {
    id: 'w2',
    target: 'i1',
    targetLabel: '2026-12',
    at: '2026-12-02T08:30:00.000Z',
    days: ['mon', 'fri'],
    times: ['08:30'],
    tz: 'America/New_York',
    deadline: '2026-12-02T14:00:00.000Z',
    from: 'alice@example.test',
    check: 'working/check.py',
    text: 'Poll inbox',
  },
  {
    id: 'w3',
    target: 's1',
    targetLabel: 'Monthly',
    at: '2026-12-31T18:00:00.000Z',
    monthly: { kind: 'last-workday' },
    times: ['18:00'],
    tz: 'UTC',
    from: 'alice@example.test',
  },
];

const stubActivity = [
  {
    path: 'Finance/Monthly/2026-12',
    entries: [
      { at: '2026-12-09T09:00:00.000Z', by: 'alice@example.test', op: 'signoff', on: 5, thread: 'c5', text: 'Approved for wire', commit: 'abc1234' },
      { at: '2026-12-09T09:01:00.000Z', by: 'alice@example.test', op: 'signoff', on: 6, thread: 'c6', commit: 'def5678' },
      { at: '2026-12-09T09:02:00.000Z', by: 'alice@example.test', op: 'reject', on: 7, thread: 'c7', text: 'Wrong legal entity' },
      { at: '2026-12-09T09:03:00.000Z', by: 'agent', op: 'withdraw', on: 8, thread: 'c8', text: 'Superseded by updated numbers' },
      { at: '2026-12-09T09:04:00.000Z', by: 'alice@example.test', op: 'react', on: 4, up: true },
      { at: '2026-12-09T09:05:00.000Z', by: 'alice@example.test', op: 'react', up: false },
      { at: '2026-12-09T09:06:00.000Z', by: 'alice@example.test', op: 'react', on: 4, up: null },
      { at: '2026-12-09T09:07:00.000Z', by: 'agent', op: 'delivered', item: 'wire-pack', to: 'treasury@example.test', receipt: 'MSG-9988', run: 2 },
      { at: '2026-12-09T09:08:00.000Z', by: 'alice@example.test', op: 'interrupt', why: 'Uploaded revised trial balance' },
      { at: '2026-12-09T09:09:00.000Z', by: 'alice@example.test', op: 'interrupt' },
      { at: '2026-12-09T09:10:00.000Z', by: 'agent', op: 'done', run: 3, error: 'time limit' },
    ],
  },
];

before(async () => {
  srv = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://stub');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api') {
      return void res.end(JSON.stringify([
        {
          id: 'w1',
          name: 'Finance',
          series: [
            {
              id: 's1',
              name: 'Monthly',
              owner: 'alice@example.test',
              epoch: 2,
              since: '2026-12-01T00:00:00.000Z',
              consent: null,
              wakes: stubSchedules.filter(k => k.target === 's1').map(k => ({ ...k, request: false })),
              instances: [
                {
                  id: 'i1',
                  label: '2026-12',
                  status: 'open',
                  wakes: stubSchedules.filter(k => k.target === 'i1').map(k => ({ ...k, request: false })),
                },
              ],
            },
          ],
        },
      ]));
    }
    if (url.pathname === '/logins') {
      return void res.end(JSON.stringify([{ id: 'm365', offers: [{ id: 'm365:mail:alice@example.test', name: 'Mailbox alice' }] }]));
    }
    if (url.pathname === '/api/series/s1/credentials' && req.method === 'GET') {
      return void res.end(JSON.stringify({ epoch: 2, scheduleRevision: 'rev123', schedules: stubSchedules }));
    }
    if (url.pathname === '/api/series/s1/credentials' && req.method === 'PUT') {
      return void res.end(JSON.stringify({ ok: true, schedules: stubSchedules }));
    }
    if (url.pathname === '/api/activity') {
      return void res.end(JSON.stringify(stubActivity));
    }
    res.writeHead(404).end(JSON.stringify({ error: `unexpected ${req.method} ${url.pathname}` }));
  });
  await new Promise<void>(ok => srv.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  mkdirSync(join(home, '.config'), { recursive: true });
  writeFileSync(join(home, '.config', 'rollforward.json'), JSON.stringify({ url: base, token: 'test-token' }));
});

after(async () => {
  await new Promise(ok => srv.close(ok));
  rmSync(tmp, { recursive: true, force: true });
});

test('preview.py registers shared-formula masters when cached value is present so uncached slave cells translate instead of "="', () => {
  // Craft a minimal valid .xlsx with a shared formula ref="C1:C4" si="0":
  // C1 (master) has cached value 30, C2 (slave) has no cached value, C3 (slave) has cached value 3000, C4 (slave) has no cached value.
  const craftScript = `
import io, sys, zipfile
from openpyxl import Workbook

buf = io.BytesIO()
wb = Workbook()
ws = wb.active
ws.title = 'Sheet1'
ws['A1'], ws['B1'], ws['C1'] = 10, 20, 30
ws['A2'], ws['B2'] = 100, 200
ws['A3'], ws['B3'], ws['C3'] = 1000, 2000, 3000
ws['A4'], ws['B4'] = 10000, 20000
wb.save(buf)

sheet_xml = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    '<sheetData>'
    '<row r="1">'
      '<c r="A1"><v>10</v></c><c r="B1"><v>20</v></c>'
      '<c r="C1"><f t="shared" ref="C1:C4" si="0">A1+B1</f><v>30</v></c>'
    '</row>'
    '<row r="2">'
      '<c r="A2"><v>100</v></c><c r="B2"><v>200</v></c>'
      '<c r="C2"><f t="shared" si="0"/></c>'
    '</row>'
    '<row r="3">'
      '<c r="A3"><v>1000</v></c><c r="B3"><v>2000</v></c>'
      '<c r="C3"><f t="shared" si="0"/><v>3000</v></c>'
    '</row>'
    '<row r="4">'
      '<c r="A4"><v>10000</v></c><c r="B4"><v>20000</v></c>'
      '<c r="C4"><f t="shared" si="0"/></c>'
    '</row>'
    '</sheetData>'
    '</worksheet>'
).encode('utf-8')

out = io.BytesIO()
with zipfile.ZipFile(io.BytesIO(buf.getvalue()), 'r') as zin, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        zout.writestr(item, sheet_xml if item.filename == 'xl/worksheets/sheet1.xml' else zin.read(item.filename))
sys.stdout.buffer.write(out.getvalue())
`;
  const built = runAgentPython(['-c', craftScript], { maxBuffer: 10 * 1024 * 1024 });
  assert.equal(built.status, 0, built.stderr?.toString() ?? String(built.error));

  const res = runAgentPython(['/preview.py', 'shared.xlsx'], { input: built.stdout, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr ?? String(res.error));
  const parsed = JSON.parse(res.stdout);
  const rows = parsed.sheets[0].rows;
  assert.equal(rows[0][2], 30, 'C1 keeps cached value under data_only fast-path');
  assert.deepEqual(rows[1][2], { f: '=A2+B2' }, 'C2 translates shared formula instead of "="');
  assert.equal(rows[2][2], 3000, 'C3 keeps cached value on slave cell');
  assert.deepEqual(rows[3][2], { f: '=A4+B4' }, 'C4 translates shared formula using registered master');

  // Verify existing test/formats.xlsx still previews cleanly.
  const formatsRes = runAgentPython(['/preview.py', 'formats.xlsx'], { input: readFileSync(join(app, 'test', 'formats.xlsx')), encoding: 'utf8' });
  assert.equal(formatsRes.status, 0, formatsRes.stderr ?? String(formatsRes.error));
  assert.ok(Array.isArray(JSON.parse(formatsRes.stdout).sheets));
});

test('agent rf help wake documents that next requires --times with recurrence (--days or --monthly)', () => {
  const res = spawnSync(process.execPath, [rfAgent, 'help', 'wake'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /next requires --times with recurrence: --days or --monthly/);

  const ren = spawnSync(process.execPath, [rfAgent, 'help', 'rename'], { encoding: 'utf8' });
  assert.equal(ren.status, 0, ren.stderr);
  assert.match(ren.stdout, /^rf rename LABEL/);
});

test('rf series credentials fmtSched renders monthly rules, times, timezone, and [paused]', async () => {
  for (const script of [rfPeople, ...(existsSync(rfBundle) ? [rfBundle] : [])]) {
    const view = await execFileP(process.execPath, [script, 'series', 'credentials', 'Finance/Monthly'], {
      env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 8000,
    });
    assert.match(view.stdout, /w1\s+Monthly\s+2026-12-01T01:00:00\.000Z \(monthly: 1st workday\) at 09:00,15:00 \(Asia\/Hong_Kong\) \[paused\]\s+by alice@example\.test\s+Run monthly close/);
    assert.match(view.stdout, /w2\s+2026-12\s+2026-12-02T08:30:00\.000Z \(deadline 2026-12-02T14:00:00\.000Z\) \(mon,fri\) at 08:30 \(America\/New_York\)\s+by alice@example\.test\s+check=working\/check\.py\s+Poll inbox/);
    assert.match(view.stdout, /w3\s+Monthly\s+2026-12-31T18:00:00\.000Z \(monthly: last workday\) at 18:00 \(UTC\)\s+by alice@example\.test/);

    const adopt = await execFileP(process.execPath, [script, 'series', 'credentials', 'Finance/Monthly', '--clear', '--autonomous', 'true'], {
      env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 8000,
    });
    assert.match(adopt.stdout, /pending schedules to be adopted \(3\):/);
    assert.match(adopt.stdout, /\(monthly: 1st workday\) at 09:00,15:00 \(Asia\/Hong_Kong\) \[paused\]/);
  }
});

test('rf activity formats signoff, reject, withdraw, react, delivered, and interrupt cleanly', async () => {
  for (const script of [rfPeople, ...(existsSync(rfBundle) ? [rfBundle] : [])]) {
    const res = await execFileP(process.execPath, [script, 'activity'], {
      env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 8000,
    });
    assert.match(res.stdout, /alice@example\.test\s+approves c5: Approved for wire/);
    assert.match(res.stdout, /alice@example\.test\s+approves c6\n/);
    assert.match(res.stdout, /alice@example\.test\s+rejects c7: Wrong legal entity/);
    assert.match(res.stdout, /agent\s+withdraws c8: Superseded by updated numbers/);
    assert.match(res.stdout, /alice@example\.test\s+gives thumbs up on c4/);
    assert.match(res.stdout, /alice@example\.test\s+gives thumbs down on it/);
    assert.match(res.stdout, /alice@example\.test\s+clears reaction on c4/);
    assert.match(res.stdout, /agent\s+delivers wire-pack to treasury@example\.test \(MSG-9988\)/);
    assert.match(res.stdout, /alice@example\.test\s+interrupts it: Uploaded revised trial balance/);
    assert.match(res.stdout, /alice@example\.test\s+interrupts it\n/);
    assert.match(res.stdout, /run 3 failed: time limit/);
    assert.doesNotMatch(res.stdout, /\b(?:signoff|reject|withdraw|react|delivered|interrupt) it\b/);
  }
});
