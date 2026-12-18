import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { parseArgs } from 'node:util';

// The agent's rf calls /api as a run; /agent holds what only a run has.
const HELP: Record<string, string> = {
  show: `rf show
  Prints the screen, {"rev", "status", "items"}.`,
  put: `rf put FILE|-
  Replaces the screen with FILE, which carries the rev you last read. It fails if the screen moved since (people may have
  uploaded): run rf show and merge. It fails, with the reasons, unless every item has a unique id, a name and a kind (input,
  step or output); from names items, never in a circle; file is null or an existing file under upload/ or working/; and status
  is left out or as it is.`,
  comment: `rf comment TARGET [--in cN | --on ITEM[@REF]] [--ask | --propose] [--to EMAIL] [--request] TEXT|-
rf comment SERIES [--json]
rf comment --mine [--json]
  TARGET is . for your own instance, or a series path such as .. for your series or ../../<series> for another series in your workspace (runs cannot comment inside another instance).
  --in replies under cN. --on starts a thread on an item or a place in its file, such as ar-aging@Sheet1!C22.
  In TEXT, [name](PATH) links a file and ![name](PATH) shows an image. Link a comment with cN, [name](#cN), or
  [name](../<label>#cN) for another instance. - reads TEXT from stdin.
  In your own instance, --ask asks for information and --propose asks for approval to act. Either waits on --to EMAIL,
  else the series owner. Propose one business outcome per decision, with its mechanical steps together. For a one-off,
  prepare privately and ask once on the finished item, before it leaves the series or changes anything outside it.
  Say what will happen, where or to whom, and link the exact files. Before acting, use git diff against the signoff commit
  to check that what you use is unchanged. A reply is not approval, and a one-off approval does not carry forward.
  --request marks a series-level note as a request for the series owner to consider, not authority to act.
  Without TEXT, list a series' chronological notes; --mine lists your own notes.`,
  settle: `rf settle cN withdrawn|taken|aside [--see cM] TEXT|-
  Withdraw a pending question or proposal (withdrawn) in your instance, or settle a legacy instance note cN (taken|aside).
  Series notes (nN) are a chronological log and are not settled. --see links a comment in your instance. - reads TEXT from stdin.`,
  commit: `rf commit [-m] MESSAGE|-
  Commits your instance's whole folder as it is now, in your name, to its history: the folder is a repository, which only the
  server commits; read it with git log, show or diff, such as git diff HEAD -- working. Each run's end commits it too, in your
  name, and an approval and closing, in the name of whoever approved or closed.`,
  rename: `rf rename LABEL
  Renames your own open instance (and its task name if this is an ungrouped task) to LABEL. Your running sandbox keeps its
  start-of-run folder path until this run ends; later runs start under the new label.`,
  wake: `rf wake TARGET AT [--label LABEL] [--days DAYS] [--times HH:MM,...] [--monthly RULE] [--tz IANA] [--check PATH [--deadline ISO] [--max-stale MIN] [--backstop-hours H]] [TEXT] | rf wake --cancel|--pause|--resume ID
  Schedules a later run of your own series, with who woke it and TEXT. Execution requires your series owner's autonomous consent;
  otherwise it waits as a request for that owner. TARGET is . for your own instance, or .. for your series to start a new instance
  (unnamed unless --label LABEL is given); any wake resolving to an existing sibling instance waits as a request for your owner. Runs can only wake their own
  series (use rf comment .. or rf comment ../../<series> for read-only series-level notes).
  AT is now, +<n>m, +<n>h, +<n>d, a date and time with its offset (such as 2026-09-14T07:00+08:00), or next
  (next requires --times with recurrence: --days or --monthly). --days, such as mon-fri or mon,wed,fri, repeats it each week on those days; --monthly accepts
  1st-workday, workday:N, last-workday, last, or day:N. --times, such as 10:00,13:00,16:00, sets multiple 24h times of day
  in --tz (an IANA timezone such as Asia/Hong_Kong). A series' optional legacy LABEL with a date moves on with weekly days.
  A target has as many wakes as are set, firing at least 15 minutes apart; setting a series' wake for a LABEL already pending moves it.
  Each run's first message lists the wakes pending for its instance and series, by ID, which --cancel cancels, --pause pauses,
  and --resume resumes. A closed instance can't be woken directly: use rf outcome PATH TEXT to record an outcome. With the
  owner's period-close capability, closing ends schedules for that instance. Otherwise recurring wakes may roll over.
  With the owner's wake-check capability, --check working/FILE.py or working/FILE.ts checks a wake of your own series in the
  read-only sandbox, with rf show, live skills at $RF_SKILLS and the selected indexes. Print just {"decision":"stop","message":"No new files"} or
  {"decision":"continue","message":"New file found"}. Errors or stale index caches (older than 150m by default, or --max-stale MIN)
  fall through to Pi. --deadline TIME (ISO with offset) makes Pi run by that time even if the check would stop; recurring
  checks also fall through to Pi after 24h of skipped checks by default (or --backstop-hours H).`,
  outcome: `rf outcome PATH [--on ITEM[@REF]] [--in THREAD] TEXT|-
  Records a free-text outcome on a closed instance of your own series, such as ../<label>, or an item of it, at a place in
  its file if given, as a later entry it keeps; it is never changed. It links your instance, and THREAD of yours, where the
  follow-up is; each run's first message lists outcomes on the instances before it. - reads TEXT from stdin.`,
  delivered: `rf delivered ITEM --to WHERE --receipt WHAT
  Records that you delivered the output ITEM outside: where to, such as "E1, batch 4471" or the mail's recipients, and what
  proves it, such as the document number a website gave, or the Message-ID or the file's id and eTag Microsoft 365 gave.`,
  repeats: `rf repeats
  Lists the current owner's repeat approvals applicable to this run. Read-only.`,
  expired: `rf expired NAME
  Says the website NAME signed your series owner out, as when it shows its sign-in page: its browser closes and your series owner is asked to
  sign in again; once they do, the instance resumes automatically if autonomous runs are enabled, or waits for the owner to comment or wake it.`,
};
const USAGE = `${Object.values(HELP).map(h => h.split('\n  ')[0]).join('\n')}\nrf help COMMAND`;
const [cmd, ...args] = process.argv.slice(2);
const anchorOptions = '[--in cN | --on ITEM[@REF]]';
const REPLACEMENTS = new Map([
  ['note', 'Use rf comment SERIES TEXT (series notes are a chronological log and are not settled)'],
  ['say', `Use rf comment ${cmd === 'say' && args.includes('--at') ? 'PATH' : '.'} ${anchorOptions} TEXT`],
  ['ask', `Use rf comment . --ask ${anchorOptions} [--to EMAIL] TEXT`],
  ['propose', `Use rf comment . --propose ${anchorOptions} [--to EMAIL] TEXT`],
  ['withdraw', 'Use rf settle cN withdrawn [--see cM] TEXT'],
  ['wakes', 'Pending wakes are listed in your first message; use rf wake TARGET AT ... or rf wake --cancel ID'],
  ['correct', 'Use rf outcome PATH [--on ITEM[@REF]] [--in THREAD] TEXT'],
]);
// node:http, not fetch, which gives up on an answer after 5 minutes.
const send = (method: string, path: string, body?: string | Buffer) => new Promise<{ ok: boolean; status: number; text: string }>((ok, fail) => {
  const req = request(`${process.env.RF_URL}/${path}`, { method, headers: { authorization: `Bearer ${process.env.RF_TOKEN}` } }, res => {
    const chunks: Buffer[] = [], status = res.statusCode!;
    res.on('data', c => chunks.push(c)).on('end', () => ok({ ok: status < 300, status, text: Buffer.concat(chunks).toString() }));
  });
  req.on('error', fail).end(body);
});
const usage = (c?: string) => ({ ok: false, text: c && HELP[c] ? HELP[c] : USAGE });

