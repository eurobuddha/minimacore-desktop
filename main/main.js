/*
 * main.js — Electron entry: window + tray, IPC wiring, node lifecycle.
 *
 * The renderer is fully sandboxed (contextIsolation on, nodeIntegration off) and reaches the node only via
 * the IPC handlers here, which proxy to the local RPC using the main-held secret. On launch we start the
 * node if setup is done; otherwise the renderer runs the first-run wizard and calls nodeStart when finished.
 */
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell, Notification, session, clipboard } = require("electron");
const path = require("path");
const fs = require("fs");
const config = require("./config");
const node = require("./node-manager");
const portmap = require("./portmap");
const rpc = require("./rpc");
const { pinMinimaSend } = require("./sendpin");
const updater = require("./updater");
const loginitem = require("./loginitem");   // "Open at login" — OS login item (mac/win) or XDG autostart (linux)   // app updates from the minimaCore store feed (the jar itself ships with the app)
const netfetch = require("./netfetch");
const histDb = require("./history-db");
const faucet = require("./faucet");
const mail = require("./mail");
const chat = require("./chat");
const pandapools = require("./pandapools");
const atomix = require("./atomix");
const ethwallet = require("./ethwallet");
const shop = require("./shop");
const vestr = require("./vestr");
const webwallet = require("./webwallet");
const parlons = require("./parlons");

let win = null;
let tray = null;

/**
 * LAST RESORT — an app supervising a node that holds real funds must not die because a socket failed.
 *
 * One did: a connect error on wake reached no listener and Electron's default handler killed the main
 * process, taking AtomiX with it (the 0.16.93 lookup regression, fixed in main/netfetch.js). Registering
 * these listeners also replaces that modal "A JavaScript error occurred in the main process" dialog.
 *
 * This is a NET, not a licence to leave faults unfixed. Everything lands in the Logs view in full, with its
 * stack, prefixed so it is impossible to mistake for node output — node.log() already splits on newlines,
 * caps each line and redacts seed phrases and private keys. Registered before anything else can throw.
 */
function logFatal(kind, err) {
  const detail = (err && err.stack) ? err.stack : String(err && err.message ? err.message : err);
  try { node.log("[app] " + kind + " — " + detail); } catch (e) { /* logging must never throw */ }
  try { console.error("[app] " + kind + ":", err); } catch (e) {}
}
process.on("uncaughtException", (err) => logFatal("UNCAUGHT EXCEPTION", err));
process.on("unhandledRejection", (reason) => logFatal("UNHANDLED REJECTION", reason));

// single instance — a second launch focuses the existing window
if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });

require("./parlons-calls").install({
  port: () => node.panelPort(),
  window: () => win,
  focusPanel: () => { if (win && !win.isDestroyed()) win.webContents.send("parlons:incoming"); }
});

function createWindow() {
  win = new BrowserWindow({
    width: 540, height: 840, minWidth: 440, minHeight: 640,
    title: "minimaCore",
    backgroundColor: "#0A0A0F",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true          // ONE hardened <webview>: the Parlons account's own web panel (loopback)
    }
  });
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  // The Parlons tab's <webview> may only ever show the account's loopback panel: strip any preload,
  // force isolation, and refuse any other src. External web links open in the OS browser; no guest child windows.
  win.webContents.on("will-attach-webview", (ev, prefs, params) => {
    delete prefs.preload; delete prefs.preloadURL;
    prefs.nodeIntegration = false; prefs.contextIsolation = true; prefs.webSecurity = true; prefs.sandbox = true;
    const src = String((params && params.src) || "");
    if (!src.startsWith("http://127.0.0.1:" + node.panelPort() + "/")) ev.preventDefault();
  });
  win.webContents.on("did-attach-webview", (_ev, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: "deny" };
    });
    contents.on("will-navigate", (e, url) => {
      if (!String(url).startsWith("http://127.0.0.1:" + node.panelPort() + "/")) e.preventDefault();
    });
  });
  // Deny ALL child windows (no camera/etc inheritance). BUT for the ETH Wallet's Etherscan links, open them in the
  // user's real browser via shell.openExternal — allowed ONLY for the exact https://etherscan.io/ prefix so no
  // attacker-influenced or non-https scheme can ever be launched. rel=noreferrer on the anchors covers tabnabbing.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === "string" && url.startsWith("https://etherscan.io/")) { shell.openExternal(url); }
    return { action: "deny" };
  });
  // Defense-in-depth: never let the app frame itself navigate away from the bundled file:// renderer.
  win.webContents.on("will-navigate", (e, url) => { if (!String(url).startsWith("file://")) e.preventDefault(); });
  // On macOS the app/node already stays running after closing its window. Keep the call
  // receiver alive too; explicit Quit still closes it through the existing graceful shutdown.
  win.on("close", e => { if (process.platform === "darwin" && !quitting) { e.preventDefault(); win.hide(); } });
  win.on("closed", () => { win = null; });
}

// Camera permission for the QR scanner: allow ONLY the `media` permission and ONLY for our own bundled
// file:// renderer (there is no other origin — the CSP blocks remote content). Everything else is denied.
function setupPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, permission, cb) => {
    const url = (wc && wc.getURL && wc.getURL()) || "";
    cb(permission === "media" && url.startsWith("file://"));
  });
  // Mirror the request handler exactly (derive from the webContents, don't trust a null origin).
  ses.setPermissionCheckHandler((wc, permission) => {
    const url = (wc && wc.getURL && wc.getURL()) || "";
    return permission === "media" && url.startsWith("file://");
  });
}

function pushStatus() { if (win && !win.isDestroyed()) win.webContents.send("mcd:status", node.snapshot()); }

function setupTray() {
  // the official Minima logo mark (bare, transparent) for the menu-bar tray, sized for the menu bar
  const MINIMA_MARK = "data:image/png;base64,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";
  const img = nativeImage.createFromDataURL(MINIMA_MARK).resize({ width: 18, height: 18 });
  try {
    tray = new Tray(img);
    const menu = () => Menu.buildFromTemplate([
      { label: "minimaCore — " + node.state, enabled: false },
      { type: "separator" },
      { label: "Show", click: () => { if (win) win.show(); else createWindow(); } },
      { label: "Restart node", click: () => { stopping(() => node.restart()).catch(() => {}); } },   // main's own question when anything is in flight (0.18.223)
      ...(updater.current().available ? [{ type: "separator" }, { label: "Update to minimaCore " + updater.current().version + "…", click: () => { if (win) { win.show(); win.webContents.send("mcd:openUpdate"); } } }] : []),
      { type: "separator" },
      { label: "Quit", click: () => app.quit() }
    ]);
    tray.setToolTip("minimaCore");
    tray.setContextMenu(menu());
    node.on("status", () => tray && tray.setContextMenu(menu()));
  } catch (e) { /* tray optional */ }
}

// ---- IPC ----
function requireRunning() {
  if (node.state !== "running") throw new Error("node not running");
}

// Every node stop or restart goes through mayStop (main/stopguard.js, 0.18.223): with the node running and anything in flight or
// not checkable, main asks first (this desktop shows no warning in the window), and a no refuses the stop with nothing changed.
const stopguard = require("./stopguard");
// The reads run side by side, each with its own time limit (0.18.259: one after another under the guard's single 5-second race,
// a slow read lost the other answers too); a read that fails or is late is null.
const READ_MS = 4000;
const readWithin = (fn) => { let t; return Promise.race([Promise.resolve().then(fn), new Promise(r => { t = setTimeout(() => r(null), READ_MS); })]).catch(() => null).finally(() => clearTimeout(t)); };
const inFlightWork = async () => {
  const [ax, pools] = await Promise.all([readWithin(() => atomix.activeWork()), readWithin(() => pandapools.activeWork())]);
  return { atomix: ax, pools, shop: shop.sendingCount() };   // shop: miniMall payments at the node (0.18.225)
};
const stopGuard = stopguard.stopGuard({ running: () => node.state === "running", gather: inFlightWork, log: (l) => node.log(l),
  ask: async (w) => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    const r = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, { type: "warning", buttons: ["Stop the node anyway", "Keep it running"], defaultId: 1, cancelId: 1, noLink: true, title: "minimaCore", message: w.title, detail: w.message });
    return r.response === 0;
  } });
