import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOST_PACKS } from '../src/websites.ts';
import {
  applyWebsiteMigration,
  formatMigrationPlan,
  isLikelyLoginUrl,
  loadCuratedMigrationSpec,
  parseMigrationCliArgs,
  planCuratedWebsiteMigration,
  type CuratedMigrationSpec,
} from '../scripts/migrate-websites.ts';

const SCRIPT_PATH = resolve(fileURLToPath(new URL('../scripts/migrate-websites.ts', import.meta.url)));
const hashEmail = (email: string) => createHash('sha256').update(email).digest('hex').slice(0, 16);

type FixtureUser = {
  email: string;
  websites?: Record<string, Record<string, unknown>>;
  logins?: Array<Record<string, unknown>>;
  seals?: string[];
  headerSeals?: string[];
};

type FixtureSeries = {
  id: string;
  workspace: string;
  owner: string;
  webHandles: string[];
  archived?: boolean;
  wsArchived?: boolean;
};

type FixtureGrant = {
  id: string;
  workspace: string;
  person: string;
  site: string;
  state: string;
  catalogSite?: string;
};

function buildFixture(opts: {
  users: FixtureUser[];
  series?: FixtureSeries[];
  grants?: FixtureGrant[];
  hostPacks?: Record<string, unknown>;
  vpns?: Record<string, unknown>;
}): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'rf-curated-test-'));
  const rf = join(root, '.rf');
  mkdirSync(join(rf, 'people'), { recursive: true });
  mkdirSync(join(root, 'series'), { recursive: true });

  const usersJson: Record<string, { role: string }> = {};
  for (const u of opts.users) {
    usersJson[u.email] = { role: 'user' };
    const pDir = join(rf, 'people', hashEmail(u.email));
    mkdirSync(pDir, { recursive: true });
    if (u.websites) writeFileSync(join(pDir, 'websites.json'), JSON.stringify(u.websites, null, 1));
    const loginRows = u.logins ?? Object.keys(u.websites ?? {}).map(h => ({
      id: `web:${h}`,
      kind: 'website',
      name: h,
      since: '2026-01-01T00:00:00Z',
      offers: [{ id: `web:${h}`, name: h }],
    }));
    writeFileSync(join(pDir, 'logins.json'), JSON.stringify(loginRows, null, 1));
    const seals = u.seals ?? Object.keys(u.websites ?? {});
    for (const h of seals) {
      writeFileSync(join(pDir, `web:${h}.sealed`), Buffer.from('sealed-browser-state-bytes'));
    }
    for (const h of u.headerSeals ?? []) {
      writeFileSync(join(pDir, `web:${h}.header.sealed`), Buffer.from('sealed-legacy-header-bytes'));
    }
  }
  writeFileSync(join(rf, 'users.json'), JSON.stringify(usersJson, null, 1));

  if (opts.hostPacks) writeFileSync(join(rf, 'host-packs.json'), JSON.stringify(opts.hostPacks, null, 1));
  if (opts.vpns) writeFileSync(join(rf, 'vpns.json'), JSON.stringify(opts.vpns, null, 1));

  const workspaces: Record<string, { name: string; owners: string[]; members: string[]; archived?: boolean }> = {};
  const seriesTree: Record<string, { name: string; workspace: string; archived?: boolean }> = {};
  for (const s of opts.series ?? []) {
    if (!workspaces[s.workspace]) {
      workspaces[s.workspace] = { name: s.workspace, owners: [s.owner], members: [], ...(s.wsArchived ? { archived: true } : {}) };
    }
    seriesTree[s.id] = { name: s.id, workspace: s.workspace, ...(s.archived ? { archived: true } : {}) };
    const sDir = join(root, 'series', s.id);
    mkdirSync(sDir, { recursive: true });
    writeFileSync(join(sDir, 'series.json'), JSON.stringify({
      version: 1,
      epoch: 1,
      since: '2026-01-01T00:00:00Z',
      owner: s.owner,
      consent: {
        by: s.owner,
        at: '2026-01-01T00:00:00Z',
        workspace: s.workspace,
        logins: s.webHandles.map(h => `web:${h}`),
        autonomous: false,
      },
    }, null, 1));
  }
  writeFileSync(join(rf, 'tree.json'), JSON.stringify({
    format: 'rollforward-series-owner',
    version: 2,
    minReader: '0.13.0',
    state: 'complete',
    tree: { workspaces, series: seriesTree },
  }, null, 1));

  const grantsObj: Record<string, Record<string, unknown>> = {};
  for (const g of opts.grants ?? []) {
    grantsObj[g.id] = {
      workspace: g.workspace,
      person: g.person,
      site: g.site,
      reason: 'automated run',
      at: '2026-01-01T00:00:00Z',
      state: g.state,
      ...(g.catalogSite ? { catalogSite: g.catalogSite } : {}),
    };
  }
  writeFileSync(join(rf, 'grants.json'), JSON.stringify(grantsObj, null, 1));

  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('CLI arg parsing supports --curated <path> and --curated=<path> and rejects invalid invocations', () => {
  assert.deepEqual(
    parseMigrationCliArgs(['/data', '--curated', '/plans/curated.json', '--dry-run']),
    { kind: 'run', dataRoot: '/data', mode: 'dry-run', force: false, curated: '/plans/curated.json' },
  );
  assert.deepEqual(
    parseMigrationCliArgs(['--curated=/plans/curated.json', '/data', '--apply', '--force']),
    { kind: 'run', dataRoot: '/data', mode: 'apply', force: true, curated: '/plans/curated.json' },
  );
  assert.deepEqual(
    parseMigrationCliArgs(['/data']),
    { kind: 'run', dataRoot: '/data', mode: 'dry-run', force: false },
  );

  assert.equal(parseMigrationCliArgs(['/data', '--curated']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--curated', '--apply']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--curated=']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--curated', 'a.json', '--curated', 'b.json']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--curated', 'a.json', '--dry-run', '--apply']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--curated', 'a.json', '--force']).kind, 'error');
});

