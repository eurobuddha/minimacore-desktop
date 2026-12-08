/*
 * config-keys-test.cjs — every key the renderer persists must be declared in main/config.js DEFAULTS.
 *
 * THE BUG THIS EXISTS FOR (0.16.97 → 0.16.99). config.save() gained an allowlist that drops any key not in
 * DEFAULTS. `casinoDollar` had lived in the renderer since 0.16.37 and was never mirrored into DEFAULTS, so
 * the Casino MINIMA↔MxUSD toggle went dead: the patch was dropped, save() returned the UNCHANGED config, the
 * renderer reassigned CFG from that return value (wiping its optimistic flip) and repainted the old label.
 * Nothing threw, nothing logged — a config bug that looked exactly like a broken button.
 *
 * The allowlist is worth keeping (it coerces types and range-checks basePort/heapMb), but it is only safe if
 * it is COMPLETE. This test keeps it complete by construction rather than by memory.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const configSrc = fs.readFileSync(path.join(ROOT, 'main/config.js'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');

/** The DEFAULTS object literal in main/config.js → its top-level key names. */
function defaultsKeys() {
  const start = configSrc.indexOf('const DEFAULTS');
  assert.ok(start >= 0, 'main/config.js must declare const DEFAULTS');
  const open = configSrc.indexOf('{', start);
  return new Set(topLevelKeys(braceBlock(configSrc, open)));
}

/** From the '{' at `open`, return the balanced block including both braces. */
function braceBlock(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(open, i + 1); }
  }
  throw new Error('unbalanced braces from offset ' + open);
}

/** Top-level `name:` keys of an object-literal block, ignoring nested objects, comments and strings. */
function topLevelKeys(block) {
  const body = block.slice(1, -1);
  const keys = [];
  let depth = 0, i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '/' && body[i + 1] === '/') { const nl = body.indexOf('\n', i); i = nl < 0 ? body.length : nl; continue; }
    if (c === '/' && body[i + 1] === '*') { const end = body.indexOf('*/', i); i = end < 0 ? body.length : end + 2; continue; }
    if (c === '"' || c === "'" || c === '`') { const q = c; i++; while (i < body.length && body[i] !== q) { if (body[i] === '\\') i++; i++; } i++; continue; }
    if (c === '{' || c === '[' || c === '(') { depth++; i++; continue; }
    if (c === '}' || c === ']' || c === ')') { depth--; i++; continue; }
    if (depth === 0) {
      const m = /^([A-Za-z_$][\w$]*)\s*:/.exec(body.slice(i));
      if (m) { keys.push(m[1]); i += m[0].length; continue; }
    }
    i++;
  }
  return keys;
}

/**
 * Every key renderer/app.js tries to persist, across the three shapes actually in use:
 *   api.saveConfig({ … })       — object literal, the common case
 *   const patch = { … } … saveConfig(patch)   — the first-run wizard
 *   CFG.<key> = …               — the optimistic local flip that precedes a save (this is what catches
 *                                 casinoDollar, whose saveConfig literal names it too, but which would be
 *                                 caught here even if the call site were indirect)
 */
