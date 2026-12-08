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
const { rpcCall, holdNode } = require("./rpc");
const { cutAtWord } = require("./cuttext");
const { createNodeLog, scrub } = require("./nodelog");

const LINE_MAX = 64 * 1024;   // a "line" the node never ends is cut here (0.18.160)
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
const NET_RESTART_COOLDOWN_MS = 10 * 60_000;   // a network restart drops every peer — never do it in a loop

// A CHAIN THAT DOES NOT LOAD (core/minima-core MinimaDB.java loadAllDB): "Your MEGAMMR is BROKEN …" / "Your Cascade is BROKEN.. please
// 'reset' your node". Without -mobile the node then halts at EVERY start. MinimaLogger's own line only, and only from the boot (log()).
const BROKEN_LINE = /^Minima @ [\d/]+ [\d:]+ \[[^\]]*\] : (java\.lang\.Exception: )?Your (MEGAMMR|Cascade) is BROKEN/;
const CASCADE_BROKEN_HINT = "This node's chain files do not fit together (the node says \"Your Cascade is BROKEN\"), so the node stops at every start. Your wallet, keys and funds are not touched. Press Rebuild chain from the network on this Node tab: the app copies the node's data folder aside, rebuilds the chain from your MegaMMR node and starts the node again.";
const MEGAMMR_BROKEN_HINT = "This node's MegaMMR does not fit its chain (the node says \"Your MEGAMMR is BROKEN\"), so the node stops at every start. Your wallet, keys and funds are not touched. Press Rebuild chain from the network on this Node tab: the app copies the node's data folder aside, rebuilds the chain from your MegaMMR node and starts the node again.";
// REBUILD AT BOOT (-rescuenode, core MinimaDB.loadAllDB / Main MAIN_DO_RESCUE): a node whose chain files do not load says this line, runs
// `megammrsync action:resync host:<rescuenode>` itself a second later, logs that command's JSON reply, and halts (exit code 0).
const RESCUE_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : RESCUE NODE FOUND\.\. attempting rescue @ ([\w.-]+:\d+)$/;
const LOGGER_LINE = /^Minima @ \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2} \[[0-9.,]{1,8} (?:bytes|[ KMGTPE]B)\] : (.*)$/;
// What every other command is told while the node is rebuilt or stopped by a command (main/rpc.js holdNode): said, never sent.
// main.js copyFirst (0.18.385, review N2, N4, C4): the one owner of the node from before its stop until the command it was copied for has
// been sent; the copy's own stop, never forced; a rebuild's record that could not be cleared
const HOLD_COPY = "The node is being stopped, copied aside and started again before a command that rewrites its chain or its wallet: nothing else is sent to it, starts it, stops it or rebuilds it until that command has been sent.";
const COPY_NOT_STOPPED = "The node was told to quit and has not stopped after {min} minutes (it may still be saving), so nothing was copied and nothing was run. It was not forced to stop: wait until it has stopped by itself (the Node tab), then try again.";
const EPISODE_STUCK = "The record of the last rebuild from the network could not be cleared from the app's settings ({error}), so the node was not started: started now, it would rebuild its chain from {host} again. Free some disk space, or make the app's settings folder writable, then start the node.";
// a start that may rebuild is never sent a command, not even `status` (review N8): its RPC port open, and no rebuild said for this long after, is its normal boot
const BOOT_SETTLE_MS = 3_000;
// review L3: MegaMMR off at a start deletes megammr.mmr (MinimaDB.loadAllDB). The data folder is copied aside first, with copyFolder's space check
const MEGAMMR_COPY_FAILED = "The node was not started: with MegaMMR off it would delete its MegaMMR file (megammr.mmr) at this start, and the data folder could not be copied aside first ({error}). Nothing was deleted.";
const MEGAMMR_NO_SPACE = "The node was not started: with MegaMMR off it would delete its MegaMMR file (megammr.mmr) at this start, and there is not enough free disk space to copy the data folder aside first: the copy needs {need} (the folder and a margin), and {free} is free. Nothing was deleted. Free some disk space, or turn MegaMMR back on.";
const megammrOn = (args) => args.includes("-megammr") || args.includes("-Dparlons.node.megammr=true");
const COPY_STOP_MS = 30 * 60_000;   // how long copyFirst's stop waits for the node to exit by itself
const HOLD_STOPPING = "The node is running a command that stops it or rewrites its chain (a resync, a restore, an import): nothing else is sent to it until it has stopped or started again.";
const HOLD_RESCUE = "The node is rebuilding its chain from the network: nothing is sent to it until it has finished and started again.";
const RESCUE_SILENT = "The node stopped without saying how the rebuild went. Nothing else was changed: look at the Logs, then press Rebuild chain from the network again.";
const RESCUE_NOT_BEGUN = "The node stopped before the rebuild began: {why}";
const RESCUE_NO_RESTART = "The chain was rebuilt, but the node did not start again: {why}";
const RESCUE_SLOW = "The node is still rebuilding after {min} minutes. The app has stopped waiting for it, but has not stopped it: watch the Logs.";
const RESCUE_COPY_FAILED = "The node's data folder could not be copied aside before the rebuild ({error}), so the node was not started and nothing was changed.";
const RESCUE_NO_SPACE = "There is not enough free disk space to copy the node's data folder aside before the rebuild: the copy needs {need} (the folder and a margin), and {free} is free. Nothing was copied, the node was not started and nothing was changed. Free some disk space, then press Rebuild chain from the network again.";
// Before a command that rewrites the chain or the wallet (main.js copyFirst, 0.18.385, review C3): said after "Nothing was run: ", with
// the node started again as it was (the words of Pandamonium Desktop 0.20.65)
const RESYNC_COPY_FAILED = "The node's data folder could not be copied aside first ({error}).";
const RESYNC_NO_SPACE = "There is not enough free disk space to copy the node's data folder aside first: the copy needs {need} (the folder and a margin), and {free} is free. Free some disk space, then try again.";
const RESCUE_BUSY = "The node is not off (it is {state}): the chain is rebuilt from the network this way only while the node is stopped. Use Resync in Settings while it runs.";
const RESCUE_TIMES = Object.freeze({ rebuildMs: 120 * 60_000, upMs: 30 * 60_000, pollMs: 500 });
const STOP_REPLY = /restart|shutting down|shut down|shutdown complete/i;
// `vault action:resetkeys` answers this and then stops the core and closes its databases WITHOUT restarting it (core vault.java; review C9):
// the node is held until it is restarted, and says so in these words, to every caller and on the Node tab
const RESETKEYS_REPLY = /All private keys restored/i;
const RESTART_REQUIRED = "The wallet's keys were reset (vault resetkeys), and the node has stopped working until it is restarted: nothing is sent to it until then. Restart the node: Restart node on the Node tab, or stop and start it.";   // a stopping command's answer that it did stop the node (runStopping)
/**
 * What a copy of the folder `dir` will hold (0.18.385, review R2): { root: its real path, bytes: every file under it, a link counted as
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

/** MinimaFlags.tokenise of the Parlons Node, ported: what the jar makes of its one -Dparlons.node.args string. */
function tokeniseParlons(raw) {
  const out = []; let cur = "", quote = "", have = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && i + 1 < raw.length && quote === '"') cur += raw[++i];
      else cur += c;
      have = true;
    } else if (c === "'" || c === '"') { quote = c; have = true; }
    else if (c === "\\" && i + 1 < raw.length) { cur += raw[++i]; have = true; }
    else if (/\s/.test(c)) { if (have) { out.push(cur); cur = ""; have = false; } }
    else { cur += c; have = true; }
  }
  if (have) out.push(cur);
  return out;
}
const APP_ONLY = "The node was not started: its start command holds -{name}, which only the app sets (-rescuenode for the one start that rebuilds the chain from the network; MiniDapps (MDS) never). Remove it from Startup Params.";
/**
 * -rescuenode and MDS are the app's alone (0.18.385, review R1): why this finished java argv must not be run ("" = it may). It reads what
 * the node is really handed, for either kind (the Parlons Node's flags are inside one -D string), so it does not matter which field a token
 * came from. -rescuenode passes only as the app's own (`rescueHost`, once, for the start that rebuilds the chain); -mds… never; and every
 * -conf file is read, because the node applies each of its lines as a parameter (ParamConfigurer: key=value).
 */
