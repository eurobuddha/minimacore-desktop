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

const KEYCHAIN_SERVICE = "com.eurobuddha.minimacore.rpc";
const KEYCHAIN_ACCOUNT = "minima";

// which manifest flags are secret (stored in the Keychain, never in config.json)
const SECRET_FLAGS = new Set();
for (const g of PARAMS.GROUPS) for (const it of g.items) if (it.type === "secret") SECRET_FLAGS.add(it.flag);
const MANAGED = new Set(PARAMS.MANAGED);

function configPath() { return path.join(app.getPath("userData"), "config.json"); }
/**
 * config.json written whole or not at all (0.18.385, review R7): into a file beside it, flushed, then renamed over it. A full disk or a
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
  heapMb: 0,                 // -Xmx for the Parlons Node (0 = automatic: 3072 with MegaMMR, else 1536)
  updateFeed: "",            // the one-app store feed the app checks for updates ("" = the eurobuddha.com feed)
  setupDone: false,          // node wizard completed
  walletDone: false,         // seed onboarding (new/restore) completed
  walletMode: "new",         // "new" (boot+connect) | "restore" (post-boot megammrsync). Seed is NEVER persisted.
  dataFolder: "",            // -data (empty → default under userData)
  network: "mainnet",        // mainnet | solo | custom  (a preset that fills the params below)
  customConnect: "",         // host:port for network=custom (folds into params.connect)
  peersUrl: "https://spartacusrex.com/minimapeers.txt",  // default -p2pnodes bootstrap list
  // A NAME, never a bare IP: this was 31.125.188.214, which is the Pi and has been reassigned to other
  // duty. A hardcoded address that moves silently breaks seed RESTORE for every new install, and the
  // user cannot tell a moved host from a broken restore. DNS lets the host move without a release.
  megammrHost: "eurobuddha.com:9001",  // megammrsync host for a seed RESTORE (app concept, not a jar param)
  rescueAuto: true,          // Rescue node (node settings, 0.18.384): a chain that does not load at boot is rebuilt from megammrHost by
                             // itself (main.js brokenExit). On for every install, an upgraded one too, until switched off.
  basePort: 12001,           // -port. 12001 avoids 9001 jar / 11001 android / 14001 classic / 16001 desktop
  contribute: false,         // "Contribute to the network": -server role + UPnP/NAT-PMP port mapping
  rpcPortManual: "",         // -rpc override; blank → basePort + 4
  params: PARAMS.defaultParams(),   // EVERY other minima.jar startup flag, user-editable at first run
  extraArgs: "",             // any additional raw args, appended verbatim
  labels: {},                // address → friendly name (shown in Receive / History / CSV)
  theme: "current",          // current | original-light | original-dark
  openAtLogin: false         // "Open at login": register the app with the OS (mac/win) or ~/.config/autostart (linux)
  // P2P Chance's casinoEnabled / casinoAgeCertified / casinoDollar left DEFAULTS with it (0.18.318). An install's saved values
  // stay in config.json (load() keeps them, save() writes them back): they say who is told it was removed (main.js).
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
    if (want === "string") { if (typeof v === "string") out[k] = v; continue; }
    out[k] = v;
  }
  return out;
}

function save(patch) {
  // Work on a COPY: the secret-marker rewrite below replaces values in cfg.params, and mutating the caller's
  // object (the live IPC argument) is a side effect no caller asks for.
  const cfg = sanitisePatch(patch);
  // -rescuenode (0.18.385, review R1): the app sets it for one start only (node-manager rescueLaunch), never stored, never by hand
  if (/(^|\s)["']?-+rescuenode\b/i.test(String(cfg.extraArgs || ""))) throw new Error("-rescuenode cannot be set in the extra arguments. The app sets it itself, for the one start that rebuilds the chain from the network.");
  const mds = PARAMS.mdsArg(cfg.extraArgs);
  if (mds) throw new Error(mds + " cannot be set in the extra arguments: this app never turns MiniDapps (MDS) on.");   // 0.18.221
  if (cfg.params) { cfg.params = Object.assign({}, cfg.params); delete cfg.params.rescuenode; }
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
 * The params to actually pass to the jar: manifest params minus the app-managed ones, with secret markers
 * (true) resolved to their real Keychain value. Managed flags (rpcenable/daemon/ports/seed) are added by
 * node-manager itself, so they are excluded here to avoid duplicates.
 */