const instance = process.env.RF_INSTANCE, own = `api/instances/${instance}`;

async function comment() {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      in: { type: 'string' }, on: { type: 'string' }, ask: { type: 'boolean' }, propose: { type: 'boolean' },
      to: { type: 'string' }, request: { type: 'boolean' }, for: { type: 'string' }, mine: { type: 'boolean' }, json: { type: 'boolean' },
    } });
  } catch (e) { return { ok: false, text: (e as Error).message }; }
  const { values: { mine, json, ...flags }, positionals: [target, ...words] } = parsed;
  const writing = words.length > 0;
  if ((mine && target !== undefined) || (writing ? json : Object.keys(flags).length)) return usage('comment');

  let listed;
  if (mine) {
    listed = await send('GET', 'api/messages?mine=1');
    // A run has no legacy reader to fall back to.
    if (listed.status === 404 || listed.status === 405) return { ok: false, text: 'This server does not support rf comment --mine for runs.' };
  } else {
    if (!target?.trim() || /^(?:[-/]|[a-z][a-z\d+.-]*:)|[\\\x00-\x1f\x7f\x85\u2028\u2029]/i.test(target))
      return { ok: false, text: 'rf comment needs a relative target path (such as . or ..), or --mine' };
    const { in: thread, on, ask, propose, to, request, for: source } = flags;
    const at = on?.indexOf('@') ?? -1, item = at < 0 ? on : on!.slice(0, at), ref = at < 0 ? undefined : on!.slice(at + 1);
    if (thread !== undefined && (on !== undefined || !/^c[1-9]\d*$/.test(thread))) return { ok: false, text: 'Use --in cN or --on ITEM[@REF], not both' };
    if (on !== undefined && (!item?.trim() || (ref !== undefined && !ref.trim()))) return { ok: false, text: 'Use --on ITEM[@REF]' };
    if ((ask && propose) || (to !== undefined && (!(ask || propose) || !/^[^\s@]+@[^\s@]+$/.test(to))))
      return { ok: false, text: 'Use --ask or --propose, with optional --to EMAIL' };
    if (source !== undefined) {
      if (/^n[1-9]\d*$/.test(source)) return { ok: false, text: 'Series notes (nN) are a chronological log and cannot be linked to proposals; use ordinary rf comment . --propose TEXT' };
      if (!propose || !/^c[1-9]\d*$/.test(source)) return { ok: false, text: '--for cN requires --propose' };
    }
    const wordsText = words.join(' '), text = wordsText === '-' ? readFileSync(0, 'utf8') : wordsText;
    if (writing && !text.trim()) return usage('comment');

    let targetAt = { id: instance, kind: 'instance' };
    if (target !== '.' || !instance) {
      const found = await send('GET', `api/resolve?path=${encodeURIComponent(target)}`);
      if (!found.ok) return found;
      targetAt = JSON.parse(found.text);
    }
    const { id, kind } = targetAt;
    if (kind === 'series' && (thread !== undefined || on !== undefined || ask || propose))
      return { ok: false, text: 'Use an instance for --in, --on, --ask or --propose' };
    if (writing) return send('POST', 'api/messages', JSON.stringify({
      ...(kind === 'series' ? { series: id } : { instance: id }), text, thread, item, ref,
      ask: ask ? 'question' : propose ? 'proposal' : undefined, to, request, for: source,
    }));
    if (kind !== 'series') return { ok: false, text: `${target} is an instance: name its series to list notes` };
    listed = await send('GET', `api/series/${id}/notes`);
  }
  if (!listed.ok || json) return listed;
  const messages: {
    id?: string; path?: string; request?: true; seq: number; at: string; by: string; text: string;
    anchor?: unknown;
    settled?: { how?: string; op?: string; by: string; text: string };
  }[] = JSON.parse(listed.text);
  return { ok: true, text: messages.map(n => {
    const how = n.settled?.how ?? n.settled?.op;
    const isSeries = !n.anchor && !(n.id?.startsWith('c'));
    const state = isSeries ? '' : `  ${n.settled ? `${how === 'aside' ? 'set aside' : how} by ${n.settled.by}: ${n.settled.text}` : 'open'}`;
    return `${n.path ? `${n.path}#` : ''}${n.id ?? `n${n.seq}`}  ${n.at}  ${n.by}${state}${n.request ? ' [request]' : ''}\n  ${n.text}`;
  }).join('\n') || 'No messages.' };
}

