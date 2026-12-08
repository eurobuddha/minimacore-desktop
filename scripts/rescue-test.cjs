// RECOVER WITH THE NODE OFF (0.18.384, ported from Pandamonium Desktop 0.20.64). On 7 Dec 2026 Pandamonium Desktop ran megammrsync while the app kept sending balance, coins and
// getaddress; the node reopened its databases after "All saved..", and every start since died with "Your Cascade is BROKEN". The way out
// was to type host:port into Startup Params by hand, and every Resync control was greyed out because the node was off. These pin:
//  1. nothing reaches a node that is being rebuilt (main/rpc.js holdNode), from any caller, but the rebuild's own command and `quit`;
//  2. a node that is off with a broken cascade offers the rebuild, and the rebuild runs whole by itself: the data folder copied aside,
//     -rescuenode set for one start, the node's own rescue at boot, -rescuenode cleared, the node started again, the result in words;
//  3. a rebuild that fails says the node's own reason, puts -rescuenode back as it was, and still offers the button;
//  4. Mail, miniMall, Vestr and Future Cash Next wait while a resync or a rebuild runs (main.js loopsPaused).
// The node is a stand-in process (no java, no network); config lives in a temp folder behind a stand-in for electron.
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), os = require("os"), path = require("path");
const { spawn } = require("child_process");
const Module = require("module");