async function mayStop() {
  if (node.copyOwner) throw new Error(node.HOLD_COPY);   // copyFirst owns the node until its command is sent (0.18.385, review N2)
  if (node.rescueActive()) throw new Error(node.HOLD_RESCUE);   // a rebuild owns it until it has ended (review L1)
  const r = await stopGuard.pass();
  if (r === "busy") throw new Error("The node is already being stopped or restarted, or the question about it is still open. Nothing more was done.");   // one question, one stop (0.18.253)
  if (!r) throw new Error("The node keeps running: nothing was stopped.");
  return r;   // the guard's stamp when this call took its hold (0.18.266), true when there was none to take
}
node.on("status", (s) => stopGuard.seen(s && s.state));
/** The guarded stop, then what it was for (0.18.257): when that fails with the node still running (a restore the node refused with
 *  status:false for a wrong password, an import that fails fast, a config save that throws), the hold the yes started is released, so
 *  an immediate retry is asked again instead of refused (0.18.264, as Pandamonium Desktop 0.19.319's held(): a status:false reply as
 *  well as a throw, and only while the node is still running; a node that stopped ends the hold through its status). */
// Only the hold this call took is released (0.18.266: release() ended whichever hold there was). keepOnThrow: a cut connection is not
// a failure for quit (the node closes the RPC while it is still "running"), so the hold stays until the node's status ends it.
async function stopping(fn, keepOnThrow) {
  const r0 = await mayStop(), stamp = typeof r0 === "number" ? r0 : 0;
  try { const r = await fn(); if (r && r.status === false && node.state === "running") stopGuard.release(stamp); return r; }
  catch (e) { if (node.state === "running" && !keepOnThrow) stopGuard.release(stamp); throw e; }
}
/**
 * Before a command that rewrites the chain or the wallet (a resync, a restore, an import, vault resetkeys), from any route (Settings'
 * Resync with a seed or a backup file, Restore from a different seed, the Terminal): the node is stopped, its data folder copied aside
 * whole (node.copyBeforeResync: links checked, the room checked, renamed only once complete) and the node started again (0.18.385,
 * review C3: every route into a rebuild copies first). Not copied, or not running again: nothing is run, and the reason is said.
 */
// 0.18.385 (review N2, N4, N9): ONE hold from before the stop until `command(hold)` has taken it over (node.beginCopy / adoptHold), so nothing
// starts, stops, rebuilds or reaches the node in between; the stop is `quit` waited for, never a signal (a node that does not stop runs
// nothing); every start in it is the process that was stopped, exactly (node.lastSpawn), never settings saved since.
/** The stop before a copy (copyFirst, and rebuildChain's of a running node): `quit` and a wait, never a signal; still there, nothing more. */
async function stopForCopy(own) {
  await node.stop({ noSignal: true, owner: own });
  if (node.proc) throw new Error(node.COPY_NOT_STOPPED.replace("{min}", String(Math.round(node.copyStopMs / 60000))));
}
async function copyFirst(command) {
  const own = await node.beginCopy(), as = node.lastSpawn;
  try {
    await stopForCopy(own);
    let backup;
    try { backup = await node.copyBeforeResync(); }
    catch (e) { await node.start({ owner: own, argv: as }).catch(() => {}); throw new Error("Nothing was run: " + ((e && e.message) || e)); }
    await node.start({ owner: own, argv: as });
    const up = await node.until(() => node.state === "running" || (!node.proc && !node.starting), 30 * 60_000);
    if (!up || node.state !== "running") throw new Error("The node's data folder was copied aside to " + backup + ", but the node did not start again, so nothing was run: " + (node.lastError || "it has not come up yet"));
  } catch (e) { node.endCopy(own); throw e; }
  // the command takes the hold over (runStopping adoptHold); one that ends before it does lets it go here
  try { return await command(own); } finally { node.endCopy(own); }
}
/** A config patch from the window, with what Settings' save does after it (login item). */
function saveConfigPatch(patch) {
  const c = config.save(patch || {});
  if (patch && "openAtLogin" in patch) c.loginItem = loginitem.apply(app, c.openAtLogin);   // transient status for the Settings toast, not persisted
  return c;
}

// Commands that print a seed or a private key (vault, seedrandom, keys action:genkey) run on this channel only after a fresh
// gate for that exact command (main/cmdgate.js, 0.18.173): the typed phrase and the system's prompt, good for one run in 60 s.
// The system's own check of every secret gate (main/syscheck.js, 0.18.176): Touch ID; refused while Touch ID that worked
// before cannot be asked; a main-process confirmation naming what is shown where Touch ID was never available.
const sysCheck = require("./syscheck").forElectron(require("electron"), () => win);
const cmdGate = require("./cmdgate").create(sysCheck);
ipcMain.handle("mcd:cmdGate", (_e, command, typed) => { requireRunning(); return cmdGate.arm(command, typed); });   // the node first, then Touch ID (0.18.202)
// What the Terminal must do with a text before it runs it (0.18.194): its secret kind (the same reading as the gate), whether
// it is a chain, whether it signs or changes something. Advice only: mcd:cmd's own refusal stays the gate.
// shown: the text with every secret value hidden (the Terminal echoes that); secretValues: it carried one, so it is kept out of ↑ history (0.18.222)
ipcMain.handle("mcd:cmdKind", (_e, command) => {
  const c = String(command == null ? "" : command), G = require("./cmdgate"), k = G.classify(c), shown = G.masked(c);
  return { kind: k.kind, chain: k.chain, write: rpc.isWrite(c), shown, secretValues: shown !== c.replace(/\s+/g, " ").trim() && /•••/.test(shown) };
});
// The whole policy of the general command channel is one tested function (main/cmdgate.js checkCommand, 0.18.201): control
// characters, a send that repeats a parameter, the secret-command gate, then the beacon-dust pin of a MINIMA send.
// 0.18.317: a command holding ";" or a control character (0.18.319: any of \x00-\x1f, \x7f) is refused under every caller (main/cmdverb.js refuse, main/rpc.js). An app or
// engine refused so is said in a notification naming it (at most once a minute per source); the Terminal says it in its own output.
const refusedSaid = new Map();
require("./cmdverb").onRefused((source) => {
  if (!source) return;   // the Terminal or the wallet: the refusal is the answer on screen
  const now = Date.now(); if (now - (refusedSaid.get(source) || 0) < 60000) return; refusedSaid.set(source, now);
  try { const n = new Notification({ title: source, body: "A command holding \";\" or a control character was refused, so nothing was sent to the node. Text from outside this app may be trying to run a command of its own: if this repeats, stop the node and report it.", silent: false }); n.on("click", () => { if (win) { win.show(); win.focus(); } }); n.show(); } catch (e) { /* best-effort */ }
});
ipcMain.handle("mcd:cmd", async (_e, command) => {
  { const why = require("./cmdverb").refuse("", command); if (why) throw new Error(why); }   // before any question or gate: one command at a time (0.18.317)
  const run = (c) => rpc.rpcCall(node.rpcPort(), config.rpcSecret(), c);
  const ready = await require("./cmdgate").checkCommand(command, { take: cmdGate.take, running: () => { requireRunning(); return true; }, pin: (c) => pinMinimaSend(run, c) });
  // quit, a megammrsync / archive / mysql / reset resync or import, megammr import, restore, vault resetkeys: the node stops at the end (0.18.223)
  const quits = require("./cmdverb").parts(ready).some(p => require("./cmdverb").is(p, "quit"));
  const reply = require("./stopguard").stopsNode(ready) ? await stopping(() => quits ? node.runStopping(ready) : copyFirst((own) => node.runStopping(ready, own)), quits) : await run(ready);   // a stopping one holds the node until it has stopped or started again (node-manager runStopping, 0.18.384); one that rewrites the chain or the wallet (all but quit) runs only after the data folder is copied aside, under the same one question (copyFirst, 0.18.385, review C3)
  return require("./cmdgate").scrubReply(reply, command);   // no secret of the typed command comes back to the window (0.18.222)
});