test('isLikelyLoginUrl detects login/auth paths and SPA login routes while allowing login.* hostnames on root', () => {
  assert.equal(isLikelyLoginUrl('https://erp.example.com/app/faces/login2.jsf'), true);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/portal/SignIn.aspx'), true);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/sessions/new'), true);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/as/authorization.oauth2'), true);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/#/login'), true);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/u/login/identifier'), true);
  assert.equal(isLikelyLoginUrl('https://portal.login.example.com/'), false);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/app/main'), false);
  assert.equal(isLikelyLoginUrl('https://erp.example.com/#/home'), false);
});

test('curated spec validation rejects invalid slugs, unsafe/logout/login URLs, unknown packs, trailing dots, and invalid fields', () => {
  const { root, cleanup } = buildFixture({
    users: [{ email: 'alice@corp.test', websites: { erp: { url: 'https://erp.corp.test/', hosts: [] } } }],
  });
  try {
    const badSpec: any = {
      version: 2,
      unknownTop: true,
      hostPacks: {
        'Bad_Pack': { hosts: ['cdn.corp.test'] },
        'dot-pack': { hosts: ['cdn.corp.test.', '*.com', '*.co.uk'] },
      },
      sites: {
        'Bad_Slug': { url: 'https://bad.corp.test/' },
        'print': { url: 'https://print.corp.test/' },
        'logout-site': { url: 'https://erp.corp.test/logout', allowLoginUrl: true },
        'login-site': { url: 'https://erp.corp.test/faces/login2.jsf' },
        'token-site': { url: 'https://erp.corp.test/app?token=SECRET_SHOULD_FAIL' },
        'dot-site': {
          url: 'https://erp.corp.test./',
          hosts: ['api.corp.test.', '*.net'],
          readOnlyHosts: ['ro.corp.test.'],
          packs: ['nonexistent-pack'],
          header: 'Homepage',
          via: 'missing-vpn',
          keepalive: 'https://other.corp.test/ping',
          every: -5,
        },
        'bad-keepalive': {
          url: 'https://erp.corp.test/',
          keepalive: 'https://erp.corp.test/login.html',
        },
      },
      recordMappings: {
        byOrigin: {
          'https://erp.corp.test': 'undefined-slug',
          'http://insecure.corp.test': 'login-site',
        },
      },
    };
    const plan = planCuratedWebsiteMigration(root, badSpec);
    assert.ok(plan.errors.some(e => e.includes('version must be 1')));
    assert.ok(plan.errors.some(e => e.includes('unknown top-level key')));
    assert.ok(plan.errors.some(e => e.includes('Bad_Pack')));
    assert.ok(plan.errors.some(e => e.includes('trailing dot')));
    assert.ok(plan.errors.some(e => e.includes('invalid host pattern "*.com"')));
    assert.ok(plan.errors.some(e => e.includes('registrable domain') && e.includes('*.co.uk')));
    assert.ok(plan.errors.some(e => e.includes('Bad_Slug') && e.includes('invalid slug')));
    assert.ok(plan.errors.some(e => e.includes('"print"') && e.includes('invalid slug')));
    assert.ok(plan.errors.some(e => e.includes('logout-site') && e.includes('logout')));
    assert.ok(plan.errors.some(e => e.includes('login-site') && e.includes('login/auth page')));
    assert.ok(plan.errors.some(e => e.includes('token-site') && e.includes('sensitive query')));
    assert.ok(plan.errors.some(e => e.includes('unknown host pack "nonexistent-pack"')));
    assert.ok(plan.errors.some(e => e.includes('invalid HTTP header name "Homepage"')));
    assert.ok(plan.errors.some(e => e.includes('missing-vpn')));
    assert.ok(plan.errors.some(e => e.includes('same origin')));
    assert.ok(plan.errors.some(e => e.includes('every must be a positive')));
    assert.ok(plan.errors.some(e => e.includes('bad-keepalive') && e.includes('login/auth page')));
    assert.ok(plan.errors.some(e => e.includes('undefined catalog site "undefined-slug"')));
    assert.ok(plan.errors.some(e => e.includes('invalid https:// origin')));
    assert.throws(() => applyWebsiteMigration(plan), /validation error/);
    assert.equal(existsSync(join(root, '.rf', 'websites.json')), false);
  } finally {
    cleanup();
  }
});