function startArgvProblem(argv, rescueHost) {
  const toks = [];
  for (const a of argv.map(String)) { if (a.startsWith("-Dparlons.node.args=")) toks.push(...tokeniseParlons(a.slice("-Dparlons.node.args=".length))); else toks.push(a); }
  let rescues = 0;
  for (let i = 0; i < toks.length; i++) {
    const name = toks[i].charAt(0) === "-" ? toks[i].replace(/^-+/, "").split("=")[0].toLowerCase() : "";
    if (name === "rescuenode" || /^mds/.test(name)) {
      if (name !== "rescuenode" || !rescueHost || toks[i] !== "-rescuenode" || toks[i + 1] !== rescueHost || ++rescues > 1) return APP_ONLY.replace("{name}", name);
    } else if (name === "dparlons.node.conf") return "The node was not started: a config file was given outside the -conf parameter.";
    else if (name === "conf") {
      const file = toks[i].includes("=") ? toks[i].slice(toks[i].indexOf("=") + 1) : String(toks[i + 1] == null ? "" : toks[i + 1]);
      let text;
      try { text = fs.readFileSync(file, "utf8"); }
      catch (e) { return "The config file given with -conf could not be read, so it could not be checked: " + file + ". The node was not started."; }
      // every line end the node reads (java.nio Files.lines: \n, \r and \r\n, review N1): a line after a bare \r is a line of its own
      for (const line of text.split(/\r\n|\r|\n/)) {
        const key = line.split("=")[0].trim().replace(/^-+/, "").toLowerCase();
        if (key === "rescuenode") return "The config file given with -conf sets rescuenode, which the app sets itself, for the one start that rebuilds the chain from the network. Remove that line from the file.";
        if (/^mds/.test(key)) return "The config file given with -conf turns MiniDapps (MDS) on with " + key + ", and this app never runs MDS. Remove that line from the file.";
      }
    }
  }
  return "";
}
/** The environment the node is started with: no variable that sets -rescuenode or MDS (the node reads MINIMA_<parameter> as that
 *  parameter), none the Parlons Node reads its flags from, none the JVM reads its options from (0.18.385, review R1). */
function childEnv(env) {
  const out = {};
  for (const k of Object.keys(env || {})) if (!/^minima_(rescuenode|mds)/i.test(k) && !/^parlons_/i.test(k) && !/^(java_tool_options|_java_options|jdk_java_options)$/i.test(k)) out[k] = env[k];
  return out;
}
const sizeText = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : Math.ceil(b / 1e6) + " MB";

