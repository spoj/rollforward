import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HOST_PACKS, effectiveSiteHosts } from '../src/websites.ts';
import {
  applyWebsiteMigration,
  formatMigrationPlan,
  isLikelyHttpHeader,
  parseMigrationCliArgs,
  planWebsiteMigration,
  validateCatalogUrl,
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
  omitTree?: boolean;
  omitGrantsFile?: boolean;
}): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'rf-mig-test-'));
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

  if (opts.hostPacks) {
    writeFileSync(join(rf, 'host-packs.json'), JSON.stringify(opts.hostPacks, null, 1));
  }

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
  if (!opts.omitTree) {
    writeFileSync(join(rf, 'tree.json'), JSON.stringify({
      format: 'rollforward-series-owner',
      version: 2,
      minReader: '0.13.0',
      state: 'complete',
      tree: { workspaces, series: seriesTree },
    }, null, 1));
  }

  if (!opts.omitGrantsFile) {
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
  }

  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('S3-01: preserves distinct pathnames, non-transient query params, and SPA hashes; strips transient params only; 0 active pathname changes', () => {
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'jay@co.test',
        websites: {
          idsmedsharepoint: { url: 'https://lfshare.sharepoint.com/:f:/r/sites/IDSMED516/Shared%20Documents/General', hosts: [] },
        },
      },
      {
        email: 'liz@co.test',
        websites: {
          pmx: { url: 'https://lfshare.sharepoint.com/sites/FNAMPLitePlatform/', hosts: [] },
          bol: { url: 'https://lfshare.sharepoint.com/:l:/r/sites/LFUM-RPAforBOL/Lists/BOL', hosts: [] },
        },
      },
      {
        email: 'vicky@co.test',
        websites: {
          // Trailing slash vs no trailing slash on same non-root path merges cleanly
          pmx: { url: 'https://lfshare.sharepoint.com/sites/FNAMPLitePlatform', hosts: [] },
        },
      },
      {
        email: 'evita@co.test',
        websites: {
          ispnl: { url: 'https://promocean1.isp-online.net/procurement/isp_invoice.nsf', hosts: [] },
          ispfr: { url: 'https://promocean1.isp-online.net/procurement_prd4/isp_invoice.nsf/xspView.xsp', hosts: [] },
          ispsp: { url: 'https://promocean1.isp-online.net/procurement_prd3/isp_invoice.nsf', hosts: [] },
          ispde: { url: 'https://promocean1.isp-online.net/procurement_prd2/isp_invoice.nsf', hosts: [] },
        },
      },
      {
        email: 'fusion1@co.test',
        websites: {
          fusion: { url: 'https://iacbtj.fa.ocs.oraclecloud.com/fscmUI/faces/FuseWelcome?_adf.ctrl-state=abc123&_afrLoop=999&_afrWindowMode=0', hosts: [] },
          oracle: { url: 'https://iacbtj.fa.ocs.oraclecloud.com/fscmUI/redwood/human-resources/feature/launch', hosts: [] },
        },
      },
      {
        email: 'fusion2@co.test',
        websites: {
          fusion: { url: 'https://iacbtj.fa.ocs.oraclecloud.com/fscmUI/faces/FuseWelcome?_adf.ctrl-state=zzz999&_afrLoop=111&_afrMFO=0', hosts: [] },
        },
      },
      {
        email: 'd365a@co.test',
        websites: {
          d365: { url: 'https://cobaltapp-prd.operations.dynamics.com/?cmp=CPTE&mi=DefaultDashboard', hosts: [] },
          e1: { url: 'https://e1.lfapps.net/jde/E1Menu.maf?jdeowpBackButtonProtect=PROTECTED', hosts: [] },
          traverse: { url: 'https://kss.traversesystems.com/#/login', hosts: [] },
        },
      },
      {
        email: 'd365b@co.test',
        websites: {
          d365: { url: 'https://cobaltapp-prd.operations.dynamics.com/?cmp=SOKL&mi=DefaultDashboard', hosts: [] },
          e1: { url: 'https://e1.lfapps.net/jde/E1Menu.maf', hosts: [] },
          traverse1: { url: 'https://kss.traversesystems.com/#/home', hosts: [] },
        },
      },
    ],
    series: [
      { id: 's-ids', workspace: 'w1', owner: 'jay@co.test', webHandles: ['idsmedsharepoint'] },
      { id: 's-pmx1', workspace: 'w1', owner: 'liz@co.test', webHandles: ['pmx'] },
      { id: 's-pmx2', workspace: 'w1', owner: 'vicky@co.test', webHandles: ['pmx'] },
      { id: 's-f1', workspace: 'w1', owner: 'fusion1@co.test', webHandles: ['fusion'] },
      { id: 's-f2', workspace: 'w1', owner: 'fusion2@co.test', webHandles: ['fusion'] },
      { id: 's-d1', workspace: 'w1', owner: 'd365a@co.test', webHandles: ['d365', 'e1', 'traverse'] },
      { id: 's-d2', workspace: 'w1', owner: 'd365b@co.test', webHandles: ['d365', 'e1', 'traverse1'] },
    ],
    grants: [
      { id: 'g1', workspace: 'w1', person: 'jay@co.test', site: 'idsmedsharepoint', state: 'approved' },
      { id: 'g2', workspace: 'w1', person: 'liz@co.test', site: 'pmx', state: 'approved' },
      { id: 'g3', workspace: 'w1', person: 'vicky@co.test', site: 'pmx', state: 'approved' },
      { id: 'g4', workspace: 'w1', person: 'fusion1@co.test', site: 'fusion', state: 'approved' },
      { id: 'g5', workspace: 'w1', person: 'fusion2@co.test', site: 'fusion', state: 'approved' },
      { id: 'g6', workspace: 'w1', person: 'd365a@co.test', site: 'd365', state: 'approved' },
      { id: 'g7', workspace: 'w1', person: 'd365b@co.test', site: 'd365', state: 'approved' },
      { id: 'g8', workspace: 'w1', person: 'd365a@co.test', site: 'e1', state: 'approved' },
      { id: 'g9', workspace: 'w1', person: 'd365b@co.test', site: 'e1', state: 'approved' },
      { id: 'g10', workspace: 'w1', person: 'd365a@co.test', site: 'traverse', state: 'approved' },
      { id: 'g11', workspace: 'w1', person: 'd365b@co.test', site: 'traverse1', state: 'approved' },
    ],
  });

  try {
    const plan = planWebsiteMigration(root);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.seriesVerification.activeSeriesPathnameChanges, 0);
    assert.equal(plan.stats.activeSeriesPathnameChanges, 0);

    // lfshare.sharepoint.com: pmx NEVER redirects to IDSMED516; trailing slash merges cleanly
    assert.equal(plan.catalogSites.idsmedsharepoint?.url, 'https://lfshare.sharepoint.com/:f:/r/sites/IDSMED516/Shared%20Documents/General');
    assert.ok(plan.catalogSites.pmx?.url.startsWith('https://lfshare.sharepoint.com/sites/FNAMPLitePlatform'));
    assert.equal(plan.catalogSites.bol?.url, 'https://lfshare.sharepoint.com/:l:/r/sites/LFUM-RPAforBOL/Lists/BOL');

    // promocean1.isp-online.net: all 4 regional DBs keep their distinct slugs & paths
    assert.equal(plan.catalogSites.ispnl?.url, 'https://promocean1.isp-online.net/procurement/isp_invoice.nsf');
    assert.equal(plan.catalogSites.ispfr?.url, 'https://promocean1.isp-online.net/procurement_prd4/isp_invoice.nsf/xspView.xsp');
    assert.equal(plan.catalogSites.ispsp?.url, 'https://promocean1.isp-online.net/procurement_prd3/isp_invoice.nsf');
    assert.equal(plan.catalogSites.ispde?.url, 'https://promocean1.isp-online.net/procurement_prd2/isp_invoice.nsf');

    // Oracle Fusion: transient _adf.* / _afr* stripped and both users merged cleanly; redwood oracle stays separate
    assert.equal(plan.catalogSites.fusion?.url, 'https://iacbtj.fa.ocs.oraclecloud.com/fscmUI/faces/FuseWelcome');
    assert.equal(plan.catalogSites.oracle?.url, 'https://iacbtj.fa.ocs.oraclecloud.com/fscmUI/redwood/human-resources/feature/launch');

    // E1: transient jdeowpBackButtonProtect stripped and merged into single e1 site
    assert.equal(plan.catalogSites.e1?.url, 'https://e1.lfapps.net/jde/E1Menu.maf');
    assert.ok(plan.urlChanges.some(c => c.catalogId === 'e1' && c.strippedTransientParams.includes('jdeowpBackButtonProtect')));

    // Non-transient query params (cmp=CPTE vs cmp=SOKL) stay split so neither active series changes landing URL
    const d365Urls = Object.values(plan.catalogSites)
      .filter(s => s.url.includes('cobaltapp-prd.operations.dynamics.com'))
      .map(s => s.url)
      .sort();
    assert.deepEqual(d365Urls, [
      'https://cobaltapp-prd.operations.dynamics.com/?cmp=CPTE&mi=DefaultDashboard',
      'https://cobaltapp-prd.operations.dynamics.com/?cmp=SOKL&mi=DefaultDashboard',
    ]);

    // Distinct SPA hash routes stay split
    assert.equal(plan.catalogSites.traverse?.url, 'https://kss.traversesystems.com/#/login');
    assert.equal(plan.catalogSites.traverse1?.url, 'https://kss.traversesystems.com/#/home');
  } finally {
    cleanup();
  }
});

