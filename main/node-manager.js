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
const HOLD_STOPPING = "The node is running a command that stops it or rewrites its chain (a resync, a restore, an import): nothing else is sent to it until it has stopped or started again.";
const HOLD_RESCUE = "The node is rebuilding its chain from the network: nothing is sent to it until it has finished and started again.";
const RESCUE_SILENT = "The node stopped without saying how the rebuild went. Nothing else was changed: look at the Logs, then press Rebuild chain from the network again.";
const RESCUE_NOT_BEGUN = "The node stopped before the rebuild began: {why}";
const RESCUE_NO_RESTART = "The chain was rebuilt, but the node did not start again: {why}";
const RESCUE_SLOW = "The node is still rebuilding after {min} minutes. The app has stopped waiting for it, but has not stopped it: watch the Logs.";
const RESCUE_COPY_FAILED = "The node's data folder could not be copied aside before the rebuild ({error}), so the node was not started and nothing was changed.";
const RESCUE_NO_SPACE = "There is not enough free disk space to copy the node's data folder aside before the rebuild: the copy needs {need} (the folder and a margin), and {free} is free. Nothing was copied, the node was not started and nothing was changed. Free some disk space, then press Rebuild chain from the network again.";
const RESCUE_BUSY = "The node is not off (it is {state}): the chain is rebuilt from the network this way only while the node is stopped. Use Resync in Settings while it runs.";
const RESCUE_TIMES = Object.freeze({ rebuildMs: 120 * 60_000, upMs: 30 * 60_000, pollMs: 500 });
const STOP_REPLY = /restart|shutting down|shut down|shutdown complete/i;   // a stopping command's answer that it did stop the node (runStopping)
/** Bytes in a folder, every file under it (links not followed). */
async function dirBytes(dir) {
  let n = 0;
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += await dirBytes(p); else if (e.isFile()) n += (await fs.promises.lstat(p)).size;
  }
  return n;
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
    out.push(a.length > 60 ? a.slice(0, 57) + "…" : a);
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
    this.rpc = (cmd, opts) => rpcCall(this.rpcPort(), config.rpcSecret(), cmd, undefined, opts);   // this node's RPC (the tests put a stand-in here)
    this.spawnFn = spawn;          // the tests put a stand-in node here
    this.sys = { sleep, now: Date.now, freeBytes: (dir) => { const st = fs.statfsSync(dir); return st.bavail * st.bsize; } };
    this.rpcRelease = null;        // while set, main/rpc.js sends this node nothing but the holder's own commands (holdRpc)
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
        const why = "port " + port + " is in use by " + (cmd ? cmd.slice(0, 120) : "another program") + " (pid " + pid + ") — choose another base port in Settings, or stop that program";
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

  async start() {
    if (this.proc || this.starting) return;
    this.starting = true;
    try { await this.startInner(); } finally { this.starting = false; }
  }

  async startInner() {
    this.releaseRpc();   // a new process: whatever held the old one's port is over
    this.lastError = null;
    this.fatalHint = "";
    this.cascadeBroken = false; this.megammrBroken = false; this.polled = false;
    this.parlons = { ready: false, error: "", version: "", cape: false };
    this.setState("starting");
    const blocked = await this.reclaimStaleNode();
    if (blocked) { this.lastError = blocked; this.setState("error"); return; }
    // A start with -rescuenode set may rebuild the chain at boot, before anything here could ask (core MinimaDB.loadAllDB): the data
    // folder is copied aside FIRST, whole. Not copied, not started. -rescuenode is one-shot (rescueEnd clears it whatever the outcome).
    const rescueHost = (() => { try { return String(config.effectiveParams().rescuenode || ""); } catch (e) { return ""; } })();
    this.rescueSeen = false; this.rescueResult = null; this.rescueHostAtStart = rescueHost;
    if (rescueHost) {
      const r = this.rescueInfo && this.rescueInfo.active ? this.rescueInfo : (this.rescueInfo = { active: true, host: rescueHost });
      Object.assign(r, { host: rescueHost, stage: "backup", backup: "", result: "", error: "", connected: false, proofs: null }); this.emit("status", this.snapshot());
      try { r.backup = await this.copyAside(); }
      catch (e) {
        // not copied, not started; -rescuenode cleared (rescueEnd), so a plain Start boots normally even on a full disk
        this.lastError = e.message; this.log("[app] node NOT started: " + e.message); this.rescueEnd({ result: "failed", error: e.message }); this.setState("error"); return;
      }
      r.stage = "starting";
    }
    const args = this.buildArgs();
    this.keetsAtStart = config.load().params.keets === true && require("./keets-mode").enabledInArgs(args);
    // Redact EVERY secret, not just the RPC password. effectiveParams() resolves the Keychain markers back to
    // their real values before they become argv, so a -mysql DSN (password and all) was going into the Logs
    // view; truncating each arg at 57 chars only clipped the tail, it still showed the head of the credential.
    this.secret = config.rpcSecret();   // kept for log(): the node prints its own start parameters, and no line may carry this
    this.log("[app] starting node: java " + redactArgs(args, this.secret));
    let p;
    try {
      p = this.spawnFn(this.javaPath(), args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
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
      this.releaseRpc();   // the process that was being rebuilt or stopped is gone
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
  async stop() {
    await portmap.stop();                               // bounded (<~3s); re-mapped on the next start()
    if (!this.proc) { this.setState("stopped"); return; }
    this.setState("stopping");
    this.stopHealth();
    // Bounded, always. The interval used to clear ONLY when this.proc went null, so if neither signal reaped
    // the child (an unkillable/zombie process, or kill() throwing EPERM) this promise never settled — and
    // before-quit awaits it after preventDefault(), so the app hung on quit with no window to close.
    const gone = new Promise(res => {
      const t = setTimeout(() => { try { this.proc && this.proc.kill("SIGTERM"); } catch (e) {} }, 12_000);
      const t2 = setTimeout(() => { try { this.proc && this.proc.kill("SIGKILL"); } catch (e) {} }, 25_000);
      const deadline = setTimeout(() => { finish(); }, 35_000);
      const iv = setInterval(() => { if (!this.proc) finish(); }, 300);
      const finish = () => { clearTimeout(t); clearTimeout(t2); clearTimeout(deadline); clearInterval(iv); res(); };
    });
    try { await this.rpc("quit", { throughHold: true }); } catch (e) { /* fall through to signals */ }
    await gone;
  }

  async restart() { await this.stop(); await this.start(); }
  now() { return (this.sys.now || Date.now)(); }

  /** Nothing but the holder's own commands reaches this node until releaseRpc() (main/rpc.js holdNode). Once per process. */
  holdRpc(why) { if (!this.rpcRelease) this.rpcRelease = holdNode(this.rpcPort(), why); }
  releaseRpc() { const r = this.rpcRelease; this.rpcRelease = null; if (r) r(); }

  /**
   * A command that stops the node or rewrites its chain (main/stopguard.js stopsNode: quit, megammrsync / archive / mysql / reset,
   * megammr import, restore, vault resetkeys), from the Terminal, Settings' Resync or a restore. From the command until this process
   * exits or the node is started again, nothing else reaches it (main/rpc.js holdNode): the pollers that reopened its databases while
   * it saved (7 Dec 2026). Held on only when the node says it shut down or must be restarted (STOP_REPLY); a refusal, or an answer that
   * ran nothing (core compares the action exactly: action:RESYNC), lets go at once. No answer from a live node keeps the hold.
   */
  async runStopping(cmd) {
    this.holdRpc(HOLD_STOPPING);
    let j;
    try { j = await this.rpc(cmd, { throughHold: true }); }
    catch (e) { if (!this.proc) this.releaseRpc(); throw e; }
    if (!(j && j.status === true && STOP_REPLY.test(JSON.stringify(j.response === undefined ? j.message || "" : j.response)))) this.releaseRpc();
    return j;
  }

  /**
   * The node's data folder, copied whole beside itself (<folder>-before-rescue-<time>) before a rebuild: wallet, keys and chain as they
   * were. Room for it is checked first (RESCUE_NO_SPACE). Written under a ".partial" name and renamed only once complete, so a copy that
   * failed half-way never passes for a whole one. Nothing is ever deleted. → the copy's full path ("" when the folder does not exist yet).
   */
  async copyAside() {
    const src = this.dataDir().replace(/[\\/]+$/, "");
    if (!fs.existsSync(src)) return "";
    const dst = src + "-before-rescue-" + new Date(this.now()).toISOString().replace(/[:.]/g, "-"), tmp = dst + ".partial";
    // room for a whole copy first (an APFS clone takes less, but that is not known beforehand): the folder plus 10% and 512 MB
    const need = Math.ceil((await dirBytes(src)) * 1.1) + 512 * 1024 * 1024, free = this.sys.freeBytes(path.dirname(src));
    if (free < need) throw new Error(RESCUE_NO_SPACE.replace("{need}", sizeText(need)).replace("{free}", sizeText(free)));
    this.log("[app] copying the node's data folder aside before the rebuild: " + src + " to " + dst);
    try {
      // COPYFILE_FICLONE: a copy-on-write clone where the disk can make one (APFS), an ordinary copy where it cannot
      await fs.promises.cp(src, tmp, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, mode: fs.constants.COPYFILE_FICLONE });
      await fs.promises.rename(tmp, dst);
    } catch (e) {
      throw new Error(RESCUE_COPY_FAILED.replace("{error}", ((e && e.message) || String(e)) + (fs.existsSync(tmp) ? "; the incomplete copy is left at " + tmp : "")));
    }
    this.log("[app] the node's data folder was copied whole to " + dst + " (wallet, keys and chain as they were before the rebuild)");
    return dst;
  }

  /**
   * REBUILD THE CHAIN FROM THE NETWORK, with the node off (the Node tab's one button, Settings' Resync on a stopped node, and Rescue
   * node in the node settings). The node's own boot rescue (-rescuenode, RESCUE_LINE) does the rebuild; the app does everything around it:
   *  1. -rescuenode is set to the MegaMMR node `host` (config megammrHost by default), merged into the saved params;
   *  2. start(): the data folder is copied aside first (copyAside, in startInner), then the node starts, cannot load its chain, rebuilds
   *     it from that node with every other command held (log, main/rpc.js holdNode) and halts;
   *  3. rescueWait: the node's own answer read from its log; on success the node is started again.
   * A node that boots normally needed no rebuild: { result: "notneeded" }. A failure says why in words and leaves every way to try again.
   * Whatever the outcome -rescuenode is cleared (rescueEnd): the next start is a normal boot. → this.rescueInfo, settled.
   */
  async rescueChain(host) {
    host = String(host || config.load().megammrHost || PARLONS_DEFAULT_ROOTNODE).trim();
    if (!host || require("../renderer/params.js").rescueProblem(host)) throw new Error("The rescue node must be host:port (a name or IP address, a colon, a port number). Nothing was saved.");
    if (this.rescueRun) return this.rescueRun.then(() => this.rescueInfo);
    if (this.proc || this.starting) throw new Error(RESCUE_BUSY.replace("{state}", this.state));
    config.save({ params: { rescuenode: host } });
    this.rescueInfo = { active: true, host, stage: "backup", backup: "", result: "", error: "", connected: false, proofs: null };
    this.log("[app] rebuilding the chain from the network: -rescuenode " + host + " for this start");
    try { await this.start(); }
    finally { if (!this.rescueRun && this.rescueInfo.active) this.rescueEnd({ result: "failed", error: this.lastError || RESCUE_SILENT }); }   // refused before java ran
    if (this.rescueRun) await this.rescueRun;
    return this.rescueInfo;
  }
  /** Until cond() holds (true), or ms have passed (false). */
  async until(cond, ms) {
    const end = this.now() + ms;
    for (;;) { if (cond()) return true; if (this.now() >= end) return false; await this.sys.sleep(this.rescueTimes.pollMs); }
  }
  /** A rebuild ends: its words, -rescuenode cleared (one-shot: set by the app, or left over from before), every hold let go. */
  rescueEnd(o) {
    const r = this.rescueInfo; if (!r) return;
    Object.assign(r, o, { active: false });
    if (!r.cleared) { try { config.save({ params: { rescuenode: "" } }); r.cleared = true; } catch (e) { this.log("[app] -rescuenode could not be cleared: " + e.message); } }
    if (r.result === "failed") this.log("[app] rebuild from the network NOT completed: " + r.error);
    this.emit("status", this.snapshot());
  }
  /** After a start with -rescuenode set: the boot either loads the chain (no rebuild), or rebuilds it and halts; then the second start. */
  async rescueWait() {
    const T = this.rescueTimes, r = this.rescueInfo;
    try {
      // a node that runs and has not begun a rebuild loaded its chain; one that has begun one is waited for until it exits
      if (!await this.until(() => (this.state === "running" && !this.rescueSeen) || (!this.proc && !this.starting), T.rebuildMs)) {
        return this.rescueEnd({ result: "failed", error: RESCUE_SLOW.replace("{min}", String(Math.round(T.rebuildMs / 60000))) });
      }
      if (!this.rescueSeen) {
        if (this.state === "running") { this.log("[app] the node loaded its chain: no rebuild was needed"); return this.rescueEnd({ result: "notneeded" }); }
        return this.rescueEnd({ result: "failed", error: RESCUE_NOT_BEGUN.replace("{why}", this.lastError || "node exited") });
      }
      const res = this.rescueResult;
      if (!res) return this.rescueEnd({ result: "failed", error: RESCUE_SILENT });
      if (res.status !== true) return this.rescueEnd({ result: "failed", error: res.error || RESCUE_SILENT });
      // Rebuilt. -rescuenode is one-shot: cleared before the node starts again
      config.save({ params: { rescuenode: "" } }); r.cleared = true;
      this.log("[app] the node rebuilt its chain from " + r.host + ": -rescuenode is cleared and the node is started again");
      r.stage = "restarting"; this.emit("status", this.snapshot());
      await this.start();
      await this.until(() => this.state === "running" || (!this.proc && !this.starting), T.upMs);
      if (this.state === "running") return this.rescueEnd({ result: "complete", error: "" });
      return this.rescueEnd({ result: "failed", error: RESCUE_NO_RESTART.replace("{why}", this.lastError || (this.proc ? "it has not come up yet" : "node exited")) });
    } catch (e) { return this.rescueEnd({ result: "failed", error: (e && e.message) || String(e) }); }
  }

  // ---- health ----
  startHealth() {
    this.stopHealth();
    const poll = async () => {
      if (!this.proc) return;
      try {
        const j = await rpcCall(this.rpcPort(), config.rpcSecret(), "status");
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
            const n = await rpcCall(this.rpcPort(), config.rpcSecret(), "network");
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
        if (this.state !== "running") this.setState("running");
        else this.emit("status", this.snapshot());
      } catch (e) { /* still booting or busy — keep the current state */ }
    };
    poll();
    this.healthTimer = setInterval(poll, HEALTH_EVERY_MS);
  }
  stopHealth() { if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; } this.health = null; }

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
      this.parlons.error = l.replace(/^\[parlons-node\]\s*/, "").slice(0, 300); changed = true;
    }
    if (l.includes("REFUSING to start")) { this.parlons.error = l.replace(/^\[parlons-node\]\s*/, "").slice(0, 300); changed = true; }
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
      this.logs.push(l.length > 400 ? l.slice(0, 400) + "…" : l);
      // The same redacted line, on disk and untruncated (main/nodelog.js): the RAM ring holds ~800 lines,
      // and the one line that explained a lost swap had rolled out of it long before anyone looked.
      this.diskLog().append(l);
    }
    if (this.logs.length > LOG_MAX_LINES) this.logs.splice(0, this.logs.length - LOG_MAX_LINES);
    this.emit("log");
  }
}

module.exports = new NodeManager();
Object.assign(module.exports, { CASCADE_BROKEN_HINT, MEGAMMR_BROKEN_HINT, HOLD_STOPPING, HOLD_RESCUE, RESCUE_SILENT, RESCUE_NOT_BEGUN, RESCUE_NO_RESTART, RESCUE_SLOW, RESCUE_COPY_FAILED, RESCUE_NO_SPACE, RESCUE_BUSY, RESCUE_TIMES });
