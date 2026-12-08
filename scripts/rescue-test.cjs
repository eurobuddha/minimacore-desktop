// RECOVER WITH THE NODE OFF (0.18.384, ported from Pandamonium Desktop 0.20.64). On 7 Dec 2026 Pandamonium Desktop ran megammrsync while the app kept sending balance, coins and
// getaddress; the node reopened its databases after "All saved..", and every start since died with "Your Cascade is BROKEN". The way out
// was to type host:port into Startup Params by hand, and every Resync control was greyed out because the node was off. These pin:
//  1. nothing reaches a node that is being rebuilt (main/rpc.js holdNode), from any caller, but the rebuild's own command and `quit`;
//  2. a node that is off with a broken cascade offers the rebuild, and the rebuild runs whole by itself: the data folder copied aside,
//     -rescuenode passed for that one start only (never a saved parameter), the node's own rescue at boot, the node started again, the
//     result in words;
//  3. a rebuild that fails says the node's own reason, ends its record (the next start is a normal boot), and still offers the button;
// 0.18.385 (review of 0.18.384, R1-R8): -rescuenode and MDS are the app's alone; the copy holds real files; every route copies first; one
// copy per rebuild; a hold waits for what is in flight and is its owner's; config.json is written whole; no message cuts an identifier.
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
  config.save(Object.assign({ setupDone: true, walletDone: true, nodeKind: "minima", basePort: 29700, megammrHost: "megammr.example:9001" }, o || {}));
  fs.mkdirSync(path.dirname(wallet()), { recursive: true }); fs.writeFileSync(wallet(), "the wallet");
  Object.assign(m, { proc: null, state: "stopped", logs: [], rescueInfo: null, rescueRun: null, cascadeBroken: false, megammrBroken: false, lastError: null, rescueLaunch: "" });
  if (typeof m.releaseRpc === "function") m.releaseRpc();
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
      if (typeof this.rescueBootWatch === "function" && this.rescueBootWatch()) return;   // a start with -rescuenode: its boot answered (0.18.385)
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
      seen.otherCaller = rpc.rpcCall(PORT, "test-secret", "balance").then(() => "sent", (e) => e);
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