let USERDATA = "";
const fakeElectron = { app: { getPath: () => USERDATA, isPackaged: false, getVersion: () => "0.18.384" }, safeStorage: null };
const realLoad = Module._load;
Module._load = function (request, ...rest) { return request === "electron" ? fakeElectron : realLoad.call(this, request, ...rest); };
const config = require("../main/config.js");
config.rpcSecret = () => "test-secret";
const rpc = require("../main/rpc.js");
const NM = require("../main/node-manager.js");
const m = NM;
const real = { rpc: m.rpc, spawnFn: m.spawnFn, startHealth: m.startHealth, reclaimStaleNode: m.reclaimStaleNode, rescueTimes: m.rescueTimes };
test.after(() => { Module._load = realLoad; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
test.after(() => { for (const c of children) try { process.kill(c.pid, "SIGKILL"); } catch (e) {} });
const PORT = 29704;   // basePort 29700 + 4

// The node: prints MinimaLogger's lines as core does. A chain that does not load: "Your Cascade is BROKEN", then, with -rescuenode, core's
// own rescue (MinimaDB.loadAllDB / Main MAIN_DO_RESCUE): "RESCUE NODE FOUND..", megammrsync's lines, its JSON reply, halt (exit 0).
// A chain that loads (cascade.ok in its databases folder): "READY", and it runs until SIGTERM.
const STANDIN = `
const fs = require("fs"), path = require("path"); const [dir, rescue, outcome] = process.argv.slice(1);
const p = (n) => String(n).padStart(2, "0"), d = new Date();
const L = (t) => process.stdout.write("Minima @ " + p(d.getDate()) + "/" + p(d.getMonth() + 1) + "/" + d.getFullYear() + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + " [10.0 MB] : " + t + "\\n");
const ok = path.join(dir, "1.1", "databases", "cascade.ok");
if (fs.existsSync(ok)) { process.stdout.write("READY\\n"); process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000); }
else {
  L("SERIOUS ERROR loadAllDB : "); L("java.lang.Exception: Your Cascade is BROKEN.. please 'reset' your node.");
  if (!rescue) process.exit(0);
  L("RESCUE NODE FOUND.. attempting rescue @ " + rescue);
  setTimeout(() => {
    if (outcome === "silent") process.exit(0);
    L("Check Connection passed!"); L("Import CoinProofs.. 192");
    if (outcome === "ok") { fs.writeFileSync(ok, "1"); L(JSON.stringify({ command: "megammrsync", params: { action: "resync", host: rescue }, status: true, pending: false, response: { message: "MegaMMR sync fininshed.. please restart" } })); }
    else L(JSON.stringify({ command: "megammrsync", params: { action: "resync", host: rescue }, status: false, pending: false, error: "Could not connect to Archive host! @ " + rescue }));
    setTimeout(() => process.exit(0), 200);
  }, 800);
}`;

const dataDir = () => path.join(USERDATA, "node-data");
const wallet = () => path.join(dataDir(), "1.1", "databases", "walletsql", "wallet.mv.db");
function fresh(o) {
  USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-test-"));
  config.save(Object.assign({ setupDone: true, walletDone: true, nodeKind: "minima", basePort: 29700, megammrHost: "megammr.example:9001" }, o || {}));
  fs.mkdirSync(path.dirname(wallet()), { recursive: true }); fs.writeFileSync(wallet(), "the wallet");
  Object.assign(m, { proc: null, state: "stopped", logs: [], rescueInfo: null, rescueRun: null, cascadeBroken: false, megammrBroken: false, lastError: null });
  if (typeof m.releaseRpc === "function") m.releaseRpc();   // (absent before 0.20.64: the tests then fail on what they check, not here)
}
/** The stand-in in java's place. outcome: what its rescue says ("ok", "fail", "silent"). Seen: what was spawned, and the hold seen mid-rebuild. */
function useStandin(outcome) {
  const seen = { spawns: [], heldMidRebuild: null, otherCaller: null };
  m.spawnFn = (_cmd, args, opts) => {
    const i = args.indexOf("-rescuenode"), host = i >= 0 ? args[i + 1] : "";
    seen.spawns.push(host || "(none)");
    const c = spawn(process.execPath, ["-e", STANDIN, dataDir(), host, outcome], opts); children.push(c); return c;
  };
  m.reclaimStaleNode = async () => "";
  // the health poll: "running" once THIS process said READY (a stand-in for status + keys answered)
  m.startHealth = function () {
    const p = this.proc, from = this.logs.length;
    const t = setInterval(() => { if (this.proc !== p) return clearInterval(t); if (this.logs.slice(from).includes("READY") && this.state === "starting") { this.polled = true; this.setState("running"); clearInterval(t); } }, 20);
  };
  m.rpc = async (c, opts) => {
    if (c === "quit") { assert.equal(opts && opts.throughHold, true, "`quit` passes a hold"); m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
    throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  };
  m.rescueTimes = Object.assign({}, NM.RESCUE_TIMES, { pollMs: 20, rebuildMs: 20_000, upMs: 20_000 });
  // mid-rebuild: the port is held, and another caller (an engine, the wallet's poller) is refused before anything is sent
  const onStatus = (s) => {
    if (seen.heldMidRebuild === null && s.rescue && s.rescue.stage === "rebuilding") {
      seen.heldMidRebuild = rpc.heldWhy(PORT);
      seen.otherCaller = rpc.rpcCall(PORT, "test-secret", "balance").then(() => "sent", (e) => e);
    }
  };
  m.on("status", onStatus); seen.off = () => m.off("status", onStatus);
  return seen;
}
function restoreReal() { Object.assign(m, real); }
const copies = () => fs.readdirSync(USERDATA).filter((n) => n.startsWith("node-data-before-rescue-"));

test("node off with a broken cascade: the rebuild is offered, runs whole by itself, keeps a copy of the data folder, clears -rescuenode and leaves the node running", { timeout: 60_000 }, async () => {
  fresh(); const seen = useStandin("ok"); let brokenExits = 0; const onBroken = () => brokenExits++; m.on("brokenExit", onBroken);
  try {
    await m.start();
    for (let i = 0; i < 200 && brokenExits === 0; i++) await wait(20);
    assert.equal(brokenExits, 1, "a broken boot outside a rebuild is said once (main.js rebuilds on it when Rescue node is on)");
    const off = m.snapshot();
    assert.equal(off.state, "error"); assert.equal(off.cascadeBroken, true); assert.equal(off.lastError, NM.CASCADE_BROKEN_HINT);
    assert.equal(off.rebuildOffered, true, "node off + broken cascade -> the rebuild is offered");
    assert.equal(config.load().params.rescuenode || "", "", "nothing typed into Startup Params");

    const r = await m.rescueChain();   // the button: the configured MegaMMR node
    assert.equal(r.result, "complete", "rebuilt: " + r.error);
    assert.equal(r.host, "megammr.example:9001", "the configured megammrHost is the rescue node");
    assert.deepEqual(seen.spawns, ["(none)", "megammr.example:9001", "(none)"], "broken start; one start with -rescuenode; the start after it without");
    assert.equal(m.state, "running");
    assert.equal(config.load().params.rescuenode, "", "-rescuenode is one-shot: cleared after the rebuild");
    // the copy, beside the data folder, whole, never partial; the wallet in place
    assert.equal(copies().length, 1); assert.ok(!copies()[0].endsWith(".partial"));
    assert.equal(r.backup, path.join(USERDATA, copies()[0]), "the copy's full path is said");
    assert.equal(fs.readFileSync(path.join(r.backup, "1.1", "databases", "walletsql", "wallet.mv.db"), "utf8"), "the wallet");
    assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet", "the wallet DB is never deleted");
    // nothing reached the node while it rebuilt; the hold ended with that process
    assert.equal(seen.heldMidRebuild, NM.HOLD_RESCUE);
    const other = await seen.otherCaller;
    assert.ok(other instanceof Error && other.message === NM.HOLD_RESCUE && other.notSent === true, "another caller is refused, not sent: " + other);
    assert.equal(rpc.heldWhy(PORT), "", "the hold is over once the rebuilding process is gone");
    const words = m.snapshot().rescue;
    assert.deepEqual([words.result, words.connected, words.proofs, words.active], ["complete", true, 192, false]);
    assert.equal(m.snapshot().rebuildOffered, false);
    assert.equal(brokenExits, 1, "the rebuild's own broken boot does not start another rebuild");
  } finally { m.off("brokenExit", onBroken); seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

test("a leftover -rescuenode (set by hand earlier) is handled by a plain Start: the folder is copied first, the node rebuilt, -rescuenode cleared", { timeout: 60_000 }, async () => {
  fresh({ params: { rescuenode: "eurobuddha.com:9001" } }); const seen = useStandin("ok");
  try {
    await m.start();
    assert.ok(m.rescueRun, "a start with -rescuenode is carried to its end");
    await m.rescueRun;
    assert.equal(m.state, "running"); assert.equal(m.snapshot().rescue.result, "complete");
    assert.deepEqual(seen.spawns, ["eurobuddha.com:9001", "(none)"]);
    assert.equal(config.load().params.rescuenode, "", "cleared after a successful rescue");
    assert.equal(copies().length, 1, "copied aside before the node could rebuild");
  } finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

test("a rebuild that fails: the node's own reason in words, -rescuenode cleared (the next start is a normal boot), and the button is still there to try again", { timeout: 60_000 }, async () => {
  fresh(); let seen = useStandin("fail");
  try {
    const r = await m.rescueChain("other.example:9001");
    assert.equal(r.result, "failed");
    assert.equal(r.error, "Could not connect to Archive host! @ other.example:9001", "the exact reason");
    assert.equal(config.load().params.rescuenode, "", "one-shot, whatever the outcome");
    assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet");
    const s = m.snapshot();
    assert.notEqual(s.state, "running"); assert.equal(s.rebuildOffered, true, "still offered");
    assert.equal(rpc.heldWhy(PORT), "");
    // and again: this time the network answers
    seen.off(); seen = useStandin("ok");
    const again = await m.rescueChain("other.example:9001");
    assert.equal(again.result, "complete"); assert.equal(m.state, "running");
  } finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

test("a rebuild whose node stops without its answer is said so; a -rescuenode left over from an older version is cleared too", { timeout: 60_000 }, async () => {
  fresh({ params: { rescuenode: "kept.example:9001" } }); const seen = useStandin("silent");
  try {
    const r = await m.rescueChain("megammr.example:9001");
    assert.equal(r.result, "failed"); assert.equal(r.error, NM.RESCUE_SILENT);
    assert.equal(config.load().params.rescuenode, "", "one-shot: the next start is a normal boot, not a copy and a rescue at every start");
  } finally { seen.off(); restoreReal(); }
});

test("the data folder cannot be copied aside: the node is not started, nothing is changed, the reason is said", { timeout: 30_000 }, async () => {
  fresh(); const seen = useStandin("ok");
  const parent = path.join(USERDATA, "locked"); fs.mkdirSync(parent);
  const folder = path.join(parent, "node-data"); fs.cpSync(dataDir(), folder, { recursive: true });
  config.save({ dataFolder: folder }); fs.chmodSync(parent, 0o555);
  try {
    const r = await m.rescueChain();
    assert.equal(r.result, "failed"); assert.match(r.error, /^The node's data folder could not be copied aside before the rebuild \(/);
    assert.deepEqual(seen.spawns, [], "java never ran");
    assert.equal(config.load().params.rescuenode, "");
  } finally { fs.chmodSync(parent, 0o755); seen.off(); restoreReal(); }
});

test("a running node is not rebuilt this way (Settings' Resync is), and a bad host is refused before anything is saved", async () => {
  fresh();
  m.proc = { pid: 1 }; m.state = "running";
  try { await assert.rejects(m.rescueChain(), { message: NM.RESCUE_BUSY.replace("{state}", "running") }); }
  finally { m.proc = null; m.state = "stopped"; }
  await assert.rejects(m.rescueChain("host:9001 phrase:x"), /must be host:port/);
  assert.equal(config.load().params.rescuenode || "", "");
});

test("a Terminal command that stops the node or rewrites its chain holds it: nothing else is sent until that process exits; a refused one lets go at once", { timeout: 60_000 }, async () => {
  const restore = require("../main/stopguard.js");
  const cmds = ["megammrsync action:resync host:megammr.example:9001", "archive action:resync host:megammr.example:9001", "archive action:import file:/x/archive.gz", "reset action:chainsync archivefile:/x/a.gz",
    "mysql action:resync host:localhost:3306 database:db user:u password:p", "megammr action:import file:/x/m.mmr", "restore file:/x/b.bak", "vault action:resetkeys", "quit"];
  for (const c of cmds) assert.ok(restore.stopsNode(c), "a stopping command: " + c);
  assert.ok(!restore.stopsNode("balance") && !restore.stopsNode("archive action:integrity"));
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.ok(main.includes('require("./stopguard").stopsNode(ready) ? await stopping(() => node.runStopping(ready), quits) : await run(ready)'), "every stopping command sent through mcd:cmd (Terminal, Settings' Resync, a restore) goes through runStopping");
  for (const c of cmds) {
    fresh(); fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
    const seen = useStandin("ok");
    try {
      await m.start(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
      assert.equal(m.state, "running");
      let other = null;
      m.rpc = async (x, opts) => {
        if (x === c) { assert.equal(opts && opts.throughHold, true, "the command itself passes"); return { status: true, response: { message: "shutting down now.. please restart after" } }; }
        if (x === "quit") { m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      };
      const j = await m.runStopping(c);
      assert.equal(j.status, true);
      assert.equal(rpc.heldWhy(PORT), NM.HOLD_STOPPING, c + ": held after the answer, while the node stops");
      other = await rpc.rpcCall(PORT, "test-secret", "balance").then(() => "sent", (e) => e);
      assert.ok(other instanceof Error && other.message === NM.HOLD_STOPPING && other.notSent === true, c + ": another caller is refused: " + other);
      m.proc.kill("SIGTERM"); for (let i = 0; i < 200 && m.proc; i++) await wait(20);
      assert.equal(rpc.heldWhy(PORT), "", c + ": released once the process is gone");
    } finally { seen.off(); restoreReal(); }
  }
  // refused by the node, or answered without stopping anything (core compares the action exactly): it takes commands again at once
  fresh(); m.proc = { pid: 1 };
  try {
    m.rpc = async () => ({ status: false, error: "Invalid action : x" });
    await m.runStopping("archive action:resync host:x:1"); assert.equal(rpc.heldWhy(PORT), "");
    m.rpc = async () => ({ status: true, response: { message: "Archive integrity check completed" } });
    await m.runStopping("archive action:RESYNC host:x:1"); assert.equal(rpc.heldWhy(PORT), "");
    m.rpc = async () => ({ status: true, response: { message: "Restart Minima for restore to take effect!" } });
    await m.runStopping("restore file:/x/b.bak shutdown:false"); assert.equal(rpc.heldWhy(PORT), NM.HOLD_STOPPING, "half restored: held until it is started again");
  } finally { m.proc = null; restoreReal(); m.releaseRpc(); }
});

test("no room on the disk for the copy: no copy, no start, no rebuild; the need and the free space said in words; the button stays; an automatic rebuild does not retry", { timeout: 30_000 }, async () => {
  fresh(); const seen = useStandin("ok"); let brokenExits = 0; const onBroken = () => brokenExits++; m.on("brokenExit", onBroken);
  const realFree = m.sys.freeBytes; m.sys = Object.assign({}, m.sys, { freeBytes: () => 100 * 1e6 });
  try {
    const r = await m.rescueChain();
    assert.equal(r.result, "failed");
    assert.match(r.error, /^There is not enough free disk space to copy the node's data folder aside before the rebuild: the copy needs 537 MB \(the folder and a margin\), and 100 MB is free\. /);
    assert.deepEqual(seen.spawns, [], "the node was not started");
    assert.deepEqual(copies(), [], "nothing copied");
    assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet");
    assert.equal(config.load().params.rescuenode, "");
    assert.equal(m.snapshot().rebuildOffered, true, "the button stays");
    await wait(200); assert.equal(brokenExits, 0, "no process exited, so no automatic retry");
    // a -rescuenode left over from an older version, on a full disk: not started this time, and cleared so the next Start boots normally
    config.save({ params: { rescuenode: "eurobuddha.com:9001" } });
    await m.start();
    assert.deepEqual(seen.spawns, []); assert.match(m.lastError, /^There is not enough free disk space/); assert.equal(config.load().params.rescuenode, "");
  } finally { m.off("brokenExit", onBroken); m.sys = Object.assign({}, m.sys, { freeBytes: realFree }); seen.off(); restoreReal(); }
});

test("the hold covers every caller that reaches the node (rpcCall: wallet, Mail, miniMall, Vestr, AtomiX, PandaPools, the Web Wallet), and passes only the holder's own command", async () => {
  const release = rpc.holdNode(29999, "held for the test");
  try {
    for (const c of ["balance", "coins", "getaddress", "status", "send address:0x00 amount:1"]) {
      const e = await rpc.rpcCall(29999, "s", c).then(() => null, (x) => x);
      assert.ok(e && e.message === "held for the test" && e.notSent && e.held, c);
    }
    const through = await rpc.rpcCall(29999, "s", "quit", undefined, { throughHold: true }).then(() => null, (x) => x);
    assert.equal(through && through.code, "ECONNREFUSED", "the holder's own command goes to the node");
  } finally { release(); }
  const e2 = await rpc.rpcCall(29999, "s", "balance").then(() => null, (x) => x);
  assert.equal(e2 && e2.code, "ECONNREFUSED", "released: commands go to the node again");
  const ROOT = path.join(__dirname, "..");
  for (const f of ["atomix.js", "pandapools.js", "webwallet.js"]) assert.ok(/rpcCall\(node\.rpcPort\(\), config\.rpcSecret\(\), cmd\)/.test(fs.readFileSync(path.join(ROOT, "main", f), "utf8")), f + " reaches the node through rpcCall");
});

test("Rescue node: in the node settings, on by default (an upgraded install too), with the MegaMMR node it rebuilds from; on, a broken boot is rebuilt by itself; Settings offers the rebuild with the node off", () => {
  USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-test-"));
  assert.equal(config.load().rescueAuto, true);
  fs.writeFileSync(path.join(USERDATA, "config.json"), JSON.stringify({ setupDone: true, walletDone: true, megammrHost: "eurobuddha.com:9001", params: { rescuenode: "eurobuddha.com:9001" } }));
  assert.equal(config.load().rescueAuto, true, "upgraded: on");
  config.save({ rescueAuto: false }); assert.equal(config.load().rescueAuto, false, "switched off: off");
  const ROOT = path.join(__dirname, ".."), app = fs.readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8"), main = fs.readFileSync(path.join(ROOT, "main", "main.js"), "utf8");
  assert.ok(app.includes('<input type="checkbox" id="pRescueAuto" ${CFG.rescueAuto !== false ? "checked" : ""}/>') && app.includes('id="pRescueHost"') && app.includes('megammrHost: host, rescueAuto: el("pRescueAuto").checked,'));
  assert.equal(require("../renderer/params.js").GROUPS.flatMap((g) => g.items).find((i) => i.flag === "rescuenode").hidden, true);
  assert.ok(app.includes("${g.items.filter(it => !it.hidden).map(it => paramControl(it, P[it.flag])).join(\"\")}"), "the raw flag is not a second, hidden-away setting");
  const auto = main.slice(main.indexOf('node.on("brokenExit"'), main.indexOf("});", main.indexOf('node.on("brokenExit"')));
  assert.ok(auto.includes("if (config.load().rescueAuto === false) return;") && auto.includes("rebuildChain().catch("));
  assert.ok(main.includes('ipcMain.handle("mcd:rebuildChain", (_e, host) => rebuildChain(host));') && fs.readFileSync(path.join(ROOT, "main", "preload.js"), "utf8").includes('rebuildChain: (host) => ipcRenderer.invoke("mcd:rebuildChain", host),'));
  // the Node tab's one button, and Settings with the node off: the rebuild, never "Waiting for the node…" alone
  assert.ok(app.includes('${s.rebuildOffered ? `<button class="btn btn--primary btn--full" id="nRebuild"') && app.includes('if (el("nRebuild")) el("nRebuild").onclick = () => rebuildChainAsk();'));
  const off = app.slice(app.indexOf("async function renderSettings()"), app.indexOf("const [addr, keys, scripts]", app.indexOf("async function renderSettings()")));
  assert.ok(off.includes('id="setOffRebuild"') && off.includes("await rebuildChainAsk(h)") && !off.includes("Waiting for the node"));
});
