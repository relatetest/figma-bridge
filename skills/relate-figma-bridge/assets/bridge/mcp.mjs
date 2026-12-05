#!/usr/bin/env node
// figma-bridge: zero-dependency stdio MCP server for the local relate→←figma Figma plugin.
// Auto-starts relay server.js on localhost:3055 (or FIGMA_BRIDGE_PORT), routes commands to one or more
// open Figma files (including background/hidden plugin instances), and exposes optional read-only REST API access.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Ensure Node fetch uses HTTPS_PROXY/HTTP_PROXY when configured (for optional figma_rest calls).
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY && !process.env.FIGMA_BRIDGE_MCP_CHILD) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', FIGMA_BRIDGE_MCP_CHILD: '1' },
  });
  child.on('exit', (code) => process.exit(code ?? 0));
} else {
  startServer();
}

const require = createRequire(import.meta.url);
const relay = require('./relay_client.js');

const VERSION = '2.0.0';
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MIME = { png: 'image/png', jpg: 'image/jpeg' };

const INSTRUCTIONS = `figma-bridge drives the owner's open Figma Desktop files through the local relate->-figma plugin (no Figma OAuth login needed in agents).
1. Start with figma_status to see connected files (file, fileKey, instanceId, page, readOnly, hidden).
2. If multiple files are open, pass target (file name, substring, fileKey, Figma URL, or instanceId) on calls.
3. Always pass a short Russian label on figma_eval / figma_run_script: it appears in the plugin UI/journal.
4. Plugin API runs with documentAccess: dynamic-page — use async getters (getNodeByIdAsync, getMainComponentAsync, setCurrentPageAsync).
5. Jobs are NOT atomic: a script that throws keeps earlier changes, and each job commits its own Ctrl+Z undo step.
6. The plugin polls from code.js (main thread), so it works even in background mode (figma_ui mode="hide" or menu "Работать в фоне").`;

function log(msg) {
  process.stderr.write(`[figma-bridge] ${msg}\n`);
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function replyResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJson({ jsonrpc: '2.0', id, error: err });
}

function restToken() {
  const t = process.env.FIGMA_ACCESS_TOKEN || process.env.FIGMA_PAT || '';
  return t.trim() || null;
}

function loadAssets(assetsMap) {
  const out = {};
  if (!assetsMap || typeof assetsMap !== 'object') return out;
  for (const [k, filePath] of Object.entries(assetsMap)) {
    if (!k) continue;
    out[k] = fs.readFileSync(String(filePath)).toString('base64');
  }
  return out;
}

function formatToolResult(res, outDir, includeInlineImages) {
  if (!res || !res.ok) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(res || { ok: false, error: 'empty relay response' }, null, 2) }],
    };
  }
  const { value, saved } = relay.saveExportedFiles(res.value, outDir || relay.DEFAULT_OUT_DIR, Date.now());
  const out = { ...res, value };
  const content = [{ type: 'text', text: JSON.stringify(out, null, 2) }];
  if (includeInlineImages !== false && saved.length) {
    for (const item of saved) {
      const mimeType = MIME[item.ext];
      if (!mimeType) continue;
      const byteLen = Buffer.byteLength(item.base64, 'base64');
      if (byteLen <= MAX_INLINE_IMAGE_BYTES) {
        content.push({ type: 'image', data: item.base64, mimeType });
      }
    }
  }
  return { content };
}

const TARGET_PROP = {
  type: 'string',
  description: 'Optional target file when multiple Figma files are connected: instanceId, fileKey, Figma URL, exact file name, or substring.',
};