test('S3-02: strips sensitive query/hash params without logging values, archives 0-series logout URLs, and blocks active-series invalid URLs', () => {
  const SECRET_STATE = 'TOP_SECRET_OAUTH_STATE_99887766';
  const SECRET_XSDATA = 'TOP_SECRET_XSDATA_BLOB_11223344';
  const SECRET_RUUID = 'TOP_SECRET_HASH_RUUID_55667788';
  const SECRET_ACTIVE = 'ACTIVE_SERIES_SECRET_TOKEN_424242';

  // Part A: 0-series sensitive params & logout URL sanitize cleanly
  const cleanFix = buildFixture({
    users: [
      {
        email: 'u1@co.test',
        websites: {
          flexport: { url: `https://login.flexport.com/u/login/identifier?state=${SECRET_STATE}`, hosts: [] },
          hatch: { url: `https://janieandjack-my.sharepoint.com/shared?listurl=https%3A%2F%2Fexample.test&xsdata=${SECRET_XSDATA}&sdata=abc&ovuser=u1@co.test`, hosts: [] },
          vat: { url: `https://tpass.shanghai.chinatax.gov.cn:8443/#/login?response_type=code&state=${SECRET_STATE}&ruuid=${SECRET_RUUID}`, hosts: [] },
          deutschebank: { url: 'https://login.isso.db.com/websso/sso_Logout.sso?logoutHost=login.isso.db.com&continueLink=https%3A%2F%2Fdb.com', hosts: [] },
        },
      },
    ],
  });

  try {
    const plan = planWebsiteMigration(cleanFix.root);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.catalogSites.flexport.url, 'https://login.flexport.com/u/login/identifier');
    assert.equal(plan.catalogSites.hatch.url, 'https://janieandjack-my.sharepoint.com/shared?listurl=https%3A%2F%2Fexample.test');
    assert.equal(plan.catalogSites.vat.url, 'https://tpass.shanghai.chinatax.gov.cn:8443/#/login?response_type=code');
    assert.equal(plan.catalogSites.deutschebank.url, 'https://login.isso.db.com/');
    assert.equal(plan.catalogSites.deutschebank.status, 'archived');

    // Every published catalog URL passes POST /websites validation
    for (const [slug, site] of Object.entries(plan.catalogSites)) {
      assert.deepEqual(validateCatalogUrl(site.url), [], `${slug} final URL must be valid`);
    }

    // Param NAMES recorded, secret VALUES NEVER present in plan JSON or formatted dry-run text!
    const serialized = JSON.stringify(plan) + '\n' + formatMigrationPlan(plan);
    assert.ok(!serialized.includes(SECRET_STATE), 'must never leak state value');
    assert.ok(!serialized.includes(SECRET_XSDATA), 'must never leak xsdata value');
    assert.ok(!serialized.includes(SECRET_RUUID), 'must never leak ruuid value');
    assert.ok(plan.sanitizedUrls.some(s => s.catalogId === 'flexport' && s.strippedSensitiveParams.includes('state')));
    assert.ok(plan.sanitizedUrls.some(s => s.catalogId === 'hatch' && s.strippedSensitiveParams.includes('xsdata') && s.strippedSensitiveParams.includes('sdata') && s.strippedSensitiveParams.includes('ovuser')));
    assert.ok(plan.sanitizedUrls.some(s => s.catalogId === 'deutschebank' && s.archivedLogout));
  } finally {
    cleanFix.cleanup();
  }

  // Part B: Active series with sensitive param OR logout URL MUST produce fatal plan.errors and block --apply
  const badActive = buildFixture({
    users: [
      {
        email: 'u2@co.test',
        websites: {
          toksite: { url: `https://portal.example.test/app?token=${SECRET_ACTIVE}`, hosts: [] },
          logoutsite: { url: 'https://bank.example.test/websso/sso_Logout.sso', hosts: [] },
        },
      },
    ],
    series: [
      { id: 's-tok', workspace: 'w1', owner: 'u2@co.test', webHandles: ['toksite'] },
      { id: 's-out', workspace: 'w1', owner: 'u2@co.test', webHandles: ['logoutsite'] },
    ],
    grants: [
      { id: 'g1', workspace: 'w1', person: 'u2@co.test', site: 'toksite', state: 'approved' },
      { id: 'g2', workspace: 'w1', person: 'u2@co.test', site: 'logoutsite', state: 'approved' },
    ],
  });

  try {
    const plan = planWebsiteMigration(badActive.root);
    assert.ok(plan.errors.length >= 2, 'active-series sensitive URL and logout URL must be fatal errors');
    const serialized = JSON.stringify(plan) + '\n' + formatMigrationPlan(plan);
    assert.ok(!serialized.includes(SECRET_ACTIVE), 'active-series error must never leak token value');
    assert.throws(() => applyWebsiteMigration(plan), /validation error/);
    assert.equal(existsSync(join(badActive.root, '.rf', 'websites.json')), false);
  } finally {
    badActive.cleanup();
  }
});