// Clipboard writes go through the main process — main-process clipboard.writeText is synchronous and never subject
// to the renderer navigator.clipboard's focus/permission failures (which silently left stale data on the clipboard
// while the UI still said "Copied"). Coerce nullish to "" so it never writes the string "null"/"undefined".
ipcMain.handle("mcd:clip", (_e, text) => { clipboard.writeText(text == null ? "" : String(text)); return true; });
// A secret on the clipboard (the ETH key): cleared after a minute and when the app quits, unless something else was copied since (main/clipsecret.js).
const clipSecret = require("./clipsecret").create(clipboard);
ipcMain.handle("mcd:clipSecret", (_e, text) => clipSecret.copy(text));

ipcMain.handle("mcd:appVersion", () => app.getVersion());
ipcMain.handle("mcd:getConfig", () => { const c = config.load(); return c; });
ipcMain.handle("mcd:saveConfig", (_e, patch) => saveConfigPatch(patch));
ipcMain.handle("mcd:defaultDataFolder", () => config.defaultDataFolder());
ipcMain.handle("mcd:pickFolder", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
  return (r.canceled || !r.filePaths.length) ? null : r.filePaths[0];
});

ipcMain.handle("mcd:nodeStatus", () => node.snapshot());
ipcMain.handle("mcd:nodeStart", async () => { await node.start(); return node.snapshot(); });
/** Rebuild the chain from the MegaMMR node `host` (config megammrHost by default): the node's own boot rescue (node.rescueChain), the
 *  data folder copied aside first. The Node tab's button, Settings' Resync, and Rescue node (below). Every route copies first (0.18.385,
 *  review R3): a running node is stopped (the stop guard asks first) and rebuilt the same way; a node whose chain loaded (notneeded)
 *  is then resynced from `host` as asked, with the copy already made. */
const RESYNC_NO_RESTART = "The chain was resynced, but the node did not start again: {why}";
async function rebuildChain(host) {
  host = String(host == null || host === "" ? config.load().megammrHost : host).trim();
  if (!/^[\w.-]+:\d+$/.test(host)) throw new Error("MegaMMR host must be host:port.");
  // a running node: the hold first, then the stop (`quit` and a wait, never a signal), then the rebuild under that hold, as copyFirst
  // (0.18.385, review N2, C6, N4)
  const r = !node.rescueRun && (node.state === "running" || node.state === "starting")
    ? await stopping(async () => { const own = await node.beginCopy(); try { await stopForCopy(own); return await node.rescueChain(host, own); } finally { node.endCopy(own); } })
    : await node.rescueChain(host);
  if (r.result === "notneeded" && node.state === "running") {
    // review N6: megammrsync saves, then shuts the core down and does not start it again. Success is said only once the node has been
    // stopped (its save is over: the answer comes after it), started again and is running
    let error = "";
    const reply = await stopping(async () => {
      const j = await node.runStopping("megammrsync action:resync host:" + host);
      if (!(j && j.status === true)) return j;
      await node.stop({ noSignal: true });   // never forced: it may still be saving what it synced
      if (node.proc) { error = RESYNC_NO_RESTART.replace("{why}", "it has not stopped after the resync (it may still be saving), so it was not started again; wait until it has stopped (the Node tab), then start it"); return j; }
      await node.start();
      await node.until(() => node.state === "running" || (!node.proc && !node.starting), 30 * 60_000);
      if (node.state !== "running") error = RESYNC_NO_RESTART.replace("{why}", node.lastError || (node.proc ? "it has not come up yet" : "it stopped"));
      return j;
    });
    const ok = !!(reply && reply.status === true) && !error;
    if (ok) config.save({ megammrHost: host });
    return { how: "resync", ok, error: error || (reply && reply.status !== true ? String((reply && reply.error) || "the node did not run it") : ""), rescue: node.snapshot().rescue };
  }
  if (r.result === "complete") config.save({ megammrHost: host });
  return { how: "rescue", ok: r.result === "complete", rescue: node.snapshot().rescue };
}
ipcMain.handle("mcd:rebuildChain", (_e, host) => rebuildChain(host));
// RESCUE NODE (node settings, on unless switched off): a node that stops because its chain does not load is rebuilt from the
// MegaMMR node by itself, the data folder copied aside first, as the Node tab's button does. Once per such stop: a rebuild that
// fails leaves the node off with its reason and the button (no retry loop; the next Start tries again).
node.on("brokenExit", () => {
  if (config.load().rescueAuto === false) return;
  node.log("[app] the node's chain does not load and Rescue node is on: rebuilding it from " + config.load().megammrHost);
  rebuildChain().catch((e) => node.log("[app] Rescue node could not rebuild the chain: " + ((e && e.message) || e)));
});
// Stop whatever node holds our port/data folder (an earlier launch's), then start. Same reclaim as every start.
ipcMain.handle("mcd:nodeReclaim", () => stopping(async () => { await node.stop(); await node.start(); return node.snapshot(); }));
ipcMain.handle("mcd:nodeStop", () => stopping(async () => { await node.stop(); return node.snapshot(); }));
// patch: the setup screen's or Contribute's config, saved only once the guard let the restart go, so a refusal changes nothing (0.18.223)
// review L3: Apply & restart stops the node with `quit` and a wait, never a signal, under copyFirst's hold (no other stop, start or command
// meanwhile); still there, nothing is saved or started. A start that would delete megammr.mmr copies the data folder aside first (node-manager)
ipcMain.handle("mcd:nodeRestart", (_e, patch) => stopping(async () => {
  const own = await node.beginCopy();
  try {
    await stopForCopy(own);
    if (patch) saveConfigPatch(patch);
    await node.start({ owner: own });
    return node.snapshot();
  } finally { node.endCopy(own); }
}));
ipcMain.handle("mcd:nodeLogs", () => node.logs.slice(-800));
ipcMain.handle("mcd:portmapStatus", () => portmap.status());

// Parlons account (Parlons Node kind): status for the tab's strip, the one-time panel link for the
// <webview>, "open in browser", and the kind switch (restarts the node).
ipcMain.handle("mcd:parlonsStatus", () => parlons.status());
ipcMain.handle("mcd:parlonsPanelUrl", () => parlons.ticketUrl());
ipcMain.handle("mcd:parlonsOpenExternal", () => parlons.openExternal());
ipcMain.handle("mcd:setNodeKind", async (_e, kind, heapMb) => {
  const k = kind === "minima" ? "minima" : "parlons";
  if (k === "parlons") { const why = node.parlonsBlocker(); if (why) throw new Error(why); }
  return stopping(async () => {   // main's own question when anything is in flight (0.18.223); the heap size is saved only after it
    config.save(heapMb === undefined ? { nodeKind: k } : { nodeKind: k, heapMb });
    chat.stopLoop();   // restart re-gates chat (both kinds run keets since 0.18.6)
    await node.restart();
    return node.snapshot();
  });
});

