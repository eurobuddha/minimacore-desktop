/*
 * node-manager.js — owns the java child process running minima.jar.
 *
 * Responsibilities: resolve the JRE (bundled first, system fallback for dev), build the arg list from the
 * saved config, spawn/stop/restart, keep a log ring buffer, health-poll the RPC (status → block/version),
 * and emit status events the window/tray subscribe to. Stop is graceful: RPC `quit` first (clean H2/db
 * shutdown), SIGTERM as the fallback.
 *
 * The jar it runs: always the one shipped with the app (see jarPath — the in-app updater is disabled).
 */
const { app } = require("electron");
const { spawn, execFileSync } = require("child_process");
const EventEmitter = require("events");
const fs = require("fs");
const path = require("path");
const config = require("./config");
const portmap = require("./portmap");
const parlonsNotify = require("./parlons-notify");
const { rpcCall, holdNode } = require("./rpc");
const { cutAtWord } = require("./cuttext");
const { createNodeLog, scrub } = require("./nodelog");
const keymode = require("./keymode");
const { megammrHeapMb } = require("./importfile");
const PARAMS = require("../renderer/params.js");
const flavor = require("./flavor");
const writermark = require("./writermark");

const LOG_MAX_LINES = 800;
// Minima flags the Parlons Node refuses at boot (MinimaFlags.EXCLUDED): the app never passes them.
// The stock RPC ones are replaced by the node's loopback admin RPC (-Dparlons.node.rpc=true), which the
// app's RPC client reaches unchanged on basePort+4 (it ignores the Basic auth header).
const PARLONS_REFUSED = new Set(["rpc", "rpcenable", "rpcpassword", "rpccrlf", "seed", "anyseed", "dbpassword",
  "clean", "genesis", "test", "solo", "testchainlength", "daemon", "noshutdownhook", "jnlp", "help",
  // keetssidecar/keetsnode stay app-managed (buildParlonsArgs appends the bundled paths);
  // -keets itself now flows through: the pinned jar (0.2.124+) embeds the keets Minima
  // line. Pre-keets jars died on the flag, so the parlonsNode pin and this set move together.
  "keetssidecar", "keetsnode"]);
// A NAME, never a bare IP - see main/config.js megammrHost. The fork ships an empty node list, so this
// is the one peer a fresh install has; if it moves, that install has no way onto the network at all.
const PARLONS_DEFAULT_ROOTNODE = "eurobuddha.com:9001";
const HEALTH_EVERY_MS = 10_000;
// WHAT THE NODE PRINTS IS NOT ALL THE NODE'S OWN WORDS (0.19.104). Text from a remote party reaches its stdout: core
// logs a P2P peer's greeting version as it came, and the Parlons account logs fields of a contact's message. A line is
// therefore believed only when the WHOLE physical line is one the jar prints about itself:
//  - the block-mode boot line, exactly as core prints it (MinimaDB.loadAllDB: MinimaLogger.log("Using NEW Block number
//    as key uses keys!"), and MinimaLogger's prefix "Minima @ dd/MM/yyyy HH:mm:ss [<memory>] : "), anchored at both ends;
//  - the Parlons Node's status lines by the exact prefix it prints them with (ParlonsNodeMain, MinimaFlags), from the
//    first character of the line.
// The node's databases do not fit together (core/minima-core MinimaDB.java loadAllDB). Without -mobile it then HALTS at every start
// (Runtime.halt(0): exit code 0); with -mobile (the light role) it goes on with a start-up error and the MegaMMR that does not fit.
// Proven on a private chain (0.19.389): a MegaMMR file whose MegaMMR is newer than its blocks, imported, makes the first.
const MEGAMMR_BROKEN_HINT = "This node's MegaMMR does not fit its chain (the node says \"Your MEGAMMR is BROKEN\"), so the node stops at every start. Your wallet, keys and funds are not touched. Press Turn MegaMMR off on this Node tab: the MegaMMR file is deleted and the node starts again as a light node.";
const CASCADE_BROKEN_HINT = "This node's chain files do not fit together (the node says \"Your Cascade is BROKEN\"), so the node stops at every start. Your wallet, keys and funds are not touched. Press Rebuild chain from the network on this Node tab: the app copies the node's data folder aside, rebuilds the chain from your MegaMMR node and starts the node again.";
// REBUILD AT BOOT (-rescuenode, core MinimaDB.loadAllDB / Main MAIN_DO_RESCUE): a node whose chain files do not load says this line, runs
// `megammrsync action:resync host:<rescuenode>` itself a second later, logs that command's JSON reply, and halts (exit code 0).
const RESCUE_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : RESCUE NODE FOUND\.\. attempting rescue @ ([\w.-]+:\d+)$/;
const LOGGER_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : (.*)$/;
// What every other command is told while the node is rebuilt (main/rpc.js holdNode): said, never sent.
const HOLD_RESYNC = "The node is resyncing: nothing is sent to it until the resync has finished and the node has started again.";
const HOLD_RESCUE = "The node is rebuilding its chain from the network: nothing is sent to it until it has finished and started again.";
const RESCUE_SILENT = "The node stopped without saying how the rebuild went. Nothing else was changed: look at the Logs, then press Rebuild chain from the network again.";
const RESCUE_NOT_BEGUN = "The node stopped before the rebuild began: {why}";
const RESCUE_NO_RESTART = "The chain was rebuilt, but the node did not start again: {why}";
const RESCUE_SLOW = "The node is still rebuilding after {min} minutes. The app has stopped waiting for it, but has not stopped it: watch the Logs.";
const RESCUE_COPY_FAILED = "The node's data folder could not be copied aside before the rebuild ({error}), so the node was not started and nothing was changed.";
const RESCUE_NO_SPACE = "There is not enough free disk space to copy the node's data folder aside before the rebuild: the copy needs {need} (the folder and a margin), and {free} is free. Nothing was copied, the node was not started and nothing was changed. Free some disk space, then press Rebuild chain from the network again.";
// A Terminal command that stops the node or rewrites its chain (main/restore.js stopsNode): what every other command is told meanwhile
// main.js copyFirst (0.20.65, review N2, N4, R4): the one owner of the node from before its stop until the command it was copied for has
// been sent; the copy's own stop, never forced; a rebuild's record that could not be cleared
const HOLD_COPY = "The node is being stopped, copied aside and started again before a command that rewrites its chain or its wallet: nothing else is sent to it, starts it, stops it or rebuilds it until that command has been sent.";
const COPY_NOT_STOPPED = "The node was told to quit and has not stopped after {min} minutes (it may still be saving), so nothing was copied and nothing was run. It was not forced to stop: wait until it has stopped by itself (the Node tab), then try again.";
const EPISODE_STUCK = "The record of the last rebuild from the network could not be cleared from the app's settings ({error}), so the node was not started: started now, it would rebuild its chain from {host} again. Free some disk space, or make the app's settings folder writable, then start the node.";
// a start that may rebuild is never sent a command, not even `status` (review N8): its RPC port open, and no rebuild said for this long after, is its normal boot
const BOOT_SETTLE_MS = 3_000;
const HOLD_STOPPING = "The node is running a command that stops it or rewrites its chain: nothing else is sent to it until it has stopped or started again.";
// Before a Terminal or Settings command that rewrites the chain or the wallet (main.js copyFirst, 0.20.65, review C3 parity): said after
// "Nothing was run: ", with the node started again as it was
const RESYNC_COPY_FAILED = "The node's data folder could not be copied aside first ({error}).";
const RESYNC_NO_SPACE = "There is not enough free disk space to copy the node's data folder aside first: the copy needs {need} (the folder and a margin), and {free} is free. Free some disk space, then try again.";
const COPY_NOTHING_RUN = "Nothing was run: {why}";
const COPY_NOT_UP = "The node's data folder was copied aside to {backup}, but the node did not start again, so nothing was run: {why}";
const RESCUE_BUSY = "The node is not off (it is {state}): the chain is rebuilt from the network this way only while the node is stopped. Use Resync node while it runs.";
/**
 * What a copy of the folder `dir` will hold (0.20.65, review R2): { root: its real path, bytes: every file under it, a link counted as
 * what it points to }. A copy holds the real files, never links back at the folder it was taken from, so every link inside must point
 * to a place inside the folder, and no folder link may lead back into a folder that holds it (a copy without end). Throws, with the link
 * and where it points, when one does not.
 */
async function copyPlan(dir) {
  const root = await fs.promises.realpath(dir), inside = (p) => p === root || p.startsWith(root + path.sep);
  let bytes = 0;
  const walk = async (real, shown, open) => {
    for (const e of await fs.promises.readdir(real, { withFileTypes: true })) {
      const at = path.join(shown, e.name);
      let to = path.join(real, e.name);
      if (e.isSymbolicLink()) {
        try { to = await fs.promises.realpath(to); } catch (x) { throw new Error("the link " + at + " points to " + fs.readlinkSync(path.join(real, e.name)) + ", which does not exist"); }
        if (!inside(to)) throw new Error("the link " + at + " points outside the data folder, to " + to + ": a copy would not hold what it points to");
      }
      const st = await fs.promises.stat(to);
      if (st.isDirectory()) {
        if (open.includes(to)) throw new Error("the link " + at + " points back into a folder that holds it (" + to + "), so a copy would never end");
        await walk(to, at, open.concat(to));
      } else if (st.isFile()) bytes += st.size;
    }
  };
  await walk(root, dir, [root]);
  return { root, bytes };
}
const sizeText = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : Math.ceil(b / 1e6) + " MB";
const RESCUE_TIMES = Object.freeze({ rebuildMs: 120 * 60_000, upMs: 30 * 60_000, pollMs: 500 });
const BLOCK_BOOT_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : Using NEW Block number as key uses keys!$/;
const PARLONS = { version: /^\[parlons-node\] Parlons Node (\d+\.\d+\.\d+) /, up: "[parlons-node] account up: ", cape: "[parlons-node] Maxima cape up on port ",
  failed: ["[parlons-node] account layer FAILED to start: ", "[parlons-node] Maxima cape FAILED to start: "], refusing: "[parlons-node] REFUSING to start: " };
// THE NODE HAS SAVED (0.19.420): core prints one of these only once its databases are written (Main.shutdown: "Shut down completed
// OK.."; Main.NotifyMainListenerOfShutDown → ClearMainInstance: "Main Instance Cleared..", which megammrsync, restore, archive and
// the rest of the commands that shut the node's insides down print too, after their saveAllDB). The whole line, MinimaLogger's prefix.
const SAVED_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : (?:Shut down completed OK\.\.|Main Instance Cleared\.\.)$/;
// How a stop waits (stop, reclaimStaleNode: waitGone). The node's `quit` runs Main.shutdown, which writes every database before it
// answers: on a MegaMMR node that is megammr.mmr, 1.5 GB, deleted and written again (MiniFile.saveObjectDirect), and a cut file
// loads without a word at the next start. So nothing is signalled while the node may still be saving: only after it has said it
// saved, or after SILENCE with no output and no database file written. On 23 Nov 2026 the old 12 s SIGTERM cut a save and a 1.5 GB
// MegaMMR came back as 49.1 MB. (Windows has no gentle signal: there, "SIGTERM" ends the process at once.)
const STOP_TIMES = Object.freeze({ silenceMs: 10 * 60_000, termGraceMs: 2 * 60_000, killGraceMs: 30_000, afterSavedMs: 5_000, pollMs: 500, quitRetryMs: 2_000, noteAfterMs: 2_000,
  unansweredMs: 60_000, ceilingMs: 30 * 60_000 });
const SAVING_NOTE = "The node is saving its data: this can take a minute or two with a MegaMMR. Do not force-quit.";
// What a stop says while it waits, per case (0.19.430): the node has not answered `quit` and has not said it is shutting down; a node of
// an earlier launch is waited for at a start; the wait was given up (ceilingMs) with the node still running.
const ANSWER_NOTE = "The node has been told to stop and has not answered yet. Waiting for it: do not force-quit.";
const reclaimNote = (pid) => "This app's node from an earlier launch is still running (pid " + pid + "). It is waited for while it saves its data and stops, then the node starts: this can take a minute or two with a MegaMMR. Do not force-quit.";
const stillNote = (pid, min) => "The node (pid " + pid + ") has not stopped after " + min + " minutes and is still running. You can close the app: the next launch waits for this node before it starts one.";
// The node says it has BEGUN its shutdown (core Main.shutdown's first line: "Shut down started.." / "Shut down started.. Compacting All Databases").
/** the reply of a command that has shut the node's insides down and saved (megammrsync, megammr import, archive resync, restore) */
const SHUT_REPLY = /\brestart\b/i;
const STOP_REPLY = /restart|shutting down|shut\s+down|shutdown complete/i;   // a stopping command's answer that it did stop the node (runStopping)
// `vault action:resetkeys` answers this and then stops the core and closes its databases WITHOUT restarting it (core vault.java; review C9):
// the node is held until it is restarted, and says so in these words, to every caller and on the Node tab
const RESETKEYS_REPLY = /All private keys restored/i;
const RESTART_REQUIRED = "The wallet's keys were reset (vault resetkeys), and the node has stopped working until it is restarted: nothing is sent to it until then. Restart the node: Restart node on the Node tab, or stop and start it.";
const SHUT_STARTED_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : Shut down started\.\.(?: Compacting All Databases)?$/;
const SHUTDOWN_FILE = "minimacore-shutdown.json";   // in the data folder: how the last stop ended, and the MegaMMR it left (recordStop)
const DB_SUB_MAX = 64;         // the most files looked at in one folder under databases/ (dbTouchedAt)
const CONT_MAX = 64;           // the most lines read as the continuation of one cut line (nodeLine)
const LINE_MAX = 64 * 1024;   // a "line" the node never ends is cut here (it is then judged as the pieces it arrives in)
const NET_RESTART_COOLDOWN_MS = 10 * 60_000;   // a network restart drops every peer — never do it in a loop

/** Split a raw-args string into argv tokens, honoring single/double quotes. */
function tokenizeArgs(s) {
  if (!s || typeof s !== "string") return [];
  const out = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** Nothing listens on the node's RPC port (it is still booting, or already gone): a `quit` that certainly did not arrive. */
const refusedErr = (e) => !!e && (e.code === "ECONNREFUSED" || /ECONNREFUSED|not listening/.test(String(e.message)));

/** Bounded sleep. */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Is a pid alive (signal 0)? */
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; } }

/** Pids LISTENING on a TCP port. mac/linux: lsof; win32: netstat -ano. Empty on any failure. */
function listeners(port) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
        if (m && parseInt(m[1], 10) === port) pids.add(parseInt(m[2], 10));
      }
      return [...pids];
    }
    const out = execFileSync("lsof", ["-nP", "-t", "-iTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return [...new Set(out.split(/\s+/).filter(Boolean).map(x => parseInt(x, 10)).filter(n => n > 0))];
  } catch (e) { return []; }
}