test('S3-10 & S2-09: splits header conflicts (incl. absent vs required), keeps valid custom headers, drops typos, and stamps legacyHeader', () => {
  assert.equal(isLikelyHttpHeader('x-bot-token'), true);
  assert.equal(isLikelyHttpHeader('ocp-apim-subscription-key'), true);
  assert.equal(isLikelyHttpHeader('Authorization'), true);
  assert.equal(isLikelyHttpHeader('Homepage'), false);
  assert.equal(isLikelyHttpHeader('e1system'), false);
  assert.equal(isLikelyHttpHeader('air8portal'), false);
  assert.equal(isLikelyHttpHeader('MTDstatement'), false);

  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'jim@co.test',
        websites: {
          walmart: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'x-bot-token' },
        },
      },
      {
        email: 'purple@co.test',
        websites: {
          walmart: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'x-bot-token' },
          walmart1: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'X-Bot-Token' },
        },
        headerSeals: ['walmart', 'walmart1'],
      },
      {
        email: 'maymo@co.test',
        websites: {
          // Headerless Retail Link must NOT merge into header-requiring walmart!
          retaillink: { url: 'https://retaillink.login.wal-mart.com/?resumePath=%2Fhome', hosts: [] },
        },
        // Simulate an orphaned legacy header seal with no header name -> must stamp legacyHeader: '' (fail closed)
        headerSeals: ['retaillink'],
      },
      {
        email: 'custom@co.test',
        websites: {
          // Different valid custom header must also split
          altwalmart: { url: 'https://retaillink.login.wal-mart.com/', hosts: [], header: 'Ocp-Apim-Subscription-Key' },
          // Dropped typo WITH a legacy header seal -> must still stamp legacyHeader: 'homepage'
          efocus: { url: 'https://efocus.ohl.com/', hosts: [], header: 'Homepage' },
          // Plain headerless site without header seal -> no legacyHeader stamped
          plain: { url: 'https://plain.example.test/', hosts: [] },
        },
        headerSeals: ['altwalmart', 'efocus'],
      },
    ],
    series: [
      { id: 's-wm', workspace: 'w1', owner: 'purple@co.test', webHandles: ['walmart1'] },
    ],
    grants: [
      { id: 'g-wm', workspace: 'w1', person: 'purple@co.test', site: 'walmart1', state: 'approved' },
    ],
  });

  try {
    const plan = planWebsiteMigration(root);
    assert.deepEqual(plan.errors, []);

    // Retail Link split into 3 catalog sites: walmart (x-bot-token), retaillink (none), altwalmart (ocp-apim-subscription-key)
    assert.equal(plan.catalogSites.walmart.header, 'x-bot-token');
    assert.equal(plan.catalogSites.retaillink.header, undefined);
    assert.equal(plan.catalogSites.altwalmart.header, 'ocp-apim-subscription-key');
    assert.equal(plan.catalogSites.efocus.header, undefined);
    assert.equal(plan.flaggedHeaders.find(h => h.header === 'Homepage')?.kept, false);
    assert.equal(plan.flaggedHeaders.find(h => h.header === 'Ocp-Apim-Subscription-Key')?.kept, true);
    assert.ok(plan.warnings.some(w => w.includes('Header conflict split') && w.includes('retaillink.login.wal-mart.com')));

    // Multi-account preserved for purple@co.test on walmart
    assert.deepEqual(plan.multiAccountUsers, [{ email: 'purple@co.test', catalogId: 'walmart', handles: ['walmart', 'walmart1'] }]);

    applyWebsiteMigration(plan);

    const purpleLogins = JSON.parse(readFileSync(join(root, '.rf', 'people', hashEmail('purple@co.test'), 'logins.json'), 'utf8'));
    assert.equal(purpleLogins.find((l: any) => l.id === 'web:walmart').site, 'walmart');
    assert.equal(purpleLogins.find((l: any) => l.id === 'web:walmart').legacyHeader, 'x-bot-token');
    assert.equal(purpleLogins.find((l: any) => l.id === 'web:walmart1').legacyHeader, 'x-bot-token');

    const maymoLogins = JSON.parse(readFileSync(join(root, '.rf', 'people', hashEmail('maymo@co.test'), 'logins.json'), 'utf8'));
    assert.equal(maymoLogins.find((l: any) => l.id === 'web:retaillink').site, 'retaillink');
    assert.equal(maymoLogins.find((l: any) => l.id === 'web:retaillink').legacyHeader, '');

    const customLogins = JSON.parse(readFileSync(join(root, '.rf', 'people', hashEmail('custom@co.test'), 'logins.json'), 'utf8'));
    assert.equal(customLogins.find((l: any) => l.id === 'web:altwalmart').legacyHeader, 'ocp-apim-subscription-key');
    assert.equal(customLogins.find((l: any) => l.id === 'web:efocus').legacyHeader, 'homepage');
    assert.equal('legacyHeader' in customLogins.find((l: any) => l.id === 'web:plain'), false);
  } finally {
    cleanup();
  }
});

