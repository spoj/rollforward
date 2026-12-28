import type { Entry, Instance } from './store.ts';
import { appendMessage, noteEntries } from './message-store.ts';

export const isPerson = (e: Entry) => e.by !== 'server' && e.by !== 'agent';

// What answering, authority and standing look up in a log, made in one pass for each length of it, as a log only grows: each was a
// scan of the whole log, for each entry of it (AGENTS.md). Its lists are in log order, which is seq order.
export type LogIndex = {
  byOp: Map<string, Entry[]>;
  runs: Map<unknown, Entry[]>;
  browserSessions: Map<string, Entry[]>;
  threads: Map<unknown, Entry[]>;
  postsByThread: Map<unknown, Entry[]>;
  accepted: Map<string, number[]>;
  bySeq: Map<number, Entry>;
  memo: Map<string, unknown>;
};
const logIndexes = new WeakMap<readonly Entry[], { n: number; first?: Entry; last?: Entry; index: LogIndex }>();
const add = <K, V>(map: Map<K, V[]>, k: K, v: V) => { const l = map.get(k); if (l) l.push(v); else map.set(k, [v]); };
export function logIndex(log: readonly Entry[]): LogIndex {
  const was = logIndexes.get(log);
  if (was && was.n === log.length && was.first === log[0] && was.last === log[was.n - 1]) return was.index;
  const incremental = Boolean(was && was.n < log.length && was.first === log[0] && (was.n === 0 || was.last === log[was.n - 1]));
  const index: LogIndex = incremental
    ? was!.index
    : { byOp: new Map(), runs: new Map(), browserSessions: new Map(), threads: new Map(), postsByThread: new Map(), accepted: new Map(), bySeq: new Map(), memo: new Map() };
  let clearMemo = false;
  for (let i = incremental ? was!.n : 0; i < log.length; i++) {
    const e = log[i];
    add(index.byOp, e.op, e);
    if ((e.op === 'browser' || e.op === 'shot') && typeof e.sessionId === 'string') add(index.browserSessions, e.sessionId, e);
    if (e.op === 'run') { add(index.runs, e.run, e); clearMemo = true; }
    else if (e.op === 'done' || e.op === 'authority' || e.op === 'duplicate') clearMemo = true;
    add(index.threads, e.thread, e);
    if (e.op === 'comment' && e.thread !== undefined) add(index.postsByThread, e.thread, e);
    if (e.op === 'close' && Array.isArray(e.accepted)) for (const id of e.accepted) add(index.accepted, String(id), e.seq);
    if (!index.bySeq.has(e.seq) || (e.op !== 'corrected' && e.op !== 'said')) index.bySeq.set(e.seq, e);
  }
  if (incremental && clearMemo) index.memo.clear();
  logIndexes.set(log, { n: log.length, first: log[0], last: log[log.length - 1], index });
  return index;
}
// The last of `list` at or before seq `upto`.
export function lastUpTo(list: readonly Entry[] | undefined, upto: number): Entry | undefined {
  if (!list) return undefined;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].seq <= upto) lo = mid + 1; else hi = mid;
  }
  return list[lo - 1];
}

export function commentAt(log: readonly Entry[], id: unknown): Entry | undefined {
  if (typeof id !== 'string' || !/^c[1-9]\d*$/.test(id)) return undefined;
  const e = logIndex(log).bySeq.get(Number(id.slice(1)));
  return e?.op === 'comment' ? e : undefined;
}

type Proof = { owner?: string | null; epoch?: number; workspace?: string };
type Current = { by: string; epoch?: number; workspace?: string };
type History = Pick<Instance, 'log' | 'copied'>;

function conflicts(a: Proof, b: Proof) {
  return (['owner', 'epoch', 'workspace'] as const).some(k => a[k] !== undefined && b[k] !== undefined && a[k] !== b[k]);
}

