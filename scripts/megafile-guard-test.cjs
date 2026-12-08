// Second review of Resync from a MegaMMR file (0.19.391+): while an import, a restore, a MegaMMR switch or a resync runs, nothing else
// stops, restarts or resets the node or changes how it starts; Quit asks first. main.js is read with the TypeScript parser and its own
// functions are run over stand-ins (as scripts/inflight-test.cjs does).
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, ".."), read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const ts = require("typescript");

/** main.js's ipcMain handlers by name, and its top-level declarations (functions and consts) by name, as source text. */
function mainParts() {
  const src = read("main/main.js"), sf = ts.createSourceFile("main.js", src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS), calls = {}, decl = {};
  const walk = (n) => { if (ts.isCallExpression(n) && n.expression.getText(sf) === "ipcMain.handle" && ts.isStringLiteral(n.arguments[0])) calls[n.arguments[0].text] = n.getText(sf); ts.forEachChild(n, walk); };
  walk(sf);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) decl[st.name.text] = st.getText(sf);
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) decl[d.name.text] = st.getText(sf);
  }
  return { src, calls, decl };
}

test("M1: while an import or a resync runs, Stop, Restart, Start, the node kind, Startup Params, the Terminal's stopping commands are refused with the plain reason", async () => {
  const { calls, decl } = mainParts(), MF = require("../main/megammrfile.js");
  for (const n of ["mayStop", "guardStop", "nodeBusy", "notBusy", "NODE_START_KEYS", "saveConfigPatch"]) assert.ok(decl[n], "main.js declares " + n);
  const run = (env) => new Function("env", "with (env) { " + ["mayStop", "guardStop", "nodeBusy", "notBusy", "NODE_START_KEYS", "saveConfigPatch"].map(n => decl[n]).join("\n") +
    "\n return { mayStop, guardStop, saveConfigPatch }; }")(env);
  for (const [busy, resyncing] of [[true, false], [false, true], [false, false]]) {
    const did = [];
    const env = { megafile: { busy: () => busy }, node: { resyncing }, require: (m) => (m === "./megammrfile" ? MF : require(m)), stopGuard: { pass: async () => { did.push("asked"); return true; } },
      config: { save: (p) => { did.push("save " + Object.keys(p).join(",")); return {}; } }, nativeTheme: {}, reserveMode: () => {}, loginitem: {}, app: {}, firstRunOpen: null };
    const f = run(env), refused = busy || resyncing;
    if (refused) {
      await assert.rejects(f.mayStop("ACK", "restart"), { message: MF.BUSY }, "mayStop");
      assert.throws(() => f.saveConfigPatch({ params: { megammr: false } }), { message: MF.BUSY }, "Startup Params");
      assert.throws(() => f.saveConfigPatch({ heapMb: 4096 }), { message: MF.BUSY });
      f.saveConfigPatch({ megammrHost: "h:9001" }); f.saveConfigPatch({ labels: {} });   // nothing about how the node starts: saved
      assert.deepEqual(did, ["save megammrHost", "save labels"], "the guard was never asked, nothing of the node's start saved");
      await f.guardStop(); assert.equal(did.at(-1), "asked", "the flow's own stops (inside its exclusive) ask the stop guard alone");
    } else { await f.mayStop("ACK", "restart"); f.saveConfigPatch({ params: { megammr: true } }); assert.deepEqual(did, ["asked", "save params"]); }
  }
  // every handler that stops, restarts or (re)starts the node goes through mayStop or notBusy; only the flow's own two use guardStop
  for (const n of ["mcd:nodeRestart", "mcd:nodeStop", "mcd:nodeReclaim", "mcd:setNodeKind", "mcd:chatApplyBackup"]) assert.ok(/await mayStop\(/.test(calls[n]) && !/guardStop/.test(calls[n]), n);
  assert.ok(/notBusy\(\); await node\.start\(\)/.test(calls["mcd:nodeStart"]), "Start");
  assert.ok(calls["mcd:cmd"].includes("if (restore.isResync(command)) { await mayStop();") && calls["mcd:cmd"].includes("if (stops) await mayStop();"), "the Terminal's resync, reset, quit and import");
  assert.ok(calls["mcd:restoreBackup"].includes("run: async (c) => { await guardStop(); return held(() => copyFirst((own) => runResync(c, own))); }"), "the restore inside its own exclusive (CHANGED on purpose, 0.20.65: the data folder copied aside first)");
  assert.ok(/mayStop: \(\) => guardStop\(\)/.test(decl.megafile), "the import inside its own exclusive");
  assert.ok(/label: lang\.t\("Restart node"\), click: \(\) => \{ mayStop\(\)/.test(read("main/main.js")), "the tray's Restart node");
});

test("M1: Quit during an import asks first, Stay open the default; a quit the system asked for is not held", () => {
  const { src } = mainParts();
  const q = src.slice(src.indexOf('app.on("before-quit"'));
  const order = ['quitAsking = true;', 'if (busyNow && !systemQuit.on())', 'buttons: [lang.t("Quit anyway"), lang.t("Stay open")], defaultId: 1, cancelId: 1',
    'message: busyNow === "import" ? lang.t("A MegaMMR import is running")', 'if (r.response !== 0 && !systemQuit.on()) { quitAsking = false; return; }', "inflight.decideQuit(", "await node.stop()"].map(x => q.indexOf(x));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1])), "asked before anything is stopped: " + order);
  assert.ok(/IMPORT_QUIT_WARNING = N_\("Quitting now leaves the chain half-replaced\. Your funds are safe, but the balance will be incomplete until Resync node \(Backup & Recovery\) has run\."\)/.test(src));
});