test('S3-11: auto-substitutes host packs ONLY at 100% effective coverage and reports partial matches in suggestedPacks without widening', () => {
  const { root, cleanup } = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: {
          // Only 2 of 9 entra-sso hosts -> MUST NOT auto-substitute entra-sso!
          partial: {
            url: 'https://partial.example.test/',
            hosts: ['login.microsoftonline.com', 'aadcdn.msftauth.net', 'api.partial.test'],
          },
          // 100% of google-fonts (2/2) + 100% of oracle-sso (1/1) + 100% of entra-sso (9/9) -> MUST auto-substitute!
          full: {
            url: 'https://full.example.test/',
            hosts: [
              ...DEFAULT_HOST_PACKS['google-fonts'].hosts,
              ...DEFAULT_HOST_PACKS['oracle-sso'].hosts,
              ...DEFAULT_HOST_PACKS['entra-sso'].hosts,
              'api.full.test',
            ],
          },
        },
      },
    ],
  });

  try {
    const plan = planWebsiteMigration(root);
    assert.deepEqual(plan.errors, []);

    // Partial match: no pack added, exact legacy hosts preserved, suggestedPacks lists the 7 missing hosts explicitly
    assert.equal(plan.catalogSites.partial.packs, undefined);
    assert.deepEqual(plan.catalogSites.partial.hosts, ['aadcdn.msftauth.net', 'api.partial.test', 'login.microsoftonline.com']);
    assert.deepEqual(
      effectiveSiteHosts(plan.catalogSites.partial, DEFAULT_HOST_PACKS).sort(),
      ['aadcdn.msftauth.net', 'api.partial.test', 'login.microsoftonline.com', 'partial.example.test'],
    );
    const suggestion = plan.suggestedPacks.find(s => s.catalogId === 'partial' && s.pack === 'entra-sso');
    assert.ok(suggestion, 'partial match recorded in suggestedPacks');
    assert.equal(suggestion.matchedHosts.length, 2);
    assert.equal(suggestion.extraHosts.length, 7);
    assert.ok(suggestion.extraHosts.includes('amcdn.msftauth.net'));

    // Full 100% match: all 3 packs substituted cleanly with ZERO host widening
    assert.deepEqual(plan.catalogSites.full.packs, ['entra-sso', 'google-fonts', 'oracle-sso']);
    assert.deepEqual(plan.catalogSites.full.hosts, ['api.full.test']);
    assert.equal(plan.suggestedPacks.filter(s => s.catalogId === 'full').length, 0);
  } finally {
    cleanup();
  }
});

