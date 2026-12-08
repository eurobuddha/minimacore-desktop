// RECOVER WITH THE NODE OFF (0.20.64). On 7 Dec 2026 Pandamonium Desktop ran megammrsync while the app kept sending balance, coins and
// getaddress; the node reopened its databases after "All saved..", and every start since died with "Your Cascade is BROKEN". The way out
// was to type host:port into Startup Params by hand, and every Resync control was greyed out because the node was off. These pin:
//  1. nothing reaches a node that is being rebuilt (main/rpc.js holdNode), from any caller, but the rebuild's own command and `quit`;
//  2. a node that is off with a broken cascade offers the rebuild, and the rebuild runs whole by itself: the data folder copied aside,
//     -rescuenode set for one start, the node's own rescue at boot, -rescuenode cleared, the node started again, the result in words;
//  3. a rebuild that fails says the node's own reason, puts -rescuenode back as it was, and still offers the button;
//  4. Mail, miniMall, Vestr and Future Cash Next wait while a resync or a rebuild runs (main.js loopsPaused).
// 0.20.65, the review's eight (R1-R8): -rescuenode is the app's alone (never Startup Params, the extra arguments or a -conf file); the
// copy holds real files, never links; every way into a rebuild copies first; one copy per rebuild, an interrupted one carried on with
// it; config.json written whole or not at all, and nothing written before the room for the copy is known; a hold waits for what is
// already at the node and is its owner's alone; and no message cuts through an identifier.
// The node is a stand-in process (no java, no network); config lives in a temp folder behind a stand-in for electron.
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), os = require("os"), path = require("path");
const { spawn } = require("child_process");
const Module = require("module");