test('5-tier priority resolution, allowLoginUrl, custom hostPacks merge, and intentional active pathname consolidation', () => {
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'Alice@corp.test',
        websites: {
          'erp-legacy': { url: 'https://erp.corp.test/', hosts: ['old.corp.test'], added: '2025-05-01T00:00:00Z' },
          'erp-override': { url: 'https://erp.corp.test/app/main', hosts: [] },
        },
      },
      {
        email: 'bob@corp.test',
        websites: {
          'erp-nosso': { url: 'https://erp.corp.test/app/main', hosts: [] },
          'erp-rpa': { url: 'https://erp.corp.test/faces/login2.jsf', hosts: [] },
          'portal-a': { url: 'https://share.corp.test/sites/finance/lists/invoices', hosts: [] },
          'portal-a2': { url: 'https://share.corp.test/sites/finance2/home', hosts: [] },
        },
      },
      {
        email: 'carol@corp.test',
        websites: {
          // Brand-new user on erp.corp.test with custom handle -> auto-mapped by Tier 4 byOrigin
          'my-erp': { url: 'https://erp.corp.test/faces/login.jsf', hosts: [] },
        },
        // Orphaned/signed-out grant on carol whose websites.json entry was removed -> Tier 5 grantFallbackByHandle
        logins: [
          { id: 'web:my-erp', kind: 'website', name: 'my-erp', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:my-erp', name: 'my-erp' }] },
        ],
      },
    ],
    series: [
      { id: 's-alice', workspace: 'w1', owner: 'Alice@corp.test', webHandles: ['erp-legacy'] },
      { id: 's-bob-rpa', workspace: 'w1', owner: 'bob@corp.test', webHandles: ['erp-rpa', 'portal-a'] },
      { id: 's-carol', workspace: 'w1', owner: 'carol@corp.test', webHandles: ['my-erp'] },
    ],
    grants: [
      { id: 'g-alice', workspace: 'w1', person: 'Alice@corp.test', site: 'erp-legacy', state: 'approved' },
      { id: 'g-bob-rpa', workspace: 'w1', person: 'bob@corp.test', site: 'erp-rpa', state: 'approved' },
      { id: 'g-bob-pa', workspace: 'w1', person: 'bob@corp.test', site: 'portal-a', state: 'approved' },
      { id: 'g-carol', workspace: 'w1', person: 'carol@corp.test', site: 'my-erp', state: 'approved' },
      { id: 'g-orphan', workspace: 'w1', person: 'carol@corp.test', site: 'old-erp', state: 'approved' },
    ],
  });

  try {
    const spec: CuratedMigrationSpec = {
      version: 1,
      hostPacks: {
        'corp-cdn': {
          description: 'Internal CDN',
          hosts: ['cdn1.corp.test', 'cdn2.corp.test'],
        },
      },
      sites: {
        'erp': {
          url: 'https://erp.corp.test/app/main',
          description: 'ERP production (SSO)',
          packs: ['entra-sso', 'corp-cdn'],
          hosts: ['api.erp.corp.test'],
          readOnlyHosts: ['docs.erp.corp.test'],
          status: 'active',
        },
        'erp-nosso': {
          url: 'https://erp.corp.test/faces/login2.jsf',
          description: 'ERP non-SSO RPA entry',
          allowLoginUrl: true,
          packs: [],
          hosts: [],
          status: 'active',
        },
        'erp-special': {
          url: 'https://erp.corp.test/special',
          status: 'active',
        },
        'share-finance': {
          url: 'https://share.corp.test/sites/finance',
          packs: ['entra-sso'],
          hosts: [],
          status: 'active',
        },
        'share-other': {
          url: 'https://share.corp.test/sites/finance2',
          status: 'archived',
        },
      },
      recordMappings: {
        // Tier 1: case-insensitive email match overrides everything
        byPersonHandle: {
          'alice@corp.test:erp-override': 'erp-special',
        },
        // Tier 2: origin|handle overrides pathPrefix & byOrigin
        byOriginHandle: {
          'https://erp.corp.test|erp-nosso': 'erp-nosso',
        },
        // Tier 3: segment-bounded longest prefix wins (/sites/finance must NOT match /sites/finance2)
        byOriginPathPrefix: [
          { origin: 'https://erp.corp.test', pathPrefix: '/faces/login2.jsf', catalogId: 'erp-nosso' },
          { origin: 'https://share.corp.test', pathPrefix: '/sites/finance', catalogId: 'share-finance' },
          { origin: 'https://share.corp.test', pathPrefix: '/sites/finance2', catalogId: 'share-other' },
        ],
        // Tier 4: origin catch-all
        byOrigin: {
          'https://erp.corp.test': 'erp',
        },
        // Tier 5: orphaned grant fallback
        grantFallbackByHandle: {
          'old-erp': 'erp',
        },
      },
    };

    const plan = planCuratedWebsiteMigration(root, spec);
    assert.deepEqual(plan.errors, [], `expected 0 errors, got: ${plan.errors.join('; ')}`);
    assert.equal(plan.mode, 'curated');
    assert.equal(plan.seriesVerification.activeSeriesCount, 3);
    assert.equal(plan.seriesVerification.activeSelectionsChecked, 4);
    // Alice (/) and Carol (/faces/login.jsf) consolidated onto /app/main; Bob portal-a (/sites/finance/lists/invoices -> /sites/finance)
    assert.equal(plan.seriesVerification.activeSeriesPathnameChanges, 3);
    assert.equal(plan.catalogSites.erp.added, '2025-05-01T00:00:00Z');
    assert.deepEqual(plan.catalogSites.erp.packs, ['entra-sso', 'corp-cdn']);
    assert.deepEqual(plan.catalogSites.erp.readOnlyHosts, ['docs.erp.corp.test']);
    assert.ok(plan.hostPacks['corp-cdn']);
    assert.ok(plan.hostPacks['entra-sso']);
    assert.equal(plan.hostPacks['entra-sso'].hosts.length, DEFAULT_HOST_PACKS['entra-sso'].hosts.length);

    const res = applyWebsiteMigration(plan);
    assert.equal(res.alreadyComplete, false);
    assert.equal(res.grantsUpdated, 5);
    assert.equal(res.loginFilesUpdated, 3);
    assert.equal(res.packsWritten, true);
    assert.equal(res.catalogWritten, true);

    const aliceLogins = JSON.parse(readFileSync(join(root, '.rf', 'people', hashEmail('Alice@corp.test'), 'logins.json'), 'utf8'));
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:erp-legacy').site, 'erp');
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:erp-override').site, 'erp-special');

    const bobLogins = JSON.parse(readFileSync(join(root, '.rf', 'people', hashEmail('bob@corp.test'), 'logins.json'), 'utf8'));
    assert.equal(bobLogins.find((l: any) => l.id === 'web:erp-nosso').site, 'erp-nosso');
    assert.equal(bobLogins.find((l: any) => l.id === 'web:erp-rpa').site, 'erp-nosso');
    assert.equal(bobLogins.find((l: any) => l.id === 'web:portal-a').site, 'share-finance');
    assert.equal(bobLogins.find((l: any) => l.id === 'web:portal-a2').site, 'share-other');

    const grantsAfter = JSON.parse(readFileSync(join(root, '.rf', 'grants.json'), 'utf8'));
    assert.equal(grantsAfter['g-alice'].catalogSite, 'erp');
    assert.equal(grantsAfter['g-bob-rpa'].catalogSite, 'erp-nosso');
    assert.equal(grantsAfter['g-carol'].catalogSite, 'erp');
    assert.equal(grantsAfter['g-orphan'].catalogSite, 'erp');

    // Idempotent second run -> alreadyComplete: true
    const planAgain = planCuratedWebsiteMigration(root, spec);
    assert.deepEqual(planAgain.errors, []);
    const resAgain = applyWebsiteMigration(planAgain);
    assert.equal(resAgain.alreadyComplete, true);
  } finally {
    cleanup();
  }
});