function rendererKeys() {
  const keys = new Set();

  for (const m of rendererSrc.matchAll(/saveConfig\(\s*/g)) {
    const at = m.index + m[0].length;
    if (rendererSrc[at] === '{') { topLevelKeys(braceBlock(rendererSrc, at)).forEach(k => keys.add(k)); continue; }
    const id = /^([A-Za-z_$][\w$]*)/.exec(rendererSrc.slice(at));
    if (!id) continue;
    // an identifier: find the nearest preceding `const <id> = {` and read that literal
    const decl = rendererSrc.lastIndexOf('const ' + id[1] + ' = {', at);
    if (decl < 0) continue;
    topLevelKeys(braceBlock(rendererSrc, rendererSrc.indexOf('{', decl))).forEach(k => keys.add(k));
  }

  for (const m of rendererSrc.matchAll(/\bCFG\.([A-Za-z_$][\w$]*)\s*=[^=]/g)) keys.add(m[1]);

  return keys;
}

test('every config key the renderer persists is declared in DEFAULTS', () => {
  const defaults = defaultsKeys();
  const used = rendererKeys();

  assert.ok(defaults.size > 10, 'sanity: DEFAULTS parsed (' + defaults.size + ' keys)');
  assert.ok(used.size > 5, 'sanity: renderer keys parsed (' + used.size + ' keys)');

  const missing = [...used].filter(k => !defaults.has(k)).sort();
  assert.deepStrictEqual(missing, [],
    'These keys are written by renderer/app.js but are NOT in main/config.js DEFAULTS, so config.save() ' +
    'silently DROPS them and the setting can never persist: ' + missing.join(', ') +
    '\nAdd each to DEFAULTS (that is the whole fix — see the 0.16.99 casinoDollar regression).');
});

test('the keys this regression was about are present', () => {
  const defaults = defaultsKeys();
  // Named explicitly so a future tidy-up of DEFAULTS cannot quietly drop one. (casinoDollar, the one that broke, and the other
  // casino keys left DEFAULTS with P2P Chance in 0.18.318; nothing in the renderer writes them any more.)
  for (const k of ['theme', 'labels', 'openAtLogin']) {
    assert.ok(defaults.has(k), 'DEFAULTS must declare ' + k);
  }
});

// ---- 0.18.232 (as Pandamonium Desktop 0.19.301): MDS never reaches the node through saved settings. CHANGED on purpose, 0.18.385
// (review R1): -rescuenode is never a saved setting at all, safe or not; the app passes it for the one start that rebuilds the chain ----
test("saved settings: an mds* param never reaches the node, and -rescuenode is never stored or passed (the app's own, for one start)", () => {
  const os = require("node:os"), Module = require("node:module"), DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-rescue-")), real = Module._load;
  Module._load = function (r, parent) { if (r === "electron" && parent && /[\\/]main[\\/]config\.js$/.test(parent.filename)) return { app: { getPath: () => DIR }, safeStorage: { isEncryptionAvailable: () => false } }; return real.apply(this, arguments); };
  try {
    delete require.cache[require.resolve("../main/config.js")]; const config = require("../main/config.js");
    fs.writeFileSync(path.join(DIR, "config.json"), JSON.stringify({ params: { mdsenable: true, mdspassword: "x", rescuenode: "h.example:9001 phrase:a b c" } }));
    const p = config.effectiveParams();
    assert.equal(Object.keys(p).some(k => /^mds/i.test(k)), false); assert.ok(!p.rescuenode, "an unsafe rescue node is never passed (an empty value is not passed to the node; CHANGED on purpose, 0.18.251: load() drops it)");
    for (const v of ["h.example:9001 phrase:a", "h.example", "h:9001;quit", '"h:1"', "megammr.example:9001"]) {
      config.save({ params: { rescuenode: v } });
      assert.equal(config.effectiveParams().rescuenode, undefined, v); assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).params.rescuenode, undefined, v);
    }
    assert.throws(() => config.save({ extraArgs: '-test "-rescuenode" h:1' }), /-rescuenode cannot be set in the extra arguments\. The app sets it itself/);
  } finally { Module._load = real; delete require.cache[require.resolve("../main/config.js")]; fs.rmSync(DIR, { recursive: true, force: true }); }
});

// ---- 0.18.251: an invalid -rescuenode saved by an older version is dropped at load, so the saves that send the whole params work.
// 0.18.385 (review R1): any saved -rescuenode is dropped at load (it is not a parameter any more), so the log line is gone ----
test("a saved -rescuenode is dropped at load, never passed to the node, and the next whole-params save works and leaves none on disk", () => {
  const os = require("node:os"), Module = require("node:module"), DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cfg-rescue2-")), real = Module._load;
  Module._load = function (r, parent) { if (r === "electron" && parent && /[\\/]main[\\/]config\.js$/.test(parent.filename)) return { app: { getPath: () => DIR }, safeStorage: { isEncryptionAvailable: () => false } }; return real.apply(this, arguments); };
  const warn = console.warn, said = []; console.warn = (l) => said.push(String(l));
  try {
    delete require.cache[require.resolve("../main/config.js")]; const config = require("../main/config.js");
    fs.writeFileSync(path.join(DIR, "config.json"), JSON.stringify({ params: { rescuenode: "h.example:9001 phrase:a b c", server: false } }));
    const c = config.load(); assert.equal(c.params.rescuenode, undefined, "dropped"); assert.ok(!config.effectiveParams().rescuenode, "never passed");
    const saved = config.save({ contribute: true, params: Object.assign({}, config.load().params, { server: true }) });   // Contribute sends the whole params
    assert.equal(saved.params.server, true); assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, "config.json"), "utf8")).params.rescuenode, undefined, "cleared on disk by the save");
  } finally { console.warn = warn; Module._load = real; delete require.cache[require.resolve("../main/config.js")]; fs.rmSync(DIR, { recursive: true, force: true }); }
});
