import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as openrouter from '../src/connections/openrouter.ts';

test('openrouter.estimate strips inline base64 data:image payloads before fallback input-token estimation', () => {
  // ~4 MB base64 PNG string (~1M phantom tokens = ~$4+ per image if divided raw by 4)
  const hugeB64 = 'A'.repeat(4 * 1024 * 1024);
  const chatReq = {
    model: 'anthropic/claude-opus-5.5',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Extract the total from this invoice.' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${hugeB64}` } },
          { type: 'input_image', image_url: `DATA:IMAGE/JPEG;BASE64,${hugeB64}` },
        ],
      },
    ],
  };
  const anthropicReq = {
    model: 'anthropic/claude-opus-5.5',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check screenshot.' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: hugeB64 } },
        ],
      },
    ],
  };
  const textOnlyReq = {
    model: 'anthropic/claude-opus-5.5',
    messages: [{ role: 'user', content: 'Extract the total from this invoice.' }],
  };

  const chatTokens = openrouter.estimateFallbackInputTokens(chatReq);
  const anthTokens = openrouter.estimateFallbackInputTokens(anthropicReq);
  const textTokens = openrouter.estimateFallbackInputTokens(textOnlyReq);

  assert.ok(chatTokens < 5_000, `2 stripped images should estimate ~2k tokens, got ${chatTokens}`);
  assert.ok(anthTokens < 3_000, `1 stripped anthropic base64 image should estimate ~1k tokens, got ${anthTokens}`);
  assert.ok(textTokens > 10 && textTokens < 100, `plain text fallback preserved (${textTokens})`);

  // Ensure spaces/prose after an inline data:image URI are preserved, not swallowed by base64 stripping.
  const proseAfterImg = {
    model: 'anthropic/claude-opus-5.5',
    messages: [{ role: 'user', content: `img data:image/png;base64,${hugeB64} ` + 'word '.repeat(2000) }],
  };
  const proseTokens = openrouter.estimateFallbackInputTokens(proseAfterImg);
  assert.ok(proseTokens > 3_000 && proseTokens < 5_000, `prose after data URI preserved (~1k img + ~2.5k prose), got ${proseTokens}`);

  // Interrupted stream (no usage events, 0 output bytes): cost must be cents, never ~$8-$50 phantom cost.
  const cost = openrouter.estimate('/api/v1/chat/completions', chatReq, [], 0);
  assert.ok(cost > 0 && cost < 0.05, `interrupted 2-image stream should estimate <$0.05, got $${cost}`);
  const anthCost = openrouter.estimate('/api/v1/messages', anthropicReq, [], 0);
  assert.ok(anthCost > 0 && anthCost < 0.02, `interrupted anthropic image stream should estimate <$0.02, got $${anthCost}`);
});

test('openrouter.telemetry extracts {in, cacheR, cacheW, out, reason} across Chat, Anthropic, Responses, and cut streams', () => {
  // 1. OpenAI Chat Completions format (prompt_tokens includes cached + cache_write)
  assert.deepEqual(
    openrouter.telemetry([
      {
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 450,
          prompt_tokens_details: { cached_tokens: 7_500, cache_write_tokens: 2_000 },
        },
        choices: [{ finish_reason: 'tool_calls' }],
      },
    ]),
    { in: 500, cacheR: 7_500, cacheW: 2_000, out: 450, reason: 'tool_calls' },
  );

  // 2. Anthropic Messages format (input_tokens already excludes cache_read / cache_creation)
  assert.deepEqual(
    openrouter.telemetry([
      {
        message: { usage: { input_tokens: 120, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 800 } },
      },
      {
        usage: { output_tokens: 310 },
        delta: { stop_reason: 'end_turn' },
      },
    ]),
    { in: 120, cacheR: 9_000, cacheW: 800, out: 310, reason: 'end_turn' },
  );

  // 3. Responses API format with incomplete reason
  assert.deepEqual(
    openrouter.telemetry([
      {
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { input_tokens: 2_000, output_tokens: 1_024, input_tokens_details: { cached_tokens: 1_500 } },
        },
      },
    ]),
    { in: 500, cacheR: 1_500, cacheW: 0, out: 1_024, reason: 'max_output_tokens' },
  );

  // 4. Cut stream with zero usage events logs reason='cut' and omits fake token zeros
  assert.deepEqual(openrouter.telemetry([], true), { reason: 'cut' });
  assert.deepEqual(openrouter.telemetry([], false), {});
});