// JAR UPDATER DISABLED. The node jar is shipped with the app and is the only jar we run.
// It pointed at a GitHub releases feed defaulting to eurobuddha/minima-core — a private repo with
// no releases — so it could never find anything; and were that repo opened up, desktop users would
// silently be moved onto fork builds. The handlers stay registered so any caller gets a clear
// answer instead of an "no handler registered" throw.
// App updates: the one-app store feed (main/updater.js). The node jar ships with the app and is never updated alone.
ipcMain.handle("mcd:updateStatus", () => updater.current());
ipcMain.handle("mcd:updateCheck", async () => { await updater.check(); return updater.current(); });
ipcMain.handle("mcd:updateDownload", async () => { const p = await updater.download(); return { path: p, status: updater.current() }; });
ipcMain.handle("mcd:checkJarUpdate", () => ({ available: false, reason: "Node updates ship with the app." }));
ipcMain.handle("mcd:applyJarUpdate", async () => { throw new Error("The in-app node updater is disabled."); });

// token icons + history store + CSV export (no requireRunning — these render off the local store / cache)
ipcMain.handle("mcd:tokenIcon", (_e, url) => netfetch.tokenIcon(url));
ipcMain.handle("mcd:faucet", (_e, address) => faucet.requestFaucet(address));

// KeyUses reuse audit — the ONLY user-initiated external call. Host is HARD-PINNED to eurobuddha.com (no
// user-controlled host → no SSRF surface); pubkeys/addrs are hex-validated before they reach the query string.
// netfetch.fetchJson is capped + never throws, so an unreachable service just returns null (graceful degrade).
const KEYUSES_BASE = "https://eurobuddha.com";
const HEX_KEY = /^0x[0-9a-fA-F]{64}$/;         // 32-byte WOTS public key
// The most one audit reply may weigh (the phone's AuditApi.MAX_BODY_BYTES): a /keyaudit row is under 450 bytes, so a
// whole wallet's keys answer in well under it; a bigger reply is dropped, not parsed (0.18.162).
const KEYUSES_MAX_BYTES = 512 * 1024;
const HEX_ADDR = /^0x[0-9a-fA-F]{2,80}$/;      // Minima address — 0x + hex, generously bounded (hex-only, no metachars)
ipcMain.handle("mcd:keyAudit", (_e, pubkeys) => {
  const list = (Array.isArray(pubkeys) ? pubkeys : []).map(String).filter(k => HEX_KEY.test(k));
  if (!list.length) return null;
  return netfetch.fetchJson(KEYUSES_BASE + "/keyaudit?keys=" + encodeURIComponent(list.join(",")), { noRedirect: true, maxBytes: KEYUSES_MAX_BYTES });
});
ipcMain.handle("mcd:keyReuse", (_e, addrs) => {
  const list = (Array.isArray(addrs) ? addrs : []).map(String).filter(a => HEX_ADDR.test(a));
  if (!list.length) return null;
  return netfetch.fetchJson(KEYUSES_BASE + "/reuse?addrs=" + encodeURIComponent(list.join(",")), { noRedirect: true, maxBytes: KEYUSES_MAX_BYTES });
});

// minimaMail (on-chain encrypted messaging; crypto/keys live here, never in the renderer)
ipcMain.handle("mcd:mailInit", async () => { await mail.init(); return mail.myIdentity(); });
ipcMain.handle("mcd:mailSetName", (_e, n) => { mail.setName(n); return mail.myIdentity(); });
ipcMain.handle("mcd:mailAddressWords", () => require("./mailaddress").words);
ipcMain.handle("mcd:mailResolveAddress", (_e, value) => mail.resolveRecipient(value));
ipcMain.handle("mcd:mailCheckOwnBeacon", () => mail.checkOwnBeacon());
ipcMain.handle("mcd:mailPublishAddress", (_e, key, enabled) => mail.setPublication(key, enabled === true));
ipcMain.handle("mcd:mailShare", () => mail.shareString());
ipcMain.handle("mcd:mailThreads", () => mail.threads());
ipcMain.handle("mcd:mailReadMessage", (_e, hash, id) => mail.readMessage(hash, id));
ipcMain.handle("mcd:mailThread", (_e, h) => mail.thread(h));
ipcMain.handle("mcd:mailThreadWith", (_e, peer, subject) => mail.threadWith(peer, subject));
ipcMain.handle("mcd:mailSend", (_e, to, base) => mail.sendMessage(to, base || {}));
ipcMain.handle("mcd:mailRetry", (_e, hashref, randomid) => mail.retrySend(hashref, randomid));
ipcMain.handle("mcd:mailDiscard", (_e, hashref, randomid) => mail.discardFailed(hashref, randomid));
ipcMain.handle("mcd:mailCancelWait", (_e, hashref, randomid) => mail.cancelWaiting(hashref, randomid));
ipcMain.handle("mcd:mailOutbox", () => mail.outbox());
ipcMain.handle("mcd:mailSent", () => mail.sent());
ipcMain.handle("mcd:mailStatus", () => mail.status());
ipcMain.handle("mcd:mailBackfill", () => mail.startBackfill());

