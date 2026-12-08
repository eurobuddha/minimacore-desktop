/*
 * config.js — persisted app configuration + the RPC secret.
 *
 * Config (node startup params, window prefs) lives as JSON in Electron's userData dir. The RPC password is
 * NOT kept in that JSON: it goes in the macOS Keychain (via the `security` CLI) with a 0600 file fallback,
 * and is only ever read by the MAIN process (the renderer never sees it — it talks through the RPC proxy).
 */
const { app, safeStorage } = require("electron");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const PARAMS = require("../renderer/params.js");   // shared minima.jar param manifest (dual CJS/global)
const keymode = require("./keymode");

// The ONE keychain service every secret of this app sits under (the RPC secret, the secret start-up parameters, the
// mail and shop identities, the P2P Chance preimages), each as its own account. It follows the app's flavour, and a
// TEST profile adds its own suffix (main/flavor.js): under another app's name this one would read that app's RPC
// secret and OVERWRITE its mail and shop identities with its own node's.
const flavor = require("./flavor");
const KEYCHAIN_SERVICE = flavor.keychainService;
const KEYCHAIN_ACCOUNT = "minima";

// which manifest flags are secret (stored in the Keychain, never in config.json)
const SECRET_FLAGS = new Set();
for (const g of PARAMS.GROUPS) for (const it of g.items) if (it.type === "secret") SECRET_FLAGS.add(it.flag);
const MANAGED = new Set(PARAMS.MANAGED);

function configPath() { return path.join(app.getPath("userData"), "config.json"); }
/**
 * config.json written whole or not at all (0.20.65, review R7): into a file beside it, flushed, then renamed over it. A full disk or a
 * crash half-way leaves the old file as it was; written in place, a cut file read back as no config at all (the data folder lost).
 */
