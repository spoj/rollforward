import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { buildScrubbedBodyPreview } from './extract.ts';
import { parseJsonSafe } from './redact.ts';
import { HttpError, repeatNames, seriesDir } from './store.ts';

export type DraftLimit = Readonly<{ offer: string; report: string; through: string; zone: string; neverSend: true }>;
export type RepeatOperation = {
  host: string; method: string; target: string; pathname: string; search: string;
  headers: IncomingHttpHeaders; offer: string; raw?: Buffer; body?: Buffer;
};

// A deliberately small Graph subset: a mailbox address, not an alias, group, ID or OData expression.
export const mailOffer = (offer: string) => typeof offer === 'string' && offer.length <= 264
  && /^m365:mail:[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(offer);
const box = (d: DraftLimit) => d.offer.slice('m365:mail:'.length);

export function draftTerms(d: DraftLimit) {
  if (!d || typeof d !== 'object' || Object.keys(d).length !== 5 || !mailOffer(d.offer) || d.neverSend !== true ||
    typeof d.report !== 'string' || !d.report.trim() || d.report !== d.report.trim() || d.report.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(d.report))
    throw new HttpError(400, 'name one report, choose the mailbox and allow only an unsent draft');
  let expires: string;
  try {
    if (typeof d.through !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(d.through) || typeof d.zone !== 'string' || d.zone.length > 80 ||
      !/^(?:UTC|[A-Za-z_]+\/[A-Za-z_0-9+\-/]+)$/.test(d.zone)) throw Error();
    const until = Temporal.PlainDate.from(d.through).add({ days: 1 }).toZonedDateTime(d.zone);
    expires = new Date(until.epochMilliseconds).toISOString();
  } catch { throw new HttpError(400, 'choose the full end date and an IANA time zone, such as Asia/Hong_Kong'); }
  return {
    action: 'Create one unsent Outlook draft. Never send.',
    target: `Drafts of ${box(d)}; exact subject: ${d.report}`,
    conditions: `At most one attempt per weekday through ${d.through} inclusive (${d.zone}). Plain text only, no recipients or attachments. Never send.`,
    expires,
  };
}

// The exact, complete, plain-text body must be visible to the judge. The shared preview limits each
// string to 2,048 UTF-8 bytes and the whole message to 4,096 here. Do not accept MIME, recipients,
// attachments, delegated senders, method overrides, query parameters, or arbitrary Graph actions.
const headers = new Set(['host', 'authorization', 'connection', 'content-length', 'content-type',
  'accept', 'accept-encoding', 'accept-language', 'user-agent', 'sec-fetch-mode']);
export function draftMatches(d: DraftLimit, owner: string, op: RepeatOperation): boolean {
  const { raw, body, target, pathname, headers: h } = op;
  if (op.host !== 'graph.microsoft.com' || op.method !== 'POST' || op.search !== '' || op.offer !== d.offer ||
      !raw?.length || raw.length > 16384 || !body?.length || body.length > 4096 || !isUtf8(raw) ||
      Object.keys(h).some(k => !headers.has(k) || typeof h[k] !== 'string') ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '') ||
      (h['content-length'] !== undefined && h['content-length'] !== String(raw.length))) return false;
  const address = box(d), byUser = `/v1.0/users/${address}/messages`;
  if (pathname !== byUser && !(address === owner && pathname === '/v1.0/me/messages')) return false;
  if (target !== pathname && !(pathname === byUser && target === `/v1.0/users/${encodeURIComponent(address)}/messages`)) return false;
  const parsed = parseJsonSafe(raw.toString());
  if (!parsed.ok || parsed.dupKeys) return false;
  const msg = parsed.value as { subject?: unknown; body?: { contentType?: unknown; content?: unknown } };
  if (!msg || msg.subject !== d.report || Object.keys(msg).length !== 2 || msg.body?.contentType !== 'Text' ||
      Object.keys(msg.body).length !== 2 || typeof msg.body.content !== 'string' || !msg.body.content.trim() || !msg.body.content.isWellFormed()) return false;
  const sent = JSON.stringify(msg);
  return body.equals(Buffer.from(sent)) && buildScrubbedBodyPreview(body, 'application/json', 4096, { truncated: false }) === sent;
}

// Calendar dates, not rolling 24-hour intervals. An opaque marker is shared by sibling instances,
// all versions of this rule and any later approval for the same report. Never release it on error.
export function draftAttempt(series: string, d: DraftLimit, now: number) {
  const day = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(d.zone).toPlainDate();
  if (day.dayOfWeek > 5 || day.toString() > d.through) return;
  const name = d.report.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  const id = createHash('sha256').update(JSON.stringify([series, d.offer, name, day.toString()])).digest('hex');
  const book = seriesDir(series), dir = join(book, repeatNames.attempts), path = join(dir, id);
  return { day: day.toString(), used: !!lstatSync(path, { throwIfNoEntry: false }), claim(rule: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { writeFileSync(path, JSON.stringify({ rule, at: new Date(now).toISOString() }), { mode: 0o600, flag: 'wx', flush: true }); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e; }
    for (const parent of [dir, book]) {
      const fd = openSync(parent, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    return Temporal.Instant.fromEpochMilliseconds(Date.now()).toZonedDateTimeISO(d.zone).toPlainDate().equals(day);
  } };
}