// KeetChat — pubkey-addressed E2E messages over the keets transport (main/chat.js owns
// the sidecar inbox; renderer reads/writes through these only). Both node kinds.
function requireChat() {
  if (!node.keetsEnabled()) throw new Error("Keets is off.");
}
function handleChat(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    requireChat();
    return handler(event, ...args);
  });
}
handleChat("mcd:chatInit", async () => { await chat.init(); return chat.myIdentity(); });
handleChat("mcd:chatIdentity", () => chat.myIdentity());
handleChat("mcd:chatSetName", (_e, n) => { chat.setName(n); return chat.myIdentity(); });
handleChat("mcd:chatThreads", () => chat.threads());
handleChat("mcd:chatThread", (_e, pk) => chat.thread(pk));
handleChat("mcd:chatSend", (_e, to, text) => chat.send(to, text));
handleChat("mcd:chatAddContact", (_e, pk, name) => chat.addContact(pk, name));
handleChat("mcd:chatRenameContact", (_e, pk, name) => chat.renameContact(pk, name));
handleChat("mcd:chatRemoveContact", (_e, pk) => chat.removeContact(pk));
handleChat("mcd:chatStatus", () => chat.status());
handleChat("mcd:chatMedia", (_e, ref, force, sender) => { if (typeof ref !== "string" || ref.length > 620 || !/^keets:\/\/[A-Za-z0-9._~\/?=&%-]+$/.test(ref)) throw new Error("bad media ref"); return chat.fetchMedia(ref, force === true, sender); });   // checked here too (0.18.327); chat.fetchMedia checks it whole
handleChat("mcd:chatSendPayment", (_e, to, amount, token) => chat.sendPayment(to, amount, token));
handleChat("mcd:chatRequestPayAddr", (_e, to) => chat.requestPayAddr(to));
handleChat("mcd:chatPayAddr", (_e, to) => chat.payAddrOf(to));
handleChat("mcd:chatSendImage", async (_e, to) => {
  const r = await dialog.showOpenDialog(win, { title: "Send a photo",
    filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp"] }], properties: ["openFile"] });
  if (r.canceled || !r.filePaths.length) return null;
  requireChat();
  return chat.sendImageFile(to, r.filePaths[0]);
});
ipcMain.handle("mcd:mailPay", (_e, to, payaddr, amount, tokenid, tokenname, memo, subject) => mail.pay(to, payaddr, amount, tokenid, tokenname, memo, subject));
ipcMain.handle("mcd:mailRequestPayaddr", (_e, peer) => mail.requestPayaddr(peer));
ipcMain.handle("mcd:mailResolvePayaddr", (_e, peer) => mail.resolvePayaddr(peer));
ipcMain.handle("mcd:mailReceivingAddr", () => mail.myReceivingAddress());
ipcMain.handle("mcd:mailContacts", () => mail.contacts());
ipcMain.handle("mcd:mailAddContact", (_e, share, name) => mail.addContact(share, name));
ipcMain.handle("mcd:mailRenameContact", (_e, peer, name) => mail.renameContact(peer, name));
ipcMain.handle("mcd:mailRemoveContact", (_e, peer) => mail.removeContact(peer));
ipcMain.handle("mcd:mailDeleteThread", (_e, hashref) => mail.deleteThread(hashref));
ipcMain.handle("mcd:mailArchivedThreads", () => mail.archivedThreads());
ipcMain.handle("mcd:mailSetArchived", (_e, hashref, on) => mail.setArchived(hashref, on));
ipcMain.handle("mcd:mailScan", () => mail.scan());
ipcMain.handle("mcd:mailInvalidate", () => { mail.invalidateIdentity(); return true; });

// ---- miniMall (shop) ----
ipcMain.handle("mcd:shopInit", async () => { await shop.init(); return shop.myIdentity(); });
ipcMain.handle("mcd:shopVendorCard", async () => { await shop.init(); return shop.vendorCard(); });
ipcMain.handle("mcd:shopMyShops", () => shop.myShops());
ipcMain.handle("mcd:shopSave", (_e, cfg) => shop.saveShop(cfg));
ipcMain.handle("mcd:shopDelete", (_e, shopId) => shop.deleteShop(shopId));
ipcMain.handle("mcd:shopOrders", () => shop.ordersList());
ipcMain.handle("mcd:shopOrder", (_e, ref) => shop.orderDetail(ref));
ipcMain.handle("mcd:shopNewCount", () => shop.newOrderCount());
ipcMain.handle("mcd:shopScanState", () => shop.scanState());
ipcMain.handle("mcd:shopDismissUnread", () => shop.dismissUnread());   // the unread notice, seen (0.18.277)
ipcMain.handle("mcd:shopPlaceOrder", (_e, shopCfg, items, total, shipping, delivery, note) => shop.placeOrder(shopCfg, items, total, shipping, delivery, note));
ipcMain.handle("mcd:shopRetryPay", (_e, ref) => shop.retryPayment(ref));
ipcMain.handle("mcd:shopNotSent", (_e, ref) => shop.paymentNotSent(ref));   // the buyer checked their History: the uncertain payment was not sent
ipcMain.handle("mcd:shopAdvance", (_e, ref, status) => shop.advanceStatus(ref, status));
ipcMain.handle("mcd:shopVendorCheck", (_e, ref) => shop.vendorCheck(ref));   // the vendor checked an unmatched order by hand
ipcMain.handle("mcd:shopReply", (_e, ref, text) => shop.reply(ref, text));
ipcMain.handle("mcd:shopScan", () => shop.scanOnce());
ipcMain.handle("mcd:shopInvalidate", () => { shop.invalidateIdentity(); return true; });
// Chat backup (.kbak) — the same file the bears write (apks/base ChatBackup.java): keets keypair +
// every chat contact and message. The keypair never reaches the renderer; addresses travel IN FULL.
const chatbackup = require("./chatbackup");
const chatStore = require("./chat-store");
let pendingChatBackup = null;
const keetsKeypairFile = () => path.join(node.dataDir(), "keets", "keypair");
ipcMain.handle("mcd:chatExportBackup", async (_e, pass) => {
  if (typeof pass !== "string" || pass.length < 8) throw new Error("Use a password of at least 8 characters.");
  let keypair = null;
  try { keypair = fs.readFileSync(keetsKeypairFile()); } catch (e) { /* keets never ran: chats only */ }
  try { if (node.keetsEnabled()) await chat.init(); } catch (e) { /* node down: the manifest's address stays blank */ }
  const all = chatStore.all(), payaddr = {};
  for (const [k, v] of Object.entries(all.meta)) if (k.startsWith("payaddr:")) payaddr[k.slice(8)] = v;
  const file = chatbackup.exportBackup(pass, { keypair, keetsPubkey: chat.myIdentity().pubkey, chatName: all.meta.myname || "",
    contacts: all.contacts, messages: all.messages, payaddr });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const r = await dialog.showSaveDialog(win, { defaultPath: "keets-chat-backup-" + stamp + ".kbak", filters: [{ name: "Chat backup", extensions: ["kbak"] }] });
  if (r.canceled || !r.filePath) return { canceled: true };
  fs.writeFileSync(r.filePath, file);
  return { canceled: false, path: r.filePath, contacts: all.contacts.length, messages: all.messages.length };
});
ipcMain.handle("mcd:chatOpenBackup", async (_e, pass) => {
  if (typeof pass !== "string" || !pass) throw new Error("Enter the backup's password.");
  const r = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "Chat backup", extensions: ["kbak"] }, { name: "All files", extensions: ["*"] }] });
  if (r.canceled || !r.filePaths.length) return { canceled: true };
  if (fs.statSync(r.filePaths[0]).size > chatbackup.MAX_FILE) throw new Error("That file is too large to be a chat backup.");
  let opened;
  try { opened = chatbackup.openBackup(pass, fs.readFileSync(r.filePaths[0])); }
  catch (e) { throw new Error(e.message === "BAD_PASSWORD" ? "Wrong password, or this is not a chat backup." : e.message); }
  pendingChatBackup = opened;
  try { if (node.keetsEnabled()) await chat.init(); } catch (e) { /* node down */ }
  return { canceled: false, keetsPubkey: opened.manifest.keetsPubkey || "", maxAddress: opened.manifest.maxAddress || "",
    current: chat.myIdentity().pubkey, contacts: opened.contacts.length, messages: opened.messages.length, hasMax: opened.hasMax };
});
ipcMain.handle("mcd:chatApplyBackup", async () => {
  const b = pendingChatBackup;
  if (!b) throw new Error("Open the backup again.");
  return stopping(async () => {   // main's own question when anything is in flight (0.18.223); the backup stays open after a no
    pendingChatBackup = null;
    // The sidecar reads its keypair only at spawn: stop the node, write, start.
    chat.stopLoop();
    await node.stop();
    if (b.keypair) {
      fs.mkdirSync(path.dirname(keetsKeypairFile()), { recursive: true });
      const tmp = keetsKeypairFile() + ".restore";
      fs.writeFileSync(tmp, b.keypair, { mode: 0o600 });
      fs.renameSync(tmp, keetsKeypairFile());
    }
    const payaddr = {};
    for (const c of b.contacts) if (c.payaddr) payaddr[c.pubkey] = c.payaddr;
    chatStore.mergeBackup(b.contacts, b.messages, payaddr, b.manifest.chatName || "");
    chat.forgetIdentity();
    await node.start();   // status "running" restarts the chat loop
    return true;
  });
});

// backup: keys stay in main; the renderer only supplies the passphrase and triggers the file dialog.
ipcMain.handle("mcd:mailExportBackup", async (_e, passphrase) => {
  if (typeof passphrase !== "string" || passphrase.length < 8) throw new Error("Use a passphrase of at least 8 characters.");
  const enc = await mail.exportBackup(passphrase);   // throws before any dialog if the identity isn't ready
  const r = await dialog.showSaveDialog(win, { defaultPath: "minimamail-backup.json", filters: [{ name: "minimaMail backup", extensions: ["json"] }] });
  if (r.canceled || !r.filePath) return { canceled: true };
  fs.writeFileSync(r.filePath, enc, "utf8");
  return { canceled: false, path: r.filePath };
});
ipcMain.handle("mcd:mailImportBackup", async (_e, passphrase) => {
  if (typeof passphrase !== "string" || passphrase.length < 1) throw new Error("Enter the backup passphrase.");
  const r = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "minimaMail backup", extensions: ["json"] }] });
  if (r.canceled || !r.filePaths.length) return { canceled: true };
  const json = fs.readFileSync(r.filePaths[0], "utf8");
  const id = await mail.importBackup(passphrase, json);   // throws on wrong passphrase / bad file
  return { canceled: false, identity: id };
});

