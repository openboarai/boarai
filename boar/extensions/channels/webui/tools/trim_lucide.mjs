// Trim static/js/lucide.js to only the icons the WebUI actually references.
//
// The full bundle ships ~1500 icons (611KB); the UI uses ~100. This script
// extracts every icon name reachable from the UI source (static attributes,
// :data-lucide binding literals, icon-map string literals, avatar literals),
// resolves them against the real registry, and rewrites the bundle keeping
// only those declarations + dictionary entries. Unresolvable candidates are
// reported; a candidate that looks like an icon name but is NOT in the
// registry fails the build (that would be a silent missing-icon regression).
//
// Usage (from repo root or anywhere; paths are absolute):
//   node boar/extensions/channels/webui/tools/trim_lucide.mjs [--check]
//   --check: verify the current lucide.js already covers all used icons
//            (no rewrite); exits non-zero on a miss.
//
// The original full bundle is backed up OUTSIDE the repo (temp/lucide.full.js)
// before the first rewrite; the trimmed output keeps the same UMD shape and
// export names (createElement / createIcons / icons), so app.js and every
// <script> consumer work unchanged.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEBUI = join(HERE, '..');
const STATIC = join(WEBUI, 'static');
const LUCIDE = join(STATIC, 'js', 'lucide.js');
const BACKUP = 'd:/BoarAI_project/temp/lucide.full.js';
const CHECK_ONLY = process.argv.includes('--check');

// ── collect UI source ─────────────────────────────────────────────────────
function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (e === 'node_modules') continue;
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (/\.(html|js)$/.test(e) && e !== 'lucide.js' && !/^vue|^marked/.test(e)) out.push(p);
  }
  return out;
}
const files = walk(STATIC);
const src = files.map((f) => readFileSync(f, 'utf8')).join('\n');
console.log(`scanned ${files.length} source files`);

// ── extract candidate icon names ──────────────────────────────────────────
const candidates = new Set();

// 1) static attributes: data-lucide="kebab-name"
for (const m of src.matchAll(/(?<!:)data-lucide="([a-z0-9][a-z0-9-]*)"/g)) candidates.add(m[1]);

// 2) literals inside :data-lucide="..." binding expressions (ternaries etc.)
for (const m of src.matchAll(/:data-lucide="([^"]*)"/g)) {
  for (const lit of m[1].matchAll(/'([a-z0-9][a-z0-9-]*)'/g)) candidates.add(lit[1]);
}