// A later boundary retires every proposal, including those made before authority was stamped. It does not establish their old authority.
export function messageAuthority(log: readonly Entry[], e: Entry, upto = log.length, ix = logIndex(log)): Proof & { stale: boolean; explicit: boolean } {
  const lines = ix.byOp.get('authority');
  const run = e.by === 'agent' && e.ask && e.run !== undefined ? lastUpTo(ix.runs.get(e.run), e.seq - 1) : undefined;
  const lease = (run?.authority ?? {}) as Proof;
  const line = lastUpTo(lines, e.seq - 1);
  const crossed = !!run && !!line && run.seq < line.seq;
  const boundary = (crossed ? lastUpTo(lines, run.seq - 1) : line) as Proof | undefined;
  const last = lastUpTo(lines, upto), after = (last && last.seq > e.seq ? last : undefined) as Proof | undefined;
  const stamp: Proof = { owner: e.authorityOwner as Proof['owner'], epoch: e.authorityEpoch as Proof['epoch'] };
  const stampedEpoch = stamp.epoch ?? lease.epoch;
  const explicit = stampedEpoch !== undefined;
  const before = boundary?.epoch !== undefined && stampedEpoch !== undefined && boundary.epoch < stampedEpoch ? undefined : boundary;
  const owner = stamp.owner !== undefined ? stamp.owner : lease.owner ?? before?.owner;
  const epoch = stampedEpoch ?? before?.epoch;
  const workspace = lease.workspace ?? before?.workspace;
  const proof = { ...(owner !== undefined && { owner }), ...(epoch !== undefined && { epoch }), ...(workspace !== undefined && { workspace }) };
  const proposal = e.op === 'comment' && e.by === 'agent' && (e.ask === 'proposal' || e.ask === true);
  return { ...proof, explicit, stale: crossed || conflicts(stamp, lease) || !!before && conflicts(proof, before) || !!after && (proposal || conflicts(proof, after)) };
}

function matchesCurrentMessage(e: Entry, proof: ReturnType<typeof messageAuthority>, current: Current) {
  // A transfer may already be saved in series.json when a restart interrupts writing the instance's boundary.
  if ((current.epoch ?? 0) > 1 && proof.epoch === undefined && e.by === 'agent' && (e.ask === 'proposal' || e.ask === true)) return false;
  return !proof.stale && !conflicts(proof, { owner: current.by || null, epoch: current.epoch, workspace: current.workspace });
}

export function currentMessage(log: readonly Entry[], e: Entry, current: Current, upto = log.length, ix?: LogIndex) {
  return matchesCurrentMessage(e, messageAuthority(log, e, upto, ix), current);
}

// Shared by message admission, worker standing and the judge's historical scan. The latter already tracks
// resolutions in a single pass, so this predicate only checks who may answer and the provenance of the ask.
export function namedAskTarget(log: readonly Entry[], copied: number, by: string, ask: Entry | undefined, current: Current, kind: 'question' | 'proposal', upto = log.length): boolean {
  if (!current.by || current.epoch === undefined || !ask || ask.op !== 'comment' || ask.by !== 'agent') return false;
  if (kind === 'question' && (typeof ask.thread !== 'string' || !ask.thread)) return false;
  if (ask.ask !== kind || ask.to !== by || ask.seq <= copied) return false;
  if (kind === 'proposal' && (ask.noteFor || ask.execpolicy)) return false;
  const proof = messageAuthority(log, ask, upto);
  return proof.explicit && proof.owner === current.by && matchesCurrentMessage(ask, proof, current);
}

export function namedTo(log: readonly Entry[], copied: number, by: string, ask: Entry | undefined, current: Current, kind: 'question' | 'proposal', upto = log.length): boolean {
  return !!ask && namedAskTarget(log, copied, by, ask, current, kind) && !answered(log, ask, upto, current.by);
}

export function askWaitsOn(log: readonly Entry[], copied: number, e: Entry, current: Current): string | undefined {
  if (e.op !== 'comment' || e.by !== 'agent' || !e.ask || e.seq <= copied) return undefined;
  const to = typeof e.to === 'string' ? e.to : undefined;
  if (to && to !== current.by && current.epoch !== undefined && namedTo(log, copied, to, e, current, e.ask === 'question' ? 'question' : 'proposal')) return to;
  if (!currentMessage(log, e, current) || answered(log, e, log.length, current.by)) return undefined;
  return (to && current.epoch === undefined ? to : current.by) || undefined;
}

