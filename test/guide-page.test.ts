import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium, type Browser } from 'playwright';

// The version at the foot of the sidebar opens the deployment's user guide where admins gave one, and is plain text where they didn't.
const web = new URL('../web/', import.meta.url);
const server = createServer((req, res) => {
  const path = req.url === '/' ? 'index.html' : req.url === '/css/theme.css' ? 'css/theme-default.css' : req.url!.slice(1);
  res.setHeader('Content-Type', path.endsWith('.css') ? 'text/css' : 'text/html');
  res.end(readFileSync(new URL(path, web)));
});
let browser: Browser, origin: string;

before(async () => {
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser.close();
  await new Promise<void>(ok => server.close(() => ok()));
});

const person = 'bob@demo.test';

for (const guide of [true, false]) test(`the version ${guide ? 'opens the user guide' : 'is plain text with no user guide'}`, async () => {
  const page = await browser.newPage();
  await page.route('**/*', async r => {
    const url = new URL(r.request().url()), path = url.pathname;
    if (url.origin !== origin) return r.abort();
    if (path === '/api/events') return r.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (path === '/me') return r.fulfill({ json: { email: person, name: 'Bob', role: 'user', can: [], browsers: false, brand: {}, names: { [person]: 'Bob' }, version: 'v0.13.3', guide } });
    if (path === '/logins') return r.fulfill({ json: [] });
    if (path === '/api') return r.fulfill({ json: [] });
    if (path === '/guide') return r.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4\n%%EOF\n' });
    return r.continue();
  });
  try {
    await page.goto(origin);
    await page.waitForSelector('#sidefoot .release');
    assert.equal((await page.textContent('#sidefoot .release'))?.trim(), 'rollforward v0.13.3');
    if (!guide) {
      assert.equal(await page.locator('#sidefoot button.release').count(), 0, 'nothing to open');
      return;
    }
    const loads = page.waitForRequest(r => new URL(r.url()).pathname === '/guide');
    await page.click('#sidefoot button.release');
    await loads;
    await page.waitForSelector('#pv[open] iframe[src="/guide"]');
    assert.equal(await page.textContent('#pv .pvh b'), 'User guide');
    await page.click('#pv [data-act=unpv]');
    assert.equal(await page.locator('#pv[open]').count(), 0);
  } finally { await page.close(); }
});