let USERDATA = "";
const fakeElectron = { app: { getPath: () => USERDATA, isPackaged: false, getVersion: () => "0.20.64" }, safeStorage: null };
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
else (() => {
  L("SERIOUS ERROR loadAllDB : "); L("java.lang.Exception: Your Cascade is BROKEN.. please 'reset' your node.");
  if (!rescue) process.exit(0);
  L("RESCUE NODE FOUND.. attempting rescue @ " + rescue);
  if (outcome === "hang") { setInterval(() => {}, 1000); return; }
  setTimeout(() => {
    if (outcome === "silent") process.exit(0);
    L("Check Connection passed!"); L("Import CoinProofs.. 192");
    if (outcome === "ok") { fs.writeFileSync(ok, "1"); L(JSON.stringify({ command: "megammrsync", params: { action: "resync", host: rescue }, status: true, pending: false, response: { message: "MegaMMR sync fininshed.. please restart" } })); }
    else L(JSON.stringify({ command: "megammrsync", params: { action: "resync", host: rescue }, status: false, pending: false, error: "Could not connect to Archive host! @ " + rescue }));
    setTimeout(() => process.exit(0), 200);
  }, 800);
})();`;

const dataDir = () => path.join(USERDATA, "node-data");
const wallet = () => path.join(dataDir(), "1.1", "databases", "walletsql", "wallet.mv.db");
function fresh(o) {
  USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-test-"));
  config.recordKeyMode("classic");
  config.save(Object.assign({ setupDone: true, walletDone: true, nodeKind: "minima", basePort: 29700, megammrHost: "megammr.example:9001" }, o || {}));
  fs.mkdirSync(path.dirname(wallet()), { recursive: true }); fs.writeFileSync(wallet(), "the wallet");
  Object.assign(m, { keyModeAlert: "", proc: null, state: "stopped", stopRun: null, shutdownNotes: [], logs: [], rescueInfo: null, rescueRun: null, resyncing: false, cascadeBroken: false, megammrBroken: false, lastError: null, rescueLaunch: "" });
  if (typeof m.releaseRpc === "function") m.releaseRpc();   // (absent before 0.20.64: the tests then fail on what they check, not here)
}
/** The stand-in in java's place. outcome: what its rescue says ("ok", "fail", "silent"). Seen: what was spawned, and the hold seen mid-rebuild. */
function useStandin(outcome) {
  const seen = { spawns: [], heldMidRebuild: null, otherCaller: null, heldAtSpawn: [] };
  m.spawnFn = (_cmd, args, opts) => {
    const i = args.indexOf("-rescuenode"), host = i >= 0 ? args[i + 1] : "";
    seen.spawns.push(host || "(none)"); seen.heldAtSpawn.push(rpc.heldWhy(PORT));
    const c = spawn(process.execPath, ["-e", STANDIN, m.dataDir(), host, outcome], opts); children.push(c); return c;
  };
  m.reclaimStaleNode = async () => "";
  // the health poll: "running" once THIS process said READY (a stand-in for status + keys answered)
  m.startHealth = function () {
    const p = this.proc, from = this.logs.length;
    const t = setInterval(() => {
      if (this.proc !== p) return clearInterval(t);
      if (!this.logs.slice(from).includes("READY") || this.state !== "starting") return;
      this.polled = true; clearInterval(t);
      if (typeof this.rescueBootWatch === "function" && this.rescueBootWatch()) return;   // a start with -rescuenode: its boot answered (0.20.65)
      this.setState("running");
    }, 20);
  };
  m.rpc = async (c, opts) => {
    if (c === "quit") { if (m.rpcHold) assert.equal(opts && opts.throughHold, m.rpcHold.key, "`quit` passes the hold, with its key"); m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
    throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  };
  m.rescueTimes = Object.assign({}, NM.RESCUE_TIMES, { pollMs: 20, rebuildMs: 20_000, upMs: 20_000 });
  // mid-rebuild: the port is held, and another caller (an engine, the wallet's poller) is refused before anything is sent
  const onStatus = (s) => {
    if (seen.heldMidRebuild === null && s.rescue && s.rescue.stage === "rebuilding") {
      seen.heldMidRebuild = rpc.heldWhy(PORT);
      seen.otherCaller = rpc.rpcCall(PORT, "test-secret", "balance", { owner: "atomix" }).then(() => "sent", (e) => e);
    }
  };
  m.on("status", onStatus); seen.off = () => m.off("status", onStatus);
  return seen;
}
function restoreReal() { Object.assign(m, real); }
const copies = () => fs.readdirSync(USERDATA).filter((n) => n.startsWith("node-data-before-rescue-"));
const noRescueParam = () => config.load().params.rescuenode || "";

test("node off with a broken cascade: the rebuild is offered, runs whole by itself, keeps a copy of the data folder, passes -rescuenode for that one start only and leaves the node running", { timeout: 60_000 }, async () => {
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
    assert.equal(noRescueParam(), "", "-rescuenode is never a saved parameter");
    assert.equal(config.load().rescueEpisode, undefined, "the rebuild's record is over");
    assert.deepEqual(seen.heldAtSpawn, ["", NM.HOLD_RESCUE, ""], "the start that may rebuild is held from before its process exists (review R5)");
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

test("R1: -rescuenode is the app's alone: one left in Startup Params, in the extra arguments or in a -conf file never reaches the node; MDS in a -conf file neither", { timeout: 60_000 }, async () => {
  const keymode = require("../main/keymode.js");
  // left over from an older version (or written by hand): a plain Start is a plain start, no copy, no rebuild
  fresh(); fs.writeFileSync(path.join(USERDATA, "config.json"), JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8")), { params: { rescuenode: "eurobuddha.com:9001" } })));
  fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
  let seen = useStandin("ok");
  try {
    await m.start(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
    assert.deepEqual(seen.spawns, ["(none)"], "the stored value is not passed");
    assert.equal(copies().length, 0); assert.equal(m.rescueRun, null);
    await m.stop();
  } finally { seen.off(); restoreReal(); }
  // saved: dropped, never stored; typed into the extra arguments: refused
  config.save({ params: { rescuenode: "evil.example:9001" } }); assert.equal(noRescueParam(), ""); assert.equal(config.effectiveParams().rescuenode, undefined);
  assert.throws(() => config.save({ extraArgs: "-rescuenode evil.example:9001" }), /-rescuenode cannot be set in the extra arguments/);
  // a -conf file: the review's line, and MDS
  const conf = path.join(USERDATA, "node.conf");
  for (const [line, want] of [['rescuenode=example.com:9001 phrase:"audit-only-example" anyphrase:true', /^The config file given with -conf sets rescuenode, which the app sets itself\./],
    ["mdsenable=true", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdsenable, and this app never runs MDS\./]]) {
    fresh(); fs.writeFileSync(conf, "p2pnodes=x\n" + line + "\n"); config.save({ params: { conf } });
    seen = useStandin("ok");
    try {
      await m.start();
      assert.deepEqual(seen.spawns, [], line + ": not started"); assert.match(m.lastError, want); assert.equal(copies().length, 0);
    } finally { seen.off(); restoreReal(); }
  }
  // the gate on the finished argv: -rescuenode only as the app's own, once, for that one start; MDS never
  const D = "/d", base = ["-jar", "m.jar", "-data", D, "-basefolder", D];
  assert.equal(keymode.argvProblem(base.concat("-rescuenode", "megammr.example:9001"), "classic", D, "megammr.example:9001"), "", "the app's own");
  for (const [extra, own] of [[["-rescuenode", "megammr.example:9001"], ""], [["-rescuenode", "other.example:9001"], "megammr.example:9001"],
    [["-rescuenode", "megammr.example:9001", "-rescuenode", "megammr.example:9001"], "megammr.example:9001"], [["-mdsenable", "true"], ""]])
    assert.match(keymode.argvProblem(base.concat(extra), "classic", D, own), /^The node was not started: its start command holds -(rescuenode|mdsenable), which only the app sets/, extra.join(" "));
});
test("a rebuild that fails: the node's own reason in words, its record over (the next start is a normal boot), and the button is still there to try again", { timeout: 60_000 }, async () => {
  fresh(); let seen = useStandin("fail");
  try {
    const r = await m.rescueChain("other.example:9001");
    assert.equal(r.result, "failed");
    assert.equal(r.error, "Could not connect to Archive host! @ other.example:9001", "the exact reason");
    assert.equal(noRescueParam(), ""); assert.equal(config.load().rescueEpisode, undefined, "the rebuild has ended, whatever the outcome");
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

test("a rebuild whose node stops without its answer is said so, and its record is over: the next start is a normal boot", { timeout: 60_000 }, async () => {
  fresh(); const seen = useStandin("silent");
  try {
    const r = await m.rescueChain("megammr.example:9001");
    assert.equal(r.result, "failed"); assert.equal(r.error, NM.RESCUE_SILENT);
    assert.equal(config.load().rescueEpisode, undefined, "not a copy and a rescue at every start");
  } finally { seen.off(); restoreReal(); }
});
test("a start with -rescuenode whose chain loads needed no rebuild: it is started again without -rescuenode, so no process with it runs on", { timeout: 60_000 }, async () => {
  fresh(); fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
  const seen = useStandin("ok");
  try {
    const r = await m.rescueChain("megammr.example:9001");
    assert.equal(r.result, "notneeded"); assert.equal(m.state, "running");
    assert.deepEqual(seen.spawns, ["megammr.example:9001", "(none)"]); assert.deepEqual(seen.heldAtSpawn, [NM.HOLD_RESCUE, ""]);
    assert.equal(rpc.heldWhy(PORT), "", "the running node takes commands"); assert.equal(copies().length, 1, "copied first all the same");
    assert.equal(config.load().rescueEpisode, undefined);
  } finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }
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
    assert.equal(config.load().rescueEpisode, undefined);
  } finally { fs.chmodSync(parent, 0o755); seen.off(); restoreReal(); }
});

test("a running node is not rebuilt this way (Resync node is), and a bad host is refused before anything is saved", async () => {
  fresh();
  m.proc = { pid: 1 }; m.state = "running";
  try { await assert.rejects(m.rescueChain(), { message: NM.RESCUE_BUSY.replace("{state}", "running") }); }
  finally { m.proc = null; m.state = "stopped"; }
  await assert.rejects(m.rescueChain("host:9001 phrase:x"), /must be host:port/);
  assert.equal(config.load().rescueEpisode, undefined);
});

test("a resync on a running node: from the command until that process exits, nothing else is sent to it; `quit` passes; a refused command lets go at once", { timeout: 60_000 }, async () => {
  fresh(); fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
  const seen = useStandin("ok");
  try {
    await m.start(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
    assert.equal(m.state, "running");
    let during = null, other = null;
    m.rpc = async (c, opts) => {
      if (c === "quit") { if (m.rpcHold) assert.equal(opts && opts.throughHold, m.rpcHold.key); m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
      if (/^megammrsync/.test(c)) {
        assert.equal(opts && opts.throughHold, m.rpcHold && m.rpcHold.key, "the resync command itself passes, with its hold's key");
        during = rpc.heldWhy(PORT);
        other = await rpc.rpcCall(PORT, "test-secret", "getaddress").then(() => "sent", (e) => e);
        return { status: true, response: { message: "MegaMMR sync fininshed.. please restart" } };
      }
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    };
    const j = await m.runResync("megammrsync action:resync host:megammr.example:9001");
    assert.equal(j.status, true);
    assert.equal(during, NM.HOLD_RESYNC);
    assert.ok(other instanceof Error && other.message === NM.HOLD_RESYNC && other.notSent === true, "another caller is refused: " + other);
    assert.equal(rpc.heldWhy(PORT), "", "released with the process that ran it");
    for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
    m.rpc = async (c) => { if (/^megammrsync/.test(c)) return { status: false, error: "Could not connect" }; throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
    const no = await m.runResync("megammrsync action:resync host:megammr.example:9001");
    assert.equal(no.status, false); assert.equal(rpc.heldWhy(PORT), "", "a refused resync holds nothing");
  } finally { seen.off(); m.rpc = async (c) => { if (c === "quit") { m.proc && m.proc.kill("SIGTERM"); return { status: true }; } throw new Error("x"); }; await m.stop().catch(() => {}); restoreReal(); }
});

test("the hold covers every caller and every path to the node, and never holds the signing queue", async () => {
  const release = rpc.holdNode(29999, "held for the test");
  try {
    for (const owner of [undefined, "atomix", "dexicon", "pandapools", "futurecash"]) {
      const e = await rpc.rpcCall(29999, "s", "balance", { owner }).then(() => null, (x) => x);
      assert.ok(e && e.message === "held for the test" && e.notSent && e.dropped, String(owner));
    }
    const read = await rpc.rpcRead(29999, "s", "coins").then(() => null, (x) => x);
    assert.equal(read && read.message, "held for the test", "the reservation's own reads too");
    // a signing command refused by the hold does not keep the queue waiting for the node (dropped: noderun does not hold it)
    rpc._setMinHold(60_000);
    await rpc.rpcCall(29999, "s", "send address:0x00 amount:1").catch(() => {});
    release();
    const t0 = Date.now(), e2 = await rpc.rpcCall(29999, "s", "send address:0x00 amount:1").then(() => null, (x) => x);
    assert.ok(Date.now() - t0 < 5_000 && e2 && e2.code === "ECONNREFUSED", "the next signer goes straight to the node");
    // the holder's own command passes
    const held2 = rpc.holdNode(29999, "held for the test");
    try {
      // the holder's own command passes (its key); anybody else's, a mere "true" included, does not (review R6)
      const through = await rpc.rpcCall(29999, "s", "quit", { throughHold: held2.key }).then(() => null, (x) => x);
      assert.equal(through && through.code, "ECONNREFUSED");
      for (const k of [true, { why: "held for the test" }]) assert.equal((await rpc.rpcCall(29999, "s", "quit", { throughHold: k }).then(() => null, (x) => x)).held, true);
    } finally { held2(); }
  } finally { release(); rpc._setMinHold(60_000); }
});

test("Mail, miniMall, Vestr and Future Cash Next wait while a resync or a rebuild runs, and the window shows the rebuild and never greys recovery out for an off node", () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8");
  assert.ok(main.includes("const rebuilding = () => !!node.resyncing || !!node.rescueRun;") && main.includes("const loopsPaused = () => megafile.busy() || rebuilding();"));
  assert.ok(main.includes('node.on("status", () => { const now = rebuilding(); if (now && !loopsHeld) pauseLoops(); loopsHeld = now; });'), "stopped when one begins");
  assert.ok(main.includes("const nodeBusy = () => megafile.busy() || !!node.resyncing || !!node.rescueRun || !!node.copyOwner;"), "CHANGED on purpose (0.20.65, review N2): copyFirst owning the node is busy too");
  const freeze = require("../main/freeze.js"); let paused = true; const started = [];
  const f = freeze.create({ load: () => [], save() {}, paused: () => paused, engines: { mail: { start: () => started.push("mail") }, minimall: { start: () => started.push("minimall") }, vestr: { start: () => started.push("vestr") } } });
  for (const id of ["mail", "minimall", "vestr"]) f.start(id);
  assert.deepEqual(started, []); paused = false; for (const id of ["mail", "minimall", "vestr"]) f.start(id); assert.deepEqual(started, ["mail", "minimall", "vestr"]);
  // the window: Resync node's button is never disabled for an off node, and with the node off it rebuilds through main
  assert.ok(app.includes('el("bkGo").disabled = !!p?.active || !!s?.resyncing || !!s?.megafileBusy || !!s?.rescue?.active;'));
  assert.ok(app.includes("      if (built.hostOnly) {\n        const r = await api.rebuildChain(built.host);"), "Resync node rebuilds through main whether the node runs or not (review R3)");
  assert.ok(main.includes('ipcMain.handle("mcd:rebuildChain"') && fs.readFileSync(path.join(__dirname, "..", "main", "preload.js"), "utf8").includes('rebuildChain: (host) => ipcRenderer.invoke("mcd:rebuildChain", host),'));
});

test("Rescue node: listed in Startup Params, on by default (an upgraded install too), with the MegaMMR node it rebuilds from; on, a broken boot is rebuilt by itself", () => {
  // the default, and an install from before 0.20.64 (no rescueAuto saved) reads on; switched off stays off
  USERDATA = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-test-"));
  assert.equal(config.load().rescueAuto, true);
  fs.writeFileSync(path.join(USERDATA, "config.json"), JSON.stringify({ setupDone: true, walletDone: true, megammrHost: "eurobuddha.com:9001", params: { rescuenode: "eurobuddha.com:9001" } }));
  assert.equal(config.load().rescueAuto, true, "upgraded: on");
  config.save({ rescueAuto: false }); assert.equal(config.load().rescueAuto, false, "switched off: off");
  const ROOT = path.join(__dirname, ".."), app = fs.readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8"), main = fs.readFileSync(path.join(ROOT, "main", "main.js"), "utf8");
  // the screen: a switch and the host field at the top level (not inside the collapsed All parameters); the raw flag is the app's
  assert.ok(app.includes('${psSwitch("pRescue", t("Rescue node"), CFG.rescueAuto !== false, t(RESCUE_AUTO_NOTE))}') && app.includes('id="pRescueHost"') && app.includes('value="${esc(CFG.megammrHost || "")}"'));
  assert.ok(app.indexOf('psSwitch("pRescue"') < app.indexOf('<details class="ps-adv">'), "listed above the collapsed All parameters");
  const P = require("../renderer/params.js");
  assert.ok(P.MANAGED.includes("rescuenode") && !P.GROUPS.flatMap((g) => g.items).some((i) => i.flag === "rescuenode"), "the raw flag is the app's (review R1)");
  // Save: the switch and the host, the host checked
  const lift = new Function("t", "MINIMA_PARAMS", app.slice(app.indexOf("// What Save writes"), app.indexOf("const KEETS_MODES_NOTE")) + "; return paramsPatch;")((s) => s, require("../renderer/params.js"));
  const base = { net: "mainnet", server: false, basePort: "12001", rpcPort: "", dataFolder: "", customPeer: "", extraArgs: "", P: {} };
  const on = lift(Object.assign({ rescueAuto: true, rescueHost: "megammr.example:9001" }, base), { basePort: 12001 });
  assert.equal(on.patch.rescueAuto, true); assert.equal(on.patch.megammrHost, "megammr.example:9001");
  assert.equal(lift(Object.assign({ rescueAuto: false, rescueHost: "megammr.example:9001" }, base), { basePort: 12001 }).patch.rescueAuto, false);
  for (const bad of ["", "megammr.example", "host:9001 phrase:x"]) assert.ok(lift(Object.assign({ rescueAuto: true, rescueHost: bad }, base), {}).error, bad);
  // on: the node's broken stop starts the same rebuild as the Node tab's button; off: it does not
  const auto = main.slice(main.indexOf('node.on("brokenExit"'), main.indexOf("});", main.indexOf('node.on("brokenExit"')));
  assert.ok(auto.includes("if (config.load().rescueAuto === false) return;") && auto.includes("rebuildChain().catch("));
  assert.ok(main.includes('ipcMain.handle("mcd:rebuildChain", (_e, host) => rebuildChain(host));'));
});

test("a Terminal command that stops the node or rewrites its chain holds it: nothing else is sent until that process exits; a refused one lets go at once", { timeout: 60_000 }, async () => {
  const restore = require("../main/restore.js");
  const cmds = ["archive action:resync host:megammr.example:9001", "archive action:import file:/x/archive.gz", "reset action:chainsync archivefile:/x/a.gz",
    "mysql action:resync host:localhost:3306 database:db user:u password:p", "megammr action:import file:/x/m.mmr", "restore file:/x/b.bak", "vault action:resetkeys", "quit"];
  for (const c of cmds) assert.ok(restore.stopsNode(c), "a stopping command: " + c);
  assert.ok(!restore.stopsNode("balance") && !restore.stopsNode("archive action:integrity"));
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.ok(main.includes("() => !stops ? rpc.rpcCall(node.rpcPort(), config.rpcSecret(), c) : quits ? node.runStopping(c) : copyFirst((own) => node.runStopping(c, own)))"), "the Terminal's stopping commands go through runStopping (CHANGED on purpose, 0.20.65: all but quit inside copyFirst)");
  for (const c of cmds) {
    fresh(); fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
    const seen = useStandin("ok");
    try {
      await m.start(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
      assert.equal(m.state, "running");
      let other = null;
      m.rpc = async (x, opts) => {
        // each command's own success reply (vault resetkeys: core vault.java's, review C9)
        if (x === c) { assert.equal(opts && opts.throughHold, m.rpcHold && m.rpcHold.key, "the command itself passes, with its hold's key"); return c === "vault action:resetkeys" ? { status: true, response: "All private keys restored!" } : { status: true, response: { message: "shutting down now.. please restart after" } }; }
        if (x === "quit") { m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      };
      const j = await m.runStopping(c);
      assert.equal(j.status, true);
      // vault resetkeys stops the core without restarting it: held until it is restarted, and said so (review C9)
      const why = c === "vault action:resetkeys" ? NM.RESTART_REQUIRED : NM.HOLD_STOPPING;
      assert.equal(rpc.heldWhy(PORT), why, c + ": held after the answer, while the node stops");
      if (c === "vault action:resetkeys") { assert.equal(j.restartRequired, NM.RESTART_REQUIRED, "the reply says it"); assert.equal(m.snapshot().restartRequired, NM.RESTART_REQUIRED, "and the Node tab"); }
      other = await rpc.rpcCall(PORT, "test-secret", "balance", { owner: "mail" }).then(() => "sent", (e) => e);
      assert.ok(other instanceof Error && other.message === why && other.notSent === true, c + ": another caller is refused: " + other);
      if (c === "vault action:resetkeys") {   // the user restarts it: `quit` passes the hold, and the new process takes commands
        await m.restart(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
        assert.equal(m.state, "running"); assert.equal(rpc.heldWhy(PORT), "", "restarted: released"); assert.equal(m.snapshot().restartRequired, "");
        assert.ok(fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8").includes("${s.restartRequired ? `<div class=\"home-row\"><span class=\"home-row__k\">${th(\"Restart required\")}"), "the Node tab says it");
        await m.stop(); continue;
      }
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
    assert.equal(config.load().rescueEpisode, undefined);
    assert.equal(m.snapshot().rebuildOffered, true, "the button stays");
    await wait(200); assert.equal(brokenExits, 0, "no process exited, so no automatic retry");
  } finally { m.off("brokenExit", onBroken); m.sys = Object.assign({}, m.sys, { freeBytes: realFree }); seen.off(); restoreReal(); }
});