test("M1: the import says it is running in the node's status, and the window disables Stop, Restart, Startup Params and Backup & Recovery's node rows meanwhile", async () => {
  const MF = require("../main/megammrfile.js"), seen = [];
  const node = { resyncing: false, emit: (ev, s) => seen.push(ev + ":" + s.megafileBusy), snapshot() { return { megafileBusy: this.megafileBusy || "" }; } };
  const mf = MF.create({ node });
  let inside; await mf.exclusive("import", async () => { inside = [mf.busyWhat(), node.megafileBusy]; });
  assert.deepEqual(inside, ["import", "import"]); assert.deepEqual(seen, ["status:import", "status:"]); assert.equal(mf.busyWhat(), "");
  const nm = read("main/node-manager.js");
  const snapshot = nm.slice(nm.indexOf("  snapshot() {")).split("\n  }")[0];
  assert.match(snapshot, /resyncing: !!this\.resyncing\b/);
  assert.match(snapshot, /megafileBusy: this\.megafileBusy \|\| ""/);
  const app = read("renderer/app.js");
  assert.ok(app.includes("const nodeBusyNow = () => !!(LAST_STATUS && (LAST_STATUS.resyncing || LAST_STATUS.megafileBusy || (LAST_STATUS.rescue && LAST_STATUS.rescue.active)));"));
  for (const id of ["nRestart", "nReclaim", "nMegaOff", "nContrib", "pSave", "pSaveRestart"]) assert.ok(new RegExp('id="' + id + '"\\$\\{busyAttr\\(\\)\\}').test(app), id + " disabled while busy");
  assert.ok(app.includes('(page === "megafile" && importing) || (page === "resync" && !!hostProgress)'), "only recovery progress pages bypass the busy state");
  assert.ok(/data-bk="\$\{r\[0\]\}"\$\{nodeBusyNow\(\) && !\/\^\(chat\|mail\|create\)\$\/\.test\(r\[0\]\) && !canReadProgress\(r\[0\]\) \? busyAttr\(\)/.test(app), "Backup & Recovery: Restore, Resync, Rebuild, Turn MegaMMR off (the import's own row leads back to its progress)");
  assert.ok(/if \(wasBusy !== nodeBusyNow\(\) && activeView === "backup" && BK_PAGE === ""\) renderBackup\(\);/.test(app), "the rows follow it");
});

test("main.js gives main/megammrfile.js everything it reads (a comment placed mid-line once hid fs, totalmem and platform)", () => {
  const src = read("main/main.js"), sf = ts.createSourceFile("main.js", src, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  let props = null;
  const walk = (n) => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "megafile" && n.initializer && ts.isCallExpression(n.initializer)) props = n.initializer.arguments[0].properties.map(p => p.name.getText(sf)); ts.forEachChild(n, walk); };
  walk(sf);
  for (const k of ["node", "config", "status", "call", "imports", "mayStop", "held", "runResync", "work", "holdEngines", "releaseEngines", "fs", "totalmem", "platform", "log", "sleep", "upMs"]) assert.ok(props && props.includes(k), "megafile is given " + k + ": " + props);
});

