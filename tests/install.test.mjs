// Offline tests for the installer and the bridge. No Figma: a fake plugin talks to the server.
//   npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = path.join(ROOT, 'skills', 'relate-figma-bridge', 'scripts', 'install.mjs');
const PORT = '3099';

function tmp(name) {
  return mkdtempSync(path.join(os.tmpdir(), `figma-bridge-${name}-`));
}

function run(file, args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [file, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('installs the bridge into RELATE_FIGMA_BRIDGE and is idempotent', async (t) => {
  const home = path.join(tmp('home'), 'bridge with space');
  t.after(() => rmSync(path.dirname(home), { recursive: true, force: true }));
  const first = await run(INSTALL, [], { RELATE_FIGMA_BRIDGE: home });
  assert.equal(first.code, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.home, home);
  assert.equal(out.mcp, path.join(home, 'mcp.mjs'));
  assert.ok(out.changed.includes('plugin/manifest.json'));
  for (const f of ['server.js', 'relay_client.js', 'fig.js', 'mcp.mjs', 'install.mjs', 'AGENTS.md', 'package.json', 'plugin-dev/code.js', 'plugin-dev/ui.html', 'Start Bridge.command', 'Start Bridge.bat']) {
    assert.ok(existsSync(path.join(home, f)), `${f} is missing`);
  }
  const ui = readFileSync(path.join(home, 'plugin', 'ui.html'), 'utf8');
  assert.ok(ui.includes(JSON.stringify(out.startServer)), 'the plugin window does not carry the start command');
  assert.equal(ui, readFileSync(path.join(home, 'plugin-dev', 'ui.html'), 'utf8'));
  assert.ok(!readFileSync(path.join(home, 'AGENTS.md'), 'utf8').includes('CLAUDE_SKILL_DIR'), 'AGENTS.md keeps a Claude-only variable');
  assert.ok(readFileSync(path.join(home, 'Start Bridge.bat'), 'utf8').includes('\r\n'), 'the .bat file needs CRLF');

  const second = await run(INSTALL, [], { RELATE_FIGMA_BRIDGE: home });
  assert.deepEqual(JSON.parse(second.stdout).changed, []);

  const where = await run(INSTALL, ['--where'], { RELATE_FIGMA_BRIDGE: home });
  assert.equal(JSON.parse(where.stdout).installed, true);
});

test('--dry-run writes nothing', async (t) => {
  const home = path.join(tmp('dry'), 'bridge');
  t.after(() => rmSync(path.dirname(home), { recursive: true, force: true }));
  const r = await run(INSTALL, ['--dry-run'], { RELATE_FIGMA_BRIDGE: home });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).changed.length > 5);
  assert.ok(!existsSync(home));
});