export function decidable(inst: Pick<Instance, 'id' | 'log' | 'copied'>, e: Entry, by: string, current: Current, notes: readonly ScopedNote[]): boolean {
  if (!current.by || e.op !== 'comment' || e.by !== 'agent' || (e.ask !== 'proposal' && e.ask !== true) || e.seq <= inst.copied) return false;
  if (by !== current.by) return namedTo(inst.log, inst.copied, by, e, current, 'proposal');
  return currentMessage(inst.log, e, current) && !answered(inst.log, e, inst.log.length, current.by)
    && (!e.noteFor || (typeof current.epoch === 'number' && e.noteEpoch === current.epoch && (
      typeof e.noteFor === 'string' && /^n[1-9]\d*$/.test(e.noteFor)
        ? true
        : notes.some(n => n.id === e.noteFor && n.anchor?.inst === inst.id && !n.settled && n.proposal?.inst === inst.id && n.proposal.seq === e.seq)
    )));
}

export function dismissible(inst: Pick<Instance, 'id' | 'log' | 'copied'>, e: Entry, by: string, current: Current): boolean {
  return Boolean(
    by && current.by && by === current.by
    && typeof e.thread === 'string' && /^c[1-9]\d*$/.test(e.thread)
    && askWaitsOn(inst.log, inst.copied, e, current),
  );
}

function replyTarget(log: readonly Entry[], e: Entry) {
  const on = e.parent ?? e.on;
  return on !== undefined ? log[(on as number) - 1]
    : logIndex(log).threads.get(e.thread)?.findLast(x => x.seq < e.seq && x.op === 'comment' && x.by === 'agent');
}

function responds(log: readonly Entry[], c: Entry, e: Entry, owner?: string): boolean {
  if (e.thread !== c.thread) return false;
  if (e.on === c.seq) return ['signoff', 'reject', 'withdraw', 'dismiss'].includes(e.op);
  const legacy = e.parent === undefined && e.on === undefined;
  if (legacy && (e.op === 'signoff' || e.op === 'resolve')) return true;
  if (e.op !== 'comment' || !legacy && e.parent !== c.seq || c.ask === 'proposal') return false;
  if (c.by !== 'agent' || !c.ask || c.ask === true && e.by === 'agent') return true;
  if (!isPerson(e) || e.informs || typeof c.to === 'string' && c.to !== e.by || legacy && replyTarget(log, e)?.seq !== c.seq) return false;
  const asked = messageAuthority(log, c, e.seq), replied = messageAuthority(log, e, e.seq);
  if (asked.stale || replied.stale || conflicts(asked, replied)) return false;
  const to = c.to ?? (replied.owner !== undefined ? replied.owner : asked.owner === undefined ? owner : asked.owner);
  return e.by === to || c.ask === true && c.to === undefined && asked.owner === undefined && asked.epoch === undefined;
}

// A close accepts work without approving it; recorded verdicts and historical replies are read as of their own sequence.
export function answered(log: readonly Entry[], c: Entry, upto = log.length, owner?: string): boolean {
  const ix = logIndex(log);
  return !!ix.accepted.get(`c${c.seq}`)?.some(seq => seq > c.seq && seq <= upto)
    || !!ix.byOp.get('abandon')?.some(e => e.seq > c.seq && e.seq <= upto)
    || !!ix.threads.get(c.thread)?.some(e => e.seq > c.seq && e.seq <= upto && responds(log, c, e, owner));
}

export function answers(inst: History, e: Entry, current?: Current): Entry | undefined {
  if (!isPerson(e) || !e.thread || !['comment', 'signoff', 'reject'].includes(e.op)) return undefined;
  const { log, copied } = inst, ask = replyTarget(log, e);
  if (ask?.op !== 'comment' || ask.by !== 'agent' || !ask.ask || ask.seq <= copied || ask.seq >= e.seq ||
    !responds(log, ask, e, current?.by)) return undefined;
  if (e.op !== 'comment') {
    const asked = messageAuthority(log, ask, e.seq), replied = messageAuthority(log, e, e.seq);
    if (ask.ask === 'question' || asked.stale || replied.stale || conflicts(asked, replied)) return undefined;
  }
  if (current && e.by !== current.by) {
    if (e.op === 'comment' && Array.isArray(e.files) && e.files.length > 0) return undefined;
    const kind = e.op === 'comment' ? 'question' : 'proposal';
    if (!namedTo(log, copied, e.by, ask, current, kind, e.seq - 1)) return undefined;
  }
  return (!current || currentMessage(log, ask, current) && currentMessage(log, e, current)) &&
    !answered(log, ask, e.seq - 1, current?.by) ? ask : undefined;
}