function effectiveParams() {
  const p = load().params || {};
  const out = {};
  for (const [k, v] of Object.entries(p)) {
    if (MANAGED.has(k)) continue;
    if (/^mds/i.test(k)) continue;   // never MDS (0.18.232): load() keeps only the manifest's flags, which has none; this is the second line
    if (SECRET_FLAGS.has(k)) {
      if (v === true) { const s = keychainGet("param-" + k); if (s) out[k] = s; }   // resolve secret
      else if (typeof v === "string" && v.trim()) out[k] = v.trim();
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Default node data folder (inside the app's own space, never the repo/cwd). */
function defaultDataFolder() { return path.join(app.getPath("userData"), "node-data"); }

// ---- RPC secret ------------------------------------------------------------

/** Fetch the RPC secret, generating + storing one on first use. Keychain first, 0600 file fallback. */
function rpcSecret() {
  const fromKeychain = keychainGet();
  if (fromKeychain) return fromKeychain;
  const existing = readSecretFile(secretFilePath());
  if (existing) return existing;
  const secret = crypto.randomBytes(24).toString("base64url");
  if (!keychainSet(secret)) writeSecretFile(secretFilePath(), secret);
  return secret;
}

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
 *  Callers that gate fund-critical commitments on durability (e.g. an HTLC preimage) MUST check the return. */
function setSecret(value, account) {
  if (keychainSet(value, account)) return true;
  try { writeSecretFile(secretFileFor(account), value); return true; } catch (e) { return false; }
}
/** Remove a named secret (both Keychain + file fallback). */
function deleteSecret(account) { keychainDelete(account); try { fs.unlinkSync(secretFileFor(account)); } catch (e) { /* absent */ } }

/** The old AtomiX store owed a move aside after a wallet replacement (0.18.236, main/atomix.js), naming the file it is for: never
 *  from a patch (save() drops a key DEFAULTS does not name), only here, so the window cannot clear it. */
function setAtomixStoreMoveOwed(v) {
  const cur = load(); if (v) cur.atomixStoreMoveOwed = v && typeof v === "object" ? { ino: v.ino, birth: v.birth } : true; else delete cur.atomixStoreMoveOwed;
  writeConfig(cur);
}
/** A rebuild from the network that has not ended (node-manager rescueBackup / rescueEnd): { host, stamp, backup }. Written before its copy
 *  of the data folder is made and cleared when it ends, so a start after the app or the computer stopped in the middle carries the same
 *  rebuild on with the same copy (0.18.385, review R4). Never from a patch (save() drops a key DEFAULTS does not name), only here. */
function setRescueEpisode(v) {
  const cur = load();
  if (v && typeof v === "object") cur.rescueEpisode = { host: String(v.host || ""), stamp: String(v.stamp || ""), backup: String(v.backup || "") }; else delete cur.rescueEpisode;
  writeConfig(cur);
}

/** The P2P Chance removal notice was read (0.18.318). Main only, as above: the window cannot set or clear it. */
function setCasinoRemovedNoticeShown() {
  const cur = load(); cur.casinoRemovedNoticeShown = true;
  writeConfig(cur);
}

module.exports = { setAtomixStoreMoveOwed, setRescueEpisode, setCasinoRemovedNoticeShown, load, save, DEFAULTS, defaultDataFolder, rpcSecret, effectiveParams, getSecret, setSecret, deleteSecret };
