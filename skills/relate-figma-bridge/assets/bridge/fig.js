'use strict';
// Agent CLI for the relate→←figma bridge (auto-starts server.js if needed).
//   node fig.js status
//   node fig.js files
//   node fig.js eval "return h.tree(figma.currentPage, 1)" [--target "Proto"]
//   node fig.js run script.js [--target "Proto"] [--out dir] [--timeout ms] [--label "what this does"] [--asset logo=logo.png ...]
// Code runs as the body of an async function with `figma` and `h` (helpers) in scope; `return` sends data back.
// Any { __png } / { __file } in the result (h.png, h.export) is saved to --out and replaced by its path.
// --asset files arrive as base64 strings in ASSETS.<name>, e.g. h.imageFill(ASSETS.logo).
const fs = require('fs');
const path = require('path');
const { DEFAULT_OUT_DIR, getStatus, runCode, saveExportedFiles } = require('./relay_client');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};

const outDir = opt('--out', DEFAULT_OUT_DIR);
const timeout = opt('--timeout', '120000');
const label = opt('--label', null);
const target = opt('--target', null);
const assets = {};
for (let a = opt('--asset', null); a; a = opt('--asset', null)) {
  const eq = a.indexOf('=');
  if (eq < 1) throw new Error(`--asset wants name=path, got "${a}"`);
  assets[a.slice(0, eq)] = fs.readFileSync(a.slice(eq + 1)).toString('base64');
}
const [cmd, arg] = args;

async function main() {
  if (cmd === 'status') {
    console.log(JSON.stringify(await getStatus(), null, 2));
    return;
  }
  if (cmd === 'files') {
    const st = await getStatus();
    console.log(JSON.stringify(st.files || [], null, 2));
    return;
  }
  let code;
  if (cmd === 'eval') code = arg;
  else if (cmd === 'run') code = fs.readFileSync(arg, 'utf8');
  else throw new Error('usage: node fig.js status | files | eval "<code>" | run <file.js> [--target name|key|url|id] [--out dir] [--timeout ms] [--label text] [--asset name=path]');

  // The plugin window shows this label while the job runs.
  const shown = label || (cmd === 'run' ? path.basename(arg) : String(arg).replace(/\s+/g, ' ').slice(0, 60));
  const res = await runCode(code, { timeout: Number(timeout), label: shown, target, assets });
  if (res.ok) res.value = saveExportedFiles(res.value, outDir, Date.now()).value;
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