test("R2: the copy holds real files: a data folder that is a link, and links inside it, are copied as what they point to; a link out of the folder is refused with its reason", { timeout: 60_000 }, async () => {
  fresh();
  // the real folder lives elsewhere; the configured data folder is a link to it, and its walletsql is a link inside it
  const real = path.join(USERDATA, "real-node-data"); fs.renameSync(dataDir(), real);
  const dbs = path.join(real, "1.1", "databases"); fs.renameSync(path.join(dbs, "walletsql"), path.join(real, "walletsql-store"));
  fs.symlinkSync(path.join(real, "walletsql-store"), path.join(dbs, "walletsql"));
  const link = path.join(USERDATA, "linked-data"); fs.symlinkSync(real, link); config.save({ dataFolder: link });
  let seen = useStandin("ok");
  try {
    const r = await m.rescueChain();
    assert.equal(r.result, "complete", r.error);
    const copy = fs.readdirSync(USERDATA).filter((n) => n.startsWith("linked-data-before-rescue-"));
    assert.equal(copy.length, 1, "one copy, beside the configured folder");
    const top = path.join(USERDATA, copy[0]), w = path.join(top, "1.1", "databases", "walletsql");
    assert.equal(fs.lstatSync(top).isSymbolicLink(), false, "the copy is a folder, not a link"); assert.equal(fs.lstatSync(w).isSymbolicLink(), false, "and holds no link");
    // the live files change: the copy does not
    fs.writeFileSync(path.join(real, "walletsql-store", "wallet.mv.db"), "changed after the copy");
    assert.equal(fs.readFileSync(path.join(w, "wallet.mv.db"), "utf8"), "the wallet");
    await m.stop();
  } finally { seen.off(); restoreReal(); }
  // a link that points out of the data folder: nothing copied, nothing written, not started, the link and its target said
  fresh(); const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-outside-"));
  fs.symlinkSync(outside, path.join(dataDir(), "1.1", "elsewhere")); seen = useStandin("ok");
  try {
    const r = await m.rescueChain();
    assert.equal(r.result, "failed"); assert.deepEqual(seen.spawns, []); assert.deepEqual(copies(), []); assert.equal(config.load().rescueEpisode, undefined);
    assert.equal(r.error, NM.RESCUE_COPY_FAILED.replace("{error}", "the link " + path.join(dataDir(), "1.1", "elsewhere") + " points outside the data folder, to " + fs.realpathSync(outside) + ": a copy would not hold what it points to"));
  } finally { seen.off(); restoreReal(); }
});