test("R1: -rescuenode is the app's alone: one left in Startup Params, in the extra arguments, in a -conf file or in the environment never reaches the node; MDS in a -conf file neither", { timeout: 60_000 }, async () => {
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
  assert.equal(JSON.parse(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8")).params.rescuenode, undefined, "not on disk either");
  assert.throws(() => config.save({ extraArgs: '-test "-rescuenode" evil.example:9001' }), /-rescuenode cannot be set in the extra arguments/);
  // a -conf file: the review's line, and MDS; for both node kinds
  const conf = path.join(USERDATA, "node.conf");
  for (const kind of ["minima", "parlons"]) for (const [line, want] of [['rescuenode=example.com:9001 phrase:"audit-only-example" anyphrase:true', /^The config file given with -conf sets rescuenode, which the app sets itself/],
    ["mdsenable=true", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdsenable, and this app never runs MDS\./]]) {
    fresh({ nodeKind: kind }); fs.writeFileSync(conf, "p2pnodes=x\n" + line + "\n"); config.save({ params: { conf } });
    seen = useStandin("ok");
    try {
      const args = m.buildArgs();
      assert.match(NM.startArgvProblem(args, ""), want, kind + ": " + line);
      if (kind === "minima") { await m.start(); assert.deepEqual(seen.spawns, [], line + ": not started"); assert.match(m.lastError, want); assert.equal(copies().length, 0); }
    } finally { seen.off(); restoreReal(); }
  }
  // the gate on the finished argv: -rescuenode only as the app's own, once, for that one start; MDS never; inside the Parlons -D string too
  const base = ["-jar", "m.jar", "-data", "/d"];
  assert.equal(NM.startArgvProblem(base.concat("-rescuenode", "megammr.example:9001"), "megammr.example:9001"), "", "the app's own");
  for (const [extra, own] of [[["-rescuenode", "megammr.example:9001"], ""], [["-rescuenode", "other.example:9001"], "megammr.example:9001"],
    [["-rescuenode", "megammr.example:9001", "-rescuenode", "megammr.example:9001"], "megammr.example:9001"], [["-mdsenable", "true"], ""],
    [["-Dparlons.node.args=-basefolder \"/d\" -rescuenode \"evil.example:9001\""], ""], [["--rescuenode=evil.example:9001"], ""]])
    assert.match(NM.startArgvProblem(base.concat(extra), own), /^The node was not started: its start command holds -(rescuenode|mdsenable), which only the app sets/, extra.join(" "));
  // the environment: the node reads MINIMA_<parameter>
  const env = NM.childEnv({ PATH: "/bin", MINIMA_RESCUENODE: "evil.example:9001", MINIMA_MDSENABLE: "true", PARLONS_NODE_ARGS: "-rescuenode x:1", JAVA_TOOL_OPTIONS: "-Dparlons.node.conf=/x", MINIMA_TEST: "kept" });
  assert.deepEqual(env, { PATH: "/bin", MINIMA_TEST: "kept" });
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

test("a running node is not rebuilt by rescueChain itself (main.js rebuildChain stops it first), and a bad host is refused before anything is saved", async () => {
  fresh();
  m.proc = { pid: 1 }; m.state = "running";
  try { await assert.rejects(m.rescueChain(), { message: NM.RESCUE_BUSY.replace("{state}", "running") }); }
  finally { m.proc = null; m.state = "stopped"; }
  await assert.rejects(m.rescueChain("host:9001 phrase:x"), /must be host:port/);
  assert.equal(config.load().rescueEpisode, undefined);
});

test("a Terminal command that stops the node or rewrites its chain holds it: nothing else is sent until that process exits; a refused one lets go at once", { timeout: 60_000 }, async () => {
  const restore = require("../main/stopguard.js");
  const cmds = ["megammrsync action:resync host:megammr.example:9001", "archive action:resync host:megammr.example:9001", "archive action:import file:/x/archive.gz", "reset action:chainsync archivefile:/x/a.gz",
    "mysql action:resync host:localhost:3306 database:db user:u password:p", "megammr action:import file:/x/m.mmr", "restore file:/x/b.bak", "vault action:resetkeys", "quit"];
  for (const c of cmds) assert.ok(restore.stopsNode(c), "a stopping command: " + c);
  assert.ok(!restore.stopsNode("balance") && !restore.stopsNode("archive action:integrity"));
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.ok(main.includes('require("./stopguard").stopsNode(ready) ? await stopping(() => quits ? node.runStopping(ready) : copyFirst((own) => node.runStopping(ready, own)), quits) : await run(ready)'), "every stopping command sent through mcd:cmd (Terminal, Settings' Resync, a restore) goes through runStopping, all but quit after the copy (review C3)");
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
      other = await rpc.rpcCall(PORT, "test-secret", "balance").then(() => "sent", (e) => e);
      assert.ok(other instanceof Error && other.message === why && other.notSent === true, c + ": another caller is refused: " + other);
      if (c === "vault action:resetkeys") {   // the user restarts it: `quit` passes the hold, and the new process takes commands
        m.rpc = async (x, opts) => { if (x === "quit") { assert.equal(opts && opts.throughHold, m.rpcHold && m.rpcHold.key); m.proc && m.proc.kill("SIGTERM"); return { status: true }; } throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
        await m.restart(); for (let i = 0; i < 200 && m.state !== "running"; i++) await wait(20);
        assert.equal(rpc.heldWhy(PORT), "", "restarted: released"); assert.equal(m.snapshot().restartRequired, "");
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

test("the hold covers every caller that reaches the node (rpcCall: wallet, Mail, miniMall, Vestr, AtomiX, PandaPools, the Web Wallet), and passes only the holder's own command", async () => {
  const release = rpc.holdNode(29999, "held for the test");
  try {
    for (const c of ["balance", "coins", "getaddress", "status", "send address:0x00 amount:1"]) {
      const e = await rpc.rpcCall(29999, "s", c).then(() => null, (x) => x);
      assert.ok(e && e.message === "held for the test" && e.notSent && e.held, c);
    }
    for (const forged of [true, { why: "held for the test" }]) {   // 0.18.385 (review R6): only the hold's own key passes, not any truthy value
      const e = await rpc.rpcCall(29999, "s", "quit", undefined, { throughHold: forged }).then(() => null, (x) => x);
      assert.ok(e && e.held, "a pass that is not the key is refused: " + JSON.stringify(forged));
    }
    const through = await rpc.rpcCall(29999, "s", "quit", undefined, { throughHold: release.key }).then(() => null, (x) => x);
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
  const PARAMS = require("../renderer/params.js");
  assert.ok(PARAMS.MANAGED.includes("rescuenode") && !PARAMS.GROUPS.flatMap((g) => g.items).some((i) => i.flag === "rescuenode"), "the app's own (review R1): not a parameter at all");
  assert.ok(app.includes("${g.items.filter(it => !it.hidden).map(it => paramControl(it, P[it.flag])).join(\"\")}"), "the raw flag is not a second, hidden-away setting");
  const auto = main.slice(main.indexOf('node.on("brokenExit"'), main.indexOf("});", main.indexOf('node.on("brokenExit"')));
  assert.ok(auto.includes("if (config.load().rescueAuto === false) return;") && auto.includes("rebuildChain().catch("));
  assert.ok(main.includes('ipcMain.handle("mcd:rebuildChain", (_e, host) => rebuildChain(host));') && fs.readFileSync(path.join(ROOT, "main", "preload.js"), "utf8").includes('rebuildChain: (host) => ipcRenderer.invoke("mcd:rebuildChain", host),'));
  // the Node tab's one button, and Settings with the node off: the rebuild, never "Waiting for the node…" alone
  assert.ok(app.includes('${s.rebuildOffered ? `<button class="btn btn--primary btn--full" id="nRebuild"') && app.includes('if (el("nRebuild")) el("nRebuild").onclick = () => rebuildChainAsk();'));
  // Settings with the node off (0.18.385, review behaviour 1): all of it, every recovery action there, each that needs the node starts it first
  const set = app.slice(app.indexOf("async function renderSettings()"), app.indexOf("function keysInfo("));
  assert.ok(set.includes('const [addr, keys, scripts] = running ? await Promise.all(') && !/if \(!running\) \{[^}]*return;/.test(set), "never a reduced page");
  assert.ok(set.includes('el("setRestore").onclick = async () => { try { await ensureNodeUp(); }') && set.includes('el("setReveal").onclick = async () => { try { await ensureNodeUp(); }'));
  assert.ok(set.includes('try { await ensureNodeUp(); await cmd(`backup password:"${pw}"`);') && set.includes("try { await ensureNodeUp(); } catch (e) { toast(ipcMsg(e), \"err\"); return; }".replace(/\\"/g, '"')));
  assert.ok(set.includes("if (cmdStr === `megammrsync action:resync host:${rhost}`) { await rebuildChainAsk(rhost); return; }"), "a plain Resync, node on or off, is the copying rebuild");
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

test("R3: every way into a rebuild copies first: a running node is stopped and goes through the copying rescue, never straight to megammrsync; Settings' plain Resync is that rebuild, the node on or off", async () => {
  const ROOT = path.join(__dirname, ".."), main = fs.readFileSync(path.join(ROOT, "main", "main.js"), "utf8");
  const src = main.slice(main.indexOf("async function rebuildChain(host) {"), main.indexOf('ipcMain.handle("mcd:rebuildChain"'));
  const run = async (state, result) => {
    const order = [];
    // CHANGED on purpose (0.18.385, review N2/C6, N4): the hold before the stop, the stop `quit` and a wait, the rebuild under that hold
    const node = { state, rescueRun: null, proc: null, stop: async () => { order.push("stop"); node.state = "stopped"; },
      beginCopy: async () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
      start: async () => { order.push("start"); node.state = "running"; }, until: async (f) => f(),   // CHANGED on purpose (review N6): the resync's node is started again
      runStopping: async (c) => { order.push(c); return { status: true }; },
      rescueChain: async (h, own) => { order.push("rescueChain " + h + (own ? " " + own : "")); node.state = result === "notneeded" ? "running" : "stopped"; return { result }; }, snapshot: () => ({ rescue: { result } }) };
    const fn = new Function("config", "node", "stopping", "stopForCopy", src + "; return rebuildChain;")(
      { load: () => ({ megammrHost: "megammr.example:9001" }), save: () => order.push("save") }, node, async (op) => { order.push("mayStop"); return op(); }, async () => { order.push("stop"); node.state = "stopped"; });
    return { r: await fn(), order };
  };
  const a = await run("running", "complete");
  assert.deepEqual(a.order.slice(0, 5), ["mayStop", "hold", "stop", "rescueChain megammr.example:9001 OWN", "end:OWN"], "held, stopped (the stop guard asks first), then the rescue that copies first, under that hold");
  assert.ok(!a.order.some((x) => /^megammrsync/.test(x)), "no megammrsync before the copy");
  const b = await run("running", "notneeded");
  assert.ok(b.order.indexOf("rescueChain megammr.example:9001 OWN") < b.order.indexOf("megammrsync action:resync host:megammr.example:9001"), "a resync only after the copy was made");
  assert.equal(b.r.how, "resync"); assert.equal(b.r.ok, true);
  const c = await run("error", "complete");
  assert.deepEqual(c.order.slice(0, 1), ["rescueChain megammr.example:9001"]);
  const app = fs.readFileSync(path.join(ROOT, "renderer", "app.js"), "utf8"), resync = app.slice(app.indexOf('el("setResync").onclick'), app.indexOf('el("setBackup").onclick'));
  assert.ok(resync.indexOf("if (cmdStr === `megammrsync action:resync host:${rhost}`) { await rebuildChainAsk(rhost); return; }") < resync.indexOf("await ensureNodeUp()") && resync.indexOf("await ensureNodeUp()") > 0, "a plain Resync is the rebuild, before anything starts the node");
});

test("R4: one copy per rebuild: a start that finds an unfinished rebuild carries it on with the copy it made, or finishes that copy, and never makes another", { timeout: 60_000 }, async () => {
  // an earlier launch stopped in the middle of the rebuild: its record and its copy are there
  fresh();
  const stamp = "2026-12-08T10-00-00-000Z", made = dataDir() + "-before-rescue-" + stamp;
  fs.cpSync(dataDir(), made, { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8"));
  fs.writeFileSync(path.join(USERDATA, "config.json"), JSON.stringify(Object.assign(cfg, { rescueEpisode: { host: "eurobuddha.com:9001", stamp, backup: made },
    params: Object.assign({}, cfg.params, { rescuenode: "eurobuddha.com:9001" }) })));   // (before 0.18.385 the record was this parameter)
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
    Object.assign(m, { proc: null, state: "stopped", rescueRun: null, rescueInfo: null }); m.releaseRpc();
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
    await m.runStopping("megammrsync action:resync host:x.example:1");
    await before;
    assert.ok(answered > 0 && sentAt["megammrsync action:resync host:x.example:1"] >= answered, "sent only once the poller's command had its answer");
  } finally { m.proc = null; m.releaseRpc(); restoreReal(); server.close(); }
  // held before it exists: the first test's heldAtSpawn, and the health poll passes its own `status` only until the rebuild begins
  const nm = fs.readFileSync(path.join(__dirname, "..", "main", "node-manager.js"), "utf8");
  assert.ok(nm.indexOf("if (rescueHost) this.holdRpc(HOLD_RESCUE);") < nm.indexOf("p = this.spawnFn(java, args"));
  // CHANGED on purpose (0.18.385, review N8): the health poll sends a start that may rebuild nothing at all, not even its own `status` (test N8)
  assert.ok(!nm.includes("const own = this.rescueHostAtStart") && nm.includes("if (this.rescueSeen || this.rescueBooted) return;") && nm.includes("if (stale() || !open) return;"));
});

test("R6: a hold is its owner's: a second stopping command is refused, never sent, and cannot end the first one's hold", async () => {
  fresh(); m.proc = { pid: 1 };
  const sent = [];
  try {
    m.rpc = async (c) => { sent.push(c); return /^archive/.test(c) ? { status: true, response: { message: "shutting down now.. please restart after" } } : { status: false, error: "Invalid action" }; };
    await m.runStopping("archive action:resync host:x.example:1");
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_STOPPING);
    for (const c of ["reset action:chainsync archivefile:/x/a.gz", "megammrsync action:resync host:x.example:1"]) {
      const second = await m.runStopping(c).then(() => null, (e) => e);
      assert.ok(second && second.message === NM.HOLD_STOPPING && second.notSent === true, c + ": refused with the first one's reason: " + second);
    }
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
  assert.equal(cutAtWord(long + long, 120), long + long, "one word is never cut");
  const nm = fs.readFileSync(path.join(__dirname, "..", "main", "node-manager.js"), "utf8");
  assert.ok(nm.includes("cutAtWord(cmd, 120)") && !nm.includes("cmd.slice(0, 120)"), "the port owner's command");
  assert.ok(!/parlons\.error = [^\n]*\.slice\(0, 300\)/.test(nm) && (nm.match(/this\.parlons\.error = cutAtWord\(/g) || []).length === 2, "the Parlons Node's reason");
});

test("C3: a command that rewrites the chain or the wallet (a resync with a seed or a backup file, Restore, the Terminal) runs only after the data folder is copied aside", { timeout: 60_000 }, async () => {
  // the copy itself: the node off, beside the folder, whole, no rebuild record
  fresh(); const seen = useStandin("ok");
  try {
    const dst = await m.copyBeforeResync();
    assert.match(path.basename(dst), /^node-data-before-resync-[0-9TZ-]+$/);
    assert.equal(fs.readFileSync(path.join(dst, "1.1", "databases", "walletsql", "wallet.mv.db"), "utf8"), "the wallet");
    assert.equal(config.load().rescueEpisode, undefined, "not a rebuild: the next start is a normal boot");
    m.proc = { pid: 1 }; await assert.rejects(m.copyBeforeResync(), /The node is not off/); m.proc = null;
    const freeWas = m.sys.freeBytes; m.sys.freeBytes = () => 0;   // no room: the resync words ("first", "try again"), never the rebuild's
    try { await assert.rejects(m.copyBeforeResync(), (e) => e.message.startsWith("There is not enough free disk space to copy the node's data folder aside first:") && e.message.endsWith("Free some disk space, then try again.") && !/rebuild|not started/.test(e.message)); }
    finally { m.sys.freeBytes = freeWas; }
  } finally { seen.off(); restoreReal(); }
  // the order in main: stopped, copied, started, running, and only then the command; no copy, nothing run
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  // CHANGED on purpose (0.18.385, review N2): the command runs INSIDE copyFirst, under one hold from before the stop
  const src = main.slice(main.indexOf("async function stopForCopy(own) {"), main.indexOf("/** A config patch from the window"));
  const run = async (copyFails) => {
    const order = [];
    const node = { state: "running", proc: {}, starting: false, lastError: null, lastSpawn: { java: "j", args: ["-a"] }, copyStopMs: 1_800_000, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED,
      beginCopy: () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
      stop: async () => { order.push("stop"); node.state = "stopped"; node.proc = null; },
      copyBeforeResync: async () => { order.push("copy"); if (copyFails) throw new Error(NM.RESYNC_NO_SPACE); return "/x/node-data-before-resync-1"; },
      start: async () => { order.push("start"); node.state = "running"; node.proc = {}; }, until: async (f) => f() };
    const fn = new Function("node", src + "; return copyFirst;")(node);
    const r = await fn((own) => { order.push("cmd:" + own); return "ran"; }).then((b) => b, (e) => e);
    return { r, order };
  };
  const ok = await run(false);
  assert.deepEqual(ok.order, ["hold", "stop", "copy", "start", "cmd:OWN", "end:OWN"]); assert.equal(ok.r, "ran");
  const no = await run(true);
  assert.ok(no.r instanceof Error && no.r.message === "Nothing was run: " + NM.RESYNC_NO_SPACE, String(no.r)); assert.deepEqual(no.order, ["hold", "stop", "copy", "start", "end:OWN"], "started again as it was, and nothing run");
});

test("C8: the Logs view and the start line never cut through a word: a path, an address or a hash stays whole", () => {
  const nm = fs.readFileSync(path.join(__dirname, "..", "main", "node-manager.js"), "utf8");
  assert.ok(nm.includes("this.logs.push(cutAtWord(l, 400));") && !nm.includes("l.slice(0, 400)"), "the log line");
  assert.ok(!nm.includes("a.slice(0, 57)"), "the start line's arguments");
  fresh(); const before = m.logs.length, id = "0x" + "C0FFEE00".repeat(8);
  m.log("x".repeat(395) + " " + id + " end");
  assert.ok(m.logs.slice(before).some((l) => l.includes(id)), "kept whole in the Logs view");
});

// ---- 0.18.385, the re-review's findings (N1, N2, N4, N6, N7, N8, N9, C4): each test here fails on 158698cb611fc44b879692cf27a456973f8e8646 ----
const CASCADE_OK = () => fs.writeFileSync(path.join(dataDir(), "1.1", "databases", "cascade.ok"), "1");
const untilState = async (want) => { for (let i = 0; i < 300 && m.state !== want; i++) await wait(20); return m.state; };

test("N1: a -conf file's lines end as the node reads them (\\n, \\r\\n or a bare \\r): rescuenode= and MDS after a bare \\r are refused too", { timeout: 60_000 }, async () => {
  const conf = () => path.join(USERDATA, "node.conf");
  const cases = [["p2pnodes=x\rrescuenode=example.com:9001\r", /^The config file given with -conf sets rescuenode/],
    ["p2pnodes=x\rmdsenable=true", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdsenable/],
    ["p2pnodes=x\r\n  -RescueNode = example.com:9001\r\n", /^The config file given with -conf sets rescuenode/],
    ["p2pnodes=x\n\rMDSPASSWORD=x\r", /^The config file given with -conf turns MiniDapps \(MDS\) on with mdspassword/]];
  for (const kind of ["minima", "parlons"]) for (const [text, want] of cases) {
    fresh({ nodeKind: kind }); fs.writeFileSync(conf(), text); config.save({ params: { conf: conf() } });
    const seen = useStandin("ok");
    try {
      assert.match(NM.startArgvProblem(m.buildArgs(), ""), want, kind + ": " + JSON.stringify(text));
      if (kind === "minima") { await m.start(); assert.deepEqual(seen.spawns, [], JSON.stringify(text) + ": not started"); assert.match(m.lastError, want); }
    } finally { seen.off(); await m.stop().catch(() => {}); restoreReal(); }   // (a node the old check let start is stopped here)
  }
});

test("N7: a message holding a path is never cut, whatever spaces the path holds", () => {
  const { cutAtWord } = require("../main/cuttext.js");
  for (const p of ["/Volumes/External Drive/Wallet Store/node-data/1.1/databases/walletsql/wallet.mv.db", "C:\\Users\\Jo Smith\\AppData\\Roaming\\minimaCore Desktop\\node-data\\1.1"])
    for (let at = 1; at < p.length; at++) {
      const text = "x".repeat(300 - at) + " " + p + " and the words after it";
      assert.ok(cutAtWord(text, 300).includes(p), "whole when the cut falls " + at + " into it");
    }
  fresh(); const before = m.logs.length, p = "/Volumes/External Drive/Wallet Store/node-data/1.1/databases/walletsql/wallet.mv.db";
  m.log("x".repeat(380) + " the file " + p + " could not be read");
  assert.ok(m.logs.slice(before).some((l) => l.includes(p)), "the Logs view keeps it whole");
});

test("N2 + N9: copyFirst holds the node from before its stop, through its exit and its start, until its command takes the hold over; that start is the process before, exactly", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK(); const seen = useStandin("ok");
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    const before = m.lastSpawn; assert.ok(before && Array.isArray(before.args) && before.args.length > 0, "what was started is kept");
    const own = await m.beginCopy();
    assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY, "held before the stop");
    const other = await rpc.rpcCall(PORT, "test-secret", "balance").then(() => "sent", (e) => e);
    assert.ok(other instanceof Error && other.message === NM.HOLD_COPY && other.notSent === true, "another caller: " + other);
    await assert.rejects(m.start(), (e) => e.message === NM.HOLD_COPY, "no other start");
    await assert.rejects(m.rescueChain("megammr.example:9001"), (e) => e.message === NM.HOLD_COPY, "no rebuild");
    await assert.rejects(m.beginCopy(), (e) => e.notSent === true, "no second copy");
    await assert.rejects(m.stop({ noSignal: true }), (e) => e.message === NM.HOLD_COPY, "no other stop (review L1)");
    await m.stop({ noSignal: true, owner: own });   // the stand-in's `quit` checks it passes this hold, with its key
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
  // in main: `mcd:nodeStart` and every stop are refused while copyFirst owns the node
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.ok(main.includes("  if (node.copyOwner) throw new Error(node.HOLD_COPY);"), "mayStop (every stop and restart goes through it)");
});

test("N4: copyFirst's stop is `quit` and a wait, never a signal; a node that has not stopped in time is not copied and runs nothing", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK(); const seen = useStandin("ok"); let p = null, realKill = null; const was = m.copyStopMs;
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    p = m.proc; realKill = p.kill.bind(p); const kills = []; p.kill = (sig) => { kills.push(sig); return true; };
    m.rpc = async () => ({ status: true });   // `quit` answered; the node is still saving and does not exit
    m.copyStopMs = 400;
    await Promise.race([m.stop({ noSignal: true }), wait(14_000)]);   // (past the 12 s SIGTERM of a plain stop)
    assert.deepEqual(kills, [], "nothing signalled"); assert.equal(m.proc, p, "still running"); assert.equal(m.state, "stopping");
  } finally { m.copyStopMs = was; if (p) { p.kill = realKill; realKill("SIGKILL"); for (let i = 0; i < 100 && m.proc; i++) await wait(20); } seen.off(); restoreReal(); }
  // in main: nothing copied, nothing started, nothing run, and the reason said
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  const src = main.slice(main.indexOf("async function stopForCopy(own) {"), main.indexOf("/** A config patch from the window"));
  const order = [], node = { state: "running", proc: {}, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED, copyStopMs: 1_800_000, lastSpawn: null,
    beginCopy: () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
    stop: async (o) => { order.push("stop " + JSON.stringify(o)); node.state = "stopping"; },
    copyBeforeResync: async () => order.push("copy"), start: async () => order.push("start"), until: async (f) => f() };
  const r = await new Function("node", src + "; return copyFirst;")(node)(() => order.push("cmd")).then((b) => b, (e) => e);
  assert.ok(r instanceof Error, String(r));
  assert.equal(r.message, "The node was told to quit and has not stopped after 30 minutes (it may still be saving), so nothing was copied and nothing was run. It was not forced to stop: wait until it has stopped by itself (the Node tab), then try again.");
  assert.deepEqual(order, ["hold", 'stop {"noSignal":true,"owner":"OWN"}', "end:OWN"]);   // CHANGED on purpose (review L1): the stop carries its owner
});

test("N6: a resync after a rebuild that was not needed is said done only once the node runs again; its stop is never forced", { timeout: 30_000 }, async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), at = main.indexOf("async function rebuildChain(");
  assert.ok(at > 0); const src = main.slice(at, main.indexOf("\n}\n", at) + 2);
  const run = async (how) => {
    const did = [], saved = [];
    const node = { rescueRun: null, state: "stopped", proc: null, starting: false, lastError: null,
      rescueChain: async () => { node.state = "running"; node.proc = {}; return { result: "notneeded" }; },
      runStopping: async (c) => { did.push(c); return { status: true, response: { message: "MegaMMR sync fininshed.. please restart" } }; },
      stop: async (o) => { did.push("stop " + JSON.stringify(o || {})); node.state = how === "stuck" ? "stopping" : "stopped"; node.proc = how === "stuck" ? {} : null; },
      start: async () => { did.push("start"); if (how === "down") { node.state = "error"; node.lastError = "the port is in use"; } else { node.state = "running"; node.proc = {}; } },
      until: async (f) => f(), snapshot: () => ({ rescue: null }) };
    const env = { node, config: { load: () => ({ megammrHost: "megammr.example:9001" }), save: (p) => saved.push(p) }, stopping: (fn) => fn(),
      RESYNC_NO_RESTART: "The chain was resynced, but the node did not start again: {why}" };
    const r = await new Function("env", "with (env) { " + src + "; return rebuildChain; }")(env)("megammr.example:9001");
    return { r, did, saved };
  };
  const ok = await run("up");
  assert.equal(ok.r.ok, true); assert.deepEqual(ok.did, ["megammrsync action:resync host:megammr.example:9001", 'stop {"noSignal":true}', "start"]); assert.deepEqual(ok.saved, [{ megammrHost: "megammr.example:9001" }]);
  const down = await run("down");
  assert.equal(down.r.ok, false, "never said done with the node off"); assert.equal(down.r.error, "The chain was resynced, but the node did not start again: the port is in use"); assert.deepEqual(down.saved, []);
  const stuck = await run("stuck");
  assert.equal(stuck.r.ok, false); assert.match(stuck.r.error, /^The chain was resynced, but the node did not start again: it has not stopped after the resync/);
  assert.ok(!stuck.did.includes("start"), "a node still stopping is not started");
  assert.ok(fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8").includes('"Resync failed: " + (r.error || '), "the window says the reason");
});

test("N8: a start that may rebuild is sent nothing, not even `status`: its boot is read from its open port and its log", { timeout: 30_000 }, async () => {
  fresh(); const http = require("http"), asked = [], every = m.healthEveryMs, settle = m.bootSettleMs;
  const server = http.createServer((req, res) => { asked.push(req.url); res.end("{}"); });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "megammr.example:9001", rescueSeen: false, rescueBooted: false, bootOpenAt: 0, healthEveryMs: 20, bootSettleMs: 60 });
  try {
    real.startHealth.call(m);
    for (let i = 0; i < 100 && !m.rescueBooted; i++) await wait(20);
    assert.equal(m.rescueBooted, true, "its boot is seen"); await wait(100);
    assert.deepEqual(asked, [], "nothing was sent to it");
  } finally { m.stopHealth(); Object.assign(m, { proc: null, rescueHostAtStart: "", rescueBooted: false, healthEveryMs: every, bootSettleMs: settle }); await new Promise((r) => server.close(r)); restoreReal(); }
});

test("C4: a rebuild whose record cannot be cleared is never carried on: the next start clears it, or is refused with the reason, after an app restart too", { timeout: 60_000 }, async () => {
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

// ---- 0.18.385, the final check's leftovers: tests 1 to 3 fail on 9f0aa44c6b96c60120e3b13b79ea982c8a1364b9; test 5 shows what happens ----
const rebuildFrom = (main, env) => {
  const at = main.indexOf("async function rebuildChain("), body = main.slice(at, main.indexOf("\n}\n", at) + 2);
  const sf = main.indexOf("async function stopForCopy(own) {"), helper = sf >= 0 ? main.slice(sf, main.indexOf("\n}\n", sf) + 2) : "";
  return new Function("env", "with (env) { " + helper + body + "; return rebuildChain; }")(env);
};
test("final 1 (N2/C6): a rebuild of a running node takes the hold before its stop, and keeps it through the rebuild's copy until its own hold; one refused never stops the node", { timeout: 60_000 }, async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), order = [];
  const node = { state: "running", rescueRun: null, proc: {}, beginCopy: async () => { order.push("hold?"); throw new Error(NM.HOLD_STOPPING); }, endCopy: () => {},
    stop: async () => { order.push("stop"); node.proc = null; }, rescueChain: async () => { order.push("rescueChain"); return { result: "complete" }; }, snapshot: () => ({}) };
  const fn = rebuildFrom(main, { node, config: { load: () => ({ megammrHost: "megammr.example:9001" }), save() {} }, stopping: async (f) => { order.push("mayStop"); return f(); } });
  await assert.rejects(fn("megammr.example:9001"), (e) => e.message === NM.HOLD_STOPPING);
  assert.deepEqual(order, ["mayStop", "hold?"], "nothing stopped, nothing rebuilt");
  fresh(); CASCADE_OK(); const seen = useStandin("ok"), atBackup = [];
  const onStatus = (s) => { if (s.rescue && s.rescue.stage === "backup") atBackup.push(rpc.heldWhy(PORT)); }; m.on("status", onStatus);
  try {
    await m.start(); assert.equal(await untilState("running"), "running");
    const own = await m.beginCopy();
    await m.stop({ noSignal: true, owner: own }); assert.equal(m.proc, null); assert.equal(rpc.heldWhy(PORT), NM.HOLD_COPY);
    await assert.rejects(m.rescueChain("megammr.example:9001"), (e) => e.message === NM.HOLD_COPY, "another rebuild is refused");
    const r = await m.rescueChain("megammr.example:9001", own);
    assert.equal(r.result, "notneeded", r.error);
    assert.ok(atBackup.length > 0 && atBackup.every((w) => w === NM.HOLD_COPY), "held while its copy was made: " + atBackup);
    assert.equal(seen.heldAtSpawn[1], NM.HOLD_RESCUE, "its own hold from before its process exists"); assert.equal(m.copyOwner, null);
  } finally { m.off("status", onStatus); seen.off(); if (m.copyOwner) m.endCopy(m.copyOwner); await m.stop().catch(() => {}); restoreReal(); }
});

test("final 2 (N4): the rebuild of a running node stops it with `quit` and a wait, never a signal; still there, it is not copied and not rebuilt", async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), order = [];
  const node = { state: "running", rescueRun: null, proc: {}, copyStopMs: 1_800_000, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED,
    beginCopy: async () => { order.push("hold"); return "OWN"; }, endCopy: (o) => order.push("end:" + o),
    stop: async (o) => { order.push("stop " + JSON.stringify(o || {})); node.state = "stopping"; },   // told to quit, still saving
    rescueChain: async () => { order.push("rescueChain"); return { result: "complete" }; }, snapshot: () => ({}) };
  const fn = rebuildFrom(main, { node, config: { load: () => ({ megammrHost: "megammr.example:9001" }), save() {} }, stopping: async (f) => f() });
  const r = await fn("megammr.example:9001").then((x) => x, (e) => e);
  assert.ok(r instanceof Error && r.message === NM.COPY_NOT_STOPPED.replace("{min}", "30"), String(r && r.message));
  assert.deepEqual(order, ["hold", 'stop {"noSignal":true,"owner":"OWN"}', "end:OWN"], "never a plain stop, never a rebuild (CHANGED on purpose, review L1: the stop carries its owner)");
});

test("final 3 (N8/C5): copyFirst's hold waits for what is already at the node before `quit`, and a poll that sent it goes no further: nothing passes the hold before the copy's own start, no state is set", { timeout: 30_000 }, async () => {
  fresh({ contribute: true }); const http = require("http"), asked = []; let answeredAt = 0;
  const server = http.createServer((req, res) => {
    const c = decodeURIComponent(req.url.slice(1)); asked.push(c);
    if (c === "status") setTimeout(() => { answeredAt = Date.now(); res.end(JSON.stringify({ status: true, response: { chain: { block: 1 } } })); }, 300);
    else res.end(JSON.stringify({ status: true, response: {} }));
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "", healthTick: 0 });
  let own = null;
  try {
    real.startHealth.call(m); await wait(50);
    own = await m.beginCopy(); const resolvedAt = Date.now();
    assert.ok(answeredAt > 0 && resolvedAt >= answeredAt, "the hold waited for the status already sent");
    await wait(200);
    assert.deepEqual(asked, ["status"], "no `network` under the copy's hold");
    assert.equal(m.state, "starting", "and no state set from that stale answer");
    await assert.rejects(m.rpc("network"), (e) => e.notSent === true, "the app's own calls do not pass the hold before the copy's own start");
  } finally { m.stopHealth(); m.proc = null; if (own) m.endCopy(own); m.state = "stopped"; await new Promise((r) => server.close(r)); restoreReal(); }
});

test("final 5 (C4, both the record and its marker cannot be written): after an app restart the start is refused before anything is touched, by the record's own rewrite or, with its copy gone, by the copy's free-space check", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK();
  const stamp = "2026-12-08T00-00-00-000Z", backup = dataDir() + "-before-rescue-" + stamp;
  fs.mkdirSync(backup); fs.writeFileSync(path.join(backup, "kept"), "the copy the rebuild made");
  config.setRescueEpisode({ host: "megammr.example:9001", stamp, backup });
  const was = fs.readFileSync(path.join(USERDATA, "config.json"), "utf8");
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
    assert.ok(m.episodeStuck, "that refusal ended the rebuild again: the rest of this launch refuses with EPISODE_STUCK");
    fs.rmSync(backup, { recursive: true, force: true }); m.episodeStuck = null;   // another app restart
    await m.start();
    assert.deepEqual(seen.spawns, [], "not started"); assert.equal(m.state, "error"); assert.match(m.lastError, /^There is not enough free disk space/);
    assert.equal(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8"), was); assert.deepEqual(copies(), []); assert.equal(fs.readFileSync(wallet(), "utf8"), "the wallet");
  } finally { for (const name in real) fs[name] = real[name]; m.sys = Object.assign({}, m.sys, { freeBytes: freeWas }); seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

// ---- Last check (review L1-L3) ----
const untilTrue = async (f, ms) => { for (let i = 0; i < (ms || 6000) / 20 && !f(); i++) await wait(20); return !!f(); };
test("L1: a rebuild under copyFirst's hold keeps its owner through adoption: another Stop or Start is refused, gets no key and arms no signal; mayStop refuses too", { timeout: 60_000 }, async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), at = main.indexOf("async function mayStop() {");
  const mayStop = new Function("node", "stopGuard", main.slice(at, main.indexOf("\n}\n", at) + 2) + "; return mayStop;")(
    { copyOwner: null, rescueActive: () => true, HOLD_COPY: NM.HOLD_COPY, HOLD_RESCUE: NM.HOLD_RESCUE, rescueInfo: { active: true }, rescueRun: Promise.resolve() }, { pass: async () => true });
  await assert.rejects(mayStop(), (e) => e.message === NM.HOLD_RESCUE, "the Stop button's guard refuses while a rebuild owns the node");
  fresh(); const seen = useStandin("ok"), timers = [], setT = global.setTimeout;
  try {
    const own = await m.beginCopy();
    await m.stop({ noSignal: true, owner: own });
    const run = m.rescueChain("megammr.example:9001", own);
    assert.ok(await untilTrue(() => m.proc && m.rescueInfo && m.rescueInfo.active && rpc.heldWhy(PORT) === NM.HOLD_RESCUE), "the rebuild runs, under its adopted hold");
    const p = m.proc, quits = [];
    const realCall = rpc.rpcCall; rpc.rpcCall = (...a) => { quits.push(a[2]); return realCall(...a); };
    global.setTimeout = (f, ms, ...r) => { timers.push(ms); return setT(f, ms, ...r); };
    try {
      await assert.rejects(m.stop(), (e) => e.message === NM.HOLD_RESCUE && e.notSent === true, "another stop is refused");
      await assert.rejects(m.restart(), (e) => e.message === NM.HOLD_RESCUE, "and another restart");
      await assert.rejects(m.start(), (e) => e.message === NM.HOLD_RESCUE, "and another start");
    } finally { global.setTimeout = setT; rpc.rpcCall = realCall; }
    assert.deepEqual(quits, [], "no `quit` with the holder's key"); assert.ok(!timers.includes(12_000) && !timers.includes(25_000), "no SIGTERM / SIGKILL timer: " + timers);
    assert.equal(m.proc, p); assert.notEqual(m.state, "stopping"); assert.equal(rpc.heldWhy(PORT), NM.HOLD_RESCUE);
    const r = await run;
    assert.equal(r.result, "complete", r.error); assert.deepEqual(seen.spawns, ["megammr.example:9001", "(none)"]);
    await m.stop(); assert.equal(m.proc, null, "once it has ended, the node is the user's again");
  } finally { global.setTimeout = setT; seen.off(); if (m.copyOwner) m.endCopy(m.copyOwner); await m.stop({ appQuit: true }).catch(() => {}); restoreReal(); }
});

test("L3: Apply & restart stops the node with `quit` and a wait under copyFirst's hold; still there, nothing is saved or started", async () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), did = [];
  const at = main.indexOf('ipcMain.handle("mcd:nodeRestart"'), sf = main.indexOf("async function stopForCopy(own) {");
  const src = (sf >= 0 ? main.slice(sf, main.indexOf("\n}\n", sf) + 2) : "") + main.slice(at, main.indexOf("\nipcMain.handle(", at + 1));
  const node = { proc: {}, state: "running", copyStopMs: 1_800_000, COPY_NOT_STOPPED: NM.COPY_NOT_STOPPED,
    beginCopy: async () => { did.push("hold"); return "OWN"; }, endCopy: (o) => did.push("end:" + o),
    stop: async (o) => { did.push("stop " + JSON.stringify(o || {})); node.state = "stopping"; },   // told to quit, still saving
    restart: async () => did.push("restart (stop with SIGTERM at 12 s, SIGKILL at 25 s)"), start: async (o) => did.push("start " + JSON.stringify(o || {})), snapshot: () => ({}) };
  const hs = {};
  new Function("ipcMain", "stopping", "saveConfigPatch", "node", src)({ handle: (n, f) => { hs[n] = f; } }, async (f) => f(), (p) => did.push("save " + JSON.stringify(p)), node);
  const r = await hs["mcd:nodeRestart"](null, { params: { megammr: false } }).then((x) => x, (e) => e);
  assert.ok(r instanceof Error && r.message === NM.COPY_NOT_STOPPED.replace("{min}", "30"), String(r && r.message));
  assert.deepEqual(did, ["hold", 'stop {"noSignal":true,"owner":"OWN"}', "end:OWN"], "never a forced stop; the new settings not saved, the node not started");
});

test("L3: a start with MegaMMR off copies the data folder aside before the node can delete megammr.mmr; without the room it is refused and nothing is touched", { timeout: 60_000 }, async () => {
  fresh(); CASCADE_OK();
  const mmr = path.join(dataDir(), "1.1", "databases", "megammr.mmr"); fs.writeFileSync(mmr, "the MegaMMR");
  const seen = useStandin("ok"), spawn0 = m.spawnFn, copyAt = [], mine = () => fs.readdirSync(USERDATA).filter((n) => n.startsWith("node-data-before-megammr-off-"));
  m.spawnFn = (...a) => { copyAt.push(mine().map((n) => fs.existsSync(path.join(USERDATA, n, "1.1", "databases", "megammr.mmr")))); return spawn0(...a); };
  const freeWas = m.sys.freeBytes;
  try {
    m.sys = Object.assign({}, m.sys, { freeBytes: () => 0 });
    await m.start();
    assert.deepEqual(seen.spawns, [], "not started"); assert.equal(m.state, "error"); assert.match(m.lastError, /would delete its MegaMMR file \(megammr\.mmr\)[\s\S]*not enough free disk space/);
    assert.deepEqual(mine(), [], "no copy"); assert.equal(fs.readFileSync(mmr, "utf8"), "the MegaMMR", "the file untouched");
    m.sys = Object.assign({}, m.sys, { freeBytes: freeWas });
    await m.start(); assert.equal(await untilState("running"), "running");
    assert.deepEqual(copyAt, [[true]], "one whole copy, megammr.mmr in it, before the process existed");
    config.save({ params: Object.assign({}, config.load().params, { megammr: true }) });
    await m.stop(); await m.start(); assert.equal(await untilState("running"), "running");
    assert.equal(mine().length, 1, "MegaMMR on: no copy");
  } finally { m.sys = Object.assign({}, m.sys, { freeBytes: freeWas }); seen.off(); await m.stop().catch(() => {}); restoreReal(); }
});

test("L2: a probe or a reply that comes after the health poll was stopped changes nothing", { timeout: 30_000 }, async () => {
  fresh(); let open;
  Object.assign(m, { proc: { pid: 1 }, state: "starting", rescueHostAtStart: "megammr.example:9001", rescueInfo: { active: true }, rescueSeen: false, rescueBooted: false, polled: false, healthTick: 0, bootOpenAt: 1 });   // its port open long enough: a probe that answers now calls it booted
  const realOpen = m.rpcPortOpen, watched = [];
  m.rpcPortOpen = () => new Promise((r) => { open = r; });
  const realWatch = m.rescueBootWatch; m.rescueBootWatch = function () { watched.push(1); };
  try {
    real.startHealth.call(m);
    assert.ok(await untilTrue(() => !!open, 3000), "the passive probe is out");
    m.stopHealth(); open(true); await wait(50);
    assert.equal(m.polled, false); assert.equal(m.bootOpenAt, 1); assert.deepEqual(watched, [], "nothing set, nothing watched");
  } finally { m.stopHealth(); m.rpcPortOpen = realOpen; m.rescueBootWatch = realWatch; Object.assign(m, { proc: null, state: "stopped", rescueInfo: null, rescueHostAtStart: "", bootOpenAt: 0 }); restoreReal(); }
});
