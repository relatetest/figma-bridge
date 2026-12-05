'use strict';
// Local relay between agents (CLI via fig.js / MCP via mcp.mjs) and one or more "relate→←figma" Figma plugin
// instances (via /next + /result). Node built-ins only. Listens on 127.0.0.1 and ::1 so nothing outside this machine can reach it.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VERSION = 2;
const PORT = Number(process.env.FIGMA_BRIDGE_PORT || 3055);
// A second bridge on another port must not overwrite the token/pid of the one on 3055.
const TOKEN_FILE = path.join(__dirname, PORT === 3055 ? '.token' : `.token-${PORT}`);
const PID_FILE = path.join(__dirname, PORT === 3055 ? '.pid' : `.pid-${PORT}`);
const MAX_BODY = 100 * 1024 * 1024; // a 198 MB job once took the whole server down
const POLL_HOLD_MS = 25000;
const LIVE_GRACE_MS = 28000;
const PRUNE_MS = 45000;

// Figma forbids "dev" and "figjam" in one manifest, so Dev Mode gets its own plugin in ../plugin-dev.
// It runs the same code: plugin/ is the source, plugin-dev/ gets fresh copies on every start.
function syncDevPlugin() {
  const src = path.join(__dirname, 'plugin');
  const dst = path.join(__dirname, 'plugin-dev');
  try {
    for (const f of ['code.js', 'ui.html']) fs.copyFileSync(path.join(src, f), path.join(dst, f));
  } catch (e) {
    console.warn(`could not sync plugin-dev (${e.message}); the Dev Mode plugin may run old code`);
  }
}
syncDevPlugin();
// `node server.js --sync-only` refreshes plugin-dev without touching a running server's token.
if (process.argv.includes('--sync-only')) process.exit(0);

const token = crypto.randomBytes(18).toString('hex');

const clients = new Map(); // instanceId -> { instanceId, v2, info, firstSeen, lastSeen, lastActive, poller, queue, busyJobId }
const anyQueue = [];       // jobs queued without a specific client while 0 clients were connected
const waiting = new Map(); // job id -> { resolve, timer, clientId }
let lastClaude = 0;

function send(res, status, body, extra = {}) {
  if (res.writableEnded) return;
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extra });
  res.end(data);
}