export function binds(inst: History, e: Entry, owner: string | undefined, current: Current & { epoch: number }): 'runner' | 'answer' | 'note' {
  if (e.informs || e.note) return 'note';
  if (e.by === owner) {
    if (e.op === 'signoff' || e.op === 'reject') {
      const ask = replyTarget(inst.log, e);
      if (ask?.by === 'agent' && ask.ask && (ask.seq <= inst.copied || !currentMessage(inst.log, ask, current))) return 'note';
    }
    return 'runner';
  }
  return answers(inst, e, current)?.to === e.by ? 'answer' : 'note';
}

// The converter omits current authority to also find legacy unread FYIs before it records them as notes.
export function waitsOn(inst: History, owner: string, opened: number, runSeen: number, current?: Omit<Current, 'by'>): { who: string; e: Entry }[] {
  const read = Math.max(inst.copied, opened, runSeen,
    ...inst.log.filter(e => e.op === 'done').map(e => (e.seen as number | undefined) ?? 0),
    inst.log.findLast(e => e.op === 'close' || e.op === 'abandon')?.seq ?? 0,
    inst.log.findLast(e => e.by === owner && ['create', 'comment', 'upload', 'attach', 'signoff', 'reject', 'react', 'rename', 'interrupt', 'promote'].includes(e.op))?.seq ?? 0);
  const now = { ...current, by: owner };
  const out: { who: string; e: Entry }[] = [];
  for (const e of inst.log) {
    if (e.seq <= inst.copied) continue;
    if (e.by === 'agent') {
      if (e.op !== 'comment') continue;
      const who = e.ask ? askWaitsOn(inst.log, inst.copied, e, now)
        : e.note && !current && !answered(inst.log, e, inst.log.length, owner) ? ((typeof e.to === 'string' ? e.to : owner) || undefined) : undefined;
      if (who) out.push({ who, e });
    } else if (owner && e.seq > read && e.by !== owner && isPerson(e) && e.op === 'comment'
      && !e.informs && (!current || answers(inst, e, now)?.to === e.by)
      && !inst.log.some(d => d.op === 'dismiss' && d.on === e.seq && d.thread === e.thread)) {
      out.push({ who: owner, e });
    }
  }
  return out;
}

export type NoteId = `c${number}` | `n${number}`;
export type NoteAnchor = { inst: string; seq: number; label: string; item?: string; ref?: string };
export type Note = Entry & { id?: NoteId; anchor?: NoteAnchor; request?: true; settled?: Entry; proposal?: NoteAnchor };
export type ScopedNote = Note & { id: NoteId };
export type NoticeKind = 'open' | 'settled';
export type Notice = { id: NoteId; kind: NoticeKind; by: string; at: string; label: string; text: string; anchor?: NoteAnchor };
type MessageRow = { anchor: { instance?: string; item?: string; ref?: string }; entry: Entry; legacyOpen?: boolean };