const parseMonthlyFlag = (raw: string) => {
  const s = raw.trim().toLowerCase();
  if (s === 'last') return { kind: 'last' };
  if (s === 'last-workday') return { kind: 'last-workday' };
  const wd = /^(?:(\d+)(?:st|nd|rd|th)-workday|workday:(\d+))$/.exec(s);
  if (wd) return { kind: 'workday', n: Number(wd[1] ?? wd[2]) };
  const day = /^day:(\d+)$/.exec(s);
  if (day) return { kind: 'day', day: Number(day[1]) };
  return null;
};
const fmtMonthly = (m: { kind: string; day?: number; n?: number }) => {
  if (m.kind === 'day') return `day ${m.day}`;
  if (m.kind === 'last') return 'last day';
  if (m.kind === 'last-workday') return 'last workday';
  const n = m.n ?? 1, mod100 = n % 100;
  return `${n}${mod100 >= 11 && mod100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')} workday`;
};
// rf wake TARGET AT [--label LABEL] [--days DAYS] [--times HH:MM,...] [--monthly RULE] [--tz IANA] [TEXT]: the folder becomes an id, then the wake is set as a person sets one.
const wake = async () => {
  const o: Record<string, string> = {}, rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = /^--(label|days|times|monthly|tz|cancel|pause|resume|check|deadline|max-stale|backstop-hours)$/.exec(args[i])?.[1];
    if (flag) {
      if (args[i + 1] === undefined) return { ok: false, text: `--${flag} takes a value` };
      o[flag] = args[++i];
    }
    else rest.push(args[i]);
  }
  const validWakeId = (raw: string) => (/^[A-Za-z0-9_-]+$/.test(raw) ? encodeURIComponent(raw) : null);
  if (o.cancel !== undefined && !rest.length) {
    const wid = validWakeId(o.cancel);
    return wid ? send('DELETE', `api/wakes/${wid}`) : { ok: false, text: `invalid wake id: ${o.cancel}` };
  }
  if (o.pause !== undefined && !rest.length) {
    const wid = validWakeId(o.pause);
    if (!wid) return { ok: false, text: `invalid wake id: ${o.pause}` };
    const res = await send('PATCH', `api/wakes/${wid}`, JSON.stringify({ paused: true }));
    if (!res.ok) return res;
    return { ok: true, text: `paused wake ${o.pause}` };
  }
  if (o.resume !== undefined && !rest.length) {
    const wid = validWakeId(o.resume);
    if (!wid) return { ok: false, text: `invalid wake id: ${o.resume}` };
    const res = await send('PATCH', `api/wakes/${wid}`, JSON.stringify({ paused: false }));
    if (!res.ok) return res;
    const k = JSON.parse(res.text);
    return { ok: true, text: `resumed wake ${o.resume} (next ${k.at})` };
  }
  const [target, at, ...words] = rest;
  if (!target || !at) return usage('wake');
  let monthly;
  if (o.monthly !== undefined) {
    monthly = parseMonthlyFlag(o.monthly);
    if (!monthly) return { ok: false, text: '--monthly: use 1st-workday, workday:N, last-workday, last, or day:N' };
  }
  const times = o.times !== undefined ? o.times.split(',').map(s => s.trim()).filter(Boolean) : undefined;
  const found = await send('GET', `api/resolve?path=${encodeURIComponent(target)}`);
  if (!found.ok) return found;
  const num = (v?: string) => (v === undefined ? undefined : /^\d+$/.test(v) ? Number(v) : v);
  const { id, kind } = JSON.parse(found.text), set = await send('PUT', `api/wakes/${id}`, JSON.stringify({
    at, label: o.label, days: o.days, monthly, times, tz: o.tz, check: o.check, deadline: o.deadline,
    maxStaleMin: num(o['max-stale']), backstopHours: num(o['backstop-hours']), text: words.join(' ') || undefined,
  }));
  if (!set.ok) return set;
  const k = JSON.parse(set.text);
  const cadence = `${k.days ? `, then each ${k.days.join(', ')}` : k.monthly ? `, then monthly (${fmtMonthly(k.monthly)})` : ''}${k.times?.length ? ` at ${k.times.join(', ')}` : ''}${k.tz ? ` (${k.tz})` : ''}`;
  return { ok: true, text: `set: ${target} ${kind === 'series' ? (k.label ? `starts ${k.label}` : 'starts a new instance') : 'wakes'} at ${k.at}${cadence} (wake ${k.id})${k.check ? `; check ${k.check}${k.deadline ? ` until ${k.deadline}` : ''}${k.maxStaleMin ? `, max-stale ${k.maxStaleMin}m` : ''}${k.backstopHours ? `, backstop ${k.backstopHours}h` : ''}` : ''}` };
};

