import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, createServer as createNetServer, type Server as NetServer } from 'node:net';
import { lookup } from 'node:dns/promises';
import { TLSSocket } from 'node:tls';
import { join } from 'node:path';
import { agentRoot } from './agent.ts';
import { isPrivate, readView } from './system.ts';
import { serveBrowsers, upgradeBrowser, type Browsers } from './browsers.ts';
import { contextFor } from './ca.ts';
import { normalizeHostname } from './shared/hosts.ts';

// Each run is a bubblewrap sandbox with no network of its own (bin/sandbox/node starts Pi in it, with sandboxArgs). Its one way
// out is a socket of its own served here, which socat inside offers at 127.0.0.1:PORT:
// - /agent/…: the agent API, as the run (rf);
// - /browsers/<token>/<NAME>: the run's browser on the website NAME, $RF_BROWSERS/NAME (see browsers.ts);
// - CONNECT: an HTTPS proxy that lets through only the hosts allowed below or in .rf/egress.json, never to a private address,
//   and logs each host a run asks for; but a connection's host, or a link one's answer gave the run, it ends here, as that host,
//   for the run to forward each request (connections.ts): OpenRouter's among them, which Pi's own calls to its model reach, so no
//   key is ever inside.

export const PORT = 7000;

const ALLOWED = [
  'pypi.org', 'files.pythonhosted.org', 'astral.sh', '*.astral.sh', 'registry.npmjs.org',
  'github.com', '*.github.com', '*.githubusercontent.com',
  'docs.python.org', '*.readthedocs.io', 'pandas.pydata.org', 'nodejs.org', 'developer.mozilla.org', 'learn.microsoft.com',
];

const matchesHost = (patterns: string[], host: string) =>
  patterns.some(p => (p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p));

export const builtInAllowed = (host: string) => matchesHost(ALLOWED, host);
export const allowed = (host: string) => matchesHost([...ALLOWED, ...readView<string[]>('egress.json', [])], host);

// What the server knows of a run, by its token.
export type InterceptDecision = boolean | 'intercept' | 'deny' | 'passthrough';
export type SandboxRun = { egress(host: string, allowed: boolean): void; browsers(): Browsers; intercepts(host: string): InterceptDecision; call(host: string, req: IncomingMessage, res: ServerResponse): Promise<void> };

// A run's own socket, which only its sandbox holds: what comes in on it is that run's alone, so its token, which the agent sees and
// may print where another run reads it, opens nothing from elsewhere. The sockets `cli.ts try` and the tests listen on are shared.
const bound = new WeakMap<object, string>(), own = new Map<string, NetServer>();
let sandboxes: ReturnType<typeof createServer>;
export function listenRun(path: string, token: string) {
  const server = createNetServer(s => { bound.set(s, token); sandboxes.emit('connection', s); }).listen(path).unref();
  server.on('error', e => console.error(`run ${token}'s socket:`, e));
  own.set(token, server);
  return server;
}
export function unlistenRun(token: string) {
  own.get(token)?.close();
  own.delete(token);
}