// The plugin UI iframe and main-thread fetch both send Origin: "null"; web pages send their real origin and must not drive Figma.
const pluginCors = {
  'Access-Control-Allow-Origin': 'null',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const isPlugin = (req) => req.headers.origin === 'null';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        req.destroy();
        return reject(new Error(`body over ${MAX_BODY / 1048576} MB: split the job or embed fewer assets`));
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function getOrCreateClient(instanceId, v2Hint) {
  let c = clients.get(instanceId);
  const now = Date.now();
  if (!c) {
    c = {
      instanceId,
      v2: !!v2Hint,
      info: null,
      firstSeen: now,
      lastSeen: now,
      lastActive: now,
      poller: null,
      queue: [],
      busyJobId: null,
    };
    clients.set(instanceId, c);
  } else {
    c.lastSeen = now;
    if (v2Hint !== undefined) c.v2 = !!v2Hint;
  }
  return c;
}

function isClientBusy(c) {
  return !!(c.busyJobId && waiting.has(c.busyJobId));
}

function pruneClients() {
  const now = Date.now();
  for (const [id, c] of clients.entries()) {
    if (c.poller || isClientBusy(c)) continue;
    if (now - c.lastSeen > PRUNE_MS) {
      while (c.queue.length) {
        const job = c.queue.shift();
        const w = waiting.get(job.id);
        if (w) {
          clearTimeout(w.timer);
          waiting.delete(job.id);
          w.resolve({ id: job.id, ok: false, error: `Figma file "${(c.info && c.info.file) || id}" disconnected before running the job` });
        }
      }
      clients.delete(id);
    }
  }
}

function isClientLive(c, now = Date.now()) {
  return !!(c.poller || isClientBusy(c) || (now - c.lastSeen < LIVE_GRACE_MS));
}

function liveClients() {
  pruneClients();
  const now = Date.now();
  const list = [];
  for (const c of clients.values()) {
    if (isClientLive(c, now)) list.push(c);
  }
  // Prefer writable files (!readOnly) first, then most recently active, then most recently seen.
  list.sort((a, b) => {
    const aRo = !!(a.info && a.info.readOnly);
    const bRo = !!(b.info && b.info.readOnly);
    if (aRo !== bRo) return aRo ? 1 : -1;
    if (b.lastActive !== a.lastActive) return b.lastActive - a.lastActive;
    return b.lastSeen - a.lastSeen;
  });
  return list;
}

function totalQueued() {
  let n = anyQueue.length;
  for (const c of clients.values()) n += c.queue.length;
  return n;
}

function formatClient(c, activeClient) {
  const info = c.info || {};
  return {
    instanceId: c.instanceId,
    v2: c.v2,
    file: info.file ?? null,
    fileKey: info.fileKey ?? null,
    page: info.page ?? null,
    pages: info.pages ?? null,
    selection: info.selection ?? 0,
    editorType: info.editorType ?? null,
    readOnly: !!info.readOnly,
    hidden: !!info.hidden,
    lastSeenMsAgo: Date.now() - c.lastSeen,
    active: c === activeClient,
    queued: c.queue.length,
    busy: isClientBusy(c),
  };
}

function extractFileKey(target) {
  const m = String(target).match(/figma\.com\/(?:design|file|board|slides)\/([A-Za-z0-9_-]+)/i);
  return m ? m[1] : null;
}

function resolveTarget(targetParam, live) {
  if (!targetParam) {
    return { client: live[0] || null };
  }
  const raw = String(targetParam).trim();
  const urlKey = extractFileKey(raw);
  const summaries = live.map((c) => formatClient(c, live[0]));

  // 1. Exact instanceId
  const byId = live.filter((c) => c.instanceId === raw);
  if (byId.length === 1) return { client: byId[0] };

  // 2. Exact fileKey (from URL or direct key)
  const keyCandidate = urlKey || raw;
  const byKey = live.filter((c) => c.info && c.info.fileKey && c.info.fileKey === keyCandidate);
  if (byKey.length === 1) return { client: byKey[0] };
  if (byKey.length > 1) {
    // Prefer writable over readOnly if multiple tabs of the same file are open
    const writable = byKey.filter((c) => !(c.info && c.info.readOnly));
    if (writable.length === 1) return { client: writable[0] };
    return {
      error: `multiple connected tabs have fileKey "${keyCandidate}"; pass instanceId to pick one`,
      matches: byKey.map((c) => formatClient(c, live[0])),
    };
  }

  // 3. Exact file name (case-insensitive)
  const lower = raw.toLowerCase();
  const byExactName = live.filter((c) => c.info && c.info.file && c.info.file.toLowerCase() === lower);
  if (byExactName.length === 1) return { client: byExactName[0] };
  if (byExactName.length > 1) {
    return {
      error: `ambiguous target "${raw}" matches ${byExactName.length} open files with the same name; pass instanceId or fileKey`,
      matches: byExactName.map((c) => formatClient(c, live[0])),
    };
  }

  // 4. Substring match on file name (case-insensitive)
  const bySub = live.filter((c) => c.info && c.info.file && c.info.file.toLowerCase().includes(lower));
  if (bySub.length === 1) return { client: bySub[0] };
  if (bySub.length > 1) {
    return {
      error: `ambiguous target "${raw}" matches multiple files; pass instanceId, fileKey, or full file name`,
      matches: bySub.map((c) => formatClient(c, live[0])),
    };
  }

  return {
    error: live.length
      ? `no connected Figma file matches target "${raw}"`
      : `no Figma plugin connected (looking for target "${raw}")`,
    files: summaries,
  };
}

function sendJobToPoller(c, job) {
  const poller = c.poller;
  if (!poller) return false;
  c.poller = null;
  clearTimeout(poller.timer);
  c.busyJobId = job.id;
  if (poller.v2) {
    send(poller.res, 200, {
      job,
      claudeMsAgo: lastClaude ? Date.now() - lastClaude : null,
      queued: totalQueued(),
      clients: liveClients().length,
    }, pluginCors);
  } else {
    send(poller.res, 200, job, pluginCors);
  }
  return true;
}

function dispatchClient(c) {
  if (!c || !c.poller) return false;
  if (c.queue.length) {
    const job = c.queue.shift();
    return sendJobToPoller(c, job);
  }
  if (anyQueue.length) {
    const job = anyQueue.shift();
    const w = waiting.get(job.id);
    if (w) w.clientId = c.instanceId;
    return sendJobToPoller(c, job);
  }
  return false;
}

function dispatchAll() {
  for (const c of liveClients()) {
    dispatchClient(c);
  }
  // If any client outside live sort order still has a poller (e.g. just connected without hello yet), drain anyQueue too
  if (anyQueue.length) {
    for (const c of clients.values()) {
      if (c.poller) dispatchClient(c);
    }
  }
}

function cleanupFiles() {
  try { fs.unlinkSync(TOKEN_FILE); } catch (e) { /* already gone */ }
  try { fs.unlinkSync(PID_FILE); } catch (e) { /* already gone */ }
}

let server6 = null;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '', pluginCors);

    // ---- loopback health check (no auth, read-only summary) ----
    if (url.pathname === '/health' && req.method === 'GET') {
      const live = liveClients();
      return send(res, 200, { ok: true, version: VERSION, pid: process.pid, port: PORT, clients: live.length });
    }

    // ---- plugin side ----
    if (url.pathname === '/next' && req.method === 'GET') {
      if (!isPlugin(req)) return send(res, 403, { error: 'plugin origin only' });
      const instanceId = (url.searchParams.get('instance') || '').trim() || 'legacy';
      const v2 = url.searchParams.get('v') === '2';
      const c = getOrCreateClient(instanceId, v2);
      if (c.poller) {
        clearTimeout(c.poller.timer);
        send(c.poller.res, 204, '', pluginCors);
        c.poller = null;
      }
      const poller = {
        res,
        v2,
        timer: setTimeout(() => {
          if (c.poller !== poller) return;
          c.poller = null;
          c.lastSeen = Date.now();
          if (v2) {
            send(res, 200, {
              idle: true,
              claudeMsAgo: lastClaude ? Date.now() - lastClaude : null,
              queued: totalQueued(),
              clients: liveClients().length,
            }, pluginCors);
          } else {
            send(res, 204, '', pluginCors);
          }
        }, POLL_HOLD_MS),
      };
      c.poller = poller;
      req.on('close', () => {
        if (c.poller === poller) {
          c.poller = null;
          clearTimeout(poller.timer);
        }
      });
      return dispatchClient(c);
    }

    if (url.pathname === '/ping' && req.method === 'GET') {
      if (!isPlugin(req)) return send(res, 403, { error: 'plugin origin only' });
      const instanceId = (url.searchParams.get('instance') || '').trim();
      if (instanceId) getOrCreateClient(instanceId, undefined);
      else if (clients.has('legacy')) clients.get('legacy').lastSeen = Date.now();
      return send(res, 200, {
        claudeMsAgo: lastClaude ? Date.now() - lastClaude : null,
        queued: totalQueued(),
        clients: liveClients().length,
      }, pluginCors);
    }

    if (url.pathname === '/result' && req.method === 'POST') {
      if (!isPlugin(req)) return send(res, 403, { error: 'plugin origin only' });
      const msg = JSON.parse(await readBody(req) || '{}');
      const instanceId = String(msg.instanceId || url.searchParams.get('instance') || (msg.hello && msg.hello.instanceId) || 'legacy');
      const c = getOrCreateClient(instanceId, instanceId !== 'legacy' ? true : undefined);
      if (msg.hello) {
        c.info = msg.hello;
        if (msg.active !== false) c.lastActive = Date.now();
      }
      if (msg.id) {
        if (c.busyJobId === msg.id) c.busyJobId = null;
        lastClaude = Date.now();
        const w = waiting.get(msg.id);
        if (w) {
          clearTimeout(w.timer);
          waiting.delete(msg.id);
          const payload = { ...msg };
          payload._target = c.info
            ? { instanceId: c.instanceId, file: c.info.file || null, fileKey: c.info.fileKey || null, page: c.info.page || null }
            : { instanceId: c.instanceId };
          w.resolve(payload);
        }
      }
      return send(res, 200, { ok: true }, pluginCors);
    }

    // ---- Agent side (token required: browsers can POST to localhost too) ----
    if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: 'bad token' });
    lastClaude = Date.now();

    if (url.pathname === '/status' && req.method === 'GET') {
      const live = liveClients();
      const def = live[0] || null;
      return send(res, 200, {
        connected: live.length > 0,
        lastSeenMsAgo: def ? Date.now() - def.lastSeen : null,
        plugin: def ? def.info : null,
        queued: totalQueued(),
        version: VERSION,
        pid: process.pid,
        port: PORT,
        files: live.map((c) => formatClient(c, def)),
      });
    }

    if (url.pathname === '/shutdown' && req.method === 'POST') {
      send(res, 200, { ok: true });
      setTimeout(() => {
        cleanupFiles();
        try { server.close(); } catch (e) {}
        try { if (server6) server6.close(); } catch (e) {}
        process.exit(0);
      }, 50);
      return;
    }

    if (url.pathname === '/run' && req.method === 'POST') {
      const code = await readBody(req);
      const timeoutMs = Number(url.searchParams.get('timeout') || 120000);
      const label = (url.searchParams.get('label') || '').slice(0, 80) || null;
      const targetParam = url.searchParams.get('target');
      const nowait = url.searchParams.get('nowait') === '1';

      const live = liveClients();
      const resolved = resolveTarget(targetParam, live);
      if (resolved.error) {
        return send(res, 200, {
          id: crypto.randomUUID(),
          ok: false,
          error: resolved.error,
          files: resolved.files,
          matches: resolved.matches,
        });
      }

      if (!resolved.client && nowait) {
        return send(res, 200, {
          id: crypto.randomUUID(),
          ok: false,
          error: 'plugin is not connected: open Plugins → Development → relate→←figma in Figma',
        });
      }

      const job = { id: crypto.randomUUID(), code, label };
      const targetClient = resolved.client;

      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const w = waiting.get(job.id);
          if (!w) return;
          waiting.delete(job.id);
          if (targetClient) {
            const i = targetClient.queue.indexOf(job);
            if (i >= 0) targetClient.queue.splice(i, 1);
            if (targetClient.busyJobId === job.id) targetClient.busyJobId = null;
          }
          const ai = anyQueue.indexOf(job);
          if (ai >= 0) anyQueue.splice(ai, 1);
          const stillLive = targetClient ? isClientLive(targetClient) : liveClients().length > 0;
          resolve({
            id: job.id,
            ok: false,
            error: stillLive
              ? 'timed out while the plugin was running the job'
              : 'plugin is not connected: open Plugins → Development → relate→←figma in Figma',
          });
        }, timeoutMs);

        waiting.set(job.id, { resolve, timer, clientId: targetClient ? targetClient.instanceId : null });
        if (targetClient) {
          targetClient.queue.push(job);
          dispatchClient(targetClient);
        } else {
          anyQueue.push(job);
          dispatchAll();
        }
      });
      return send(res, 200, result);
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e && e.message || e) });
  }
});

server.on('error', (err) => {
  console.error(`relate→←figma bridge failed to listen on 127.0.0.1:${PORT}: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  fs.writeFileSync(TOKEN_FILE, token);
  fs.writeFileSync(PID_FILE, String(process.pid));
  console.log(`relate→←figma bridge v${VERSION} listening on http://localhost:${PORT} (token in ${TOKEN_FILE})`);
  // The plugin asks for "localhost", which Windows may resolve to ::1 first.
  server6 = http.createServer((req, res) => server.emit('request', req, res));
  server6.on('error', () => { /* no IPv6 loopback: IPv4 alone is fine */ });
  server6.listen(PORT, '::1');
});

process.on('SIGINT', () => { cleanupFiles(); process.exit(0); });
process.on('SIGTERM', () => { cleanupFiles(); process.exit(0); });