test('S3-08 & S2-01/S3-03: validates active vs archived series, dependency joins, corrupt JSON rejection, and Grant.catalogSite backfill', () => {
  // 1. Healthy fixture with active + archived series and multiple grants -> passes and backfills Grant.catalogSite
  const healthy = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: { d365: { url: 'https://fcsg.operations.dynamics.com/', hosts: [] } },
      },
      {
        email: 'bob@co.test',
        websites: { d365: { url: 'https://cobalt.operations.dynamics.com/', hosts: [] } },
      },
    ],
    series: [
      { id: 's-active', workspace: 'w1', owner: 'alice@co.test', webHandles: ['d365'] },
      // Archived series with missing grant/login on bob should NOT be counted as active
      { id: 's-arch-series', workspace: 'w1', owner: 'bob@co.test', webHandles: ['d365'], archived: true },
      { id: 's-arch-ws', workspace: 'w-arch', owner: 'bob@co.test', webHandles: ['d365'], wsArchived: true },
    ],
    grants: [
      { id: 'grant-opaque-1', workspace: 'w1', person: 'alice@co.test', site: 'd365', state: 'approved' },
      { id: 'grant-opaque-2', workspace: 'w1', person: 'bob@co.test', site: 'd365', state: 'pending' },
    ],
  });

  try {
    const plan = planWebsiteMigration(healthy.root);
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.seriesVerification.activeSeriesCount, 1);
    assert.equal(plan.seriesVerification.archivedSeriesCount, 2);
    assert.equal(plan.seriesVerification.stateFilesPresent, 1);
    assert.equal(plan.seriesVerification.stateFilesMissing, 0);
    assert.equal(plan.seriesVerification.decryptionVerified, false);
    assert.equal(plan.stats.grantsBackfilled, 2);

    applyWebsiteMigration(plan);
    const grantsAfter = JSON.parse(readFileSync(join(healthy.root, '.rf', 'grants.json'), 'utf8'));
    assert.equal(grantsAfter['grant-opaque-1'].site, 'd365', 'grant.site handle preserved untouched');
    assert.equal(grantsAfter['grant-opaque-1'].catalogSite, 'd365-fcsg', 'grant.catalogSite backfilled');
    assert.equal(grantsAfter['grant-opaque-2'].site, 'd365', 'pending grant.site preserved untouched');
    assert.equal(grantsAfter['grant-opaque-2'].catalogSite, 'd365-cobalt', 'pending grant.catalogSite backfilled');
  } finally {
    healthy.cleanup();
  }

  // 2. Missing grant, missing login, missing seal -> all fatal on apply
  const missingDeps = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: { d365: { url: 'https://fcsg.operations.dynamics.com/', hosts: [] } },
        logins: [],
        seals: [],
      },
    ],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['d365'] }],
    grants: [],
  });
  try {
    const plan = planWebsiteMigration(missingDeps.root);
    assert.ok(plan.errors.some(e => e.includes('missing login row')));
    assert.ok(plan.errors.some(e => e.includes('no approved grant')));
    assert.ok(plan.errors.some(e => e.includes('missing sealed state file')));
    assert.equal(plan.seriesVerification.stateFilesMissing, 1);
    assert.throws(() => applyWebsiteMigration(plan), /validation error/);
    assert.equal(existsSync(join(missingDeps.root, '.rf', 'websites.json')), false);
  } finally {
    missingDeps.cleanup();
  }

  // 3. Corrupt JSON across websites.json, logins.json, grants.json, host-packs.json, series.json -> fatal on apply
  const corrupt = buildFixture({
    users: [{ email: 'alice@co.test', websites: { a: { url: 'https://a.example.test/', hosts: [] } } }],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['a'] }],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@co.test', site: 'a', state: 'approved' }],
  });
  try {
    writeFileSync(join(corrupt.root, '.rf', 'grants.json'), '{not-valid-json');
    writeFileSync(join(corrupt.root, '.rf', 'host-packs.json'), '["not-an-object"]');
    writeFileSync(join(corrupt.root, '.rf', 'people', hashEmail('alice@co.test'), 'logins.json'), '{"not":"an-array"}');
    writeFileSync(join(corrupt.root, 'series', 's1', 'series.json'), '{bad');
    const plan = planWebsiteMigration(corrupt.root);
    assert.ok(plan.errors.some(e => e.includes('.rf/grants.json')));
    assert.ok(plan.errors.some(e => e.includes('.rf/host-packs.json')));
    assert.ok(plan.errors.some(e => e.includes('logins.json')));
    assert.ok(plan.errors.some(e => e.includes('series/s1/series.json')));
    assert.throws(() => applyWebsiteMigration(plan), /validation error/);
  } finally {
    corrupt.cleanup();
  }
});

test('S3-09 & S3-04: crash-safe write order (grants -> logins -> packs -> catalog), interrupted retry, idempotent retry, divergent refusal, and active server.pid guard', () => {
  const { root, cleanup } = buildFixture({
    users: [
      { email: 'alice@co.test', websites: { d365: { url: 'https://fcsg.operations.dynamics.com/', hosts: [] } } },
      { email: 'bob@co.test', websites: { d365: { url: 'https://cobalt.operations.dynamics.com/', hosts: [] } } },
    ],
    series: [
      { id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['d365'] },
    ],
    grants: [
      { id: 'g1', workspace: 'w1', person: 'alice@co.test', site: 'd365', state: 'approved' },
    ],
  });

  try {
    const rf = join(root, '.rf');

    // S3-04: Live server PID blocks apply before any write!
    writeFileSync(join(rf, 'server.pid'), `${process.pid}\n`);
    const planWithPid = planWebsiteMigration(root);
    assert.ok(planWithPid.warnings.some(w => w.includes('Active server PID')));
    assert.throws(() => applyWebsiteMigration(planWithPid), /active server PID/i);
    assert.equal(existsSync(join(rf, 'websites.json')), false);
    rmSync(join(rf, 'server.pid'));

    // S3-09: Simulate crash mid-apply AFTER grants + first login, BEFORE second login, packs, and catalog
    const plan1 = planWebsiteMigration(root);
    const stepsBeforeCrash: string[] = [];
    let loginCount = 0;
    assert.throws(
      () => applyWebsiteMigration(plan1, {
        onBeforeWrite: (step) => {
          stepsBeforeCrash.push(step);
          if (step === 'logins' && ++loginCount === 2) {
            throw new Error('simulated crash mid-apply');
          }
        },
      }),
      /simulated crash mid-apply/,
    );
    assert.deepEqual(stepsBeforeCrash, ['grants', 'logins', 'logins']);
    assert.equal(existsSync(join(rf, 'websites.json')), false, 'catalog marker NOT written before crash');

    // Ordinary retry (NO --force!) completes cleanly in exact remaining order: logins -> packs -> catalog!
    const planRetry = planWebsiteMigration(root);
    assert.deepEqual(planRetry.errors, []);
    assert.equal(planRetry.grantUpdates.length, 0, 'grants already stamped on first attempt');
    assert.equal(planRetry.loginUpdates.length, 1, 'only remaining unstamped login user pending');
    const retrySteps: string[] = [];
    const retryRes = applyWebsiteMigration(planRetry, { onBeforeWrite: (step) => retrySteps.push(step) });
    assert.deepEqual(retrySteps, ['logins', 'packs', 'catalog']);
    assert.equal(retryRes.alreadyComplete, false);
    assert.equal(retryRes.catalogWritten, true);

    // Legacy websites.json untouched
    assert.equal(existsSync(join(rf, 'people', hashEmail('alice@co.test'), 'websites.json')), true);

    // Idempotent second apply on identical catalog succeeds cleanly WITHOUT --force
    const planAgain = planWebsiteMigration(root);
    const againRes = applyWebsiteMigration(planAgain);
    assert.equal(againRes.alreadyComplete, true);
    assert.equal(againRes.catalogWritten, false);

    // Divergent existing catalog (e.g. post-cutover admin edit) is REFUSED without --force!
    const existingCatalog = JSON.parse(readFileSync(join(rf, 'websites.json'), 'utf8'));
    existingCatalog.sites['d365-fcsg'].hosts.push('admin-added.example.test');
    writeFileSync(join(rf, 'websites.json'), JSON.stringify(existingCatalog, null, 1));

    const planDiv = planWebsiteMigration(root);
    assert.throws(() => applyWebsiteMigration(planDiv), /diverges from planned catalog/);
    // Still untouched!
    assert.ok(JSON.parse(readFileSync(join(rf, 'websites.json'), 'utf8')).sites['d365-fcsg'].hosts.includes('admin-added.example.test'));

    // With --force, overwrites cleanly
    const forcedRes = applyWebsiteMigration(planDiv, { force: true });
    assert.equal(forcedRes.catalogWritten, true);
    assert.deepEqual(JSON.parse(readFileSync(join(rf, 'websites.json'), 'utf8')).sites['d365-fcsg'].hosts, []);
  } finally {
    cleanup();
  }
});

