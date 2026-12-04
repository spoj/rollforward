import { HttpError } from '../store.ts';
import { graphScopes, needs } from '../auth.ts';
import { token } from '../entra.ts';
import { logins, saveLogin, type Offer } from '../logins.ts';
import { redactAuditTarget, sanitizePath } from '../shared/redact.ts';
import type { MailRecipients, Request, Type } from '../connections.ts';

export function encodeGraphPathPart(s: string): string {
  return encodeURIComponent(s).replace(/%(?:24|26|2B|2C|3A|3B|3D|40)/gi, m => decodeURIComponent(m));
}
const encodePart = encodeGraphPathPart;

export function isValidEmailDomain(s: string): boolean {
  if (!s.length || s.length > 253 || s.startsWith('.') || s.endsWith('.')) return false;
  const lastDot = s.lastIndexOf('.');
  if (lastDot <= 0 || s.length - lastDot - 1 < 2) return false;
  for (let i = lastDot + 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return false;
  }
  let labelLen = 0;
  let labelStart = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 46) {
      if (labelLen === 0 || labelLen > 63 || s.charCodeAt(labelStart) === 45 || s.charCodeAt(i - 1) === 45) return false;
      labelLen = 0;
      labelStart = i + 1;
      continue;
    }
    const ok = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45;
    if (!ok) return false;
    labelLen++;
  }
  return labelLen > 0 && labelLen <= 63 && s.charCodeAt(labelStart) !== 45 && s.charCodeAt(s.length - 1) !== 45;
}

// Microsoft Graph, as the runner, as far as the instance's ticks reach: /me/… or /users/ADDRESS/… for a mailbox's messages and
// folders, and its sendMail; /drives/ID/…, /shares/ID/…, /me/drive/… or /users/ADDRESS/drive/… for files, within a ticked folder,
// a ticked file, a ticked site's libraries or the runner's ticked OneDrive; and /sites/ID/… for a ticked site, under v1.0 or beta, as
// Graph reads a path, dot segments resolved. A write, a POST, PATCH, PUT or DELETE, reaches only what a read does: a file it makes,
// moves or copies lands within the ticks, mail goes out as the ticked mailbox it is sent from, and it shares nothing. A write's
// body is a JSON object, which the policy reads, but a file's content and mail as MIME, whose headers it reads. Its person's login is Microsoft 365's, 'm365', whose offers they add one at a time.

// Tests point this at a stand-in.
export const endpoints = { graph: 'https://graph.microsoft.com' };
export const scope = () => graphScopes.map(s => `https://graph.microsoft.com/${s}`);

// A GET's JSON, as a person; an error names what Microsoft said, such as no access to a mailbox.
export async function graph(email: string, path: string, checkpoint?: () => void): Promise<any> {
  const access = await token(email, 'm365', scope(), checkpoint);
  checkpoint?.();
  const r = await fetch(`${endpoints.graph}/v1.0${path}`, { headers: { authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(120_000) });
  const j = (r.headers.get('content-type') ?? '').includes('json') ? await r.json() : {};
  if (r.status >= 300) throw new HttpError(r.status === 404 || r.status === 403 ? r.status : 502, `Microsoft Graph answered ${r.status} ${j.error?.code ?? ''}: ${j.error?.message ?? ''}`);
  return j;
}

// Mail as MIME, base64 as Graph takes it, goes out as its From, which Exchange reads its own way: so its headers parse cleanly, with
// one From holding one plain address, a display name allowed, which is the mailbox it is sent from, and nothing else names a sender.
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+", ADDRESS = `${ATOM}(?:\\.${ATOM})*@${ATOM}(?:\\.${ATOM})*`;
const WORD = '(?:"(?:[^"\\\\\\r\\n]|\\\\[^\\r\\n])*"|[A-Za-z0-9!#$%&\'*+/=?^_`{|}~\\x80-\\xff.-]+)';
const FROM = new RegExp(`^(?:(${ADDRESS})|(?:${WORD}(?:[ \\t]+${WORD})*[ \\t]*)?<(${ADDRESS})>)$`);
const PLAIN_LOCAL_RE = /^[A-Za-z0-9_%+-]+(?:\.[A-Za-z0-9_%+-]+)*$/;
const PLAIN_DISPLAY_RE = /^[A-Za-z0-9 \t._'-]*$/;
const MAX_RECIPIENT_DOMAINS = 32;

function parsePlainEmailDomain(raw: string): string | null {
  const s = raw.trim();
  if (!s || s.length > 512) return null;
  const at = s.indexOf('@');
  if (at <= 0 || at !== s.lastIndexOf('@') || at >= s.length - 1) return null;
  const local = s.slice(0, at), dom = s.slice(at + 1).toLowerCase();
  if (!PLAIN_LOCAL_RE.test(local) || !isValidEmailDomain(dom)) return null;
  return dom;
}

function addRecipientItems(
  items: unknown[],
  domains: Set<string>,
  state: { count: number; resolved: number; complete: boolean },
  excludeAddr?: string,
) {
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      state.count++;
      state.complete = false;
      continue;
    }
    const eaVals = keyed(item, 'emailaddress');
    if (eaVals.length !== 1 || !eaVals[0] || typeof eaVals[0] !== 'object' || Array.isArray(eaVals[0])) {
      state.count++;
      state.complete = false;
      continue;
    }
    const addrVals = keyed(eaVals[0], 'address');
    if (addrVals.length !== 1 || typeof addrVals[0] !== 'string' || !addrVals[0].trim()) {
      state.count++;
      state.complete = false;
      continue;
    }
    const addr = addrVals[0].trim();
    if (excludeAddr && addr.toLowerCase() === excludeAddr) continue;
    state.count++;
    const dom = parsePlainEmailDomain(addr);
    if (!dom) {
      state.complete = false;
      continue;
    }
    state.resolved++;
    if (domains.size >= MAX_RECIPIENT_DOMAINS && !domains.has(dom)) state.complete = false;
    else domains.add(dom);
  }
}