/** A process's command line ("" if unknown). */
function commandOf(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("wmic", ["process", "where", "processid=" + pid, "get", "commandline", "/value"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const m = out.match(/CommandLine=(.*)/); return m ? m[1].trim() : "";
    }
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (e) { return ""; }
}

/**
 * Render an argv for the log with every secret value replaced, never merely shortened.
 *
 * Any flag the params manifest marks `type:"secret"` (-rpcpassword, -dbpassword, the -mysql DSN …) has its
 * VALUE dropped, whether it arrives as `-flag value` or as a single `-Dkey=value`. The rpcSecret is also
 * substring-replaced because the Parlons kind folds the whole Minima flag string into one -D argument.
 */
const KEYMODE_TRIES = 30;   // health ticks (10 s each) of asking for the node's keys before the app says it cannot read them
const JVM_LOCALE = ["-Duser.language=en", "-Duser.country=US"];
function redactArgs(args, rpcSecret) {
  const PARAMS = require("../renderer/params.js");
  const secretFlags = new Set();
  for (const g of PARAMS.GROUPS) for (const it of g.items) if (it.type === "secret") secretFlags.add(it.flag);
  secretFlags.add("rpcpassword");
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    const flag = a.replace(/^-+/, "").split("=")[0].toLowerCase();
    if (a.startsWith("-") && secretFlags.has(flag)) {
      if (a.includes("=")) { out.push(a.slice(0, a.indexOf("=") + 1) + "•••"); continue; }
      out.push(a); if (i + 1 < args.length && !String(args[i + 1]).startsWith("-")) { out.push("•••"); i++; }
      continue;
    }
    out.push(a);   // whole (0.19.221): an argument can be a path or an id, and a cut one cannot be copied; secrets are redacted above
  }
  let line = out.join(" ");
  if (rpcSecret) line = line.split(rpcSecret).join("•••");
  for (const f of secretFlags) {                       // inside the one quoted -Dparlons.node.args= blob
    line = line.replace(new RegExp("(-" + f + "\\s+)(\"[^\"]*\"|\\S+)", "gi"), "$1•••");
  }
  return line;
}

function killPid(pid, signal) {
  try {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", signal === "SIGKILL" ? "/F" : "/T"], { stdio: "ignore" });
    else process.kill(pid, signal);
  } catch (e) {}
}

