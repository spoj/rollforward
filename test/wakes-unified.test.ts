import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInstance, instance, instances, openStore } from '../src/store.ts';
import { initSystem, readJson, saveTree, writeJson } from '../src/system.ts';
import { AUTHORITY_FORMAT } from '../src/authority-format.ts';
import { idp } from './idp.ts';
import { ownSeries } from './owner-fixture.ts';

delete process.env.OPENROUTER_API_KEY;
process.env.RF_WAKE_TICK_MS = '600000';
process.env.RF_MIN_FREE_GB = '0';

const entra = await idp();
Object.assign(process.env, entra.env('http://127.0.0.1:1'));

const {
  active, byToken, fire, message, nextOccurrence, onInstanceClosed, parseDays, parseMonthly, parseTimes,
  recover, resumeSchedule, setWake, stop: stopWaker, validateTz, view, wakes, wakesOf, weekly,
} = await import('../src/waker.ts');
const { authority } = await import('../src/logins.ts');
const { keepSignIn } = await import('../src/entra.ts');

const tmp = mkdtempSync(join(tmpdir(), 'rf-wakes-unified-'));
const alice = 'alice@demo.test';
const bob = 'bob@demo.test';

initSystem(tmp);
openStore(tmp);
saveTree({
  workspaces: { w: { name: 'Acme', owners: [alice], members: [bob] } },
  series: {
    sUnnamed: { name: 'Daily Digest', workspace: 'w' },
    sRollover: { name: 'Bank Rec', workspace: 'w' },
    sZombie: { name: 'Zombie Series', workspace: 'w' },
    sUnauth: { name: 'Paused Consent', workspace: 'w' },
    sMaxOpen: { name: 'Cap Series', workspace: 'w' },
    sCheck: { name: 'Checked Series', workspace: 'w' },
    sLegacy: { name: 'Legacy Weekly', workspace: 'w' },
    sTask: { name: 'One-Off Task', workspace: 'w', single: true },
  },
});
writeJson('users.json', {
  [alice]: { name: 'Alice', role: 'user' },
  [bob]: { name: 'Bob', role: 'user' },
});
writeJson('capabilities.json', { publish: [], create: [], keepalive: [], 'wake-check': [alice] });
keepSignIn(alice, entra.refresh(alice));
for (const sid of ['sUnnamed', 'sRollover', 'sZombie', 'sMaxOpen', 'sCheck', 'sLegacy', 'sTask']) {
  mkdirSync(join(tmp, 'series', sid), { recursive: true });
  ownSeries(sid, alice, [], true);
}
mkdirSync(join(tmp, 'series', 'sUnauth'), { recursive: true });
ownSeries('sUnauth', alice, [], false);

const mutateRawWakes = (fn: (w: any) => void) => {
  const raw = readJson<any>('wakes.json', { version: 2, pending: {}, fired: {}, requests: {} });
  fn(raw);
  writeJson('wakes.json', raw);
};
const clearFired = () => mutateRawWakes(w => { w.fired = {}; });

const settleCheck = async (sid: string, timeoutMs = 15_000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, 40));
    const w = wakes();
    if (!Object.values(w.pending).some(k => k.target === sid && k.at <= new Date().toISOString())) break;
  }
  await new Promise(r => setTimeout(r, 100));
};