// forward mail updates to the window; start the scan loop once the node is running
mail.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:mail"); });
// OS notification on a fresh incoming message when the window isn't focused (mirrors the native "New mail")
mail.emitter.on("incoming", (info) => {
  try {
    if (!info || (win && !win.isDestroyed() && win.isFocused())) return;
    const who = info.name || "New mail";
    const body = info.count > 1 ? info.count + " new messages" : (info.preview || "New message");
    const n = new Notification({ title: info.count > 1 ? "minimaMail" : who, body, silent: false });
    n.on("click", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
    n.show();
  } catch (e) { /* notifications are best-effort */ }
});
// KeetChat: updates -> renderer; OS notification on fresh incoming when unfocused
chat.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:chat"); });
chat.emitter.on("incoming", (info) => {
  if (!node.keetsEnabled()) return;
  try {
    if (!info || (win && !win.isDestroyed() && win.isFocused())) return;
    const title = info.count > 1 ? "KeetChat" : (info.name || "KeetChat");
    const body = info.count > 1 ? info.count + " new messages" : (info.preview || "New message");
    const n = new Notification({ title, body, silent: false });
    n.on("click", () => { if (win && !win.isDestroyed() && node.keetsEnabled()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send("mcd:chat-focus"); } });
    n.show();
  } catch (e) { /* notifications are best-effort */ }
});
// miniMall: order feed → renderer; OS notification on a new incoming order (vendor) when unfocused
shop.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:shop"); });
shop.emitter.on("incoming", (info) => {
  try {
    if (!info || (win && !win.isDestroyed() && win.isFocused())) return;
    if (info.paid) return;   // payment-matched events don't pop a toast; only new orders do
    const n = new Notification({ title: "miniMall — new order", body: (info.shopName ? info.shopName + " · " : "") + (info.amount ? info.amount + " " + (info.currency || "") : "New order"), silent: false });
    n.on("click", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
    n.show();
  } catch (e) {}
});
let mailStarted = false;
node.on("status", (s) => { if (s.state === "running" && !mailStarted) { mailStarted = true; mail.startLoop(); shop.startLoop().catch(() => {}); } });
node.on("status", chat.onNodeStatus);

// PandaPools (AMM) — read model + actions; the AMM logic is the reused MDS core (main/pandapools/*).
ipcMain.handle("mcd:ppPools", () => pandapools.pools());
ipcMain.handle("mcd:ppMyPools", () => pandapools.myPools());
ipcMain.handle("mcd:ppActivity", () => pandapools.activity());
ipcMain.handle("mcd:ppStatement", () => pandapools.statement());
ipcMain.handle("mcd:ppFeed", () => pandapools.feed());
ipcMain.handle("mcd:ppScan", () => pandapools.scanNow());
ipcMain.handle("mcd:ppQuote", (_e, tok, minimaToToken, amount) => pandapools.quoteSwap(tok, minimaToToken, amount));
ipcMain.handle("mcd:ppPairInfo", (_e, tok) => pandapools.pairInfo(tok));
ipcMain.handle("mcd:ppAggregate", () => pandapools.aggregateInfo());
ipcMain.handle("mcd:ppSwap", (_e, quoteId) => pandapools.swap(quoteId));
ipcMain.handle("mcd:ppCreate", (_e, tok, dec, x0, y0) => pandapools.createPool(tok, dec, x0, y0));
ipcMain.handle("mcd:ppCreatePreview", (_e, dec, x0, y0) => pandapools.createPreview(dec, x0, y0));
ipcMain.handle("mcd:ppMarket", () => pandapools.market());
ipcMain.handle("mcd:ppCreateAnchor", () => pandapools.createAnchor());
ipcMain.handle("mcd:ppMarketToken", () => pandapools.marketToken());
ipcMain.handle("mcd:ppDeposit", (_e, addr, addM, addT) => pandapools.deposit(addr, addM, addT));
ipcMain.handle("mcd:ppClose", (_e, addr) => pandapools.close(addr));
ipcMain.handle("mcd:ppMigrate", (_e, addr, x0, y0) => pandapools.migrate(addr, x0, y0));
ipcMain.handle("mcd:ppCollect", () => pandapools.collectToWallet());
ipcMain.handle("mcd:ppUnknown", () => pandapools.unknownOpen());   // posts whose outcome the chain has not shown yet (0.18.331)
ipcMain.handle("mcd:ppInvalidate", async () => { await pandapools.invalidate(); return true; });
ipcMain.handle("mcd:ppBackup", () => pandapools.backup());
ipcMain.handle("mcd:ppRestore", (_e, json) => pandapools.restore(json));
ipcMain.handle("mcd:ppRecoverSaved", (_e, addr) => pandapools.recoverSaved(addr));
ipcMain.handle("mcd:ppRetirePool", (_e, addr, retired) => pandapools.retirePool(addr, retired));
ipcMain.handle("mcd:ppListRetired", () => pandapools.listRetired());
ipcMain.handle("mcd:ppPendingCollect", () => pandapools.pendingCollect());
ipcMain.handle("mcd:ppArchiveSettings", (_e, url) => pandapools.archiveSettings(url));
ipcMain.handle("mcd:ppConfirmSigning", (_e, opk, attested) => pandapools.confirmSigning(opk, attested));
ipcMain.handle("mcd:ppCompleteBackupRequired",()=>pandapools.completeBackupRequired());
ipcMain.handle("mcd:ppSaveBackup", async (_e, password) => {
  return pandapools.completeBackup(password,async bytes=>{
    const r=await dialog.showSaveDialog(win,{defaultPath:'pandapools-full-'+Date.now()+'.ppbackup',filters:[{name:'Encrypted pool + node backup',extensions:['ppbackup']}]});
    if(r.canceled||!r.filePath)return {canceled:true};
    await fs.promises.writeFile(r.filePath,bytes,{mode:0o600});
    const B=require('./pandapools/combined-backup'),st=await fs.promises.stat(r.filePath);
    if(st.size!==bytes.length||await B.sha(await fs.promises.readFile(r.filePath))!==await B.sha(bytes))throw Error('BACKUP_NOT_VERIFIED: saved bytes differ. Choose another location.');
    return {canceled:false,path:r.filePath};
  });
});
ipcMain.handle("mcd:ppLoadBackup", async (_e, password, extractNode) => {
  const r=await dialog.showOpenDialog(win,{properties:['openFile'],filters:[{name:'PandaPools backup',extensions:['ppbackup','json']}]});
  if(r.canceled||!r.filePaths.length)return {canceled:true};
  const B=require('./pandapools/combined-backup'),file=r.filePaths[0],st=await fs.promises.stat(file);
  if(st.size>B.MAX_FILE)throw Error('BACKUP_TOO_LARGE');
  const bytes=await fs.promises.readFile(file);
  if(bytes.subarray(0,4).toString('ascii')!=='MVLT'){
    if(bytes.length>4*1024*1024||extractNode)throw Error('This is a legacy pool-only file; no node backup is included.');
    return {canceled:false,json:bytes.toString('utf8')};
  }
  const opened=await B.open(password,bytes);await pandapools.validateCompleteRecipes(opened.poolJson);
  if(extractNode){
    const chosen=await dialog.showSaveDialog(win,{defaultPath:'pandapools-node-recovery-'+Date.now()+'.bak',filters:[{name:'Native node backup',extensions:['bak']}]});
    if(chosen.canceled||!chosen.filePath){opened.node.fill(0);return {canceled:true};}
    try{
      await fs.promises.writeFile(chosen.filePath,opened.node,{mode:0o600});
      if((await fs.promises.stat(chosen.filePath)).size!==opened.node.length||await B.sha(await fs.promises.readFile(chosen.filePath))!==opened.manifest.nodeSha256)throw Error('NODE_EXPORT_NOT_VERIFIED');
      // Shown deliberately for the user's native restore flow, never logged or persisted as plaintext.
      return {canceled:false,nodePassword:opened.manifest.nodePassword,path:chosen.filePath};
    }finally{opened.node.fill(0);}
  }
  opened.node.fill(0);return {canceled:false,json:opened.poolJson,combined:true};
});
pandapools.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:pandapools"); });
let ppStarted = false;
let ppNodeWasDown = false;   // in-app node restart → re-fire the PandaPools service boot (hygiene sweep re-run)
node.on("status", (s) => {
  if (s.state === "running" && !ppStarted) { ppStarted = true; pandapools.startLoop(); return; }
  if (s.state !== "running" && ppStarted) { ppNodeWasDown = true; return; }
  if (s.state === "running" && ppStarted && ppNodeWasDown) { ppNodeWasDown = false; pandapools.onNodeRestarted(); }
});

// AtomiX (atomic swaps) — the reused MDS engine (main/atomix/*) in a vm; read model + actions.
ipcMain.handle("mcd:axStatus", () => atomix.status());
ipcMain.handle("mcd:axBook", () => atomix.book());
ipcMain.handle("mcd:axQuote", (_e, sell, amount, slip) => atomix.quote(sell, amount, slip));
ipcMain.handle("mcd:axSwapPreview", (_e, sell, amount, slip) => atomix.swapPreview(sell, amount, slip));
ipcMain.handle("mcd:axSwap", (_e, quoteId) => atomix.swapExecute(quoteId));
ipcMain.handle("mcd:axSwaps", () => atomix.swaps());
ipcMain.handle("mcd:axDeclines", () => atomix.declines());   // 0.18.348: takers' locks this maker did not answer
ipcMain.handle("mcd:axRefundNow", (_e, hash) => atomix.refundNow(hash));
ipcMain.handle("mcd:axExportSwaps", () => atomix.exportSwaps());
ipcMain.handle("mcd:axInspect", (_e, hash) => atomix.inspect(hash));
ipcMain.handle("mcd:axMarketHistory", () => atomix.marketHistory());
ipcMain.handle("mcd:axWallet", () => atomix.wallet());
ipcMain.handle("mcd:axCoins", () => atomix.coins());
ipcMain.handle("mcd:axSendMax", (_e, asset) => atomix.sendMax(asset));
ipcMain.handle("mcd:axSendReview", (_e, asset, to, amt) => atomix.sendReview(asset, to, amt));
// confirmRepeat (0.18.348): the hash of an earlier attempt of the SAME transfer that MAY have gone out, confirmed by the user
ipcMain.handle("mcd:axSend", (_e, asset, to, amt, reviewedWei, confirmRepeat) => atomix.sendExecute(asset, to, amt, reviewedWei, typeof confirmRepeat === "string" ? confirmRepeat.slice(0, 70) : undefined));
ipcMain.handle("mcd:axMakerCfg", () => atomix.makerCfg());
ipcMain.handle("mcd:axMakerPreview", (_e, cfg, manual) => atomix.makerPreview(cfg, manual));
ipcMain.handle("mcd:axMakerSave", (_e, cfg, manual) => atomix.makerSave(cfg, manual));
ipcMain.handle("mcd:axMakerPublish", () => atomix.makerPublish());
ipcMain.handle("mcd:axMakerWithdraw", () => atomix.makerWithdraw());
ipcMain.handle("mcd:axSwitchCurrency", (_e, key) => atomix.switchCurrency(key));
ipcMain.handle("mcd:axOtc", () => atomix.otc());
ipcMain.handle("mcd:axOtcGoLive", (_e, sell, buy) => atomix.otcGoLive(sell, buy));
ipcMain.handle("mcd:axOtcWithdraw", () => atomix.otcWithdraw());
ipcMain.handle("mcd:axOtcPropose", (_e, lp, side, amount, price) => atomix.otcPropose(lp, side, amount, price));
ipcMain.handle("mcd:axOtcDeal", (_e, ref, action, amount, price) => atomix.otcDealAction(ref, action, amount, price));
ipcMain.handle("mcd:axInvalidate", () => { atomix.invalidate(); return true; });
atomix.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:atomix"); });
atomix.emitter.on("notify", (msg) => {   // settlement/OTC milestones — OS notification when the app isn't focused
  try {
    if (win && !win.isDestroyed() && win.isFocused()) return;
    const n = new Notification({ title: "AtomiX", body: String(msg), silent: false });
    n.on("click", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
    n.show();
  } catch (e) { /* best-effort */ }
});
let axStarted = false;
node.on("status", (s) => { if (s.state === "running" && !axStarted) { axStarted = true; atomix.startLoop(); } });

// ETH Wallet — a standalone full-parity ERC20 wallet on the SAME seed-derived address, reusing the AtomiX engine.
ipcMain.handle("mcd:ewStatus", () => ethwallet.status());
ipcMain.handle("mcd:ewBalances", () => ethwallet.balances());
ipcMain.handle("mcd:ewTokens", () => ethwallet.tokens());
ipcMain.handle("mcd:ewAddToken", (_e, addr) => ethwallet.addToken(addr));
ipcMain.handle("mcd:ewRemoveToken", (_e, addr) => ethwallet.removeToken(addr));
ipcMain.handle("mcd:ewSendMax", (_e, asset) => ethwallet.sendMax(asset));
ipcMain.handle("mcd:ewSendReview", (_e, asset, to, amt) => ethwallet.sendReview(asset, to, amt));
ipcMain.handle("mcd:ewSend", (_e, asset, to, amt, tier, reviewedWei, confirmRepeat) => ethwallet.sendExecute(asset, to, amt, tier, reviewedWei, typeof confirmRepeat === "string" ? confirmRepeat.slice(0, 70) : undefined));
// The seed phrase for Settings' Reveal (0.18.165): the typed phrase and the system's prompt, both here (main/seedgate.js).
ipcMain.handle("mcd:seedReveal", (_e, typed) => { requireRunning(); return require("./seedgate").revealSeedGated(typed, sysCheck, (c) => rpc.rpcCall(node.rpcPort(), config.rpcSecret(), c)); });
// The ETH key: the typed phrase and, where the system offers one, its own prompt, both here (main/ethwallet.js exportKeyGated).
ipcMain.handle("mcd:ewExportKey", (_e, typed) => ethwallet.exportKeyGated(typed, sysCheck));
ipcMain.handle("mcd:ewSetRpc", (_e, url) => ethwallet.setRpc(url));
ethwallet.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:ethwallet"); });


// Vestr (token vesting)
ipcMain.handle("mcd:vestrStatus", () => vestr.status());
ipcMain.handle("mcd:vestrList", () => vestr.list());
ipcMain.handle("mcd:vestrTokens", () => vestr.tokens());
ipcMain.handle("mcd:vestrMyAddress", () => vestr.myAddress());
ipcMain.handle("mcd:vestrCreate", (_e, opts) => vestr.create(opts));
ipcMain.handle("mcd:vestrCollect", (_e, coinid, burn) => vestr.collect(coinid, burn));
ipcMain.handle("mcd:vestrCalculate", (_e, amount, startMs, endMs, graceHours) => vestr.calculate(amount, startMs, endMs, graceHours));
vestr.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:vestr"); });
let vestrStarted = false;
node.on("status", (s) => { if (s.state === "running" && !vestrStarted) { vestrStarted = true; vestr.startLoop(); } });

// Web Wallet (local, megammr-gated). All node I/O + fund logic lives in webwallet.js; the seed reaches only
// the local node over loopback. `wwEnableMegammr` sets the -megammr param and restarts (the tab's warning CTA).
ipcMain.handle("mcd:wwMegammr", () => webwallet.isMegammr());
ipcMain.handle("mcd:wwDerive", (_e, seed) => webwallet.derive(seed));
ipcMain.handle("mcd:wwRead", (_e, address, nodeSeed) => webwallet.read(address, nodeSeed));
ipcMain.handle("mcd:wwKeyuses", (_e, address) => webwallet.keyusesInfo(address));
ipcMain.handle("mcd:wwAckKeyuses", (_e, address, count) => webwallet.ackKeyuses(address, count));
// the chain's key-use figure, read here with the same pinned, no-redirect, bounded fetch as the window's audit (0.18.262): a damaged
// count is confirmed again only at or above it
const keyuses = require("./keyuses");
webwallet.setOnchain((pk) => keyuses.onchainUses(pk, (url) => netfetch.fetchJson(url, { noRedirect: true, maxBytes: keyuses.MAX_BODY_BYTES })));
ipcMain.handle("mcd:wwSend", (_e, opts) => webwallet.send(opts));
ipcMain.handle("mcd:wwEnableMegammr", async () => {
  return stopping(async () => {   // main's own question when anything is in flight (0.18.223)
    const c = config.load();
    config.save({ params: Object.assign({}, c.params, { megammr: true }) });
    await node.restart();
    return node.snapshot();
  });
});
webwallet.emitter.on("update", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:webwallet"); });

ipcMain.handle("mcd:histGet", (_e, limit) => histDb.all(limit));
ipcMain.handle("mcd:histAdd", (_e, rows) => histDb.merge(Array.isArray(rows) ? rows : []));
ipcMain.handle("mcd:histClear", async () => { await histDb.clear(); return true; });
ipcMain.handle("mcd:histQuery", (_e, filters) => histDb.query(filters || {}));
ipcMain.handle("mcd:histTokens", () => histDb.tokens());
ipcMain.handle("mcd:histStats", () => histDb.stats());
ipcMain.handle("mcd:exportCsv", async (_e, text, name) => {
  const r = await dialog.showSaveDialog(win, {
    defaultPath: name || "minima-history.csv",
    filters: [{ name: "CSV", extensions: ["csv"] }]
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(text == null ? "" : text), "utf8");
  return r.filePath;
});

// miniMall: export a .shop bundle (save dialog) / import one (open dialog → parsed JSON)
ipcMain.handle("mcd:shopExport", async (_e, json, name) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: (name || "shop") + ".shop", filters: [{ name: "miniMall shop", extensions: ["shop"] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(json == null ? "" : json), "utf8");
  return r.filePath;
});
ipcMain.handle("mcd:shopImport", async () => {
  const r = await dialog.showOpenDialog(win, { properties: ["openFile"], filters: [{ name: "miniMall shop", extensions: ["shop", "json"] }] });
  if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
  let cfg; try { cfg = JSON.parse(fs.readFileSync(r.filePaths[0], "utf8")); } catch (e) { throw new Error("Not a valid .shop file."); }
  return shop.checkImported(cfg);   // the vendor's file: currency and token must agree, prices plain, pictures inline or none
});

// forward node events to the window + tray
node.on("status", pushStatus);
node.on("log", () => { if (win && !win.isDestroyed()) win.webContents.send("mcd:log", node.logs.slice(-1)[0]); });

// P2P Chance was removed in 0.18.318 (a stranger's coin state could become a node command; pending an audit and a rebuild).
// Said once to a wallet that ever switched it on (casinoEnabled / casinoAgeCertified stay in config.json, as do its keychain
// secrets: nothing of it is deleted). Only what is certain from the covenant: nothing is settled for it any more.
const CASINO_CONTRACT = "0xD65ADBBB7AB5032D794B02CF5E8814C720BE3C9562CC6C07081DE41CCA665A6F";
function casinoRemovedNotice(cfg) {
  if (!cfg || cfg.casinoRemovedNoticeShown || !(cfg.casinoEnabled || cfg.casinoAgeCertified)) return null;
  return { title: "minimaCore", message: "P2P Chance has been removed from minimaCore",
    detail: "It was removed to fix a security problem. It may come back after an audit.\n\n" +
      "Nothing was moved or deleted. Any offer or bet you have open stays on chain at the P2P Chance contract, and the secrets and history P2P Chance saved stay on this computer.\n\n" +
      "This app no longer cancels, renews, reveals, settles or claims P2P Chance offers and bets:\n" +
      "• An offer nobody has taken has no deadline, and until someone takes it only your key can cancel it. Another player can still take it in another P2P Chance app.\n" +
      "• Once a bet is taken, each side has a limited number of blocks to do its part (1500 for an offer made in minimaCore). If your side does not, the other side can take the whole pot.\n\n" +
      "Your coins at the contract are listed by this Terminal command:\ncoins relevant:true address:" + CASINO_CONTRACT };
}
function sayCasinoRemoved() {
  const n = casinoRemovedNotice(config.load());
  if (!n || !win || win.isDestroyed()) return;
  dialog.showMessageBox(win, Object.assign({ type: "info", buttons: ["OK"], noLink: true }, n)).then(() => config.setCasinoRemovedNoticeShown()).catch(() => {});
}

app.whenReady().then(() => {
  setupPermissions();
  createWindow();
  win.webContents.once("did-finish-load", sayCasinoRemoved);
  setupTray();
  // Only auto-boot for a FULLY onboarded user. If either the node wizard or the wallet step is unfinished
  // (incl. a stale pre-0.1.1 config with setupDone but no wallet step), the renderer runs onboarding and
  // calls nodeStart when the user finishes — otherwise the node would silently start before any choice.
  const c = config.load();
  if (c.setupDone && c.walletDone) node.start();
  if (c.openAtLogin) loginitem.apply(app, true);   // re-register every boot: survives a moved AppImage or a reinstall
  updater.start();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); else if (win) { win.show(); win.focus(); } });
});

// The node must never outlive the app: a normal quit goes through before-quit → node.stop() (graceful);
// these two are the last resort for every other way out (uncaught exception, will-quit after a failed
// stop). A SIGKILL of the app itself is what reclaimStaleNode() on the next start is for.
app.on("will-quit", () => { try { clipSecret.clearNow(); } catch (e) {} try { node.killNow(); } catch (e) {} });   // a key still on the clipboard does not outlive the app
process.on("exit", () => { try { node.killNow(); } catch (e) {} });

app.on("window-all-closed", () => { /* keep running in tray on mac; quit elsewhere */ if (process.platform !== "darwin") app.quit(); });

let quitting = false;
app.on("before-quit", async (e) => {
  try { pandapools.flush(); } catch (err) {}   // flush the debounced PandaPools store BEFORE any early-return path
  try { atomix.flush(); } catch (err) {}       // flush the debounced AtomiX swap DB (secrets are already sync-flushed)
  try { histDb.flush(); } catch (err) {}       // flush the debounced history DB too
  if (quitting) return;
  // Always go through node.stop(), even with no node process: it also releases the router port mapping,
  // which can outlive the node (e.g. the node died on its own). Both halves are bounded, so quit stays fast.
  e.preventDefault(); quitting = true;
  try { await node.stop({ appQuit: true }); } catch (err) {}
  app.quit();
});