test("third review: the Terminal's megammr*, archive, backup and restore wait while one runs; Quit says what a quit then leaves; refusals are said, not swallowed", async () => {
  const { src, calls, decl } = mainParts(), MF = require("../main/megammrfile.js"), G = require("../main/seedgate.js"), V = require("../main/cmdverb.js");
  assert.ok(decl.busyRefusal, "main.js declares busyRefusal");
  for (const busy of [true, false]) {
    const f = new Function("nodeBusy", "cmdverb", "require", decl.busyRefusal + "; return busyRefusal;")(() => busy, V, (m) => (m === "./megammrfile" ? MF : require(m)));
    for (const c of ["megammr action:import file:\"/a.mmr\"", "megammrsync action:resync host:h:9001", "archive action:export", "backup password:abc", "restore file:/x.bak password:abc", "status;megammr", " MEGAMMR action:info"]) assert.equal(f(c), busy ? MF.BUSY : "", c);
    for (const c of ["status", "balance", "send amount:1 address:0xA"]) assert.equal(f(c), "", c);
  }
  await assert.rejects(G.checkCommand("archive action:export", { busy: () => MF.BUSY, running() {} }), { message: MF.BUSY });
  assert.ok(/seedgate\.setBusyCheck\(busyRefusal\);/.test(src) && /await seedgate\.checkCommand\(command, \{/.test(calls["mcd:cmd"]), "every Terminal command passes checkCommand, which asks it");
  G.setBusyCheck(() => MF.BUSY); await assert.rejects(G.checkCommand("megammr action:info", { running() {} }), { message: MF.BUSY }); G.setBusyCheck(null);
  const q = src.slice(src.indexOf('app.on("before-quit"'));
  assert.ok(/const busyNow = megafile\.busyWhat\(\) \|\| \(node\.resyncing \? "resync" : ""\);/.test(q) && /half = busyNow === "import" && m && m\.stage === "importing"/.test(q) && /detail: lang\.t\(half \? IMPORT_QUIT_WARNING : done \? IMPORT_QUIT_RESTART : busyNow === "import" \? IMPORT_QUIT_EARLY : BUSY_QUIT_WARNING\)/.test(q), "a resync, a restore and Turn off ask too, in words that fit");
  assert.ok(/IMPORT_QUIT_EARLY = N_\("The import has not replaced anything yet\. Quitting now stops it; the node keeps its chain\."\)/.test(src));
  assert.ok(/click: \(\) => \{ mayStop\(\)\.then\(\(\) => held\(\(\) => node\.restart\(\)\)\)\.catch\(\(e\) => trayRefused\(e\)\); \}/.test(src) && /function trayRefused\(e\)/.test(src), "the tray's refusal is shown");
  const app = read("renderer/app.js"); assert.ok(/api\.nodeStart\(\)\.catch\(e => toast\(ipcError\(e\), "err"\)\);/.test(app), "Start node's refusal is said");
  assert.ok(!/wwEnableMegammr/.test(read("scripts/dev-preview/stub.js")), "the dev preview's stub of a removed call is gone");
});