// nN belongs to its series as a neutral chronological log (never settled or proposal-locked);
// legacy cN belongs to an instance and retains historical settlement and proposal links.
export function conversation(rows: readonly MessageRow[], instances: readonly Instance[], epoch: number) {
  const byId = new Map(instances.map(i => [i.id, i]));
  const notes = new Map<string, ScopedNote>(), proposals = new Map<string, ScopedNote>(), dismissed = new Set<string>();
  for (const row of rows) {
    const { entry: e, anchor } = row, i = anchor.instance ? byId.get(anchor.instance) : undefined;
    if (anchor.instance && (!i || i.hole || e.seq <= i.copied)) continue;
    const scope = i?.id ?? '';
    if (e.op === 'note' && !i || i && e.op === 'comment' && (e.informs === true || row.legacyOpen)) {
      const id = `${i ? 'c' : 'n'}${e.seq}` as NoteId;
      const at = i && { inst: i.id, seq: e.seq, label: i.label, ...(anchor.item && { item: anchor.item }), ...(anchor.ref && { ref: anchor.ref }) };
      notes.set(`${scope}/${id}`, { ...e, id, ...(at && { anchor: at }) });
    } else if (i && (e.op === 'taken' || e.op === 'aside' || e.op === 'settle')) {
      const note = notes.get(`${scope}/c${e.on}`);
      if (note && !note.settled) { note.settled = e.op === 'settle' ? { ...e, op: e.how as string } : e; delete note.proposal; }
    } else if (i && e.op === 'comment' && typeof e.settlesNote === 'number') {
      const note = notes.get(`${scope}/c${e.settlesNote}`);
      if (note && !note.settled && !note.request && !note.proposal) {
        note.settled = { seq: e.seq, at: e.at, by: e.by, op: 'taken', text: 'The owner replied.', see: { inst: i.id, label: i.label, thread: `c${e.seq}` } };
      }
    } else if (e.op === 'dismiss-note') {
      dismissed.add(JSON.stringify([scope, e.on, e.by, e.notice]));
    } else if (i && e.op === 'comment' && e.ask === 'proposal' && typeof e.noteFor === 'string' && e.noteFor.startsWith('c')) {
      const note = notes.get(`${i.id}/${e.noteFor}`);
      if (note && !note.settled) {
        proposals.set(`${scope}/${e.seq}`, note);
        const proof = messageAuthority(i.log, e);
        if (e.noteEpoch === epoch && !proof.stale && (proof.epoch === undefined || proof.epoch === epoch) && i.doc.status === 'open' && !answered(i.log, e))
          note.proposal = { inst: i.id, seq: e.seq, label: i.label };
      }
    } else if (i && (e.op === 'signoff' || e.op === 'reject' || e.op === 'dismiss') && e.noteDecision === true) {
      const note = typeof e.noteFor === 'string'
        ? (e.noteFor.startsWith('c') && typeof e.on === 'number' && e.on > i.copied ? notes.get(`${i.id}/${e.noteFor}`) : undefined)
        : proposals.get(`${scope}/${e.on}`);
      if (note && !note.settled) {
        note.settled = { seq: e.seq, op: e.op === 'signoff' ? 'taken' : 'aside', at: e.at, by: e.by,
          text: e.op === 'signoff' ? 'The owner approved the proposal.' : e.op === 'dismiss' ? 'The owner dismissed the proposal.' : 'The owner rejected the proposal.', see: { inst: i.id, label: i.label, thread: `c${e.on}` } };
        delete note.proposal;
      }
    }
  }
  return { notes: [...notes.values()], dismissed };
}

export const SERIES_NOTES_TAIL_COUNT = 20;
export const SERIES_NOTES_TAIL_CHARS = 8000;
// Of each note but the newest a prompt shows this much text, and of each its files, so one long note leaves room for older ones.
export const SERIES_NOTE_CHARS = 2000;

export function seriesNotesTail<T extends Note>(
  allNotes: readonly T[],
  maxCount = SERIES_NOTES_TAIL_COUNT,
  maxChars = SERIES_NOTES_TAIL_CHARS,
): { shown: T[]; total: number; omitted: number } {
  const series = allNotes.filter(n => !n.anchor);
  if (!series.length) return { shown: [], total: 0, omitted: 0 };
  const picked: T[] = [];
  let chars = 0;
  for (let i = series.length - 1; i >= 0 && picked.length < maxCount; i--) {
    const n = series[i];
    const filesLen = Array.isArray(n.files) ? n.files.reduce((a, f) => a + String(f).length + 14, 0) : 0;
    const textLen = typeof n.text === 'string' ? n.text.length : 0;
    const len = Math.min(textLen, picked.length ? SERIES_NOTE_CHARS : SERIES_NOTES_TAIL_CHARS) + Math.min(filesLen, SERIES_NOTE_CHARS) + 80;
    if (picked.length > 0 && chars + len > maxChars) break;
    picked.push(n);
    chars += len;
  }
  picked.reverse();
  return { shown: picked, total: series.length, omitted: series.length - picked.length };
}

