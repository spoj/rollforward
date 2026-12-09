import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcClient } from '@earendil-works/pi-coding-agent';
import { getCacheWarmingDelayMs, getPromptCacheTtlMs, isCacheWarmingReplayable } from '@earendil-works/pi-ai';
import { CACHE_EXT_PATH, piModels, piSettings, resolveCacheWarming, runPiSettings } from '../src/runner.ts';
import { ownSeries } from './owner-fixture.ts';
import { openStore, agentsFile, createInstance } from '../src/store.ts';
import { initSystem, saveTree, treeView } from '../src/system.ts';
import { seriesView } from '../src/waker.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const extHostPath = join(app, 'src', 'pi-cache-ext.js');
const cliPath = join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))), 'cli.js');
const promptPath = join(app, 'prompt.md');

function countBreakpoints(body: any): number {
  let n = 0;
  for (const t of body.tools ?? []) if (t?.cache_control) n++;
  for (const s of body.system ?? []) if (s?.cache_control) n++;
  for (const m of body.messages ?? []) {
    if (Array.isArray(m?.content)) {
      for (const b of m.content) if (b?.cache_control) n++;
    }
  }
  return n;
}

test('piSettings enables streaming cacheWarming and piModels sets 5m promptCache on OpenRouter Anthropic models', async () => {
  assert.equal(piSettings.cacheWarming, 'streaming');
  assert.equal(resolveCacheWarming(undefined), 'streaming');
  assert.equal(resolveCacheWarming('off'), 'off');
  assert.equal(resolveCacheWarming('idle'), 'idle');
  assert.equal(resolveCacheWarming('bogus'), 'streaming');
  assert.equal(runPiSettings('off').cacheWarming, 'off');
  assert.equal(CACHE_EXT_PATH, '/app/src/pi-cache-ext.js');
  assert.ok(existsSync(extHostPath));

  const modelsCfg = piModels('openrouter', 'anthropic/claude-opus-5.5');
  assert.deepEqual(modelsCfg.providers.openrouter.modelOverrides['anthropic/claude-opus-5.5'], { promptCache: { short: 300 } });
  assert.deepEqual(modelsCfg.providers.openrouter.modelOverrides['anthropic/claude-sonnet-5.5'], { promptCache: { short: 300 } });

  const dir = mkdtempSync(join(tmpdir(), 'rf-models-test-'));
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = '1';
  try {
    writeFileSync(join(dir, 'models.json'), JSON.stringify(modelsCfg));
    const mrPath = join(dirname(cliPath), 'core', 'model-runtime.js');
    const { ModelRuntime } = await import(mrPath);
    const rt = await ModelRuntime.create({ modelsPath: join(dir, 'models.json'), authPath: join(dir, 'auth.json') });
    assert.equal(rt.compositionErrors.size, 0);
    const opus = rt.getModel('openrouter', 'anthropic/claude-opus-5.5');
    assert.deepEqual(opus.promptCache, { short: 300 });
    const ttl = getPromptCacheTtlMs(opus, {});
    assert.equal(ttl, 300_000);
    assert.equal(getCacheWarmingDelayMs(ttl!), 270_000);
    assert.equal(isCacheWarmingReplayable(opus, { reasoning: 'high' }), true);
  } finally {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = prevOffline;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seriesView omits empty or whitespace-only AGENTS.md mounts while preserving non-empty ones', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'rf-agents-view-'));
  try {
    initSystem(dataDir);
    openStore(dataDir);
    saveTree({
      workspaces: {
        w1: { name: 'WS-Empty', owners: ['a@demo.test'], members: [] },
        w2: { name: 'WS-Real', owners: ['a@demo.test'], members: [] },
      },
      series: {
        s1: { workspace: 'w1', name: 'Ser1' },
        s2: { workspace: 'w2', name: 'Ser2' },
      },
    });
    for (const s of ['s1', 's2']) {
      mkdirSync(join(dataDir, 'series', s), { recursive: true });
      ownSeries(s, 'a@demo.test', [], true);
    }
    const inst1 = createInstance('s1', '2026-12', 'a@demo.test');
    const inst2 = createInstance('s2', '2026-12', 'a@demo.test');

    mkdirSync(dirname(agentsFile()), { recursive: true });
    writeFileSync(agentsFile(), 'Company rules.\n');
    writeFileSync(agentsFile('w1'), '   \n\t  ');
    writeFileSync(agentsFile('w2'), 'Workspace 2 rules.\n');

    const lease = { owner: 'a@demo.test', workspace: 'w1', logins: [], epoch: 1, autonomous: true };
    const v1 = seriesView('s1', lease, inst1);
    assert.deepEqual(v1.ro.filter(([, dst]) => dst.endsWith('/AGENTS.md')).map(([, dst]) => dst), ['/work/AGENTS.md']);

    const v2 = seriesView('s2', { ...lease, workspace: 'w2' }, inst2);
    assert.deepEqual(v2.ro.filter(([, dst]) => dst.endsWith('/AGENTS.md')).map(([, dst]) => dst), ['/work/AGENTS.md', '/work/WS-Real/AGENTS.md']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pi-cache-ext splits <cwd> into system[1] so two different instances send byte-identical cached system[0]', async () => {
  const captured: any[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      captured.push(JSON.parse(raw));
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }));
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;

  const base = mkdtempSync(join(tmpdir(), 'rf-split-wire-'));
  const workRoot = join(base, 'work');
  const cwdA = join(workRoot, 'wsA', 'serA', 'inst-1');
  const cwdB = join(workRoot, 'wsB', 'serB', 'inst-2');
  const agentDir = join(base, 'agent');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(workRoot, 'AGENTS.md'), 'Shared company rules.\n');
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ steeringMode: 'all', cacheWarming: 'streaming' }));
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: { openrouter: { baseUrl: `http://127.0.0.1:${port}/api`, apiKey: 'test', modelOverrides: piModels().providers.openrouter.modelOverrides } },
  }));

  try {
    for (const cwd of [cwdA, cwdB]) {
      const client = new RpcClient({
        cliPath, cwd, provider: 'openrouter', model: 'anthropic/claude-opus-5.5',
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', OPENROUTER_API_KEY: 'test' },
        args: ['--no-extensions', '--extension', extHostPath, '--no-skills', '--no-mcp', '--no-prompt-templates',
          '--tools', 'read,bash,edit,write', '--system-prompt', promptPath, '--thinking', 'high', '--no-session'],
      });
      await client.start();
      await client.getState();
      const done = new Promise<void>(r => client.onEvent(e => { if (e.type === 'agent_settled') r(); }));
      await client.prompt('hello');
      await done;
      await client.stop();
    }

    assert.equal(captured.length, 2);
    const [reqA, reqB] = captured;
    assert.equal(reqA.system.length, 2);
    assert.equal(reqB.system.length, 2);
    assert.equal(reqA.system[0].text, reqB.system[0].text, 'static system[0] must be byte-identical across instances');
    assert.deepEqual(reqA.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(reqB.system[0].cache_control, { type: 'ephemeral' });
    assert.equal(reqA.system[1].cache_control, undefined);
    assert.equal(reqB.system[1].cache_control, undefined);
    assert.equal(reqA.system[1].text, `<cwd>\n${cwdA.replace(/\\/g, '/')}\n</cwd>`);
    assert.equal(reqB.system[1].text, `<cwd>\n${cwdB.replace(/\\/g, '/')}\n</cwd>`);
    assert.ok(reqA.system[0].text.includes('Shared company rules.'));
    assert.ok(!reqA.system[0].text.includes('<cwd>'));
    assert.equal(countBreakpoints(reqA), 3);
    assert.equal(countBreakpoints(reqB), 3);
  } finally {
    srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('CacheWarmer fires a max_tokens=1 streaming refresh during a long bash call with identical split system[0] and stops on settle', async () => {
  const requests: any[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });

      const isWarm = body.max_tokens === 1;
      const hasToolResult = (body.messages ?? []).some((m: any) =>
        Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_result'));

      if (isWarm) {
        send('message_start', { message: { id: 'msg_warm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, cache_read_input_tokens: 20000, cache_creation_input_tokens: 0, output_tokens: 0 } } });
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '.' } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 1 } });
        send('message_stop', {});
        res.end();
        return;
      }

      if (!hasToolResult) {
        const block = { type: 'tool_use', id: 'toolu_sleep_1', name: 'bash', input: { command: 'sleep 3.5 && echo warmed' } };
        send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, cache_read_input_tokens: 1190, cache_creation_input_tokens: 20000, output_tokens: 0 } } });
        send('content_block_start', { index: 0, content_block: { ...block, input: {} } });
        send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 25 } });
        send('message_stop', {});
        res.end();
        return;
      }

      send('message_start', { message: { id: 'msg_2', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, cache_read_input_tokens: 21190, cache_creation_input_tokens: 120, output_tokens: 0 } } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'done' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;

  const base = mkdtempSync(join(tmpdir(), 'rf-warmer-wire-'));
  const workDir = join(base, 'ws', 'ser', 'inst');
  const agentDir = join(base, 'agent');
  const sessionDir = join(base, 'session');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ steeringMode: 'all', cacheWarming: 'streaming' }));
  // short: 12s -> getCacheWarmingDelayMs(12000) = min(10800, 2000) = 2000ms for a fast deterministic test.
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: { openrouter: { baseUrl: `http://127.0.0.1:${port}/api`, apiKey: 'test', modelOverrides: { 'anthropic/claude-opus-5.5': { promptCache: { short: 12 } } } } },
  }));

  try {
    const client = new RpcClient({
      cliPath, cwd: workDir, provider: 'openrouter', model: 'anthropic/claude-opus-5.5',
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', OPENROUTER_API_KEY: 'test' },
      args: ['--no-extensions', '--extension', extHostPath, '--no-skills', '--no-mcp', '--no-prompt-templates',
        '--tools', 'read,bash,edit,write', '--system-prompt', promptPath, '--thinking', 'high',
        '--session-dir', sessionDir, '--session-id', 'run-1-warmer'],
    });
    await client.start();
    await client.getState();
    const done = new Promise<void>(r => client.onEvent(e => { if (e.type === 'agent_settled') r(); }));
    await client.prompt('run the sleep');
    await done;
    const countAtSettle = requests.length;
    // Wait > 2s after settle to verify streaming mode does NOT fire idle warm pings.
    await new Promise(r => setTimeout(r, 2600));
    assert.equal(requests.length, countAtSettle, 'streaming cacheWarming must stop immediately on agent_settled');
    await client.stop();

    const warmReqs = requests.filter(r => r.max_tokens === 1);
    assert.ok(warmReqs.length >= 1, `expected >=1 CacheWarmer max_tokens=1 ping during sleep, got ${requests.length} total reqs`);
    assert.deepEqual(warmReqs[0].system, requests[0].system, 'warm ping must share identical split system blocks with turn 1');
    assert.equal(warmReqs[0].system.length, 2);
    assert.deepEqual(warmReqs[0].system[0].cache_control, { type: 'ephemeral' });

    const sessionFiles = readdirSync(sessionDir).filter(f => f.endsWith('.jsonl'));
    assert.equal(sessionFiles.length, 1);
    const sessionLines = readFileSync(join(sessionDir, sessionFiles[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(sessionLines.some(e => e.type === 'usage' && e.kind === 'cache_warm'), 'session JSONL must record cache_warm usage');
  } finally {
    srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});