test('fail-closed drift guard blocks unmapped personal records, unmapped live grants, archived active series, and never leaks secret URL params', () => {
  const SECRET_VAL = 'TOP_SECRET_DRIFT_TOKEN_987654';
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'alice@corp.test',
        websites: {
          known: { url: 'https://known.corp.test/', hosts: [] },
          brandnew: { url: `https://brandnew.corp.test/app?token=${SECRET_VAL}`, hosts: [] },
          archsite: { url: 'https://archived.corp.test/', hosts: [] },
        },
      },
    ],
    series: [
      { id: 's-arch', workspace: 'w1', owner: 'alice@corp.test', webHandles: ['archsite'] },
      { id: 's-drift', workspace: 'w1', owner: 'alice@corp.test', webHandles: ['brandnew'] },
    ],
    grants: [
      { id: 'g-known', workspace: 'w1', person: 'alice@corp.test', site: 'known', state: 'approved' },
      { id: 'g-arch', workspace: 'w1', person: 'alice@corp.test', site: 'archsite', state: 'approved' },
      { id: 'g-drift', workspace: 'w1', person: 'alice@corp.test', site: 'brandnew', state: 'approved' },
      { id: 'g-orphan-live', workspace: 'w1', person: 'alice@corp.test', site: 'removed-site', state: 'pending' },
    ],
  });

  try {
    const spec: CuratedMigrationSpec = {
      version: 1,
      sites: {
        known: { url: 'https://known.corp.test/', status: 'active' },
        archsite: { url: 'https://archived.corp.test/', status: 'archived' },
      },
      recordMappings: {
        byOrigin: {
          'https://known.corp.test': 'known',
          'https://archived.corp.test': 'archsite',
        },
      },
    };
    const plan = planCuratedWebsiteMigration(root, spec);
    assert.ok(plan.errors.some(e => e.startsWith('Unmapped website record: alice@corp.test web:brandnew')));
    assert.ok(plan.errors.some(e => e.includes('g-orphan-live') && e.includes('unmapped live pending grant')));
    assert.ok(plan.errors.some(e => e.includes('series/s-arch') && e.includes('archived catalog site')));
    assert.ok(plan.errors.some(e => e.includes('series/s-drift') && e.includes('no resolved catalog website')));
    const serialized = JSON.stringify(plan) + '\n' + formatMigrationPlan(plan);
    assert.ok(!serialized.includes(SECRET_VAL), 'unmapped error must never leak sensitive query parameter value');
    assert.throws(() => applyWebsiteMigration(plan), /validation error/);
    assert.equal(existsSync(join(root, '.rf', 'websites.json')), false);
  } finally {
    cleanup();
  }
});