class NodeManager extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.state = "stopped";       // stopped | starting | running | stopping | error
    this.lastError = null;
    this.logs = [];
    this.health = null;           // { block, time, version, connections, incoming, acceptingInLinks, p2pAddress }
    this.healthTimer = null;
    this.healthTick = 0;
    this.startedTs = 0;
    this.wasMapped = false;
    this.lastNetRestart = 0;
    this.spawnFn = spawn;         // the one place java is launched from (scripts/keymode-test.cjs puts a stand-in here)
    this.sys = { listeners, commandOf, alive, killPid, sleep, now: Date.now, freeBytes: (dir) => { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } };   // what is asked of the OS about other processes (scripts/flavor-test.cjs puts stand-ins here)
    this.stopTimes = STOP_TIMES;  // how long a stop waits before it signals (waitGone); the tests shorten them
    this.stopNote = "";           // said while a stop waits for the node to save (SAVING_NOTE)
    this.shutdownNotes = [];      // said from a start on: the last stop was cut short, the MegaMMR looks incomplete (startNotes, megaCoinsCheck)
    // this node's RPC (the tests put a stand-in here too). The app's own calls pass the copy's hold (copyOwner) while it owns the node: the boot
    // check, the key-mode check and the stop's `quit` of the node it stops, copies and starts (main.js copyFirst, review N2)
    this.rpc = (cmd, opts) => rpcCall(this.rpcPort(), config.rpcSecret(), cmd, this.copyOwner && this.copyOwner.forward && !(opts && opts.throughHold) ? Object.assign({}, opts, { throughHold: this.copyOwner.key }) : opts);
    this.copyOwner = null;        // main.js copyFirst's hold, from before its stop until its command is sent (beginCopy, adoptHold, endCopy)
    this.lastSpawn = null;        // { java, args } of the last process started: a start after a failed copy is that one again (review N9)
    this.episodeStuck = null;     // { host, error }: a rebuild ended, its record could not be cleared; no start until it is (review R4)
    this.healthEveryMs = HEALTH_EVERY_MS; this.bootSettleMs = BOOT_SETTLE_MS;   // the tests shorten them
    this.rpcHold = null;          // while set, main/rpc.js sends this node nothing but the holder's own commands (holdRpc: its release, with .key)
    this.rescueLaunch = "";       // -rescuenode for the next start ONLY (rescueChain, or an unfinished rebuild found at a start): never a saved parameter
    this.rescueInfo = null;       // the last rebuild from the network (-rescuenode): { active, host, stage, backup, result, error, connected, proofs }
    this.rescueRun = null;        // its wait, while one runs (rescueWait)
    this.rescueTimes = RESCUE_TIMES;
    this.keyModeChecked = false;  // the running node's keys were read and are of the recorded mode (once per start)
    this.polled = false;          // this node start has answered a health poll: its boot is over (the boot line is believed only before)
    this.carry = { out: "", err: "" };   // the unfinished last line of each of the node's streams
    this.cont = { out: null, err: null };   // per stream: what follows is the CONTINUATION of a cut line, read by nothing (nodeLine)
    this.secret = "";             // the RPC secret of this node start, for log() to take out of every line
    this.replacingWallet = false; // a wallet-replacing megammrsync is running (runResync): it holds the trading engines
    this.walletCheck = null;      // owed after a wallet-replacing megammrsync: { before, held, final, tries } (runResync, walletSettle)
    this.keyModeAlert = "";       // the running node was found in the OTHER mode and stopped: no start until the app is reopened
    // Parlons Node (nodeKind "parlons"): the account's readiness comes from the jar's own log lines,
    // not from `status` (the chain is up well before the account has attached to the relays).
    this.parlons = { ready: false, error: "", version: "", cape: false };
    portmap.setLogger(line => this.log(line));
    portmap.on("status", st => {
      // Late mapping recovery: after ~1h with no in-links the jar flips isAcceptingInLinks=false and
      // leaves it off until its network layer restarts. If the mapping only comes good after that, restart
      // just the network layer so the node starts advertising itself again.
      //
      // Fire on the TRANSITION into mapped, not on any event that happens to carry state==="mapped":
      // portmap emits on every setStatus AND from discoverHostInfo, so a single cycle can emit "mapped"
      // more than once. `acceptingInLinks` also only refreshes every ~30s, so it stays stale-false right
      // after a restart — without the cooldown we'd tear the peer connections down repeatedly.
      const nowMapped = st.state === "mapped";
      const becameMapped = nowMapped && !this.wasMapped;
      this.wasMapped = nowMapped;
      if (becameMapped && this.proc && this.startedTs && Date.now() - this.startedTs > 70 * 60_000 &&
          this.health && this.health.acceptingInLinks === false &&
          Date.now() - this.lastNetRestart > NET_RESTART_COOLDOWN_MS) {
        this.lastNetRestart = Date.now();
        this.log("[app] port mapped late — restarting the node's network layer to re-enable inbound");
        rpcCall(this.rpcPort(), config.rpcSecret(), "network action:restart").catch(e => {});
      }
      this.emit("status", this.snapshot());
    });
  }

  /**
   * The jar to run: always the one shipped with the app.
   *
   * This used to prefer an updater-managed copy in userData. With the updater disabled that
   * precedence became a trap: anyone who had ever run it would keep booting their downloaded jar
   * forever, so a shipped fix — the Wallet.signData one-time-signature fix among them — would never
   * reach them. Any stale userData jar is now ignored rather than deleted; nothing reads it.
   */
  jarPath() {
    const name = this.kind() === "parlons" ? "parlons-node.jar" : "minima.jar";
    return app.isPackaged
      ? path.join(process.resourcesPath, name)
      : path.join(__dirname, "..", "resources", name);
  }

  /**
   * THE one answer to "can the bundled node run a block-as-key-uses wallet?", for whichever jar this node
   * kind runs. Read from the jar itself, once (main/keymode.js). False for both jars shipped today.
   */
  blockKeysSupported() { return keymode.jarSupportsBlock(this.jarPath()); }

  /** Why the node must not start with the wallet's recorded key mode ("" = it may). See keymode.startProblem. */
  keyModeProblem() {
    const cfg = config.load();
    return keymode.startProblem({ mode: cfg.keyMode, supported: this.blockKeysSupported(),
      folderMode: keymode.folderKeyMode(cfg.dataFolder || config.defaultDataFolder()), extraArgs: cfg.extraArgs,
      params: cfg.params, confFile: cfg.params && cfg.params.conf });
  }

  /** "parlons" (parlons-node.jar: node + Parlons account + relay when contributing) or "minima". */
  kind() { return config.load().nodeKind === "minima" ? "minima" : "parlons"; }

  /** The node's data folder (also where the Parlons account keeps its files: account.txt, invite.txt,
   *  panel-ticket.txt, panel.txt). */
  dataDir() { const cfg = config.load(); return cfg.dataFolder || config.defaultDataFolder(); }

  /** The account's local web panel port (loopback), Parlons kind only. */
  panelPort() { return config.load().basePort + 586; }
  /** The Maxima relay (cape) port when contributing: the P2P port itself (one public port). */
  capePort() { return config.load().basePort; }

  /** Bundled jlink JRE when packaged; system `java` in dev. Windows launches java.exe. */
  javaPath() {
    const exe = process.platform === "win32" ? "java.exe" : "java";
    const bundled = app.isPackaged
      ? path.join(process.resourcesPath, "jre", "bin", exe)
      : path.join(__dirname, "..", "resources", "jre", "bin", exe);
    return fs.existsSync(bundled) ? bundled : "java";
  }

  rpcPort() {
    const c = config.load();
    return parseInt(c.rpcPortManual, 10) || (c.basePort + 4);
  }

  buildArgs() {
    const cfg = config.load();
    const dataDir = cfg.dataFolder || config.defaultDataFolder();
    fs.mkdirSync(dataDir, { recursive: true });
    if (this.kind() === "parlons") return this.buildParlonsArgs(cfg, dataDir);
    // App-managed base: the app depends on these, so it sets them itself (they're excluded from params).
    // The JVM's locale is pinned (0.19.223): the node lower-cases a command's verb with the default locale, so on a Turkish
    // system "SIGN" read as "sıgn" and "sİgn" as "sign", past every check here that reads the verb.
    const args = [...JVM_LOCALE, "-jar", this.jarPath(),
      "-data", dataDir,
      "-basefolder", dataDir,
      "-port", String(cfg.basePort),
      "-rpcenable", "true",
      "-rpcpassword", config.rpcSecret(),
      "-daemon", "true"];
    if (cfg.rpcPortManual) args.push("-rpc", String(this.rpcPort()));   // else the node uses -port + 4

    // Every other minima.jar startup flag comes from the user-configured params (bool → `-flag`,
    // value/int/secret → `-flag <value>`). This is the single source of truth — the wizard fills it from
    // the Network/Wallet presets AND the full advanced editor.
    const params = config.effectiveParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === true) args.push("-" + k);
      else if (v === false || v === "" || v == null) continue;
      else args.push("-" + k, String(v));
    }

    // keets transport: app-managed sidecar path + runtime. The jar's KeetsManager sets
    // ELECTRON_RUN_AS_NODE=1 on the child, so our own Electron binary IS the node runtime —
    // no system node needed.
    if (params.keets) {
      const sidecar = app.isPackaged
        ? path.join(process.resourcesPath, "keets-sidecar", "index.js")
        : path.join(__dirname, "..", "resources", "keets-sidecar", "index.js");
      args.push("-keetssidecar", sidecar, "-keetsnode", process.execPath);
    }

    // The wallet's key mode: -blockaskeyuses -lowram for a block wallet, neither for a classic one.
    args.push(...keymode.startFlags(cfg.keyMode));
    // -rescuenode: the app's own, for the one start that rebuilds the chain (0.20.65: never from Startup Params, never from a -conf file)
    if (this.rescueLaunch) args.push("-rescuenode", this.rescueLaunch);

    // Additional raw args, appended verbatim (quote-aware split). Never a key-mode flag (start() refuses those first).
    // never MDS (0.19.291); never the Keets setting's own flags, which a value stored before 0.19.441 may still hold
    for (const tok of PARAMS.withoutKeetsOwned(tokenizeArgs(cfg.extraArgs))) if (!PARAMS.keyModeArg(tok) && !PARAMS.mdsArg(tok)) args.push(tok);
    return args;
  }

  /**
   * The Parlons Node takes NO command-line flags: every knob is a -D property before -jar, and Minima's
   * own flags travel inside ONE quoted -Dparlons.node.args string (the jar's tokeniser honours quotes,
   * so a data folder with spaces is fine). Same data folder layout as minima.jar (<data>/1.1/…), proven
   * on a copy of a real node folder, so switching kinds keeps the wallet.
   */
  buildParlonsArgs(cfg, dataDir) {
    const params = config.effectiveParams();
    const megammr = !!params.megammr;
    const heap = megammr ? megammrHeapMb(cfg.heapMb) : (parseInt(cfg.heapMb, 10) > 0 ? parseInt(cfg.heapMb, 10) : 1536);
    const q = (v) => '"' + String(v).replace(/(["\\])/g, "\\$1") + '"';
    const flags = ["-basefolder", q(dataDir)];
    for (const [k, v] of Object.entries(params)) {
      if (PARLONS_REFUSED.has(k) || k === "megammr") continue;   // megammr goes through its own -D below
      if (v === true) flags.push("-" + k);
      else if (v === false || v === "" || v == null) continue;
      else flags.push("-" + k, q(v));
    }
    flags.push(...keymode.startFlags(cfg.keyMode));   // the wallet's key mode (see buildArgs)
    if (this.rescueLaunch) flags.push("-rescuenode", q(this.rescueLaunch));   // the app's own, for one start (see buildArgs)
    for (const tok of PARAMS.withoutKeetsOwned(tokenizeArgs(cfg.extraArgs))) {   // as buildArgs (0.19.441)
      const key = tok.replace(/^-+/, "").toLowerCase();
      if (PARAMS.keyModeArg(tok) || PARAMS.mdsArg(tok)) continue;   // never MDS (0.19.291)
      if (tok.startsWith("-") && PARLONS_REFUSED.has(key)) continue;
      flags.push(/\s/.test(tok) ? q(tok) : tok);
    }
    // keets transport, same as the minima kind: app-managed sidecar path + runtime.
    // The jar's KeetsManager sets ELECTRON_RUN_AS_NODE=1 on the child, so our own
    // Electron binary IS the node runtime. `-keets` itself came through the params
    // loop above (def true), so only add the pair when it did.
    if (params.keets) {
      const sidecar = app.isPackaged
        ? path.join(process.resourcesPath, "keets-sidecar", "index.js")
        : path.join(__dirname, "..", "resources", "keets-sidecar", "index.js");
      flags.push("-keetssidecar", q(sidecar), "-keetsnode", q(process.execPath));
    }
    const args = [
      ...JVM_LOCALE,   // as the minima kind (0.19.223)
      "-Xmx" + heap + "m",
      "-Dparlons.node.data=" + dataDir,
      "-Dparlons.node.port=" + cfg.basePort,
      "-Dparlons.node.rpc=true",
      "-Dparlons.node.megammr=" + megammr,
      // One public port: when contributing, the Maxima relay rides the Minima P2P port (the fork hands
      // Parlons clients over by their greeting), so the mapping the app already holds is the only one.
      "-Dparlons.relay.port=" + (cfg.contribute ? "shared" : "0"),
      "-Dparlons.panel.port=" + this.panelPort(),
      "-Dparlons.gateway.port=" + (cfg.basePort + 584),
      // KeetChat lives in THIS app's Chat tab on both kinds (0.18.17+): the jar's own keets
      // bridge must stand down or two drainers would steal the inbox from each other.
      // Parlons keeps Parlons (Maxima) chats; keets chats come into KeetChat.
      "-Dparlons.node.keetschat=off"
    ];
    if (cfg.network === "custom" && cfg.customConnect) args.push("-Dparlons.node.connect=" + cfg.customConnect);
    else if (!params.p2prootnode && !params.connect) args.push("-Dparlons.node.rootnode=" + (cfg.peers || PARLONS_DEFAULT_ROOTNODE));
    args.push("-Dparlons.node.args=" + flags.join(" "), "-jar", this.jarPath());
    return args;
  }

  /** Why the Parlons Node cannot run with the current settings ("" = it can). Checked before a switch. */
  parlonsBlocker() {
    const cfg = config.load();
    if (cfg.network === "solo") return "The Parlons Node is a mainnet node: a solo/private network needs the plain Minima node.";
    if (cfg.params && cfg.params.dbpassword === true) return "The Parlons Node cannot take -dbpassword (a wallet DB password): keep the plain Minima node, or set up again without one.";
    if (!fs.existsSync(this.parlonsJarPath())) return "parlons-node.jar is not bundled in this build.";
    return "";
  }
  parlonsJarPath() {
    return app.isPackaged ? path.join(process.resourcesPath, "parlons-node.jar")
                          : path.join(__dirname, "..", "resources", "parlons-node.jar");
  }

  pidfilePath() { return path.join(app.getPath("userData"), "node.pid"); }
  /** <userData>/node.log, opened lazily (userData is not resolvable at require time). */
  diskLog() {
    if (!this._diskLog) {
      try { this._diskLog = createNodeLog(app.getPath("userData")); }
      catch (e) { this._diskLog = { append() {} }; }   // no userData yet (headless/test) → RAM ring only
    }
    return this._diskLog;
  }

  /**
   * EVERY TCP port this app's node listens on, each derived from the base port (or, for the RPC, set by hand):
   *   base        the node's P2P port; when contributing, the Maxima relay shares it
   *   base + 4    the node's RPC (rpcPortManual overrides)
   *   base + 5    the keets sidecar's loopback API (the sidecar's own default: its --port + 5), when keets is on
   *   base + 584  the Parlons wallet gateway, and base + 586 the Parlons panel (Parlons Node kind)
   * base + 1 to base + 3 are Minima's by convention (its MiniDapp System); this node line has none and binds none.
   */
  ports() {
    const cfg = config.load(), b = cfg.basePort, out = [{ port: b, what: "the node's P2P port" }, { port: this.rpcPort(), what: "the node's RPC" }];
    let keets = false; try { keets = !!config.effectiveParams().keets; } catch (e) {}
    if (keets) out.push({ port: b + 5, what: "the keets sidecar" });
    if (this.kind() === "parlons") out.push({ port: b + 584, what: "the Parlons wallet gateway" }, { port: this.panelPort(), what: "the Parlons panel" });
    return out;
  }

  /** Is this command line a node of THIS profile? A minima / parlons-node jar AND this profile's own data folder,
   *  whole (followed by a space, a quote or the end: /x/node-data is not /x/node-data-2). */
  ownNode(cmd) {
    const dir = this.dataDir(); cmd = String(cmd || "");
    if (!dir || !/(minima|parlons-node)\.jar/.test(cmd)) return false;
    return cmd.endsWith(dir) || [" ", '"', "'"].some(end => cmd.includes(dir + end));
  }

  /**
   * Before spawning. Two separate things (0.19.105; before this, anything LISTENING on our port whose command line
   * named a node jar and "-port <ours>" was stopped: a node of ANOTHER app or profile on that port would have been
   * sent `quit`, SIGTERM and SIGKILL):
   *
   * 1. OUR OWN node from an earlier launch (the app crashed, was force-quit, or its stop threw) still holds the port
   *    and the H2 databases. It is found ONLY through this profile's own pidfile, and is ours ONLY while that pid
   *    still runs a node jar on THIS profile's data folder (pids are reused: on 17 Nov 2026 a pidfile's pid had become
   *    a macOS XPC service). That one process is stopped: RPC `quit` when it is the one listening on our RPC port,
   *    then SIGTERM, then SIGKILL, each bounded.
   * 2. Every port the node needs (ports()) must then be free. A port held by ANYTHING ELSE is reported, with the
   *    port and what holds it, and the node is not started. That process is never sent a command or a signal.
   *
   * Returns "" (go ahead) or the reason not to start.
   */
  async reclaimStaleNode() {
    const S = this.sys;
    this.portOwner = null;
    let mine = 0;
    try {
      const pf = JSON.parse(fs.readFileSync(this.pidfilePath(), "utf8")), pid = pf && Number(pf.pid);
      if (pid > 0 && pid !== process.pid && S.alive(pid) && this.ownNode(S.commandOf(pid))) mine = pid;
      else try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
    } catch (e) { /* no pidfile */ }
    if (mine) {
      this.log("[app] this app's node from an earlier launch is still running (pid " + mine + ") — stopping it before starting; it is waited for while it saves");
      // `quit` goes to whoever answers on the RPC port: sent only when that IS the process just identified (asked again while it is not
      // yet). Its output went to the launch that is gone, so what it writes in its databases folder is how it is seen to be saving.
      const notListening = () => Promise.reject(Object.assign(new Error("not listening"), { code: "ECONNREFUSED" }));
      // nothing it prints can be read (no shutStartedAt): what it writes in its databases folder is its only sign of life
      this.reclaiming = true;
      let r;
      try {
        r = await this.waitGone({ alive: () => S.alive(mine), quit: () => (S.listeners(this.rpcPort()).includes(mine) ? this.rpc("quit") : notListening()),
          signal: (sig) => S.killPid(mine, sig), progressAt: () => this.dbTouchedAt(), savedAt: () => 0,
          saving: () => { this.stopNote = reclaimNote(mine); this.emit("status", this.snapshot()); } });
      } finally { this.reclaiming = false; this.stopNote = ""; }
      if (r.signal && !r.gaveUp) this.recordStop(r, undefined);
      if (r.gaveUp) this.log("[app] this app's node from an earlier launch (pid " + mine + ") is still running after " + Math.round(this.stopTimes.ceilingMs / 60000) + " minutes: not waited for any longer, and not signalled");
      if (S.alive(mine)) return "could not stop this app's node left running by an earlier launch (pid " + mine + ")";
      this.log("[app] stopped this app's node left running by an earlier launch (pid " + mine + ")" + (r.signal ? ", with " + r.signal : ""));
    }
    for (const { port, what } of this.ports()) {
      let held = S.listeners(port).filter(pid => pid !== process.pid);
      for (let i = 0; mine && i < 10 && held.length; i++) { await S.sleep(500); held = S.listeners(port).filter(pid => pid !== process.pid); }   // the kernel releases our old node's socket
      if (!held.length) continue;
      const pid = held[0], cmd = S.commandOf(pid);
      this.portOwner = { pid, port, command: cmd || "(unknown)" };
      const why = "Port " + port + " (" + what + ") is in use by " + (cmd ? cutAtWord(cmd, 160) : "another program") + " (pid " + pid + "). " + flavor.productName
        + " did not start its node and did not touch that program. Stop that program, or choose another base port in Startup Params.";
      this.log("[app] node NOT started: " + why);
      return why;
    }
    try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
    return "";
  }

  /**
   * On the way out of the process (will-quit, exit), with no time to wait. A normal quit has already stopped the node (main.js
   * before-quit waits for stop()). A node still here is never killed (0.19.420: this SIGKILL cut a save): one that was told to
   * quit, or signalled, is left to finish saving and exit by itself; any other is sent SIGTERM, which makes the node run its own
   * shutdown (Minima.java's shutdown hook: Main.shutdown, every database saved). The pidfile stays, so the next launch finds it
   * (reclaimStaleNode) and waits for it.
   * On Windows NOTHING is sent (0.19.434): there "SIGTERM" is TerminateProcess, the process ends at once with no shutdown hook and
   * nothing saved. The node is left running as it is, and the next launch stops it with `quit` (reclaimStaleNode).
   */
  killNow() {
    const p = this.proc;
    if (!p) return;
    const win = (this.sys.platform || process.platform) === "win32";
    if (!this.quitSent && !win) { try { p.kill("SIGTERM"); } catch (e) {} }
    this.log("[app] the app is closing with its node still running (pid " + p.pid + "): " + (this.quitSent ? "it was told to quit and is left to finish saving; the next launch waits for it"
      : win ? "nothing was sent to it (on Windows a signal ends a process at once, with nothing saved), so it runs on as it is; the next launch stops it with `quit` and waits for it"
      : "sent SIGTERM, so it saves and stops by itself; the next launch waits for it"));
    this.proc = null;
  }

  /** o: { owner: copyFirst's hold (no other start while it owns the node), argv: { java, args } to start exactly as before (review N9) } */
  async start(o) {
    if (this.copyOwner && !(o && o.owner === this.copyOwner)) throw Object.assign(new Error(HOLD_COPY), { notSent: true, held: true });
    if (this.proc || this.starting) return;
    if (o && o.owner) o.owner.forward = true;   // from the copy's own start on, the app's own boot checks pass its hold; never before (review N8, R5)
    this.starting = true;
    try { await this.startInner(o); } finally { this.starting = false; }
  }

  async startInner(o) {
    this.releaseProcessHold();   // a new process: whatever held the old one's port is over (copyFirst's own hold goes on)
    this.restartRequired = false;   // restarted (review C9)
    this.lastError = null;
    this.fatalHint = "";
    this.parlons = { ready: false, error: "", version: "", cape: false };
    this.megammrBroken = false;   // this start's boot said its MegaMMR does not fit its chain (nodeLine)
    this.cascadeBroken = false;   // ...or that its cascade does not fit its chain tree
    this.keyModeChecked = false; this.keyModeTries = 0; this.polled = false; this.carry = { out: "", err: "" }; this.cont = { out: null, err: null };
    // Is this start a rebuild from the network (-rescuenode)? The app's own (rescueChain), or one an earlier launch did not finish (the
    // app or the computer stopped in the middle): its record (config rescueEpisode) is found here, and it is carried on with the copy
    // that rebuild already made (rescueBackup). Nothing else can set -rescuenode (0.20.65, review R1: not Startup Params, not -conf).
    // A rebuild that ended but whose record could not be cleared (endEpisode) is never carried on (review R4): its record is cleared now,
    // or the node is not started and the reason is said
    // (its marker, an empty file, carries that over an app restart: an empty file can be made when config.json cannot be rewritten)
    if (!this.rescueLaunch && !this.episodeStuck && fs.existsSync(this.endedMarkPath())) {
      const was = config.load().rescueEpisode;
      if (was) this.episodeStuck = { host: String(was.host || ""), error: "an earlier launch could not clear it" }; else this.clearEndedMark();
    }
    if (this.episodeStuck && !this.rescueLaunch) {
      try { config.setRescueEpisode(null); this.clearEndedMark(); this.log("[app] the record of the last rebuild is cleared now: this start is a normal boot"); this.episodeStuck = null; }
      catch (e) {
        this.lastError = EPISODE_STUCK.replace("{error}", (e && e.message) || String(e)).replace("{host}", this.episodeStuck.host);
        this.log("[app] node NOT started: " + this.lastError); this.setState("error"); return;
      }
    }
    const ep = o && o.argv ? null : config.load().rescueEpisode, unfinished = ep && typeof ep === "object" && !PARAMS.rescueProblem(ep.host) ? String(ep.host || "") : "";
    const rescueHost = o && o.argv ? "" : this.rescueLaunch || unfinished;
    this.rescueLaunch = rescueHost;   // read by buildArgs; cleared once this start has spawned (or refused)
    this.rescueSeen = false; this.rescueResult = null; this.rescueBooted = false; this.rescueHostAtStart = rescueHost; this.bootOpenAt = 0;
    try { await this.startChecked(rescueHost, o && o.argv); } finally { this.rescueLaunch = ""; }
  }
  async startChecked(rescueHost, as) {
    if (this.keyModeAlert) { this.lastError = this.keyModeAlert; this.log("[app] node NOT started: " + this.keyModeAlert); this.setState("error"); return; }
    // Before anything else: a wallet is only ever started in the key mode it was made in. A block wallet on a
    // jar that cannot run it is REFUSED, never started classic (that would add classic keys to it for good).
    const keyWhy = this.keyModeProblem();
    if (keyWhy) { this.lastError = keyWhy; this.log("[app] node NOT started: " + keyWhy); this.setState("error"); return; }
    // THE gate, on the argv as it will really be run (either node kind): the key-mode tokens in it must be
    // exactly the recorded mode's, whatever field they came from. See keymode.argvProblem.
    const args = as ? as.args.slice() : this.buildArgs();   // as: exactly the start before, never this start's saved settings (review N9)
    this.keetsAtStart = config.load().params.keets === true && require("./keets-mode").enabledInArgs(args);
    // the memory this start gives the node (the Parlons Node's -Xmx; 0 = Java's own default, the plain node): a MegaMMR import
    // reads it to tell whether a changed memory setting is not applied yet (main/megammrfile.js)
    const xmx = args.find(a => /^-Xmx\d+m$/.test(a)); this.heapMbNow = xmx ? parseInt(xmx.slice(4), 10) : 0;
    const argvWhy = keymode.argvProblem(args, config.load().keyMode, this.dataDir(), rescueHost);
    if (argvWhy) { this.lastError = argvWhy; this.log("[app] node NOT started: " + argvWhy); this.setState("error"); return; }
    // An OLDER copy of the app never starts a node on a folder a newer copy wrote (0.19.423, main/writermark.js)
    const APPVER = require("../package.json").version, APPNAME = flavor.productName || "this app";
    const older = writermark.problem(this.dataDir(), APPVER, APPNAME, process.execPath, flavor.appId);   // compared within this app only (0.19.438)
    if (older) { this.lastError = older; this.log("[app] node NOT started: " + older); this.setState("error"); return; }
    // A fact of THIS launch, for the first-run seed step (main.js mcd:firstRunSeed, 0.19.220): did the data folder hold no
    // node data (nothing but a key-mode marker) when this launch first started the node? Read once, before java touches it.
    if (this.freshAtFirstStart == null) { const d = this.dataDir(); let names = []; try { names = fs.readdirSync(d); } catch (e) { names = []; } this.freshAtFirstStart = !names.some(n => !keymode.appFile(n)); }
    // A block wallet's folder always says so before the node touches it: a folder changed to an empty one had no
    // marker, was read as classic on the next start (locked out), and a lost config would have started it classic.
    if (config.load().keyMode === "block") {
      try { keymode.markBlockFolder(this.dataDir()); }
      catch (e) { this.lastError = "The data folder could not be marked as a block key wallet (" + e.message + "). The node was not started."; this.log("[app] node NOT started: " + this.lastError); this.setState("error"); return; }
    }
    this.setState("starting");
    const blocked = await this.reclaimStaleNode();
    if (blocked) { this.lastError = blocked; this.setState("error"); return; }
    this.startNotes();   // how the last stop ended, and the MegaMMR it left, before the node reads it
    // A start with -rescuenode may rebuild the chain at boot, before anything here could ask (core MinimaDB.loadAllDB): the data folder
    // is copied aside FIRST, whole: once per rebuild (rescueBackup: a rebuild carried on after the app stopped uses the copy it made).
    // Not copied, not started; the rebuild has ended (rescueEnd), so a plain Start boots normally even on a full disk.
    if (rescueHost) {
      const r = this.rescueInfo && this.rescueInfo.active ? this.rescueInfo : (this.rescueInfo = { active: true, host: rescueHost });
      Object.assign(r, { host: rescueHost, stage: "backup", backup: "", result: "", error: "", connected: false, proofs: null }); this.emit("status", this.snapshot());
      try { r.backup = await this.rescueBackup(rescueHost); }
      catch (e) { this.lastError = e.message; this.log("[app] node NOT started: " + e.message); this.rescueEnd({ result: "failed", error: e.message }); this.setState("error"); return; }
      r.stage = "starting";
    }
    try { writermark.mark(this.dataDir(), APPVER, flavor.appId); }
    catch (e) { this.lastError = "the data folder could not be marked with this app's version (" + e.message + "): the node was not started"; this.log("[app] node NOT started: " + this.lastError); this.setState("error"); return; }
    // Redact EVERY secret, not just the RPC password. effectiveParams() resolves the Keychain markers back to
    // their real values before they become argv, so a -mysql DSN (password and all) was going into the Logs
    // view; truncating each arg at 57 chars only clipped the tail, it still showed the head of the credential.
    this.secret = config.rpcSecret();   // kept for log(): the node prints its own start parameters, and no line may carry this
    this.log("[app] starting node: java " + redactArgs(args, this.secret));
    // A start that may rebuild is held from BEFORE the process exists (0.20.65, review R5): no caller reaches it at any point of its boot,
    // whenever its rebuild begins. Only `quit` passes: its boot is read from its port and its log, never asked (startHealth, review N8).
    if (rescueHost) this.adoptHold(this.copyOwner, HOLD_RESCUE);   // a running node's rebuild carries its hold on, from before its stop (main.js rebuildChain)
    let p;
    const java = as ? as.java : this.javaPath();
    try {
      p = this.spawnFn(java, args, { stdio: ["ignore", "pipe", "pipe"], env: keymode.childEnv(process.env) });
      this.lastSpawn = { java, args: args.slice() };
    } catch (e) {
      this.releaseProcessHold();
      this.lastError = "could not launch java: " + e.message;
      this.setState("error");
      return;
    }
    this.proc = p; this.quitSent = false; this.savedAt = 0; this.shutStartedAt = 0; this.shutCmdAt = 0; this.shutCmdOk = false; this.lastOutAt = 0; this.megaChecked = false; this.stopGaveUp = null;
    if (this.walletCheck) this.walletCheck.final = true;   // megammrsync has ended with the old process: what this node holds is the result
    this.startedTs = Date.now();
    const cfg = config.load();
    try {
      fs.writeFileSync(this.pidfilePath(), JSON.stringify({ pid: p.pid, port: cfg.basePort, jar: this.jarPath(),
        dataDir: cfg.dataFolder || config.defaultDataFolder(), startedAt: this.startedTs }));
    } catch (e) {}
    if (cfg.contribute) portmap.start(cfg.basePort);   // fire-and-forget; portmap self-retries (the relay shares this port)
    // Output still arriving from a process a NEW start has replaced is not mixed into the new one's lines (0.19.173).
    // UTF-8 decoded across chunks (0.19.253, as released 0.18.200): a character split between two chunks was two replacement characters.
    const { StringDecoder } = require("string_decoder"), dec = { out: new StringDecoder("utf8"), err: new StringDecoder("utf8") };
    const text = (k, d) => (typeof d === "string" ? d : dec[k].write(d));
    // every chunk is a sign of life for a stop that waits on the node (waitGone)
    p.stdout.on("data", d => { const s = text("out", d); if (!this.proc || this.proc === p) { this.lastOutAt = this.now(); this.nodeSaid("out", s); } });
    p.stderr.on("data", d => { const s = text("err", d); if (!this.proc || this.proc === p) { this.lastOutAt = this.now(); this.nodeSaid("err", s); } });
    // The unfinished last line of each stream is written out on "close", once both streams have ended (0.19.173). On
    // "exit" the pipes may still hold output: what came after it was kept back for a line end that never comes.
    p.on("close", () => {
      if (this.proc && this.proc !== p) return;   // a new start has its own buffers now
      for (const k of ["out", "err"]) { const rest = this.carry[k] + dec[k].end(); this.carry[k] = ""; if (rest) this.nodeLine(rest, k); }   // a last line with no line end
    });
    p.on("error", e => { this.lastError = e.message; this.setState("error"); this.proc = null; });
    p.on("exit", (code, sig) => {
      this.log("[app] node exited code=" + code + " sig=" + sig);
      this.proc = null;
      this.releaseProcessHold();   // the process that was being rebuilt is gone (copyFirst's own hold goes on: it starts the node again)
      try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
      this.stopHealth();
      // a rebuild at boot halts the node when it has finished, by design: rescueWait carries on from here
      if (this.rescueSeen) { this.resyncing = false; this.lastError = null; this.setState("stopped"); portmap.stop().catch(e => {}); }
      else if (this.resyncing && !this.fatalHint) this.setState("stopped");   // megammrsync ends by shutting the node down: expected, and runResync starts it again
      else if (this.state !== "stopping") {
        this.lastError = this.fatalHint || ("node exited unexpectedly (" + (code ?? sig) + ")");
        this.setState("error");
        // a chain that does not load, met outside a rebuild: main.js rebuilds it from the network by itself when Rescue node is on,
        // once the router port is let go below (a start racing that release would lose its mapping)
        const broken = (this.cascadeBroken || this.megammrBroken) && !(this.rescueInfo && this.rescueInfo.active);
        // The node died on its own — release the router port rather than leave it forwarding to nothing,
        // and stop the retry/watchdog timers. Only on UNEXPECTED exit: a planned stop() already released
        // it, and doing it here too would race the remap that restart()'s start() kicks off.
        portmap.stop().catch(e => {}).then(() => { if (broken && !this.proc && !this.starting) this.emit("brokenExit"); });
      } else this.setState("stopped");
    });
    this.startHealth();
    if (rescueHost && !this.rescueRun) this.rescueRun = this.rescueWait().finally(() => { this.rescueRun = null; });
  }

  /**
   * Stop: RPC `quit` (the node saves every database, then exits), and wait for it while it saves (waitGone). Every stop of the
   * node comes here: Stop, Restart, the node kind, a resync's and an import's restarts, a chat backup, Quit. Resolves when the
   * process is gone (or, never seen on a real node, when even SIGKILL did not end it). A second stop while one runs waits for it.
   */
  /** o.noSignal (main.js copyFirst, review N4): `quit` only, and its exit waited for; nothing is ever signalled, whatever the wait. */
  async stop(o) {
    await portmap.stop();                               // bounded (<~3s); re-mapped on the next start()
    if (this.stopRun) return this.stopRun;
    if (!this.proc) { this.setState("stopped"); return; }
    if (this.stopGaveUp === this.proc) return;          // already waited ceilingMs for this process: it is still running and said so (stillRunning)
    this.stopRun = this.stopInner(o).finally(() => { this.stopRun = null; });
    return this.stopRun;
  }
  async stopInner(o) {
    const p = this.proc, mega = this.health ? !!this.health.megammr : undefined;   // read before stopHealth() clears it
    this.setState("stopping");
    this.stopHealth();
    // The engines finish what they have at the node BEFORE it is told to quit (main.js onStopping; each wait is bounded
    // by its owner, and 30 s here in any case): a transaction posted in the node's last second is then recorded.
    if (typeof this.onStopping === "function") { try { await Promise.race([this.onStopping(), sleep(30_000)]); } catch (e) {} }
    // what the MegaMMR holds now, kept for the next start's check (recordStop): null = no MegaMMR, undefined = not known
    const coins = mega === false ? null : mega ? await this.megaCoins() : undefined;
    this.log("[app] stopping the node: `quit` sent. It saves every database before it exits; it is waited for while it does (a MegaMMR takes a minute or two)");
    // quitSent: the node may be saving because of us, so the app's own exit never signals it (killNow)
    // A "saved" line is THIS stop's only when it came after this stop first sent `quit` or a signal, or after a command that shuts the
    // node's insides down was sent (runResync: megammrsync, restore, archive, a MegaMMR import): never one from earlier in the run
    // (0.19.429: core logs a peer's failing script as it came, line ends included, so a peer can make the node print a whole such line).
    // 0.19.439 (review, MAJOR, RAN): the log alone is never believed. After `quit` is sent the node is still on the network for seconds
    // (core shuts the network down first, in silence), and a peer's line in that window passed as "saved": SIGTERM before anything was saved.
    // "Saved" now also needs what no peer can produce: the answer of a command that shuts the node's insides down (shutCmdOk: status true
    // comes only after the save, and its message says the node must be restarted), or the answer of `quit` itself. A plain `quit` needs
    // neither rule: the node exits by itself. A resync whose answer was lost gets no early signal at all: core closed the RPC port before
    // its save, so `quit` is refused; the stop waits out the silence rule and is recorded clean when the node had said it saved (0.19.440).
    let from = this.shutCmdAt || 0, quitOk = false;
    const believed = () => !!this.shutCmdAt && (this.shutCmdOk || quitOk);
    const mark = () => { if (!from) from = this.now(); };
    const closed = new Promise((res) => { try { p.once("close", res); } catch (e) { res(); } });   // its last lines are read before the stop is judged
    const r = await this.waitGone({ alive: () => this.proc === p, quit: () => { mark(); this.quitSent = true; return this.rpc("quit", { throughHold: this.rpcHold ? this.rpcHold.key : undefined }).then((j) => { if (j && j.status === true) quitOk = true; return j; }, (e) => { if (refusedErr(e)) this.quitSent = false; throw e; }); },
      signal: o && o.noSignal ? undefined : (sig) => { mark(); this.quitSent = true; try { p.kill(sig); } catch (e) {} },
      progressAt: () => Math.max(this.lastOutAt || 0, this.dbTouchedAt()), savedAt: () => (from && believed() && this.savedAt > from ? this.savedAt : 0),
      // for the RECORD of this stop only, never for a signal: what the log said after the app's own SIGTERM (a node saving in its shutdown hook)
      saidSavedAt: () => (from && this.savedAt > from ? this.savedAt : 0),
      // 0.19.440 (review, RAN): a resync whose answer was lost. Core has closed the RPC port by then, so `quit` can never answer and the
      // log cannot be believed for a signal: the stop waits out the silence rule. But a node that said it had saved after that command
      // and then wrote nothing for silenceMs was not cut, and the next start must not say "that file may be incomplete".
      satSaved: () => !!this.shutCmdAt && this.savedAt > this.shutCmdAt,
      // from ANY point of the run, and a command that shuts its insides down counts too: believing it only ever makes this stop wait
      shutStartedAt: () => this.shutStartedAt || this.shutCmdAt || 0,
      settled: () => Promise.race([closed, sleep(2_000)]),
      saving: (what) => { this.stopNote = what === "answer" ? ANSWER_NOTE : SAVING_NOTE; this.emit("status", this.snapshot()); } });
    if (r.gaveUp && this.proc === p) {
      // The wait is over, the node is not: nothing was signalled for it (it gives signs of life, so it may be saving). Said plainly, with
      // its pid; the state stays "stopping" until the process ends; a Quit goes on (main.js), and the next launch waits for it (reclaimStaleNode).
      this.stopGaveUp = p; this.stopNote = stillNote(p.pid, Math.round(this.stopTimes.ceilingMs / 60000));
      this.log("[app] " + this.stopNote); this.emit("status", this.snapshot());
      return;
    }
    this.stopNote = "";
    this.recordStop(r, coins);
    if (this.proc === p) this.log("[app] the node process (pid " + p.pid + ") did not end even after SIGKILL");
    this.emit("status", this.snapshot());
  }

  /**
   * Wait for a node process to end after it was told to quit. o = { alive(), quit() → promise, signal(sig), progressAt() → ms of
   * its last output or database write, savedAt() → ms it said it had saved SINCE this stop told it to (0: not said), settled() →
   * its last output has been read, saving(what) → the wait is long enough to
   * say so, with "answer" (`quit` not answered, no shutdown seen) or "saving", shutStartedAt() → ms it said its shutdown began
   * (at any point of its run; absent: its output cannot be read) }. `quit` is sent once, and again every quitRetryMs while nothing listens
   * (a node still booting); any other failure, a timeout above all, may be the node saving before it answers, so it is not sent again.
   * Signals, only:
   *  - SIGTERM unansweredMs into the stop when `quit` was never answered (0.19.430; never on Windows, where it ends the process at once):
   *    its output can be read, `quit` failed otherwise than "nothing listens" or is still pending, and the node has not said its shutdown
   *    began: it is not shutting down, so SIGTERM makes its own shutdown hook run the whole save (a 401, a wedged RPC thread, a reset);
   *    or nothing ever listened on its RPC port, and there was no output and no database write for unansweredMs (a hung node).
   *    (A node whose output cannot be read and whose RPC took `quit` without answering may be saving: it gets neither.)
   *    This one stands in for `quit`: the wait goes on under the rules below;
   *  - SIGTERM once the node has said it has saved AND afterSavedMs have passed with no output and no database write since
   *    (megammrsync and the like save, then sit there; a megammr.mmr still being written keeps its own mtime fresh): nothing is cut;
   *  - SIGTERM after silenceMs with no output and no database write: the node is taken to be hung (this can cut a save);
   *  - SIGKILL termGraceMs after one of those two SIGTERMs with no sign of life since; then killGraceMs more and it is given up.
   * ceilingMs after the stop began the wait is given up with the node still running and NOTHING more signalled (gaveUp).
   * → { signal: "" | "SIGTERM" | "SIGKILL", cut: a signal was sent while the node had not both said it had saved and gone quiet, and it
   *   did not say so afterwards either (a node that was not shutting down saves in its own shutdown hook when it gets SIGTERM) }.
   */
  async waitGone(o) {
    const T = this.stopTimes, S = this.sys, t0 = this.now(), sighted = typeof o.shutStartedAt === "function", gentle = (S.platform || process.platform) !== "win32";
    const signals = typeof o.signal === "function";   // none (copyFirst's stop): `quit`, then the wait, until the process ends or ceilingMs
    let quit = "", lastTry = -Infinity, termAt = 0, killAt = 0, hookAt = 0, said = "", clean = false, gaveUp = false;
    while (o.alive()) {
      const now = this.now();
      if (now - t0 >= T.ceilingMs) { gaveUp = true; break; }
      if (!quit && !termAt && !hookAt && o.quit && now - lastTry >= T.quitRetryMs) {
        lastTry = now; quit = "sent";
        Promise.resolve().then(o.quit).then(() => { quit = "answered"; }, (e) => { quit = refusedErr(e) ? "" : "unanswered"; });
      }
      const saved = o.savedAt(), started = sighted ? o.shutStartedAt() : 0, progress = o.progressAt() || 0, quiet = now - Math.max(t0, progress, hookAt, termAt, killAt);
      if (o.saving && now - t0 >= T.noteAfterMs) {
        const what = !sighted || quit === "answered" || started || saved || hookAt || termAt ? "saving" : "answer";
        if (what !== said) { said = what; o.saving(what); }
      }
      if (!signals) { /* nothing is signalled: the wait goes on */ }
      else if (!termAt && saved && now - Math.max(t0, saved, progress) >= T.afterSavedMs) {
        termAt = now; clean = true; this.log("[app] the node has saved and has not exited by itself: SIGTERM"); o.signal("SIGTERM");
      } else if (!termAt && quiet >= T.silenceMs) {
        termAt = now;
        if (o.satSaved && o.satSaved()) { clean = true; this.log("[app] the node said it had saved after a resync whose answer never came, and has written nothing for " + Math.round(T.silenceMs / 60000) + " minutes: SIGTERM"); }
        else this.log("[app] the node has written nothing for " + Math.round(T.silenceMs / 60000) + " minutes since it was told to quit: SIGTERM (it may not have saved everything)");
        o.signal("SIGTERM");
      } else if (!termAt && !hookAt && gentle && quit !== "answered" && !saved && now - t0 >= T.unansweredMs
          && (quit ? sighted && !started : now - Math.max(t0, progress) >= T.unansweredMs && !(sighted && started))) {
        hookAt = now; this.log("[app] the node has not answered `quit` for " + Math.round(T.unansweredMs / 1000) + " seconds and " + (quit ? "has not said it is shutting down" : "has written nothing since")
          + ": SIGTERM (a node that is not shutting down saves everything in its own shutdown hook); it is waited for as before"); o.signal("SIGTERM");
      } else if (termAt && !killAt && quiet >= T.termGraceMs) {
        killAt = now; this.log("[app] the node did not end after SIGTERM: SIGKILL"); o.signal("SIGKILL");
      } else if (killAt && now - killAt >= T.killGraceMs) break;
      await S.sleep(T.pollMs);
    }
    const signal = killAt ? "SIGKILL" : termAt || hookAt ? "SIGTERM" : "";
    if (gaveUp) return { signal, cut: false, gaveUp: true };
    if (signal && !clean && o.settled) { try { await o.settled(); } catch (e) {} }
    return { signal, cut: !!signal && !clean && !((o.saidSavedAt || o.savedAt)() > (termAt || hookAt)) };
  }
  now() { return (this.sys.now || Date.now)(); }
  /** A stop gave up waiting (ceilingMs) and the node process is still there: its pid, else 0. */
  stillRunning() { return this.proc && this.stopGaveUp === this.proc ? this.proc.pid : 0; }

  /** The newest change in the node's databases folders (<data>/<version>/databases), in ms; 0 when there is none to read. A save writes there:
   *  megammr.mmr and the other files directly in it, and the H2 stores one folder down (walletsql, archivesql, txpowsql, coindb, txblockdb:
   *  0.19.433, they were not looked at, so a node writing only those counted as silent). One level down and no further, at most DB_SUB_MAX files a folder. */
  dbTouchedAt() {
    let at = 0;
    const d = this.dataDir();
    let vers = []; try { vers = fs.readdirSync(d); } catch (e) { return 0; }
    for (const v of vers) {
      const db = path.join(d, v, "databases");
      let names; try { names = fs.readdirSync(db); at = Math.max(at, fs.statSync(db).mtimeMs); } catch (e) { continue; }
      for (const n of names) {
        let st; try { st = fs.statSync(path.join(db, n)); at = Math.max(at, st.mtimeMs); } catch (e) { continue; }
        if (!st.isDirectory()) continue;
        let inner = []; try { inner = fs.readdirSync(path.join(db, n)).slice(0, DB_SUB_MAX); } catch (e) {}
        for (const x of inner) { try { at = Math.max(at, fs.statSync(path.join(db, n, x)).mtimeMs); } catch (e) {} }
      }
    }
    return at;
  }
  /** The node's MegaMMR file (<data>/<version>/databases/megammr.mmr), or "". */
  megammrFile() {
    const d = this.dataDir();
    let vers = []; try { vers = fs.readdirSync(d); } catch (e) { return ""; }
    for (const v of vers) { const f = path.join(d, v, "databases", "megammr.mmr"); try { if (fs.statSync(f).isFile()) return f; } catch (e) {} }
    return "";
  }
  /** How many coins the running node's MegaMMR holds (`megammr`, action info): a number, null when it keeps none, undefined when not known. */
  async megaCoins() {
    try {
      const r = await Promise.race([this.rpc("megammr"), sleep(10_000).then(() => null)]), x = r && r.status === true && r.response;
      if (!x) return undefined;
      return x.enabled === true ? (Number.isFinite(Number(x.coins)) ? Number(x.coins) : undefined) : null;
    } catch (e) { return undefined; }
  }
  readShutdown() { try { const j = JSON.parse(fs.readFileSync(path.join(this.dataDir(), SHUTDOWN_FILE), "utf8")); return j && typeof j === "object" ? j : {}; } catch (e) { return {}; } }
  /**
   * How a stop ended, in the data folder (SHUTDOWN_FILE). A stop that needed a signal before the node said it had saved is
   * recorded as cut, and the next start says so. A clean stop records what the MegaMMR held (its coins, and the file's size) as
   * the figures the next start compares with, unless this node start already found the MegaMMR short: those stay until it is whole.
   */
  recordStop(r, coins) {
    const rec = this.readShutdown();
    if (r.cut) {
      rec.cut = { signal: r.signal, at: new Date().toISOString() };
      this.log("[app] the node's shutdown was CUT SHORT (" + r.signal + " before it said it had saved): the next start says so");
    } else {
      rec.cut = null;
      if (coins === null) rec.ref = null;
      else if (typeof coins === "number" && !this.megaShort) {
        const f = this.megammrFile(); let size = 0; try { size = f ? fs.statSync(f).size : 0; } catch (e) {}
        rec.ref = { coins, size, at: new Date().toISOString() };
      }
      this.log("[app] the node stopped cleanly" + (r.signal ? " (it had saved; " + r.signal + " ended it)" : ""));
    }
    try { fs.writeFileSync(path.join(this.dataDir(), SHUTDOWN_FILE), JSON.stringify(rec, null, 2)); } catch (e) { this.log("[app] how the node stopped could not be recorded: " + e.message); }
  }
  /**
   * The figures the MegaMMR is compared with are dropped, and what was said from them (0.19.432). They are the last clean stop's, and
   * kept while the MegaMMR is found short, so after a DELIBERATE change (a resync, an import, "Keep MegaMMR on, empty") the note
   * "Your MegaMMR looks incomplete… import the MegaMMR file again" stayed for good. Called when one of those is chosen, and when
   * the user puts the note away (OK): the next clean stop then records the MegaMMR as it is.
   */
  acceptMegaNow(why) {
    const rec = this.readShutdown(), had = !!rec.ref || !!rec.cut || this.megaShort || this.shutdownNotes.length > 0;
    this.megaShort = false; this.shutdownNotes = [];
    if (!had) return;
    rec.ref = null; rec.cut = null;
    try { fs.writeFileSync(path.join(this.dataDir(), SHUTDOWN_FILE), JSON.stringify(rec, null, 2)); } catch (e) { this.log("[app] how the node stopped could not be recorded: " + e.message); }
    this.log("[app] the MegaMMR is taken as it is now (" + why + "): the figures of the last clean stop are dropped, and the next clean stop records new ones");
    this.emit("status", this.snapshot());
  }
  /** Before the node starts: was its last stop cut short, and is its MegaMMR file far smaller than at the last clean stop? Said, never acted on. */
  startNotes() {
    const rec = this.readShutdown(), notes = [];
    this.megaShort = false;
    if (rec.cut && rec.cut.signal) notes.push("The node's last shutdown was cut short (" + rec.cut.signal + ") before it had saved everything. If it keeps a MegaMMR, that file may be incomplete.");
    const ref = rec.ref, f = ref && ref.size > 0 ? this.megammrFile() : "";
    let size = 0; try { size = f ? fs.statSync(f).size : 0; } catch (e) {}
    if (f && size < ref.size / 2) { this.megaShort = true; notes.push("Your MegaMMR looks incomplete (" + size + " bytes, was " + ref.size + " bytes): import the MegaMMR file again."); }
    this.shutdownNotes = notes;
    for (const n of notes) this.log("[app] " + n);
  }
  /** Once the node runs: is its MegaMMR far short of the coins it held at the last clean stop? Said, never acted on. */
  /** stale (the health poll's, review L2): true once that poll was stopped; a reply that comes after changes nothing. */
  async megaCoinsCheck(stale = () => false) {
    const ref = this.readShutdown().ref;
    if (!ref || !(ref.coins > 0)) return;
    const n = await this.megaCoins();
    if (stale() || typeof n !== "number" || n >= ref.coins / 2) return;
    this.megaShort = true;
    const note = "Your MegaMMR looks incomplete (" + n + " coins, was " + ref.coins + "): import the MegaMMR file again.";
    this.shutdownNotes = this.shutdownNotes.concat(note); this.log("[app] " + note); this.emit("status", this.snapshot());
  }

  /**
   * Is the RUNNING node in the wallet's recorded key mode? A flag name inside the jar does not prove the node
   * (the Parlons wrapper above all) acted on it, so its own keys are read once it answers: `keys` lists them
   * with their shape and neither signs nor creates one. Keys of the other kind: the node is stopped at once and
   * is not started again in this run. No keys yet, or no answer: asked again on the next health tick.
   * Returns false when the node was stopped.
   */
  async verifyKeyMode(stale = () => false) {
    if (this.keyModeChecked || this.keyModeAlert) return !this.keyModeAlert;
    const mode = config.load().keyMode;
    let seen = "";
    try { seen = keymode.keysMode(await this.rpc("keys")); } catch (e) { seen = ""; }
    if (stale()) return false;   // review L2: a `keys` reply after the poll was stopped sets nothing
    // Not seen yet (no answer, no keys yet): the node stays "starting", so no engine starts on it (0.19.224; it was called
    // running). After KEYMODE_TRIES health ticks the app gives up asking by itself, says so, and keeps the engines stopped.
    if (!seen) {
      this.keyModeTries = (this.keyModeTries || 0) + 1;
      if (this.keyModeTries === KEYMODE_TRIES) {
        this.lastError = "The node's keys could not be read to check the wallet's key mode, so the app has not called the node running and the trading engines stay stopped. Restart the node; if this stays, look at the Logs.";
        this.log("[app] " + this.lastError); this.emit("status", this.snapshot());
      }
      return false;
    }
    if (seen === mode) { this.keyModeChecked = true; this.log("[app] key mode verified on the running node: " + mode); return true; }
    await this.keyModeMismatch(seen === "mixed" ? "The wallet in this node holds keys of both kinds, classic and block" : "The node is running with " + seen + " keys", mode, false);
    return false;
  }
  async keyModeMismatch(what, mode, now) {
    this.keyModeAlert = what + ", but this wallet is recorded as a " + mode + " key wallet. The node was stopped at once and will not be started again until the app is quit and reopened. "
      + "Do not start it again as it is: each start in the wrong mode can add more keys of the other kind to the wallet. Your seed phrase still controls your funds. Quit the app and ask for help before going on.";
    this.log("[app] KEY MODE MISMATCH, stopping the node: " + this.keyModeAlert);
    this.fatalHint = this.keyModeAlert;
    if (now) { try { this.proc && this.proc.kill("SIGKILL"); } catch (e) {} return; }   // before the wallet is open: nothing to close cleanly
    await this.stop();
    this.lastError = this.keyModeAlert; this.setState("error");
  }

  async restart() { await this.stop(); await this.start(); }

  /**
   * Nothing but the holder's own commands (opts.throughHold: hold.key) reaches this node until that hold is released (main/rpc.js
   * holdNode). → the new hold, or null when one is already there: then it stays its owner's (0.20.65, review R6), and only that owner's
   * failure, this process's exit or a new start (releaseRpc()) ends it.
   */
  holdRpc(why) { if (this.rpcHold) return null; this.rpcHold = holdNode(this.rpcPort(), why); return this.rpcHold; }
  /** Release the hold `mine` (only if it is still the one in place), or with no argument whatever holds this node (its process is gone). */
  releaseRpc(mine) { const r = this.rpcHold; if (!r || (mine && mine !== r)) return; this.rpcHold = null; r(); }
  /** A process ended or a new one begins: its holds are over, but not copyFirst's (it stops, copies and starts the node under one hold). */
  releaseProcessHold() { if (this.copyOwner && this.rpcHold === this.copyOwner) return; this.releaseRpc(); }
  /** main.js copyFirst takes the node, before its stop (review N2): nothing else reaches it, starts it, stops it (main.js notBusy) or rebuilds it
   *  until the command it was copied for has taken this hold over (adoptHold), or endCopy. Another holder: refused with its reason. */
  async beginCopy() {
    if (this.copyOwner || this.rescueRun || this.resyncing) throw Object.assign(new Error(this.rpcHold ? this.rpcHold.key.why : HOLD_COPY), { notSent: true, held: true });
    const own = this.holdRpc(HOLD_COPY);
    if (!own) throw this.heldError();
    this.copyOwner = own; this.stopHealth(); this.emit("status", this.snapshot());
    await own.drained();   // what was already at the node has its answer before `quit` is sent, and a poll that sent it goes no further (healthGen)
    return own;
  }
  /** The command copyFirst was for takes its hold over, in the same tick (no other caller can come between), under its own reason. */
  adoptHold(owned, why) {
    if (owned && owned === this.copyOwner && owned === this.rpcHold) { this.copyOwner = null; owned.key.why = why; return owned; }
    return this.holdRpc(why);
  }
  /** copyFirst ended without its command: its hold is let go, unless the process it told to quit is still stopping (its exit lets it go). */
  endCopy(own) {
    if (!own || this.copyOwner !== own) return;
    this.copyOwner = null;
    if (!(this.proc && this.state === "stopping")) this.releaseRpc(own);
    this.emit("status", this.snapshot());
  }
  /** What a second holder is told: the first one's reason, never sent (as main/rpc.js refuses a held call). */
  heldError() { return Object.assign(new Error(this.rpcHold ? this.rpcHold.key.why : HOLD_STOPPING), { notSent: true, held: true }); }

  /**
   * The node's data folder, copied whole beside itself (<folder>-before-rescue-<time>) before a rebuild: wallet, keys and chain as they
   * were, ONCE per rebuild (0.20.65, review R4). The rebuild's record (config rescueEpisode: host, stamp, backup) is written before the
   * copy begins, and a start that finds it carries the same rebuild on: the copy it already made is used again, never made twice. A copy
   * an earlier launch left unfinished (<copy>.partial, that rebuild's own) is replaced by a whole one.
   * Before anything is written (review R7): every link in the folder is checked (copyPlan: the copy holds what a link points to, never the
   * link) and the room for the copy. → the copy's full path ("" when the folder does not exist yet). Throws RESCUE_NO_SPACE or
   * RESCUE_COPY_FAILED; nothing is written then, and a copy that failed half-way is left under its ".partial" name.
   */
  async rescueBackup(host) {
    const src = this.dataDir().replace(/[\\/]+$/, "");
    if (!fs.existsSync(src)) return "";
    const ep = config.load().rescueEpisode, was = ep && typeof ep === "object" ? ep : null;
    if (was && was.backup && fs.existsSync(was.backup)) {
      config.setRescueEpisode({ host, stamp: was.stamp, backup: was.backup });
      this.log("[app] this rebuild already copied the node's data folder to " + was.backup + ": that copy is kept and used, no other is made");
      return was.backup;
    }
    const stamp = was && /^[0-9TZ-]+$/.test(String(was.stamp || "")) ? was.stamp : new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    const dst = src + "-before-rescue-" + stamp;
    if (fs.existsSync(dst)) { config.setRescueEpisode({ host, stamp, backup: dst }); return dst; }   // copied whole, the record not yet written
    await this.copyFolder(src, dst, RESCUE_COPY_FAILED, RESCUE_NO_SPACE, () => config.setRescueEpisode({ host, stamp, backup: "" }));   // from the record on, a start finds this rebuild and its copy
    config.setRescueEpisode({ host, stamp, backup: dst });
    return dst;
  }
  /**
   * The node's data folder, copied whole beside itself before a command rewrites the chain or the wallet (a resync, a restore, an import,
   * vault resetkeys: main.js copyFirst, 0.20.65, review C3 parity): <folder>-before-resync-<time>, with the node stopped. → the copy's
   * full path ("" when the folder does not exist). Throws RESYNC_NO_SPACE or RESYNC_COPY_FAILED, and nothing is run then.
   */
  async copyBeforeResync() {
    if (this.proc || this.starting) throw new Error(RESCUE_BUSY.replace("{state}", this.state));
    const src = this.dataDir().replace(/[\\/]+$/, "");
    if (!fs.existsSync(src)) return "";
    const dst = src + "-before-resync-" + new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    await this.copyFolder(src, dst, RESYNC_COPY_FAILED, RESYNC_NO_SPACE);
    return dst;
  }
  /** src copied whole to dst, through dst.partial (renamed only once complete); links checked first (copyPlan), then the room, each refusal
   *  said with failed / noSpace. beforeCopy: the first write of all, once both are known good. */
  async copyFolder(src, dst, failed, noSpace, beforeCopy) {
    const tmp = dst + ".partial";
    let plan;
    try {
      await fs.promises.rm(tmp, { recursive: true, force: true });   // this copy's own leftover, cut short by the app or the computer stopping
      plan = await copyPlan(src);
    } catch (e) { throw new Error(failed.replace("{error}", (e && e.message) || String(e))); }
    // room for a whole copy first (an APFS clone takes less, but that is not known beforehand): the folder plus 10% and 512 MB
    const need = Math.ceil(plan.bytes * 1.1) + 512 * 1024 * 1024, free = this.sys.freeBytes(path.dirname(src));
    if (free < need) throw new Error(noSpace.replace("{need}", sizeText(need)).replace("{free}", sizeText(free)));
    if (beforeCopy) beforeCopy();
    this.log("[app] copying the node's data folder aside first: " + src + " to " + dst);
    try {
      // COPYFILE_FICLONE: a copy-on-write clone where the disk can make one (APFS), an ordinary copy where it cannot. dereference: what a
      // link points to is copied, never the link (copyPlan has checked that every one points inside the folder, with no loop)
      await fs.promises.cp(plan.root, tmp, { recursive: true, dereference: true, errorOnExist: true, force: false, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
      await fs.promises.rename(tmp, dst);
    } catch (e) {
      throw new Error(failed.replace("{error}", ((e && e.message) || String(e)) + (fs.existsSync(tmp) ? "; the incomplete copy is left at " + tmp : "")));
    }
    this.log("[app] the node's data folder was copied whole to " + dst + " (wallet, keys and chain as they were before)");
  }

  /**
   * A Terminal command that stops the node or rewrites its chain (main/restore.js stopsNode: quit, archive / mysql / reset, megammr
   * import, restore, vault resetkeys). From the command until this process exits or the node is started again, nothing else reaches it
   * (main/rpc.js holdNode): the pollers that reopened its databases while it saved (7 Dec 2026). Held on only when the node says it
   * shut down or must be restarted (STOP_REPLY: "… shutting down now.. please restart after", "Restart Minima for restore …", quit's
   * "Shutdown complete"); a refusal, or an answer that ran nothing (core compares the action exactly: action:RESYNC), lets go at once.
   * No answer from a node still running keeps the hold (it may still be saving).
   * 0.20.65 (review R5, R6): every command already at the node is answered before this one is sent (hold.drained), and a second such
   * command while one holds the node is refused, never sent: it cannot pass the first one's hold, nor end it.
   */
  async runStopping(cmd, owned) {
    const mine = this.adoptHold(owned, HOLD_STOPPING);   // owned: copyFirst's hold, carried on without a gap (review N2)
    if (!mine) throw this.heldError();
    await mine.drained();
    let j;
    try { j = await this.rpc(cmd, { throughHold: mine.key }); }
    catch (e) { if (!this.proc) this.releaseRpc(mine); throw e; }
    const said = JSON.stringify(j && j.response === undefined ? (j && j.message) || "" : j && j.response);
    if (j && j.status === true && RESETKEYS_REPLY.test(said)) {
      // review C9: the core has stopped working but this process runs on, and no restart comes by itself. Held until it is restarted
      // (stop()'s own `quit` passes), with the reason in words; the reply carries them too
      this.releaseRpc(mine); this.holdRpc(RESTART_REQUIRED); this.restartRequired = true; this.log("[app] " + RESTART_REQUIRED); this.emit("status", this.snapshot());
      return Object.assign({}, j, { restartRequired: RESTART_REQUIRED });
    }
    if (!(j && j.status === true && STOP_REPLY.test(said))) this.releaseRpc(mine);
    return j;
  }

  /**
   * REBUILD THE CHAIN FROM THE NETWORK, with the node off (the Node tab's one button for a broken cascade or MegaMMR, Resync node, and
   * Rescue node; main.js rebuildChain stops a running node first). The node's own boot rescue (-rescuenode, see RESCUE_LINE) does the
   * rebuild; the app does everything around it:
   *  1. start() with -rescuenode `host` (config megammrHost by default) for this one start (rescueLaunch: never saved as a parameter);
   *     the data folder is copied aside first (rescueBackup), the node is held from before it exists, cannot load its chain, rebuilds
   *     it from that node and halts;
   *  2. rescueWait: the node's own answer read from its log; on success the node is started again, normally.
   * A node that boots normally needed no rebuild: it is started again without -rescuenode, { result: "notneeded" }. A failure says why
   * in words and leaves every way to try again. → this.rescueInfo, settled.
   */
  async rescueChain(host, owned) {
    host = String(host || config.load().megammrHost || PARLONS_DEFAULT_ROOTNODE).trim();
    if (!host || PARAMS.rescueProblem(host)) throw new Error("The rescue node must be host:port (a name or IP address, a colon, a port number). Nothing was saved.");
    if (this.rescueRun) return this.rescueRun.then(() => this.rescueInfo);
    if (this.copyOwner && owned !== this.copyOwner) throw Object.assign(new Error(HOLD_COPY), { notSent: true, held: true });   // copyFirst owns the node (review N2); owned: the rebuild of a running node, held since before its stop (main.js rebuildChain)
    if (this.proc || this.starting) throw new Error(RESCUE_BUSY.replace("{state}", this.state));
    this.rescueLaunch = host;
    this.rescueInfo = { active: true, host, stage: "backup", backup: "", result: "", error: "", connected: false, proofs: null };
    this.log("[app] rebuilding the chain from the network: -rescuenode " + host + " for this start");
    try { await this.start(owned ? { owner: owned } : undefined); }
    finally { this.rescueLaunch = ""; if (!this.rescueRun && this.rescueInfo.active) this.rescueEnd({ result: "failed", error: this.lastError || RESCUE_SILENT }); }   // refused before java ran
    if (this.rescueRun) await this.rescueRun;
    return this.rescueInfo;
  }
  /** Until cond() holds (true), or ms have passed (false). */
  async until(cond, ms) {
    const end = this.now() + ms;
    for (;;) { if (cond()) return true; if (this.now() >= end) return false; await this.sys.sleep(this.rescueTimes.pollMs); }
  }
  /** The rebuild's record is over (config rescueEpisode): the next start is a normal boot. Its copy stays on disk. */
  endEpisode() {
    const ep = config.load().rescueEpisode;
    if (!ep) return;
    try { config.setRescueEpisode(null); this.episodeStuck = null; this.clearEndedMark(); }
    catch (e) {
      // review R4: never carried on as a rebuild. The next start clears it, or is refused with this reason (startInner)
      this.episodeStuck = { host: String((ep && ep.host) || ""), error: (e && e.message) || String(e) };
      try { fs.writeFileSync(this.endedMarkPath(), ""); } catch (e2) { /* kept in memory for this launch */ }
      this.log("[app] the record of the rebuild from " + this.episodeStuck.host + " could not be cleared (" + this.episodeStuck.error + "): the next start clears it first, or the node is not started");
    }
  }
  /** The marker of a rebuild that has ended but whose record could not be cleared (endEpisode, review R4). */
  endedMarkPath() { return path.join(app.getPath("userData"), "rescue-episode-ended"); }
  clearEndedMark() { try { fs.unlinkSync(this.endedMarkPath()); } catch (e) { /* none */ } }
  /** A rebuild ends: its words, its record cleared (the next start is a normal boot). */
  rescueEnd(o) {
    const r = this.rescueInfo; if (!r) return;
    Object.assign(r, o, { active: false });
    this.endEpisode();
    if (r.result === "failed") this.log("[app] rebuild from the network NOT completed: " + r.error);
    this.resyncing = false; this.emit("status", this.snapshot());
  }
  /** After a start with -rescuenode: the boot either loads the chain (no rebuild), or rebuilds it and halts; then the next, normal, start. */
  async rescueWait() {
    const T = this.rescueTimes, r = this.rescueInfo;
    try {
      // a node that answered at boot and has not begun a rebuild loaded its chain; one that has begun one is waited for until it exits
      if (!await this.until(() => (this.rescueBooted && !this.rescueSeen) || (!this.proc && !this.starting), T.rebuildMs)) {
        return this.rescueEnd({ result: "failed", error: RESCUE_SLOW.replace("{min}", String(Math.round(T.rebuildMs / 60000))) });
      }
      if (!this.rescueSeen) {
        if (!this.rescueBooted || !this.proc) return this.rescueEnd({ result: "failed", error: RESCUE_NOT_BEGUN.replace("{why}", this.lastError || "node exited") });
        // Nothing to rebuild. Started again without -rescuenode, so no process with it runs on (and none can begin a rebuild later)
        this.log("[app] the node loaded its chain: no rebuild was needed. It is started again without -rescuenode");
        this.endEpisode();
        await this.restart();
        await this.until(() => this.state === "running" || (!this.proc && !this.starting), T.upMs);
        if (this.state === "running") return this.rescueEnd({ result: "notneeded" });
        return this.rescueEnd({ result: "failed", error: RESCUE_NOT_BEGUN.replace("{why}", this.lastError || (this.proc ? "it has not come up yet" : "node exited")) });
      }
      const res = this.rescueResult;
      if (!res) return this.rescueEnd({ result: "failed", error: RESCUE_SILENT });
      if (res.status !== true) return this.rescueEnd({ result: "failed", error: res.error || RESCUE_SILENT });
      // Rebuilt: its record is over before the node starts again, so that start is a normal boot
      this.endEpisode();
      this.log("[app] the node rebuilt its chain from " + r.host + ": it is started again, normally");
      this.acceptMegaNow("the chain was rebuilt from the network");   // a MegaMMR the rebuild emptied is not the last clean stop's
      r.stage = "restarting"; this.emit("status", this.snapshot());
      await this.start();
      await this.until(() => this.state === "running" || (!this.proc && !this.starting), T.upMs);
      if (this.state === "running") return this.rescueEnd({ result: "complete", error: "" });
      return this.rescueEnd({ result: "failed", error: RESCUE_NO_RESTART.replace("{why}", this.lastError || (this.proc ? "it has not come up yet" : "node exited")) });
    } catch (e) { return this.rescueEnd({ result: "failed", error: (e && e.message) || String(e) }); }
  }

  /**
   * megammrsync action:resync. When it succeeds the node saves everything and shuts its own insides down ("please
   * restart"), and its process may exit by itself: that exit is expected here, not an error. The node is then
   * started again through the ordinary start(), so every key-mode check runs on it (the gate on the start command
   * before java, the node's real mode once it answers). A refused command leaves the node as it was.
   *
   * A command that replaces the wallet (phrase: or file:), since 0.18.116:
   *  1. the trading engines are stopped BEFORE it is sent and stay stopped (onEnginesHold: AtomiX, PandaPools,
   *     Dexicon), so none signs between the node's wallet swap and its shutdown;
   *  2. the wallet is identified before (walletMark) and after, and the engines' stores are set aside
   *     (onWalletReplaced) only when the wallet IS another one. A failed or unanswered command on an unchanged wallet
   *     moves nothing: atomix.sqlite holds the claim secrets of swaps in flight. The same wallet restored again
   *     keeps every store;
   *  3. the engines are released (onEnginesRelease) once that is settled, on their own stores or on new ones.
   * When the wallet could not be identified beforehand (a locked node), there is nothing to compare: the stores are
   * set aside as before 0.18.116 (after a success, and when the result is not known). Never deleted either way.
   */
  async runResync(cmd, owned) {
    const match = /^megammrsync action:resync host:([\w.-]+:\d+)$/i.exec(cmd);
    if (!match) return this.performResync(cmd, owned);
    const progress = {host:match[1], active:true, connected:false, proofs:null, result:"", lines:[]};
    this.hostResync = progress;
    const stopWatching = require("./megammrfile").watchNodeLog(this, (lines, text) => {
      progress.lines = lines;
      if (text === "Check Connection passed!") progress.connected = true;
      const count = /^Import CoinProofs\.\. (\d+)$/.exec(text);
      if (count) progress.proofs = Number(count[1]);
    }, () => this.emit("status", this.snapshot()));
    try {
      const reply = await this.performResync(cmd, owned);
      progress.result = reply?.status === true ? "complete" : "failed";
      if (reply?.error) progress.error = scrub(String(reply.error), this.secret);
      return reply;
    } catch (error) {
      progress.result = "unconfirmed";
      progress.error = scrub(String(error.message || error), this.secret);
      throw error;
    } finally {
      stopWatching();
      progress.active = false;
      this.emit("status", this.snapshot());
    }
  }
  async performResync(cmd, owned) {
    const restore = require("./restore"), replaces = restore.replacesWalletFromPhrase(cmd) || restore.loadsBackupFile(cmd);
    if (this.rpcHold && !(owned && owned === this.copyOwner)) throw this.heldError();   // owned: copyFirst's hold, carried on (review N2)   // another command holds the node (0.20.65, review R6): this one is not sent
    this.resyncing = true; this.emit("status", this.snapshot());
    try {
      let w = null;
      if (replaces) {
        this.replacingWallet = true;   // from before the engines are held until this command has ended: the hold is the replacement's (main/freeze.js does not release it)
        try { if (typeof this.onEnginesHold === "function") await this.onEnginesHold(); }
        catch (e) { await this.releaseEngines(); throw new Error("The trading engines could not be stopped (" + ((e && e.message) || e) + "), so the wallet was not replaced. Nothing was changed."); }
        w = this.walletCheck = { before: await this.walletMark(), held: true, final: false, tries: 0 };
        this.log("[app] wallet replacement: AtomiX, PandaPools and Dexicon are stopped until it is settled" + (w.before ? "" : "; this wallet could not be identified beforehand (is the node locked?), so the old stores will be set aside without a comparison"));
      }
      // nothing to compare with: as before 0.18.116
      const legacy = async () => { await this.walletReplaced(true); this.walletCheck = null; await this.releaseEngines(); };
      let j;
      this.shutCmdAt = this.now();   // this command shuts the node's insides down: a "saved" line after it is the node's own (stopInner)
      // From here until this process has exited (or the command ran nothing), nothing else reaches the node (main/rpc.js holdNode), and
      // whatever was already at the node is answered before the command is sent (0.20.65, review R5)
      const mine = this.adoptHold(owned, HOLD_RESYNC);
      if (!mine) { this.shutCmdAt = 0; if (w) { this.walletCheck = null; await this.releaseEngines(); } throw this.heldError(); }
      await mine.drained();
      try { j = await this.rpc(cmd, { throughHold: mine.key }); }
      catch (e) {
        if (this.proc) {
          // No answer, and the node is still there: it may still be resyncing, and may still swap the wallet. What
          // can be read is read now; the check stays owed (the health poll asks again, and at the next start).
          // No answer is not an end (0.19.219): the engines stay held until the mark is conclusive (another wallet, or the
          // node started again), never released on "the same wallet" while the node may still swap it.
          if (w) { w.unsure = true; if (w.before) await this.walletSettle(); else await legacy(); }
          throw new Error(e.message + ". The node did not answer, and it may still be resyncing: watch the Logs, and restart the node when it says it has finished.");
        }
        if (w && !w.before) await legacy();   // node stopped: set aside before it is started again
        await this.start();                   // w.before known: settled by the health poll before the node is called "running"
        throw new Error("The node stopped before it answered, so the result is not known. It was started again: check the wallet and the chain before going on.");
      }
      // It answered after its save: its "saved" line is its own (stopInner). 0.19.440 (review, RAN): status true alone is not that
      // answer. Core compares the action exactly and answers `megammrsync action:RESYNC` with status true at once, nothing shut down;
      // every command that did shut the node down says so in its message ("… please restart", "Restart Minima for restore …").
      if (j && j.status === true && SHUT_REPLY.test(String((j.response && j.response.message) || j.message || ""))) this.shutCmdOk = true;
      else { this.shutCmdAt = 0; this.releaseRpc(mine); }      // refused, or it ran nothing: no later "saved" line is this command's (0.19.439), and the node takes commands again
      if (j && j.status === true) {
        this.acceptMegaNow("a resync, a restore or a MegaMMR import has run");   // before the stop records what the MegaMMR holds
        await this.stop();
        if (w && !w.before) await legacy();   // node stopped, the old identity's stores set aside, only then started again
        await this.start();                   // w.before known: compared before the node is called "running" (walletSettle)
      } else if (w) {
        // Refused. The command has ended, so what the wallet is now is final.
        if (w.before) { w.final = true; await this.walletSettle(); }
        else { this.walletCheck = null; await this.releaseEngines(); }
      }
      return j;
    } finally { this.resyncing = false; this.replacingWallet = false; this.emit("status", this.snapshot()); }
  }
  /** A megammrsync that puts another wallet under the app (phrase: or file:) has run, or may have. main.js sets
   *  onWalletReplaced: every identity-bound store is invalidated there, in the main process. Never throws: a store
   *  that could not be set aside is said in the log, and its engine refuses to start on it by itself. */
  async walletReplaced(replaces) {
    if (!replaces || typeof this.onWalletReplaced !== "function") return;
    try { await this.onWalletReplaced(); } catch (e) { this.log("[app] WALLET REPLACED, but not every old store could be set aside: " + ((e && e.message) || e)); }
  }
  async releaseEngines() {
    try { if (typeof this.onEnginesRelease === "function") await this.onEnginesRelease(); } catch (e) { this.log("[app] the trading engines could not be started again: " + ((e && e.message) || e)); }
  }
  /** Which wallet is under the node: a digest of the node's own one-way derivation from its seed (`seedrandom`, as
   *  AtomiX and Dexicon derive their identities). Equal = the same seed, different = another one. null = it could
   *  not be read (no answer, a locked node): then nothing is concluded. The value itself is never kept or logged. */
  async walletMark() {
    try {
      const r = await this.rpc("seedrandom modifier:minimacore-desktop-wallet-mark-v1");
      const v = r && r.status === true && r.pending !== true && r.response ? String(r.response.seedrandom || "") : "";
      return /^0x[0-9A-Fa-f]{64}$/.test(v) ? require("crypto").createHash("sha256").update(v.toLowerCase()).digest("hex") : null;
    } catch (e) { return null; }
  }
  /**
   * Settle an owed wallet check (runResync) from what the node says NOW. Called by runResync, and by the health
   * poll before the node is called "running" and on every tick while a check is owed.
   *  - the same wallet: the engines are released on their stores, untouched. The check ends once it is final (the
   *    command was refused, or the node has been started again since); until then the node may still swap.
   *  - another wallet: the engines are held, the stores set aside, the engines released on new ones.
   *  - not readable: nothing is concluded and the engines stay as they are; asked again on the next tick.
   * Returns false while a restarted node must not be called "running" yet (not readable; given up after 6 tries,
   * the engines then stay stopped until it can be read).
   */
  async walletSettle(stale = () => false) {
    const w = this.walletCheck; if (!w) return true;
    const now = await this.walletMark();
    if (stale()) return false;   // review L2: a reply after the health poll was stopped decides nothing
    if (this.walletCheck !== w) return true;
    if (!now) {
      if (w.final && ++w.tries === 7) this.log("[app] the wallet cannot be identified after the restore (is the node locked?): AtomiX, PandaPools and Dexicon stay stopped, and their stores untouched, until it can be read");
      return !w.final || !w.held || w.tries > 6;
    }
    if (now === w.before) {
      // The same wallet is not conclusive while the megammrsync is still at the node, or after it went unanswered and the
      // node has not been started again since (0.19.219: the health poll released the held engines mid-replacement)
      if (!w.final && (this.resyncing || w.unsure)) return true;
      if (w.final) { this.walletCheck = null; this.log("[app] the wallet is the same one as before: every store stays in place"); }
      if (w.held) { w.held = false; await this.releaseEngines(); }
      return true;
    }
    this.log("[app] the node now holds ANOTHER wallet: the old wallet's stores are set aside (never deleted)");
    const was = this.replacingWallet; this.replacingWallet = true;   // the stores are being set aside: nothing else may release the engines meanwhile (main/freeze.js)
    try {
      if (!w.held && typeof this.onEnginesHold === "function") { try { await this.onEnginesHold(); } catch (e) {} }
      this.walletCheck = null;
      await this.walletReplaced(true);
    } finally { this.replacingWallet = was; }
    await this.releaseEngines();
    return true;
  }

  // ---- health ----
  startHealth() {
    this.stopHealth();
    const gen = this.healthGen, stale = () => gen !== this.healthGen;   // stopped since (a stop, copyFirst): nothing more is sent or set
    const poll = async () => {
      if (!this.proc) return;
      try {
        // review N8: a start that may rebuild is sent NOTHING, not even `status` (core posts its rebuild a second after its RPC may open, and
        // may begin one later on a heavier chain): its boot is read from its port and its log alone (rescueBootWatch), and it is started
        // again without -rescuenode (rescueWait) before anything is sent to it
        if (this.rescueHostAtStart) {
          if (this.rescueSeen || this.rescueBooted) return;
          const open = await this.rpcPortOpen();
          if (stale() || !open) return;   // review L2: a probe that answers after a stop changes nothing
          if (!this.bootOpenAt) { this.bootOpenAt = this.now(); return; }
          if (this.now() - this.bootOpenAt >= this.bootSettleMs && !this.rescueSeen && this.proc) { this.polled = true; this.rescueBootWatch(); }
          return;
        }
        const j = await this.rpc("status");
        if (stale()) return;
        this.polled = true;   // the node answers: its boot is over, and with it the time in which its boot line is believed
        if (this.rescueBootWatch()) return;
        const r = (j && j.response) || {};
        const prev = this.health || {};
        this.health = {
          version: r.version || "",
          block: (r.chain && r.chain.block) || 0,
          time: (r.chain && r.chain.time) || "",   // the tip block's time, for the footer's "block @ time"
          connections: (r.network && r.network.connected) || 0,
          locked: !!r.locked,
          megammr: !!r.megammr,   // GeneralParams.IS_MEGAMMR — gates the Web Wallet tab

          // direction-aware fields come from the `network` poll below — carry the last known values
          incoming: prev.incoming ?? 0,
          acceptingInLinks: prev.acceptingInLinks ?? null,
          p2pAddress: prev.p2pAddress || ""
        };
        // `status` reports no connection DIRECTIONS, so when contributing also poll `network` (every 3rd
        // tick) for the incoming count and the node's own reachability verdict — the only honest signal
        // that inbound actually works, since routers can accept a port mapping and still not open it.
        if (config.load().contribute && this.healthTick++ % 3 === 0) {
          try {
            const n = await this.rpc("network");
            if (stale()) return;
            const nr = (n && n.response) || {};
            const p2p = (nr.details && nr.details.p2p) || {};
            this.health.incoming = PARAMS.classicIncoming(nr);
            this.health.acceptingInLinks = typeof p2p.isAcceptingInLinks === "boolean" ? p2p.isAcceptingInLinks : null;
            this.health.p2pAddress = p2p.address || "";
          } catch (e) { /* keep the carried values */ }
        }
        // Before the app calls the node "running" (which starts every module on it): are its keys of the recorded mode?
        if (!this.keyModeChecked && (stale() || !(await this.verifyKeyMode(stale)))) return;
        // ...and, after a wallet-replacing megammrsync, is the wallet another one? (the old stores are set aside first)
        if (this.walletCheck && (stale() || !(await this.walletSettle(stale)))) return;
        if (stale() || !this.proc || this.state === "stopping") return;
        if (!this.megaChecked) { this.megaChecked = true; this.megaCoinsCheck(stale).catch(() => {}); }   // once per start: the MegaMMR against the last clean stop
        if (this.state !== "running") this.setState("running");
        else this.emit("status", this.snapshot());
      } catch (e) { /* still booting or busy — keep the current state */ }
    };
    poll();
    this.healthTimer = setInterval(poll, this.healthEveryMs);
  }
  /** A start with -rescuenode whose node answered before any rebuild began: its chain loaded (rescueWait starts it again, normally).
   *  Nothing is started on it meanwhile. → true while that is so. */
  /** The node's RPC port takes a connection: nothing is sent on it (a start that may rebuild, review N8). */
  rpcPortOpen() {
    return new Promise((res) => {
      const s = require("net").connect(this.rpcPort(), "127.0.0.1"), done = (v) => { s.destroy(); res(v); };
      s.once("connect", () => done(true)); s.once("error", () => done(false)); s.setTimeout(2_000, () => done(false));
    });
  }
  rescueBootWatch() {
    if (!this.rescueHostAtStart || this.rescueSeen) return false;
    if (!this.rescueBooted) { this.rescueBooted = true; this.emit("status", this.snapshot()); }
    return true;
  }
  stopHealth() { if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; } this.health = null; this.healthGen = (this.healthGen || 0) + 1; }   // healthGen: a poll begun before goes no further

  // ---- state/logs ----
  setState(s) { this.state = s; this.emit("status", this.snapshot()); }
  // Startup Params may already hold the next launch's choice while this process still runs.
  keetsEnabled() {
    return this.proc ? this.keetsAtStart === true : config.load().params.keets === true;
  }
  snapshot() {
    const kind = this.kind();
    return { state: this.state, keetsEnabled: this.keetsEnabled(), health: this.health, lastError: this.lastError, portOwner: this.portOwner || null,
             jar: this.jarPath(), rpcPort: this.rpcPort(), kind, keyMode: config.load().keyMode, keyModeAlert: this.keyModeAlert, resyncing: !!this.resyncing, hostResync: this.hostResync || null, megafileBusy: this.megafileBusy || "", megafileStep: this.megafileStep || "", megafileLog: this.megafileBusy && Array.isArray(this.megafileLog) ? this.megafileLog.slice() : [], megammrImport: ((m) => (m && typeof m === "object" && String(m.stage || "")) || (m ? "importing" : ""))(config.load().megammrImport), megafileBanner: this.megafileBanner || null, megammrBroken: !!this.megammrBroken, cascadeBroken: !!this.cascadeBroken,
             // the one button for a chain that does not load (and for a rebuild that failed): offered whatever the node's state, unless one runs
             restartRequired: this.restartRequired && this.proc ? RESTART_REQUIRED : "",   // review C9: said on the Node tab until it is restarted
             rebuildOffered: (!!this.cascadeBroken || !!this.megammrBroken || (!!this.rescueInfo && this.rescueInfo.result === "failed")) && !(this.rescueInfo && this.rescueInfo.active) && !this.resyncing,
             rescue: this.rescueInfo ? { active: !!this.rescueInfo.active, host: this.rescueInfo.host, stage: this.rescueInfo.stage, backup: this.rescueInfo.backup || "", result: this.rescueInfo.result || "", error: this.rescueInfo.error || "", connected: !!this.rescueInfo.connected, proofs: this.rescueInfo.proofs ?? null } : null,
             stopNote: this.state === "stopping" || this.reclaiming ? this.stopNote : "", shutdownNotes: this.shutdownNotes.slice(),
             parlons: Object.assign({ panelPort: this.panelPort(), capePort: this.capePort() }, this.parlons),
             contribute: !!config.load().contribute, portmap: portmap.status(),

             startedTs: this.proc ? this.startedTs : 0, bootTs: this.startedTs || 0,   // bootTs: the last start, kept after the node stopped (a broken MegaMMR is said once per start)
             uptimeMs: this.proc && this.startedTs ? Date.now() - this.startedTs : 0 };
  }
  /**
   * The node's own output, one stream's chunk. Split into PHYSICAL lines, on \n and on \r, an unfinished last line
   * kept for the next chunk; each line is judged alone (nodeLine), so text carrying a line end cannot bring a prefix
   * of its own into the middle of a believed line, and a line is never judged by half.
   */
  nodeSaid(stream, chunk) {
    const parts = (this.carry[stream] + String(chunk)).split(/[\r\n]/);
    let rest = parts.pop();
    const ended = parts.length;   // these were ended by a line end; one more is a line cut at LINE_MAX
    if (rest.length > LINE_MAX) { parts.push(rest); rest = ""; }
    this.carry[stream] = rest;
    parts.forEach((l, i) => {
      this.nodeLine(l, stream);
      // What follows a line cut at LINE_MAX, up to that line's own end, is the rest of the SAME line: whoever filled
      // it chose where the cut falls, so the rest could begin exactly as one of the node's own lines does.
      if (i >= ended) this.cont[stream] = { until: null, left: 1 };
    });
  }
  /** One physical line of the node's output: control characters out, then what it may tell the app, then the log. */
  nodeLine(raw, stream = "out") {
    const l = String(raw).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, "");   // control characters and the bidirectional controls
    // A CONTINUATION is never a fresh line (0.19.4's guard, back in 0.19.106): the rest of a line cut at LINE_MAX, and
    // what follows a call-signal or greeting line that a peer's own line end cut short, up to the line carrying the
    // node's ending (parlonsNotify.unfinished). It is logged, marked, and read by nothing: no flag, no boot line, no
    // notification. (A peer who also imitates the node's ending is not caught here: plan section 11.)
    // The node says its shutdown has begun. Read in a continuation as well: believing one only ever makes a stop WAIT (waitGone), and
    // one missed would let a stop take a node that is saving for one that is not.
    if (this.proc && SHUT_STARTED_LINE.test(l)) this.shutStartedAt = this.now();
    const c = this.cont[stream];
    if (c) {
      if ((c.until && c.until.test(l)) || --c.left <= 0) this.cont[stream] = null;
      if (l.trim()) this.log("(continued) " + parlonsNotify.redact(l));
      return;
    }
    if (!l.trim()) return;
    // ponytail: a run ends after CONT_MAX lines even without its ending, so a call line this table does not know
    // cannot silence the rest of the node's output for good.
    const until = parlonsNotify.unfinished(l);
    if (until) this.cont[stream] = { until, left: CONT_MAX };
    // This branch only (0.19.3): a Parlons message or call line carries text a REMOTE party chose. It is read by the
    // notifier's anchored parser and by nothing below, and a message's own words stay out of the Logs view and node.log.
    if (parlonsNotify.isChatter(l)) {
      try { const ev = parlonsNotify.parse(l); if (ev && this.proc) this.emit("parlons-event", ev); } catch (e) {}
      this.log(parlonsNotify.redact(l));
      return;
    }
    try { this.watchParlonsLine(l); } catch (e) {}
    // The node says it has saved (SAVED_LINE): a stop may then end a process that does not exit by itself (waitGone). WHEN it was
    // said is kept: a stop believes only one said after it told the node to stop (stopInner), and still waits for the node to go quiet.
    if (this.proc && SAVED_LINE.test(l)) this.savedAt = this.now();
    // The node says so itself, as it opens its databases and before it loads the wallet: block mode is ON. For a
    // classic wallet that is the forbidden start, caught earlier than any RPC could answer. Believed ONLY as the whole
    // line core prints, and ONLY before this start's first answered health poll: a running node no longer prints it,
    // and from then on the `keys` shape check (verifyKeyMode) is the authority.
    if (!this.polled && this.proc && !this.keyModeAlert && BLOCK_BOOT_LINE.test(l) && config.load().keyMode !== "block")
      this.keyModeMismatch("The node started in block key mode", config.load().keyMode, true);
    // The node rebuilds its chain (-rescuenode): at boot, or later when it meets a heavier chain (core NIOMessage). From now until this
    // process exits nothing else is sent to it (main/rpc.js holdNode), and its progress and its own answer are read for the words.
    // Believed from the boot, or naming the very -rescuenode this process was started with (a peer's line cannot rebuild anything:
    // at worst the app sends this process nothing more until it exits).
    const rescueAt = !this.rescueSeen && this.proc ? RESCUE_LINE.exec(l) : null;
    if (rescueAt && (!this.polled || rescueAt[1] === this.rescueHostAtStart)) {
      this.rescueSeen = true; this.resyncing = true; this.holdRpc(HOLD_RESCUE);
      if (!this.rescueInfo || !this.rescueInfo.active) this.rescueInfo = { active: true, host: rescueAt[1], stage: "", backup: "", result: "", error: "", connected: false, proofs: null };
      this.rescueInfo.stage = "rebuilding"; this.emit("status", this.snapshot());
      if (!this.rescueRun) this.rescueRun = this.rescueWait().finally(() => { this.rescueRun = null; });   // a rebuild met at run time: carried to its end too
    } else if (this.rescueSeen && this.proc && this.rescueInfo) {
      const said = (LOGGER_LINE.exec(l) || [])[1] || "", r = this.rescueInfo; let m;
      if (said === "Check Connection passed!") { r.connected = true; this.emit("status", this.snapshot()); }
      else if ((m = /^Import CoinProofs\.\. (\d+)$/.exec(said))) { r.proofs = Number(m[1]); this.emit("status", this.snapshot()); }
      else if (!this.rescueResult && said.startsWith('{"command":"megammrsync"')) {   // Main.java MAIN_DO_RESCUE: the command's whole JSON reply
        try { const j = JSON.parse(said); this.rescueResult = { status: j.status === true, error: scrub(String(j.error || ""), this.secret) }; } catch (e) { this.rescueResult = { status: false, error: "" }; }
      }
    }
    // A MegaMMR that does not end where the chain tree starts, or a cascade that does not fit the tree (core/minima-core MinimaDB.java
    // loadAllDB: "Your MEGAMMR is BROKEN …" / "Your Cascade is BROKEN.. please 'reset' your node"). Without -mobile the node then halts
    // with exit code 0 at EVERY start, so the reason and the way out are the exit's words (fatalHint); with -mobile it goes on, and the
    // Node tab says it from the snapshot. Read again at every start, so every later launch says it too. Believed only from the boot.
    if (!this.polled && this.proc && /^Minima @ [\d/]+ [\d:]+ \[[^\]]*\] : (java\.lang\.Exception: )?Your (MEGAMMR|Cascade) is BROKEN/.test(l)) {   // MinimaLogger's own line only
      const mega = /MEGAMMR/.test(l);
      if (mega) this.megammrBroken = true; else this.cascadeBroken = true;
      this.fatalHint = mega ? MEGAMMR_BROKEN_HINT : CASCADE_BROKEN_HINT;
      this.emit("status", this.snapshot());
    }
    // The two boot-time deaths a person cannot read out of a stack trace: another node still holds
    // the H2 databases, or the port. Say so in the Node tab, in words, with the way out. (A hint only: it is shown
    // when the node has died by itself, and changes nothing else.)
    if (/Database may be already in use|locked by another process|Address already in use|BindException/i.test(l)) {
      this.fatalHint = /Address already in use|BindException/i.test(l)
        ? "a port this node needs is already in use (base port " + config.load().basePort + "). Start again: this app's own earlier node is stopped first; any other program is named and left alone"
        : "another node still holds this data folder's databases. Start again: if it is this app's own earlier node it is stopped first";
    }
    if (this.listenerCount("line")) this.emit("line", scrub(l, this.secret));   // only while someone follows (scrub is not free); the node's own fresh lines only (no continuation, no Parlons chatter), redacted as the Logs are: main/megammrfile.js follows and shows an import's steps
    this.log(l);
  }
  /** The Parlons Node narrates its account in its log; that is the honest readiness signal. Only ITS OWN status lines:
   *  each by the exact prefix the jar prints it with, from the first character of a physical line (nodeLine). */
  watchParlonsLine(l) {
    // ...and only UNTIL THE ACCOUNT IS UP for this node start: every one of these is a boot line (ParlonsNodeMain prints
    // the version, the cape and a start failure before "account up"), and nothing a peer sends through the account
    // exists before it. After it, a forged line, even a whole one, changes no flag.
    if (this.parlons.ready || !l.startsWith("[parlons-node] ")) return;
    let changed = false;
    const m = PARLONS.version.exec(l);
    if (m && !this.parlons.version) { this.parlons.version = m[1]; changed = true; }
    if (l.startsWith(PARLONS.up)) { this.parlons.ready = true; this.parlons.error = ""; changed = true; }
    if (l.startsWith(PARLONS.cape)) { this.parlons.cape = true; changed = true; }
    if (PARLONS.failed.some(p => l.startsWith(p)) || l.startsWith(PARLONS.refusing)) { this.parlons.error = cutAtWord(l.slice("[parlons-node] ".length), 300); changed = true; }
    if (changed) this.emit("status", this.snapshot());
  }
  log(line) {
    for (let l of String(line).split(/[\r\n]/)) {
      if (!l.trim()) continue;
      // What the node's output may TELL the app is decided in nodeLine (the node's streams only), never here: this
      // function also takes the app's own lines and, through them, text that came from elsewhere.
      // Redact a seed phrase / private key if the node ever echoes one into an error line (the Web Wallet derives
      // & signs over loopback via `keys genkey phrase:"…"` / `sendfrom … privatekey:0x…`), so they can NEVER end
      // up in the Logs view; and the RPC secret, which the node prints with its start parameters; and the
      // bidirectional controls (main/nodelog.js scrub). Whole (0.19.221: the 400-character cut is gone; the Logs view wraps).
      l = scrub(l, this.secret);
      this.logs.push(l);
      // The same redacted line, on disk and untruncated (main/nodelog.js): the RAM ring holds ~800 lines,
      // and the one line that explained a lost swap had rolled out of it long before anyone looked.
      this.diskLog().append(l);
    }
    if (this.logs.length > LOG_MAX_LINES) this.logs.splice(0, this.logs.length - LOG_MAX_LINES);
    this.emit("log");
  }
}

module.exports = new NodeManager();
module.exports.BLOCK_BOOT_LINE = BLOCK_BOOT_LINE; module.exports.SAVED_LINE = SAVED_LINE; module.exports.SHUT_STARTED_LINE = SHUT_STARTED_LINE; module.exports.SAVING_NOTE = SAVING_NOTE; module.exports.ANSWER_NOTE = ANSWER_NOTE; module.exports.reclaimNote = reclaimNote; module.exports.stillNote = stillNote; module.exports.SHUTDOWN_FILE = SHUTDOWN_FILE;
module.exports.MEGAMMR_BROKEN_HINT = MEGAMMR_BROKEN_HINT; module.exports.CASCADE_BROKEN_HINT = CASCADE_BROKEN_HINT;
Object.assign(module.exports, { HOLD_COPY, COPY_NOT_STOPPED, EPISODE_STUCK, COPY_NOTHING_RUN, COPY_NOT_UP, RESYNC_COPY_FAILED, RESYNC_NO_SPACE, RESTART_REQUIRED, HOLD_STOPPING, RESCUE_NO_SPACE, HOLD_RESYNC, HOLD_RESCUE, RESCUE_SILENT, RESCUE_NOT_BEGUN, RESCUE_NO_RESTART, RESCUE_SLOW, RESCUE_COPY_FAILED, RESCUE_BUSY, RESCUE_TIMES });