/** Split a raw-args string into argv tokens, honoring single/double quotes. */
function tokenizeArgs(s) {
  if (!s || typeof s !== "string") return [];
  const out = []; const re = /"([^"]*)"|'([^']*)'|(\S+)/g; let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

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
// The JVM's locale is pinned (0.18.248, as Pandamonium Desktop 0.19.223): the node lower-cases a command's verb with the default
// locale, so on a Turkish system "SIGN" read as "sıgn" and "sİgn" as "sign", past every check here that reads the verb.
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
    out.push(a);   // whole (0.18.385, as Pandamonium Desktop 0.19.221): an argument can be a path or an id, and a cut one cannot be copied; secrets are redacted above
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
    this.secret = "";             // the RPC secret of this node start, for log() to take out of every line (0.18.153)
    this.carry = { out: "", err: "" };   // the unfinished last line of each of the node's streams (0.18.160)
    this.health = null;           // { block, version, connections, incoming, acceptingInLinks, p2pAddress }
    this.healthTimer = null;
    this.healthTick = 0;
    this.startedTs = 0;
    this.wasMapped = false;
    this.lastNetRestart = 0;
    // Parlons Node (nodeKind "parlons"): the account's readiness comes from the jar's own log lines,
    // not from `status` (the chain is up well before the account has attached to the relays).
    this.parlons = { ready: false, error: "", version: "", cape: false };
    // this node's RPC (the tests put a stand-in here). The app's own calls pass the copy's hold (copyOwner) while it owns the node: the
    // stop's `quit` and the boot check of the node it stops, copies and starts (main.js copyFirst, review N2)
    this.rpc = (cmd, opts) => rpcCall(this.rpcPort(), config.rpcSecret(), cmd, undefined, this.ownOpts(opts));
    this.copyOwner = null;        // main.js copyFirst's hold, from before its stop until its command is sent (beginCopy, adoptHold, endCopy)
    this.lastSpawn = null;        // { java, args } of the last process started: a start after a failed copy is that one again (review N9)
    this.episodeStuck = null;     // { host, error }: a rebuild ended, its record could not be cleared; no start until it is (review C4)
    this.healthEveryMs = HEALTH_EVERY_MS; this.bootSettleMs = BOOT_SETTLE_MS; this.copyStopMs = COPY_STOP_MS;   // the tests shorten them
    this.spawnFn = spawn;          // the tests put a stand-in node here
    this.sys = { sleep, now: Date.now, freeBytes: (dir) => { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } };
    this.rpcHold = null;           // while set, main/rpc.js sends this node nothing but the holder's own commands (holdRpc: its release, with .key)
    this.rescueLaunch = "";        // -rescuenode for the next start ONLY (rescueChain, or an unfinished rebuild found at a start): never a saved parameter
    this.cascadeBroken = false;    // this start's boot said its cascade does not fit its chain (log)
    this.megammrBroken = false;    // ...or its MegaMMR
    this.rescueInfo = null;        // the last rebuild from the network (-rescuenode): { active, host, stage, backup, result, error, connected, proofs }
    this.rescueRun = null;         // its wait, while one runs (rescueWait)
    this.rescueTimes = RESCUE_TIMES;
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

    // Additional raw args, appended verbatim (quote-aware split).
    // -rescuenode: the app's own, for the one start that rebuilds the chain (0.18.385: never from Startup Params, never from a -conf file)
    if (this.rescueLaunch) args.push("-rescuenode", this.rescueLaunch);
    for (const tok of tokenizeArgs(cfg.extraArgs)) if (!require("../renderer/params.js").mdsArg(tok)) args.push(tok);   // never MDS (0.18.221)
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
    const heap = parseInt(cfg.heapMb, 10) > 0 ? parseInt(cfg.heapMb, 10) : (megammr ? 3072 : 1536);
    const q = (v) => '"' + String(v).replace(/(["\\])/g, "\\$1") + '"';
    const flags = ["-basefolder", q(dataDir)];
    for (const [k, v] of Object.entries(params)) {
      if (PARLONS_REFUSED.has(k) || k === "megammr") continue;   // megammr goes through its own -D below
      if (v === true) flags.push("-" + k);
      else if (v === false || v === "" || v == null) continue;
      else flags.push("-" + k, q(v));
    }
    if (this.rescueLaunch) flags.push("-rescuenode", q(this.rescueLaunch));   // the app's own, for one start (see buildArgs)
    for (const tok of tokenizeArgs(cfg.extraArgs)) {
      const key = tok.replace(/^-+/, "").toLowerCase();
      if (tok.startsWith("-") && PARLONS_REFUSED.has(key)) continue;
      if (require("../renderer/params.js").mdsArg(tok)) continue;   // never MDS (0.18.221)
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
      ...JVM_LOCALE,   // as the minima kind (0.18.248)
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
   * A node this app started earlier and never stopped (the app crashed, was force-quit, or its stop
   * threw) keeps the port and the H2 databases, and the next start died with "already in use" /
   * "Database may be already in use" — seen live 2026-09-07 with a java left behind since the day
   * before. Before spawning: find such a node — by our pidfile, and by whoever LISTENS on our
   * port — and if its command line says it is a minima/parlons node on our port or data folder,
   * stop it (RPC quit, SIGTERM, SIGKILL; bounded) and wait for the port. A port held by anything
   * else is reported, never fought. Returns "" (go ahead) or the reason not to start.
   */
  async reclaimStaleNode() {
    const cfg = config.load();
    const port = cfg.basePort, dataDir = cfg.dataFolder || config.defaultDataFolder();
    const candidates = new Map();   // pid → command
    const isOurs = (cmd) => /(minima|parlons-node)\.jar/.test(cmd)
      && (cmd.includes(dataDir) || cmd.includes("-port " + port) || cmd.includes("-Dparlons.node.port=" + port));
    try {
      const pf = JSON.parse(fs.readFileSync(this.pidfilePath(), "utf8"));
      // A pid from an earlier launch is only "our node" while that pid still runs OUR jar. Pids are reused: on
      // 17 Nov 2026 DexiconPro's pidfile pid had become a macOS XPC service, this code reported "port in use by
      // ThemeWidgetControlViewService" and the node was never started - silently, without a log line.
      if (pf && pf.pid && alive(pf.pid) && isOurs(commandOf(pf.pid))) candidates.set(pf.pid, commandOf(pf.pid));
      else try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
    } catch (e) { /* no pidfile */ }
    for (const pid of listeners(port)) if (!candidates.has(pid)) candidates.set(pid, commandOf(pid));
    if (candidates.has(process.pid)) candidates.delete(process.pid);
    for (const [pid, cmd] of candidates) {
      if (!isOurs(cmd)) {
        this.portOwner = { pid, command: cmd || "(unknown)" };
        const why = "port " + port + " is in use by " + (cmd ? cutAtWord(cmd, 120) : "another program") + " (pid " + pid + ") — choose another base port in Settings, or stop that program";
        this.log("[app] node NOT started: " + why);
        return why;
      }
      this.log("[app] a node from an earlier launch is still running (pid " + pid + ") — stopping it before starting");
      try { await Promise.race([rpcCall(this.rpcPort(), config.rpcSecret(), "quit"), sleep(8000)]); } catch (e) {}
      for (let i = 0; i < 16 && alive(pid); i++) await sleep(500);
      if (alive(pid)) { killPid(pid, "SIGTERM"); for (let i = 0; i < 10 && alive(pid); i++) await sleep(500); }
      if (alive(pid)) { killPid(pid, "SIGKILL"); for (let i = 0; i < 6 && alive(pid); i++) await sleep(500); }
      if (alive(pid)) return "could not stop the node left running by an earlier launch (pid " + pid + ")";
      this.log("[app] reclaimed a node left running by an earlier launch (pid " + pid + ")");
    }
    for (let i = 0; i < 10 && listeners(port).length; i++) await sleep(500);   // the kernel releases the socket
    try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
    this.portOwner = null;
    return "";
  }

  /** Last resort on the way out of the process: no waiting, no RPC — the node must not outlive us. */
  killNow() {
    const p = this.proc;
    if (p) { try { p.kill("SIGKILL"); } catch (e) {} this.proc = null; }
    try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
  }

  /** o: { owner: copyFirst's hold (no other start while it owns the node), argv: { java, args } to start exactly as before (review N9) } */
  /** A rebuild from the network is under way (rescueChain, an unfinished one carried on, its wait and its restart): it alone starts and stops the node. */
  rescueActive() { return !!(this.rescueInfo && this.rescueInfo.active); }
  /** o: { owner: copyFirst's hold (no other start while it owns the node), argv: { java, args } to start exactly as before (review N9),
   *  rescue: the rebuild's own start (review L1: no other while one is under way) } */
  async start(o) {
    if (this.copyOwner && !(o && o.owner === this.copyOwner)) throw Object.assign(new Error(HOLD_COPY), { notSent: true, held: true });
    if (this.rescueActive() && !(o && o.rescue)) throw Object.assign(new Error(HOLD_RESCUE), { notSent: true, held: true });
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
    this.cascadeBroken = false; this.megammrBroken = false; this.polled = false;
    this.parlons = { ready: false, error: "", version: "", cape: false };
    this.setState("starting");
    const blocked = await this.reclaimStaleNode();
    if (blocked) { this.lastError = blocked; this.setState("error"); return; }
    // Is this start a rebuild from the network (-rescuenode)? The app's own (rescueChain), or one an earlier launch did not finish (the
    // app or the computer stopped in the middle): its record (config rescueEpisode) is found here, and it is carried on with the copy
    // that rebuild already made (rescueBackup). Nothing else can set -rescuenode (0.18.385, review R1: not Startup Params, not -conf).
    // A rebuild that ended but whose record could not be cleared (endEpisode) is never carried on (review C4): its record is cleared now,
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
    const ep = o && o.argv ? null : config.load().rescueEpisode, unfinished = ep && typeof ep === "object" && !require("../renderer/params.js").rescueProblem(ep.host) ? String(ep.host || "") : "";
    const rescueHost = o && o.argv ? "" : this.rescueLaunch || unfinished;
    this.rescueLaunch = rescueHost;   // read by buildArgs; cleared once this start has spawned (or refused)
    this.rescueSeen = false; this.rescueResult = null; this.rescueBooted = false; this.rescueHostAtStart = rescueHost; this.bootOpenAt = 0;
    try { await this.startChecked(rescueHost, o && o.argv); } finally { this.rescueLaunch = ""; }
  }
  async startChecked(rescueHost, as) {
    const args = as ? as.args.slice() : this.buildArgs();   // as: exactly the start before, never this start's saved settings (review N9)
    const argvWhy = startArgvProblem(args, rescueHost);
    if (argvWhy) {
      this.lastError = argvWhy; this.log("[app] node NOT started: " + argvWhy);
      if (rescueHost && this.rescueInfo && this.rescueInfo.active) this.rescueEnd({ result: "failed", error: argvWhy });
      this.setState("error"); return;
    }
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
    // review L3: a start without MegaMMR deletes the megammr.mmr a MegaMMR node left: the data folder is copied aside first, or no start
    const mmr = !rescueHost && !megammrOn(args) ? this.megammrFile() : "";
    if (mmr) {
      const src = this.dataDir().replace(/[\\/]+$/, ""), dst = src + "-before-megammr-off-" + new Date(this.now()).toISOString().replace(/[:.]/g, "-");
      try { await this.copyFolder(src, dst, MEGAMMR_COPY_FAILED, MEGAMMR_NO_SPACE); }
      catch (e) { this.lastError = e.message; this.log("[app] node NOT started: " + e.message); this.setState("error"); return; }
    }
    this.keetsAtStart = config.load().params.keets === true && require("./keets-mode").enabledInArgs(args);
    // Redact EVERY secret, not just the RPC password. effectiveParams() resolves the Keychain markers back to
    // their real values before they become argv, so a -mysql DSN (password and all) was going into the Logs
    // view; truncating each arg at 57 chars only clipped the tail, it still showed the head of the credential.
    this.secret = config.rpcSecret();   // kept for log(): the node prints its own start parameters, and no line may carry this
    this.log("[app] starting node: java " + redactArgs(args, this.secret));
    // A start that may rebuild is held from BEFORE the process exists (0.18.385, review R5): no caller reaches it at any point of its boot,
    // whenever its rebuild begins. Only `quit` passes: its boot is read from its port and its log, never asked (startHealth, review N8).
    if (rescueHost) this.adoptHold(this.copyOwner, HOLD_RESCUE);   // a running node's rebuild carries its hold on, from before its stop (main.js rebuildChain)
    let p;
    const java = as ? as.java : this.javaPath();
    try {
      p = this.spawnFn(java, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv(process.env) });
      this.lastSpawn = { java, args: args.slice() };
    } catch (e) {
      this.releaseProcessHold();
      this.lastError = "could not launch java: " + e.message;
      this.setState("error");
      return;
    }
    this.proc = p;
    this.startedTs = Date.now();
    const cfg = config.load();
    try {
      fs.writeFileSync(this.pidfilePath(), JSON.stringify({ pid: p.pid, port: cfg.basePort, jar: this.jarPath(),
        dataDir: cfg.dataFolder || config.defaultDataFolder(), startedAt: this.startedTs }));
    } catch (e) {}
    if (cfg.contribute) portmap.start(cfg.basePort);   // fire-and-forget; portmap self-retries (the relay shares this port)
    // The unfinished last line of each stream belongs to THIS process (0.18.200): a closure per start, so a late chunk of
    // an old node can never join a new node's first line. UTF-8 decoding across chunks: a character split between two
    // chunks is not turned into replacement characters.
    const carry = { out: "", err: "" };
    p.stdout.setEncoding("utf8"); p.stderr.setEncoding("utf8");
    p.stdout.on("data", d => this.nodeSaid("out", d, carry));
    p.stderr.on("data", d => this.nodeSaid("err", d, carry));
    p.on("error", e => { this.lastError = e.message; this.setState("error"); this.proc = null; });
    // The last unended line is logged on "close" (0.18.166 review): "exit" can come before the streams have handed over their
    // last chunk, which would then be lost or logged after the reset of the next start.
    p.on("close", () => this.flushCarry(carry));   // what came after "exit"
    p.on("exit", (code, sig) => {
      this.flushCarry(carry);   // the node's last words first, then the exit line (0.18.200)
      this.log("[app] node exited code=" + code + " sig=" + sig);
      this.proc = null;
      this.releaseProcessHold();   // the process that was being rebuilt or stopped is gone (copyFirst's own hold goes on: it starts the node again)
      try { fs.unlinkSync(this.pidfilePath()); } catch (e) {}
      this.stopHealth();
      // a rebuild at boot halts the node when it has finished, by design: rescueWait carries on from here
      if (this.rescueSeen) { this.lastError = null; this.setState("stopped"); portmap.stop().catch(e => {}); }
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

  /** Graceful stop: RPC quit (clean db close) → SIGTERM fallback. Resolves when the process is gone. */
  /** o.noSignal (main.js copyFirst, review N4): `quit` only, and its exit waited for up to copyStopMs; nothing is ever signalled. */
  /** o.owner: copyFirst's hold; o.rescue: the rebuild's own stop; o.appQuit: the app is going (review L1: no other stop while either owns the node). */
  async stop(o) {
    if (!(o && o.appQuit) && ((this.copyOwner && !(o && o.owner === this.copyOwner)) || (this.rescueActive() && !(o && o.rescue))))
      throw Object.assign(new Error(this.copyOwner ? HOLD_COPY : HOLD_RESCUE), { notSent: true, held: true });
    await portmap.stop();                               // bounded (<~3s); re-mapped on the next start()
    if (!this.proc) { this.setState("stopped"); return; }
    this.setState("stopping");
    this.stopHealth();
    const gentle = !!(o && o.noSignal);
    // Bounded, always. The interval used to clear ONLY when this.proc went null, so if neither signal reaped
    // the child (an unkillable/zombie process, or kill() throwing EPERM) this promise never settled — and
    // before-quit awaits it after preventDefault(), so the app hung on quit with no window to close.
    const gone = new Promise(res => {
      const t = gentle ? null : setTimeout(() => { try { this.proc && this.proc.kill("SIGTERM"); } catch (e) {} }, 12_000);
      const t2 = gentle ? null : setTimeout(() => { try { this.proc && this.proc.kill("SIGKILL"); } catch (e) {} }, 25_000);
      const deadline = setTimeout(() => { finish(); }, gentle ? this.copyStopMs : 35_000);
      const iv = setInterval(() => { if (!this.proc) finish(); }, 300);
      const finish = () => { clearTimeout(t); clearTimeout(t2); clearTimeout(deadline); clearInterval(iv); res(); };
    });
    try { await this.rpc("quit", { throughHold: this.rpcHold ? this.rpcHold.key : undefined }); } catch (e) { /* fall through to signals */ }
    await gone;
  }

  async restart() { await this.stop(); await this.start(); }
  now() { return (this.sys.now || Date.now)(); }

  /**
   * Nothing but the holder's own commands (opts.throughHold: hold.key) reaches this node until that hold is released (main/rpc.js
   * holdNode). → the new hold, or null when one is already there: then it stays its owner's (0.18.385, review R6), and only that owner's
   * failure, this process's exit or a new start (releaseRpc()) ends it.
   */
  holdRpc(why) { if (this.rpcHold) return null; this.rpcHold = holdNode(this.rpcPort(), why); return this.rpcHold; }
  /** Release the hold `mine` (only if it is still the one in place), or with no argument whatever holds this node (its process is gone). */
  releaseRpc(mine) { const r = this.rpcHold; if (!r || (mine && mine !== r)) return; this.rpcHold = null; r(); }
  /** A process ended or a new one begins: its holds are over, but not copyFirst's (it stops, copies and starts the node under one hold). */
  releaseProcessHold() { if (this.copyOwner && this.rpcHold === this.copyOwner) return; this.releaseRpc(); }
  /** opts with copyFirst's hold key while it owns the node and the caller gave none: the app's own calls, never another module's. */
  ownOpts(opts) { return this.copyOwner && this.copyOwner.forward && !(opts && opts.throughHold) ? Object.assign({}, opts, { throughHold: this.copyOwner.key }) : opts; }
  /** main.js copyFirst takes the node, before its stop (review N2): nothing else reaches it, starts it, stops it (main.js mayStop) or rebuilds
   *  it until the command it was copied for has taken this hold over (adoptHold), or endCopy. Another holder: refused with its reason. */
  async beginCopy() {
    if (this.copyOwner || this.rescueRun) throw Object.assign(new Error(this.rpcHold ? this.rpcHold.key.why : HOLD_COPY), { notSent: true, held: true });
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
   * A command that stops the node or rewrites its chain (main/stopguard.js stopsNode: quit, megammrsync / archive / mysql / reset,
   * megammr import, restore, vault resetkeys), from the Terminal, Settings' Resync or a restore. From the command until this process
   * exits or the node is started again, nothing else reaches it (main/rpc.js holdNode): the pollers that reopened its databases while
   * it saved (7 Dec 2026). Held on only when the node says it shut down or must be restarted (STOP_REPLY); a refusal, or an answer that
   * ran nothing (core compares the action exactly: action:RESYNC), lets go at once. No answer from a live node keeps the hold.
   * 0.18.385 (review R5, R6): every command already at the node is answered before this one is sent (hold.drained), and a second such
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
   * The node's data folder, copied whole beside itself (<folder>-before-rescue-<time>) before a rebuild: wallet, keys and chain as they
   * were, ONCE per rebuild (0.18.385, review R4). The rebuild's record (config rescueEpisode: host, stamp, backup) is written before the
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
   * vault resetkeys: main.js mcd:cmd, review C3): <folder>-before-resync-<time>, with the node stopped. → the copy's full path ("" when
   * the folder does not exist). Throws RESYNC_NO_SPACE or RESYNC_COPY_FAILED, and nothing is run then.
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
      await fs.promises.rm(tmp, { recursive: true, force: true });   // this rebuild's own copy, cut short by the app or the computer stopping
      plan = await copyPlan(src);
    } catch (e) { throw new Error(failed.replace("{error}", (e && e.message) || String(e))); }
    // room for a whole copy first (an APFS clone takes less, but that is not known beforehand): the folder plus 10% and 512 MB
    const need = Math.ceil(plan.bytes * 1.1) + 512 * 1024 * 1024, free = this.sys.freeBytes(path.dirname(src));
    if (free < need) throw new Error(noSpace.replace("{need}", sizeText(need)).replace("{free}", sizeText(free)));
    if (beforeCopy) beforeCopy();
    this.log("[app] copying the node's data folder aside before the rebuild: " + src + " to " + dst);
    try {
      // COPYFILE_FICLONE: a copy-on-write clone where the disk can make one (APFS), an ordinary copy where it cannot. dereference: what a
      // link points to is copied, never the link (copyPlan has checked that every one points inside the folder, with no loop)
      await fs.promises.cp(plan.root, tmp, { recursive: true, dereference: true, errorOnExist: true, force: false, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
      await fs.promises.rename(tmp, dst);
    } catch (e) {
      throw new Error(failed.replace("{error}", ((e && e.message) || String(e)) + (fs.existsSync(tmp) ? "; the incomplete copy is left at " + tmp : "")));
    }
    this.log("[app] the node's data folder was copied whole to " + dst + " (wallet, keys and chain as they were before the rebuild)");
  }

  /**
   * REBUILD THE CHAIN FROM THE NETWORK, with the node off (the Node tab's one button, Settings' Resync, and Rescue node in the node
   * settings; main.js rebuildChain stops a running node first). The node's own boot rescue (-rescuenode, RESCUE_LINE) does the rebuild;
   * the app does everything around it:
   *  1. start() with -rescuenode `host` (config megammrHost by default) for this one start (rescueLaunch: never saved as a parameter);
   *     the data folder is copied aside first (rescueBackup), the node is held from before it exists, cannot load its chain, rebuilds
   *     it from that node and halts;
   *  2. rescueWait: the node's own answer read from its log; on success the node is started again, normally.
   * A node that boots normally needed no rebuild: it is started again without -rescuenode, { result: "notneeded" }. A failure says why
   * in words and leaves every way to try again. → this.rescueInfo, settled.
   */
  async rescueChain(host, owned) {
    host = String(host || config.load().megammrHost || PARLONS_DEFAULT_ROOTNODE).trim();
    if (!host || require("../renderer/params.js").rescueProblem(host)) throw new Error("The rescue node must be host:port (a name or IP address, a colon, a port number). Nothing was saved.");
    if (this.rescueRun) return this.rescueRun.then(() => this.rescueInfo);
    if (this.copyOwner && owned !== this.copyOwner) throw Object.assign(new Error(HOLD_COPY), { notSent: true, held: true });   // copyFirst owns the node (review N2); owned: the rebuild of a running node, held since before its stop (main.js rebuildChain)
    if (this.proc || this.starting) throw new Error(RESCUE_BUSY.replace("{state}", this.state));
    this.rescueLaunch = host;
    this.rescueInfo = { active: true, host, stage: "backup", backup: "", result: "", error: "", connected: false, proofs: null };
    this.log("[app] rebuilding the chain from the network: -rescuenode " + host + " for this start");
    try { await this.start(owned ? { owner: owned, rescue: true } : { rescue: true }); }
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
      // review C4: never carried on as a rebuild. The next start clears it, or is refused with this reason (startInner)
      this.episodeStuck = { host: String((ep && ep.host) || ""), error: (e && e.message) || String(e) };
      try { fs.writeFileSync(this.endedMarkPath(), ""); } catch (e2) { /* kept in memory for this launch */ }
      this.log("[app] the record of the rebuild from " + this.episodeStuck.host + " could not be cleared (" + this.episodeStuck.error + "): the next start clears it first, or the node is not started");
    }
  }
  /** The marker of a rebuild that has ended but whose record could not be cleared (endEpisode, review C4). */
  endedMarkPath() { return path.join(app.getPath("userData"), "rescue-episode-ended"); }
  clearEndedMark() { try { fs.unlinkSync(this.endedMarkPath()); } catch (e) { /* none */ } }
  /** A rebuild ends: its words, its record cleared (the next start is a normal boot). */
  rescueEnd(o) {
    const r = this.rescueInfo; if (!r) return;
    Object.assign(r, o, { active: false });
    this.endEpisode();
    if (r.result === "failed") this.log("[app] rebuild from the network NOT completed: " + r.error);
    this.emit("status", this.snapshot());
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
        await this.stop({ rescue: true }); await this.start({ rescue: true });   // its own restart: no other stops or starts it meanwhile (review L1)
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
      r.stage = "restarting"; this.emit("status", this.snapshot());
      await this.start({ rescue: true });
      await this.until(() => this.state === "running" || (!this.proc && !this.starting), T.upMs);
      if (this.state === "running") return this.rescueEnd({ result: "complete", error: "" });
      return this.rescueEnd({ result: "failed", error: RESCUE_NO_RESTART.replace("{why}", this.lastError || (this.proc ? "it has not come up yet" : "node exited")) });
    } catch (e) { return this.rescueEnd({ result: "failed", error: (e && e.message) || String(e) }); }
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
        const j = await rpcCall(this.rpcPort(), config.rpcSecret(), "status", undefined, this.ownOpts());   // copyFirst's boot passes its own hold
        if (stale()) return;
        this.polled = true;   // the node answers: its boot is over, and with it the time in which its boot lines are believed
        const r = (j && j.response) || {};
        const prev = this.health || {};
        this.health = {
          version: r.version || "",
          block: (r.chain && r.chain.block) || 0,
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
            const n = await rpcCall(this.rpcPort(), config.rpcSecret(), "network", undefined, this.ownOpts());
            if (stale()) return;
            const nr = (n && n.response) || {};
            const p2p = (nr.details && nr.details.p2p) || {};
            const conns = Array.isArray(nr.connections) ? nr.connections : [];
            // Count only INCOMING connections from OTHER hosts. Once the node knows its own public address
            // it feeds it to the peers-checker like any other peer, and with -allowallip it isn't filtered
            // out — so the node dials itself, hairpins back through the router, and that shows up as an
            // inbound peer. Counting it would let us claim "reachable" on the strength of talking to
            // ourselves. Verified live: nio_inbound 3 was really 2 external + 1 self.
            const selfIp = String(p2p.address || "").split(":")[0];
            const inbound = conns.filter(c => c && c.incoming);
            this.health.incoming = conns.length
              ? (selfIp ? inbound.filter(c => String(c.host || "") !== selfIp).length : inbound.length)
              : (typeof p2p.nio_inbound === "number" ? p2p.nio_inbound : 0);
            this.health.acceptingInLinks = typeof p2p.isAcceptingInLinks === "boolean" ? p2p.isAcceptingInLinks : null;
            this.health.p2pAddress = p2p.address || "";
          } catch (e) { /* keep the carried values */ }
        }
        if (stale()) return;
        if (this.state !== "running") this.setState("running");
        else this.emit("status", this.snapshot());
      } catch (e) { /* still booting or busy — keep the current state */ }
    };
    poll();
    this.healthTimer = setInterval(poll, this.healthEveryMs);
  }
  /** The node's MegaMMR file (<data>/<version>/databases/megammr.mmr), or "". */
  megammrFile() {
    const d = this.dataDir();
    let vers = []; try { vers = fs.readdirSync(d); } catch (e) { return ""; }
    for (const v of vers) { const f = path.join(d, v, "databases", "megammr.mmr"); try { if (fs.statSync(f).isFile()) return f; } catch (e) {} }
    return "";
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
             jar: this.jarPath(), rpcPort: this.rpcPort(), kind, cascadeBroken: !!this.cascadeBroken, megammrBroken: !!this.megammrBroken,
             restartRequired: this.restartRequired && this.proc ? RESTART_REQUIRED : "",   // review C9: said on the Node tab until it is restarted
             // the one button for a chain that does not load (and for a rebuild that failed): offered whatever the node's state, unless one runs
             rebuildOffered: (!!this.cascadeBroken || !!this.megammrBroken || (!!this.rescueInfo && this.rescueInfo.result === "failed")) && !(this.rescueInfo && this.rescueInfo.active),
             rescue: this.rescueInfo ? { active: !!this.rescueInfo.active, host: this.rescueInfo.host, stage: this.rescueInfo.stage, backup: this.rescueInfo.backup || "", result: this.rescueInfo.result || "", error: this.rescueInfo.error || "", connected: !!this.rescueInfo.connected, proofs: this.rescueInfo.proofs == null ? null : this.rescueInfo.proofs } : null,
             parlons: Object.assign({ panelPort: this.panelPort(), capePort: this.capePort() }, this.parlons),
             contribute: !!config.load().contribute, portmap: portmap.status(),

             startedTs: this.proc ? this.startedTs : 0,
             uptimeMs: this.proc && this.startedTs ? Date.now() - this.startedTs : 0 };
  }
  /**
   * The node's chain at boot, from MinimaLogger's own lines: a cascade or MegaMMR that does not load (BROKEN_LINE, believed only from
   * the boot: its exit's words are fatalHint), and a rebuild from the network (-rescuenode): at boot, or later when it meets a heavier
   * chain (core NIOMessage). From the RESCUE line until this process exits nothing else is sent to it (main/rpc.js holdNode), and its
   * progress and its own answer are read for the words. Believed from the boot, or naming the very -rescuenode this process was started
   * with (a peer's line cannot rebuild anything: at worst the app sends this process nothing more until it exits).
   */
  watchChainLine(l) {
    if (!this.polled && this.proc && BROKEN_LINE.test(l)) {
      const mega = /MEGAMMR/.test(l);
      if (mega) this.megammrBroken = true; else this.cascadeBroken = true;
      this.fatalHint = mega ? MEGAMMR_BROKEN_HINT : CASCADE_BROKEN_HINT;
      this.emit("status", this.snapshot());
      return;
    }
    const rescueAt = !this.rescueSeen && this.proc ? RESCUE_LINE.exec(l) : null;
    if (rescueAt && (!this.polled || rescueAt[1] === this.rescueHostAtStart)) {
      this.rescueSeen = true; this.holdRpc(HOLD_RESCUE);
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
  }
  /** The Parlons Node narrates its account in its log; that is the honest readiness signal. */
  watchParlonsLine(l) {
    if (!l.startsWith("[parlons-node]")) return;
    let changed = false;
    const m = l.match(/Parlons Node (\d+\.\d+\.\d+)/);
    if (m && !this.parlons.version) { this.parlons.version = m[1]; changed = true; }
    if (l.includes("account up:")) { this.parlons.ready = true; this.parlons.error = ""; changed = true; }
    if (l.includes("Maxima cape up on port")) { this.parlons.cape = true; changed = true; }
    if (l.includes("account layer FAILED") || l.includes("Maxima cape FAILED")) {
      this.parlons.error = cutAtWord(l.replace(/^\[parlons-node\]\s*/, ""), 300); changed = true;
    }
    if (l.includes("REFUSING to start")) { this.parlons.error = cutAtWord(l.replace(/^\[parlons-node\]\s*/, ""), 300); changed = true; }
    if (changed) this.emit("status", this.snapshot());
  }
  /**
   * The node's own output, one stream's chunk (0.18.160, from the dev branch). A pipe hands over chunks, not lines: a
   * line split across two chunks was logged as two lines, so a secret split there passed the scrub in two halves. Only
   * whole lines go to log(); the unfinished last one waits for the next chunk (a line over LINE_MAX is cut there).
   */
  nodeSaid(stream, chunk, carry = this.carry) {
    const parts = (carry[stream] + String(chunk)).split("\n");
    let rest = parts.pop();
    if (rest.length > LINE_MAX) { parts.push(rest); rest = ""; }
    carry[stream] = rest;
    if (parts.length) this.log(parts.join("\n"));
  }
  /** Log what is left of each stream: a last line the node never ended. */
  flushCarry(carry = this.carry) { for (const k of ["out", "err"]) { const rest = carry[k]; carry[k] = ""; if (rest) this.log(rest); } }
  log(line) {
    for (let l of String(line).split("\n")) {
      if (!l.trim()) continue;
      try { this.watchParlonsLine(l); } catch (e) {}
      try { this.watchChainLine(l); } catch (e) {}
      // The two boot-time deaths a person cannot read out of a stack trace: another node still holds
      // the H2 databases, or the port. Say so in the Node tab, in words, with the way out.
      if (/Database may be already in use|locked by another process|Address already in use|BindException/i.test(l)) {
        this.fatalHint = /Address already in use|BindException/i.test(l)
          ? "another node is still listening on port " + config.load().basePort + " — Restart node stops it and starts again"
          : "another node still holds this data folder's databases — Restart node stops it and starts again";
      }
      // Redact a seed phrase / private key if the node ever echoes one into an error line (the Web Wallet derives
      // & signs over loopback via `keys genkey phrase:"…"` / `sendfrom … privatekey:0x…`), so they can NEVER end
      // up in the Logs view; and the RPC secret, which the node prints with its start parameters; and the
      // bidirectional controls (main/nodelog.js scrub). Before the 400-character cut, so no part of one is left.
      l = scrub(l, this.secret);
      this.logs.push(cutAtWord(l, 400));   // never through a word (0.18.385, review C8): an address, a hash or a path stays whole
      // The same redacted line, on disk and untruncated (main/nodelog.js): the RAM ring holds ~800 lines,
      // and the one line that explained a lost swap had rolled out of it long before anyone looked.
      this.diskLog().append(l);
    }
    if (this.logs.length > LOG_MAX_LINES) this.logs.splice(0, this.logs.length - LOG_MAX_LINES);
    this.emit("log");
  }
}

module.exports = new NodeManager();
Object.assign(module.exports, { HOLD_COPY, COPY_NOT_STOPPED, EPISODE_STUCK, MEGAMMR_COPY_FAILED, MEGAMMR_NO_SPACE, startArgvProblem, childEnv, RESTART_REQUIRED, RESYNC_COPY_FAILED, RESYNC_NO_SPACE, CASCADE_BROKEN_HINT, MEGAMMR_BROKEN_HINT, HOLD_STOPPING, HOLD_RESCUE, RESCUE_SILENT, RESCUE_NOT_BEGUN, RESCUE_NO_RESTART, RESCUE_SLOW, RESCUE_COPY_FAILED, RESCUE_NO_SPACE, RESCUE_BUSY, RESCUE_TIMES });