function writeConfig(obj) {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  const file = configPath(), tmp = file + ".tmp";
  try {
    const fd = fs.openSync(tmp, "w");
    try { fs.writeFileSync(fd, JSON.stringify(obj, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* nothing was left */ } throw e; }
}
function secretFilePath() { return path.join(app.getPath("userData"), "rpc.secret"); }

// --- on-disk secret fallback (only used when the Keychain is unavailable) ---
// Never write secrets as plaintext: encrypt with Electron safeStorage (OS-key backed) when available. Reads accept a
// legacy plaintext file for backward compatibility so existing installs aren't stranded.
function encAvailable() { try { return !!(safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()); } catch (e) { return false; } }
function writeSecretFile(p, value) {
  fs.mkdirSync(app.getPath("userData"), { recursive: true });
  const data = encAvailable() ? safeStorage.encryptString(String(value)) : Buffer.from(String(value), "utf8");
  fs.writeFileSync(p, data, { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch (e) {}   // enforce 0600 even if the file pre-existed looser
}
function readSecretFile(p) {
  let buf; try { buf = fs.readFileSync(p); } catch (e) { return null; }
  if (encAvailable()) { try { const s = safeStorage.decryptString(buf); if (s) return s.trim(); } catch (e) { /* legacy plaintext → fall through */ } }
  const s = buf.toString("utf8").trim(); return s || null;
}

const DEFAULTS = {
  nodeKind: "parlons",       // "parlons" = parlons-node.jar (node + your Parlons account + relay when contributing)
                             // "minima"  = plain minima.jar. New installs get parlons; an existing install keeps
                             //             minima until it opts in (see load()).
  heapMb: 0,                 // -Xmx for the Parlons Node (0 = automatic: 7168 with MegaMMR, else 1536)
  updateFeed: "",            // the one-app store feed the app checks for updates ("" = the eurobuddha.com feed)
  guideStage: "", guidePublicKey: "", guideSource: "spartacus", guideWallet: "", guideFallback: false,
  setupDone: false,          // node wizard completed
  walletDone: false,         // seed onboarding (new/restore) completed
  walletMode: "new",         // "new" (boot+connect) | "restore" (post-boot megammrsync). Seed is NEVER persisted.
  keyMode: "",               // "classic" | "block": the wallet's key mode, recorded ONCE by recordKeyMode() when the
                             // wallet is created or restored ("" = no wallet yet). save() never takes it from a patch
                             // and nothing changes a recorded value. See main/keymode.js.
  dataFolder: "",            // -data (empty → default under userData)
  network: "mainnet",        // mainnet | solo | custom  (a preset that fills the params below)
  customConnect: "",         // host:port for network=custom (folds into params.connect)
  peersUrl: "https://spartacusrex.com/minimapeers.txt",  // default -p2pnodes bootstrap list
  // A NAME, never a bare IP: this was 31.125.188.214, which is the Pi and has been reassigned to other
  // duty. A hardcoded address that moves silently breaks seed RESTORE for every new install, and the
  // user cannot tell a moved host from a broken restore. DNS lets the host move without a release.
  megammrHost: "eurobuddha.com:9001",  // megammrsync host for a seed RESTORE (app concept, not a jar param)
  rescueAuto: true,          // Rescue node (Startup Params, 0.20.64): a chain that does not load at boot is rebuilt from megammrHost by
                             // itself (main.js brokenExit). On for every install, an upgraded one too, until switched off.
  basePort: flavor.basePort, // -port. The released app: 12001 (avoids 9001 jar / 11001 android / 14001 classic / 16001 desktop).
                             // Another flavour has its own default (main/flavor.js), so both can run at once.
  contribute: false,         // "Contribute to the network": -server role + UPnP/NAT-PMP port mapping
  rpcPortManual: "",         // -rpc override; blank → basePort + 4
  params: PARAMS.defaultParams(),   // EVERY other minima.jar startup flag, user-editable at first run
  extraArgs: "",             // any additional raw args, appended verbatim
  labels: {},                // address → friendly name (shown in Receive / History / CSV)
  theme: "system",           // the app's look (Settings, Appearance; 0.19.378): "system" | "light" | "dark". Anything else (the released app's
                             // old "current" / "original-*") is read as "system", as this app has always shown it (themeSource below)
  casinoEnabled: false,      // P2P Chance was removed in 0.18.68 and its settle-only loop in 0.19.419: nothing reads or
                             // sets this any more. Kept declared so an install's stored value stays on disk as it was,
                             // for a later rebuild of the module (CHANGELOG 0.19.419). Do not delete this key.
  coinGuard: true,           // the shared coin reservation (main/reserve.js). false = the whole guard is a passthrough
  coinGuardSends: "observe", // what it does to `send` and `consolidate`: "off" | "observe" (log only, the default) | "enforce"
  frozenApps: [],            // the Apps tab's Freeze: ids of the apps whose background work is stopped (main/freeze.js)
  fcGrant: {},               // Future Cash Next's ONE native grant, per wallet: { <the wallet's first public key>: ms granted }. Written only by
                             // setFcGrant (main.js, after the native question); never from a renderer patch (sanitisePatch drops it)
  language: "",              // "en" | "zh" | "ru" | "uk": the language picked in "Language" ("" = the system's when it is one of the four, else English; main/lang.js)
  openAtLogin: false         // "Open at login": register the app with the OS (mac/win) or ~/.config/autostart (linux)
                             // Every key the renderer saves MUST be declared here — save() drops any key DEFAULTS
                             // does not name (the 0.16.97 casinoDollar regression). scripts/config-keys-test.cjs
                             // fails the build if a renderer key goes missing.
};

function load() {
  let j = {};
  try { j = JSON.parse(fs.readFileSync(configPath(), "utf8")); } catch (e) { /* first run */ }
  const merged = Object.assign({}, DEFAULTS, j);
  // An install from before the Parlons Node existed keeps its plain node until the user switches in
  // Settings; a fresh install starts on the Parlons Node.
  if (!("nodeKind" in j) && j.setupDone) merged.nodeKind = "minima";
  if (merged.nodeKind !== "minima") merged.nodeKind = "parlons";
  // One-time migration off the retired hardcoded host. A stored value wins over DEFAULTS (that is what
  // Object.assign above does), and save() persists the whole merged object - so once an install has saved
  // its config ONCE, it pins whatever megammrHost was current at the time. Without this, changing the
  // default only ever helps fresh installs, and every existing one keeps pointing at 31.125.188.214, which
  // is the Pi and has been reassigned. Matched exactly, so a host the user deliberately set is never touched.
  if (merged.megammrHost === "31.125.188.214:9001") merged.megammrHost = DEFAULTS.megammrHost;
  // Key mode. A recorded value is final. With none recorded, the install is whatever its data already is: a
  // folder marked block is block; any other node data, or a finished wallet, is classic (every wallet made
  // before the mode existed). No data and no wallet: "", and first run records the choice.
  if (merged.keyMode !== "classic" && merged.keyMode !== "block")
    merged.keyMode = keymode.folderKeyMode(merged.dataFolder || defaultDataFolder()) || (j.walletDone ? "classic" : "");
  // params: keep ONLY flags in the current manifest — a saved value wins, otherwise the default. This adds
  // any newly-supported flag and DROPS ones we've removed (e.g. the MDS flags minimaCore has no layer for),
  // so a stale config can never resurrect a flag we no longer expose.
  const defs = PARAMS.defaultParams(), sp = j.params || {}, params = {};
  for (const k of Object.keys(defs)) params[k] = (k in sp) ? sp[k] : defs[k];
  merged.params = params;
  return merged;
}

/**
 * Accept only keys we actually define, with the shape we expect.
 *
 * The patch arrives from the renderer over IPC and these values become `java` argv — basePort, dataFolder,
 * extraArgs and every entry in params. spawn() is used without a shell, so there is no shell-injection path,
 * and the renderer is our own bundled code; this is defence in depth, and mostly it stops a typo'd or stale
 * key silently accumulating in config.json forever (load() already prunes params that way, but not the
 * top-level). An unknown key is dropped rather than rejected, so an older renderer can't be bricked by it.
 */
function sanitisePatch(cfg) {
  const out = {};
  for (const k of Object.keys(cfg || {})) {
    // Drop LOUDLY. A silent drop is what turned the 0.16.97 casinoDollar regression into a "broken button":
    // the setting could never persist, nothing threw, and nothing said why.
    if (k === "keyMode") continue;   // never from a patch: recordKeyMode() is its only writer
    if (k === "fcGrant") continue;   // never from a patch: setFcGrant() is its only writer (the native grant, main.js)
    if (!(k in DEFAULTS)) { console.warn("[config] ignoring unknown config key '" + k + "' — add it to DEFAULTS if it should persist"); continue; }
    const v = cfg[k], want = typeof DEFAULTS[k];
    if (k === "params" || k === "labels") { if (v && typeof v === "object" && !Array.isArray(v)) out[k] = v; continue; }
    if (want === "boolean") { out[k] = !!v; continue; }
    if (want === "number") {
      const n = parseInt(v, 10);
      if (!Number.isFinite(n)) continue;
      if (k === "basePort") { if (n < 1024 || n > 65535 - 600) continue; }   // room for the +584/+586 offsets
      if (k === "heapMb" && (n < 0 || n > 262144)) continue;
      out[k] = n; continue;
    }
    if (k === "frozenApps") { out[k] = require("./freeze").clean(v); continue; }
    if (k === "theme") { if (v === "system" || v === "light" || v === "dark") out[k] = v; continue; }
    if (k === "coinGuardSends") { if (v === "off" || v === "observe" || v === "enforce") out[k] = v; continue; }
    if (want === "string") { if (typeof v === "string") out[k] = v; continue; }
    out[k] = v;
  }
  return out;
}

function save(patch) {
  // Work on a COPY: the secret-marker rewrite below replaces values in cfg.params, and mutating the caller's
  // object (the live IPC argument) is a side effect no caller asks for.
  const cfg = sanitisePatch(patch);
  // The wallet's key mode sets -blockaskeyuses and -lowram. Refused here, so no save path can store them.
  const arg = PARAMS.keyModeArg(cfg.extraArgs);
  if (arg) throw new Error(arg + " cannot be set in the extra arguments. The wallet's key mode sets it.");
  const owned = PARAMS.reservedArg(cfg.extraArgs);
  if (owned) throw new Error(owned + " cannot be set in the extra arguments. The app sets it itself.");
  const mds = PARAMS.mdsArg(cfg.extraArgs);
  if (mds) throw new Error(mds + " cannot be set in the extra arguments: this app never turns MiniDapps (MDS) on.");   // 0.19.291
  // never stored: the key mode's flags, and -rescuenode (0.20.65, review R1: the app sets it for one start only, node-manager rescueLaunch)
  if (cfg.params) { cfg.params = Object.assign({}, cfg.params); for (const f of PARAMS.KEY_MODE_FLAGS.concat("rescuenode")) delete cfg.params[f]; }
  const cur = load();
  // Route secret params (passwords / DSNs) to the Keychain; store only a boolean "set" marker in config.
  if (cfg.params) {
    for (const flag of SECRET_FLAGS) {
      if (!(flag in cfg.params)) continue;
      const v = cfg.params[flag];
      if (typeof v === "string" && v.trim()) { keychainSet(v.trim(), "param-" + flag); cfg.params[flag] = true; }
      else if (v === false || v === "" || v == null) { keychainDelete("param-" + flag); cfg.params[flag] = false; }
      // v === true → unchanged marker, keep the existing keychain value
    }
    cfg.params = Object.assign({}, cur.params, cfg.params);
  }
  const merged = Object.assign(cur, cfg);
  writeConfig(merged);
  return merged;
}

/**
 * Record the wallet's key mode, ONCE, before the node first starts for a new or restored wallet. Asking again
 * for the mode already recorded is fine; asking for the other one is refused. An install whose data folder
 * already holds a wallet has its mode from load() and so can only ever be "recorded" as what it is: there is
 * no path from classic to block, or back.
 */
function recordKeyMode(mode) {
  if (mode !== "classic" && mode !== "block") throw new Error("Unknown key mode.");
  const cur = load();
  if (cur.keyMode) {
    if (cur.keyMode !== mode) throw new Error("This wallet's key mode is " + cur.keyMode + " and cannot be changed.");
  } else {
    if (mode === "block") keymode.markBlockFolder(cur.dataFolder || defaultDataFolder());   // the folder says so before the config does
    cur.keyMode = mode;
  }
  writeConfig(cur);
  return mode;
}

/**
 * The params to actually pass to the jar: manifest params minus the app-managed ones, with secret markers
 * (true) resolved to their real Keychain value. Managed flags (rpcenable/daemon/ports/seed) are added by
 * node-manager itself, so they are excluded here to avoid duplicates.
 */
/** Do this app's node jars know -keetschatonly (main/flavor.js: the flavour says so)? Through module.exports, so a test can set it. */
function keetsChatOnlySupported() { return flavor.keetsChatOnly === true; }
function effectiveParams() {
  const p = load().params || {};
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (MANAGED.has(k)) continue;
    if (/^mds/i.test(k)) continue;   // never MDS (0.19.301): load() keeps only the manifest's flags, which has none; this is the second line
    if (SECRET_FLAGS.has(k)) {
      if (v === true) { const s = keychainGet("param-" + k); if (s) out[k] = s; }   // resolve secret
      else if (typeof v === "string" && v.trim()) out[k] = v.trim();
    } else {
      out[k] = v;
    }
  }
  // 0.19.441: chat only is sent only WITH keets (classic only wins over a stale value) and only by a flavour whose jars know the flag
  if (!(out.keets === true && out.keetschatonly === true && module.exports.keetsChatOnlySupported())) delete out.keetschatonly;
  return out;
}

/**
 * Future Cash Next's grant for one wallet (its first public key), BOUND TO THE SAFE DESTINATION the native question
 * named (0.19.205, review H3): { at, safe }. at null takes it back. A grant of another shape (before 0.19.205: a bare
 * number) is not a grant: the question is asked again.
 */
function setFcGrant(walletKey, at, safe) {
  const all = walletKey === null && !at;   // Revoke with no wallet known (the store never opened): every grant (review L1)
  if (!all && !/^0x[0-9a-f]{64}$/.test(String(walletKey))) throw new Error("Unknown wallet.");
  if (at && !/^M[xX][0-9A-Za-z]{30,100}$/.test(String(safe || ""))) throw new Error("A grant names its safe destination.");
  const cur = load(), g = all ? {} : Object.assign({}, cur.fcGrant && typeof cur.fcGrant === "object" ? cur.fcGrant : {});
  if (all) {} else if (at) g[walletKey] = { at: Number(at), safe: String(safe) }; else delete g[walletKey];
  cur.fcGrant = g;
  writeConfig(cur);
  return g;
}
/** The old AtomiX store owed a move aside after a wallet replacement (0.19.267, main/atomix.js): never from a patch (save()
 *  drops a key DEFAULTS does not name), only here, so the window cannot clear it. */
function setAtomixStoreMoveOwed(v) {
  const cur = load(); if (v) cur.atomixStoreMoveOwed = v && typeof v === "object" ? { ino: v.ino, birth: v.birth } : true; else delete cur.atomixStoreMoveOwed;   // which file (0.19.286)
  writeConfig(cur);
}
/** A rebuild from the network that has not ended (node-manager rescueBackup / rescueEnd): { host, stamp, backup }. Written before its copy
 *  of the data folder is made and cleared when it ends, so a start after the app or the computer stopped in the middle carries the same
 *  rebuild on with the same copy (0.20.65, review R4). Never from a patch (save() drops a key DEFAULTS does not name), only here. */
function setRescueEpisode(v) {
  const cur = load();
  if (v && typeof v === "object") cur.rescueEpisode = { host: String(v.host || ""), stamp: String(v.stamp || ""), backup: String(v.backup || "") }; else delete cur.rescueEpisode;
  writeConfig(cur);
}
/** A MegaMMR file import that has not finished (main/megammrfile.js): written right before the node is given the import and cleared only
 *  when it is known to have ended well (or to have stopped before the node reset anything). While it is there the trading engines stay
 *  held and the window offers Resync node. Never from a patch (save() drops a key DEFAULTS does not name), only here. null clears it. */
function setSetupSnapshotAllowed(allowed) {
  const cur=load();
  if (allowed) cur.setupSnapshotAllowed=true; else delete cur.setupSnapshotAllowed;
  writeConfig(cur);
}
function setMegammrImport(v) {
  const cur = load(); if (v && typeof v === "object") cur.megammrImport = JSON.parse(JSON.stringify(v)); else delete cur.megammrImport;
  writeConfig(cur);
}
/** The grant for this wallet, { at, safe }, or null. */
const fcGranted = (walletKey) => { const g = load().fcGrant, r = g && typeof g === "object" ? g[walletKey] : null; return r && typeof r === "object" && Number(r.at) > 0 && typeof r.safe === "string" && r.safe ? { at: Number(r.at), safe: r.safe } : null; };

/** Default node data folder (inside the app's own space, never the repo/cwd). */
function defaultDataFolder() { return path.join(app.getPath("userData"), "node-data"); }

// ---- RPC secret ------------------------------------------------------------

/** Fetch the RPC secret, generating + storing one on first use. Keychain first, 0600 file fallback. Kept in memory for the life of
 *  the process (0.20.42): every RPC call asked for it, and each ask ran the `security` tool (1 835 times in one live run). Read again
 *  only after the node refused a call's password (main/rpc.js calls forgetRpcSecret on an HTTP 401). Where it is stored is unchanged. */
let rpcSecretCache = null;
function rpcSecret() {
  if (rpcSecretCache) return rpcSecretCache;
  const fromKeychain = keychainGet();
  if (fromKeychain) return (rpcSecretCache = fromKeychain);
  const existing = readSecretFile(secretFilePath());
  if (existing) return (rpcSecretCache = existing);
  const secret = crypto.randomBytes(24).toString("base64url");
  if (!keychainSet(secret)) writeSecretFile(secretFilePath(), secret);
  return (rpcSecretCache = secret);
}
/** The node refused the password: the next rpcSecret() reads the store again. */
function forgetRpcSecret() { rpcSecretCache = null; }

function keychainGet(account = KEYCHAIN_ACCOUNT) {
  try {
    return execFileSync("security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch (e) { return null; }
}

function keychainSet(secret, account = KEYCHAIN_ACCOUNT) {
  try {
    execFileSync("security",
      ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", secret, "-U"],
      { stdio: "ignore" });
    return true;
  } catch (e) { return false; }
}

function keychainDelete(account = KEYCHAIN_ACCOUNT) {
  try {
    execFileSync("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account],
      { stdio: "ignore" });
  } catch (e) { /* not present */ }
}

// ---- generic named secret store (Keychain first, 0600-file fallback) -------
function secretFileFor(account) { return path.join(app.getPath("userData"), "sec-" + String(account).replace(/[^a-z0-9-]/gi, "_") + ".dat"); }
/** Read a named secret (e.g. the derived mail identity). */
function getSecret(account) {
  const k = keychainGet(account);
  if (k) return k;
  return readSecretFile(secretFileFor(account));
}
/** Store a named secret durably. Returns true iff it was written (Keychain, or the encrypted 0600 file fallback).
 *  Callers that gate fund-critical commitments on durability (e.g. casino commit preimages) MUST check the return. */
function setSecret(value, account) {
  if (keychainSet(value, account)) return true;
  try { writeSecretFile(secretFileFor(account), value); return true; } catch (e) { return false; }
}
/** Remove a named secret (both Keychain + file fallback). */
function deleteSecret(account) { keychainDelete(account); try { fs.unlinkSync(secretFileFor(account)); } catch (e) { /* absent */ } }

/** The saved theme as Electron's nativeTheme.themeSource (main.js sets it before the window exists and on every change).
 *  "system" follows the OS live; Electron makes every page's prefers-color-scheme (style.css, shell.css, the Dexicon frame)
 *  and the window's own colours follow it. */
function themeSource(v) { return v === "light" || v === "dark" ? v : "system"; }

module.exports = { keetsChatOnlySupported, themeSource, load, save, recordKeyMode, setFcGrant, fcGranted, setAtomixStoreMoveOwed, setMegammrImport, setRescueEpisode, setSetupSnapshotAllowed, DEFAULTS, defaultDataFolder, rpcSecret, forgetRpcSecret, effectiveParams, getSecret, setSecret, deleteSecret };