test('cross-origin remap guard blocks by default and permits only explicitly allowed source origins', () => {
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'alice@corp.test',
        websites: {
          vendor: { url: 'https://login.vendor.test/oauth', hosts: [] },
          rogue: { url: 'https://evil.vendor.test/app', hosts: [] },
        },
      },
    ],
  });

  try {
    // Blocked by default
    const blockedSpec: CuratedMigrationSpec = {
      version: 1,
      sites: {
        vendor: { url: 'https://portal.vendor.test/', hosts: ['login.vendor.test'], status: 'active' },
      },
      recordMappings: {
        byOrigin: {
          'https://login.vendor.test': 'vendor',
          'https://evil.vendor.test': 'vendor',
        },
      },
    };
    const pBlocked = planCuratedWebsiteMigration(root, blockedSpec);
    assert.equal(pBlocked.errors.filter(e => e.includes('Cross-origin remap blocked')).length, 2);

    // Per-site array allowlist permits login.vendor.test while STILL blocking evil.vendor.test
    const partialSpec: CuratedMigrationSpec = {
      version: 1,
      sites: {
        vendor: {
          url: 'https://portal.vendor.test/',
          hosts: ['login.vendor.test'],
          allowOriginChange: ['https://login.vendor.test'],
          status: 'active',
        },
      },
      recordMappings: {
        byOrigin: {
          'https://login.vendor.test': 'vendor',
          'https://evil.vendor.test': 'vendor',
        },
      },
    };
    const pPartial = planCuratedWebsiteMigration(root, partialSpec);
    assert.equal(pPartial.errors.filter(e => e.includes('Cross-origin remap blocked')).length, 1);
    assert.ok(pPartial.errors.some(e => e.includes('evil.vendor.test')));
    assert.ok(pPartial.warnings.some(w => w.includes('Cross-origin remap permitted') && w.includes('login.vendor.test')));

    // Global allowOriginChange: true permits both
    const globalSpec: CuratedMigrationSpec = {
      ...blockedSpec,
      allowOriginChange: true,
    };
    const pGlobal = planCuratedWebsiteMigration(root, globalSpec);
    assert.deepEqual(pGlobal.errors, []);
  } finally {
    cleanup();
  }
});

