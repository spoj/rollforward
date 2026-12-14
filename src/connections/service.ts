import { HttpError } from '../store.ts';
import { sanitizePath } from '../shared/redact.ts';
import type { Type } from '../connections.ts';

export function safeDecodedPath(raw: string, onError: (why: string) => Error): string {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { throw onError('invalid path encoding'); }
  if (
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    /[%\\?#\x00-\x1f\x7f]/.test(decoded) ||
    /%(?:2f|5c)/i.test(raw) ||
    decoded.slice(1).split('/').some((s, i, parts) => /^[. ]+(;|$)/.test(s) || (!s && i < parts.length - 1))
  ) {
    throw onError('a path has no empty part, no part of dots and spaces alone or before ;, as .. or ..;, no encoded separator, backslash or nested encoding');
  }
  return decoded;
}

export function normalizeServiceUpstreamBase(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined;
  const u = URL.parse(rawUrl);
  if (!u) return undefined;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export default {
  settings: input => {
    const rawUrl = String(input.url ?? '').trim(), url = URL.parse(rawUrl);
    // A path may carry the name people see for it, PREFIX=LABEL, such as ftp/=FNA DMS.
    const entries = String(input.paths ?? '').split(',').map(p => {
      const at = p.indexOf('=');
      return at < 0 ? { p: p.trim(), label: '' } : { p: p.slice(0, at).trim(), label: p.slice(at + 1).trim() };
    });
    const paths = entries.map(e => e.p);
    if (entries.some(e => e.label.length > 60 || /[\x00-\x1f\x7f]/.test(e.label)))
      throw new HttpError(400, 'paths: a label, after =, is at most 60 characters with no control characters');
    if (!url || url.protocol !== 'http:' || url.username || url.password || url.search || url.hash || /[?#]/.test(rawUrl))
      throw new HttpError(400, 'url: an http address, with no credentials, query or fragment');
    if (paths.some(p => !p.endsWith('/') || p.startsWith('/') || /[%\\?#\x00-\x1f\x7f]/.test(p) || p.slice(0, -1).split('/').some(s => !s || s === '.' || s === '..')))
      throw new HttpError(400, 'paths: comma-separated relative prefixes ending in /, such as AP/,GL/2026/, with no empty, . or .. part or encoding');
    if (input.key !== undefined && (typeof input.key !== 'string' || !input.key || /[^\x21-\x7e]/.test(input.key))) throw new HttpError(400, 'key: a nonempty bearer key with no whitespace');
    if (input.label !== undefined && typeof input.label !== 'string') throw new HttpError(400, 'label: text');
    if (input.description !== undefined && typeof input.description !== 'string') throw new HttpError(400, 'description: text');
    // rf passes its flags as text: --approval true.
    if (input.approval !== undefined && ![true, false, 'true', 'false'].includes(input.approval as any)) throw new HttpError(400, 'approval: true or false');
    const approval = input.approval === true || input.approval === 'true';
    const label = typeof input.label === 'string' ? input.label.trim().slice(0, 120) : '';
    const description = typeof input.description === 'string' ? input.description.trim().slice(0, 300) : '';
    const labels = Object.fromEntries(entries.filter(e => e.label).map(e => [e.p, e.label]));
    return {
      url: normalizeServiceUpstreamBase(url.href)!,
      paths: [...new Set(paths)],
      ...(Object.keys(labels).length && { labels }),
      ...(label && { label }),
      ...(description && { description }),
      // Each person's use of a path in a workspace then needs that workspace's owners' approval, as a website's does (grants.ts).
      ...(approval && { approval: true }),
    };
  },
  login: c => ({ id: c.name, kind: 'service', name: c.label || `Service ${c.name}`, offers: c.paths.map((p: string) => ({ id: `${c.name}:${p}`, name: `${p} at https://${c.name}.rf.internal/`, ...(c.labels?.[p] && { label: c.labels[p] }) })) }),
  hosts: c => [`${c.name}.rf.internal`],
  check: async (c, _runner, ticks, r) => {
    const prefixes = c.paths.filter((p: string) => ticks.includes(`${c.name}:${p}`)), target = r.target!.split('?')[0];
    const refuse = (why: string) => new HttpError(403, `${why}; ${c.name}'s ticked prefixes: ${prefixes.join(', ') || 'none'}`);
    const path = safeDecodedPath(target, refuse);
    const prefix = prefixes.find((p: string) => path.startsWith(`/${p}`));
    if (!prefix) throw refuse(`${sanitizePath(path)} is under no prefix ticked for this instance`);
    return { offer: `${c.name}:${prefix}` };
  },
} satisfies Type;