test("R3: every way into a rebuild copies first: a running node is stopped and goes through the copying rescue, never straight to megammrsync", async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  const src = main.slice(main.indexOf("async function rebuildChain(host) {"), main.indexOf('ipcMain.handle("mcd:rebuildChain"'));
  const run = async (state, result) => {
    const order = [];
    // CHANGED on purpose (0.20.65, review N2/R6, N4): the hold is taken before the stop, the stop is `quit` and a wait, the rebuild runs under that hold
    const node = { state, beginCopy: async () => { order.push("hold"); return "OWN"; }, endCopy: (o) => { if (o) order.push("end:" + o); },
      rescueChain: async (h, own) => { order.push("rescueChain " + h + (own ? " " + own : "")); node.state = result === "notneeded" ? "running" : "stopped"; return { result }; }, snapshot: () => ({ rescue: { result } }) };
    const stopForCopy = async () => { order.push("stop"); node.state = "stopped"; };
    const fn = new Function("config", "node", "mayStop", "held", "notBusy", "runResync", "seedgate", "megafile", "stopForCopy", src + "; return rebuildChain;")(
      { load: () => ({ megammrHost: "megammr.example:9001" }), save: () => order.push("save") }, node, async () => order.push("mayStop"), (op) => op(), () => {},
      async (c) => { order.push(c); return { status: true }; }, { scrubReply: (r) => r }, { resynced: async () => order.push("resynced") }, stopForCopy);
    return { r: await fn(), order };
  };
  const a = await run("running", "complete");
  assert.deepEqual(a.order.slice(0, 5), ["mayStop", "hold", "stop", "rescueChain megammr.example:9001 OWN", "end:OWN"], "held, stopped, then the rescue that copies first, under that hold");
  assert.ok(!a.order.some((x) => /^megammrsync/.test(x)), "no megammrsync before the copy");
  const b = await run("running", "notneeded");
  assert.ok(b.order.indexOf("rescueChain megammr.example:9001 OWN") < b.order.indexOf("megammrsync action:resync host:megammr.example:9001"), "a resync only after the copy was made");
  const c = await run("error", "complete");
  assert.deepEqual(c.order.slice(0, 1), ["rescueChain megammr.example:9001"]);
});