test('Astra R1-R3 preservation: live PID refusal, lockfile refusal, symlink rejection, crash-safe write order, legacyHeader, and subprocess CLI E2E', () => {
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'alice@corp.test',
        websites: {
          retail: { url: 'https://retail.vendor.test/', hosts: [], header: 'X-Bot-Token' },
          typo: { url: 'https://typo.vendor.test/', hosts: [], header: 'Homepage' },
        },
        headerSeals: ['retail', 'typo'],
      },
    ],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@corp.test', webHandles: ['retail'] }],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@corp.test', site: 'retail', state: 'approved' }],
  });

  const specFile = join(root, 'curated-plan.json');
  const spec: CuratedMigrationSpec = {
    version: 1,
    sites: {
      retail: { url: 'https://retail.vendor.test/', header: 'x-bot-token', status: 'active' },
      typo: { url: 'https://typo.vendor.test/', status: 'archived' },
    },
    recordMappings: {
      byOrigin: {
        'https://retail.vendor.test': 'retail',
        'https://typo.vendor.test': 'typo',
      },
    },
  };
  writeFileSync(specFile, JSON.stringify(spec, null, 2));

  try {
    assert.equal(loadCuratedMigrationSpec(specFile).version, 1);
    const rf = join(root, '.rf');

    // 1. Live server.pid refusal
    writeFileSync(join(rf, 'server.pid'), `${process.pid}\n`);
    const pPid = planCuratedWebsiteMigration(root, specFile);
    assert.ok(pPid.warnings.some(w => w.includes('Active server PID')));
    assert.throws(() => applyWebsiteMigration(pPid), /active server PID/i);
    rmSync(join(rf, 'server.pid'));

    // 2. Stale lockfile refusal
    writeFileSync(join(rf, 'migrate-websites.lock'), '999999\n');
    assert.throws(() => applyWebsiteMigration(planCuratedWebsiteMigration(root, specFile)), /Stale migration lock/);
    rmSync(join(rf, 'migrate-websites.lock'));

    // 3. Symlink rejection on target file (websites.json)
    const decoy = join(root, 'decoy.json');
    writeFileSync(decoy, '{}');
    symlinkSync(decoy, join(rf, 'websites.json'));
    assert.throws(() => applyWebsiteMigration(planCuratedWebsiteMigration(root, specFile)), /symlink/i);
    rmSync(join(rf, 'websites.json'));
    rmSync(decoy);

    // 4. Subprocess CLI --curated --dry-run (exit 0, 0 writes)
    const dryOut = execFileSync(process.execPath, [SCRIPT_PATH, root, '--curated', specFile, '--dry-run'], { encoding: 'utf8' });
    assert.ok(dryOut.includes('[CURATED]'));
    assert.ok(dryOut.includes('DRY RUN'));
    assert.equal(existsSync(join(rf, 'websites.json')), false);

    // 5. Crash-safe write order check: grants -> logins -> packs -> catalog
    const order: string[] = [];
    applyWebsiteMigration(planCuratedWebsiteMigration(root, specFile), { onBeforeWrite: step => order.push(step) });
    assert.deepEqual(order, ['grants', 'logins', 'packs', 'catalog']);

    // Verify legacyHeader preserved on both real header and typo header seal
    const aliceLogins = JSON.parse(readFileSync(join(rf, 'people', hashEmail('alice@corp.test'), 'logins.json'), 'utf8'));
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:retail').site, 'retail');
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:retail').legacyHeader, 'x-bot-token');
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:typo').site, 'typo');
    assert.equal(aliceLogins.find((l: any) => l.id === 'web:typo').legacyHeader, 'homepage');

    // 6. Subprocess CLI --curated --apply second run -> ALREADY COMPLETE
    const secondOut = execFileSync(process.execPath, [SCRIPT_PATH, root, `--curated=${specFile}`, '--apply'], { encoding: 'utf8' });
    assert.ok(secondOut.includes('ALREADY COMPLETE'));

    // 7. Subprocess CLI fails closed (exit 1) when an unmapped drift record is added
    const pDir = join(rf, 'people', hashEmail('alice@corp.test'));
    const ws = JSON.parse(readFileSync(join(pDir, 'websites.json'), 'utf8'));
    ws.drifted = { url: 'https://drifted.vendor.test/', hosts: [] };
    writeFileSync(join(pDir, 'websites.json'), JSON.stringify(ws, null, 1));
    let exitCode: number | undefined;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, root, '--curated', specFile, '--dry-run'], { stdio: 'pipe' });
    } catch (e: any) {
      exitCode = e.status;
    }
    assert.equal(exitCode, 1);
  } finally {
    cleanup();
  }
});