export function extractJsonMailRecipients(
  obj: unknown,
  opts?: { allowTopLevelWithMessage?: boolean; allowEmpty?: boolean },
): MailRecipients {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { domains: [], count: 0, complete: false };
  const rec = obj as Record<string, unknown>;
  const msgVals = keyed(rec, 'message');
  const domains = new Set<string>();
  const state = { count: 0, resolved: 0, complete: true };
  const containers: Record<string, unknown>[] = [];
  if (msgVals.length > 1) {
    state.complete = false;
    const firstObj = msgVals.find(v => v && typeof v === 'object' && !Array.isArray(v));
    if (firstObj) containers.push(firstObj as Record<string, unknown>);
  } else if (msgVals.length === 1) {
    if (!msgVals[0] || typeof msgVals[0] !== 'object' || Array.isArray(msgVals[0])) {
      return { domains: [], count: 0, complete: false };
    }
    containers.push(msgVals[0] as Record<string, unknown>);
    const hasTopRecips = keyed(rec, 'torecipients').length > 0 || keyed(rec, 'ccrecipients').length > 0 || keyed(rec, 'bccrecipients').length > 0;
    if (hasTopRecips) {
      if (opts?.allowTopLevelWithMessage) containers.push(rec);
      else state.complete = false;
    }
  } else {
    containers.push(rec);
  }

  let attachmentCount = 0;
  for (const c of containers) {
    for (const field of ['torecipients', 'ccrecipients', 'bccrecipients'] as const) {
      for (const arr of keyed(c, field)) {
        if (arr === undefined || arr === null) continue;
        if (!Array.isArray(arr)) { state.complete = false; continue; }
        addRecipientItems(arr, domains, state);
      }
    }
    for (const att of keyed(c, 'attachments')) {
      if (Array.isArray(att)) attachmentCount += att.length;
    }
  }
  return {
    domains: [...domains].sort(),
    count: state.count,
    complete: state.complete && (Boolean(opts?.allowEmpty) || state.count > 0) && state.count === state.resolved,
    attachmentCount,
  };
}