test('waker persists queuedMs and queuedWhy on op:"run" across debounce, RF_MAX_RUNS contention, and same-series contention', () => {
  const root = mkdtempSync(join(tmpdir(), 'rf-queued-telemetry-'));
  try {
    execFileSync(
      process.execPath,
      [
        '--experimental-test-module-mocks',
        '--input-type=module',
        '-e',
        `
        import assert from 'node:assert/strict';
        import { mock } from 'node:test';
        import { mkdirSync } from 'node:fs';
        import * as runner from './src/runner.ts';
        import * as entra from './src/entra.ts';
        import { initSystem, saveTree, writeJson } from './src/system.ts';
        import { ownSeries } from './test/owner-fixture.ts';
        import { createInstance, openStore } from './src/store.ts';

        const root = ${JSON.stringify(root)}, alice = 'alice@demo.test';
        const nap = ms => new Promise(ok => setTimeout(ok, ms));
        initSystem(root);
        openStore(root);
        const series = ['s1', 's2'];
        saveTree({ workspaces: { w: { name: 'Work', owners: [alice], members: [] } }, series: Object.fromEntries(series.map(s => [s, { name: s, workspace: 'w' }])) });
        writeJson('users.json', { [alice]: { role: 'user' } });
        for (const s of series) { mkdirSync(root + '/series/' + s, { recursive: true }); ownSeries(s, alice); }

        const turns = [];
        mock.module('./src/runner.ts', {
          namedExports: {
            ...runner,
            startRun: async () => {
              const p = Promise.withResolvers();
              turns.push(p);
              return {
                turn: async () => ({ settled: p.promise }),
                steer: async () => {},
                interrupt: async () => {},
                stop: async () => {},
              };
            },
          },
        });
        mock.module('./src/entra.ts', { namedExports: { ...entra, confirm: async () => {} } });

        const { kick, active, queued } = await import('./src/waker.ts');
        const i1a = createInstance('s1', 'Jan', alice);
        const i1b = createInstance('s1', 'Feb', alice);
        const i2 = createInstance('s2', 'Jan', alice);

        i1a.append(alice, 'comment', { text: 'Start 1a' });
        kick(i1a);
        while (!active.has('s1')) await nap(20);
        const run1a = i1a.log.find(e => e.op === 'run');
        assert.ok(typeof run1a.queuedMs === 'number' && run1a.queuedMs >= 0, 'run1a has numeric queuedMs');
        assert.equal(run1a.queuedWhy, 'starting', 'debounced uncontended run logs starting');

        // Queue i2 behind RF_MAX_RUNS=1 and i1b behind active i1a in series s1.
        i2.append(alice, 'comment', { text: 'Start 2' });
        kick(i2);
        i1b.append(alice, 'comment', { text: 'Start 1b' });
        kick(i1b);
        while (!queued(i2)?.why.includes('runs are going')) await nap(20);
        assert.ok(queued(i1b)?.why.includes('its series is running Jan'));
        await nap(80);

        // Complete i1a -> same-series next starts i1b first, then completing i1b frees slot for waiting i2.
        active.get('s1').seen = active.get('s1').sent;
        turns[0].resolve({ aborted: false });
        while (!i1b.log.some(e => e.op === 'run')) await nap(20);
        const run1b = i1b.log.find(e => e.op === 'run');
        assert.ok(typeof run1b.queuedMs === 'number' && run1b.queuedMs >= 50, 'same-series queued run1b records queuedMs');
        assert.ok(String(run1b.queuedWhy).includes('its series is running Jan'), 'run1b records same-series queuedWhy: ' + run1b.queuedWhy);

        active.get('s1').seen = active.get('s1').sent;
        turns[1].resolve({ aborted: false });
        while (!i2.log.some(e => e.op === 'run')) await nap(20);
        const run2 = i2.log.find(e => e.op === 'run');
        assert.ok(typeof run2.queuedMs === 'number' && run2.queuedMs >= 50, 'contended run2 records queuedMs wait');
        assert.ok(String(run2.queuedWhy).includes('RF_MAX_RUNS'), 'contended run2 records RF_MAX_RUNS queuedWhy: ' + run2.queuedWhy);
        process.exit(0);
      `,
      ],
      { cwd: join(import.meta.dirname, '..'), env: { ...process.env, RF_MIN_FREE_GB: '0', RF_MAX_RUNS: '1' }, timeout: 25_000, stdio: 'pipe', encoding: 'utf8' },
    );
  } catch (e) {
    assert.fail(`${(e as { stdout?: string }).stdout ?? ''}\n${(e as { stderr?: string }).stderr ?? ''}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