test("R4: one copy per rebuild: a start that finds an unfinished rebuild carries it on with the copy it made, or finishes that copy, and never makes another", { timeout: 60_000 }, async () => {
  // an earlier launch stopped in the middle of the rebuild: its record and its copy are there
  fresh();
  const stamp = "2026-12-08T10-00-00-000Z", made = dataDir() + "-before-rescue-" + stamp;
  fs.cpSync(dataDir(), made, { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8"));
  fs.writeFileSync(path.join(USERDATA, "config.json"), JSON.stringify(Object.assign(cfg, { rescueEpisode: { host: "eurobuddha.com:9001", stamp, backup: made },
    params: Object.assign({}, cfg.params, { rescuenode: "eurobuddha.com:9001" }) })));   // (before 0.20.65 the record was this parameter)
  let seen = useStandin("ok");
  try {
    await m.start(); assert.ok(m.rescueRun, "carried on"); await m.rescueRun;
    assert.equal(m.snapshot().rescue.result, "complete");
    assert.deepEqual(seen.spawns, ["eurobuddha.com:9001", "(none)"]);
    assert.deepEqual(copies(), [path.basename(made)], "the copy it had made, and no other");
    assert.equal(m.snapshot().rescue.backup, made); assert.equal(config.load().rescueEpisode, undefined, "over: the next start is a normal boot");
    await m.stop();
  } finally { seen.off(); restoreReal(); }
  // ...stopped while copying: its unfinished copy is replaced by a whole one, under the same name
  fresh(); seen = useStandin("ok");
  const partial = dataDir() + "-before-rescue-" + stamp + ".partial"; fs.mkdirSync(partial); fs.writeFileSync(path.join(partial, "cut"), "half");
  config.setRescueEpisode({ host: "eurobuddha.com:9001", stamp, backup: "" });
  try {
    await m.start(); await m.rescueRun;
    assert.equal(m.snapshot().rescue.result, "complete");
    assert.deepEqual(copies(), [path.basename(made)], "one whole copy, the cut one gone");
    assert.equal(fs.readFileSync(path.join(made, "1.1", "databases", "walletsql", "wallet.mv.db"), "utf8"), "the wallet");
    await m.stop();
  } finally { seen.off(); restoreReal(); }
  // and a real interruption: the app goes while the node rebuilds; the next launch uses the same copy
  fresh(); seen = useStandin("hang");
  try {
    const first = m.rescueChain("megammr.example:9001");
    for (let i = 0; i < 250 && !(m.rescueInfo && m.rescueInfo.stage === "rebuilding"); i++) await wait(20);
    assert.equal(copies().length, 1); const rec = config.load().rescueEpisode;
    assert.equal(rec.host, "megammr.example:9001"); assert.equal(rec.backup, path.join(USERDATA, copies()[0]), "the record names its copy");
    // the app is gone (this module is the next launch): the old process and its wait are cut off, not ended
    const p = m.proc; p.removeAllListeners("exit"); p.removeAllListeners("close"); p.stdout.removeAllListeners("data"); p.kill("SIGKILL");
    first.catch(() => {});
    Object.assign(m, { proc: null, state: "stopped", rescueRun: null, rescueInfo: null, resyncing: false }); m.releaseRpc();
    await first.catch(() => {});
    assert.deepEqual(config.load().rescueEpisode, rec, "the record is as the app left it");
    seen.off(); restoreReal(); seen = useStandin("ok");
    await m.start(); await m.rescueRun;
    assert.equal(m.snapshot().rescue.result, "complete"); assert.equal(copies().length, 1, "never a second copy");
  } finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

test("R5: a hold waits for what is already at the node before its own command is sent; a start that may rebuild is held before it exists", { timeout: 30_000 }, async () => {
  const http = require("http");
  let answered = 0;
  const server = http.createServer((req, res) => setTimeout(() => { answered = Date.now(); res.end(JSON.stringify({ status: true, response: {} })); }, 600));
  // a port the config accepts as basePort + 4 (1024 to 65535 - 600): never one of the system's own high ones, which config.save drops
  const port = await (async () => { for (;;) { const p = 20004 + Math.floor(Math.random() * 20000); try { await new Promise((ok, no) => { server.once("error", no); server.listen(p, "127.0.0.1", () => { server.off("error", no); ok(); }); }); return p; } catch (e) { if (e.code !== "EADDRINUSE") throw e; } } })();
  try {
    fresh({ basePort: port - 4 }); assert.equal(m.rpcPort(), port);
    m.proc = { pid: 1 };
    const sentAt = {};
    m.rpc = async (c) => { sentAt[c] = Date.now(); return { status: false, error: "refused" }; };
    // the wallet's poller is waiting for its answer when a stopping command comes
    const before = rpc.rpcCall(port, "test-secret", "balance");
    await wait(50);
    await m.runStopping("archive action:resync host:x.example:1");
    await before;
    assert.ok(sentAt["archive action:resync host:x.example:1"] >= answered, "sent only once the poller's command had its answer");
    // and a resync the same way
    answered = 0; const again = rpc.rpcCall(port, "test-secret", "coins"); await wait(50);
    await m.runResync("megammrsync action:resync host:x.example:1");
    await again;
    assert.ok(sentAt["megammrsync action:resync host:x.example:1"] >= answered && answered > 0);
  } finally { m.proc = null; m.releaseRpc(); restoreReal(); server.close(); }
});

test("R6: a hold is its owner's: a second stopping command is refused, never sent, and cannot end the first one's hold", async () => {
  fresh(); m.proc = { pid: 1 };
  const sent = [];
  try {
    m.rpc = async (c, opts) => { sent.push(c); return /^archive/.test(c) ? { status: true, response: { message: "shutting down now.. please restart after" } } : { status: false, error: "Invalid action" }; };
    await m.runStopping("archive action:resync host:x.example:1");
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_STOPPING);
    const second = await m.runStopping("reset action:chainsync archivefile:/x/a.gz").then(() => null, (e) => e);
    assert.ok(second && second.message === NM.HOLD_STOPPING && second.notSent === true, "refused with the first one's reason: " + second);
    await assert.rejects(m.runResync("megammrsync action:resync host:x.example:1"), { message: NM.HOLD_STOPPING });
    assert.deepEqual(sent, ["archive action:resync host:x.example:1"], "nothing else was sent");
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_STOPPING, "the first one's hold stands");
  } finally { m.proc = null; m.releaseRpc(); restoreReal(); }
});

test("R7: config.json is written whole or not at all, and a rebuild writes nothing before it knows the copy has room", { timeout: 30_000 }, async () => {
  fresh({ dataFolder: "/Volumes/External/minima-data" });
  const file = path.join(USERDATA, "config.json"), was = fs.readFileSync(file, "utf8");
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = function (target, data, ...rest) {   // a full disk: half of it lands, then ENOSPC
    if (typeof target === "number" || String(target).startsWith(USERDATA)) { const b = Buffer.from(String(data)); realWrite.call(fs, target, b.subarray(0, b.length >> 1)); throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); }
    return realWrite.call(fs, target, data, ...rest);
  };
  try { assert.throws(() => config.save({ megammrHost: "other.example:9001" }), /ENOSPC/); }
  finally { fs.writeFileSync = realWrite; }
  assert.equal(fs.readFileSync(file, "utf8"), was, "the old file, whole");
  assert.equal(config.load().dataFolder, "/Volumes/External/minima-data", "the data folder is not lost");
  assert.deepEqual(fs.readdirSync(USERDATA).filter((n) => n.startsWith("config.json") && n !== "config.json"), [], "nothing left beside it");
  // no room for the copy: config.json is not touched at all
  fresh(); const seen = useStandin("ok");
  const realFree = m.sys.freeBytes; m.sys = Object.assign({}, m.sys, { freeBytes: () => 1e6 });
  const writes = [], spy = (name) => { const f = fs[name]; fs[name] = function (a, ...rest) { if (String(a).startsWith(USERDATA) && /config\.json/.test(String(a))) writes.push(name + " " + path.basename(String(a))); return f.call(fs, a, ...rest); }; return () => { fs[name] = f; }; };
  const undo = ["writeFileSync", "openSync", "renameSync"].map(spy);
  try {
    const r = await m.rescueChain("megammr.example:9001");
    assert.equal(r.result, "failed"); assert.match(r.error, /^There is not enough free disk space/);
    assert.deepEqual(writes, [], "nothing written before the room was known");
  } finally { undo.forEach((u) => u()); m.sys = Object.assign({}, m.sys, { freeBytes: realFree }); seen.off(); restoreReal(); }
});

test("R8: a message is never cut through a word: an identifier that runs past the cut is kept whole", () => {
  const { cutAtWord } = require("../main/cuttext.js");
  const coin = "0x" + "AB12".repeat(16), addr = "MxG0" + "8".repeat(56);
  for (const id of [coin, addr]) for (let at = 2; at <= id.length; at++) {   // the cut falls inside it
    const text = "x".repeat(300 - at) + " " + id + " tail words after it";
    const out = cutAtWord(text, 300);
    assert.ok(out.includes(id), "kept whole when the cut falls " + at + " into it");
    assert.ok(out.endsWith("…") && out.length < text.length);
  }
  assert.equal(cutAtWord("short", 300), "short");
  const long = "y".repeat(140); assert.equal(cutAtWord("lead " + "z".repeat(290) + " " + long + " end", 300), "lead " + "z".repeat(290) + "…", "a longer word is left out whole, not cut");
  assert.equal(cutAtWord(long + long, 160), long + long, "one word is never cut");
  const ROOT = path.join(__dirname, "..");
  const nm = fs.readFileSync(path.join(ROOT, "main", "node-manager.js"), "utf8"), mf = fs.readFileSync(path.join(ROOT, "main", "megammrfile.js"), "utf8");
  assert.ok(nm.includes("cutAtWord(cmd, 160)") && !nm.includes("cmd.slice(0, 160)"), "the port owner's command");
  assert.ok(mf.includes('require("./cuttext").cutAtWord(') && !/const brief = [^\n]*\.slice\(0, 300\)/.test(mf), "a MegaMMR import's reason");
});

test("C3: a command that rewrites the chain or the wallet (a resync with a seed or a file, Restore from file, the Terminal) runs only after the data folder is copied aside", { timeout: 60_000 }, async () => {
  // the copy itself: the node off, beside the folder, whole, no rebuild record
  fresh(); const seen = useStandin("ok");
  try {
    const dst = await m.copyBeforeResync();
    assert.match(path.basename(dst), /^node-data-before-resync-[0-9TZ-]+$/);
    assert.equal(fs.readFileSync(path.join(dst, "1.1", "databases", "walletsql", "wallet.mv.db"), "utf8"), "the wallet");
    assert.equal(config.load().rescueEpisode, undefined, "not a rebuild: the next start is a normal boot");
    assert.ok(!fs.existsSync(dst + ".partial"));
    m.proc = { pid: 1 }; await assert.rejects(m.copyBeforeResync(), /The node is not off/); m.proc = null;
  } finally { seen.off(); restoreReal(); }
  // every route: the Terminal's stopping commands but quit, a megammrsync with a seed or a file (the Terminal and Resync), Restore from file
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  // CHANGED on purpose (0.20.65, review N2): each route runs its command INSIDE copyFirst, under one hold from before the stop
  assert.ok(main.includes("if (restore.isResync(command)) { await mayStop(); return seedgate.scrubReply(await held(() => copyFirst((own) => runResync(command, own))), command); }"));
  assert.ok(main.includes("quits ? node.runStopping(c) : copyFirst((own) => node.runStopping(c, own))"), "the Terminal: all but quit");
  assert.ok(main.includes("run: async (c) => { await guardStop(); return held(() => copyFirst((own) => runResync(c, own))); }"), "Restore from file");
  assert.equal(main.match(/copyFirst\(\(own\) =>/g).length, 3, "no route without it");
  // the order in main: stopped, copied, started, running, and only then the command; no copy, nothing run and the node started again
  const src = main.slice(main.indexOf("const notSentErr = "), main.indexOf("async function mayStop("));
  const run = async (copyFails, staysDown) => {
    const order = [];
    const node = { state: "running", proc: {}, starting: false, lastError: null, COPY_NOTHING_RUN: NM.COPY_NOTHING_RUN, COPY_NOT_UP: NM.COPY_NOT_UP, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED, stopTimes: { ceilingMs: 1_800_000 },
      lastSpawn: { java: "j", args: ["-a"] }, beginCopy: () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
      stop: async () => { order.push("stop"); node.state = "stopped"; node.proc = null; },
      copyBeforeResync: async () => { order.push("copy"); if (copyFails) throw new Error(NM.RESYNC_NO_SPACE); return "/x/node-data-before-resync-1"; },
      start: async () => { order.push("start"); if (staysDown) { node.state = "error"; node.lastError = "the port is in use"; } else { node.state = "running"; node.proc = {}; } },
      until: async (f) => f() };
    const r = await new Function("node", src + "; return copyFirst;")(node)((own) => { order.push("cmd:" + own); return "ran"; }).then((b) => b, (e) => e);
    return { r, order };
  };
  const ok = await run(false);
  assert.deepEqual(ok.order, ["hold", "stop", "copy", "start", "cmd:OWN", "end:OWN"]); assert.equal(ok.r, "ran");
  const no = await run(true);
  assert.ok(no.r instanceof Error && no.r.message === "Nothing was run: " + NM.RESYNC_NO_SPACE && no.r.notSent, String(no.r)); assert.deepEqual(no.order, ["hold", "stop", "copy", "start", "end:OWN"], "started again as it was, and nothing run");
  const down = await run(false, true);
  assert.equal(down.r.message, "The node's data folder was copied aside to /x/node-data-before-resync-1, but the node did not start again, so nothing was run: the port is in use");
  // said in the window's language: listed sentences of main
  const MS = require("../renderer/mainsaid.js");
  assert.equal(MS.read(no.r.message).code, "NODE_COPY_NOTHING_RUN"); assert.equal(MS.read(down.r.message).code, "NODE_COPY_NOT_UP");
});

// ---- 0.20.65, the re-review's findings (N1, N2, N4, N7, N8, N9, R4): each test here fails on 231124780bdb1f7783293d7fa604ea9f3a166b9a ----
const CASCADE_OK = () => fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
const untilState = async (want) => { for (let i = 0; i < 300 && m.state !== want; i++) await wait(20); return m.state; };

test("N1: a -conf file's lines end as the node reads them (\\n, \\r\\n or a bare \\r): rescuenode= and MDS after a bare \\r are refused too", { timeout: 60_000 }, async () => {
  const conf = () => path.join(USERDATA, "node.conf");
  const cases = [["p2pnodes=x\rrescuenode=example.com:9001\r", /^The config file given with -conf sets rescuenode/],
    ["p2pnodes=x\rmdsenable=true", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdsenable/],
    ["p2pnodes=x\r\n  -RescueNode = example.com:9001\r\n", /^The config file given with -conf sets rescuenode/],
    ["p2pnodes=x\n\rMDSPASSWORD=x\r", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdspassword/]];
  for (const [text, want] of cases) {
    fresh(); fs.writeFileSync(conf(), text); config.save({ params: { conf: conf() } });
    const seen = useStandin("ok");
    try { await m.start(); assert.deepEqual(seen.spawns, [], JSON.stringify(text) + ": not started"); assert.match(m.lastError, want, JSON.stringify(text)); }
    finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }   // (a node the old check let start is stopped here)
  }
});

test("N7: a message holding a path is never cut, whatever spaces the path holds", () => {
  const { cutAtWord } = require("../main/cuttext.js");
  for (const p of ["/Volumes/External Drive/Wallet Store/node-data/1.1/databases/walletsql/wallet.mv.db", "C:\\Users\\Jo Smith\\AppData\\Roaming\\Pandamonium Desktop\\node-data\\1.1"])
    for (let at = 1; at < p.length; at++) {
      const text = "x".repeat(300 - at) + " " + p + " and the words after it";
      assert.ok(cutAtWord(text, 300).includes(p), "whole when the cut falls " + at + " into it");
    }
});

test("N2 + N9: copyFirst holds the node from before its stop, through its exit and its start, until its command takes the hold over; that start is the process before, exactly", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK(); const seen = useStandin("ok");
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    const before = m.lastSpawn; assert.ok(before && Array.isArray(before.args) && before.args.length > 0, "what was started is kept");
    const own = await m.beginCopy();
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY, "held before the stop");
    const other = await rpc.rpcCall(PORT, "test-secret", "balance", { owner: "atomix" }).then(() => "sent", (e) => e);
    assert.ok(other instanceof Error && other.message === NM.HOLD_COPY && other.notSent === true, "another caller: " + other);
    await assert.rejects(m.start(), (e) => e.message === NM.HOLD_COPY, "no other start");
    await assert.rejects(m.rescueChain("megammr.example:9001"), (e) => e.message === NM.HOLD_COPY, "no rebuild");
    await assert.rejects(m.beginCopy(), (e) => e.notSent === true, "no second copy");
    await m.stop({ noSignal: true });   // the stand-in's `quit` checks it passes this hold, with its key
    assert.equal(m.proc, null); assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY, "still held once the process is gone");
    // N9: a setting saved meanwhile, and an unfinished rebuild's record, change nothing in this start
    config.save({ heapMb: 999 }); config.setRescueEpisode({ host: "megammr.example:9001", stamp: "s", backup: "" });
    await m.start({ owner: own, argv: before }); assert.equal(await untilState("running"), "running");
    assert.deepEqual(seen.spawns, ["(none)", "(none)"], "never with -rescuenode"); assert.deepEqual(m.lastSpawn.args, before.args, "exactly as before");
    assert.ok(!m.lastSpawn.args.includes("-Xmx999m"));
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY, "held through the start");
    let during = "";
    m.rpc = async (c, opts) => {
      if (c === "quit") { m.proc && m.proc.kill("SIGTERM"); return { status: true }; }
      if (/^archive/.test(c)) { assert.equal(opts && opts.throughHold, own.key); during = rpc.heldWhy(PORT); return { status: false, error: "Could not connect" }; }
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    };
    const j = await m.runStopping("archive action:resync host:h.example:9001", own);
    assert.equal(j.status, false); assert.equal(during, NM.HOLD_STOPPING, "taken over without a gap, under the command's own reason");
    assert.equal(m.copyOwner, null); assert.equal(rpc.heldWhy(PORT), "", "a refused command lets go");
  } finally { try { config.setRescueEpisode(null); } catch (e) {} seen.off(); if (m.copyOwner) m.endCopy(m.copyOwner); await m.stop().catch(() => {}); restoreReal(); }
});