after(() => {
  stopWaker();
  entra.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('nextOccurrence computes weekly multi-time, monthly day/last/workday/last-workday, leap clamping, and DST transitions deterministically', () => {
  // 1. Weekly multi-time-of-day across same day and weekend rollover in Asia/Hong_Kong (+08:00)
  const mon10 = new Date('2026-12-07T02:00:00.000Z'); // Mon 10:00 HKT
  const sched = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], times: ['10:00', '13:00', '16:00', '19:00', '22:00'], tz: 'Asia/Hong_Kong' };
  const mon13 = nextOccurrence(mon10, sched)!;
  assert.equal(mon13.toISOString(), '2026-12-07T05:00:00.000Z', 'same day 10:00 -> 13:00 HKT');
  const fri22 = new Date('2026-12-11T14:00:00.000Z'); // Fri 22:00 HKT
  const nextMon10 = nextOccurrence(fri22, sched)!;
  assert.equal(nextMon10.toISOString(), '2026-12-14T02:00:00.000Z', 'Fri 22:00 -> Mon 10:00 HKT skipping weekend');

  // 2. Monthly day clamping (31 -> Feb 28 in 2026, Feb 29 in leap 2028)
  const day31 = { monthly: { kind: 'day' as const, day: 31 }, times: ['09:00'], tz: 'UTC' };
  const feb26 = nextOccurrence(new Date('2026-01-31T09:00:00.000Z'), day31)!;
  assert.equal(feb26.toISOString(), '2026-02-28T09:00:00.000Z');
  const mar26 = nextOccurrence(feb26, day31)!;
  assert.equal(mar26.toISOString(), '2026-03-31T09:00:00.000Z');
  const feb28 = nextOccurrence(new Date('2028-01-31T09:00:00.000Z'), day31)!;
  assert.equal(feb28.toISOString(), '2028-02-29T09:00:00.000Z');

  // 3. Monthly last day
  const lastDay = { monthly: { kind: 'last' as const }, times: ['18:00'], tz: 'UTC' };
  assert.equal(nextOccurrence(new Date('2026-01-31T18:00:00.000Z'), lastDay)!.toISOString(), '2026-02-28T18:00:00.000Z');
  assert.equal(nextOccurrence(new Date('2026-03-31T18:00:00.000Z'), lastDay)!.toISOString(), '2026-04-30T18:00:00.000Z');

  // 4. Monthly 1st workday & clamped 23rd workday
  const firstWd = { monthly: { kind: 'workday' as const, n: 1 }, times: ['09:00'], tz: 'Asia/Hong_Kong' };
  // Nov 2026 starts on Sunday -> 1st workday is Mon Nov 2 (01:00Z = 09:00 HKT)
  assert.equal(nextOccurrence(new Date('2026-10-31T00:00:00.000Z'), firstWd)!.toISOString(), '2026-11-02T01:00:00.000Z');
  // Dec 2026 starts on Tuesday -> 1st workday is Tue Dec 1
  assert.equal(nextOccurrence(new Date('2026-11-02T01:00:00.000Z'), firstWd)!.toISOString(), '2026-12-01T01:00:00.000Z');
  // Feb 2026 has 20 workdays; n=23 clamps to last workday (Fri Feb 27)
  assert.equal(nextOccurrence(new Date('2026-02-01T00:00:00.000Z'), { monthly: { kind: 'workday', n: 23 }, times: ['09:00'], tz: 'UTC' })!.toISOString(), '2026-02-27T09:00:00.000Z');

  // 5. Monthly last-workday
  const lastWd = { monthly: { kind: 'last-workday' as const }, times: ['17:00'], tz: 'UTC' };
  assert.equal(nextOccurrence(new Date('2026-02-01T00:00:00.000Z'), lastWd)!.toISOString(), '2026-02-27T17:00:00.000Z', 'Feb 28 2026 is Sat -> Fri Feb 27');
  assert.equal(nextOccurrence(new Date('2027-01-01T00:00:00.000Z'), lastWd)!.toISOString(), '2027-01-29T17:00:00.000Z', 'Jan 31 2027 is Sun -> Fri Jan 29');

  // 6. DST transitions: America/New_York spring forward (2026-03-08) & fall back (2026-11-01)
  const nyDaily9 = { days: ['sat', 'sun', 'mon'], times: ['09:00'], tz: 'America/New_York' };
  const sat9Est = new Date('2026-03-07T14:00:00.000Z'); // 09:00 EST (UTC-5)
  const sun9Edt = nextOccurrence(sat9Est, nyDaily9)!;
  assert.equal(sun9Edt.toISOString(), '2026-03-08T13:00:00.000Z', '09:00 wall-clock shifts from UTC-5 to UTC-4 on spring-forward');
  // Gap time 02:30 on 2026-03-08 shifts forward by gap (03:30 EDT = 07:30Z), next day back to 02:30 EDT (06:30Z)
  const nyGap = { days: ['sun', 'mon'], times: ['02:30'], tz: 'America/New_York' };
  const sunGap = nextOccurrence(new Date('2026-03-08T00:00:00.000Z'), nyGap)!;
  assert.equal(sunGap.toISOString(), '2026-03-08T07:30:00.000Z');
  assert.equal(nextOccurrence(sunGap, nyGap)!.toISOString(), '2026-03-09T06:30:00.000Z');
  // Ambiguous fall-back 01:30 on 2026-11-01 fires once at earlier EDT (05:30Z) and advances to Nov 2 EST (06:30Z)
  const nyFallback = { days: ['sun', 'mon'], times: ['01:30'], tz: 'America/New_York' };
  const sunFall = nextOccurrence(new Date('2026-11-01T00:00:00.000Z'), nyFallback)!;
  assert.equal(sunFall.toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(nextOccurrence(sunFall, nyFallback)!.toISOString(), '2026-11-02T06:30:00.000Z');
  // Positive-offset fall-back: Australia/Sydney 2026-04-05 02:30 AEDT (+11 = Apr 4 15:30Z) -> Apr 6 AEST (+10 = Apr 5 16:30Z)
  const sydFall = { days: ['sun', 'mon'], times: ['02:30'], tz: 'Australia/Sydney' };
  const syd1 = nextOccurrence(new Date('2026-04-04T14:00:00.000Z'), sydFall)!;
  assert.equal(syd1.toISOString(), '2026-04-04T15:30:00.000Z');
  assert.equal(nextOccurrence(syd1, sydFall)!.toISOString(), '2026-04-05T16:30:00.000Z');

  // 7. Validation helpers
  assert.deepEqual(parseTimes(['16:00', '9:00', '16:00', '13:00']), ['09:00', '13:00', '16:00']);
  assert.throws(() => parseTimes([]), /times:/);
  assert.throws(() => parseTimes(['25:00']), /invalid 24h time/);
  assert.throws(() => parseTimes(Array.from({ length: 25 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`)), /1 to 24/);
  assert.throws(() => validateTz('Mars/Olympus'), /unknown IANA/);
  assert.equal(validateTz('Asia/Hong_Kong'), 'Asia/Hong_Kong');
  assert.deepEqual(parseDays(['fri', 'mon']), ['mon', 'fri']);
  assert.throws(() => parseMonthly({ kind: 'day', day: 0 }), /1 to 31/);
  assert.throws(() => parseMonthly({ kind: 'day', day: 32 }), /1 to 31/);
  assert.throws(() => parseMonthly({ kind: 'workday', n: 24 }), /1 to 23/);
  assert.deepEqual(parseMonthly({ kind: 'last-workday' }), { kind: 'last-workday' });
});

test('unnamed target=series wake spawns fresh Untitled instances via freeLabel, respects MAX_OPEN, and preserves legacy labelled weekly compatibility', () => {
  // Multi-time unnamed series wake fires twice -> spawns Untitled, then Untitled 2
  const w1 = setWake('sUnnamed', {
    at: '2026-12-07T02:00:00.000Z',
    from: alice,
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    times: ['10:00', '13:00'],
    tz: 'Asia/Hong_Kong',
    text: 'Check feeds',
  });
  assert.equal(w1.label, undefined);
  fire();
  const after1 = instances('sUnnamed').filter(i => !i.hole);
  assert.deepEqual(after1.map(i => i.label), ['Untitled']);
  assert.equal(wakesOf('sUnnamed')[0].at, '2026-12-07T05:00:00.000Z', 'advanced to 13:00 HKT same day');
  assert.match(message(after1[0], 1, [], true), /starting a new instance at 2026-12-07T05:00:00\.000Z, then each mon, tue, wed, thu, fri at 10:00, 13:00 \(Asia\/Hong_Kong\)/);

  clearFired();
  fire();
  const after2 = instances('sUnnamed').filter(i => !i.hole);
  assert.deepEqual(after2.map(i => i.label).sort(), ['Untitled', 'Untitled 2']);
  assert.equal(wakesOf('sUnnamed')[0].at, '2026-12-08T02:00:00.000Z', 'advanced to Tuesday 10:00 HKT');

  // MAX_OPEN (3) reached -> creates a Request instead of a 4th open instance
  clearFired();
  fire(); // creates Untitled 3
  assert.equal(instances('sUnnamed').filter(i => !i.hole && i.doc.status === 'open').length, 3);
  clearFired();
  fire(); // MAX_OPEN reached!
  assert.equal(instances('sUnnamed').filter(i => !i.hole && i.doc.status === 'open').length, 3, 'respects MAX_OPEN');
  const reqs = Object.values(wakes().requests).filter(r => r.series === 'sUnnamed');
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].label, 'Untitled 4');

  // Legacy labelled weekly wake preserves exact existing date-stepping behavior
  const fri = new Date(2020, 0, 3, 8);
  assert.deepEqual(weekly('mon-fri', fri, 'BB 2020-01-02'), ['mon', 'tue', 'wed', 'thu', 'fri']);
  const leg = setWake('sLegacy', { at: fri.toISOString(), from: alice, label: 'BB 2020-01-02', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
  fire();
  assert.deepEqual(instances('sLegacy').map(i => i.label), ['BB 2020-01-02']);
  assert.equal(wakesOf('sLegacy').find(k => k.id === leg.id)!.label, 'BB 2020-01-03');
});

test('closing an open instance marks recurring wakes rollover=true, survives recover(), rolls over into new unnamed instance and re-points target; zombie closed wakes never resurrect', async () => {
  // 1. Open instance with recurring wake + one-off wake -> close -> recurring kept with rollover=true, one-off removed
  const first = createInstance('sRollover', '2026-11', alice);
  const sibling = createInstance('sRollover', '2026-10', alice);
  const rec = setWake(first.id, {
    at: '2026-12-07T02:00:00.000Z',
    from: alice,
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    times: ['10:00', '16:00'],
    tz: 'Asia/Hong_Kong',
    text: 'Check funding',
  });
  const once = setWake(first.id, { at: '2030-01-01T00:00:00.000Z', from: alice, text: 'One-off note' });

  // While open, fires on exact instance `first` (never hijacked by `sibling`)
  fire();
  assert.ok(first.log.some(e => e.op === 'wake' && e.text === 'Check funding'));
  assert.equal(sibling.log.some(e => e.op === 'wake'), false);
  assert.equal(wakes().pending[rec.id].target, first.id);

  // Close `first` -> onInstanceClosed marks recurring wake rollover:true and removes one-off wake
  await first.close({ email: alice, name: 'Alice' });
  onInstanceClosed(first.id);
  assert.equal(wakes().pending[once.id], undefined, 'one-off wake removed on close');
  assert.equal(wakes().pending[rec.id].target, first.id);
  assert.equal(wakes().pending[rec.id].rollover, true, 'recurring wake marked rollover=true on close');

  // Seed a pre-existing ZOMBIE recurring wake on an already-closed instance WITHOUT rollover=true!
  const zombieInst = createInstance('sZombie', 'Old-2026-09', alice);
  await zombieInst.close({ email: alice, name: 'Alice' });
  mutateRawWakes(w => {
    w.pending.zombie1 = {
      target: zombieInst.id,
      at: '2026-09-15T01:00:00.000Z',
      from: alice,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      request: false,
      text: 'Ancient dead schedule',
    };
    w.pending.zombie2 = {
      target: zombieInst.id,
      at: '2026-09-16T01:00:00.000Z',
      from: alice,
      monthly: { kind: 'workday', n: 1 },
      request: false,
      text: 'Ancient dead monthly',
      paused: true,
    };
  });

  // Test fire() on zombie1 BEFORE recover() -> must NOT resurrect or spawn any instance or request!
  clearFired();
  fire();
  assert.equal(instances('sZombie').filter(i => !i.hole).length, 1, 'zombie recurring wake must NEVER spawn a new instance');
  assert.equal(Object.values(wakes().requests).filter(r => r.series === 'sZombie').length, 0, 'zombie wake creates zero requests');
  assert.equal(wakes().pending.zombie1, undefined, 'zombie wake removed cleanly on fire');

  // Verify `rec` rolled over cleanly into a new unnamed instance AND re-pointed `target`!
  const rolled = instances('sRollover').find(i => i.label === 'Untitled');
  assert.ok(rolled, 'rollover spawned Untitled instance');
  assert.equal(rolled!.doc.status, 'open');
  assert.ok(rolled!.log.some(e => e.op === 'wake' && e.text === 'Check funding'));
  assert.equal(wakes().pending[rec.id].target, rolled!.id, 'recurring wake re-pointed to newly created instance');
  assert.equal(wakes().pending[rec.id].rollover, undefined, 'rollover flag cleared after re-pointing');
  assert.equal(wakes().pending[rec.id].at, '2026-12-08T02:00:00.000Z', 'advanced to next occurrence');

  // Verify recover() preserves a closed rollover=true wake across restart while pruning zombie2 (without rollover)
  await rolled!.close({ email: alice, name: 'Alice' });
  onInstanceClosed(rolled!.id);
  assert.equal(wakes().pending[rec.id].rollover, true);
  recover();
  assert.equal(wakes().pending.zombie2, undefined, 'recover() prunes closed-instance wake without rollover=true');
  assert.equal(wakes().pending[rec.id]?.rollover, true, 'recover() preserves closed-instance wake with rollover=true');
  assert.equal(wakes().pending[rec.id]?.target, rolled!.id);

  // Agent-created recurring wake rolling over must NOT false-trigger siblingWake on subsequent open fires!
  const agentInst = createInstance('sRollover', 'AgentSrc', alice);
  const lease = authority(agentInst);
  const fakeActive = { inst: agentInst, n: 1, runner: lease.owner, authority: lease, token: 'tok-agent', workspace: lease.workspace, view: view(agentInst) } as any;
  active.set(agentInst.id, fakeActive);
  byToken.set('tok-agent', fakeActive);
  const agentRec = setWake(agentInst.id, { at: '2026-12-07T02:00:00.000Z', from: 'Acme/Bank Rec/AgentSrc', inst: agentInst.id, days: ['mon', 'tue', 'wed', 'thu', 'fri'], times: ['10:00', '16:00'], tz: 'Asia/Hong_Kong', text: 'Agent loop' });
  active.delete(agentInst.id);
  byToken.delete('tok-agent');
  await agentInst.close({ email: alice, name: 'Alice' });
  onInstanceClosed(agentInst.id);
  clearFired();
  fire();
  const nextAgentId = wakes().pending[agentRec.id].target;
  assert.notEqual(nextAgentId, agentInst.id);
  const nextAgentInst = instance(nextAgentId);
  assert.equal(nextAgentInst.doc.status, 'open');
  // Second fire while `nextAgentInst` is open must wake it directly (NOT demote to unauthorized sibling request!)
  clearFired();
  fire();
  assert.equal(Object.values(wakes().requests).filter(r => r.series === 'sRollover' && r.text === 'Agent loop').length, 0);
  assert.equal(nextAgentInst.log.filter(e => e.op === 'wake' && e.text === 'Agent loop').length, 2);

  // Rollover when MAX_OPEN reached -> creates series Request and keeps rollover=true
  const m1 = createInstance('sMaxOpen', 'M1', alice);
  createInstance('sMaxOpen', 'M2', alice);
  createInstance('sMaxOpen', 'M3', alice);
  const mRec = setWake(m1.id, { at: '2026-12-07T02:00:00.000Z', from: alice, days: ['mon', 'tue', 'wed', 'thu', 'fri'], text: 'Cap test' });
  await m1.close({ email: alice, name: 'Alice' });
  onInstanceClosed(m1.id);
  createInstance('sMaxOpen', 'M4', alice); // now 3 open (M2, M3, M4)
  clearFired();
  fire();
  assert.equal(instances('sMaxOpen').filter(i => i.doc.status === 'open').length, 3);
  assert.equal(wakes().pending[mRec.id].rollover, true, 'rollover stays armed when MAX_OPEN deferred');
  assert.ok(Object.values(wakes().requests).some(r => r.series === 'sMaxOpen' && !r.target && r.label === 'Untitled'));

  // Rollover when !authorized (autonomous consent off) -> creates series Request instead of dropping
  const u1 = createInstance('sUnauth', 'U1', alice);
  const uRec = setWake(u1.id, { at: '2030-01-07T02:00:00.000Z', from: alice, days: ['mon', 'tue', 'wed', 'thu', 'fri'], text: 'Needs approval' });
  await u1.close({ email: alice, name: 'Alice' });
  onInstanceClosed(u1.id);
  mutateRawWakes(w => { w.pending[uRec.id].at = '2026-12-07T02:00:00.000Z'; w.fired = {}; });
  fire();
  assert.equal(instances('sUnauth').filter(i => i.doc.status === 'open').length, 0);
  assert.equal(wakes().pending[uRec.id].rollover, true);
  assert.ok(Object.values(wakes().requests).some(r => r.series === 'sUnauth' && !r.target && r.label === 'Untitled' && r.text === 'Needs approval'));
});

test('wake-check works safely on unnamed target=series wakes and on closed-instance rollover without creating empty instances on stop', { timeout: 45_000 }, async () => {
  const wcTmp = mkdtempSync(join(tmpdir(), 'rf-wakes-wc-'));
  const dataRoot = join(wcTmp, 'data');
  const owner = 'owner@demo.test';
  mkdirSync(join(dataRoot, '.rf'), { recursive: true });
  writeFileSync(join(dataRoot, '.rf', 'tree.json'), JSON.stringify({
    ...AUTHORITY_FORMAT,
    tree: { workspaces: { ws: { name: 'Ops', owners: [owner], members: [] } }, series: {} },
  }));
  writeFileSync(join(dataRoot, '.rf', 'users.json'), JSON.stringify({ [owner]: { name: 'Owner', role: 'admin' } }));
  writeFileSync(join(dataRoot, '.rf', 'capabilities.json'), JSON.stringify({ publish: [], create: [], keepalive: [], 'wake-check': [owner] }));
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(r => probe.close(() => r()));
  const base = `http://127.0.0.1:${port}`;
  const wcEntra = await idp();
  const env = { ...process.env, ...wcEntra.env(base), RF_ADMINS: owner, RF_MAX_RUNS: '4', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '50', RF_SCRATCH: join(wcTmp, 'scratch') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  let proc: ChildProcess | undefined;
  try {
    proc = spawn(process.execPath, ['src/server.ts', dataRoot, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr!.on('data', d => { errBuf += d; });
    await new Promise<void>((resolve, reject) => {
      proc!.stdout!.on('data', d => String(d).includes('rollforward on') && resolve());
      proc!.once('exit', code => reject(new Error(`server exited ${code}: ${errBuf}`)));
    });
    const loginRes = await wcEntra.signIn(base, owner);
    const cookie = loginRes.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    const call = (method: string, path: string, body?: unknown) =>
      fetch(base + path, { method, headers: { cookie }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    const wakesFile = join(dataRoot, '.rf', 'wakes.json');
    const readWakes = () => JSON.parse(readFileSync(wakesFile, 'utf8'));

    // Create series & closed seed instance with working/check_stop.py and working/check_go.py
    const { id: sid } = await (await call('POST', '/api/series', { workspace: 'ws', name: 'Checked', logins: [], autonomous: true })).json();
    const { id: seedId } = await (await call('POST', `/api/series/${sid}`, { label: '2026-11', quiet: true })).json();
    const seedDir = join(dataRoot, 'series', sid, 'content', '2026-11');
    writeFileSync(join(seedDir, 'working', 'check_stop.py'), `import json\nprint(json.dumps({"decision": "stop", "message": "Nothing new yet"}))\n`);
    writeFileSync(join(seedDir, 'working', 'check_go.py'), `import json\nprint(json.dumps({"decision": "continue", "message": "New file arrived"}))\n`);
    assert.equal((await call('POST', `/api/instances/${seedId}/close`, { quiet: true })).status, 200);

    // 1. Unnamed target=series wake with check_stop.py -> 0 empty instances created!
    const wSeries = await (await call('PUT', `/api/wakes/${sid}`, {
      at: new Date(Date.now() + 300).toISOString(),
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      times: ['10:00', '16:00'],
      tz: 'Asia/Hong_Kong',
      check: 'working/check_stop.py',
    })).json();
    assert.ok(wSeries.id);
    // Move `at` slightly in the past so the 50ms ticker fires it right away
    {
      const w = readWakes();
      w.pending[wSeries.id].at = '2026-12-07T02:00:00.000Z';
      writeFileSync(wakesFile, JSON.stringify(w));
    }
    const waitUntil = async (fn: () => Promise<boolean> | boolean, ms = 15_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await fn()) return;
        await new Promise(r => setTimeout(r, 60));
      }
      throw new Error('timed out waiting for wake check');
    };
    await waitUntil(() => (readWakes().pending[wSeries.id]?.skipCount ?? 0) >= 1);
    const listAfterStop = (await (await call('GET', '/api')).json())[0].series.find((s: any) => s.id === sid);
    assert.equal(listAfterStop.instances.filter((i: any) => i.status === 'open').length, 0, 'stop on unnamed series wake creates 0 empty instances');
    assert.equal((await call('DELETE', `/api/wakes/${wSeries.id}`)).status, 200);

    // 2. Closed-instance rollover wake with wake-check reading closed instance's working/check_stop.py then check_go.py!
    const { id: i2 } = await (await call('POST', `/api/series/${sid}`, { label: '2026-12', quiet: true })).json();
    const i2Dir = join(dataRoot, 'series', sid, 'content', '2026-12');
    writeFileSync(join(i2Dir, 'working', 'roll_stop.py'), `import json\nprint(json.dumps({"decision": "stop", "message": "Rollover waiting"}))\n`);
    writeFileSync(join(i2Dir, 'working', 'roll_go.py'), `import json\nprint(json.dumps({"decision": "continue", "message": "Rollover triggered"}))\n`);
    const wRoll = await (await call('PUT', `/api/wakes/${i2}`, {
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      times: ['10:00', '16:00'],
      tz: 'Asia/Hong_Kong',
      check: 'working/roll_stop.py',
    })).json();
    assert.equal((await call('POST', `/api/instances/${i2}/close`, { quiet: true })).status, 200);
    assert.equal(readWakes().pending[wRoll.id].rollover, true);
    // Trigger rollover stop check
    {
      const w = readWakes();
      w.pending[wRoll.id].at = '2026-12-07T02:00:00.000Z';
      w.fired = {};
      writeFileSync(wakesFile, JSON.stringify(w));
    }
    await waitUntil(() => (readWakes().pending[wRoll.id]?.skipCount ?? 0) >= 1);
    const listAfterRollStop = (await (await call('GET', '/api')).json())[0].series.find((s: any) => s.id === sid);
    assert.equal(listAfterRollStop.instances.filter((i: any) => i.status === 'open').length, 0, 'stop on rollover check creates 0 empty instances');
    assert.equal(readWakes().pending[wRoll.id].rollover, true);

    // Switch check via PATCH to working/roll_go.py and trigger -> spawns Untitled and re-points target!
    assert.equal((await call('PATCH', `/api/wakes/${wRoll.id}`, { check: 'working/roll_go.py' })).status, 200);
    {
      const w = readWakes();
      w.pending[wRoll.id].at = '2026-12-07T08:00:00.000Z';
      w.fired = {};
      writeFileSync(wakesFile, JSON.stringify(w));
    }
    await waitUntil(() => readWakes().pending[wRoll.id]?.target !== i2);
    const afterRollGo = readWakes().pending[wRoll.id];
    assert.notEqual(afterRollGo.target, i2, 'rollover wake-check continue re-points target to created instance');
    assert.equal(afterRollGo.rollover, undefined);
    const createdDoc = await (await call('GET', `/api/instances/${afterRollGo.target}`)).json();
    assert.equal(createdDoc.doc.status, 'open');
    assert.ok(createdDoc.log.some((e: any) => e.op === 'wake' && e.text === 'Rollover triggered'));
  } finally {
    proc?.kill('SIGTERM');
    wcEntra.close();
    rmSync(wcTmp, { recursive: true, force: true });
  }
});

test('resumeSchedule advances past-due recurring wake to next future occurrence without firing backlogged runs', () => {
  const now = new Date('2026-12-10T04:00:00.000Z'); // Thu 12:00 HKT
  const pastWake = {
    at: '2026-12-01T02:00:00.000Z', // 9 days in the past!
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    times: ['10:00', '13:00', '16:00'],
    tz: 'Asia/Hong_Kong',
  };
  const resumed = resumeSchedule(pastWake, now);
  assert.equal(resumed.at, '2026-12-10T05:00:00.000Z', 'recomputed to Thu 13:00 HKT (next future slot)');
  assert.ok(Date.parse(resumed.at) > now.getTime());

  // Already-future wake stays untouched on resume
  const futureWake = { ...pastWake, at: '2026-12-11T02:00:00.000Z' };
  assert.equal(resumeSchedule(futureWake, now).at, '2026-12-11T02:00:00.000Z');
});

// ---- Full HTTP API + CLI integration tests ----
test('HTTP API: PATCH /api/wakes/:id (Edit/Pause/Resume), promote:true on single task, scheduleRevision hash, close rollover, and CLI flags', { timeout: 60_000 }, async () => {
  const apiTmp = mkdtempSync(join(tmpdir(), 'rf-wakes-http-'));
  const dataRoot = join(apiTmp, 'data');
  const admin = 'admin@demo.test', owner = 'owner@demo.test', collab = 'collab@demo.test';
  mkdirSync(join(dataRoot, '.rf'), { recursive: true });
  writeFileSync(join(dataRoot, '.rf', 'tree.json'), JSON.stringify({
    ...AUTHORITY_FORMAT,
    tree: {
      workspaces: { ws: { name: 'Ops', owners: [admin], members: [owner, collab] } },
      series: {},
    },
  }));
  writeFileSync(join(dataRoot, '.rf', 'users.json'), JSON.stringify({
    [admin]: { name: 'Admin', role: 'admin' },
    [owner]: { name: 'Owner', role: 'user' },
    [collab]: { name: 'Collab', role: 'user' },
  }));
  const probe = createServer();
  await new Promise<void>(r => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(r => probe.close(() => r()));
  const base = `http://127.0.0.1:${port}`;
  const httpEntra = await idp();
  const env = { ...process.env, ...httpEntra.env(base), RF_ADMINS: admin, RF_MAX_RUNS: '0', RF_MIN_FREE_GB: '0', RF_WAKE_TICK_MS: '600000', RF_SCRATCH: join(apiTmp, 'scratch') };
  for (const key of ['OPENROUTER_API_KEY', 'EXA_API_KEY', 'RF_BROWSER_URL', 'RF_TUNNEL_URL']) delete env[key];
  let proc: ChildProcess | undefined;
  try {
    proc = spawn(process.execPath, ['src/server.ts', dataRoot, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr!.on('data', d => { errBuf += d; });
    await new Promise<void>((resolve, reject) => {
      proc!.stdout!.on('data', d => String(d).includes('rollforward on') && resolve());
      proc!.once('exit', code => reject(new Error(`server exited ${code}: ${errBuf}`)));
    });
    const cookies: Record<string, string> = {};
    for (const who of [admin, owner, collab]) {
      const loginRes = await httpEntra.signIn(base, who);
      cookies[who] = loginRes.headers.getSetCookie().find(c => c.startsWith('rf_session='))!.split(';')[0];
    }
    const call = (method: string, path: string, body?: unknown, who = owner) =>
      fetch(base + path, { method, headers: { cookie: cookies[who] }, ...(body !== undefined && { body: JSON.stringify(body) }) });

    // Create a series owned by `owner`
    const sRes = await call('POST', '/api/series', { workspace: 'ws', name: 'Treasury', logins: [], autonomous: true });
    assert.equal(sRes.status, 200);
    const { id: sid } = await sRes.json();
    const iRes = await call('POST', `/api/series/${sid}`, { label: '2026-12', quiet: true });
    assert.equal(iRes.status, 200);
    const { id: instId } = await iRes.json();

    // 1. PUT unnamed series wake with weekly multi-time & tz (no `at` needed -> computed automatically!)
    const wPut = await call('PUT', `/api/wakes/${sid}`, {
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      times: ['10:00', '13:00', '16:00'],
      tz: 'Asia/Hong_Kong',
      text: 'Check treasury',
    });
    assert.equal(wPut.status, 200, await wPut.clone().text());
    const w1 = await wPut.json();
    assert.equal(w1.target, sid);
    assert.equal(w1.label, undefined);
    assert.deepEqual(w1.times, ['10:00', '13:00', '16:00']);
    assert.equal(w1.tz, 'Asia/Hong_Kong');
    assert.ok(Date.parse(w1.at) > Date.now());

    // 2. Mutually exclusive days + monthly returns 400
    const badBoth = await call('PUT', `/api/wakes/${sid}`, {
      days: 'mon-fri',
      monthly: { kind: 'last' },
      times: ['09:00'],
      tz: 'UTC',
    });
    assert.equal(badBoth.status, 400);

    // 3. seriesOwnerSchedules includes times, monthly, tz, paused in scheduleRevision
    const cred1 = await (await call('GET', `/api/series/${sid}/credentials`)).json();
    assert.equal(cred1.schedules.length, 1);
    assert.deepEqual(cred1.schedules[0].times, ['10:00', '13:00', '16:00']);
    assert.equal(cred1.schedules[0].tz, 'Asia/Hong_Kong');
    const rev1 = cred1.scheduleRevision;

    // 4. Collaborator cannot PATCH owner's wake (403); owner & workspace manager can!
    const collabPatch = await call('PATCH', `/api/wakes/${w1.id}`, { paused: true }, collab);
    assert.equal(collabPatch.status, 403);

    // Pause via PATCH (updates scheduleRevision!)
    const pauseRes = await call('PATCH', `/api/wakes/${w1.id}`, { paused: true });
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).paused, true);
    const cred2 = await (await call('GET', `/api/series/${sid}/credentials`)).json();
    assert.equal(cred2.schedules[0].paused, true);
    assert.notEqual(cred2.scheduleRevision, rev1, 'scheduleRevision hashes paused state');

    // Simulate wake sitting paused past its `at`, then Resume -> `at` advances to future!
    const wakesFile = join(dataRoot, '.rf', 'wakes.json');
    const rawW = JSON.parse(readFileSync(wakesFile, 'utf8'));
    rawW.pending[w1.id].at = '2026-01-05T02:00:00.000Z';
    writeFileSync(wakesFile, JSON.stringify(rawW));
    const resumeRes = await call('PATCH', `/api/wakes/${w1.id}`, { paused: false });
    assert.equal(resumeRes.status, 200);
    const resumed = await resumeRes.json();
    assert.equal(resumed.paused, undefined);
    assert.ok(Date.parse(resumed.at) > Date.now(), 'resuming past-due recurring wake recomputes future at');

    // 5. Edit via PATCH: switch to monthly 1st workday, switch target to open instId, update text
    const editRes = await call('PATCH', `/api/wakes/${w1.id}`, {
      target: instId,
      days: null,
      monthly: { kind: 'workday', n: 1 },
      times: ['09:30'],
      tz: 'Asia/Hong_Kong',
      text: 'Monthly close',
    });
    assert.equal(editRes.status, 200, await editRes.clone().text());
    const edited = await editRes.json();
    assert.equal(edited.target, instId);
    assert.equal(edited.days, undefined);
    assert.deepEqual(edited.monthly, { kind: 'workday', n: 1 });
    assert.deepEqual(edited.times, ['09:30']);
    assert.equal(edited.text, 'Monthly close');
    const cred3 = await (await call('GET', `/api/series/${sid}/credentials`)).json();
    assert.deepEqual(cred3.schedules[0].monthly, { kind: 'workday', n: 1 });
    assert.notEqual(cred3.scheduleRevision, cred2.scheduleRevision);

    // 6. Close `instId` via HTTP API -> recurring wake stays in wakes.json with rollover: true!
    const closeRes = await call('POST', `/api/instances/${instId}/close`, { quiet: true });
    assert.equal(closeRes.status, 200, await closeRes.clone().text());
    const afterClose = JSON.parse(readFileSync(wakesFile, 'utf8'));
    assert.equal(afterClose.pending[w1.id]?.rollover, true, 'HTTP close marks recurring instance wake rollover=true');

    // 7. Auto-promote Ungrouped task -> Series via promote: true
    const taskRes = await call('POST', '/api/series', { workspace: 'ws', single: true, logins: [], autonomous: true });
    assert.equal(taskRes.status, 200);
    const { id: taskId } = await taskRes.json();

    // Without promote: true -> 400 (backwards compatible!)
    assert.equal((await call('PUT', `/api/wakes/${taskId}`, { at: '+1d', text: 'Nope' })).status, 400);
    // Collaborator cannot promote -> 403
    assert.equal((await call('PUT', `/api/wakes/${taskId}`, { at: '+1d', promote: true }, collab)).status, 403);
    // Invalid wake payload with promote: true -> 400 and task MUST remain single: true
    assert.equal((await call('PUT', `/api/wakes/${taskId}`, { at: 'not-a-date', promote: true })).status, 400);
    assert.equal(JSON.parse(readFileSync(join(dataRoot, '.rf', 'tree.json'), 'utf8')).tree.series[taskId].single, true);
    // Valid wake payload with promote: true by owner -> promotes atomically and creates wake!
    const promRes = await call('PUT', `/api/wakes/${taskId}`, {
      days: ['mon', 'wed', 'fri'],
      times: ['10:00'],
      tz: 'Asia/Hong_Kong',
      text: 'Promoted series wake',
      promote: true,
    });
    assert.equal(promRes.status, 200, await promRes.clone().text());
    assert.equal(JSON.parse(readFileSync(join(dataRoot, '.rf', 'tree.json'), 'utf8')).tree.series[taskId].single, undefined, 'task promoted to series');

    // 8. People CLI (`src/rf-people.ts`): unnamed series wake, --monthly, --times, --tz, --pause, --resume
    const tokRes = await call('POST', '/tokens', { name: 'cli', days: 7 });
    assert.equal(tokRes.status, 200);
    const { token } = await tokRes.json();
    const cliHome = join(apiTmp, 'cli-home');
    mkdirSync(join(cliHome, '.config'), { recursive: true });
    writeFileSync(join(cliHome, '.config', 'rollforward.json'), JSON.stringify({ url: base, token }));
    const runCli = (...cliArgs: string[]) => spawnSync(process.execPath, ['src/rf-people.ts', ...cliArgs], {
      env: { ...process.env, HOME: cliHome }, encoding: 'utf8',
    });
    const cliSet = runCli('wake', 'Ops/Treasury', 'next', 'Monthly run', '--monthly', '1st-workday', '--times', '09:00,15:00', '--tz', 'Asia/Hong_Kong');
    assert.equal(cliSet.status, 0, cliSet.stderr);
    assert.match(cliSet.stdout, /then monthly \(1st workday\) at 09:00, 15:00 \(Asia\/Hong_Kong\)/);
    const cliWakeId = cliSet.stdout.match(/^wake (\w+) /)?.[1]!;
    assert.ok(cliWakeId);
    const cliPause = runCli('wake', '--pause', cliWakeId);
    assert.equal(cliPause.status, 0, cliPause.stderr);
    assert.match(cliPause.stdout, /paused/);
    const cliList = runCli('wakes', 'Ops/Treasury');
    assert.equal(cliList.status, 0, cliList.stderr);
    assert.match(cliList.stdout, /\[paused\]/);
    const cliResume = runCli('wake', '--resume', cliWakeId);
    assert.equal(cliResume.status, 0, cliResume.stderr);
    assert.match(cliResume.stdout, new RegExp(`resumed ${cliWakeId}`));
    const cliCancel = runCli('wake', '--cancel', cliWakeId);
    assert.equal(cliCancel.status, 0, cliCancel.stderr);

    // 9. Agent CLI (`src/rf.ts`): unnamed `rf wake .. AT`, --times, --monthly, --tz, --pause, --resume, --cancel
    // Use a tiny local proxy to supply /api/resolve for src/rf.ts while forwarding /api/wakes directly to the real server!
    const { createServer: createHttp } = await import('node:http');
    const proxy = createHttp(async (req, res) => {
      if (req.url?.startsWith('/api/resolve')) {
        const p = new URL(req.url, 'http://localhost').searchParams.get('path');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(p === '..' ? { id: sid, kind: 'series' } : { id: instId, kind: 'instance' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const fwd = await fetch(base + req.url!, {
        method: req.method,
        headers: { cookie: cookies[owner] },
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      res.writeHead(fwd.status, { 'content-type': fwd.headers.get('content-type') ?? 'text/plain' });
      res.end(await fwd.text());
    });
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = (proxy.address() as { port: number }).port;
    const runAgent = (...rfArgs: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((ok, fail) => {
      const child = spawn(process.execPath, ['src/rf.ts', ...rfArgs], {
        env: { ...process.env, RF_URL: `http://127.0.0.1:${proxyPort}`, RF_TOKEN: 'test-tok', RF_INSTANCE: instId },
      });
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('error', fail).on('exit', status => ok({ status, stdout, stderr }));
    });
    try {
      const a1 = await runAgent('wake', '..', 'next', '--monthly', 'last-workday', '--times', '10:00,16:00', '--tz', 'Asia/Hong_Kong', 'Month end check');
      assert.equal(a1.status, 0, a1.stderr);
      assert.match(a1.stdout, /set: \.\. starts a new instance at .*then monthly \(last workday\) at 10:00, 16:00 \(Asia\/Hong_Kong\) \(wake (\w+)\)/);
      const aId = a1.stdout.match(/\(wake (\w+)\)/)![1];
      const aPause = await runAgent('wake', '--pause', aId);
      assert.equal(aPause.status, 0, aPause.stderr);
      assert.match(aPause.stdout, new RegExp(`paused wake ${aId}`));
      const aResume = await runAgent('wake', '--resume', aId);
      assert.equal(aResume.status, 0, aResume.stderr);
      assert.match(aResume.stdout, new RegExp(`resumed wake ${aId} \\(next `));
      const aCancel = await runAgent('wake', '--cancel', aId);
      assert.equal(aCancel.status, 0, aCancel.stderr);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>(r => proxy.close(() => r()));
    }
  } finally {
    proc?.kill();
    httpEntra.close();
    rmSync(apiTmp, { recursive: true, force: true });
  }
});