test('S3-09 fresh run exact write order: grants -> logins -> packs -> catalog', () => {
  const { root, cleanup } = buildFixture({
    users: [{ email: 'alice@co.test', websites: { e1: { url: 'https://e1.example.test/', hosts: [] } } }],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['e1'] }],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@co.test', site: 'e1', state: 'approved' }],
  });
  try {
    const plan = planWebsiteMigration(root);
    const order: string[] = [];
    applyWebsiteMigration(plan, { onBeforeWrite: (step) => order.push(step) });
    assert.deepEqual(order, ['grants', 'logins', 'packs', 'catalog']);
  } finally {
    cleanup();
  }
});

test('S3-17: closed CLI flag parser rejects --dry-run --apply, unknown flags, and bad positional args before touching DATA_ROOT', () => {
  assert.deepEqual(parseMigrationCliArgs(['/data']), { kind: 'run', dataRoot: '/data', mode: 'dry-run', force: false });
  assert.deepEqual(parseMigrationCliArgs(['/data', '--dry-run']), { kind: 'run', dataRoot: '/data', mode: 'dry-run', force: false });
  assert.deepEqual(parseMigrationCliArgs(['--apply', '/data']), { kind: 'run', dataRoot: '/data', mode: 'apply', force: false });
  assert.deepEqual(parseMigrationCliArgs(['/data', '--apply', '--force']), { kind: 'run', dataRoot: '/data', mode: 'apply', force: true });
  assert.deepEqual(parseMigrationCliArgs(['-h']), { kind: 'help' });
  assert.deepEqual(parseMigrationCliArgs(['--help']), { kind: 'help' });

  assert.equal(parseMigrationCliArgs(['/data', '--dry-run', '--apply']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--unknown']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--json']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '-x']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--force']).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data', '--dry-run', '--force']).kind, 'error');
  assert.equal(parseMigrationCliArgs([]).kind, 'error');
  assert.equal(parseMigrationCliArgs(['/data1', '/data2']).kind, 'error');

  // Subprocess CLI verification: --dry-run --apply exits 2 and NEVER writes to DATA_ROOT!
  const { root, cleanup } = buildFixture({
    users: [{ email: 'alice@co.test', websites: { e1: { url: 'https://e1.example.test/', hosts: [] } } }],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['e1'] }],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@co.test', site: 'e1', state: 'approved' }],
  });

  try {
    for (const badArgs of [
      [root, '--dry-run', '--apply'],
      [root, '--bogus'],
      [root, '--apply', '--extra-arg'],
      [],
    ]) {
      let exitCode: number | undefined;
      try {
        execFileSync(process.execPath, [SCRIPT_PATH, ...badArgs], { stdio: 'pipe' });
      } catch (e: any) {
        exitCode = e.status;
      }
      assert.equal(exitCode, 2, `CLI args ${JSON.stringify(badArgs)} must exit 2`);
      assert.equal(existsSync(join(root, '.rf', 'websites.json')), false, 'must not write on rejected CLI args');
    }

    // Valid --dry-run exits 0 and writes nothing
    const dryOut = execFileSync(process.execPath, [SCRIPT_PATH, root, '--dry-run'], { encoding: 'utf8' });
    assert.ok(dryOut.includes('DRY RUN'));
    assert.equal(existsSync(join(root, '.rf', 'websites.json')), false);

    // Valid --apply exits 0 and writes catalog
    const applyOut = execFileSync(process.execPath, [SCRIPT_PATH, root, '--apply'], { encoding: 'utf8' });
    assert.ok(applyOut.includes('APPLIED cleanly'));
    assert.equal(existsSync(join(root, '.rf', 'websites.json')), true);
  } finally {
    cleanup();
  }
});