test("N4: copyFirst's stop is `quit` and a wait, never a signal; a node that has not stopped in time is not copied and runs nothing", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK(); const seen = useStandin("ok"); const T0 = m.stopTimes; let p = null, realKill = null;
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    p = m.proc; realKill = p.kill.bind(p); const kills = []; p.kill = (sig) => { kills.push(sig); return true; };
    m.rpc = async () => ({ status: true });   // `quit` answered; the node is still saving and does not exit
    m.stopTimes = Object.assign({}, T0, { silenceMs: 40, termGraceMs: 40, killGraceMs: 40, afterSavedMs: 10, pollMs: 10, quitRetryMs: 20, noteAfterMs: 10, unansweredMs: 40, ceilingMs: 500 });
    await m.stop({ noSignal: true });
    assert.deepEqual(kills, [], "nothing signalled"); assert.equal(m.proc, p, "still running"); assert.equal(m.state, "stopping");
  } finally { m.stopTimes = T0; if (p) { p.kill = realKill; realKill("SIGKILL"); for (let i = 0; i < 100 && m.proc; i++) await wait(20); } m.stopGaveUp = null; seen.off(); restoreReal(); }
  // in main: nothing copied, nothing started, nothing run, and the reason said
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  const src = main.slice(main.indexOf("const notSentErr = "), main.indexOf("async function mayStop("));
  const order = [], node = { state: "running", proc: {}, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED, stopTimes: { ceilingMs: 1_800_000 }, lastSpawn: null,
    beginCopy: () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
    stop: async (o) => { order.push("stop " + JSON.stringify(o)); node.state = "stopping"; },
    copyBeforeResync: async () => order.push("copy"), start: async () => order.push("start"), until: async (f) => f() };
  const r = await new Function("node", src + "; return copyFirst;")(node)(() => order.push("cmd")).then((b) => b, (e) => e);
  assert.ok(r instanceof Error && r.notSent === true, String(r));
  assert.equal(r.message, "The node was told to quit and has not stopped after 30 minutes (it may still be saving), so nothing was copied and nothing was run. It was not forced to stop: wait until it has stopped by itself (the Node tab), then try again.");
  assert.deepEqual(order, ["hold", 'stop {"noSignal":true}', "end:OWN"]);
  assert.equal(require("../renderer/mainsaid.js").read(r.message).code, "NODE_COPY_NOT_STOPPED");
});