const TOOLS = [
  {
    name: 'figma_status',
    description: 'Check relay status, connected Figma files (instanceId, file, fileKey, page, pages, readOnly, hidden), and whether REST PAT is configured.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'figma_eval',
    description: 'Run async Figma Plugin API JS inside an open Figma file. `figma`, `h` helpers, and optional `ASSETS` are in scope; `return` sends JSON back.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async function body using `figma` and `h`.' },
        label: { type: 'string', description: 'Short Russian label shown in the plugin UI/journal.' },
        target: TARGET_PROP,
        timeout_ms: { type: 'number', description: 'Timeout in ms (default 120000).' },
        out_dir: { type: 'string', description: 'Directory for saved exports (default figma-local-bridge/shots).' },
        assets: { type: 'object', description: 'Map of { assetName: "C:/abs/path/file.png" } exposed as base64 in ASSETS.<assetName>.', additionalProperties: { type: 'string' } },
        inline_images: { type: 'boolean', description: 'Attach exported PNG/JPG images <= 4 MB inline in the tool response (default true).' },
      },
      required: ['code', 'label'],
      additionalProperties: false,
    },
  },
  {
    name: 'figma_run_script',
    description: 'Read a local .js / .fig.js file and execute it inside an open Figma file (with optional prepend_file like owner_guard.fig.js).',
    inputSchema: {
      type: 'object',
      properties: {
        script_path: { type: 'string', description: 'Path to the local JS file to run.' },
        label: { type: 'string', description: 'Short Russian label (defaults to script filename).' },
        target: TARGET_PROP,
        timeout_ms: { type: 'number', description: 'Timeout in ms (default 120000).' },
        out_dir: { type: 'string', description: 'Directory for saved exports.' },
        assets: { type: 'object', description: 'Map of { assetName: "path" } exposed in ASSETS.', additionalProperties: { type: 'string' } },
        prepend_file: { type: 'string', description: 'Optional JS file prepended before script_path.' },
        inline_images: { type: 'boolean', description: 'Attach exported PNG/JPG images <= 4 MB inline (default true).' },
      },
      required: ['script_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'figma_tree',
    description: 'Inspect the node hierarchy of a Figma node or the current page via h.tree.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: 'string', description: 'Optional node ID (defaults to currentPage).' },
        depth: { type: 'number', description: 'Child traversal depth (default 2).' },
        target: TARGET_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'figma_find',
    description: 'Find nodes on the current Figma page whose name contains the query string (case-insensitive).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring of node name.' },
        limit: { type: 'number', description: 'Max matches to return (default 50).' },
        target: TARGET_PROP,
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'figma_screenshot',
    description: 'Export a Figma node (or current selection) as PNG/JPG/SVG/PDF, save it to disk, and return its path + inline image for PNG/JPG <= 4 MB.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: 'string', description: 'Optional node ID (defaults to current selection[0]).' },
        format: { type: 'string', enum: ['PNG', 'JPG', 'SVG', 'PDF'], description: 'Export format (default PNG).' },
        scale: { type: 'number', description: 'Export scale for PNG/JPG (default 1).' },
        target: TARGET_PROP,
        out_dir: { type: 'string', description: 'Directory to save the exported file.' },
        inline_image: { type: 'boolean', description: 'Include inline image block for PNG/JPG <= 4 MB (default true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'figma_page',
    description: 'List all pages in the open Figma file, or switch to a named page.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Page name to switch to. Omit to list all pages.' },
        target: TARGET_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'figma_inspect',
    description: 'Inspect a node (CSS, annotations, dev resources), local variables, or local styles.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['node', 'variables', 'styles'], description: 'What to inspect (default "node").' },
        node_id: { type: 'string', description: 'Optional node ID for kind="node" (defaults to selection[0]).' },
        target: TARGET_PROP,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'figma_ui',
    description: 'Show, hide (background mode), compact, or expand the relate->-figma plugin window.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['show', 'hide', 'compact', 'full'], description: 'Target UI mode.' },
        target: TARGET_PROP,
      },
      required: ['mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'figma_checkpoint',
    description: 'Save a named checkpoint in Figma version history before risky edits.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Version history checkpoint title.' },
        target: TARGET_PROP,
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'figma_rest',
    description: 'Read-only GET request to the official Figma REST API (requires FIGMA_ACCESS_TOKEN or FIGMA_PAT env var).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Figma REST API path starting with /v1/ (e.g. /v1/files/<key>?depth=2).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

async function runPlugin(code, opts = {}) {
  const res = await relay.runCode(code, {
    label: opts.label,
    target: opts.target,
    timeout: opts.timeout_ms || 120000,
    assets: opts.assets,
    nowait: true,
  });
  return formatToolResult(res, opts.out_dir, opts.inline_images);
}

async function handleToolCall(name, args = {}) {
  if (name === 'figma_status') {
    const st = await relay.getStatus();
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({ ...st, restConfigured: Boolean(restToken()) }, null, 2),
      }],
    };
  }

  if (name === 'figma_eval') {
    const assets = loadAssets(args.assets);
    return runPlugin(args.code, {
      label: args.label || 'figma_eval',
      target: args.target,
      timeout_ms: args.timeout_ms,
      out_dir: args.out_dir,
      assets,
      inline_images: args.inline_images,
    });
  }

  if (name === 'figma_run_script') {
    const parts = [];
    if (args.prepend_file) parts.push(fs.readFileSync(args.prepend_file, 'utf8'));
    parts.push(fs.readFileSync(args.script_path, 'utf8'));
    const assets = loadAssets(args.assets);
    return runPlugin(parts.join('\n'), {
      label: args.label || path.basename(args.script_path),
      target: args.target,
      timeout_ms: args.timeout_ms,
      out_dir: args.out_dir,
      assets,
      inline_images: args.inline_images,
    });
  }

  if (name === 'figma_tree') {
    const depth = typeof args.depth === 'number' ? args.depth : 2;
    const code = args.node_id
      ? `const n = await figma.getNodeByIdAsync(${JSON.stringify(args.node_id)}); if (!n) throw new Error('node not found: ' + ${JSON.stringify(args.node_id)}); return h.tree(n, ${depth});`
      : `return h.tree(figma.currentPage, ${depth});`;
    return runPlugin(code, { label: 'Читаю дерево слоёв', target: args.target, inline_images: false });
  }

  if (name === 'figma_find') {
    const limit = typeof args.limit === 'number' ? args.limit : 50;
    const code = `return h.find(${JSON.stringify(args.query)}, ${limit});`;
    return runPlugin(code, { label: 'Ищу слои: ' + String(args.query).slice(0, 30), target: args.target, inline_images: false });
  }

  if (name === 'figma_screenshot') {
    const format = String(args.format || 'PNG').toUpperCase();
    const scale = typeof args.scale === 'number' ? args.scale : 1;
    const code = args.node_id
      ? `const n = await figma.getNodeByIdAsync(${JSON.stringify(args.node_id)}); if (!n) throw new Error('node not found: ' + ${JSON.stringify(args.node_id)}); return h.export(n, ${JSON.stringify({ format, scale })});`
      : `return h.export(null, ${JSON.stringify({ format, scale })});`;
    return runPlugin(code, {
      label: `Экспорт ${format}`,
      target: args.target,
      out_dir: args.out_dir,
      inline_images: args.inline_image !== false,
    });
  }

  if (name === 'figma_page') {
    if (!args.name) {
      return runPlugin('return { current: figma.currentPage.name, pages: h.pages() };', {
        label: 'Список страниц',
        target: args.target,
        inline_images: false,
      });
    }
    const code = `const p = await h.page(${JSON.stringify(args.name)}); return { id: p.id, name: p.name };`;
    return runPlugin(code, {
      label: 'Страница: ' + String(args.name).slice(0, 30),
      target: args.target,
      inline_images: false,
    });
  }

  if (name === 'figma_inspect') {
    const kind = args.kind || 'node';
    if (kind === 'variables') {
      return runPlugin('return h.variables();', { label: 'Читаю переменные', target: args.target, inline_images: false });
    }
    if (kind === 'styles') {
      return runPlugin('return h.styles();', { label: 'Читаю стили', target: args.target, inline_images: false });
    }
    const code = args.node_id
      ? `const n = await figma.getNodeByIdAsync(${JSON.stringify(args.node_id)}); if (!n) throw new Error('node not found: ' + ${JSON.stringify(args.node_id)}); return h.inspect(n);`
      : 'return h.inspect();';
    return runPlugin(code, { label: 'Инспектирую узел', target: args.target, inline_images: false });
  }

  if (name === 'figma_ui') {
    const code = `return h.ui(${JSON.stringify(args.mode)});`;
    return runPlugin(code, { label: 'Режим окна: ' + args.mode, target: args.target, inline_images: false });
  }

  if (name === 'figma_checkpoint') {
    const code = `return await h.checkpoint(${JSON.stringify(args.title)});`;
    return runPlugin(code, { label: 'Чекпоинт: ' + String(args.title).slice(0, 30), target: args.target, inline_images: false });
  }

  if (name === 'figma_rest') {
    const tok = restToken();
    if (!tok) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: 'FIGMA_ACCESS_TOKEN (or FIGMA_PAT) is not set. Set FIGMA_ACCESS_TOKEN in your MCP server env and restart the MCP client if you want read-only REST API calls without opening the plugin.',
        }],
      };
    }
    const reqPath = String(args.path || '');
    if (!reqPath.startsWith('/v1/')) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'figma_rest only allows read-only GET paths starting with /v1/.' }],
      };
    }
    const resp = await fetch('https://api.figma.com' + reqPath, {
      method: 'GET',
      headers: { 'X-Figma-Token': tok },
    });
    const text = await resp.text();
    return {
      isError: !resp.ok,
      content: [{ type: 'text', text: resp.ok ? text : `HTTP ${resp.status}: ${text}` }],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id and must not receive a response.
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion = (params && params.protocolVersion) || '2025-06-18';
      return replyResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'figma-bridge', version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }

    if (method === 'ping') {
      return replyResult(id, {});
    }

    if (method === 'tools/list') {
      return replyResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const res = await handleToolCall(toolName, toolArgs);
        return replyResult(id, res);
      } catch (err) {
        return replyResult(id, {
          isError: true,
          content: [{ type: 'text', text: String((err && err.stack) || (err && err.message) || err) }],
        });
      }
    }

    if (method === 'resources/list') {
      return replyResult(id, { resources: [] });
    }

    if (method === 'prompts/list') {
      return replyResult(id, { prompts: [] });
    }

    return replyError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    return replyError(id, -32603, String((err && err.message) || err));
  }
}

function startServer() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        log(`invalid JSON on stdin: ${e.message}`);
        continue;
      }
      handleMessage(msg).catch((e) => log(`unhandled error: ${e && e.message}`));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}