test('S3-08 & S3-09 edge cases: unmatched login & live unbound grant are fatal (CLI exits 1, 0 writes), historical unbound grant warns only, and no legacy .tmp files created', () => {
  // Historical revoked grant without legacy site -> warning only, succeeds
  const histFix = buildFixture({
    users: [{ email: 'alice@co.test', websites: { e1: { url: 'https://e1.example.test/', hosts: [] } } }],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['e1'] }],
    grants: [
      { id: 'g-live', workspace: 'w1', person: 'alice@co.test', site: 'e1', state: 'approved' },
      { id: 'g-old', workspace: 'w1', person: 'alice@co.test', site: 'deleted-site', state: 'revoked' },
    ],
  });
  try {
    const plan = planWebsiteMigration(histFix.root);
    assert.deepEqual(plan.errors, []);
    assert.ok(plan.warnings.some(w => w.includes('g-old')));
    applyWebsiteMigration(plan);
    const grantsAfter = JSON.parse(readFileSync(join(histFix.root, '.rf', 'grants.json'), 'utf8'));
    assert.equal(grantsAfter['g-live'].catalogSite, 'e1');
    assert.equal('catalogSite' in grantsAfter['g-old'], false);
    assert.equal(existsSync(join(histFix.root, '.rf', 'websites.json.tmp')), false);
    assert.equal(existsSync(join(histFix.root, '.rf', 'grants.json.tmp')), false);
  } finally {
    histFix.cleanup();
  }

  // Unmatched web login + live unbound grant -> fatal, CLI --apply exits 1 and writes nothing
  const badFix = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: { e1: { url: 'https://e1.example.test/', hosts: [] } },
        logins: [
          { id: 'web:e1', kind: 'website', name: 'e1', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:e1', name: 'e1' }] },
          { id: 'web:orphan', kind: 'website', name: 'orphan', since: '2026-01-01T00:00:00Z', offers: [{ id: 'web:orphan', name: 'orphan' }] },
        ],
      },
    ],
    grants: [
      { id: 'g-live-bad', workspace: 'w1', person: 'alice@co.test', site: 'orphan', state: 'approved' },
    ],
  });
  try {
    const plan = planWebsiteMigration(badFix.root);
    assert.ok(plan.errors.some(e => e.includes('web:orphan')));
    assert.ok(plan.errors.some(e => e.includes('g-live-bad')));
    let exitCode: number | undefined;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, badFix.root, '--apply'], { stdio: 'pipe' });
    } catch (e: any) {
      exitCode = e.status;
    }
    assert.equal(exitCode, 1);
    assert.equal(existsSync(join(badFix.root, '.rf', 'websites.json')), false);
  } finally {
    badFix.cleanup();
  }
});