test('allowUnmapped, conflicting existing bindings (R2-01), divergent host-packs refusal, and symlinked .rf/logins rejection', () => {
  // 1. allowUnmapped: true skips unmapped unused record with warning, still blocks unmapped live grant / active series
  const driftFix = buildFixture({
    users: [
      {
        email: 'alice@corp.test',
        websites: {
          known: { url: 'https://known.corp.test/', hosts: [] },
          unused: { url: 'https://unused.corp.test/', hosts: [] },
        },
        logins: [
          { id: 'web:known', kind: 'website', name: 'known', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:known', name: 'known' }] },
        ],
      },
    ],
  });
  try {
    const spec: CuratedMigrationSpec = {
      version: 1,
      allowUnmapped: true,
      sites: { known: { url: 'https://known.corp.test/', status: 'active' } },
      recordMappings: { byOrigin: { 'https://known.corp.test': 'known' } },
    };
    const p = planCuratedWebsiteMigration(driftFix.root, spec);
    assert.deepEqual(p.errors, []);
    assert.ok(p.warnings.some(w => w.includes('allowUnmapped=true') && w.includes('unused.corp.test')));
  } finally {
    driftFix.cleanup();
  }

  // 2. Conflicting existing login.site / grant.catalogSite refused; divergent host-packs refused without --force
  const conflictFix = buildFixture({
    users: [
      {
        email: 'alice@corp.test',
        websites: {
          alpha: { url: 'https://alpha.corp.test/', hosts: [] },
          beta: { url: 'https://beta.corp.test/', hosts: [] },
        },
      },
    ],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@corp.test', site: 'alpha', state: 'approved' }],
  });
  try {
    const spec: CuratedMigrationSpec = {
      version: 1,
      hostPacks: { 'corp-pack': { hosts: ['cdn.corp.test'] } },
      sites: {
        alpha: { url: 'https://alpha.corp.test/', packs: ['corp-pack'], status: 'active' },
        beta: { url: 'https://beta.corp.test/', status: 'active' },
      },
      recordMappings: {
        byOrigin: {
          'https://alpha.corp.test': 'alpha',
          'https://beta.corp.test': 'beta',
        },
      },
    };
    applyWebsiteMigration(planCuratedWebsiteMigration(conflictFix.root, spec));

    // Mutate host-packs.json on disk -> divergent without --force!
    const pf = join(conflictFix.root, '.rf', 'host-packs.json');
    const packs = JSON.parse(readFileSync(pf, 'utf8'));
    packs['corp-pack'].hosts.push('extra.corp.test');
    writeFileSync(pf, JSON.stringify(packs, null, 1));
    assert.throws(
      () => applyWebsiteMigration(planCuratedWebsiteMigration(conflictFix.root, spec)),
      /diverges from planned host packs/,
    );
    const forced = applyWebsiteMigration(planCuratedWebsiteMigration(conflictFix.root, spec), { force: true });
    assert.equal(forced.packsWritten, true);

    // Rebind login + grant to beta -> R2-01 conflict blocks planning!
    const lf = join(conflictFix.root, '.rf', 'people', hashEmail('alice@corp.test'), 'logins.json');
    const rows = JSON.parse(readFileSync(lf, 'utf8'));
    rows.find((l: any) => l.id === 'web:alpha').site = 'beta';
    writeFileSync(lf, JSON.stringify(rows, null, 1));
    const gf = join(conflictFix.root, '.rf', 'grants.json');
    const gm = JSON.parse(readFileSync(gf, 'utf8'));
    gm.g1.catalogSite = 'beta';
    writeFileSync(gf, JSON.stringify(gm, null, 1));

    const pConf = planCuratedWebsiteMigration(conflictFix.root, spec);
    assert.ok(pConf.errors.some(e => e.includes('web:alpha') && e.includes('conflicting')));
    assert.ok(pConf.errors.some(e => e.includes('grant "g1"') && e.includes('conflicting')));

    // Symlinked logins.json refused during planning
    const targetLogins = join(conflictFix.root, 'outside-logins.json');
    writeFileSync(targetLogins, '[]');
    rmSync(lf);
    symlinkSync(targetLogins, lf);
    const pSym = planCuratedWebsiteMigration(conflictFix.root, spec);
    assert.ok(pSym.errors.some(e => e.includes('refusing to read symlink')));
  } finally {
    conflictFix.cleanup();
  }
});