export function serveSandboxes(o: { agent(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>; run(token: string): SandboxRun | undefined }) {
  const runOf = (socket: object, token: string) => ((bound.get(socket) ?? token) === token ? o.run(token) : undefined);
  // What comes in here is the agent's to shape, so a request the server can't parse is refused, never thrown.
  const server = sandboxes = createServer(async (req, res) => {
    const url = URL.parse(req.url!, 'http://sandbox');
    if (!url) return void res.writeHead(400).end();
    if (url.pathname.startsWith('/agent/') || url.pathname.startsWith('/api/')) {
      const token = bound.get(req.socket);
      if (token && req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end('no run for this token');
      return o.agent(req, res, url);
    }
    const [, root, token, ...rest] = url.pathname.split('/'), run = runOf(req.socket, token);
    if (root === 'browsers' && run) return serveBrowsers(run.browsers(), `/browsers/${token}`, rest, req, res).catch(e => res.headersSent ? res.destroy() : res.writeHead(e.status ?? 500).end(e.message));
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const [, root, token, site, ...rest] = URL.parse(req.url!, 'http://sandbox')?.pathname.split('/') ?? [], run = runOf(socket, token);
    if (root !== 'browsers' || !run || !site || rest.length) return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    upgradeBrowser(run.browsers(), site, req, socket, head);
  });
  server.on('connect', async (req: IncomingMessage, client, head: Buffer) => {
    let up: ReturnType<typeof connect> | undefined;
    client.on('error', () => up?.destroy());
    const token = Buffer.from(String(req.headers['proxy-authorization'] ?? '').replace(/^Basic /, ''), 'base64').toString().split(':')[1];
    const run = runOf(client, token ?? ''), [rawHost, port] = req.url!.split(':');
    const host = normalizeHostname(rawHost ?? '') ?? (rawHost ?? '').toLowerCase();
    const refuse = (why: string) => client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n${why}\n`);
    if (!run) return refuse('no run for this token');
    const mode = port === '443' ? run.intercepts(host) : 'passthrough';
    if (mode === 'deny') return refuse(`${host} is outside this run's selected series credentials`);
    if (mode === true || mode === 'intercept') {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) client.unshift(head);
      const tls = new TLSSocket(client, { isServer: true, secureContext: contextFor(host), ALPNProtocols: ['http/1.1'] });
      tls.on('error', () => client.destroy());
      return void createServer((q, s) => void run.call(host, q, s).catch(e => { console.error(`${host}: proxy call:`, e); s.destroy(); })).emit('connection', tls);
    }
    const listed = allowed(host) && port === '443';
    const addresses = listed ? await lookup(host, { all: true }).catch(() => []) : [];
    const open = addresses.length > 0 && !addresses.some(isPrivate);
    run.egress(host, open);
    if (!open) return refuse(listed ? `${host} resolves to no public address` : `${host} is not on the sandbox's allowlist; an admin adds hosts with rf egress add HOST`);
    // IPv4 where the host has it, as a machine with no IPv6 route fails an IPv6 connect.
    up = connect(443, (addresses.find(a => a.family === 4) ?? addresses[0]).address, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up!.write(head);
      up!.pipe(client);
      client.pipe(up!);
    });
    up.on('error', () => client.destroy());
  });
  return server;
}

// The agent image's userland (agent.ts), read-only, with the host's users, whose uids the sandbox keeps: none of the host's programs.
export const userland = () => [
  ...['usr', 'etc', 'opt', 'var'].flatMap(d => ['--ro-bind', join(agentRoot, d), `/${d}`]),
  '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--ro-bind', '/etc/passwd', '/etc/passwd', '--ro-bind', '/etc/group', '/etc/group',
];

// bubblewrap's arguments for a run: the agent's userland, `ro` read-only and `rw` writable, the socket at /run/rf, and `env` as
// its whole environment. HOME and /tmp are on the run's scratch, or empty read-only mounts for a wake check. It has no capabilities,
// and its root, but for what is bound writable, is read-only.
export function sandboxArgs(o: { cwd: string; socketDir: string; home?: string; tmp?: string; ro: [string, string][]; rw?: [string, string][]; skills?: [string, string][]; work: { ro: [string, string][]; rw: [string, string][] }; env: Record<string, string> }): string[] {
  return [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--cap-drop', 'ALL',
    ...userland(),
    '--proc', '/proc', '--dev', '/dev',
    ...(o.tmp ? ['--bind', o.tmp, '/tmp'] : ['--tmpfs', '/tmp', '--remount-ro', '/tmp']),
    ...(o.home ? ['--bind', o.home, '/home/agent'] : ['--tmpfs', '/home/agent', '--remount-ro', '/home/agent']),
    '--ro-bind', o.socketDir, '/run/rf',
    // /app holds only what is bound there, read-only, as /work and /skills do.
    '--tmpfs', '/app', ...o.ro.flatMap(([src, dst]) => ['--ro-bind', src, dst]), '--remount-ro', '/app',
    ...(o.rw ? o.rw.flatMap(([src, dst]) => ['--bind', src, dst]) : []),
    ...(o.skills ? ['--tmpfs', '/skills', ...o.skills.flatMap(([src, dst]) => ['--ro-bind', src, dst]), '--remount-ro', '/skills'] : []),
    '--tmpfs', '/work', ...o.work.ro.flatMap(([src, dst]) => ['--ro-bind', src, dst]), ...o.work.rw.flatMap(([src, dst]) => ['--bind', src, dst]), '--remount-ro', '/work',
    '--remount-ro', '/',
    ...Object.entries({ ...o.env, HOME: '/home/agent', TMPDIR: '/tmp' }).flatMap(([k, v]) => ['--setenv', k, v]),
    '--chdir', o.cwd,
  ];
}