// rf outcome PATH …: the folder becomes an id, then the free-text outcome goes to that closed instance.
const outcome = async () => {
  const o: Record<string, string> = {}, words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = /^--(on|in)$/.exec(args[i])?.[1];
    if (flag) {
      if (args[i + 1] === undefined) return { ok: false, text: `--${flag} takes a value` };
      o[flag] = args[++i];
    } else words.push(args[i]);
  }
  const [path, ...said] = words, text = said.join(' ') === '-' ? readFileSync(0, 'utf8') : said.join(' ');
  if (!path || !text.trim()) return usage('outcome');
  const found = await send('GET', `api/resolve?path=${encodeURIComponent(path)}`);
  if (!found.ok) return found;
  const at = o.on?.indexOf('@') ?? -1, item = at >= 0 ? o.on!.slice(0, at) : o.on, ref = at >= 0 ? o.on!.slice(at + 1) : undefined;
  return send('POST', `api/instances/${JSON.parse(found.text).id}/outcome`, JSON.stringify({ text, item, ref, thread: o.in }));
};

async function settle() {
  const [id, how, ...tail] = args;
  let parsed;
  try { parsed = parseArgs({ args: tail, allowPositionals: true, options: { see: { type: 'string' } } }); }
  catch (e) { return { ok: false, text: (e as Error).message }; }
  const { values: { see }, positionals } = parsed;
  if (/^n[1-9]\d*$/.test(id ?? '')) return { ok: false, text: 'Series notes (nN) are a chronological log and are not settled' };
  if (!/^c[1-9]\d*$/.test(id ?? '') || !['taken', 'aside', 'withdrawn'].includes(how) ||
      (see !== undefined && !/^c[1-9]\d*$/.test(see))) return usage('settle');
  const words = positionals.join(' '), text = words === '-' ? readFileSync(0, 'utf8') : words;
  if (!text.trim()) return usage('settle');
  if (!instance) return { ok: false, text: 'rf settle needs RF_INSTANCE' };
  return send('POST', 'api/messages', JSON.stringify({ instance, id, how, text, see }));
}