test('S3 R2-01/06/07/10/11/13/14: conflicting bindings refuse retry, 64-char collisions terminate, strict tree/owner/offers/workspace checks, malformed catalog refusal, rejected URL redaction, Token header kept, writeback/keepalive grouping', () => {
  // 1. R2-11: Token kept while all 6 reviewed prod typos are dropped
  assert.equal(isLikelyHttpHeader('Token'), true);
  assert.equal(isLikelyHttpHeader('Authorization'), true);
  for (const typo of ['e1system', 'air8portal', 'Homepage', 'focusdaraextract', 'MTDstatement', 'PowerBI']) {
    assert.equal(isLikelyHttpHeader(typo), false, `known typo ${typo} must be dropped`);
  }

  // 2. R2-01 & R2-07: Conflicting existing login.site / grant.catalogSite fails planning; malformed catalog refuses apply
  const retryFix = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: {
          acct: { url: 'https://alpha.example.test/', hosts: [] },
          beta: { url: 'https://beta.example.test/', hosts: [] },
        },
      },
    ],
    series: [{ id: 's1', workspace: 'w1', owner: 'alice@co.test', webHandles: ['acct'] }],
    grants: [{ id: 'g1', workspace: 'w1', person: 'alice@co.test', site: 'acct', state: 'approved' }],
  });
  try {
    const p1 = planWebsiteMigration(retryFix.root);
    assert.deepEqual(p1.errors, []);
    applyWebsiteMigration(p1);

    // Post-cutover: Alice rebinds acct + g1 from 'acct' (alpha) to 'beta' while catalog stays identical!
    const lf = join(retryFix.root, '.rf', 'people', hashEmail('alice@co.test'), 'logins.json');
    const gf = join(retryFix.root, '.rf', 'grants.json');
    const loginRows = JSON.parse(readFileSync(lf, 'utf8'));
    loginRows.find((l: any) => l.id === 'web:acct').site = 'beta';
    writeFileSync(lf, JSON.stringify(loginRows, null, 1));
    const grantMap = JSON.parse(readFileSync(gf, 'utf8'));
    grantMap.g1.catalogSite = 'beta';
    writeFileSync(gf, JSON.stringify(grantMap, null, 1));

    const pConflict = planWebsiteMigration(retryFix.root);
    assert.ok(pConflict.errors.some(e => e.includes('web:acct') && e.includes('conflicting')), 'R2-01 login conflict is fatal');
    assert.ok(pConflict.errors.some(e => e.includes('grant "g1"') && e.includes('conflicting')), 'R2-01 grant conflict is fatal');
    assert.throws(() => applyWebsiteMigration(pConflict), /validation error/);
    // Neither logins.json nor grants.json was overwritten!
    assert.equal(JSON.parse(readFileSync(lf, 'utf8')).find((l: any) => l.id === 'web:acct').site, 'beta');
    assert.equal(JSON.parse(readFileSync(gf, 'utf8')).g1.catalogSite, 'beta');

    // Restore bindings, then corrupt websites.json by deleting `status` -> R2-07 refuses instead of alreadyComplete: true!
    loginRows.find((l: any) => l.id === 'web:acct').site = 'acct';
    writeFileSync(lf, JSON.stringify(loginRows, null, 1));
    grantMap.g1.catalogSite = 'acct';
    writeFileSync(gf, JSON.stringify(grantMap, null, 1));

    const wf = join(retryFix.root, '.rf', 'websites.json');
    const cat = JSON.parse(readFileSync(wf, 'utf8'));
    delete cat.sites.acct.status;
    writeFileSync(wf, JSON.stringify(cat, null, 1));
    const pMalformedCat = planWebsiteMigration(retryFix.root);
    assert.deepEqual(pMalformedCat.errors, []);
    assert.throws(() => applyWebsiteMigration(pMalformedCat), /diverges from planned catalog/, 'R2-07 missing status must NOT match as alreadyComplete');
  } finally {
    retryFix.cleanup();
  }

  // 3. R2-14: 64-char colliding handles terminate cleanly with <=64-char unique slugs
  const h64 = 'a'.repeat(64);
  const slugFix = buildFixture({
    users: [
      { email: 'u1@co.test', websites: { [h64]: { url: 'https://one.example.test/p1', hosts: [] } } },
      { email: 'u2@co.test', websites: { [h64]: { url: 'https://one.example.test/p2', hosts: [] } } },
      { email: 'u3@co.test', websites: { [h64]: { url: 'https://two.example.test/p1', hosts: [] } } },
    ],
  });
  try {
    const plan = planWebsiteMigration(slugFix.root);
    assert.deepEqual(plan.errors, []);
    const slugs = Object.keys(plan.catalogSites);
    assert.equal(slugs.length, 3, 'all 3 colliding 64-char sites receive distinct slugs');
    for (const s of slugs) assert.ok(s.length <= 64, `slug length ${s.length} <= 64`);
  } finally {
    slugFix.cleanup();
  }

  // 4. R2-06: incomplete tree envelope, missing owner in users.json, missing offers, and no any-workspace fallback
  const r206Fix = buildFixture({
    users: [
      {
        email: 'alice@co.test',
        websites: { portal: { url: 'https://portal.example.test/', hosts: [] } },
        logins: [{ id: 'web:portal', kind: 'website', name: 'portal', since: '2026-01-01T00:00:00Z' }],
      },
    ],
    series: [
      { id: 's-ok-user', workspace: 'w1', owner: 'alice@co.test', webHandles: ['portal'] },
      { id: 's-missing-owner', workspace: 'w1', owner: 'ghost@co.test', webHandles: ['portal'] },
    ],
    grants: [
      { id: 'g-other-ws', workspace: 'w-other', person: 'alice@co.test', site: 'portal', state: 'approved' },
    ],
  });
  try {
    const tf = join(r206Fix.root, '.rf', 'tree.json');
    const treeRaw = JSON.parse(readFileSync(tf, 'utf8'));
    treeRaw.state = 'incomplete';
    writeFileSync(tf, JSON.stringify(treeRaw, null, 1));
    const plan = planWebsiteMigration(r206Fix.root);
    assert.ok(plan.errors.some(e => e.includes('.rf/tree.json')), 'incomplete tree.json envelope rejected');
    assert.ok(plan.errors.some(e => e.includes('ghost@co.test') && e.includes('users.json')), 'missing owner in users.json rejected');
    assert.ok(plan.errors.some(e => e.includes('offers')), 'missing login.offers rejected');
    assert.ok(plan.errors.some(e => e.includes('no approved grant')), 'other-workspace grant does not satisfy exact workspace match');
  } finally {
    r206Fix.cleanup();
  }

  // 5. R2-10: rejected/malformed URLs never leak secret values in formatMigrationPlan()
  const SECRET_NON_HTTPS = 'SECRET_OVUSER_MARKER_9911';
  const SECRET_MATRIX = 'SECRET_JSESSIONID_MARKER_8822';
  const r210Fix = buildFixture({
    users: [
      {
        email: 'u@co.test',
        websites: {
          badhttp: { url: `http://insecure.example.test/?ovuser=${SECRET_NON_HTTPS}`, hosts: [] },
          badmat: { url: `https://portal.example.test/app;jsessionid=${SECRET_MATRIX}?_adf.ctrl-state=abc`, hosts: [] },
        },
      },
    ],
  });
  try {
    const plan = planWebsiteMigration(r210Fix.root);
    assert.ok(plan.errors.length >= 2);
    const formatted = formatMigrationPlan(plan);
    assert.ok(!formatted.includes(SECRET_NON_HTTPS), 'malformed non-https URL secret never printed');
    assert.ok(!formatted.includes(SECRET_MATRIX), 'rejected matrix-param URL secret never printed');
  } finally {
    r210Fix.cleanup();
  }

  // 6. R2-13 & R2-11: writeback/keepalive/every conflicts stay separate; Token header preserved
  const r213Fix = buildFixture({
    users: [
      {
        email: 'u1@co.test',
        websites: {
          app: { url: 'https://app.example.test/', hosts: [], writeback: false, header: 'Token', keepalive: '/ping', every: 5 },
        },
      },
      {
        email: 'u2@co.test',
        websites: {
          app: { url: 'https://app.example.test/', hosts: [], writeback: true, header: 'Token', keepalive: '/status', every: 10 },
        },
      },
    ],
  });
  try {
    const plan = planWebsiteMigration(r213Fix.root);
    assert.deepEqual(plan.errors, []);
    const entries = Object.values(plan.catalogSites);
    assert.equal(entries.length, 2, 'conflicting writeback/keepalive/every stay split into 2 catalog sites');
    assert.ok(entries.some(e => e.writeback === false && e.keepalive === '/ping' && e.every === 5 && e.header === 'token'));
    assert.ok(entries.some(e => e.writeback === true && e.keepalive === '/status' && e.every === 10 && e.header === 'token'));
  } finally {
    r213Fix.cleanup();
  }
});