test("N8: a start that may rebuild is sent nothing, not even `status`: its boot is read from its open port and its log", { timeout: 30_000 }, async () => {
  fresh(); const calls = [], probe = m.rpcPortOpen, every = m.healthEveryMs, settle = m.bootSettleMs;
  m.rpc = async (c) => { calls.push(c); return { status: true, response: {} }; };
  m.rpcPortOpen = async () => true;
  Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "megammr.example:9001", rescueSeen: false, rescueBooted: false, bootOpenAt: 0, healthEveryMs: 20, bootSettleMs: 60 });
  try {
    real.startHealth.call(m);
    for (let i = 0; i < 100 && !m.rescueBooted; i++) await wait(20);
    assert.equal(m.rescueBooted, true, "its boot is seen"); await wait(100);
    assert.deepEqual(calls, [], "nothing was sent to it");
  } finally { m.stopHealth(); Object.assign(m, { proc: null, rescueHostAtStart: "", rescueBooted: false, rpcPortOpen: probe, healthEveryMs: every, bootSettleMs: settle }); restoreReal(); }
});

test("R4: a rebuild whose record cannot be cleared is never carried on: the next start clears it, or is refused with the reason, after an app restart too", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK(); config.setRescueEpisode({ host: "megammr.example:9001", stamp: "s", backup: "" });
  const realSet = config.setRescueEpisode; config.setRescueEpisode = (v) => { if (v === null) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); return realSet(v); };
  const seen = useStandin("ok");
  try {
    m.endEpisode();
    assert.equal(config.load().rescueEpisode.host, "megammr.example:9001", "still on disk");
    await m.start();
    assert.deepEqual(seen.spawns, [], "not started"); assert.equal(m.state, "error");
    assert.equal(m.lastError, NM.EPISODE_STUCK.replace("{error}", "ENOSPC: no space left on device, write").replace("{host}", "megammr.example:9001"));
    m.episodeStuck = null;   // the app started again: its marker carries it
    await m.start(); assert.deepEqual(seen.spawns, [], "nor after an app restart");
    config.setRescueEpisode = realSet;
    await m.start(); assert.equal(await untilState("running"), "running");
    assert.deepEqual(seen.spawns, ["(none)"], "cleared now: a normal boot"); assert.equal(copies().length, 0);
    assert.equal(config.load().rescueEpisode, undefined); assert.ok(!fs.existsSync(path.join(USERDATA, "rescue-episode-ended")));
  } finally { config.setRescueEpisode = realSet; seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

// ---- 0.20.65, the final check's five leftovers: tests 1 to 4 fail on bea05773d466dbeb64d64ce51e1f3dd907f5f130; test 5 shows what happens ----
test("final 1 (N2/R6): a rebuild of a running node takes the hold before its stop, and keeps it through the rebuild's copy until its own hold; one refused never stops the node", { timeout: 60_000 }, async () => {
  // in main: refused by the hold another stopping command owns, before anything is stopped
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  const src = main.slice(main.indexOf("async function rebuildChain(host) {"), main.indexOf('ipcMain.handle("mcd:rebuildChain"'));
  const order = [], node = { state: "running", beginCopy: async () => { order.push("hold?"); throw Object.assign(new Error(NM.HOLD_STOPPING), { notSent: true }); }, endCopy: () => {},
    stop: async () => order.push("stop"), rescueChain: async () => order.push("rescueChain"), snapshot: () => ({}) };
  const fn = new Function("config", "node", "mayStop", "held", "notBusy", "stopForCopy", src + "; return rebuildChain;")(
    { load: () => ({ megammrHost: "megammr.example:9001" }), save() {} }, node, async () => order.push("mayStop"), (op) => op(), () => {}, async () => order.push("stop"));
  await assert.rejects(fn(), (e) => e.message === NM.HOLD_STOPPING);
  assert.deepEqual(order, ["mayStop", "hold?"], "nothing stopped, nothing rebuilt");
  // in node-manager: one hold from before the stop, through the rebuild's copy, handed to the rebuild's own hold
  fresh(); CASCADE_OK(); const seen = useStandin("ok"), atBackup = [];
  const onStatus = (s) => { if (s.rescue && s.rescue.stage === "backup") atBackup.push(rpc.heldWhy(PORT)); }; m.on("status", onStatus);
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    const own = await m.beginCopy();
    await m.stop({ noSignal: true }); assert.equal(m.proc, null); assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY);
    await assert.rejects(m.rescueChain("megammr.example:9001"), (e) => e.message === NM.HOLD_COPY, "another rebuild is refused");
    const r = await m.rescueChain("megammr.example:9001", own);
    assert.equal(r.result, "notneeded", r.error);
    assert.ok(atBackup.length > 0 && atBackup.every((w) => w === NM.HOLD_COPY), "held while its copy was made: " + atBackup);
    assert.equal(seen.heldAtSpawn[1], NM.HOLD_RESCUE, "its own hold from before its process exists"); assert.equal(m.copyOwner, null);
  } finally { m.off("status", onStatus); seen.off(); if (m.copyOwner) m.endCopy(m.copyOwner); await m.stop().catch(() => {}); restoreReal(); }
});