function extractMimeRecipients(headers: [string, string][], terminated: boolean): MailRecipients {
  let complete = terminated;
  const domains = new Set<string>();
  let parsedCount = 0;
  let resolvedCount = 0;
  for (const [hdrName, val] of headers) {
    if (hdrName === 'resent-to' || hdrName === 'resent-cc' || hdrName === 'resent-bcc') {
      complete = false;
      continue;
    }
    if (hdrName !== 'to' && hdrName !== 'cc' && hdrName !== 'bcc') continue;
    if (/["():;\\]|=\?|[^\x09\x20-\x7e]/.test(val)) complete = false;
    for (const rawPart of val.split(',')) {
      const part = rawPart.trim();
      if (!part) { complete = false; continue; }
      parsedCount++;
      let candidate: string | null = null;
      const lt = part.indexOf('<'), gt = part.indexOf('>');
      if (lt < 0 && gt < 0) candidate = part;
      else if (lt >= 0 && gt > lt && gt === part.length - 1 && part.indexOf('<', lt + 1) < 0 && part.indexOf('>', gt + 1) < 0) {
        const display = part.slice(0, lt).trim();
        if (!display || PLAIN_DISPLAY_RE.test(display)) candidate = part.slice(lt + 1, gt).trim();
      }
      const dom = candidate ? parsePlainEmailDomain(candidate) : null;
      if (!dom) { complete = false; continue; }
      resolvedCount++;
      if (domains.size >= MAX_RECIPIENT_DOMAINS && !domains.has(dom)) complete = false;
      else domains.add(dom);
    }
  }
  return {
    domains: [...domains].sort(),
    count: resolvedCount,
    complete: complete && parsedCount > 0 && parsedCount === resolvedCount,
  };
}

function mime(body: Buffer | undefined, box: string, bare: string): MailRecipients {
  const refuse = (why: string) => new HttpError(403, `${bare}: ${why}`);
  const b64 = body?.toString('latin1').replace(/[ \t\r\n]/g, '') ?? '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4) throw refuse('mail is a JSON object, or MIME in base64 as text/plain');
  const lines = Buffer.from(b64, 'base64').toString('latin1').split(/\r?\n/), headers: [string, string][] = [];
  const blankIdx = lines.indexOf('');
  const headerLines = lines.slice(0, blankIdx < 0 ? lines.length : blankIdx);
  for (let i = 0; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (/^[ \t]/.test(line) && headers.length && !/[\r\0]/.test(line)) headers.at(-1)![1] += line;
    else if (/^[!-9;-~]+:[^\r\0]*$/.test(line)) headers.push([line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]);
    else throw refuse(`its MIME header at line ${i + 1} doesn't parse`);
  }
  const named = (n: string) => headers.filter(([k]) => k === n).map(([, v]) => v);
  for (const n of ['Sender', 'Resent-From', 'Resent-Sender']) if (named(n.toLowerCase()).length) throw refuse(`its ${n} header would name another sender`);
  const from = named('from');
  if (from.length !== 1) throw refuse(`a message has one From header, not ${from.length}`);
  const m = FROM.exec(from[0].trim()), address = m?.[1] ?? m?.[2];
  if (!address || address.includes('=?')) throw refuse('its From is one plain address, with a display name if any');
  if (address.toLowerCase() !== box) throw refuse("its From must match the runner's mailbox");
  return extractMimeRecipients(headers, blankIdx >= 0);
}

// The offer that lets a request through, or why not; and, for files, the origin allowed for Location, or any Graph-issued
// Location for a validated file's content without a SharePoint site. Each redirect grants only the exact URL.
async function check(runner: string, ticks: string[], { method, url, headers, json, body: raw }: Request, checkpoint: () => void): Promise<{ offer: string; redirect?: string | true; pathname: string; mailRecipients?: MailRecipients; fileExists?: boolean }> {
  const [, ver] = /^\/(v1\.0|beta)\//.exec(url.pathname) ?? [];
  if (!ver) throw new HttpError(403, `${sanitizePath(url.pathname)}: Microsoft Graph, under /v1.0/ or /beta/`);
  // Neither another method in a header, nor a Prefer that redeems a sharing link, which grants the runner access.
  if (Object.keys(headers).some(h => /^(?:x-http-method|x-method-override)/i.test(h)) || /redeemsharinglink/i.test(String(headers.prefer ?? ''))) throw new HttpError(403, 'no X-HTTP-Method header, and no Prefer that redeems a sharing link');
  const rawBare = url.pathname.slice(ver.length + 1);
  let segments: string[];
  try { segments = rawBare.split('/').slice(1).map(s => decodeURIComponent(s)); }
  catch { throw new HttpError(403, `${sanitizePath(rawBare)}: invalid path encoding`); }
  // Each part a name, as the checks below read it: none empty, as a trailing / makes, and none holding / or \, control characters, or . or ..,
  // as %2F, %5C and %2E%2E decode to, which Graph may read as more parts.
  if (segments.some(s => !s || /[/\\\x00-\x1f\x7f]/.test(s) || s === '.' || s === '..')) throw new HttpError(403, `${sanitizePath(rawBare)}: each part of the path is a name, none empty, with no / or \\ in it, nor . or ..`);
  const bare = `/${segments.map(encodePart).join('/')}`, safeBare = sanitizePath(bare), path = bare + url.search;
  // /me is the runner, and mailFolders('inbox') is mailFolders.
  const segs = segments[0].toLowerCase() === 'me' ? ['users', runner, ...segments.slice(1)] : segments;
  const [rawTop, id = '', rawPart = ''] = segs.map(s => s.replace(/\(.*$/, '')), top = rawTop.toLowerCase(), part = rawPart.toLowerCase();
  const resources = segs.join('/').split(':', 1)[0].split('/');
  if (resources.some(s => /(^|\.)(me|users|sites|drives|shares|items)\(/i.test(s))) throw new HttpError(403, `${safeBare}: name resources as /drives/ID or /items/ID, not with (...)`);
  // An action by its last dotted part, as Graph takes it qualified or not: send, graph.send and microsoft.graph.send alike.
  const write = method !== 'GET', actions = segs.map(s => s.replace(/\(.*$/, '').split('.').pop()!.toLowerCase()), action = actions.at(-1);
  // A link, an invitation, a permission, a mailbox's rule, a subscription's webhook or a label's change shares what is ticked, now or
  // as it comes; a OneNote copy puts it where its body says, which no tick covers.
  if (write && actions.some(a => ['createlink', 'invite', 'grant', 'permissions', 'messagerules', 'subscriptions', 'assignsensitivitylabel'].includes(a))) throw new HttpError(403, `${safeBare} would share it: nothing is shared, past the ticks or within them`);
  if (write && actions.some(a => ['copynotebook', 'copytonotebook', 'copytosection', 'copytosectiongroup'].includes(a))) throw new HttpError(403, `${safeBare} would copy it where no tick reaches`);
  const mailbox = top === 'users' && (part === 'messages' || part === 'mailfolders' || (write && actions[2] === 'sendmail'));
  const body = headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0, object = typeof json === 'object' && json !== null;
  if (write && body && !object && !mailbox && !(method === 'PUT' && action === 'content')) throw new HttpError(403, `${safeBare}: a write's body is a JSON object, but a file's content, with PUT …/content, or mail as MIME`);
  let offer: string | undefined, mail = false, redirect: string | true | undefined;
  let mailRecipients: MailRecipients | undefined;
  let fileExists: boolean | undefined;
  if (mailbox) {
    const scope = !write ? 'Mail.Read' : ['sendmail', 'send', 'reply', 'replyall', 'forward', 'unsubscribe'].includes(action!) ? 'Mail.Send' : 'Mail.ReadWrite';
    const what = { 'Mail.Read': ['read mail', 'read shared mailboxes'], 'Mail.Send': ['send mail', 'send from shared mailboxes'], 'Mail.ReadWrite': ['write mail', 'write to shared mailboxes'] }[scope];
    needs(scope, what[0]);
    if (id.toLowerCase() !== runner) needs(`${scope}.Shared`, what[1]);
    offer = `m365:mail:${id.toLowerCase()}`;
    mail = true;
    let mimeRecips: MailRecipients | undefined;
    if (write && body && !object) mimeRecips = mime(String(headers['content-type']).toLowerCase().startsWith('text/plain') ? raw : undefined, id.toLowerCase(), safeBare);
    const said = [json, ...keyed(json, 'message')].flatMap(m => [...keyed(m, 'from'), ...keyed(m, 'sender')]), at = (x: unknown) => keyed(x, 'emailaddress').flatMap(e => keyed(e, 'address'));
    if (said.some(x => !at(x).length || at(x).some(a => String(a).toLowerCase() !== id.toLowerCase()))) throw new HttpError(403, `${safeBare}: mail from ${sanitizePath(id)} goes out as ${sanitizePath(id)}`);
    if (write && (action === 'sendmail' || action === 'forward')) {
      mailRecipients = mimeRecips ?? (object ? extractJsonMailRecipients(json, { allowTopLevelWithMessage: action === 'forward' }) : { domains: [], count: 0, complete: false });
    } else if (write && action === 'send') {
      // Draft recipients can change via a concurrent PATCH between check() and dispatch; keep complete: false.
      mailRecipients = { domains: [], count: 0, complete: false };
    } else if (write && (action === 'reply' || action === 'replyall')) {
      const msgPath = '/' + segs.slice(0, -1).map(encodePart).join('/');
      const select = 'from,sender,replyTo,toRecipients,ccRecipients';
      try {
        const orig = await graph(runner, `${msgPath}?$select=${select}`, checkpoint);
        const domains = new Set<string>();
        const state = { count: 0, resolved: 0, complete: true };
        const primary = Array.isArray(orig?.replyTo) && orig.replyTo.length ? orig.replyTo : orig?.from ? [orig.from] : orig?.sender ? [orig.sender] : [];
        if (action === 'replyall') {
          const selfAddr = id.toLowerCase();
          const others = [
            ...primary,
            ...(Array.isArray(orig?.toRecipients) ? orig.toRecipients : []),
            ...(Array.isArray(orig?.ccRecipients) ? orig.ccRecipients : []),
          ];
          addRecipientItems(others, domains, state, selfAddr);
          if (state.count === 0 && primary.length > 0) addRecipientItems(primary, domains, state);
        } else {
          addRecipientItems(primary, domains, state);
        }
        const extra = object
          ? extractJsonMailRecipients(json, { allowTopLevelWithMessage: true, allowEmpty: true })
          : mimeRecips;
        if (extra) {
          for (const d of extra.domains) {
            if (domains.size >= MAX_RECIPIENT_DOMAINS && !domains.has(d)) state.complete = false;
            else domains.add(d);
          }
          state.count += extra.count;
          if (extra.complete) state.resolved += extra.count;
          else state.complete = false;
        }
        mailRecipients = {
          domains: [...domains].sort(),
          count: state.count,
          complete: state.complete && state.count > 0 && state.count === state.resolved,
        };
      } catch {
        checkpoint();
        mailRecipients = { domains: [], count: 0, complete: false };
      }
    }
  } else if (top === 'drives' || top === 'shares' || (['users', 'sites'].includes(top) && part === 'drive') || (top === 'sites' && part === 'drives' && segs[3])) {
    needs(write ? 'Files.ReadWrite.All' : 'Files.Read.All', `${write ? 'save' : 'read'} OneDrive or SharePoint files`);
    // A share's site and list are the whole site and library its item is in, past what is ticked.
    // A drive's own search, recent, sharedWithMe and following list other drives' items too; a search under its root stays in it.
    const idx = top === 'sites' && part === 'drives' ? 4 : part === 'drive' ? 3 : 2, of = segs[idx] ?? '';
    if (top !== 'shares' && /(^|\.)(search|recent|sharedwithme|following)(\(|$)/i.test(of)) throw new HttpError(403, `${safeBare}: a drive's ${of.replace(/\(.*$/, '')} lists other drives' items too; search under its root, as /drives/ID/root/search(q='...')`);
    // An item by its own id, not as a child of a ticked one.
    if (actions.some((a, k) => a === 'children' && k < actions.length - 1) || segs.some(s => /(^|\.)children\(./i.test(s))) throw new HttpError(403, `${safeBare}: name an item by its own id, as /drives/ID/items/ITEM, not under another's children`);
    if (actions[idx] === 'items' && !segs[idx + 1]) throw new HttpError(403, `${safeBare}: name an item by its own id, as /drives/ID/items/ITEM`);
    if (top === 'shares' && !['', 'driveitem', 'root', 'items', 'listitem'].includes(part)) throw new HttpError(403, `${safeBare}: a share is read through its driveItem, root or items, not its ${sanitizePath(rawPart)}, which reaches past what is ticked`);
    const { item, exists } = await located(runner, addressed(`/${segs.map(encodePart).join('/')}`), checkpoint);
    if (write && method === 'PUT' && action === 'content') fileExists = exists;
    offer = await covering(runner, ticks, item.parentReference.driveId, item.id, item.parentReference.id, checkpoint);
    if (!offer) throw new HttpError(403, `${safeBare} is in no folder, file or SharePoint site ticked for this instance`);
    const site = (await siteOf(runner, item.parentReference.driveId, checkpoint)).split(',')[0];
    redirect = site ? `https://${site}` : !write && action === 'content' ? true : undefined;
  } else if (top === 'sites') {
    needs(!write ? 'Sites.Read.All' : part === 'drives' ? 'Files.ReadWrite.All' : 'Sites.ReadWrite.All', `${write ? 'write' : 'read'} SharePoint sites`);
    if (segments.some(s => /(^|\.)getbypath\(/i.test(s))) throw new HttpError(403, `${safeBare}: getByPath reaches any site by its path; read the ticked one by its id`);
    if (actions[2] === 'sites') throw new HttpError(403, `${safeBare}: a site's subsites are ticked by themselves`);
    if (actions.slice(3).some(a => a === 'drive' || a === 'drives')) throw new HttpError(403, `${safeBare}: read a library's files through /drives/ID or /sites/ID/drives/ID`);
    offer = `m365:site:${id}`;
  } else throw new HttpError(403, `the graph connection reaches mailboxes, and folders, files and SharePoint sites ticked for this instance, not ${redactAuditTarget(path)}`);
  // A link, an invitation, a permission or a mailbox's rule shares what is ticked, now or as it comes.
  if (write && !mail) {
    // A move, a copy or a restore names its folder in the body, which a tick covers too.
    const tos = keyed(json, 'parentreference');
    if (tos.length > 1 || tos.some(t => keyed(t, 'path').length || keyed(t, 'id').length !== 1 || keyed(t, 'driveid').length > 1)) throw new HttpError(403, `${safeBare}: name the folder by its parentReference's id, and driveId for another drive, each once`);
    if (tos.length) {
      const [to] = keyed(tos[0], 'id'), drive = keyed(tos[0], 'driveid')[0] ?? (await graph(runner, `${method === 'PATCH' ? bare : bare.replace(/\/[^/]+$/, '')}?$select=parentReference`, checkpoint)).parentReference.driveId;
      const folder = await graph(runner, `/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(to)}?$select=id,parentReference`, checkpoint);
      if (!await covering(runner, ticks, folder.parentReference.driveId, folder.id, folder.parentReference.id, checkpoint)) throw new HttpError(403, `${safeBare} would put it in a folder no tick covers`);
    }
  }
  return { offer, redirect, pathname: `/${ver}${bare}`, ...(mailRecipients && { mailRecipients }), ...(fileExists !== undefined && { fileExists }) };
}

// Links an answer gives, which the run may then use as they are, read from the path as check() reads it: an upload session's, from
// the answer that makes one, at Outlook's host for mail and SharePoint's for files; and a file's download address, on the
// driveItems an answer about files gives that a tick covers, at its drive's own site's host when it has one; never what a
// file's or a message's content holds.
async function links(
  j: any,
  path: string,
  email: string,
  ticks: string[],
  checkpoint: () => void,
  method = 'GET',
  status = 200,
): Promise<Array<{ url: string; kind: 'upload_session' | 'download' }>> {
  const url = (u: unknown): u is string => typeof u === 'string' && URL.canParse(u);
  const barePath = path.replace(/^\/(?:v1\.0|beta)(?=\/|$)/i, '');
  const rawSegs = barePath.split('/').slice(1).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  const lastRaw = (rawSegs.at(-1) ?? '').replace(/\(.*$/, '').toLowerCase();
  const isCreateUploadAction = lastRaw === 'createuploadsession' || lastRaw === 'microsoft.graph.createuploadsession';
  if (method.toUpperCase() === 'POST' && status >= 200 && status < 300 && isCreateUploadAction) {
    const decodedBareNoAction = '/' + rawSegs.slice(0, -1).join('/');
    const isAttachmentUploadRoute = /^\/(?:me|users\/[^/]+)\/(?:(?:mailfolders\/[^/]+|mailfolders\([^/]+\))\/)?(?:messages\/[^/]+|messages\([^/]+\))\/attachments$/i.test(decodedBareNoAction);
    const isDriveUploadRoute = /^\/(?:drives\/[^/]+|shares\/[^/]+|(?:me|users\/[^/]+|sites\/[^/]+)\/(?:drive|drives\/[^/]+))\/(?:items\/[^/:]+(?::[^:]+:)?|items\([^/]+\)|driveitem|root:[^:]+:)$/i.test(decodedBareNoAction);
    if (isAttachmentUploadRoute) {
      return [j?.uploadUrl].filter(u => url(u) && /^https:\/\/outlook\.office(365)?\.com\//i.test(u)).map(u => ({ url: u, kind: 'upload_session' as const }));
    }
    if (isDriveUploadRoute) {
      return [j?.uploadUrl].filter(u => url(u) && /^https:\/\/([\w-]+\.)*(sharepoint\.com|svc\.ms)\//i.test(u)).map(u => ({ url: u, kind: 'upload_session' as const }));
    }
    return [];
  }
  const parts = rawSegs.map(s => s.replace(/\(.*$/, '').split('.').pop()!.toLowerCase());
  const [top, , part] = parts[0] === 'me' ? ['users', '', ...parts.slice(1)] : parts, action = parts.at(-1)!;
  if (!['drives', 'shares'].includes(top) && !['drive', 'drives'].includes(part) || ['content', '$value'].includes(action)) return [];
  const items = [j, ...(Array.isArray(j?.value) ? j.value : [])].filter(i => url(i?.['@microsoft.graph.downloadUrl']) && typeof i?.id === 'string' && typeof i?.parentReference?.driveId === 'string');
  const memo = new Map<string, Promise<string | undefined>>();
  const at = await Promise.all(items.map(async i => {
    const site = (await siteOf(email, i.parentReference.driveId, checkpoint)).split(',')[0];
    return (!site || new URL(i['@microsoft.graph.downloadUrl']).origin === `https://${site}`)
      && !!await covering(email, ticks, i.parentReference.driveId, i.id, i.parentReference.id, checkpoint, memo);
  }));
  return items.filter((_, k) => at[k]).map(i => ({ url: i['@microsoft.graph.downloadUrl'], kind: 'download' as const }));
}

export default {
  settings: () => ({}),
  login: () => ({ id: 'm365', kind: 'm365', name: 'Microsoft 365', scope: scope() }),
  hosts: () => ['graph.microsoft.com'],
  check: (_, runner, ticks, r, checkpoint) => check(runner, ticks, r, checkpoint),
  links,
} satisfies Type;

// A JSON object's values for a key, in any case, as Graph reads keys: each, where several cases of it are there.
const keyed = (o: unknown, k: string): any[] => o && typeof o === 'object' ? Object.entries(o).filter(([n]) => n.toLowerCase() === k).map(([, v]) => v) : [];

// The item a path names or, for one a write is to make, the nearest folder above it.
async function located(email: string, at: string, checkpoint: () => void, isFallback = false): Promise<{ item: any; exists: boolean }> {
  return graph(email, `${at}?$select=id,parentReference`, checkpoint).then(
    item => ({ item, exists: !isFallback }),
    e => {
      const m = /^(.*?):(\/.*):$/.exec(at);
      if ((e as HttpError).status !== 404 || !m) throw e;
      const up = m[2].replace(/\/[^/]*$/, '');
      return located(email, up ? `${m[1]}:${up}:` : m[1], checkpoint, true);
    },
  );
}

// The item a files path is about: one in a drive, by id or by path, the item a share names, or the root of a drive, for anything
// else about the drive, such as a search across it.
function addressed(path: string): string {
  const m = /^(\/(?:drives|shares)\/[^/]+|\/sites\/[^/]+\/drives\/[^/]+|\/(?:users|sites)\/[^/]+\/drive(?=\/|$))(\/(?:root|driveItem|items\/[^/:]+)(?::[^:]*:?)?)?/i.exec(path);
  if (!m) throw new HttpError(403, `${sanitizePath(path)}: invalid files path`);
  return m[1] + (m[2]?.replace(/(:[^:]*[^:])$/, '$1:') ?? (/^\/shares\//i.test(m[1]) ? '/driveItem' : '/root'));
}

// The tick that covers a drive's item: a ticked folder above it, read up through its parents, or the ticked file itself; a ticked
// site whose library holds it; or the runner's ticked OneDrive. Parent lookups are memoized only within one policy decision.
async function covering(email: string, ticks: string[], driveId: string, id: string, parent: string | undefined, checkpoint: () => void, memo = new Map<string, Promise<string | undefined>>()): Promise<string | undefined> {
  const itemTicks = ticks.filter(t => t.startsWith(`m365:item:${driveId}/`));
  if (itemTicks.length) {
    const tops = new Set(itemTicks.map(t => t.split('/').pop()!));
    if (tops.has(id)) return `m365:item:${driveId}/${id}`;
    const seen = new Set<string>([id]);
    for (let at = parent; at && !seen.has(at); at = await parentOf(email, driveId, at, checkpoint, memo)) {
      seen.add(at);
      if (tops.has(at)) return `m365:item:${driveId}/${at}`;
    }
  }
  if (ticks.includes(`m365:site:${await siteOf(email, driveId, checkpoint)}`)) return `m365:site:${await siteOf(email, driveId, checkpoint)}`;
  if (ticks.includes('m365:onedrive') && driveId === await ownDrive(email, checkpoint)) return 'm365:onedrive';
}

// Whose a drive is, and which site's, stays stable once Graph answers; parent edges are never cached across requests so moves out
// of a ticked folder take effect immediately. A parent the person can't read ends the climb, as does a drive whose site they can't see.
const sites = new Map<string, string>(), own = new Map<string, string>();
function parentOf(email: string, driveId: string, id: string, checkpoint: () => void, memo: Map<string, Promise<string | undefined>>): Promise<string | undefined> {
  const k = `${driveId}/${id}`;
  let pending = memo.get(k);
  if (!pending) {
    pending = graph(email, `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(id)}?$select=parentReference`, checkpoint).then(j => j.parentReference?.id, e => {
      checkpoint();
      if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return undefined;
      throw e;
    });
    memo.set(k, pending);
  }
  return pending;
}
async function siteOf(email: string, driveId: string, checkpoint: () => void): Promise<string> {
  if (!sites.has(driveId)) {
    const d = await graph(email, `/drives/${encodeURIComponent(driveId)}?$select=sharePointIds`, checkpoint).catch(e => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return undefined;
      throw e;
    }), s = d?.sharePointIds;
    if (!d) return '';
    sites.set(driveId, s ? `${new URL(s.siteUrl).hostname},${s.siteId},${s.webId}` : '');
  }
  return sites.get(driveId)!;
}
async function ownDrive(email: string, checkpoint: () => void): Promise<string> {
  if (!own.has(email)) own.set(email, (await graph(email, '/me/drive?$select=id', checkpoint)).id);
  return own.get(email)!;
}

// What a person's Microsoft 365 login offers, which they add one at a time, each checked by reading it as them: a mailbox by its
// address, their own or one they may read; a SharePoint site, whole, by its link; or a folder, with all that is under it, or a
// file, in SharePoint or in anyone's OneDrive, by any link to it. A whole OneDrive or library is its top folder's link.
export async function offer(email: string, add: string): Promise<void> {
  const v = add.trim();
  if (!logins(email).some(l => l.id === 'm365')) throw new HttpError(409, 'connect Microsoft 365 first');
  let o: Offer;
  if (/^[^@\s/]+@[^@\s/]+$/.test(v)) {
    const box = v.toLowerCase();
    if (box === email) needs('Mail.Read', 'read mail');
    else needs('Mail.Read.Shared', 'read shared mailboxes');
    await graph(email, `/users/${encodeURIComponent(box)}/mailFolders/inbox`);
    o = { id: `m365:mail:${box}`, name: `Mailbox ${box}` };
  } else {
    if (!URL.canParse(v)) throw new HttpError(400, 'a mailbox address, or a link to a SharePoint site, or to a folder or file in SharePoint or OneDrive');
    // A library's or a OneDrive's view names its folder in ?id=, and a Copy link (/:f:/r/…) keeps the path: each reads as that path.
    const u = new URL(v), id = u.searchParams.get('id');
    const link = id ? u.origin + (id.startsWith('/') ? '' : '/') + id.split('/').map(encodeURIComponent).join('/') : /^\/:\w:\/r\//.test(u.pathname) ? u.origin + u.pathname.replace(/^\/:\w:\/r/, '') : v;
    const path = new URL(link).pathname.replace(/\/$/, '');
    if (/^\/(sites|teams)\/[^/]+$/.test(path)) {
      needs('Sites.Read.All', 'read SharePoint sites');
      const site = await graph(email, `/sites/${u.hostname}:${path}`);
      o = { id: `m365:site:${site.id}`, name: `Site ${site.displayName ?? path}` };
    } else {
      needs('Files.Read.All', 'read OneDrive or SharePoint files');
      const item = await graph(email, `/shares/u!${Buffer.from(link).toString('base64url')}/driveItem?$select=id,name,root,folder,parentReference`);
      const d = await graph(email, `/drives/${encodeURIComponent(item.parentReference.driveId)}?$select=driveType,owner,sharePointIds`).catch(e => {
        if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return undefined;
        throw e;
      }), s = d?.sharePointIds, driveType = d?.driveType ?? item.parentReference.driveType;
      const siteName = s ? await graph(email, `/sites/${new URL(s.siteUrl).hostname},${s.siteId},${s.webId}?$select=displayName`).then(x => x.displayName as string, e => {
        if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return undefined;
        throw e;
      }) : undefined;
      const where = ['business', 'personal'].includes(driveType) ? `${d?.owner?.user?.displayName ?? 'Someone'}'s OneDrive`
        : siteName ?? (s?.siteUrl ? decodeURIComponent(new URL(s.siteUrl).pathname.split('/').filter(Boolean).pop() ?? '') || new URL(s.siteUrl).hostname : u.hostname);
      o = { id: `m365:item:${item.parentReference.driveId}/${item.id}`, name: item.root ? where : `${item.folder ? 'Folder' : 'File'} ${item.name}, ${where}` };
    }
  }
  const login = logins(email).find(l => l.id === 'm365');
  if (login) saveLogin(email, { ...login, offers: [...login.offers.filter(x => x.id !== o.id), o] });
}