test('--project adds, updates in place and removes the rule', async (t) => {
  const home = path.join(tmp('proj-home'), 'bridge');
  const project = tmp('project');
  t.after(() => {
    rmSync(path.dirname(home), { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  writeFileSync(path.join(project, 'AGENTS.md'), '# My project\n\nKeep this line.\n');
  const env = { RELATE_FIGMA_BRIDGE: home };

  const add = await run(INSTALL, ['--project', project], env);
  assert.equal(add.code, 0, add.stderr);
  const agents = readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  assert.ok(agents.startsWith('# My project\n\nKeep this line.\n\n<!-- relate-figma-bridge:start -->'));
  assert.equal(readFileSync(path.join(project, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');

  await run(INSTALL, ['--project', project], env);
  const again = readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
  assert.equal(again, agents, 'a second run must not duplicate or move the block');
  assert.equal(again.split('relate-figma-bridge:start').length, 2);

  const rm = await run(INSTALL, ['--project', project, '--remove'], env);
  assert.equal(rm.code, 0, rm.stderr);
  assert.equal(readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), '# My project\n\nKeep this line.\n');
});

test('--project writes into an existing CLAUDE.md that does not import AGENTS.md', async (t) => {
  const home = path.join(tmp('claude-home'), 'bridge');
  const project = tmp('claude-project');
  t.after(() => {
    rmSync(path.dirname(home), { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  writeFileSync(path.join(project, 'CLAUDE.md'), '# Rules\n');
  await run(INSTALL, ['--project', project], { RELATE_FIGMA_BRIDGE: home });
  assert.ok(readFileSync(path.join(project, 'CLAUDE.md'), 'utf8').includes('relate-figma-bridge:start'));
});

test('the one-liner installs bridge, skills for both agent folders and the global rule', async (t) => {
  const fakeHome = tmp('user');
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  // os.homedir() reads HOME on macOS/Linux and USERPROFILE on Windows; the person's real folders stay untouched.
  const env = { HOME: fakeHome, USERPROFILE: fakeHome, RELATE_FIGMA_BRIDGE: '' };
  const { mkdirSync } = await import('node:fs');
  mkdirSync(path.join(fakeHome, '.claude'));
  mkdirSync(path.join(fakeHome, '.codex'));
  writeFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), '# Mine\n');

  const r = await run(path.join(ROOT, 'scripts', 'quick-install.mjs'), [], env);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.home, path.join(fakeHome, '.relate', 'figma-bridge'));
  assert.ok(existsSync(path.join(out.home, 'fig.js')));
  for (const base of [['.claude', 'skills'], ['.agents', 'skills']]) {
    const skill = path.join(fakeHome, ...base, 'relate-figma-bridge');
    assert.ok(existsSync(path.join(skill, 'SKILL.md')), `${skill} has no SKILL.md`);
    assert.ok(existsSync(path.join(skill, 'scripts', 'install.mjs')));
    assert.ok(existsSync(path.join(skill, 'assets', 'bridge', 'server.js')));
  }
  const claude = readFileSync(path.join(fakeHome, '.claude', 'CLAUDE.md'), 'utf8');
  assert.ok(claude.startsWith('# Mine\n') && claude.includes('relate-figma-bridge:start'));
  assert.ok(readFileSync(path.join(fakeHome, '.codex', 'AGENTS.md'), 'utf8').includes('relate-figma-bridge:start'));
  assert.ok(r.stderr.includes('Import plugin from manifest'));

  // A skill copied by the one-liner can install the bridge by itself, as an agent would.
  const copy = path.join(fakeHome, '.agents', 'skills', 'relate-figma-bridge', 'scripts', 'install.mjs');
  const again = await run(copy, [], { ...env, RELATE_FIGMA_BRIDGE: path.join(fakeHome, 'other') });
  assert.equal(again.code, 0, again.stderr);
  assert.ok(existsSync(path.join(fakeHome, 'other', 'server.js')));

  const second = await run(path.join(ROOT, 'scripts', 'quick-install.mjs'), ['--no-rule'], env);
  const s = JSON.parse(second.stdout);
  assert.deepEqual(s.changed, []);
  assert.deepEqual(s.instructions, []);
  assert.ok(s.skills.every((x) => x.action === 'unchanged'));
});

test('bad usage exits with 2', async () => {
  assert.equal((await run(INSTALL, ['--nope'])).code, 2);
  assert.equal((await run(INSTALL, ['--remove'])).code, 2);
});

test('server and fig.js work with a fake plugin; foreign origins get 403', async (t) => {
  const home = path.join(tmp('e2e'), 'bridge');
  await run(INSTALL, [], { RELATE_FIGMA_BRIDGE: home });
  const env = { ...process.env, FIGMA_BRIDGE_PORT: PORT };
  const server = spawn(process.execPath, [path.join(home, 'server.js')], { env });
  t.after(() => {
    server.kill();
    rmSync(path.dirname(home), { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => { if (String(d).includes('listening')) resolve(); });
    server.on('exit', (c) => reject(new Error(`server exited with ${c}`)));
  });
  const base = `http://127.0.0.1:${PORT}`;
  const plugin = { Origin: 'null' };
  await fetch(`${base}/result`, { method: 'POST', headers: plugin, body: JSON.stringify({ hello: { file: 'Test file', editorType: 'figma' } }) });

  // The fake plugin takes one job and echoes it back.
  const answered = (async () => {
    const job = await (await fetch(`${base}/next`, { headers: plugin })).json();
    await fetch(`${base}/result`, { method: 'POST', headers: plugin, body: JSON.stringify({ id: job.id, ok: true, value: { code: job.code, label: job.label } }) });
  })();
  await new Promise((r) => setTimeout(r, 100));

  const status = await run(path.join(home, 'fig.js'), ['status'], { FIGMA_BRIDGE_PORT: PORT });
  const s = JSON.parse(status.stdout);
  assert.equal(s.connected, true);
  assert.equal(s.plugin.file, 'Test file');

  const evalRes = await run(path.join(home, 'fig.js'), ['eval', 'return 1 + 1', '--label', 'Проверка'], { FIGMA_BRIDGE_PORT: PORT });
  await answered;
  const e = JSON.parse(evalRes.stdout);
  assert.equal(e.ok, true);
  assert.deepEqual(e.value, { code: 'return 1 + 1', label: 'Проверка' });

  assert.equal((await fetch(`${base}/next`, { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(`${base}/status`)).status, 401);
});

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function startSimV2(port, { instanceId, file, fileKey }) {
  let stop = false;
  const ac = new AbortController();
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(`${base}/result?instance=${encodeURIComponent(instanceId)}`, {
    method: 'POST',
    headers: { Origin: 'null', 'Content-Type': 'text/plain' },
    body: JSON.stringify({ instanceId, ...body }),
  });
  const loop = (async () => {
    await post({
      hello: { instanceId, file, fileKey, page: 'Page 1', pages: ['Page 1'], selection: 0, editorType: 'figma', readOnly: false, hidden: true, frames: 2 },
      active: true,
    });
    while (!stop) {
      try {
        const r = await fetch(`${base}/next?v=2&instance=${encodeURIComponent(instanceId)}`, {
          headers: { Origin: 'null' },
          signal: ac.signal,
        });
        if (stop) break;
        if (r.status !== 200) continue;
        const data = await r.json();
        if (data && data.job) {
          const value = data.job.code.includes('h.export')
            ? { __file: TINY_PNG_B64, ext: 'png', name: `${file}-shot` }
            : { file, fileKey, instanceId, code: data.job.code };
          await post({ id: data.job.id, ok: true, value, ms: 3 });
        }
      } catch {
        if (!stop) await new Promise((r) => setTimeout(r, 80));
      }
    }
  })();
  return {
    stop: async () => { stop = true; ac.abort(); await loop.catch(() => {}); },
  };
}

test('v2 multi-file routing, fig.js auto-start and files/target flags work offline', async (t) => {
  const port = '3098';
  const home = path.join(tmp('v2-route'), 'bridge');
  await run(INSTALL, [], { RELATE_FIGMA_BRIDGE: home });
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const relay = req(path.join(home, 'relay_client.js'));

  let simA, simB;
  t.after(async () => {
    if (simA) await simA.stop();
    if (simB) await simB.stop();
    await relay.shutdownRelay(Number(port)).catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    rmSync(path.dirname(home), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // Auto-start via fig.js status (no manual server spawn needed).
  const initSt = await run(path.join(home, 'fig.js'), ['status'], { FIGMA_BRIDGE_PORT: port });
  assert.equal(initSt.code, 0, initSt.stderr);
  const initJson = JSON.parse(initSt.stdout);
  assert.equal(initJson.version, 2);
  assert.equal(initJson.connected, false);

  simA = startSimV2(port, { instanceId: 'inst_a', file: 'Alpha Deck', fileKey: 'KEY_A' });
  simB = startSimV2(port, { instanceId: 'inst_b', file: 'Beta Board', fileKey: 'KEY_B' });

  for (let i = 0; i < 30; i++) {
    const st = await relay.getStatus({ port: Number(port), autoStart: false });
    if (st.files.length === 2) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  const filesRes = await run(path.join(home, 'fig.js'), ['files'], { FIGMA_BRIDGE_PORT: port });
  assert.equal(filesRes.code, 0, filesRes.stderr);
  assert.equal(JSON.parse(filesRes.stdout).length, 2);

  const byKey = await run(path.join(home, 'fig.js'), ['eval', 'return 1', '--target', 'KEY_B'], { FIGMA_BRIDGE_PORT: port });
  assert.equal(JSON.parse(byKey.stdout).value.file, 'Beta Board');

  const byUrl = await run(path.join(home, 'fig.js'), ['eval', 'return 2', '--target', 'https://www.figma.com/design/KEY_A/Alpha'], { FIGMA_BRIDGE_PORT: port });
  assert.equal(JSON.parse(byUrl.stdout).value.file, 'Alpha Deck');

  const bySub = await run(path.join(home, 'fig.js'), ['eval', 'return 3', '--target', 'beta'], { FIGMA_BRIDGE_PORT: port });
  assert.equal(JSON.parse(bySub.stdout).value.file, 'Beta Board');

  const rAmb = await relay.runCode('return 4', { port: Number(port), target: 'a', nowait: true });
  assert.equal(rAmb.ok, false);
  assert.match(rAmb.error, /ambiguous target/);
});

test('mcp.mjs exposes 11 tools, routes to target file and exports inline PNG', async (t) => {
  const port = '3097';
  const home = path.join(tmp('v2-mcp'), 'bridge');
  const shots = path.join(path.dirname(home), 'shots');
  await run(INSTALL, [], { RELATE_FIGMA_BRIDGE: home });
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const relay = req(path.join(home, 'relay_client.js'));

  let sim, child;
  t.after(async () => {
    try { child?.kill(); } catch {}
    if (sim) await sim.stop();
    await relay.shutdownRelay(Number(port)).catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    rmSync(path.dirname(home), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await relay.ensureRelay(Number(port));
  sim = startSimV2(port, { instanceId: 'inst_mcp', file: 'MCP Design', fileKey: 'KEY_MCP' });
  for (let i = 0; i < 30; i++) {
    const st = await relay.getStatus({ port: Number(port), autoStart: false });
    if (st.files.length === 1) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  child = spawn(process.execPath, [path.join(home, 'mcp.mjs')], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FIGMA_BRIDGE_PORT: port, FIGMA_ACCESS_TOKEN: '', FIGMA_PAT: '' },
  });

  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const res = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}`)); }, 10000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'figma-bridge');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  assert.equal(list.result.tools.length, 11);

  const st = await rpc('tools/call', { name: 'figma_status', arguments: {} });
  assert.equal(JSON.parse(st.result.content[0].text).files.length, 1);

  const ev = await rpc('tools/call', { name: 'figma_eval', arguments: { code: 'return 7', label: 'Тест', target: 'KEY_MCP' } });
  assert.equal(JSON.parse(ev.result.content[0].text).value.file, 'MCP Design');

  const shot = await rpc('tools/call', { name: 'figma_screenshot', arguments: { target: 'MCP Design', out_dir: shots } });
  assert.equal(shot.result.content.length, 2);
  assert.equal(shot.result.content[1].type, 'image');
  assert.ok(existsSync(JSON.parse(shot.result.content[0].text).value.png));

  const rest = await rpc('tools/call', { name: 'figma_rest', arguments: { path: '/v1/me' } });
  assert.equal(rest.result.isError, true);
  assert.match(rest.result.content[0].text, /FIGMA_ACCESS_TOKEN/);

  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
});