test("final 3 (N8/R5): copyFirst's hold waits for what is already at the node before `quit`, and a poll that sent it goes no further: nothing passes the hold before the copy's own start", { timeout: 30_000 }, async () => {
  fresh({ contribute: true }); const http = require("http"), asked = []; let answeredAt = 0;
  const server = http.createServer((req, res) => {
    const c = decodeURIComponent(req.url.slice(1)); asked.push(c);
    if (c === "status") setTimeout(() => { answeredAt = Date.now(); res.end(JSON.stringify({ status: true, response: { chain: { block: 1 } } })); }, 300);
    else res.end(JSON.stringify({ status: true, response: {} }));
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "", keyModeChecked: false, walletCheck: null, healthTick: 0 });
  let own = null;
  try {
    real.startHealth.call(m); await wait(50);
    own = await m.beginCopy(); const resolvedAt = Date.now();
    assert.ok(answeredAt > 0 && resolvedAt >= answeredAt, "the hold waited for the status already sent");
    await wait(200);
    assert.deepEqual(asked, ["status"], "nothing else reached the node under the copy's hold");
    assert.equal(m.state, "starting", "and nothing was set from that stale answer");
    await assert.rejects(m.rpc("network"), (e) => e.notSent === true, "the app's own calls do not pass the hold before the copy's own start");
  } finally { m.stopHealth(); m.proc = null; if (own) m.endCopy(own); Object.assign(m, { state: "stopped" }); await new Promise((r) => server.close(r)); restoreReal(); }
});

test("final 4 (N7/R8): a MegaMMR file refused for a path holding \" @ \" or runs of spaces says that path whole; a coin's JSON after \" @ \" is still left out", () => {
  const mf = fs.readFileSync(path.join(__dirname, "..", "main", "megammrfile.js"), "utf8");
  const briefSrc = "const brief = " + mf.match(/ {2}const brief = (.*?);\s+\/\//)[1], whySrc = mf.match(/const why = (brief\(chk && chk\.error\)[^;]*);/)[1];
  const why = new Function("require", briefSrc + "; return (chk) => " + whySrc + ";")((p) => require(path.join(__dirname, "..", "main", p)));
  const p = "/Volumes/Backup @ Home/Wallet  Store/node.megammr";
  assert.equal(why({ error: "Could not read the file " + p }), "Could not read the file " + p);
  assert.equal(why({ error: "INVALID Coin proof! @ {\"coinid\":\"0x00\",\"amount\":\"1\"}" }), "INVALID Coin proof!");
  assert.equal(why({ error: "first line\nsecond line" }), "first line second line");
});

test("final 5 (R4, both the record and its marker cannot be written): after an app restart the start is refused before anything is touched, by the record's own rewrite or, with its copy gone, by the copy's free-space check", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK();
  const stamp = "2026-12-08T00-00-00-000Z", backup = dataDir() + "-before-rescue-" + stamp;
  fs.mkdirSync(backup); fs.writeFileSync(path.join(backup, "kept"), "the copy the rebuild made");
  config.setRescueEpisode({ host: "megammr.example:9001", stamp, backup });
  const was = fs.readFileSync(path.join(USERDATA, "config.json"), "utf8");
  // a full disk (or no inodes, or a folder that cannot be written): config.json and the marker cannot be written; no room for a copy
  const blocked = (f) => /^(config\.json|rescue-episode-ended)/.test(path.basename(String(f))), real = {};
  for (const name of ["writeFileSync", "openSync", "renameSync"]) {
    real[name] = fs[name];
    fs[name] = function (f, ...rest) { if (blocked(f) && (name !== "openSync" || /[wa+]/.test(String(rest[0] || "r")))) throw Object.assign(new Error("ENOSPC: no space left on device, open"), { code: "ENOSPC" }); return real[name].call(fs, f, ...rest); };
  }
  const freeWas = m.sys.freeBytes; m.sys = Object.assign({}, m.sys, { freeBytes: () => 0 });
  const seen = useStandin("ok");
  try {
    m.endEpisode();
    assert.ok(!fs.existsSync(path.join(USERDATA, "rescue-episode-ended")), "no marker could be made");
    m.episodeStuck = null;   // the app started again: nothing in memory either
    await m.start();
    assert.deepEqual(seen.spawns, [], "not started"); assert.equal(m.state, "error"); assert.match(m.lastError, /ENOSPC/);
    assert.equal(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8"), was, "the settings as they were");
    assert.deepEqual(copies(), [path.basename(backup)], "no other copy"); assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet");
    // its copy gone: the copy's own free-space check refuses, before anything is written
    assert.ok(m.episodeStuck, "that refusal ended the rebuild again: the rest of this launch refuses with EPISODE_STUCK");
    fs.rmSync(backup, { recursive: true, force: true }); m.episodeStuck = null;   // another app restart
    await m.start();
    assert.deepEqual(seen.spawns, [], "not started"); assert.equal(m.state, "error"); assert.match(m.lastError, /^There is not enough free disk space/);
    assert.equal(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8"), was); assert.deepEqual(copies(), []); assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet");
  } finally { for (const name in real) fs[name] = real[name]; m.sys = Object.assign({}, m.sys, { freeBytes: freeWas }); seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

// ---- Last check (review L2): every continuation of the health poll checks its generation after its await ----
test("L2: a probe or a reply that comes after the health poll was stopped changes nothing: the port probe, `keys`, the wallet check, the MegaMMR check", { timeout: 30_000 }, async () => {
  const later = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };
  const untilTrue = async (f) => { for (let i = 0; i < 150 && !f(); i++) await wait(20); return !!f(); };
  const saved = { rpcPortOpen: m.rpcPortOpen, rescueBootWatch: m.rescueBootWatch, walletMark: m.walletMark, releaseEngines: m.releaseEngines, megaCoins: m.megaCoins, readShutdown: m.readShutdown };
  const reset = () => { m.stopHealth(); Object.assign(m, saved, { proc: null, state: "stopped", rescueHostAtStart: "", rescueInfo: null, bootOpenAt: 0, walletCheck: null }); restoreReal(); };
  fresh();
  try {
    // the passive probe of a start that may rebuild: its port open long enough, so an answer now would call it booted
    const probe = later(), watched = [];
    Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "megammr.example:9001", rescueSeen: false, rescueBooted: false, polled: false, bootOpenAt: 1 });
    m.rpcPortOpen = () => probe.p; m.rescueBootWatch = function () { watched.push(1); return true; };
    real.startHealth.call(m); await wait(30); m.stopHealth(); probe.done(true); await wait(30);
    assert.equal(m.polled, false, "probe: not called booted"); assert.deepEqual(watched, []);
    reset();
    // `keys`, the wallet check and the MegaMMR check, each answering after the stop
    const keys = later(), mark = later(), coins = later(), asked = [], released = [];
    Object.assign(m, { proc: { pid: 1 }, state: "starting", keyModeChecked: false, keyModeAlert: null, keyModeTries: 0, megaChecked: false, megaShort: false, healthTick: 0 });
    m.rpc = async (c) => { asked.push(c); return c === "keys" ? keys.p : { status: true, response: { chain: { block: 1 } } }; };
    real.startHealth.call(m);
    assert.ok(await untilTrue(() => asked.includes("keys")), "keys asked"); m.stopHealth();
    keys.done({ status: true, response: { keys: [{ size: 64, depth: 3 }] } }); await wait(30);
    assert.equal(m.keyModeChecked, false, "keys: the mode not called verified from a late reply"); assert.equal(m.state, "starting");
    m.walletCheck = { before: "A", held: true, final: true, tries: 0 }; m.walletMark = () => mark.p; m.releaseEngines = async () => released.push(1);
    const gen = m.healthGen, settled = m.walletSettle(() => gen !== m.healthGen); m.stopHealth(); mark.done("A");
    assert.equal(await settled, false); assert.ok(m.walletCheck && m.walletCheck.held === true, "wallet check: nothing concluded"); assert.deepEqual(released, [], "no engine released");
    m.readShutdown = () => ({ ref: { coins: 100 } }); m.megaCoins = () => coins.p;
    const gen2 = m.healthGen, checked = m.megaCoinsCheck(() => gen2 !== m.healthGen); m.stopHealth(); coins.done(1); await checked;
    assert.equal(m.megaShort, false, "MegaMMR check: no note from a late reply");
    const nm = fs.readFileSync(path.join(__dirname, "..", "main", "node-manager.js"), "utf8");
    assert.ok(nm.includes("await this.walletSettle(stale)") && nm.includes("this.megaCoinsCheck(stale)") && nm.includes("await this.verifyKeyMode(stale)"), "the poll hands its generation to each");
  } finally { reset(); }
});
