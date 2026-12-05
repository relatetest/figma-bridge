'use strict';
// Shared client helpers for fig.js (CLI) and mcp.mjs (stdio MCP server).
// Handles relay auto-start, authenticated requests to server.js, and saving exported PNG/file payloads to disk.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DEFAULT_OUT_DIR = path.join(__dirname, 'shots');

function getPort() {
  return Number(process.env.FIGMA_BRIDGE_PORT || 3055);
}

function tokenPath(port = getPort()) {
  return path.join(__dirname, port === 3055 ? '.token' : `.token-${port}`);
}

function readToken(port = getPort()) {
  try {
    const t = fs.readFileSync(tokenPath(port), 'utf8').trim();
    return t || null;
  } catch (e) {
    return null;
  }
}

function checkHealth(port = getPort(), timeoutMs = 600) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/health' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(res.statusCode === 200 && data && data.ok ? data : null);
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureRelay(port = getPort()) {
  const health = await checkHealth(port);
  if (health && readToken(port)) return health;

  // Spawn server.js detached so it survives short-lived CLI calls and serves all agents on this PC.
  const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    cwd: __dirname,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, FIGMA_BRIDGE_PORT: String(port) },
  });
  child.unref();

  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    await sleep(100);
    const h = await checkHealth(port, 400);
    if (h && readToken(port)) return h;
  }
  throw new Error(`bridge server on :${port} failed to start within 4.5s`);
}

function request(method, route, body, port = getPort()) {
  const tok = readToken(port);
  if (!tok) {
    return Promise.reject(new Error(`bridge server is not running: missing ${tokenPath(port)}`));
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: route,
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'text/plain; charset=utf-8',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(new Error(`bad response (${res.statusCode}): ${text.slice(0, 200)}`));
        }
      });
    });
    req.on('error', (e) => reject(new Error(`cannot reach bridge on :${port} (${e.code || e.message})`)));
    if (body != null) req.write(body);
    req.end();
  });
}

async function getStatus(opts = {}) {
  const port = opts.port || getPort();
  if (opts.autoStart !== false) await ensureRelay(port);
  return request('GET', '/status', null, port);
}

async function runCode(code, opts = {}) {
  const port = opts.port || getPort();
  if (opts.autoStart !== false) await ensureRelay(port);
  const timeout = Number(opts.timeout || 120000);
  const params = new URLSearchParams();
  params.set('timeout', String(timeout));
  if (opts.label) params.set('label', String(opts.label));
  if (opts.target) params.set('target', String(opts.target));
  if (opts.nowait) params.set('nowait', '1');
  let body = code;
  if (opts.assets && Object.keys(opts.assets).length) {
    // Kept on the script's first line so error line numbers stay the same.
    body = `const ASSETS = ${JSON.stringify(opts.assets)}; ${body}`;
  }
  return request('POST', `/run?${params.toString()}`, body, port);
}

async function shutdownRelay(port = getPort()) {
  if (!readToken(port)) return { ok: true, alreadyStopped: true };
  return request('POST', '/shutdown', null, port);
}

function saveExportedFiles(value, outDir = DEFAULT_OUT_DIR, stamp = Date.now()) {
  let shot = 0;
  const saved = [];
  function walk(v) {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const data = typeof v.__png === 'string' ? v.__png : v.__file;
      if (typeof data === 'string') {
        const ext = v.__png ? 'png' : String(v.ext || 'bin');
        fs.mkdirSync(outDir, { recursive: true });
        const safe = String(v.name || 'node').replace(/[^\w.-]+/g, '_').slice(0, 60);
        const file = path.join(outDir, `${stamp}-${++shot}-${safe}.${ext}`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        saved.push({ path: file, ext, name: v.name || 'node', base64: data });
        return { [ext]: file, name: v.name };
      }
      const out = {};
      for (const k of Object.keys(v)) out[k] = walk(v[k]);
      return out;
    }
    return v;
  }
  return { value: walk(value), saved };
}

module.exports = {
  DEFAULT_OUT_DIR,
  getPort,
  tokenPath,
  readToken,
  checkHealth,
  ensureRelay,
  request,
  getStatus,
  runCode,
  shutdownRelay,
  saveExportedFiles,
};