// 3) string literals on lines mentioning icon/avatar (icon maps, data arrays
//    like lang.icon, tab.icon, agent avatars). Conservative superset: any
//    kebab/lowercase literal on such a line; non-icon strings simply fail
//    registry resolution and are dropped.
for (const line of src.split('\n')) {
  if (!/icon|avatar/i.test(line)) continue;
  for (const m of line.matchAll(/['"`]([a-z0-9][a-z0-9-]{1,40})['"`]/g)) candidates.add(m[1]);
}

// 4) curated safety net: names that can arrive from server/config data and
//    never appear as literals in the UI source.
const EXTRA = ['bot', 'cpu', 'sparkles', 'terminal', 'wrench', 'book-open', 'puzzle',
  'shield', 'globe', 'user', 'users', 'send', 'copy', 'check', 'x', 'alert-circle',
  'alert-triangle', 'check-circle', 'info', 'loader-circle'];
for (const n of EXTRA) candidates.add(n);

console.log(`candidate names: ${candidates.size}`);

// ── load the full registry ────────────────────────────────────────────────
const full = readFileSync(LUCIDE, 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', 'document', full)(mod, mod.exports, undefined, undefined);
const registry = mod.exports.icons || {};

const toCamelCase = (s) => s.replace(/^([A-Z])|[\s-_]+(\w)/g, (_, p1, p2) => (p2 ? p2.toUpperCase() : p1.toLowerCase()));
const toPascalCase = (s) => { const c = toCamelCase(s); return c.charAt(0).toUpperCase() + c.slice(1); };

// Resolve candidates. A candidate that matches the shape of a static
// data-lucide name but is absent from the registry is a hard error (it means
// the UI references an icon this lucide version does not have — better to
// fail loudly here than silently in the browser).
const neededKeys = new Set();   // dictionary keys (PascalCase or alias) to keep
const neededVars = new Set();   // backing const names to keep
for (const cand of candidates) {
  const pascal = toPascalCase(cand);
  if (registry[pascal]) {
    neededKeys.add(pascal);
    continue;
  }
  // exact key match (alias stored verbatim, e.g. mixed case)
  if (registry[cand]) { neededKeys.add(cand); continue; }
}

// Dictionary text: `Key: Value,` lines inside iconAndAliases. Keep needed
// keys AND resolve their backing variable names.
const dictStart = full.indexOf('var iconAndAliases = ');
if (dictStart < 0) { console.error('FAIL: iconAndAliases dictionary not found'); process.exit(1); }
const dictEnd = full.indexOf('});', dictStart);
const dictText = full.slice(dictStart, dictEnd + 3);
const keptEntries = [];
for (const line of dictText.split('\n')) {
  const m = line.match(/^\s{4}([A-Za-z0-9]+): ([A-Za-z0-9]+),?\s*$/);
  if (!m) continue;
  if (neededKeys.has(m[1])) {
    keptEntries.push({ key: m[1], varName: m[2], line });
    neededVars.add(m[2]);
  }
}
console.log(`icons kept: ${keptEntries.length} / registry ${Object.keys(registry).length}`);

if (CHECK_ONLY) {
  // Verify every STATIC data-lucide attribute resolves (dynamic candidates
  // may legitimately be non-icons; static ones must all resolve).
  const misses = [];
  for (const m of src.matchAll(/(?<!:)data-lucide="([a-z0-9][a-z0-9-]*)"/g)) {
    if (!registry[toPascalCase(m[1])]) misses.push(m[1]);
  }
  if (misses.length) {
    console.error('FAIL: static data-lucide names missing from registry:', [...new Set(misses)].join(', '));
    process.exit(1);
  }
  console.log('CHECK OK: all static data-lucide names resolve in the current bundle');
  process.exit(0);
}

// ── rewrite the bundle ────────────────────────────────────────────────────
// Structure: header (UMD + helpers) | const <Icon> = [...] declarations |
// iconAndAliases dictionary | exports.* lines | UMD tail.
const declStart = full.indexOf('  const AArrowDown = [');
if (declStart < 0) { console.error('FAIL: first icon declaration not found'); process.exit(1); }
const header = full.slice(0, declStart);
const tail = full.slice(dictEnd + 3);

// Extract declarations of the needed backing variables. Declarations come in
// two shapes: multi-line `const X = [\n...\n  ];` and single-line
// `const X = [["path", {…}]];`. Bracket-balance scanning handles both (a
// naive '\n  ];' search over-runs single-liners into the next declaration).
const decls = [];
const seenVars = new Set();
for (const v of [...neededVars].sort()) {
  if (seenVars.has(v)) continue;
  const startMark = `  const ${v} = [`;
  const s = full.indexOf(startMark, declStart);
  if (s < 0 || s > dictStart) { console.error(`FAIL: declaration for ${v} not found`); process.exit(1); }
  // Walk from the first '[' after 'const X = ' and stop when depth returns 0.
  let i = s + startMark.length - 1; // at '['
  let depth = 0;
  for (; i < dictStart; i++) {
    const c = full[i];
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) { i++; break; } }
  }
  if (depth !== 0) { console.error(`FAIL: unbalanced brackets in declaration for ${v}`); process.exit(1); }
  // Include the trailing ';' when present.
  if (full[i] === ';') i++;
  decls.push(full.slice(s, i));
  seenVars.add(v);
}

const newDict = '  var iconAndAliases = /*#__PURE__*/Object.freeze({\n    __proto__: null,\n'
  + keptEntries.map((e) => `    ${e.key}: ${e.varName},`).join('\n')
  + '\n  });';

// Exports: keep the runtime helpers; drop per-icon named exports (nothing in
// the UI imports them — app.js only uses lucide.icons + lucide.createElement).
const keptExports = [
  '  exports.createElement = createElement;',
  '  exports.createIcons = createIcons;',
  '  exports.icons = iconAndAliases;',
];

// The `createIcons` runtime helper lives BETWEEN the iconAndAliases dictionary
// and the exports block; the rewrite drops that section, so the helper must be
// extracted and re-emitted before the exports reference it. It uses destructured
// default params `({ icons = iconAndAliases, … }) => {…}`, so brace-balancing
// from the first '{' stops inside the param list — slice to the first
// `exports.` line instead (createIcons is the last helper before it).
const ciStart = full.indexOf('  const createIcons = ', dictEnd);
if (ciStart < 0) { console.error('FAIL: createIcons helper not found after dictionary'); process.exit(1); }
const exportsStart = full.indexOf('\n  exports.', ciStart);
if (exportsStart < 0) { console.error('FAIL: exports block not found after createIcons'); process.exit(1); }
const createIconsSrc = full.slice(ciStart, exportsStart).trimEnd();

const out = header
  + decls.join('\n\n') + '\n\n'
  + createIconsSrc + '\n\n'
  + newDict + '\n\n'
  + keptExports.join('\n') + '\n\n}));\n';

// ── validate the trimmed bundle before replacing ─────────────────────────
if (process.env.TRIM_DUMP) writeFileSync(process.env.TRIM_DUMP, out, 'utf8');
const tmod = { exports: {} };
new Function('module', 'exports', 'self', 'document', out)(tmod, tmod.exports, undefined, undefined);
const trimmed = tmod.exports.icons || {};
if (typeof tmod.exports.createElement !== 'function') { console.error('FAIL: trimmed bundle lost createElement'); process.exit(1); }
let misses = 0;
for (const e of keptEntries) {
  if (!trimmed[e.key]) { console.error(`FAIL: ${e.key} missing from trimmed icons`); misses++; }
}
for (const m of src.matchAll(/(?<!:)data-lucide="([a-z0-9][a-z0-9-]*)"/g)) {
  if (!trimmed[toPascalCase(m[1])]) { console.error(`FAIL: static name ${m[1]} unresolved after trim`); misses++; }
}
if (misses) process.exit(1);

// Backup the full bundle outside the repo (first run only; never overwrite a
// backup with an already-trimmed file).
if (!existsSync(BACKUP)) {
  mkdirSync(dirname(BACKUP), { recursive: true });
  copyFileSync(LUCIDE, BACKUP);
  console.log(`full bundle backed up to ${BACKUP}`);
} else {
  const bakSize = statSync(BACKUP).size;
  if (bakSize < 300 * 1024) { console.error(`FAIL: backup ${BACKUP} looks trimmed (${bakSize}B); refusing`); process.exit(1); }
}

writeFileSync(LUCIDE, out, 'utf8');
console.log(`trimmed: ${(full.length / 1024).toFixed(0)}KB -> ${(out.length / 1024).toFixed(0)}KB, ${keptEntries.length} icons`);
console.log('TRIM OK: all static + dictionary-resolved names verified in the trimmed bundle');