async function rename() {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) return usage('rename');
  const label = args.join(' ').trim();
  if (!label) return usage('rename');
  if (!instance) return { ok: false, text: 'rf rename needs RF_INSTANCE' };
  const r = await send('POST', `${own}/rename?as=${encodeURIComponent(label)}`);
  if (!r.ok) return r;
  let finalLabel = label;
  try {
    const parsed = JSON.parse(r.text);
    if (typeof parsed?.label === 'string' && parsed.label) finalLabel = parsed.label;
  } catch { /* plain text response */ }
  return { ok: true, text: `renamed to ${finalLabel}` };
}

let res;
const replacement = REPLACEMENTS.get(cmd);
if (replacement) res = { ok: false, text: replacement };
else if (cmd === 'show') res = await send('GET', instance ? `${own}/screen` : 'api/check/screen');
else if (cmd === 'repeats' && !args.length) res = await send('GET', 'agent/repeats');
else if (cmd === 'put' && args[0]) res = await send('PUT', `${own}/screen`, readFileSync(args[0] === '-' ? 0 : args[0]));
else if (cmd === 'comment') res = await comment();
else if (cmd === 'settle') res = await settle();
else if (cmd === 'wake') res = await wake();
else if (cmd === 'outcome') res = await outcome();
else if (cmd === 'rename') res = await rename();
else if (cmd === 'commit') {
  const words = args[0] === '-m' ? args.slice(1) : args, message = words.join(' ') === '-' ? readFileSync(0, 'utf8') : words.join(' ');
  res = message.trim() ? await send('POST', `${own}/commit`, JSON.stringify({ message })) : usage('commit');
}
else if (['expired', 'delivered'].includes(cmd) && args.length >= 1) res = await send('POST', `agent/${cmd}`, JSON.stringify({ args }));
else if (cmd === 'help' || cmd === '--help' || cmd === '-h') res = { ok: true, text: REPLACEMENTS.get(args[0]) ?? HELP[args[0]] ?? USAGE };
else res = usage(cmd);
(res.ok ? console.log : console.error)(res.text);
process.exitCode = res.ok ? 0 : 1;