export function openNotes<T extends Note>(notes: readonly T[], instance?: string): T[] {
  return notes.filter(n => !!n.anchor && !n.settled && (instance === undefined || n.anchor.inst === instance));
}

export function notes(dir: string): Note[] {
  return noteEntries(dir).filter(e => e.op === 'note');
}

export function addNote(dir: string, by: string, op: 'note' | 'taken' | 'aside', fields: Record<string, unknown>): Entry {
  return appendMessage(dir, {}, { seq: noteEntries(dir).length + 1, at: new Date().toISOString(), by, op, ...fields }).entry;
}

type FromRun = { inst: Instance; n: number; runner: string; thread?: string; authority?: { epoch: number } };
type Post = { by: string; text: string } & (
  | { op: 'comment'; inst: Instance; under?: Entry; item?: string | null; ref?: string | null; files: string[]; ask?: 'question' | 'proposal'; to?: string; quiet: boolean; run?: FromRun; word?: 'runner' | 'answer' | 'note'; noteFor?: NoteId }
  | { op: 'withdraw'; inst: Instance; on: Entry; see?: Entry; run: FromRun }
  | { op: 'note'; book: string; files: string[]; run?: FromRun; request?: boolean; authority?: { owner: string; epoch: number; workspace: string } }
  | { op: 'taken' | 'aside'; book: string; inst?: Instance; on: Entry; thread?: string | null; run?: FromRun }
);

export function post(p: Post): Entry {
  const { by, run } = p, text = p.text.trim();
  if (p.op === 'withdraw') return p.inst.append(by, p.op, { thread: p.on.thread, on: p.on.seq, text, ...(p.see && { see: p.see.seq }), run: p.run.n });
  if (p.op === 'comment') {
    const { inst, under, item, ref, files, ask, to, quiet } = p;
    return inst.append(by, 'comment', {
      ...(under ? { thread: under.thread, parent: under.seq } : { thread: `c${inst.log.length + 1}`, item: item ?? null, ref: ref ?? null }),
      text, ...(files.length && { files }), ...(quiet && { quiet: true }),
      ...(p.word === 'note' && { informs: true }),
      ...(p.word === 'runner' && under && { settlesNote: under.seq }),
      ...(run && { run: run.n, ...(ask && { ask, ...(to && { to }), ...(run.authority && { authorityOwner: run.runner, authorityEpoch: run.authority.epoch }) }) }),
      ...(p.noteFor && { noteFor: p.noteFor, noteEpoch: run?.authority?.epoch }),
    });
  }
  const thread = p.op === 'taken' || p.op === 'aside' ? p.thread ?? undefined : run?.thread || undefined;
  const from = run && {
    runner: run.runner,
    see: { inst: run.inst.id, label: run.inst.label, ...(thread !== undefined && { thread }) },
  };
  const fields = { ...(p.op !== 'note' && { on: p.on.seq }), text,
    ...(p.op === 'note' && {
      ...(p.files.length && { files: p.files }),
      ...(p.request && { request: true }),
      ...(!run && !p.request && p.authority && {
        authorityOwner: p.authority.owner,
        authorityEpoch: p.authority.epoch,
        authorityWorkspace: p.authority.workspace,
      }),
    }), ...(run && { run: run.n, ...from }) };
  return p.op !== 'note' && p.inst ? p.inst.append(by, 'settle', { ...fields, how: p.op }) : addNote(p.book, by, p.op, fields);
}

export function notices(notes: readonly ScopedNote[], dismissed: Set<string>, email: string, owner: string | undefined, _series: string): Notice[] {
  return notes.flatMap(n => {
    if (!n.anchor) return [];
    const kind: NoticeKind = n.settled ? 'settled' : 'open';
    if ((n.settled ? n.by !== email : email !== owner || email === n.by) || dismissed.has(JSON.stringify([n.anchor.inst, n.seq, email, kind]))) return [];
    return [{ id: n.id, kind, by: n.by, at: n.settled?.at ?? n.at, label: n.anchor.label, text: (n.settled?.text ?? n.text) as string, anchor: n.anchor }];
  });
}
