/*
 * app.js — the renderer. Talks to the node ONLY through window.mcd (the preload bridge → main-process RPC
 * proxy). Boot: read config → first-run node wizard, or start the node and show the wallet. The wallet drives
 * the LOCAL node's own wallet (getaddress / balance / send / consolidate), so it is self-custodial by nature.
 */
"use strict";
const api = window.mcd;   // window.mcd is exposed by preload; alias to avoid re-declaring the global
const el = (id) => document.getElementById(id);
const parlonsHelpOpen = {
  label: "Show Parlons controls",
  open: () => (el("parlonsSwitch") || el("parlonsReload") || el("parlonsBody").querySelector("webview") || el("parlonsCloudHelpOpen")).focus()
};
ParlonsCloudHelp.mount(el("parlonsCloudHelp"), el("parlonsCloudHelpOpen"), {
  routes: { desktop: parlonsHelpOpen, devices: parlonsHelpOpen, node: parlonsHelpOpen }
});
const MINIMA = "0x00";

let CFG = null;
let running = false;
let waitingForNode = false;
let activeView = "balances";
let refreshTimer = null;
// The most key uses a restore or resync may SET (0.18.273; main checks it again): 250000, well below a key's 262144 one-time uses, so the
// keys have room to sign after it (at 262143 every key signed once and then started again at leaf 0). Not a target: the usual figure is small.
const WW_KEYUSES_MAX = 250000;
const KEYUSES_TOO_HIGH = "Key uses sets how many times every key of this wallet has already signed, so it must be at least that number; a small figure is usual (the node's own default is 1000). It can be at most 250000: a figure near a key's limit of 262144 one-time uses would leave the wallet with keys that run out and then sign with one-time keys they have already used, which can lose funds.";
const KEYUSES_HELP = "⚠ Key-uses must be at least the number of signatures this seed has ever made, on any node: too low reuses one-time keys and can lose funds. The usual figure is small (the node's own default is 1000), and it can be at most 250000: a figure near a key's limit of 262144 would leave keys that run out and then repeat one-time keys.";
let RESTORE = null;          // {seed, keyuses, host} held in memory for a pending restore — NEVER persisted
let setupRestarting = false;  // the setup screen's restart was asked for: its form stays until the node really stops (0.18.250)
let postBootStarted = false; // guard: run the post-boot wallet step (new backup / restore resync) once
const ICON_CACHE = new Map();// tokenid → { icon: dataURI|null, valid: bool|null } — survives the 15s refresh
let HIST_SYNCING = false;    // guard against overlapping history syncs
let histOldestOffset = 0;    // how deep "Load older" has paged
// terminal state
let TERM_OUT = "";
const TERM_HIST = [];
let termIdx = -1;
let SUG_ITEMS = [];          // current autocomplete suggestions (from TermComplete.suggest)
let SUG_SEL = 0;             // highlighted suggestion index
const SUG_MAX = 40;          // dropdown row cap
let SEND_TOKENS = [];        // [{tokenid, name, sendable}] for the Send/Split/Consolidate token dropdowns

function tokenOptions() {
  return SEND_TOKENS.map(t => `<option value="${esc(t.tokenid)}">${esc(t.name)}${t.tokenid !== MINIMA ? " · " + short(t.tokenid, 12) : ""}</option>`).join("");
}

function labelFor(addr) { return (CFG && CFG.labels && CFG.labels[addr]) || ""; }

// Input validation — these values are interpolated into node command strings, so a stray space would let a
// pasted "address" inject extra params (address:/burn:/multi:) into a fund-moving `send`. Reject anything that
// isn't a clean address / amount / tokenid before building any command.
function validAddr(a) { return /^(0x|Mx)[0-9A-Za-z]+$/.test(a); }
function validAmt(a) { return /^[0-9]*\.?[0-9]+$/.test(a) && parseFloat(a) > 0; }
function validTok(t) { return t === "" || t === MINIMA || /^0x[0-9A-Fa-f]+$/.test(t); }

// ---- node command (throws on transport error OR status:false) --------------
async function cmd(command) {
  const j = await api.cmd(command);
  if (!j || j.status !== true) throw new Error((j && j.error) || "command failed: " + command);
  return j.response;
}
async function tryCmd(command) { try { return await cmd(command); } catch (e) { return null; } }

// ---- ui helpers ------------------------------------------------------------
let toastTimer = null;
/**
 * toast(msg, kind, copyText)
 *
 * `copyText` is the RULE-1 escape hatch. An identifier exists to be pasted into an explorer or a support
 * ticket, and a toast is the worst place to lose one: it shows briefly, then it is gone with no second
 * surface holding the value. Txid toasts used to print `short(txid, 12)` and nothing anywhere kept the rest.
 * When copyText is given the toast becomes clickable and puts the COMPLETE string on the clipboard, and it
 * stays up longer so there is time to click it.
 */
function toast(msg, kind, copyText) {
  const t = el("toast");
  t.className = "toast" + (kind ? " " + kind : "") + (copyText ? " toast--copy" : "");
  t.textContent = msg + (copyText ? "  ⧉" : "");
  t.style.display = "";
  t.onclick = copyText ? (() => copy(copyText)) : null;
  t.title = copyText ? "Click to copy the full id" : "";
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.style.display = "none"; t.onclick = null; }, copyText ? 8000 : 3200);
}
// Copy through the MAIN process (api.clip → clipboard.writeText) — reliable regardless of window focus. The old
// navigator.clipboard.writeText rejected silently when unfocused, so the toast lied and the clipboard kept stale
// data. Await the real result and only report success when the write actually happened; fall back to the web API.
async function copy(text) {
  const s = String(text == null ? "" : text);
  let ok = false;
  try { ok = !!(await api.clip(s)); } catch (e) { ok = false; }
  if (!ok) { try { await navigator.clipboard.writeText(s); ok = true; } catch (e) { ok = false; } }
  toast(ok ? "Copied ✓" : "Copy failed — select the text and press ⌘C", ok ? "ok" : "err");
}
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function short(s) { return String(s || ""); }   // RULE 1: every caller passes an identifier (tx/coin id, address, key, state) - shown WHOLE
/**
 * idHtml(value, shown) — an identifier shown and COPYABLE IN FULL (RULE 1).
 *
 * An address, coin id or txid exists to be pasted somewhere. Rendering `0xb126…b652` with no way back to the
 * whole string destroys the only thing it was for. Where the layout genuinely cannot carry 64 characters,
 * this keeps the full value exactly one click away — data-copy holds it complete, the delegated handler in
 * boot() copies it, and the tooltip shows it. `shown` defaults to the whole value (it was 8…6 until 0.18.38).
 */
function idHtml(value, shown) {
  const v = String(value == null ? "" : value);
  if (!v) return "";
  const disp = shown || v;   // RULE 1: the whole value by default; .idcopy wraps it
  return `<span class="idcopy" data-copy="${esc(v)}" title="${esc(v)}\n(click to copy)">${esc(disp)}</span>`;
}

// ---- theme -----------------------------------------------------------------
// TERMINAL identity: dark default + light toggle. Legacy stored themes (current/original-*) → dark.
const THEMES = ["dark", "light"];
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t === "light" ? "light" : "dark");
}
function cycleTheme() {
  CFG.theme = (CFG.theme === "light") ? "dark" : "light";
  applyTheme(CFG.theme); api.saveConfig({ theme: CFG.theme });
}

// ---- boot ------------------------------------------------------------------
async function boot() {
  CFG = await api.getConfig();
  applyTheme(CFG.theme || "current");
  el("themeBtn").onclick = cycleTheme;
  el("nodePill").onclick = () => selectTab("node");
  document.querySelectorAll(".tab").forEach(b => b.onclick = () => selectTab(b.dataset.view));
  initTabScroll();
  // RULE 1, app-wide: anything rendered with a shortened identifier carries the COMPLETE value in
  // data-copy, and one click puts that complete value on the clipboard. Delegated from the document so it
  // works for every view without each render path having to remember to wire it. It REPLACES the old
  // per-view wirePpCopy (PandaPools only); running both made every PandaPools id copy twice.
  // CAPTURE phase, and it stops the event dead. A copy span can sit INSIDE a clickable row — the AtomiX depth
  // book nests one in `.ax-half[data-take]`, whose handler jumps to the Swap tab and picks a side — so
  // "copy this maker's key" was also starting a trade setup. Capture is what makes stopping it work at all:
  // on the bubble phase this listener runs LAST (document is outermost), long after the row's own handler.
  // Copy is a terminal action, so no ancestor wants the click as well.
  document.addEventListener("click", (e) => {
    const n = e.target && e.target.closest && e.target.closest("[data-copy]");
    if (n && n.dataset.copy) { e.preventDefault(); e.stopPropagation(); copy(n.dataset.copy); }
  }, true);
  api.appVersion().then(v => { const e = el("hdrVer"); if (e && v) e.textContent = "v" + v; }).catch(() => {});
  // App updates: the store feed is checked in the main process; the pill appears when a newer build exists.
  const refreshUpdatePill = async () => {
    try { const u = await api.updateStatus(); const b = el("hdrUpdate"); if (!b) return; b.hidden = !u.available; if (u.available) b.textContent = "Update " + u.version; } catch (e) {}
  };
  el("hdrUpdate").addEventListener("click", () => { selectTab("settings"); setTimeout(() => { const c = el("updCard"); if (c) c.scrollIntoView({ block: "start", behavior: "smooth" }); }, 200); });
  if (api.onOpenUpdate) api.onOpenUpdate(() => el("hdrUpdate").click());
  refreshUpdatePill(); setTimeout(refreshUpdatePill, 15_000); setInterval(refreshUpdatePill, 60_000);   // the first feed check runs ~8 s after launch

  api.onStatus(onStatus);
  api.onParlonsIncoming(() => selectTab("parlons"));
  api.onLog(appendLog);
  api.onMail(onMailUpdate);
  api.onChat(onChatUpdate);
  api.onChatFocus(focusChat);
  api.onPandapools(onPandapoolsUpdate);
  api.onAtomix(onAtomixUpdate);
  api.onEthWallet(onEthWalletUpdate);
  api.onShop(onShopUpdate);
  api.onVestr(onVestrUpdate);
  api.onWebWallet(onWebWalletUpdate);

  // Run onboarding until BOTH the node wizard and the wallet step are done. A stale pre-0.1.1 config can have
  // setupDone:true but walletDone:false (no walletMode/peersUrl) — that must still show the wizard, not skip it.
  if (!CFG.setupDone || !CFG.walletDone) { showSetup(); return; }
  waitingForNode = true;
  const s = await api.nodeStatus();
  onStatus(s);
  if (s.state === "stopped") api.nodeStart();
}

function onStatus(s) {
  const pill = el("nodePill");
  pill.dataset.state = s.state;
  let label = s.state;
  if (s.state === "running" && s.health) label = "● " + (s.health.connections || 0) + " peers"
    + (s.contribute && s.health.incoming ? " · " + s.health.incoming + " in" : "") + " · #" + (s.health.block || 0);
  else if (s.state === "starting") label = "starting…";
  else if (s.state === "error") label = "error";
  pill.textContent = label;
  if (s.health && s.health.block) {                                      // both APK-parity headers carry the tip
    PoolsPanel.setBlock(s.health.block);
    AtomixPanel.setBlock(s.health.block);
  }

  // the setup screen's restart went past main's stop guard: the node is stopping, so the progress replaces the form now (0.18.250)
  if (setupRestarting && s.state !== "running" && !el("startStat")) showStarting();
  // live progress on the starting/onboarding overlay (before the wallet is ready)
  if (el("setup").style.display !== "none" && !CFG.walletDone) updateSetupProgress(s);

  const wasRunning = running;
  running = s.state === "running";
  setChatAvailable(s.keetsEnabled === true);
  if (running && (waitingForNode || !wasRunning)) {
    waitingForNode = false;
    startRefresh();
    refreshMailBadge();
    if (CFG.walletDone) { hideSetup(); renderActive(); }
    else if (!postBootStarted) { postBootStarted = true; runPostBoot(); }
  }
  if (activeView === "node") renderNode(s);
  // The Parlons tab follows the account, not the chain: re-render on a readiness/error change only.
  if (s.parlons) {
    const sig = (s.parlons.ready ? "1" : "0") + "|" + (s.parlons.error || "") + "|" + s.state;
    if (sig !== parlonsLastSig) { parlonsLastSig = sig; renderParlons(); }
  }
  wwLastStatus = s;
  wwLiveRender();   // flip the megammr gate live after enable+restart — but NEVER rebuild the form on a routine block tick
}

// ---- first-run wizard: network + wallet presets + the FULL startup-parameter editor ----
// P is the working copy of every non-managed minima.jar flag; the presets and the advanced editor both write
// into it, and it is saved verbatim as config.params. MINIMA_PARAMS is the shared manifest (params.js).
const RESCUE_AUTO_NOTE = "On (default): when the node stops because its chain files do not load, the app copies the node's data folder aside and rebuilds the chain from the MegaMMR node below by itself, then starts the node again. Off: the Node tab offers Rebuild chain from the network instead. The MegaMMR node is also the one Resync uses.";
function showSetup() {
  el("shell").style.filter = "blur(2px)";
  const box = el("setupBody");
  const P = Object.assign({}, MINIMA_PARAMS.defaultParams(), CFG.params || {});
  const def = CFG.dataFolder || "";
  // Reopened from the Node tab to look at / tweak an already-working setup → offer a way out. On first run
  // there is nothing to go back TO (boot() forces this wizard until both are done), so no Cancel there.
  const canCancel = !!(CFG.setupDone && CFG.walletDone);
  const title = document.querySelector("#setup .modal__title");
  if (title) title.textContent = canCancel ? "Node settings" : "Set up your node";

  box.innerHTML = `
    <div class="view__desc">${canCancel
      ? "Change how your node starts. Nothing is applied until you press Apply — Cancel discards everything."
      : "Set up your node. Nothing here leaves this Mac. Every minima.jar startup parameter is editable below."}</div>

    <div class="setup-sec"><div class="setup-sec__h">Network</div>
      <label class="opt" data-net="mainnet"><b>Mainnet</b><span>Join the live Minima network — light client, syncs to the tip in seconds.</span></label>
      <label class="opt" data-net="solo"><b>Solo / test</b><span>A private local chain that auto-mines — safe for trying things out.</span></label>
      <label class="opt" data-net="custom"><b>Custom peer</b><span>Connect to a specific host:port you provide.</span></label>
      <input class="field__input" id="customPeer" placeholder="host:port" style="display:none;margin-top:4px" />
      <div class="view__desc" style="font-size:11px;margin-top:4px">A network is a preset — it fills the parameters below; tweak anything you like.</div>
    </div>

    <div class="setup-sec" id="roleSec"><div class="setup-sec__h">Network role</div>
      <label class="opt" data-role="light"><b>Light wallet — recommended</b><span>Connects out only. Fast start, minimal bandwidth.</span></label>
      <label class="opt" data-role="contribute"><b>Contribute to the network</b><span>Your node also accepts connections and helps other nodes sync. Asks your router to open your Minima port (UPnP) and keeps ~50 days of block history — a one-time extra download. Many home routers refuse or silently ignore the request, so this isn't guaranteed; you can always forward the port yourself.</span></label>
    </div>

    <div class="setup-sec" id="walletSec"><div class="setup-sec__h">Wallet</div>
      <label class="opt sel" data-w="new"><b>New wallet</b><span>Generate a fresh seed on this node. You'll back up the 24 words next.</span></label>
      <label class="opt" data-w="restore"><b>Restore from seed</b><span>Import an existing seed — 24 BIP39 words or your own passphrase — and fast-sync via MegaMMR.</span></label>
      <div id="restoreFields" style="display:none">
        <div class="field" style="margin-top:6px"><div class="field__label">Your seed phrase</div>
          <textarea class="field__input" id="rSeed" rows="3" placeholder="24 BIP39 words, or any passphrase"></textarea>
          <div class="prow__h">Any phrase is accepted (anyphrase). Enter it EXACTLY as it was created — it is case- and spacing-sensitive.</div></div>
        <div class="field"><div class="field__label">Signatures already used (key-uses)</div>
          <input class="field__input" id="rKeyuses" value="0" inputmode="numeric" /></div>
        <div class="view__desc" style="color:var(--amber)">${esc(KEYUSES_HELP)}</div>
        <div class="field"><div class="field__label">MegaMMR host (ip:port, must run -megammr)</div>
          <input class="field__input" id="rHost" value="${esc(CFG.megammrHost)}" /></div>
      </div>
    </div>

    <div class="setup-sec"><div class="setup-sec__h">Core</div>
      <div class="field"><div class="field__label">Data folder (-data / -basefolder)</div>
        <div class="seg"><input class="field__input" id="dataFolder" placeholder="(default app folder)" value="${esc(def)}" readonly />
        <button class="btn btn--outline btn--sm" id="pickFolder">Choose…</button></div></div>
      <div class="field"><div class="field__label">Minima port (-port)</div>
        <input class="field__input" id="basePort" value="${esc(CFG.basePort)}" inputmode="numeric" /></div>
      <div class="field"><div class="field__label">RPC port (-rpc)</div>
        <input class="field__input" id="rpcPort" value="${esc(CFG.rpcPortManual || "")}" placeholder="(auto: Minima port + 4)" inputmode="numeric" /></div>
    </div>

    <div class="setup-sec"><div class="setup-sec__h">Rescue node</div>
      <label class="prow"><input type="checkbox" id="pRescueAuto" ${CFG.rescueAuto !== false ? "checked" : ""}/><span class="prow__l">Rebuild a chain that does not load, by itself</span><span class="prow__h">${esc(RESCUE_AUTO_NOTE)}</span></label>
      <div class="field"><div class="field__label">MegaMMR node (host:port)</div>
        <input class="field__input" id="pRescueHost" autocomplete="off" spellcheck="false" placeholder="host:port" value="${esc(CFG.megammrHost || "")}" /></div>
    </div>

    <div class="setup-sec"><div class="setup-sec__h">All startup parameters</div>
      <div id="advParams"></div>
      <div class="setup-sec__sub" style="margin-top:10px">Additional raw arguments</div>
      <textarea class="field__input" id="extraArgs" rows="2" placeholder="e.g. -myextra value">${esc(CFG.extraArgs || "")}</textarea>
      <div class="prow__h">Appended verbatim. Quotes are respected.</div>
      <div class="setup-sec__sub" style="margin-top:12px">Managed by the app</div>
      ${MINIMA_PARAMS.MANAGED_INFO.map(m => `<div class="prow prow--managed"><span class="prow__l">-${esc(m.flag)}</span><span class="prow__note">${esc(m.note)}</span></div>`).join("")}
    </div>

    ${canCancel
      ? `<div class="seg" style="margin-top:12px">
           <button class="btn btn--outline btn--full" id="setupCancel">Cancel</button>
           <button class="btn btn--primary btn--full" id="startNode">Apply &amp; restart node</button></div>`
      : `<button class="btn btn--primary btn--full" id="startNode" style="margin-top:12px">Start node</button>`}`;

  // ---- advanced params editor (rebuilt from P so presets show through) ----
  function renderAdvanced() {
    el("advParams").innerHTML = MINIMA_PARAMS.GROUPS.map(g => `
      <div class="adv-group"><div class="adv-group__h">${esc(g.group)}</div>
      ${g.items.filter(it => !it.hidden).map(it => paramControl(it, P[it.flag])).join("")}</div>`).join("");
    el("advParams").querySelectorAll("[data-flag]").forEach(inp => {
      const f = inp.dataset.flag;
      if (inp.type === "checkbox") inp.onchange = () => { P[f] = inp.checked; };
      else inp.onchange = () => { P[f] = inp.value; };
    });
  }
  function paramControl(it, val) {
    const id = "p_" + it.flag;
    if (it.type === "bool") {
      return `<label class="prow"><input type="checkbox" id="${id}" data-flag="${esc(it.flag)}" ${val === true ? "checked" : ""}/>
        <span class="prow__l">${esc(it.label)}</span><span class="prow__h">${esc(it.help)}</span></label>`;
    }
    const isSecret = it.type === "secret";
    const shown = isSecret ? "" : (val === true || val == null ? "" : val);
    const ph = isSecret && val === true ? "•••••••• (stored — leave blank to keep)" : "";
    const type = isSecret ? "password" : (it.type === "int" ? "text" : "text");
    return `<div class="field prow"><label class="prow__l" for="${id}">${esc(it.label)}</label>
      <input class="field__input" id="${id}" type="${type}" data-flag="${esc(it.flag)}" ${isSecret ? 'data-secret="1"' : ''} ${isSecret && val === true ? 'data-set="1"' : ''} value="${esc(shown)}" placeholder="${esc(ph)}" ${it.type === "int" ? 'inputmode="numeric"' : ''}/>
      <div class="prow__h">${esc(it.help)}</div></div>`;
  }

  // ---- network preset fills the network-related params in P ----
  let net = CFG.network || "mainnet", wmode = "new", role = CFG.contribute ? "contribute" : "light";
  const walletSec = el("walletSec");
  const applyNet = (n) => {
    net = n;
    if (n === "solo") {
      Object.assign(P, { solo: true, isclient: false, mobile: false, nosyncibd: false, limitbandwidth: false,
        allowallip: false, p2pnodes: "", connect: "" });
    } else {
      Object.assign(P, { solo: false, test: false, genesis: false, allowallip: true });
      // The network-role preset owns the client/server flags (see params.js) — apply it after the network
      // preset so switching network keeps the chosen role.
      Object.assign(P, role === "contribute" ? MINIMA_PARAMS.ROLE_CONTRIBUTE : MINIMA_PARAMS.ROLE_LIGHT);
      if (n === "custom") { P.connect = el("customPeer").value.trim(); P.p2pnodes = ""; }
      else { P.p2pnodes = CFG.peersUrl || MINIMA_PARAMS.defaultParams().p2pnodes; P.connect = ""; }
    }
    box.querySelectorAll(".opt[data-net]").forEach(x => x.classList.toggle("sel", x.dataset.net === n));
    el("customPeer").style.display = n === "custom" ? "" : "none";
    walletSec.style.display = n === "solo" ? "none" : "";
    el("roleSec").style.display = n === "solo" ? "none" : "";
    renderAdvanced();
  };
  const applyRole = (r) => {
    role = r;
    box.querySelectorAll(".opt[data-role]").forEach(x => x.classList.toggle("sel", x.dataset.role === r));
    if (net !== "solo") {
      Object.assign(P, r === "contribute" ? MINIMA_PARAMS.ROLE_CONTRIBUTE : MINIMA_PARAMS.ROLE_LIGHT);
      renderAdvanced();
    }
  };
  const selectW = (w) => {
    wmode = w;
    box.querySelectorAll(".opt[data-w]").forEach(x => x.classList.toggle("sel", x.dataset.w === w));
    el("restoreFields").style.display = w === "restore" ? "" : "none";
  };
  box.querySelectorAll(".opt[data-net]").forEach(o => o.onclick = () => applyNet(o.dataset.net));
  box.querySelectorAll(".opt[data-role]").forEach(o => o.onclick = () => applyRole(o.dataset.role));
  box.querySelectorAll(".opt[data-w]").forEach(o => o.onclick = () => selectW(o.dataset.w));
  if (CFG.customConnect) el("customPeer").value = CFG.customConnect;
  el("customPeer").oninput = () => { if (net === "custom") P.connect = el("customPeer").value.trim(); };
  el("pickFolder").onclick = async () => { const f = await api.pickFolder(); if (f) el("dataFolder").value = f; };
  // Cancel is a pure discard: P is a local working copy and nothing is written outside startNode's handler,
  // so closing the overlay leaves the config and the running node untouched.
  const setupCancel = el("setupCancel");
  if (setupCancel) setupCancel.onclick = () => hideSetup();
  renderAdvanced();
  applyNet(net); applyRole(role); selectW("new");   // seed P from the network + role presets, show in editor

  el("startNode").onclick = async () => {
    const basePort = parseInt(el("basePort").value, 10) || CFG.basePort;
    const rpcPortManual = el("rpcPort").value.trim();
    if (net === "custom" && !el("customPeer").value.trim()) { toast("Enter a host:port for the custom peer."); return; }
    const solo = net === "solo";
    const walletMode = solo ? "new" : wmode;
    let host = el("pRescueHost").value.trim();   // the MegaMMR node: Rescue node's, Resync's (and a restore's, unless it names its own below)
    if (!/^[\w.\-]+:\d+$/.test(host)) { toast("The MegaMMR node must be host:port (a name or IP address, a colon, a port number).", "err"); return; }

    // A restore holds the seed + key-uses in memory only — applied by megammrsync after the node is up.
    if (walletMode === "restore") {
      // anyphrase:true → the node hashes the phrase VERBATIM (seed = SHA(raw bytes)), so pass it faithfully:
      // strip only leading/trailing whitespace (the textarea's stray newline), never collapse internal spacing
      // or change case — that would derive a DIFFERENT seed. Any non-empty phrase/length is valid.
      const seed = el("rSeed").value.trim();
      const kuText = el("rKeyuses").value.trim(), keyuses = /^\d{1,15}$/.test(kuText) ? Number(kuText) : NaN;   // digits only ("262144abc" was 262144, 0.18.269)
      host = el("rHost").value.trim() || CFG.megammrHost;
      if (!seed) { toast("Enter your seed phrase."); return; }
      if (/["\\;]/.test(seed)) { toast("This seed contains a \", \\ or ; the restore can't carry safely. Remove it or restore via the node terminal.", "err"); return; }
      if (/[\n\r\t]/.test(seed)) { toast("Remove the line breaks/tabs — enter your seed as one clean line (they change the derived wallet).", "err"); return; }
      if (!/^[\w.\-]+:\d+$/.test(host)) { toast("MegaMMR host must be ip:port.", "err"); return; }
      if (isNaN(keyuses) || keyuses < 0) { toast("Enter the key-uses count (0 if brand new)."); return; }
      if (keyuses > WW_KEYUSES_MAX) { toast(KEYUSES_TOO_HIGH, "err"); return; }
      RESTORE = { seed, keyuses, host };
    }

    // collect every advanced control into P (secret: blank + previously-set → keep marker)
    el("advParams").querySelectorAll("[data-flag]").forEach(inp => {
      const f = inp.dataset.flag;
      if (inp.type === "checkbox") { P[f] = inp.checked; return; }
      const v = inp.value.trim();
      if (inp.dataset.secret) P[f] = v ? v : (inp.dataset.set ? true : "");
      else P[f] = v;
    });

    const walletDone = solo ? true : (walletMode === "restore" ? false : !!CFG.walletDone);
    const patch = {
      setupDone: true, network: net, basePort, rpcPortManual, walletMode, walletDone,
      contribute: role === "contribute" && !solo,
      dataFolder: el("dataFolder").value || "",
      customConnect: net === "custom" ? el("customPeer").value.trim() : "",
      megammrHost: host, rescueAuto: el("pRescueAuto").checked, params: P, extraArgs: el("extraArgs").value.trim()
    };
    if (running) {   // reconfigure = restart to apply: main saves the patch only once its stop guard let the restart go (0.18.223)
      // The form stays on screen until the node really stops (0.18.250): a restart main's stop guard refused kept nothing of the
      // edits (the form was replaced by the progress before main asked). The status handler shows the progress once it stops.
      const before = CFG, btn = el("startNode"); CFG = Object.assign({}, CFG, patch);
      postBootStarted = false; setupRestarting = true; btn.disabled = true; btn.textContent = "Restarting the node…";
      try { await api.nodeRestart(patch); CFG = await api.getConfig(); }
      catch (e) {   // a refusal leaves the form and the old config; a restart that failed after the guard let it go has saved the patch and replaced the form (0.18.258)
        try { CFG = await api.getConfig(); } catch (x) { CFG = before; }
        const kept = btn.isConnected; if (kept) { btn.disabled = false; btn.textContent = "Apply & restart node"; }
        toast(ipcMsg(e) + (kept ? " Your changes are still on this screen." : ""), "err");
      }
      finally { setupRestarting = false; }
      return;
    }
    try { CFG = await api.saveConfig(patch); } catch (e) { toast(ipcMsg(e), "err"); return; }   // e.g. an -mds… extra argument (0.18.221)
    waitingForNode = true;
    postBootStarted = false;      // let the post-boot wallet step run for this (re)start
    showStarting();
    await api.nodeStart();
  };
  el("setup").style.display = "";
}
/** The reason an IPC call was refused, without Electron's "Error invoking remote method …" wrapper. */
function ipcMsg(e) { return String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""); }
function hideSetup() { el("setup").style.display = "none"; el("shell").style.filter = ""; }

// ---- starting / progress overlay -------------------------------------------
function showStarting() {
  const restore = CFG.walletMode === "restore";
  el("setupBody").innerHTML = `
    <div class="setup-progress">
      <div class="spin spin--lg"></div>
      <div class="setup-progress__title" id="startTitle">Starting your node…</div>
      <div class="view__desc" id="startSub">${restore
        ? "Booting a light client on " + esc(CFG.network) + ", then fast-syncing your seed via MegaMMR."
        : "Booting a light client and connecting to the " + esc(CFG.network) + " network."}</div>
      <div class="setup-progress__stat" id="startStat">connecting…</div>
    </div>`;
}
function updateSetupProgress(s) {
  const stat = el("startStat"); if (!stat) return;
  if (s.state === "starting") stat.textContent = "connecting…";
  else if (s.state === "running" && s.health) stat.textContent = "● " + (s.health.connections || 0) + " peers · block #" + (s.health.block || 0);
  else if (s.state === "error") { stat.textContent = "⚠ " + (s.lastError || "node error"); stat.style.color = "var(--red)"; }
}

// ---- post-boot wallet step (runs once the node is running) -----------------
function runPostBoot() { if (RESTORE) postBootRestore(); else postBootNewSeed(); }

// NEW wallet: reveal the fresh seed for backup, then done — NO resync (a new node just follows the tip).
function postBootNewSeed() {
  el("setupBody").innerHTML = `
    <div class="view__desc">Your node is live. Back up the seed that controls your funds — it never leaves this Mac and is the only way to recover your wallet.</div>
    <button class="btn btn--outline btn--full" id="revealSeed">Reveal my 24-word seed</button>
    <div class="addrbox" id="seedBox" style="display:none;white-space:normal;line-height:1.6;letter-spacing:.3px"></div>
    <label class="opt" id="seedAck" style="display:none"><input type="checkbox"/> <span style="margin:0;color:var(--text)">I've written down my 24 words and stored them safely.</span></label>
    <button class="btn btn--primary btn--full" id="newGo" style="display:none">Open my wallet</button>`;
  el("revealSeed").onclick = async () => {
    // 0.18.173: the seed comes only through the main process's gate (the typed phrase, the system's prompt where there is one)
    const typed = await showPrompt("Reveal my 24-word seed", "", "SHOW SEED", { ok: "Show the seed", message: "Anyone who sees these words controls every coin of this wallet. Only continue if you are alone. Type SHOW SEED to continue." });
    if (typed == null) return;
    let phrase = "";
    let sys = false;
    try { const r = await api.seedReveal(typed); phrase = (r && r.phrase) || ""; sys = !!(r && r.system === true); } catch (e) { const m = String((e && e.message) || ""); toast(/cancel/i.test(m) ? "Cancelled" : /SHOW SEED/.test(m) ? "Type SHOW SEED exactly to continue." : "Couldn't read the seed yet. Give the node a moment.", "err"); return; }
    if (!phrase) { toast("Couldn't read the seed yet. Give the node a moment.", "err"); return; }
    el("seedBox").style.display = ""; el("seedBox").textContent = phrase + (sys ? "" : "\n\nNo Touch ID check took place: this computer offered none, so the typed phrase and a confirmation were the only checks.");
    el("seedAck").style.display = ""; el("newGo").style.display = "";
  };
  el("newGo").onclick = async () => {
    if (!el("seedAck").querySelector("input").checked) { toast("Tick the box once you've backed up your seed."); return; }
    CFG = await api.saveConfig({ walletDone: true });
    hideSetup(); renderActive(); toast("Wallet ready ✓", "ok");
  };
  el("setup").style.display = "";
}

// RESTORE: node is up — apply the held seed via megammrsync, then done.
async function postBootRestore() {
  const { seed, keyuses, host } = RESTORE;
  el("setupBody").innerHTML = `
    <div class="setup-progress">
      <div class="spin spin--lg"></div>
      <div class="setup-progress__title">Restoring your wallet…</div>
      <div class="view__desc">Fast-syncing your seed via MegaMMR (${esc(host)}). This usually takes seconds.</div>
      <div class="setup-progress__stat" id="rStat">resyncing…</div>
    </div>`;
  el("setup").style.display = "";
  try {
    await cmd(`megammrsync action:resync host:${host} phrase:"${seed}" anyphrase:true keyuses:${keyuses}`);
    RESTORE = null;   // clear the seed from memory
    try { await api.mailInvalidate(); } catch (e) {} resetMailState(); try { await api.ppInvalidate(); } catch (e) {} resetPpState(); try { await api.axInvalidate(); } catch (e) {} resetAxState();   // seed changed → re-derive the mail identity
    CFG = await api.saveConfig({ walletDone: true, megammrHost: host });
    hideSetup(); renderActive(); toast("Wallet restored ✓", "ok");
  } catch (e) {
    const st = el("rStat"); if (st) { st.textContent = "⚠ " + e.message; st.style.color = "var(--red)"; }
    el("setupBody").insertAdjacentHTML("beforeend",
      `<button class="btn btn--primary btn--full" id="rRetry" style="margin-top:10px">Retry</button>`);
    el("rRetry").onclick = () => postBootRestore();
  }
}

// Restore a DIFFERENT seed on an already-running node (from Settings) — same megammrsync, done inline.
function showRestoreOverlay() {
  el("shell").style.filter = "blur(2px)";
  el("setupBody").innerHTML = `
    <div class="view__desc">Restore a different seed on this node — 24 BIP39 words or your own passphrase. The current wallet will be replaced by the restored one.</div>
    <div class="field"><div class="field__label">Your seed phrase</div>
      <textarea class="field__input" id="orSeed" rows="3" placeholder="24 BIP39 words, or any passphrase"></textarea>
      <div class="prow__h">Any phrase is accepted (anyphrase). Enter it EXACTLY as created — case- and spacing-sensitive.</div></div>
    <div class="field"><div class="field__label">Signatures already used (key-uses)</div>
      <input class="field__input" id="orKeyuses" value="0" inputmode="numeric" /></div>
    <div class="view__desc" style="color:var(--amber)">${esc(KEYUSES_HELP)}</div>
    <div class="field"><div class="field__label">MegaMMR host (ip:port, must run -megammr)</div>
      <input class="field__input" id="orHost" value="${esc(CFG.megammrHost)}" /></div>
    <div class="seg"><button class="btn btn--outline btn--full" id="orCancel">Cancel</button>
      <button class="btn btn--primary btn--full" id="orGo">Restore + sync</button></div>`;
  el("orCancel").onclick = () => { hideSetup(); };
  el("orGo").onclick = async () => {
    const seed = el("orSeed").value.trim();   // anyphrase: pass verbatim (see restore in showSetup)
    const kuText = el("orKeyuses").value.trim(), keyuses = /^\d{1,15}$/.test(kuText) ? Number(kuText) : NaN;   // digits only (0.18.269)
    const host = el("orHost").value.trim() || CFG.megammrHost;
    if (!seed) { toast("Enter your seed phrase."); return; }
    if (/["\\;]/.test(seed)) { toast("This seed contains a \", \\ or ; the restore can't carry safely. Remove it or restore via the node terminal.", "err"); return; }
    if (/[\n\r\t]/.test(seed)) { toast("Remove the line breaks/tabs — enter your seed as one clean line (they change the derived wallet).", "err"); return; }
    if (!/^[\w.\-]+:\d+$/.test(host)) { toast("MegaMMR host must be ip:port.", "err"); return; }
    if (isNaN(keyuses) || keyuses < 0) { toast("Enter the key-uses count (0 if brand new)."); return; }
    if (keyuses > WW_KEYUSES_MAX) { toast(KEYUSES_TOO_HIGH, "err"); return; }
    el("orGo").disabled = true; el("orGo").textContent = "Restoring…";
    try {
      await cmd(`megammrsync action:resync host:${host} phrase:"${seed}" anyphrase:true keyuses:${keyuses}`);
      try { await api.mailInvalidate(); } catch (e) {} resetMailState(); try { await api.ppInvalidate(); } catch (e) {} resetPpState(); try { await api.axInvalidate(); } catch (e) {} resetAxState();   // seed changed → re-derive the mail identity
      CFG = await api.saveConfig({ megammrHost: host });
      hideSetup(); renderActive(); toast("Wallet restored ✓", "ok");
    } catch (e) { toast("Restore failed: " + e.message, "err"); el("orGo").disabled = false; el("orGo").textContent = "Restore + sync"; }
  };
  el("setup").style.display = "";
}

// ---- tabs / refresh --------------------------------------------------------
function selectTab(view) {
  if (view === "chat" && el("chatTab").hidden) return;
  // Auto-lock the Web Wallet when navigating away — never leave the seed in renderer memory on another tab.
  if (activeView === "webwallet" && view !== "webwallet" && typeof wwLock === "function") wwLock();
  activeView = view;
  const active = document.querySelector('.tab[data-view="' + view + '"]');
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("tab--active", b.dataset.view === view));
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("view--active", v.id === "view-" + view));
  positionTabInk();
  // Bring the active tab into view when the row is scrolled (block:nearest so the page never scrolls).
  if (active) { try { active.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }); } catch (e) { active.scrollIntoView(); } setTimeout(updateTabScroll, 250); }
  renderActive();
}

// ---- narrow-width tab scrolling: fades + arrow chips + wheel, since all 10 tabs can overflow at 440px ----
function updateTabScroll() {
  const tabs = el("tabs"), wrap = el("tabsWrap");
  if (!tabs || !wrap) return;
  const max = tabs.scrollWidth - tabs.clientWidth;
  wrap.classList.toggle("can-l", tabs.scrollLeft > 1);
  wrap.classList.toggle("can-r", tabs.scrollLeft < max - 1);
  el("tabsArrowL").hidden = !wrap.classList.contains("can-l");
  el("tabsArrowR").hidden = !wrap.classList.contains("can-r");
  positionTabInk();
}
// Sliding orange underline that tracks the active tab in the horizontal strip. In the wide
// nav-rail (>=900px) the active marker is a CSS inset-shadow bar instead, so the ink hides.
function positionTabInk() {
  const tabs = el("tabs");
  if (!tabs) return;
  const ink = tabs.querySelector(".tab-ink");
  if (!ink) return;
  const active = tabs.querySelector(".tab--active");
  if (!active || (window.matchMedia && window.matchMedia("(min-width: 900px)").matches)) {
    ink.style.opacity = "0";
    return;
  }
  ink.style.opacity = "1";
  ink.style.width = active.offsetWidth + "px";
  ink.style.transform = "translateX(" + active.offsetLeft + "px)";
}
function initTabScroll() {
  const tabs = el("tabs");
  if (!tabs) return;
  if (!tabs.querySelector(".tab-ink")) {
    const ink = document.createElement("div");
    ink.className = "tab-ink";
    tabs.appendChild(ink);
  }
  const by = () => Math.max(120, Math.round(tabs.clientWidth * 0.7));
  el("tabsArrowL").onclick = () => tabs.scrollBy({ left: -by(), behavior: "smooth" });
  el("tabsArrowR").onclick = () => tabs.scrollBy({ left: by(), behavior: "smooth" });
  // Vertical mouse-wheel → horizontal scroll (trackpads already scroll sideways; this covers a plain wheel).
  tabs.addEventListener("wheel", (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && tabs.scrollWidth > tabs.clientWidth) {
      tabs.scrollLeft += e.deltaY; e.preventDefault();
    }
  }, { passive: false });
  tabs.addEventListener("scroll", updateTabScroll, { passive: true });
  window.addEventListener("resize", updateTabScroll);
  updateTabScroll();
  // Manrope/Geist load async → tab widths change after first paint; reposition the ink once they settle.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(positionTabInk);
}
// ===================== Web Wallet (local, MegaMMR-gated) =====================
// Access a wallet straight from a seed phrase, backed by the LOCAL -megammr node. The seed is passed to main
// only for loopback signing (keys genkey → sendfrom on 127.0.0.1) and is never persisted. Held here in memory
// while unlocked; cleared on Lock. See main/webwallet.js for the fund-critical send + keyuses handling.
let wwLastStatus = null, wwSeed = null, wwAddr = null, wwBal = [], wwKu = null, wwArmed = false, wwKuSuggest = null, wwMode = null;   // wwKuSuggest: the chain's figure for this key once the user asked for it; null = not read
// The wallets (by address) whose last send's status is UNKNOWN. NOT cleared by Lock or by leaving the screen (0.18.155:
// locking and unlocking again offered Send at once, with the possible first payment unchecked): only "I've checked"
// clears one. In memory, as everything on this screen: a restart of the app starts clean.
const WW_UNKNOWN = new Set();
function wwUnknown(address, set) {
  const k = String(address || "").toLowerCase(); if (!k) return false;
  if (set === true) WW_UNKNOWN.add(k); else if (set === false) WW_UNKNOWN.delete(k);
  return WW_UNKNOWN.has(k);
}

// The 4 render "modes". A LIVE update (block tick / status push) must ONLY re-render when the mode CHANGES —
// re-rendering the same mode rebuilds the panel and WIPES whatever the user is typing (the seed textarea, the send
// form). User-initiated calls (tab select, unlock, refresh, lock, send) call renderWebWallet() directly instead.
function currentWwMode() { if (!running) return "waiting"; if (!wwMegammrOn()) return "gate"; if (!wwSeed || !wwAddr) return "unlock"; return "wallet"; }
function wwLiveRender() { if (activeView === "webwallet" && currentWwMode() !== wwMode) renderWebWallet(); }
function onWebWalletUpdate() { wwLiveRender(); }
function wwLock() { wwSeed = null; wwAddr = null; wwBal = []; wwKu = null; wwArmed = false; wwKuSuggest = null; }
/** One key's on-chain uses from the audit service's answer: the larger of its spend blocks and spent coins, for a row of
 *  THIS key with whole-number counts. → a whole number, or null when it was not read (never 0 for "unknown"). */
function wwOnchainUses(resp, publicKey) {
  const rows = resp && Array.isArray(resp.keys) ? resp.keys : [], pk = String(publicKey || "").toUpperCase();
  const row = rows.find(u => u && String(u.publickey || "").toUpperCase() === pk);
  const whole = (v) => (typeof v === "number" ? (Number.isSafeInteger(v) && v >= 0 ? v : null) : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : null);
  if (!pk || !row) return null;
  const a = whole(row.spend_blocks), b = whole(row.spent_coins);
  return a == null || b == null ? null : Math.max(a, b);
}
/** The figure recorded when the user confirms the key uses: what they typed, never below the chain's. null (REFUSE) while
 *  the chain's figure is unread: a count that is too low signs with a one-time key a second time. */
function wwConfirmUses(typed, onchain) {
  if (typeof onchain !== "number" || !Number.isSafeInteger(onchain) || onchain < 0) return null;
  const t = String(typed == null ? "" : typed).trim(), n = /^\d{1,15}$/.test(t) ? Number(t) : 0;   // digits only, never floored (0.18.272): Confirm refuses anything else first
  return Math.max(n, onchain);
}
/** A token's label (0.18.158): Minima and the one MxUSD by their ids; any other token by its own name, with what cannot be
 *  seen taken out (control, format and zero-width characters), AND its whole token id beside it, so that a name made to
 *  read as another token's is told apart by the id. A name that reads as Minima or MxUSD, or is only the start of the id,
 *  is not shown: the id alone is. */
const MXUSD_TOKENID = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
function tokLabel(tid, name) {
  const t = String(tid == null ? "" : tid);
  if (t === "0x00") return "MINIMA";
  if (t.toUpperCase() === MXUSD_TOKENID.toUpperCase()) return "MxUSD";
  const n = String(name == null ? "" : name).replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "").replace(/\s+/g, " ").trim();
  return n && !t.startsWith(n) && !/^(minima|mxusdt?|usdt)$/i.test(n) ? n + " (token " + t + ")" : t;
}
function wwMegammrOn() { return !!(wwLastStatus && wwLastStatus.health && wwLastStatus.health.megammr); }

async function renderWebWallet() {
  const body = el("webwalletBody");
  wwMode = currentWwMode();   // record what we're about to render, so wwLiveRender only re-renders on a real change
  if (!running) { body.innerHTML = `<div class="view__title">Web Wallet</div><div class="card"><div class="view__desc">Waiting for the node…</div></div>`; return; }
  if (!wwMegammrOn()) return renderWwGate(body);
  if (!wwSeed || !wwAddr) return renderWwUnlock(body);
  return renderWwWallet(body);
}

function renderWwGate(body) {
  body.innerHTML = `
    <div class="view__title">Web Wallet</div>
    <div class="card">
      <div class="view__desc"><b>A MegaMMR node is required.</b> The Web Wallet accesses a wallet from its seed
        phrase, so the node must keep the full MegaMMR to serve coin data + proofs for your wallet's addresses.</div>
      <div class="view__desc" style="opacity:.8">Enabling MegaMMR restarts the node and grows the node data over
        time. This is a one-time change.</div>
      <button class="btn btn--outline btn--full" id="wwEnableBtn">Enable MegaMMR &amp; restart node</button>
    </div>`;
  el("wwEnableBtn").addEventListener("click", async () => {
    const b = el("wwEnableBtn"); b.disabled = true; b.textContent = "Restarting node…";
    try { await api.wwEnableMegammr(); toast("MegaMMR enabled — node restarting", "ok"); }
    catch (e) { toast("Could not enable MegaMMR: " + ipcMsg(e), "err"); b.disabled = false; b.textContent = "Enable MegaMMR & restart node"; }
  });
}

function renderWwUnlock(body) {
  body.innerHTML = `
    <div class="view__title">Web Wallet</div>
    <div class="card" style="border-color:var(--accent)">
      <div class="view__desc"><b>Runs entirely on this computer.</b> Your seed is sent only to your own local node
        (127.0.0.1) to derive keys and sign — it never leaves this machine and is never saved.
        <br><b>Never type your seed into a website Web Wallet</b> — a hosted site can steal it (that has drained wallets).</div>
    </div>
    <div class="card">
      <div class="field"><div class="field__label">Seed phrase</div>
        <textarea class="field__input" id="wwSeedIn" rows="3" placeholder="24 words, or your own passphrase" autocomplete="off" spellcheck="false"></textarea>
        <div class="prow__h">Any phrase is accepted (anyphrase). Enter it EXACTLY as created — it is case- and spacing-sensitive.</div></div>
      <button class="btn btn--outline btn--full" id="wwUnlockBtn">Unlock wallet</button>
    </div>`;
  el("wwUnlockBtn").addEventListener("click", async () => {
    // Pass the phrase VERBATIM (only trim leading/trailing whitespace) — the node hashes it faithfully, so
    // lowercasing/collapsing would derive a DIFFERENT wallet. Mirror the restore flow's guard (app.js:2784).
    const seed = String(el("wwSeedIn").value || "").trim();
    if (!seed) { toast("Enter your seed phrase.", "err"); return; }
    if (/["\\;\n\r\t]/.test(seed)) { toast("Seed has a \", \\, ; or line break the command can't carry — enter it as one clean line.", "err"); return; }
    const b = el("wwUnlockBtn"); b.disabled = true; b.textContent = "Deriving…";
    try {
      wwAddr = await api.wwDerive(seed);
      wwSeed = seed;
      wwKu = await api.wwKeyuses(wwAddr.address).catch(() => ({ keyuses: 0, ack: false }));
      // Nothing leaves this computer at unlock (0.18.156: the public key used to be sent to the audit service here, by
      // itself). The on-chain key uses are read when the user clicks Check on-chain or Confirm, and Confirm refuses
      // while they are unread, so the figure is never a bare 0 for a key that has already signed elsewhere.
      wwKuSuggest = null;
      wwBal = await api.wwRead(wwAddr.address, wwAddr.isNodeSeed).catch(() => []);
      el("wwSeedIn").value = "";
      renderWebWallet();
    } catch (e) {
      toast((e && e.message) || "Could not unlock", "err");
      b.disabled = false; b.textContent = "Unlock wallet";
    }
  });
}

function renderWwWallet(body) {
  const a = wwAddr, ku = wwKu || { keyuses: 0, ack: false };
  const recv = a.miniaddress || a.address;
  let qrHtml = "";
  try { if (typeof qrcode !== "undefined") { const qr = qrcode(0, "M"); qr.addData(recv); qr.make(); qrHtml = `<div style="background:#fff;padding:8px;border-radius:8px;width:fit-content;margin:6px auto">${qr.createImgTag(4, 6)}</div>`; } } catch (e) {}

  // Match the original webWallet EXACTLY: display `confirmed`, and append "/<unconfirmed>" only when there is a
  // pending amount. It never shows `sendable` — a foreign megammr seed reports sendable:0 (the node holds none of its
  // keys) even though the coins are real and spendable via sendfrom, so showing sendable made a 655k wallet read "0".
  const balRows = (wwBal.length ? wwBal : []).map(b =>
    `<div class="card" style="display:flex;justify-content:space-between;align-items:center;margin:6px 0">
       <span>${esc(tokLabel(b.tokenid, b.name))}</span>
       <span style="font-family:var(--mono,monospace)">${esc(b.confirmed)}${
         (b.unconfirmed && String(b.unconfirmed) !== "0") ? `<small style="opacity:.6"> / ${esc(b.unconfirmed)}</small>` : ""}</span>
     </div>`).join("") || `<div class="view__desc">No balance yet for this wallet.</div>`;

  const tokOpts = (wwBal.length ? wwBal : [{ tokenid: "0x00", name: "MINIMA" }])
    .map(b => `<option value="${esc(b.tokenid)}">${esc(tokLabel(b.tokenid, b.name))}</option>`).join("");

  const kuDefault = Math.max(Number(ku.keyuses) || 0, wwKuSuggest == null ? 0 : wwKuSuggest);
  const kuPanel = a.isNodeSeed
    ? `<div class="view__desc">This is <b>your node's own wallet</b> — showing your full balance across every address. Sends go through the node, which selects coins and manages your signing keys automatically.</div>`
    : (ku.ack
    ? `<div class="view__desc">Key-uses confirmed: next signing index <b>${esc(String(ku.keyuses))}</b>. <a href="#" id="wwKuEdit">change</a></div>`
    : `<div class="card" style="border-color:var(--accent)">
         <div class="view__desc"><b>Confirm key-uses before sending.</b> How many payments has this wallet ALREADY made
           anywhere (0 for a brand-new seed)? Over-estimating uses up one-time signing keys and is safe only up to 262143, the last one a key of this wallet has; <b>under-estimating can reuse a signing key and
           lose your funds</b>.${wwKuSuggest != null ? ` <b>The chain shows ${esc(String(wwKuSuggest))} so far.</b>` : ""}</div>
         <div class="view__desc">Check on-chain and Confirm read this key's uses from the chain archive: only this wallet's public key is sent to eurobuddha.com, which reveals that key to that server. The seed stays on this computer. Confirm does not go on while that figure is unread.</div>
         <div class="field"><div class="field__label">Payments already made by this seed</div>
           <input class="field__input" id="wwKuIn" type="number" min="0" max="262143" step="1" value="${esc(String(kuDefault))}" /></div>
         <div style="display:flex;gap:8px">
           <button class="btn btn--outline" id="wwKuCheck">Check on-chain</button>
           <button class="btn btn--outline" id="wwKuConfirm">Confirm</button>
         </div>
       </div>`);

  const unknown = wwUnknown(a.address), ambigBanner = unknown
    ? `<div class="card" style="border-color:var(--accent)">
         <div class="view__desc"><b>⚠ Last send status is UNKNOWN.</b> The node didn't confirm — the payment may have
           gone through. Check <b>History</b> / your balance before sending again, or you could pay twice.</div>
         <button class="btn btn--outline" id="wwAmbigClear">I've checked — re-enable Send</button>
       </div>`
    : "";
  const sendDisabled = ((a.isNodeSeed || ku.ack) && !unknown) ? "" : "disabled";
  body.innerHTML = `
    <div class="view__title" style="display:flex;justify-content:space-between;align-items:center">
      <span>Web Wallet</span>
      <span><button class="btn btn--ghost" id="wwRefresh">Refresh</button> <button class="btn btn--ghost" id="wwLockBtn">Lock</button></span>
    </div>
    <div class="card">
      <div class="view__desc">Receive address</div>
      ${qrHtml}
      <div class="addrbox" id="wwAddrBox" title="Click to copy">${esc(recv)}</div>
    </div>
    <div class="view__desc" style="margin:10px 2px 4px">Balances</div>
    ${balRows}
    <div class="view__desc" style="margin:12px 2px 4px">Send</div>
    ${kuPanel}
    ${ambigBanner}
    <div class="card">
      <div class="field"><div class="field__label">To (address)</div>
        <input class="field__input" id="wwTo" placeholder="Mx… or 0x…" autocomplete="off" spellcheck="false" ${sendDisabled}></div>
      <div class="field"><div class="field__label">Token</div>
        <select class="field__input" id="wwTok" ${sendDisabled}>${tokOpts}</select></div>
      <div class="field"><div class="field__label">Amount</div>
        <input class="field__input" id="wwAmt" placeholder="0.0" autocomplete="off" ${sendDisabled}></div>
      <button class="btn btn--outline btn--full" id="wwSendBtn" ${sendDisabled}>Send</button>
    </div>`;

  el("wwAddrBox").addEventListener("click", () => copy(recv));
  el("wwRefresh").addEventListener("click", async () => { wwBal = await api.wwRead(a.address, a.isNodeSeed).catch(() => wwBal); renderWebWallet(); });
  el("wwLockBtn").addEventListener("click", () => { wwLock(); renderWebWallet(); toast("Wallet locked", "ok"); });
  const ambigBtn = el("wwAmbigClear"); if (ambigBtn) ambigBtn.addEventListener("click", () => { wwUnknown(wwAddr && wwAddr.address, false); renderWebWallet(); });

  if (a.isNodeSeed) {
    el("wwSendBtn").addEventListener("click", () => wwDoSend());   // node wallet: no key-uses gate, node manages keys
  } else if (!ku.ack) {
    // The chain's figure for this key, read on the user's click only (0.18.156). → a whole number, or null: not read.
    const readOnchain = async () => { let r = null; try { r = await api.keyAudit([a.publickey]); } catch (e) { r = null; } const n = wwOnchainUses(r, a.publickey); if (wwAddr === a) wwKuSuggest = n; return n; };
    el("wwKuConfirm").addEventListener("click", async () => {
      const btn = el("wwKuConfirm"), typed = el("wwKuIn").value;
      if (!/^\d{1,15}$/.test(String(typed).trim())) { toast("Enter the key uses as a whole number from 0 to 262143.", "err"); return; }   // "12.7" was floored to 12 (0.18.272)
      btn.disabled = true; btn.textContent = "Checking the chain…";
      const n = wwConfirmUses(typed, wwKuSuggest != null ? wwKuSuggest : await readOnchain());
      if (wwAddr !== a) return;                                   // locked while the chain was being read
      if (n == null) {
        // 0.18.199: said plainly (0.18.238: "could not be read", which is also true of an answer that was an error row, another key's row or not a whole count); there is no way round it (owner decision): a figure that is too low reuses a one-time key
        toast("This key's on-chain uses could not be read from the key-use service (eurobuddha.com). Nothing can be sent from this wallet until they can: a figure that is too low could lose funds. Check your connection and press Confirm again.", "err");
        if (btn.isConnected) { btn.disabled = false; btn.textContent = "Confirm"; }
        return;
      }
      try { wwKu = await api.wwAckKeyuses(a.address, n); renderWebWallet(); toast("Key-uses confirmed: " + (wwKu && Number.isSafeInteger(wwKu.keyuses) ? wwKu.keyuses : n), "ok"); }   // the figure main kept (0.18.272: it can be higher than the one sent)
      catch (e) { toast(ipcMsg(e) || "Could not save key-uses", "err"); if (btn.isConnected) { btn.disabled = false; btn.textContent = "Confirm"; } }   // main's reason (0.18.262: below the chain's figure, or the figure unread)
    });
    el("wwKuCheck").addEventListener("click", async () => {
      const btn = el("wwKuCheck"); btn.disabled = true; btn.textContent = "Checking…";
      const onchain = await readOnchain();
      if (wwAddr !== a || !btn.isConnected) return;
      if (onchain == null) toast("The on-chain uses could not be read from the key-use service (eurobuddha.com). Nothing was changed, and nothing can be sent from this wallet until they can.", "err");
      else { el("wwKuIn").value = String(wwConfirmUses(el("wwKuIn").value, onchain)); toast("On-chain uses: " + onchain + " (set as minimum)", "ok"); }
      btn.disabled = false; btn.textContent = "Check on-chain";
    });
  } else {
    const ed = el("wwKuEdit"); if (ed) ed.addEventListener("click", (ev) => { ev.preventDefault(); wwKu.ack = false; renderWebWallet(); });
    el("wwSendBtn").addEventListener("click", () => wwDoSend());
  }
}

async function wwDoSend() {
  const to = String(el("wwTo").value || "").trim();
  const amount = String(el("wwAmt").value || "").trim();
  const tokenid = el("wwTok").value;
  if (!to) { toast("Enter a recipient address", "err"); return; }
  if (!(Number(amount) > 0)) { toast("Enter a valid amount", "err"); return; }
  const btn = el("wwSendBtn");
  if (wwUnknown(wwAddr && wwAddr.address)) { toast("The last send's status is UNKNOWN. Check History and your balance, then choose \"I've checked\".", "err"); return; }
  if (!wwArmed) {   // two-tap confirm — sends are irreversible
    wwArmed = true; btn.textContent = "Tap again to confirm — irreversible";
    setTimeout(() => { if (wwArmed) { wwArmed = false; btn.textContent = "Send"; } }, 4000);
    return;
  }
  wwArmed = false; btn.disabled = true; btn.textContent = "Sending…";
  const from = wwAddr.address;   // the wallet this send leaves: the screen may be locked before the answer is here
  let r;
  try { r = await api.wwSend({ seed: wwSeed, to, amount, tokenid }); }
  catch (e) { toast((e && e.message) || "Send failed", "err"); btn.disabled = false; btn.textContent = "Send"; return; }

  if (r && r.ok) {
    toast("Sent ✓" + (r.txnid ? " " + short(r.txnid, 12) : ""), "ok", r.txnid || null);
    el("wwTo").value = ""; el("wwAmt").value = "";
    wwKu = await api.wwKeyuses(wwAddr.address).catch(() => wwKu);
    wwBal = await api.wwRead(wwAddr.address, wwAddr.isNodeSeed).catch(() => wwBal);
    renderWebWallet();
  } else if (r && r.ambiguous) {
    // M1: don't offer a one-tap retry — surface the unknown state, refresh balances, and gate re-send behind
    // an explicit "I've checked" acknowledgement (renderWwWallet shows the banner while this wallet is in WW_UNKNOWN).
    wwUnknown(from, true);
    toast(r.message || "Send status unknown — verify before retrying", "err");
    if (wwAddr) wwBal = await api.wwRead(wwAddr.address, wwAddr.isNodeSeed).catch(() => wwBal);
    renderWebWallet();
  } else {
    toast((r && r.message) || "Send failed", "err");
    btn.disabled = false; btn.textContent = "Send";
  }
}

function renderActive() {
  if (!running && activeView !== "node") { /* wallet views need the node */ }
  if (activeView === "balances") renderBalances();
  else if (activeView === "receive") renderReceive();
  else if (activeView === "send") renderSend();
  else if (activeView === "webwallet") renderWebWallet();
  else if (activeView === "mail") renderMail();
  else if (activeView === "chat") renderChat();
  else if (activeView === "pandapools") renderPandapools();
  else if (activeView === "atomix") renderAtomix();
  else if (activeView === "ethwallet") renderEthWallet();
  else if (activeView === "minimall") renderMiniMall();
  else if (activeView === "vestr") renderVestr();
  else if (activeView === "parlons") renderParlons();
  else if (activeView === "history") renderHistory();
  else if (activeView === "terminal") renderTerminal();
  else if (activeView === "logs") renderLogs();
  else if (activeView === "settings") renderSettings();
  else if (activeView === "node") api.nodeStatus().then(renderNode);
}
function startRefresh() {
  stopRefresh();
  refreshTimer = setInterval(() => { if (running && (activeView === "balances")) renderBalances(); }, 15000);
}
function stopRefresh() { if (refreshTimer) clearInterval(refreshTimer); refreshTimer = null; }

// ---- Balances --------------------------------------------------------------
async function renderBalances() {
  const host = el("balList");
  if (!running) { host.innerHTML = `<div class="spin">Waiting for the node…</div>`; return; }
  const bal = await tryCmd("balance");
  BAL_AT = Date.now();                                   // drives the "updated Ns ago" stamp
  if (!bal || !bal.length) { host.innerHTML = `<div class="card"><div class="view__desc">No coins yet. Your balance appears here once the node has synced and you hold MINIMA or tokens.</div></div>`; return; }
  BAL_BY_TID = {};
  for (const b of bal) BAL_BY_TID[b.tokenid || MINIMA] = b;
  // Consolidate only merges SPENDABLE coins (a send-to-self of signable coins) — locked/watch-only UTXOs
  // can't be touched. balance.coins counts them all, so gate the nudge on the sendable count instead: one
  // query, grouped by token. (Minima e.g. can show 14 total coins but only 5 spendable.)
  SENDABLE_COUNT = {};
  try {
    const sc = await tryCmd("coins relevant:true sendable:true") || [];
    for (const c of sc) { const t = c.tokenid || MINIMA; SENDABLE_COUNT[t] = (SENDABLE_COUNT[t] || 0) + 1; }
  } catch (e) { /* nudge just won't show if we can't count — safe default */ }
  host.innerHTML = bal.map(balCardHtml).join("");
  host.querySelectorAll(".consolidate-btn").forEach(btn => btn.onclick = async (e) => {
    e.stopPropagation();                                 // don't also open the detail modal
    const tid = btn.dataset.tokenid;
    if (!validTok(tid)) return;
    btn.disabled = true; btn.textContent = "Consolidating…";
    try { await cmd(`consolidate tokenid:${tid}`); toast("Consolidation submitted ✓ — coins merge over the next blocks.", "ok"); }
    catch (e2) { toast("Consolidate failed: " + e2.message, "err"); btn.disabled = false; }
  });
  // Whole card opens the rich token-detail modal (the consolidate button stops propagation above).
  host.querySelectorAll(".card[data-tokenid]").forEach(card => card.onclick = () => {
    const b = BAL_BY_TID[card.dataset.tokenid];
    if (b) showTokenDetail(b);
  });
  enhanceTokenIcons(host);
}
let BAL_BY_TID = {};       // tokenid → last balance row, so a card click can open the modal without refetching
let SENDABLE_COUNT = {};   // tokenid → count of SPENDABLE coins (what consolidate can actually merge)
let BAL_AT = 0;            // when the last `balance` reply landed — the breakdown's "updated Ns ago"

/** Is this balance row a 1-of-1 NFT? (non-Minima, total supply 1, no fractional decimals) */
function isNftBal(b) {
  return b.tokenid && b.tokenid !== MINIMA && String(b.total) === "1"
    && (!b.token || !b.token.decimals || String(b.token.decimals) === "0");
}

// One balance card: token icon (identicon → real icon over) + name + amounts + coin count + consolidate nudge.
function balCardHtml(b) {
  const isNative = b.tokenid === MINIMA || !b.tokenid;
  const name = TOK.tokenName(b.token, b.tokenid);
  const coins = parseInt(b.coins, 10) || 0;
  const cached = ICON_CACHE.get(b.tokenid);
  let iconCell;
  if (isNative) {
    iconCell = `<span class="tok-wrap"><img class="tok-icon tok-icon--native" src="minima-mark.svg" alt=""><span class="tok-badge">✓</span></span>`;
  } else {
    const identicon = TOK.identiconDataUri(b.tokenid);
    const res = TOK.resolveIcon(TOK.pickIconField(b.token));
    const src = (cached && cached.icon) || res.data || identicon;
    const showBadge = cached && cached.valid;
    iconCell = `<span class="tok-wrap" data-tokenid="${esc(b.tokenid)}" data-identicon="${esc(identicon)}"`
      + (res.data ? ` data-icon-data="${esc(res.data)}"` : "")
      + (res.remote ? ` data-icon-remote="${esc(res.remote)}"` : "")
      + (TOK.webvalidateUrl(b.token) ? ` data-webv="1"` : "")
      + `><img class="tok-icon" src="${esc(src)}" alt=""><span class="tok-badge"${showBadge ? "" : " hidden"}>✓</span></span>`;
  }
  // Nudge on SPENDABLE coins only — consolidate can't merge locked ones, so counting them would offer to
  // consolidate coins that can't be touched (e.g. 14 total but 5 spendable → no useful consolidation).
  const spendCoins = SENDABLE_COUNT[b.tokenid || MINIMA] || 0;
  const nudge = spendCoins >= 10
    ? `<button class="btn btn--sm btn--outline consolidate-btn" data-tokenid="${esc(b.tokenid)}" style="margin-top:8px;width:100%">Consolidate ▸ ${spendCoins} spendable coins into fewer</button>`
    : "";
  // Headline = SENDABLE — what the user can actually spend. `confirmed` (total incl. coins locked in
  // scripts/pools) was misleading: it made a $2-spendable wallet read as $600. Locked = confirmed − sendable,
  // shown as a small muted line only when there is a locked portion.
  const sendable = b.sendable || "0", confirmed = b.confirmed || "0";   // balance.java always emits both; guard so a malformed row can't blank the whole list
  const locked = decSub(confirmed, sendable);
  const nft = isNftBal(b);
  const sub = nft ? "Spendable · NFT" : "Spendable";
  return `<div class="card card--token" data-tokenid="${esc(b.tokenid || MINIMA)}">
    <div class="kv"><span class="kv__k">${iconCell}${esc(name)}</span><span class="kv__v">${esc(TOK.tidyAmount(sendable))}</span></div>
    <div class="kv bal-sub"><span class="kv__k">${sub}</span><span class="kv__v">${esc(TOK.ticker(b.token, b.tokenid) || "")}</span></div>
    <div class="bal-breakdown">${esc(balBreakdown(b, confirmed, locked, coins))}</div>
    ${nudge}
  </div>`;
}

/**
 * The full balance breakdown — parity with the PandaPools native app 0.9.20 and AtomiX, whose whole point is
 * that the displayed numbers are never a black box.
 *
 * EVERY figure shows, zeros included. Previously `locked` and `pending` appeared only when non-zero, so a
 * wallet with everything committed to a pool or a script showed a spendable figure and nothing at all
 * explaining where the rest had gone.
 *
 * The headline stays SENDABLE for the reason given above — this only adds the context around it. `locked` is
 * confirmed − sendable and is shown with "≈" because it is derived, not node-supplied.
 */
function balBreakdown(b, confirmed, locked, coins) {
  const ago = BAL_AT ? `${Math.max(0, Math.round((Date.now() - BAL_AT) / 1000))}s ago` : "never";
  return `confirmed ${TOK.tidyAmount(confirmed)}`
    + `  ·  locked ≈ ${TOK.tidyAmount(locked)}`
    + `  ·  unconfirmed ${TOK.tidyAmount(b.unconfirmed || "0")}`
    + `  ·  ${coins} coin${coins === 1 ? "" : "s"}`
    + `  ·  updated ${ago}`
    + `  ·  click for coins`;
}

// After paint: swap in real icons (inline data → now; http/ipfs → SSRF-guarded main fetch) + validation badge
// (node `tokenvalidate`). Per-tokenid cache means the 15s refresh does zero network work for seen tokens.
async function enhanceTokenIcons(root) {
  const pending = [];
  for (const w of root.querySelectorAll(".tok-wrap[data-tokenid]")) {
    const cached = ICON_CACHE.get(w.dataset.tokenid);
    if (cached) applyIcon(w, cached); else pending.push(w);
  }
  let i = 0;   // small concurrency cap: each uncached token may trigger a server-side tokenvalidate GET
  const worker = async () => {
    while (i < pending.length) {
      const w = pending[i++], tid = w.dataset.tokenid;
      if (ICON_CACHE.has(tid)) { applyIcon(w, ICON_CACHE.get(tid)); continue; }
      const entry = { icon: null, valid: null };
      if (w.dataset.iconData) entry.icon = w.dataset.iconData;
      else if (w.dataset.iconRemote) { try { entry.icon = await api.tokenIcon(w.dataset.iconRemote); } catch (e) {} }
      if (w.dataset.webv && validTok(tid)) { try { const r = await cmd(`tokenvalidate tokenid:${tid}`); entry.valid = !!(r && r.web && r.web.valid); } catch (e) { entry.valid = false; } }
      ICON_CACHE.set(tid, entry);
      applyIcon(w, entry);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}
function applyIcon(w, e) {
  if (e.icon) { const img = w.querySelector("img"); if (img) { img.onerror = () => { img.onerror = null; img.src = w.dataset.identicon; }; img.src = e.icon; } }
  if (e.valid) { const badge = w.querySelector(".tok-badge"); if (badge) badge.hidden = false; }
}

// ---- Token detail modal (rich, mirrors the official/utxoWallet token view) --
let SEND_PRESELECT = null;   // tokenid to preselect in the Send tab (set by the modal's Send action)

/** Group the integer part of a decimal string with thousands separators (display only). */
function groupThousands(s) {
  s = String(s == null ? "" : s);
  const [int, frac] = s.split(".");
  const g = (int || "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? g + "." + frac : g;
}
/** Hostname for a link label; returns "" if it doesn't parse as http(s). */
function hostOf(url) {
  try { const u = new URL(String(url)); return (u.protocol === "http:" || u.protocol === "https:") ? u.host : ""; }
  catch (e) { return ""; }
}
/** Only render an http(s) link; anything else is shown as inert text (no javascript:/data: hrefs). */
function safeLinkRow(label, url) {
  const host = hostOf(url);
  if (!host) return url ? `<div class="kv"><span class="kv__k">${esc(label)}</span><span class="kv__v tokd-wrap">${esc(url)}</span></div>` : "";
  return `<div class="kv"><span class="kv__k">${esc(label)}</span><a class="kv__v tokd-link" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(host)} ↗</a></div>`;
}

async function showTokenDetail(b) {
  const tid = b.tokenid || MINIMA;
  const isNative = tid === MINIMA;
  const name = TOK.tokenName(b.token, tid);
  const nft = isNftBal(b);
  const sendable = b.sendable || "0";
  const locked = decSub(b.confirmed || "0", sendable);
  const tick = isNative ? "MINIMA" : (TOK.ticker(b.token, tid) || "");
  const desc = isNative ? "The native coin of the Minima blockchain." : TOK.metaField(b.token, "description");
  const owner = isNative ? "" : TOK.metaField(b.token, "owner");
  const website = isNative ? "" : TOK.metaField(b.token, "external_url");
  const webv = TOK.webvalidateUrl(b.token);
  const supply = isNative ? "1,000,000,000" : groupThousands(b.total);
  const coins = parseInt(b.coins, 10) || 0;

  // Large icon reuses the exact resolve/cache/validate path as the balance list.
  const cached = ICON_CACHE.get(tid);
  let heroIcon;
  if (isNative) {
    heroIcon = `<span class="tok-wrap tok-wrap--lg"><img class="tok-icon tok-icon--lg tok-icon--native" src="minima-mark.svg" alt=""><span class="tok-badge">✓</span></span>`;
  } else {
    const identicon = TOK.identiconDataUri(tid);
    const res = TOK.resolveIcon(TOK.pickIconField(b.token));
    const src = (cached && cached.icon) || res.data || identicon;
    const showBadge = cached && cached.valid;
    heroIcon = `<span class="tok-wrap tok-wrap--lg" data-tokenid="${esc(tid)}" data-identicon="${esc(identicon)}"`
      + (res.data ? ` data-icon-data="${esc(res.data)}"` : "")
      + (res.remote ? ` data-icon-remote="${esc(res.remote)}"` : "")
      + (webv ? ` data-webv="1"` : "")
      + `><img class="tok-icon tok-icon--lg" src="${esc(src)}" alt=""><span class="tok-badge"${showBadge ? "" : " hidden"}>✓</span></span>`;
  }

  // extraMetadata: every custom key on the token (or its nested name-object) that isn't one of the known
  // fields — mirrors the official wallet, so arbitrary token attributes are still surfaced.
  const KNOWN = new Set(["name", "url", "icon", "description", "owner", "external_url", "webvalidate", "ticker", "decimals"]);
  const tokObj = (b.token && typeof b.token === "object") ? (b.token.name && typeof b.token.name === "object" ? b.token.name : b.token) : null;
  let extraRows = "";
  if (tokObj) for (const [k, v] of Object.entries(tokObj)) {
    if (KNOWN.has(k) || v == null || typeof v === "object") continue;
    extraRows += `<div class="kv"><span class="kv__k">${esc(k)}</span><span class="kv__v tokd-wrap">${esc(String(v))}</span></div>`;
  }

  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="tokDetail"><div class="modal modal--token">
    <div class="tokd-hero">
      ${heroIcon}
      <div class="tokd-name">${esc(name)}${nft ? " · NFT" : (isNative ? "" : " · token")}</div>
      ${desc ? `<div class="tokd-desc">${esc(desc)}</div>` : ""}
    </div>
    <div class="kv"><span class="kv__k">Spendable</span><span class="kv__v kv__v--green">${esc(TOK.tidyAmount(sendable))}${tick ? " " + esc(tick) : ""}</span></div>
    ${locked !== "0" ? `<div class="kv"><span class="kv__k">🔒 Locked</span><span class="kv__v">${esc(TOK.tidyAmount(locked))}</span></div>` : ""}
    ${b.unconfirmed && b.unconfirmed !== "0" ? `<div class="kv"><span class="kv__k">Pending</span><span class="kv__v kv__v--amber">${esc(TOK.tidyAmount(b.unconfirmed))}</span></div>` : ""}
    <div class="kv"><span class="kv__k">Coins</span><span class="kv__v">${coins}</span></div>
    <div class="kv"><span class="kv__k">Supply</span><span class="kv__v">${esc(supply)}</span></div>
    <div class="kv" id="tokdDec" hidden><span class="kv__k">Decimals</span><span class="kv__v"></span></div>
    ${owner ? `<div class="kv"><span class="kv__k">Owner</span><span class="kv__v tokd-wrap">${esc(owner)}</span></div>` : ""}
    <div class="view__sub">Token ID</div>
    <div class="kv__v tokd-id" id="tokdId" title="click to copy">${esc(tid)}</div>
    ${safeLinkRow("Website", website)}
    ${safeLinkRow("Validation", webv)}
    ${extraRows}
    ${coins ? `<div class="view__sub tokd-coins-hdr" id="tokdCoinsHdr">▸ Coins (${coins})</div><div id="tokdCoins" hidden></div>` : ""}
    <div class="seg" style="margin-top:12px">
      <button class="btn btn--outline btn--full" id="tokdReceive">Receive</button>
      <button class="btn btn--primary btn--full" id="tokdSend">Send ${(tick || name) === "MxUSD" ? '<span style="text-transform:none">MxUSD</span>' : esc(tick || name)}</button>
    </div>
    <button class="btn btn--outline btn--full" id="tokdClose" style="margin-top:8px">Close</button>
  </div></div>`);

  const close = () => { const o = el("tokDetail"); if (o) o.remove(); };
  el("tokdClose").onclick = close;
  el("tokDetail").onclick = (e) => { if (e.target.id === "tokDetail") close(); };
  el("tokdId").onclick = () => copy(tid);
  el("tokdReceive").onclick = () => { close(); selectTab("receive"); };
  el("tokdSend").onclick = () => { close(); SEND_PRESELECT = tid; selectTab("send"); };
  enhanceTokenIcons(el("tokDetail"));   // swap in the real icon + validated badge (reused path)

  // Decimals (tokens only) — best-effort background enrich, never blocks the modal.
  if (!isNative && validTok(tid)) {
    cmd(`balance tokendetails:true tokenid:${tid}`).then(r => {
      const row = Array.isArray(r) ? r[0] : r;
      const dec = row && row.details && row.details.decimals;
      const box = el("tokdDec");
      if (box && dec != null && dec !== "") { box.querySelector(".kv__v").textContent = String(dec); box.hidden = false; }
    }).catch(() => {});
  }

  // Per-coin list — lazy on first expand (coins has no count-cap; keep the modal light).
  if (coins) {
    let loaded = false;
    el("tokdCoinsHdr").onclick = async () => {
      const box = el("tokdCoins"), hdr = el("tokdCoinsHdr");
      const open = box.hidden;
      box.hidden = !open;
      hdr.textContent = (open ? "▾" : "▸") + ` Coins (${coins})`;
      if (open && !loaded) { loaded = true; await loadCoinList(tid, isNative, box); }
    };
  }
}

/** The shared PandaPools discovery beacon address ("PANDAPOOLS" in hex). Dust coins here are registry
 *  beacons, not spendable liquidity — worth naming so they don't read as unexplained locked funds. */
const PANDA_SENTINEL = "0x50414E4441504F4F4C53";

/**
 * Every coin the node holds for this token — the answer to "why is confirmed bigger than sendable".
 *
 * Nothing is capped and no coinid is elided: this is an audit view, and a truncated id can't be looked up.
 * The whole list is copyable, and each coin is tagged with WHY it isn't spendable where we can tell —
 * (pool) for a PandaPools covenant reserve, (beacon) for registry dust.
 */
async function loadCoinList(tid, isNative, box) {
  if (!validTok(tid)) { box.innerHTML = `<div class="view__desc">Invalid token id.</div>`; return; }   // tid is node-sourced, but never interpolate an unvalidated value into a command
  box.innerHTML = `<div class="spin spin--sm">Loading coins…</div>`;
  try {
    const all = await cmd(`coins relevant:true tokenid:${tid} order:desc`) || [];
    // Which coinids are spendable — the node's own sendable gate (isAddressSimple + RETURN TRUE).
    let sendableIds = new Set();
    try { const s = await cmd(`coins relevant:true sendable:true tokenid:${tid}`) || []; for (const c of s) sendableIds.add(c.coinid); } catch (e) {}
    if (!all.length) { box.innerHTML = `<div class="view__desc">No coins.</div>`; return; }
    // Pool covenant addresses this install knows about, so a reserve coin can be named as such.
    let poolAddrs = new Set();
    try {
      for (const p of (await api.ppPools()) || []) {
        if (p.address) poolAddrs.add(String(p.address).toLowerCase());
        if (p.mxaddress) poolAddrs.add(String(p.mxaddress).toLowerCase());
      }
    } catch (e) { /* Pools engine not up — coins still list, just without the (pool) tag */ }
    const tagOf = (c) => {
      const ad = String(c.address || "").toLowerCase(), mx = String(c.miniaddress || "").toLowerCase();
      if ((ad && poolAddrs.has(ad)) || (mx && poolAddrs.has(mx))) return `<span class="chip chip--pool">pool</span>`;
      if (ad === PANDA_SENTINEL.toLowerCase()) return `<span class="chip chip--beacon">beacon</span>`;
      return "";
    };
    box.innerHTML = all.map(c => {
      const amt = TOK.tidyAmount(isNative ? (c.amount || "0") : (c.tokenamount || c.amount || "0"));
      const spend = sendableIds.has(c.coinid);
      const cid = String(c.coinid || "");
      const bits = [];
      if (c.created) bits.push("block " + esc(String(c.created)));
      if (c.age != null) bits.push("age " + esc(String(c.age)));
      return `<div class="coin-row" data-cid="${esc(cid)}" title="click to copy coin id">
        <div class="coin-row__top"><span class="coin-amt">${esc(amt)}</span>
          <span class="chip ${spend ? "chip--spend" : "chip--lock"}">${spend ? "spendable" : "🔒 locked"}</span>${tagOf(c)}</div>
        <div class="coin-row__sub coin-row__cid">${esc(cid)}${bits.length ? " · " + bits.join(" · ") : ""}</div>
      </div>`;
    }).join("") + `<div class="view__desc coin-copyall" title="copy every coin id">copy all ${all.length} coin${all.length === 1 ? "" : "s"}</div>`;
    box.querySelectorAll(".coin-row[data-cid]").forEach(r => r.onclick = () => copy(r.dataset.cid));
    const ca = box.querySelector(".coin-copyall");
    if (ca) ca.onclick = () => copy(all.map(c =>
      `${TOK.tidyAmount(isNative ? (c.amount || "0") : (c.tokenamount || c.amount || "0"))}\n${c.coinid || ""}`).join("\n"));
  } catch (e) {
    box.innerHTML = `<div class="view__desc">Couldn't load coins: ${esc(e.message || String(e))}</div>`;
  }
}

// ---- Receive ---------------------------------------------------------------
async function renderReceive() {
  const addrEl = el("recvAddr");
  if (!running) { addrEl.textContent = "waiting for node…"; return; }
  const r = await tryCmd("getaddress");
  setRecv((r && (r.miniaddress || r.address)) || "unavailable");
  el("newAddrBtn").onclick = async () => { const n = await tryCmd("newaddress"); if (n) { setRecv(n.miniaddress || n.address); toast("New address ✓", "ok"); } };
}
function setRecv(addr) {
  const addrEl = el("recvAddr");
  addrEl.textContent = addr; addrEl.onclick = () => copy(addr);
  drawQR(addr);
  renderRecvLabel(addr);
}
function renderRecvLabel(addr) {
  const btn = el("newAddrBtn");
  let box = el("recvLabelBox");
  if (!box) { box = document.createElement("div"); box.id = "recvLabelBox"; box.style.marginTop = "10px"; btn.parentNode.insertBefore(box, btn); }
  box.innerHTML = `<div class="field__label">Label this address (optional)</div>
    <div class="seg"><input class="field__input" id="recvLabelIn" placeholder="e.g. Savings" value="${esc(labelFor(addr))}" />
      <button class="btn btn--outline btn--sm" id="recvLabelSave">Save</button></div>`;
  el("recvLabelSave").onclick = async () => {
    const name = el("recvLabelIn").value.trim();
    const labels = Object.assign({}, CFG.labels);
    if (name) labels[addr] = name; else delete labels[addr];
    CFG = await api.saveConfig({ labels });
    toast(name ? "Label saved ✓" : "Label removed", "ok");
  };
}
function drawQR(text) {
  const host = el("qr"); host.innerHTML = "";
  if (!text || text.indexOf("0x") === 0 && text.length < 5 || typeof qrcode === "undefined") return;
  try { const qr = qrcode(0, "M"); qr.addData(text); qr.make(); host.innerHTML = qr.createImgTag(5, 6); }
  catch (e) { /* address too long for one QR — the copyable text still works */ }
}

// ---- shared dialogs + progress/result modals (every panel uses these, not just Mail) ---------------------
// ---- small reusable dialogs (action sheet / prompt / confirm) --------------
function showActionSheet(title, items) {
  const rows = items.map((it, i) => `<button class="btn ${it.danger ? "btn--danger" : "btn--outline"} btn--full" data-i="${i}" style="margin-top:6px">${esc(it.label)}</button>`).join("");
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="sheetOv"><div class="modal">
    <div class="modal__title">${esc(title)}</div>${rows}
    <button class="btn btn--outline btn--full" id="sheetCancel" style="margin-top:12px">Cancel</button></div></div>`);
  const ov = el("sheetOv"); const close = () => { if (ov) ov.remove(); };
  ov.querySelectorAll("button[data-i]").forEach(b => b.onclick = () => { close(); const it = items[parseInt(b.dataset.i, 10)]; if (it && it.onclick) it.onclick(); });
  el("sheetCancel").onclick = close;
  ov.onclick = (e) => { if (e.target.id === "sheetOv") close(); };
}
function showPrompt(title, initial, placeholder, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="promptOv"><div class="modal">
      <div class="modal__title">${esc(title)}</div>
      ${opts.message ? `<div class="view__desc">${esc(opts.message)}</div>` : ""}
      <input class="field__input" id="promptInput" type="${opts.password ? "password" : "text"}" value="${esc(initial || "")}" placeholder="${esc(placeholder || "")}" autocomplete="off" />
      <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="promptCancel">Cancel</button><button class="btn btn--primary btn--full" id="promptOk">${esc(opts.ok || "OK")}</button></div></div></div>`);
    const ov = el("promptOv"); const done = (v) => { if (ov) ov.remove(); resolve(v); };
    const inp = el("promptInput"); inp.focus(); if (!opts.password) inp.select();
    inp.onkeydown = (e) => { if (e.key === "Enter") done(inp.value); if (e.key === "Escape") done(null); };
    el("promptOk").onclick = () => done(inp.value);
    el("promptCancel").onclick = () => done(null);
    ov.onclick = (e) => { if (e.target.id === "promptOv") done(null); };
  });
}
function showConfirm(title, message, okLabel, danger) {
  return new Promise((resolve) => {
    document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="confirmOv"><div class="modal">
      <div class="modal__title">${esc(title)}</div><div class="view__desc" style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(message || "")}</div>
      <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="cfCancel">Cancel</button>
        <button class="btn ${danger ? "btn--danger" : "btn--primary"} btn--full" id="cfOk">${esc(okLabel || "OK")}</button></div></div></div>`);
    const ov = el("confirmOv"); const done = (v) => { if (ov) ov.remove(); resolve(v); };
    el("cfOk").onclick = () => done(true); el("cfCancel").onclick = () => done(false);
    ov.onclick = (e) => { if (e.target.id === "confirmOv") done(false); };
  });
}

// ---- QR scanner (webcam via BarcodeDetector, or a QR image / paste) ---------
// BarcodeDetector is built into Chromium (no external lib → CSP-safe). Resolves to the decoded string, or null.
function scanQR(purpose) {
  return new Promise((resolve) => {
    const hasBD = typeof window.BarcodeDetector !== "undefined";
    document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="scanOv"><div class="modal" style="max-width:360px">
      <div class="modal__title">${esc(purpose || "Scan QR")}</div>
      <div id="scanArea" style="text-align:center">
        ${hasBD ? `<video id="scanVideo" autoplay playsinline muted style="width:100%;max-height:280px;border-radius:8px;background:#000"></video>`
                : `<div class="view__desc">This build can't open the webcam. Choose a QR image, or paste one with ⌘V.</div>`}
      </div>
      <div class="view__desc" id="scanHint" style="margin-top:6px">${hasBD ? "Point the QR at your webcam — or use an image." : ""}</div>
      <input type="file" id="scanFile" accept="image/*" hidden />
      <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="scanImg">Use an image</button><button class="btn btn--outline btn--full" id="scanCancel">Cancel</button></div>
      <div class="view__desc" style="margin-top:6px;font-size:11px">Tip: you can paste a QR image with ⌘V.</div>
    </div></div>`);
    const ov = el("scanOv");
    let stream = null, raf = null, detector = null, done = false;
    const finish = (val) => {
      if (done) return; done = true;
      if (raf) cancelAnimationFrame(raf);
      if (stream) stream.getTracks().forEach(t => t.stop());
      document.removeEventListener("paste", onPaste);
      if (ov) ov.remove();
      resolve(val || null);
    };
    const detectFrom = async (src) => {
      try { if (!detector) detector = new window.BarcodeDetector({ formats: ["qr_code"] }); const c = await detector.detect(src); if (c && c.length) return c[0].rawValue; } catch (e) {}
      return null;
    };
    const decodeImageFile = async (file) => {
      if (!hasBD) { toast("QR image decoding isn't available in this build.", "err"); return null; }
      try { const bmp = await createImageBitmap(file); return await detectFrom(bmp); } catch (e) { return null; }
    };
    async function onPaste(e) {
      const items = (e.clipboardData && e.clipboardData.items) || [];
      for (const it of items) if (it.type && it.type.indexOf("image") === 0) {
        const f = it.getAsFile(); if (f) { const v = await decodeImageFile(f); if (v) finish(v); else toast("No QR found in that image.", "err"); }
      }
    }
    document.addEventListener("paste", onPaste);
    el("scanCancel").onclick = () => finish(null);
    ov.onclick = (e) => { if (e.target.id === "scanOv") finish(null); };
    el("scanImg").onclick = () => el("scanFile").click();
    el("scanFile").onchange = async () => { const f = el("scanFile").files[0]; if (!f) return; const v = await decodeImageFile(f); if (v) finish(v); else toast("No QR found in that image.", "err"); };
    if (hasBD) {
      navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } }).then(s => {
        stream = s; const v = el("scanVideo"); if (!v) { s.getTracks().forEach(t => t.stop()); return; }
        v.srcObject = s;
        const tick = async () => { if (done) return; const val = await detectFrom(v); if (val) return finish(val); if (!done) raf = requestAnimationFrame(tick); };
        v.onloadedmetadata = () => { raf = requestAnimationFrame(tick); };
      }).catch(err => { const h = el("scanHint"); if (h) h.textContent = "Camera unavailable (" + ((err && err.name) || "denied") + "). Use an image, or paste one."; });
    }
  });
}
function showProgress(title, message) {
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="progOv"><div class="modal">
    <div class="modal__title">${esc(title)}</div><div class="spin">${esc(message || "")}</div></div></div>`);
  return { close: () => { const o = el("progOv"); if (o) o.remove(); } };
}
/** A wallet send that MAY have gone out ({ err, uncertain, txHash }): never a toast that is gone in seconds. The engine's words (the hash
 *  whole in them), held until closed; when the hash is known, the OK button copies it in full. */
async function showUncertainSend(s) {
  const tx = (s && s.txHash) || "";
  if (await showConfirm("Not confirmed", s.err + "\n\nDo not send it again until its outcome is checked." + (tx ? "\n\nTransaction:\n" + tx : ""), tx ? "Copy the transaction hash" : "OK") && tx) copy(tx);
}
function showPayResult(ok, message, txid, ambiguous) {
  const title = ambiguous ? "⚠ Payment status unknown" : (ok ? "✓ Payment sent" : "Payment failed");
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="prOv"><div class="modal">
    <div class="modal__title">${title}</div>
    <div class="view__desc" style="white-space:pre-wrap">${esc(message)}${ok && txid ? "\n\nTx: " + esc(short(txid, 20)) : ""}</div>
    ${ok && txid ? `<button class="btn btn--outline btn--full" id="prCopy" style="margin-top:8px">Copy tx id</button>` : ""}
    <button class="btn btn--primary btn--full" id="prOk" style="margin-top:8px">OK</button></div></div>`);
  const ov = el("prOv"); const close = () => { if (ov) ov.remove(); };
  el("prOk").onclick = close; ov.onclick = (e) => { if (e.target.id === "prOv") close(); };
  if (el("prCopy")) el("prCopy").onclick = () => { copy(txid); toast("Copied.", "ok"); };
}

// ---- minimaMail — the panel lives in renderer/mail.js (APK parity, its own palette) -----------------------
// The old panel was ~590 lines here, shared app.css classes with miniMall (#view-minimall owns .mail-thread),
// and could not carry the APK's paper palette without leaking it into every other tab. app.js keeps only the
// wiring: shared dialogs and helpers go in through MailPanel.init, so neither file reaches into the other.
MailPanel.init({
  api, esc, el, toast, copy, short, relTime,
  showPrompt, showConfirm, showActionSheet, scanQR,
  cycleTheme, TOK
});
function renderMail() {
  if (!running) { el("mailBody").innerHTML = `<div class="empty">Start your node to use Mail.</div>`; return; }
  MailPanel.render();
}
function resetMailState() { MailPanel.reset(); }
function onMailUpdate() { MailPanel.onUpdate(); refreshMailBadge(); }
async function refreshMailBadge() {
  const n = await MailPanel.badge();
  const b = el("mailBadge"); if (!b) return;
  b.hidden = !n; b.textContent = n > 99 ? "99+" : String(n);
}
// ---- KeetChat — the panel lives in renderer/chat.js (keets transport; main/chat.js owns the inbox) --------
ChatPanel.init({ api, esc, el, toast, copy, showPrompt, showConfirm });
function setChatAvailable(enabled) {
  const tab = el("chatTab");
  if (tab.hidden === !enabled) return;
  tab.hidden = !enabled;
  if (!enabled) {
    ChatPanel.reset();
    el("chatBody").replaceChildren();
    el("chatBadge").hidden = true;
    if (activeView === "chat") selectTab("balances");
  }
}
function focusChat() {
  if (el("chatTab").hidden) return;
  selectTab("chat");
  if (activeView === "chat") ChatPanel.focusLatest();
}
function renderChat() {
  if (!running) { el("chatBody").innerHTML = `<div class="empty">Start your node to use Chat.</div>`; return; }
  ChatPanel.render();
}
function onChatUpdate() {
  if (el("chatTab").hidden) return;
  ChatPanel.onUpdate();
  refreshChatBadge();
}
async function refreshChatBadge() {
  const n = await ChatPanel.badge();
  const b = el("chatBadge"); if (!b) return;
  b.hidden = !n; b.textContent = n > 99 ? "99+" : String(n);
}
ChatPanel.badgeChanged = refreshChatBadge;
// ---- PandaPools — the panel lives in renderer/pools.js (APK parity, its own palette) ----------------------
// The old panel was ~740 lines here in the desktop's generic TERMINAL styling. app.js keeps only the wiring;
// every engine call, validation, confirm dialog and busy guard moved across verbatim.
PoolsPanel.init({
  api, esc, el, toast, copy, short, TOK,
  showConfirm, showProgress, tryCmd, PoolCalc, MINIMA,
  running: () => running,
  activeView: () => activeView
});
api.appVersion().then(v => PoolsPanel.setVersion(v)).catch(() => {});
function renderPandapools() { PoolsPanel.render(); }
function onPandapoolsUpdate() { PoolsPanel.onUpdate(); }
// Was called on every seed change / wallet reset but never defined — the ReferenceError killed the rest of
// that line, so the AtomiX and Casino resets beside it never ran either.
function resetPpState() { PoolsPanel.reset(); }

// ---- History ---------------------------------------------------------------
// History filter/paging state. The list renders from the local DB via api.histQuery (paged); the filter bar is
// built ONCE per tab-enter (never on a list re-render) so a background sync can't steal focus mid-search.
let HIST_FILTER = { search: "", token: "", direction: "" };
let HIST_DISPLAY = 300;
const HIST_STEP = 300;
let HIST_ROWS = [];
let histSearchTimer = null;
function histFilterActive() { return !!(HIST_FILTER.search || HIST_FILTER.token || HIST_FILTER.direction); }
function histQueryArgs() { return { search: HIST_FILTER.search, token: HIST_FILTER.token, direction: HIST_FILTER.direction }; }

// The node's OWN signature addresses (simple RETURN SIGNEDBY(mykey) scripts). Coins at any OTHER address — e.g. an
// anyone-can-spend PandaPools covenant this node imported for pool discovery — are foreign, and must NOT count toward
// the wallet's net effect. A plain node never imports those covenants, so its `history` difference already reflects
// only own coins; this set lets us reproduce that view even though our node tracks the covenants. Mx + 0x forms.
let HIST_OWN = null;
const HIST_NORM_VER = 3;   // bump when normalize()'s classification changes → re-normalizes already-stored rows once
async function loadOwnAddresses() {
  try {
    const j = await api.cmd("scripts");
    let arr = j && j.response;
    arr = Array.isArray(arr) ? arr : (arr && arr.scripts) || [];
    const set = new Set();
    for (const s of arr) {
      if (!s || s.simple !== true) continue;   // own signable address; covenants (anyone-can-spend) are simple:false
      if (s.miniaddress) set.add(String(s.miniaddress));
      if (s.address) set.add(String(s.address).toLowerCase());
    }
    if (set.size) HIST_OWN = set;
  } catch (e) { /* leave HIST_OWN null → normalize falls back to the node's own difference */ }
  return HIST_OWN;
}

async function renderHistory() {
  ensureHistActions();
  await ensureHistFilter();
  if (running) {
    if (!HIST_OWN || !HIST_OWN.size) await loadOwnAddresses();
    const rebuilt = await maybeRebuildHistory();   // one-time re-fetch to backfill real token amounts (tokenamount)
    if (!rebuilt) await renormalizeStored();        // otherwise reclassify stored rows in place
  }
  await renderHistoryList();
  if (running) syncHistory({ older: false });
}
function ensureHistActions() {
  el("histActions").innerHTML =
    `<button class="btn btn--sm btn--outline" id="histRefresh">Refresh</button>
     <button class="btn btn--sm btn--outline" id="histCopy">Copy</button>
     <button class="btn btn--sm btn--outline" id="histCsv">Export CSV</button>`;
  el("histRefresh").onclick = () => { if (running) syncHistory({ older: false }); };
  el("histCopy").onclick = () => copyHistory();
  el("histCsv").onclick = () => exportHistory();
}
async function ensureHistFilter() {
  const host = el("histFilter"); if (!host) return;
  const toks = await api.histTokens().catch(() => []);
  const tokOpts = [`<option value="">All tokens</option>`].concat(
    (toks || []).map(t => `<option value="${esc(t.tokenid)}"${t.tokenid === HIST_FILTER.token ? " selected" : ""}>${esc(t.name || TOK.shortId(t.tokenid))}</option>`)
  ).join("");
  const dirs = [["", "All"], ["in", "In"], ["out", "Out"], ["self", "Self"], ["split", "Split"], ["consolidation", "Consol."]];
  host.innerHTML = `
    <div class="hist-filter">
      <input id="histSearch" class="field__input hist-search" placeholder="Search address, token or txid…" value="${esc(HIST_FILTER.search)}" autocomplete="off" spellcheck="false" />
      <select id="histToken" class="field__input hist-tokensel">${tokOpts}</select>
    </div>
    <div class="seg hist-dirs" id="histDir">${dirs.map(([v, l]) => `<button class="btn btn--sm ${HIST_FILTER.direction === v ? "chip--active" : ""}" data-dir="${v}">${l}</button>`).join("")}</div>`;
  el("histSearch").oninput = (e) => { HIST_FILTER.search = e.target.value.trim(); HIST_DISPLAY = HIST_STEP; clearTimeout(histSearchTimer); histSearchTimer = setTimeout(renderHistoryList, 200); };
  el("histToken").onchange = (e) => { HIST_FILTER.token = e.target.value; HIST_DISPLAY = HIST_STEP; renderHistoryList(); };
  el("histDir").querySelectorAll("[data-dir]").forEach(b => b.onclick = () => {
    HIST_FILTER.direction = b.dataset.dir; HIST_DISPLAY = HIST_STEP;
    el("histDir").querySelectorAll("[data-dir]").forEach(x => x.classList.toggle("chip--active", x.dataset.dir === HIST_FILTER.direction));
    renderHistoryList();
  });
}
async function renderHistoryList() {
  const host = el("histList");
  const rows = await api.histQuery(Object.assign(histQueryArgs(), { limit: HIST_DISPLAY, offset: 0 }));
  HIST_ROWS = rows || [];
  if (!HIST_ROWS.length) {
    host.innerHTML = `<div class="empty">${histFilterActive() ? "No matching transactions." : (running ? "No transactions yet." : "Waiting for the node…")}</div>`;
    el("histMore").innerHTML = ""; return;
  }
  let tip = 0; try { const b = await tryCmd("block"); tip = parseInt((b && (b.block != null ? b.block : b)), 10) || 0; } catch (e) {}
  host.innerHTML = HIST_ROWS.map(histRowHtml).join("");
  host.querySelectorAll(".row[data-txid]").forEach(node => node.onclick = () => {
    const row = HIST_ROWS.find(x => x.txpowid === node.dataset.txid); if (row) showHistoryDetail(row, tip);
  });
  // Pager: more matching rows in the DB → "Show more"; else, unfiltered + running → fetch older from the node.
  if (HIST_ROWS.length >= HIST_DISPLAY) {
    el("histMore").innerHTML = `<button class="btn btn--outline btn--full" id="histMoreBtn">Show more</button>`;
    el("histMoreBtn").onclick = () => { HIST_DISPLAY += HIST_STEP; renderHistoryList(); };
  } else if (running && !histFilterActive()) {
    el("histMore").innerHTML = `<button class="btn btn--outline btn--full" id="histOlder">Fetch older from node</button>`;
    el("histOlder").onclick = () => syncHistory({ older: true });
  } else {
    el("histMore").innerHTML = "";
  }
}
function histRowHtml(r) {
  const glyph = r.direction === "in" ? "↓" : r.direction === "out" ? "↑" : "⟲";
  const cls = r.direction === "in" ? "row__l1--green" : r.direction === "out" ? "row__l1--red" : "";
  let l1;
  if (r.kind === "buy" || r.kind === "sell") {
    const c = tradeCounter(r);
    l1 = (r.kind === "buy" ? "Bought " : "Sold ") + TOK.tidyAmount(r.amount) + " MINIMA" + (c ? " for " + TOK.tidyAmount(c.amt) + " " + c.name : "");
  } else if (r.kind === "split" || r.kind === "consolidation")
    l1 = (r.kind === "split" ? "Split · " + r.outCount : "Consolidation · " + r.inCount) + " coins";
  else {
    const sign = r.direction === "in" ? "+" : r.direction === "out" ? "−" : "";
    l1 = sign + TOK.tidyAmount(r.amount) + "  " + r.tokenName;
  }
  const who = labelFor(r.counterparty) || short(r.counterparty, 20);
  return `<div class="row" data-txid="${esc(r.txpowid)}" style="cursor:pointer">
    <div class="row__glyph ${cls}">${glyph}</div>
    <div class="row__mid"><div class="row__l1 ${cls}">${esc(l1)}</div><div class="row__l2">${esc(who)} · ${esc(relTime(r.time))}</div></div>
    <div class="row__r">#${esc(r.block)}</div></div>`;
}
// The counter (token) leg of a buy/sell row, read from the persisted difference map → {amt, name}.
function tradeCounter(r) {
  const d = r.difference || {};
  const tid = Object.keys(d).find(t => t !== MINIMA && !/^-?0*\.?0*$/.test(String(d[t])));
  if (!tid) return null;
  const coin = (r.inputs || []).concat(r.outputs || []).find(c => c.tokenid === tid);
  return { amt: String(d[tid]).replace(/^-/, ""), name: TOK.tokenName(coin && coin.token, tid) };
}
function showHistoryDetail(r, tip) {
  const conf = (tip && r.block) ? (tip - r.block + 1) : "";
  const timeStr = r.time ? new Date(r.time).toLocaleString() : "—";
  const lbl = labelFor(r.counterparty);
  const who = r.counterparty ? (lbl ? `${lbl} (${short(r.counterparty, 16)})` : r.counterparty) : "—";
  const deltas = Object.keys(r.difference || {}).map(t => `${esc(TOK.shortId(t))}: ${esc(TOK.tidyAmount(r.difference[t]))}`).join("<br>") || "—";
  // Each coin: amount + token → address, with the coinid and any state variables when present.
  const bd = (list) => (list && list.length ? list.map(c => {
    let line = `• ${esc(TOK.tidyAmount(c.amount))} ${esc(TOK.tokenName(c.token, c.tokenid))} → ${idHtml(c.address, short(c.address, 16))}`;
    if (c.coinid) line += ` <span class="hist-dim">${idHtml(c.coinid, short(c.coinid, 12))}</span>`;
    if (c.state && c.state.length) line += c.state.map(s => `<br>&nbsp;&nbsp;<span class="hist-dim">[${esc(String(s.port))}] ${esc(short(String(s.data), 40))}</span>`).join("");
    return line;
  }).join("<br>") : "—");
  const isTrade = r.kind === "buy" || r.kind === "sell";
  const tc = isTrade ? tradeCounter(r) : null;
  const kind = isTrade ? (r.kind === "buy" ? "Bought MINIMA" : "Sold MINIMA")
    : (r.kind !== "normal" ? (r.kind[0].toUpperCase() + r.kind.slice(1)) : (r.direction === "in" ? "Received" : r.direction === "out" ? "Sent" : "Self"));
  const amtStr = (isTrade && tc) ? `${esc(TOK.tidyAmount(r.amount))} MINIMA for ${esc(TOK.tidyAmount(tc.amt))} ${esc(tc.name)}` : `${esc(TOK.tidyAmount(r.amount))} ${esc(r.tokenName)}`;
  const burnStr = (r.burn != null && r.burn !== "" && !/^0*\.?0*$/.test(String(r.burn))) ? esc(TOK.tidyAmount(r.burn)) + " MINIMA" : "0";
  const feeRow = r.burn != null ? `<div class="kv"><span class="kv__k">Fee (burn)</span><span class="kv__v">${burnStr}</span></div>` : "";
  const sizeRow = r.size ? `<div class="kv"><span class="kv__k">Size</span><span class="kv__v">${esc(r.size)} bytes</span></div>` : "";
  const txState = (r.state && r.state.length) ? `<div class="view__sub">Transaction state</div><div class="kv__v" style="text-align:left">${r.state.map(s => `[${esc(String(s.port))}] ${esc(short(String(s.data), 60))}`).join("<br>")}</div>` : "";
  // Optional block-explorer link — off unless the user sets CFG.explorerBase; the local DB is the source of truth.
  const explorer = (CFG && CFG.explorerBase && r.txpowid) ? safeLinkRow("Explorer", String(CFG.explorerBase) + encodeURIComponent(r.txpowid)) : "";
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="histDetail"><div class="modal">
    <div class="modal__title">Transaction</div>
    <div class="kv"><span class="kv__k">Type</span><span class="kv__v">${esc(kind)}</span></div>
    <div class="kv"><span class="kv__k">Amount</span><span class="kv__v">${amtStr}</span></div>
    ${feeRow}
    <div class="kv"><span class="kv__k">Block</span><span class="kv__v">#${esc(r.block)}${conf !== "" ? " · " + conf + " conf" : ""}</span></div>
    <div class="kv"><span class="kv__k">Time</span><span class="kv__v">${esc(timeStr)}</span></div>
    ${sizeRow}
    <div class="kv"><span class="kv__k">Txpow id</span><span class="kv__v" id="histTxid" style="cursor:pointer" title="copy">${esc(short(r.txpowid, 22))}</span></div>
    <div class="kv"><span class="kv__k">${r.direction === "in" ? "From" : "To"}</span><span class="kv__v">${esc(who)}</span></div>
    ${explorer}
    <div class="view__sub">Per-token effect</div><div class="kv__v" style="text-align:left">${deltas}</div>
    ${txState}
    <div class="view__sub">Inputs (${r.inCount})</div><div class="kv__v" style="text-align:left">${bd(r.inputs)}</div>
    <div class="view__sub">Outputs (${r.outCount})</div><div class="kv__v" style="text-align:left">${bd(r.outputs)}</div>
    <button class="btn btn--outline btn--full" id="histClose">Close</button></div></div>`);
  el("histTxid").onclick = () => copy(r.txpowid);
  const close = () => { const o = el("histDetail"); if (o) o.remove(); };
  el("histClose").onclick = close;
  el("histDetail").onclick = (e) => { if (e.target.id === "histDetail") close(); };
}
function relTime(ms) {
  if (!ms) return "";
  const d = Date.now() - ms, m = Math.floor(d / 60000), h = Math.floor(d / 3600000), days = Math.floor(d / 86400000);
  if (d < 60000) return "just now";
  if (m < 60) return m + "m ago";
  if (h < 24) return h + "h ago";
  if (days < 30) return days + "d ago";
  return new Date(ms).toLocaleDateString();
}

// coin/txpow → normalized row (ported from the native history apps' difference→direction + split/consol rules)
// Store the coin's REAL display amount. For a token coin the on-chain `amount` is a raw sub-grain value (e.g. a pool
// coin's mxUSDT shows as 2.8e-37); the node's decoded real value is `tokenamount`. MINIMA (0x00) has no tokenamount —
// its `amount` is already real. Getting this right is what lets a pool swap's mxUSDT leg be recovered (it settles into
// the wallet as a dust-encoded token coin whose tokenamount is the true amount). Mirrors the balances read at :753.
function coinLite(c) {
  const tid = c.tokenid || MINIMA;
  const amount = tid === MINIMA ? (c.amount || "0") : (c.tokenamount != null ? c.tokenamount : (c.amount || "0"));
  return { address: c.miniaddress || c.address || "", amount: String(amount), tokenid: tid, token: c.token, coinid: c.coinid || "", state: c.state || [] };
}
function absCmp(a, b) {   // compare |decimal string a| vs |b| without float rounding
  a = String(a).replace(/^-/, ""); b = String(b).replace(/^-/, "");
  const as = a.split("."), bs = b.split(".");
  const an = (as[0] || "0").replace(/^0+/, "") || "0", bn = (bs[0] || "0").replace(/^0+/, "") || "0";
  if (an.length !== bn.length) return an.length - bn.length;
  if (an !== bn) return an < bn ? -1 : 1;
  const af = (as[1] || "").replace(/0+$/, ""), bf = (bs[1] || "").replace(/0+$/, "");
  const L = Math.max(af.length, bf.length), ap = af.padEnd(L, "0"), bp = bf.padEnd(L, "0");
  return ap === bp ? 0 : (ap < bp ? -1 : 1);
}
function decAdd(a, b) {   // non-negative decimal string addition (BigInt-scaled)
  a = String(a); b = String(b);
  const as = a.split("."), bs = b.split(".");
  const af = as[1] || "", bf = bs[1] || "", scale = Math.max(af.length, bf.length);
  const ax = BigInt((as[0] || "0") + af.padEnd(scale, "0"));
  const bx = BigInt((bs[0] || "0") + bf.padEnd(scale, "0"));
  let s = (ax + bx).toString();
  if (scale === 0) return s;
  s = s.padStart(scale + 1, "0");
  return s.slice(0, -scale) + "." + s.slice(-scale);
}
function decSub(a, b) {   // non-negative decimal string subtraction a-b, clamped at 0 (BigInt-scaled)
  a = String(a); b = String(b);
  const as = a.split("."), bs = b.split(".");
  const af = as[1] || "", bf = bs[1] || "", scale = Math.max(af.length, bf.length);
  const ax = BigInt((as[0] || "0") + af.padEnd(scale, "0"));
  const bx = BigInt((bs[0] || "0") + bf.padEnd(scale, "0"));
  const d = ax - bx;
  if (d <= 0n) return "0";                        // never show a negative "locked"
  let s = d.toString();
  if (scale === 0) return s;
  s = s.padStart(scale + 1, "0");
  return (s.slice(0, -scale) + "." + s.slice(-scale)).replace(/\.?0+$/, "");   // trim trailing zeros
}
// Is this coin at one of the node's OWN signature addresses? (false when HIST_OWN is unknown → caller falls back.)
function ownAddr(c) {
  const a = c && (c.address || c.miniaddress);
  if (!HIST_OWN || !HIST_OWN.size || !a) return false;
  return HIST_OWN.has(String(a)) || HIST_OWN.has(String(a).toLowerCase());
}
// Signed per-token net = Σ(outputs) − Σ(inputs) over the given coins, at arbitrary precision (BigInt-scaled per
// token, so 44-dp token dust never rounds). Returns { tokenid: signedDecimalString } with zero-nets dropped to "0".
function signedNet(inputs, outputs) {
  const scale = {}, acc = {};
  const scan = (list) => { for (const c of list) { const t = c.tokenid || MINIMA, f = (String(c.amount || "0").split(".")[1] || "").length; if (f > (scale[t] || 0)) scale[t] = f; } };
  scan(inputs); scan(outputs);
  const add = (list, sign) => { for (const c of list) { const t = c.tokenid || MINIMA, sc = scale[t] || 0, p = String(c.amount || "0").split("."); acc[t] = (acc[t] || 0n) + BigInt(sign) * BigInt((p[0].replace(/^-/, "") || "0") + (p[1] || "").padEnd(sc, "0")); } };
  add(inputs, -1); add(outputs, 1);
  const out = {};
  for (const t of Object.keys(acc)) {
    let v = acc[t]; const sc = scale[t] || 0, neg = v < 0n; if (neg) v = -v;
    let s = v.toString();
    if (sc > 0) { s = s.padStart(sc + 1, "0"); s = (s.slice(0, -sc) + "." + s.slice(-sc)).replace(/0+$/, "").replace(/\.$/, ""); }
    s = s || "0";   // strip FRACTIONAL trailing zeros only — never touch an integer's trailing zeros ("60" must stay "60")
    out[t] = (neg && s !== "0" ? "-" : "") + s;
  }
  return out;
}
// A token's on-chain grain (decimal places), read from its coin metadata. MINIMA → -1 (never quantize; it legitimately
// moves in tiny amounts). Unknown token → 18 (a safe ceiling that keeps any real amount but zeros covenant dust).
function tokDec(tid, inputs, outputs) {
  if (tid === MINIMA) return -1;
  const c = inputs.concat(outputs).find(x => x.tokenid === tid && x.token && x.token.decimals != null);
  const d = c ? parseInt(c.token.decimals, 10) : NaN;
  return Number.isFinite(d) ? d : 18;
}
// Floor |amount| to `dec` decimals (keep sign). On-chain token amounts are always multiples of the grain, so this is
// lossless for real balances — but a PandaPools covenant encodes reserves in a SUB-grain token fraction (e.g. 2.8e-37
// USDT), which this correctly collapses to "0" so it is never mistaken for a swap's counter leg.
function quantTok(amountStr, dec) {
  if (dec < 0) return String(amountStr);
  const neg = String(amountStr).startsWith("-");
  const parts = String(amountStr).replace(/^-/, "").split(".");
  const ip = (parts[0] || "0").replace(/^0+(?=\d)/, ""), fp = (parts[1] || "").slice(0, dec);
  let s = ip + (fp ? "." + fp : "");
  if (fp) s = s.replace(/0+$/, "").replace(/\.$/, "");   // fractional trailing zeros only — keep an integer's ("100")
  s = s || "0";
  return (neg && s !== "0" ? "-" : "") + s;
}
// Classify a transaction from its coins + the node's own `difference`. Shared by fresh normalize() and the one-time
// re-normalize of stored rows. When a foreign (covenant) coin is present, `nodeDiff` counts it and a pool swap nets
// to ~0 → it would show as split/self; we instead take the wallet's TRUE net over OWN coins (what a plain node
// reports) so swaps read as Bought/Sold MINIMA. With no own-address info, or no covenant coin, we use `nodeDiff`.
function classify(inputs, outputs, nodeDiff) {
  nodeDiff = nodeDiff || {};
  const inCount = inputs.length, outCount = outputs.length;
  const hasForeign = inputs.some(c => !ownAddr(c)) || outputs.some(c => !ownAddr(c));
  const ownIn = inputs.filter(ownAddr), ownOut = outputs.filter(ownAddr);
  let diff = (HIST_OWN && HIST_OWN.size && hasForeign && (ownIn.length || ownOut.length))
    ? signedNet(ownIn, ownOut) : nodeDiff;
  // Quantize each token leg to its grain so covenant reserve-dust drops out (a pool deposit/withdraw is then a plain
  // MINIMA Sent/Received, not a spurious "Sold N MINIMA for 0.0000…"). No-op for already-grain node differences.
  if (HIST_OWN && HIST_OWN.size) {
    const cleaned = {};
    for (const t of Object.keys(diff)) cleaned[t] = quantTok(diff[t], tokDec(t, inputs, outputs));
    diff = cleaned;
  }
  let primTok = MINIMA, primAmt = "0";
  for (const tid of Object.keys(diff)) if (absCmp(diff[tid], primAmt) > 0) { primTok = tid; primAmt = diff[tid]; }
  const signed = String(primAmt), neg = signed.startsWith("-");
  const isZero = /^-?0*\.?0*$/.test(signed);
  let direction = isZero ? "self" : (neg ? "out" : "in");
  let kind = "normal";
  if (direction === "self") {
    if (outCount > inCount && outCount > 1) kind = "split";
    else if (inCount > outCount && inCount > 1) kind = "consolidation";
  }
  let amount = signed.replace(/^-/, "");
  if (kind === "split" || kind === "consolidation") {
    const totals = {};
    for (const o of outputs) totals[o.tokenid] = decAdd(totals[o.tokenid] || "0", o.amount || "0");
    let domTok = MINIMA, domAmt = "0";
    for (const tid of Object.keys(totals)) if (absCmp(totals[tid], domAmt) > 0) { domTok = tid; domAmt = totals[tid]; }
    primTok = domTok; amount = domAmt;
  }
  // Trade (pool swap / OTC): the net effect is MINIMA moving one way and exactly one token the other way. Reframe
  // it as BUYING or SELLING MINIMA against the token leg — the counter (token) leg is read back from `difference`
  // at render time.
  const nzToks = Object.keys(diff).filter(t => !/^-?0*\.?0*$/.test(String(diff[t])));
  if (nzToks.length === 2 && nzToks.indexOf(MINIMA) >= 0) {
    const other = nzToks.find(t => t !== MINIMA);
    const minNeg = String(diff[MINIMA]).startsWith("-");
    if (minNeg !== String(diff[other]).startsWith("-")) {
      kind = minNeg ? "sell" : "buy";                 // gave MINIMA = sold; received MINIMA = bought
      direction = minNeg ? "out" : "in";
      primTok = MINIMA; amount = String(diff[MINIMA]).replace(/^-/, "");
    }
  }
  const coinForTok = inputs.concat(outputs).find(c => c.tokenid === primTok);
  const tokenName = TOK.tokenName(coinForTok && coinForTok.token, primTok);
  const counterparty = (direction === "in" ? (inputs[0] && inputs[0].address) : (outputs[0] && outputs[0].address)) || "";
  return { direction, kind, tokenid: primTok, tokenName, amount: String(amount), difference: diff, counterparty, inCount, outCount };
}
function normalize(txpow, detail) {
  detail = detail || {};
  const hdr = txpow.header || {}, txn = (txpow.body && txpow.body.txn) || {};
  const inputs = (txn.inputs || []).map(coinLite), outputs = (txn.outputs || []).map(coinLite);
  const c = classify(inputs, outputs, detail.difference || {});
  return { txpowid: txpow.txpowid, block: parseInt(hdr.block, 10) || 0, time: parseInt(hdr.timemilli, 10) || 0,
    istransaction: !!txpow.istransaction, isblock: !!txpow.isblock, size: parseInt(txpow.size, 10) || 0,
    burn: String(txpow.burn != null ? txpow.burn : "0"),
    direction: c.direction, kind: c.kind, tokenid: c.tokenid, tokenName: c.tokenName, amount: c.amount,
    counterparty: c.counterparty, inCount: c.inCount, outCount: c.outCount,
    difference: c.difference, inputs, outputs, state: txn.state || [] };
}
// One-time re-classification of already-stored rows after a normalize() logic change (gated by HIST_NORM_VER). Only
// runs once own-address info is available; recomputes from each row's stored coins and upserts the ones that change.
async function renormalizeStored() {
  if (!HIST_OWN || !HIST_OWN.size) return;                              // no own-address info → leave stored rows as-is
  if (localStorage.getItem("histNormVer") === String(HIST_NORM_VER)) return;
  try {
    const rows = await api.histGet();                                    // every stored row (coins included)
    const out = [];
    for (const r of rows) {
      const inputs = r.inputs || [], outputs = r.outputs || [];
      if (!inputs.length && !outputs.length) continue;                   // nothing to reclassify from
      const c = classify(inputs, outputs, r.difference || {});
      if (c.kind === r.kind && c.direction === r.direction && c.amount === String(r.amount)) continue;
      out.push(Object.assign({}, r, { direction: c.direction, kind: c.kind, tokenid: c.tokenid,
        tokenName: c.tokenName, amount: c.amount, difference: c.difference, counterparty: c.counterparty }));
    }
    for (let i = 0; i < out.length; i += 500) await api.histAdd(out.slice(i, i + 500));
    localStorage.setItem("histNormVer", String(HIST_NORM_VER));
  } catch (e) { /* transient; retried next session (version marker only set on success) */ }
}
// Pager: fetch history in pages and persist into the local DB. Over HTTP RPC there is NO 256KB response cap
// (that is an Android-Binder limit — we are a jar over loopback HTTP), so we page at the node's own default of
// 100. The halve-on-"over" below is only a safety fallback if a single page errors; incremental sync stops at
// the first already-stored txpowid, and a "Load older" pull runs to an empty page or a generous row budget.
const HIST_PAGE = 100;          // node default (was 8 — a native-Binder holdover)
const HIST_OLDER_BUDGET = 2000; // rows fetched per "Load older" click
// Returns { fetched, reachable }. `reachable` = the node served at least one page (so a caller like the one-time
// rebuild can tell "node down, retry later" apart from "nothing new"). opts.rebuild re-fetches from offset 0 and
// UPSERTS every row (no stop-at-known) so a coinLite/normalize change re-writes the whole stored history.
async function syncHistory(opts) {
  opts = opts || {};
  if (HIST_SYNCING) return { fetched: 0, reachable: false, completed: false }; HIST_SYNCING = true;
  let reachable = false, fetched = 0, completed = false;   // completed = the loop reached a clean end (empty page / all-known), not a node error
  try {
    if (!HIST_OWN || !HIST_OWN.size) await loadOwnAddresses();   // classify new rows over own coins (native's view)
    const upsertAll = !!(opts.older || opts.rebuild);            // don't stop at the first already-stored txpowid
    const known = upsertAll ? null : new Set((await api.histGet()).map(r => r.txpowid));
    let offset = opts.older ? histOldestOffset : 0, max = HIST_PAGE, skips = 0, hitKnown = false;
    let batch = [];
    const flushBatch = async () => { if (batch.length) { await api.histAdd(batch); batch = []; } };
    for (;;) {
      let page;
      try {
        const j = await api.cmd(`history relevant:true max:${max} offset:${offset}`);
        if (j && j.status === true && j.response) { reachable = true; page = { txpows: j.response.txpows || [], details: j.response.details || [] }; }
        else page = { over: true };
      } catch (e) { page = { over: true }; }
      if (page.over) { if (max > 1) { max = Math.floor(max / 2); continue; } if (skips < 3) { skips++; offset += 1; max = HIST_PAGE; continue; } break; }
      if (!page.txpows.length) { completed = true; break; }   // natural end of history
      for (let i = 0; i < page.txpows.length; i++) {
        const row = normalize(page.txpows[i], page.details[i]);
        if (!row.txpowid) continue;
        if (!upsertAll && known.has(row.txpowid)) { hitKnown = true; break; }
        batch.push(row); fetched++;
      }
      if (hitKnown) { completed = true; break; }
      offset += page.txpows.length; max = HIST_PAGE; skips = 0;
      if (batch.length >= 500) await flushBatch();          // bound memory/IPC on a deep first sync
      if (opts.older && fetched >= HIST_OLDER_BUDGET) break;
    }
    await flushBatch();
    // rebuild reaches the end, so it advances the "oldest" watermark too (Math.max branch) — no redundant re-scan later.
    histOldestOffset = opts.older ? offset : Math.max(histOldestOffset, offset);
    await renderHistoryList();
  } finally { HIST_SYNCING = false; }
  return { fetched, reachable, completed };
}
// One-time re-fetch of the whole stored history after a capture/normalize change that needs FRESH node data (the
// stored coins can't be re-decoded in place — e.g. capturing `tokenamount`, dropped by older coinLite). Gated by
// HIST_REBUILD_VER; the marker is set ONLY once the rebuild reached the natural END of history (reachable AND
// completed) — a node-down or mid-stream-truncated launch leaves the marker unset and retries next session, so no
// older rows are left permanently stale with the pre-tokenamount amounts.
const HIST_REBUILD_VER = 1;
async function maybeRebuildHistory() {
  if (localStorage.getItem("histRebuildVer") === String(HIST_REBUILD_VER)) return false;
  const r = await syncHistory({ rebuild: true });
  if (r && r.reachable && r.completed) { localStorage.setItem("histRebuildVer", String(HIST_REBUILD_VER)); return true; }
  return r && r.reachable;   // reached the node (rows updated) but not the end → don't mark done; still skip renormalize this render
}
function histType(r) { return r.kind !== "normal" ? r.kind : (r.direction === "in" ? "Received" : r.direction === "out" ? "Sent" : "Self"); }
function histDate(ms) { return ms ? new Date(ms).toISOString().slice(0, 19).replace("T", " ") : ""; }
// Copy/CSV export the CURRENTLY FILTERED set (not just what's on screen), with the richer columns.
const HIST_COLS = ["date", "type", "direction", "amount", "token", "counter_amount", "counter_token", "fee", "counterparty", "txpowid", "block", "inputs", "outputs", "deltas"];
function histCells(r) {
  const deltas = Object.keys(r.difference || {}).map(t => `${TOK.shortId(t)}:${TOK.tidyAmount(r.difference[t])}`).join(" ");
  const tc = (r.kind === "buy" || r.kind === "sell") ? tradeCounter(r) : null;   // the mxUSDT (token) leg of a swap
  return [histDate(r.time), histType(r), r.direction || "", TOK.tidyAmount(r.amount), r.tokenName,
    tc ? TOK.tidyAmount(tc.amt) : "", tc ? tc.name : "",
    (r.burn != null ? TOK.tidyAmount(r.burn) : ""), labelFor(r.counterparty) || r.counterparty || "", r.txpowid, r.block,
    r.inCount != null ? r.inCount : "", r.outCount != null ? r.outCount : "", deltas];
}
async function histExportRows() {
  return (await api.histQuery(Object.assign(histQueryArgs(), { limit: 1000000, offset: 0 }))) || [];
}
async function copyHistory() {
  const rows = await histExportRows();
  const lines = rows.map(r => histCells(r).join("\t"));
  copy([HIST_COLS.join("\t"), ...lines].join("\n"));
  toast(`Copied ${rows.length} rows ✓`, "ok");
}
async function exportHistory() {
  const rows = await histExportRows();
  // Quote for CSV; neutralize spreadsheet formula-injection (a token name like "=HYPERLINK(...)" is attacker-set) by
  // prefixing a single quote when a cell leads with a formula trigger — Excel/Sheets evaluate those even when quoted.
  const q = (v) => { let s = String(v == null ? "" : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const lines = rows.map(r => histCells(r).map(q).join(","));
  const csv = [HIST_COLS.join(","), ...lines].join("\r\n");
  const p = await api.exportCsv(csv, "minima-history.csv");
  toast(p ? "Saved CSV ✓" : "Export cancelled", p ? "ok" : "");
}

// ---- Terminal (full node console — runs commands immediately, no guard) ----
// Autocomplete: TermComplete (termcomplete.js, ported from apks/terminalide) suggests
// commands → params → param values as you type; Tab accepts, arrows navigate, Esc closes.
function termSugUpdate() {
  const inp = el("termIn"); if (!inp) return;
  const res = TermComplete.suggest(inp.value, inp.selectionStart);
  SUG_ITEMS = res.items.slice(0, SUG_MAX); SUG_SEL = 0;
  const hint = el("termHint");
  if (res.paramHint) { hint.textContent = res.paramHint; hint.style.display = ""; }
  else hint.style.display = "none";
  termSugRender();
}
function termSugRender() {
  const box = el("termSug");
  if (!SUG_ITEMS.length) { box.style.display = "none"; box.innerHTML = ""; return; }
  box.innerHTML = SUG_ITEMS.map((it, i) =>
    `<div class="termsug__row${i === SUG_SEL ? " termsug__row--sel" : ""}" data-i="${i}">` +
    `<span class="termsug__l">${esc(it.label)}</span>` +
    (it.required ? `<span class="termsug__req">required</span>` : "") +
    (it.desc ? `<span class="termsug__d">${esc(it.desc)}</span>` : "") + `</div>`).join("");
  box.style.display = "";
  // mousedown (not click): fires before the input's blur, and preventDefault keeps focus in the input
  for (const row of box.children) row.onmousedown = (e) => { e.preventDefault(); termSugAccept(SUG_ITEMS[+row.dataset.i]); };
  const sel = box.children[SUG_SEL]; if (sel) sel.scrollIntoView({ block: "nearest" });
}
function termSugClose() {
  SUG_ITEMS = []; SUG_SEL = 0;
  const box = el("termSug"), hint = el("termHint");
  if (box) { box.style.display = "none"; box.innerHTML = ""; }
  if (hint) hint.style.display = "none";
}
function termSugAccept(item) {
  const inp = el("termIn"), cur = inp.value, caret = inp.selectionStart;
  inp.value = TermComplete.apply(cur, caret, item);   // re-derived at accept time, splices the token only
  const c = TermComplete.applyCaret(cur, caret, item);
  inp.setSelectionRange(c, c);
  termSugUpdate();                                    // Tab flows onward: command → params → values
}
function appendTerm(s) {
  TERM_OUT += (TERM_OUT ? "\n" : "") + s;
  if (TERM_OUT.length > 20000) TERM_OUT = TERM_OUT.slice(TERM_OUT.length - 20000);
  const out = el("termOut"); if (out) { out.textContent = TERM_OUT; out.scrollTop = out.scrollHeight; }
}
/** Run ONE command that shows a seed or a private key: the typed phrase (SHOW SEED / SHOW KEY) and the system's prompt are
 *  checked in the main process for this exact command, which then runs once. Its answer is text in one node that hides
 *  itself after 60 s and when the window is left; nothing of it reaches the Terminal's output, history or Copy. */
async function termSecret(c, kind) {
  const phrase = kind === "seed" ? "SHOW SEED" : kind === "change" ? "CHANGE KEYS" : "SHOW KEY";
  const typed = await showPrompt(kind === "seed" ? "This command shows the seed phrase" : kind === "change" ? "This command changes this wallet's keys or their lock" : kind === "secret" ? "This command shows passwords or a private key" : "This command shows a private key", "", phrase, { ok: "Run it once",
    message: (kind === "change" ? "It can lock, unlock, wipe or restore the keys that hold your coins, and it may carry your seed phrase or password." : "Anyone who sees the answer can take every coin it controls.") + " The answer is shown apart from the Terminal, for a minute, and is not kept in the history or the output. Type " + phrase + " to run it." });
  if (typed == null) return;
  let r, g;
  try { g = await api.cmdGate(c, typed); r = await api.cmd(c); }
  catch (e) { const m = String((e && e.message) || ""); toast(/cancel/i.test(m) ? "Cancelled" : /exactly/.test(m) ? "Type " + phrase + " exactly to continue." : m.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), "err"); return; }
  appendTerm("> (a command that shows a secret was run; its answer is not kept here)");
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="termSecOv"><div class="modal"><div class="modal__title">Answer</div>
    <div class="view__desc" style="color:var(--red)">⚠ Keep this secret. This closes by itself after 60 seconds, and when you leave this window.</div>
    ${g && g.system === true ? "" : `<div class="view__desc" style="color:var(--red)">No Touch ID check took place: this computer offered none, so the typed phrase and a confirmation were the only checks.</div>`}
    <pre class="mono" id="termSecText" style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:50vh;overflow:auto"></pre>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="termSecClose">Close</button></div></div></div>`);
  const ov = el("termSecOv"); el("termSecText").textContent = JSON.stringify(r, null, 2); r = null;
  const hidden = () => { if (document.hidden) close(); };
  const close = () => { clearTimeout(timer); window.removeEventListener("blur", close); document.removeEventListener("visibilitychange", hidden); if (ov) ov.remove(); };
  const timer = setTimeout(close, 60000);
  window.addEventListener("blur", close); document.addEventListener("visibilitychange", hidden);
  el("termSecClose").onclick = close; ov.onclick = (e) => { if (e.target.id === "termSecOv") close(); };
}
// One Terminal command (0.18.194). The kind is asked FIRST (main/cmdgate.js through mcd:cmdKind), so an ordinary command is
// echoed and put in history at once, as before 0.18.173: a send can take three minutes, and showing nothing until it came back
// invited a second send. A command that shows a secret goes to its own gate and dialog (never into the history or the output);
// a chain holding one is refused here (and again by the main process, which stays the gate). While a signing command runs, the
// same text typed again only gets a note; typing it once more after the note runs it.
const TERM_BUSY = new Set();
let TERM_WARNED = "";
async function termSubmit(c) {
  let k;
  try { k = await api.cmdKind(c); } catch (e) { k = null; }
  if (!k) { appendTerm("error: the command could not be checked before running. Nothing was run."); return; }
  if (k.kind && !k.chain) { termSecret(c, k.kind); return; }
  if (k.kind && k.chain) { appendTerm("error: this chain holds vault, seedrandom or keys action:genkey, which show a seed or a private key. Run that command on its own. Nothing was run."); return; }
  if (k.write && TERM_BUSY.has(c) && TERM_WARNED !== c) {
    TERM_WARNED = c;
    appendTerm("note: the same command is still running (a send can take up to 3 minutes). Type it again to run it a second time anyway.");
    return;
  }
  TERM_WARNED = "";
  if (!k.secretValues) { TERM_HIST.push(c); termIdx = TERM_HIST.length; }   // a phrase, password, seed or private key is never kept in ↑ history (0.18.222)
  appendTerm("> " + (k.shown || c));                                         // and never echoed: main's masked text
  if (k.write) TERM_BUSY.add(c);
  let r, err = null;
  try { r = await api.cmd(c); } catch (x) { err = x; }
  finally { if (k.write) TERM_BUSY.delete(c); }
  appendTerm(err ? "error: " + (err && err.message || err) : JSON.stringify(r, null, 2));
}
function renderTerminal() {
  const out = el("termOut"), inp = el("termIn");
  out.textContent = TERM_OUT; out.scrollTop = out.scrollHeight;
  el("termClear").onclick = () => { TERM_OUT = ""; out.textContent = ""; };
  el("termCopy").onclick = () => copy(TERM_OUT);
  inp.onkeydown = async (e) => {
    if (e.key === "Enter") {                          // Enter ALWAYS submits, dropdown open or not
      const c = inp.value.trim(); if (!c) return;
      inp.value = ""; termSugClose();
      termSubmit(c);
    } else if (e.key === "Escape") {                  // the escape hatch to reach ↑ history while suggestions are up
      if (SUG_ITEMS.length) { e.preventDefault(); termSugClose(); }
    } else if (e.key === "Tab") {
      e.preventDefault();
      if (SUG_ITEMS.length) termSugAccept(SUG_ITEMS[Math.min(SUG_SEL, SUG_ITEMS.length - 1)]);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      if (SUG_ITEMS.length) {                         // dropdown open → move highlight (wraps)
        SUG_SEL = (SUG_SEL + d + SUG_ITEMS.length) % SUG_ITEMS.length; termSugRender();
      } else if (TERM_HIST.length) {                  // else history, as before
        termIdx = Math.max(0, Math.min(TERM_HIST.length, termIdx + d));
        inp.value = TERM_HIST[termIdx] || "";
        inp.setSelectionRange(inp.value.length, inp.value.length);
        termSugUpdate();
      }
    }
  };
  inp.oninput = termSugUpdate;                        // typing / paste / cut
  inp.onblur = termSugClose;                          // focus loss (incl. tab switch, click-outside) closes
  // Caret moves (←/→/Home/End/mouse click) retrigger suggestions, like terminalide's
  // setOnCaretMoved. Property assignment = one listener no matter how often we re-render.
  document.onselectionchange = () => { if (document.activeElement === el("termIn")) termSugUpdate(); };
  inp.focus();
  termSugUpdate();
}

// ---- Settings --------------------------------------------------------------
async function renderSettings() {
  const host = el("settingsBody");
  // The node is off, crashed or cannot start: every recovery action is still here, never greyed out (0.18.384; 0.18.385, as Pandamonium
  // Desktop: all of Settings, each action that needs the node starts it first, ensureNodeUp). Resync rebuilds the chain through the
  // node's own boot rescue, the data folder copied aside first (main.js rebuildChain).
  const [addr, keys, scripts] = running ? await Promise.all([tryCmd("getaddress"), tryCmd("keys action:list"), tryCmd("scripts")]) : [null, null, null];
  const ku = keysInfo(keys);
  const kuRows = keyUsesRows(keys, scripts);
  const pct = ku.cap ? Math.min(100, Math.round(ku.used / ku.cap * 100)) : 0;
  const warn = pct >= 80;
  const labels = CFG.labels || {}, labelKeys = Object.keys(labels);
  const fullAddr = (addr && (addr.miniaddress || addr.address)) || "—";
  const kind = CFG.nodeKind === "minima" ? "minima" : "parlons";
  host.innerHTML = (running ? "" : `<div class="card" id="setOff"><div class="card__title">The node is not running</div>
      <div class="view__desc">Every action below still works. Resync rebuilds the chain from the MegaMMR host even when the node cannot start: the app copies the node's data folder aside first, then starts the node. Restore, backup and the other actions that need the node start it first.</div>
      <button class="btn btn--outline btn--full" id="setOffStart">Start node</button></div>`) + `
    <div class="card"><div class="card__title">Node</div>
      <div class="view__desc">${kind === "parlons"
        ? "This is the <b>Parlons Node</b>: a full Minima node plus your Parlons account (chat, calls, payments) under this node's seed, and a Maxima relay when you contribute. The Parlons tab is your account."
        : "This is the <b>plain Minima node</b>. The Parlons Node is the same node plus your Parlons account under this seed — same chain, same wallet, same data folder."}</div>
      <label class="prow"><input type="radio" name="setKind" value="parlons" ${kind === "parlons" ? "checked" : ""}><span class="prow__l">Parlons Node — node + your Parlons account (recommended)</span></label>
      <label class="prow"><input type="radio" name="setKind" value="minima" ${kind === "minima" ? "checked" : ""}><span class="prow__l">Plain Minima node — no Parlons account</span></label>
      <div class="field"><div class="field__label">Parlons Node memory (MB; 0 = automatic: 3072 with MegaMMR, else 1536)</div><input class="field__input" id="setHeap" inputmode="numeric" value="${esc(CFG.heapMb || 0)}" /></div>
      <button class="btn btn--outline btn--full" id="setKindApply">Apply and restart the node</button>
      <div class="status" id="setKindStatus"></div>
    </div>
    <div class="card" id="updCard"><div class="card__title">Updates</div>
      <div class="view__desc">minimaCore checks its own store feed for a newer build. Downloads are verified against the feed's sha256 and opened for you to install; nothing installs by itself.</div>
      <div id="updBody" class="view__desc">Checking…</div>
      <div class="seg"><button class="btn btn--sm btn--outline" id="updCheck">Check now</button><button class="btn btn--sm btn--primary" id="updGet" hidden>Download</button></div>
      <div class="status" id="updStatus"></div>
    </div>
    <div class="card"><div class="card__title">Wallet</div>
      <div class="field__label">Your address</div>
      <div class="addrbox addrbox__addr" id="setAddr" title="Click to copy" style="margin-top:0">${esc(fullAddr)}</div>
      <button class="btn btn--outline btn--full" id="setReveal" style="margin-top:8px">Reveal seed phrase</button>
      <div class="addrbox" id="setSeed" style="display:none;white-space:normal;line-height:1.6"></div>
      <button class="btn btn--outline btn--full" id="setRestore">Restore from a different seed…</button>
    </div>
    <div class="card"><div class="card__title">Faucet — get free Minima</div>
      <div class="view__desc">Request a tiny amount of Minima to your address — enough to get started and send minimaMail.</div>
      <div class="field"><div class="field__label">Your address</div>
        <div class="seg"><input class="field__input" id="faucetAddr" placeholder="Mx… or 0x…" value="${esc(fullAddr === "—" ? "" : fullAddr)}" />
          <button class="btn btn--outline btn--sm" id="faucetMine">My address</button></div></div>
      <button class="btn btn--outline btn--full" id="faucetGo">Request Minima</button>
      <div class="status" id="faucetStatus"></div>
    </div>
    <div class="card"><div class="card__title">Resync chain</div>
      <div class="view__desc">Re-fetch the chain and your coins from a MegaMMR host (seconds). Use if the node is stuck or behind — with just a host, your seed, keys and key-uses are left untouched.</div>
      <div class="field"><div class="field__label">MegaMMR host (ip:port)</div><input class="field__input" id="setResyncHost" value="${esc(CFG.megammrHost)}" /></div>
      <label class="prow" style="margin-top:4px"><input type="checkbox" id="setResyncAdv"><span class="prow__l">Advanced parameters (full megammrsync)</span></label>
      <div id="setResyncAdvBox" style="display:none">
        <div class="view__desc" style="color:var(--amber)">⚠ Providing a seed phrase performs a FULL WALLET RESET to that seed (regenerates keys, sets key-uses) — not a plain resync. Leave the phrase blank for the safe chain-only resync.</div>
        <div class="field"><div class="field__label">Seed phrase (optional — resets the wallet)</div><textarea class="field__input" id="setResyncPhrase" rows="2" placeholder="blank = plain resync"></textarea></div>
        <label class="prow"><input type="checkbox" id="setResyncAnyphrase"><span class="prow__l">anyphrase (seed is any text, not BIP39 words)</span></label>
        <div class="field"><div class="field__label">Key-uses (at least the signatures this seed has ever made; required with a seed; at most 250000)</div><input class="field__input" id="setResyncKeyuses" placeholder="0 if brand new" inputmode="numeric" /></div>
        <div class="field"><div class="field__label">Keys to generate (default 64)</div><input class="field__input" id="setResyncKeys" placeholder="64" inputmode="numeric" /></div>
        <div class="field"><div class="field__label">Restore from backup file (optional)</div><input class="field__input" id="setResyncFile" placeholder="path to a .bak file" /></div>
        <div class="field"><div class="field__label">Backup password (optional)</div><input class="field__input" id="setResyncPassword" type="password" /></div>
      </div>
      <button class="btn btn--outline btn--full" id="setResync">Resync now</button>
    </div>
    <div class="card"><div class="card__title">Signing keys (WOTS safety)</div>
      <div class="view__desc">Each key can sign a limited number of times; reusing an exhausted one-time key can lose funds. The node rotates keys automatically — this shows your headroom.</div>
      <div class="health"><div class="health__row"><span>Most-used key</span><span>${esc(ku.used)} / ${esc(ku.cap)} sigs${ku.count ? " · " + ku.count + " keys" : ""}</span></div>
        <div class="health__track"><div class="health__fill${warn ? " health__fill--warn" : ""}" style="width:${pct}%"></div></div></div>
      ${warn ? `<div class="status status--warn">⚠ A signing key is ${pct}% used — generate fresh keys or restore with the correct key-uses before it exhausts.</div>` : ""}
    </div>
    <div class="card"><div class="card__title">Address key-uses</div>
      <div class="view__desc">Every signing key can sign up to 262,144 times before it exhausts, and a one-time key that signs the same leaf twice is unsafe. This lists each key's address and how many signatures it has used. "Deep reuse audit" cross-checks the chain via your KeyUses service — the node's own counter can under-report.</div>
      <div id="kuList" class="ku-list">${kuRows.length ? kuRows.map(kuRowHtml).join("") : `<div class="view__desc">No keys reported.</div>`}</div>
      <button class="btn btn--outline btn--full" id="kuAudit" style="margin-top:10px">Deep reuse audit</button>
      <div class="status" id="kuAuditStatus"></div>
      <div class="view__desc" style="font-size:11px;margin-top:2px">The deep audit sends this node's public keys and their addresses to the KeyUses service (eurobuddha.com) to check the chain for real reuse. It runs only when you press the button. Nothing else leaves your node.</div>
    </div>
    <div class="card"><div class="card__title">Backup</div>
      <div class="view__desc">Writes an encrypted recovery backup into the node's data folder. Your seed phrase (above) is the ultimate backup.</div>
      <div class="field"><input class="field__input" id="bkPw" type="password" placeholder="backup password" /></div>
      <button class="btn btn--outline btn--full" id="setBackup">Create encrypted backup</button>
    </div>
    <div class="card"><div class="card__title">Address labels</div>
      ${labelKeys.length ? labelKeys.map(a => `<div class="kv"><span class="kv__k" style="word-break:break-all">${esc(labels[a])} <span style="color:var(--dim2);font-size:11px">${esc(short(a, 24))}</span></span><button class="btn btn--sm btn--outline lbl-del" data-addr="${esc(a)}">Delete</button></div>`).join("") : `<div class="view__desc">No labels yet. Name an address in the Receive tab.</div>`}
    </div>
    <div class="card"><div class="card__title">History</div>
      <div class="view__desc">Your transaction history is stored locally (the node prunes old data). Clear it if you switch wallets.</div>
      <button class="btn btn--outline btn--full" id="setClearHist">Clear local history</button>
    </div>
    <div class="card"><div class="card__title">Diagnostics</div>
      <div class="field"><input class="field__input" id="diagCmd" placeholder="a node command, e.g. status" /></div>
      <button class="btn btn--sm btn--outline" id="diagGo">Run</button>
      <pre class="logbox" id="diagOut"></pre>
    </div>
    <div class="card"><div class="card__title">Appearance</div>
      <button class="btn btn--outline btn--full" id="setTheme">Theme: ${esc(CFG.theme)}</button>
    </div>
    <div class="card"><div class="card__title">Open at login</div>
      <div class="view__desc">Start minimaCore — and so your node — when you log in to this computer. It opens to the tray on Mac. Uses the OS login items on Mac and Windows and the autostart folder on Linux.</div>
      <button class="btn btn--outline btn--full" id="setAutostart">${CFG.openAtLogin ? "Stop opening at login" : "Open at login"}</button>
    </div>`;
  el("setAddr").onclick = () => copy(fullAddr);
  el("faucetMine").onclick = async () => { const a = await tryCmd("getaddress"); if (a) el("faucetAddr").value = a.miniaddress || a.address || ""; };
  el("faucetGo").onclick = async () => {
    const addr = el("faucetAddr").value.trim();
    if (!validAddr(addr)) { toast("Enter a valid Mx… / 0x… address.", "err"); return; }
    const btn = el("faucetGo"), st = el("faucetStatus");
    btn.disabled = true; btn.textContent = "Requesting…"; st.textContent = "Contacting the faucet…"; st.className = "status status--dim";
    try { const r = await api.faucet(addr); st.textContent = r.message; st.className = "status " + (r.status ? "status--ok" : "status--err"); toast(r.message, r.status ? "ok" : "err"); }
    catch (e) { st.textContent = "Faucet error."; st.className = "status status--err"; }
    btn.disabled = false; btn.textContent = "Request Minima";
  };
  const drawUpdate = (u) => {
    const b = el("updBody"), g = el("updGet"); if (!b) return;
    if (u.error && !u.available) b.textContent = "Could not read the feed (" + u.error + "). Running v" + u.running + ".";
    else if (u.available) b.innerHTML = "<b>minimaCore " + esc(u.version) + "</b> is available (you run v" + esc(u.running) + ")" + (u.date ? " · " + esc(u.date) : "") + (u.notes ? "<br>" + esc(u.notes) : "") + (u.downloaded ? "<br>Downloaded to " + esc(u.downloaded) : "");
    else b.textContent = "You run the newest build, v" + u.running + (u.checkedAt ? " (checked " + new Date(u.checkedAt).toLocaleTimeString() + ")" : "") + ".";
    g.hidden = !u.available;
  };
  api.updateStatus().then(drawUpdate).catch(() => {});
  el("updCheck").onclick = async () => { el("updStatus").textContent = "Checking…"; try { const u = await api.updateCheck(); drawUpdate(u); el("updStatus").textContent = ""; } catch (e) { el("updStatus").textContent = e.message || String(e); } };
  el("updGet").onclick = async () => {
    el("updGet").disabled = true; el("updStatus").textContent = "Downloading — the file is verified against the feed before it is saved…";
    try { const r = await api.updateDownload(); el("updStatus").textContent = "Saved and verified: " + r.path + " — install it over this app, then relaunch."; drawUpdate(r.status); }
    catch (e) { el("updStatus").textContent = e.message || String(e); }
    el("updGet").disabled = false;
  };
  el("setKindApply").onclick = async () => {
    const want = (host.querySelector('input[name="setKind"]:checked') || {}).value === "minima" ? "minima" : "parlons";
    const heapMb = Math.max(0, parseInt(el("setHeap").value, 10) || 0);
    const stat = el("setKindStatus");
    el("setKindApply").disabled = true; stat.textContent = "Restarting the node…";
    try {
      await api.setNodeKind(want, heapMb);   // the heap size is saved with the kind, after the stop guard (0.18.223)
      CFG = await api.getConfig();
      stat.textContent = want === "parlons" ? "Parlons Node starting — see the Parlons tab." : "Plain Minima node starting.";
      toast("Node restarting…", "ok");
    } catch (e) { stat.textContent = ipcMsg(e); toast(ipcMsg(e), "err"); }
    el("setKindApply").disabled = false;
  };
  if (el("setOffStart")) el("setOffStart").onclick = () => { toast("Starting…"); api.nodeStart().catch(e => toast(ipcMsg(e), "err")); };
  el("setReveal").onclick = async () => { try { await ensureNodeUp(); } catch (e) { toast(ipcMsg(e), "err"); return; } settingsRevealSeed(); };
  el("setRestore").onclick = async () => { try { await ensureNodeUp(); } catch (e) { toast(ipcMsg(e), "err"); return; } showRestoreOverlay(); };
  el("setResyncAdv").onclick = () => { el("setResyncAdvBox").style.display = el("setResyncAdv").checked ? "" : "none"; };
  el("setResync").onclick = async () => {
    const rhost = el("setResyncHost").value.trim();
    if (!/^[\w.\-]+:\d+$/.test(rhost)) { toast("Host must be ip:port.", "err"); return; }
    let cmdStr = `megammrsync action:resync host:${rhost}`, resetsWallet = false;
    if (el("setResyncAdv").checked) {
      const phrase = el("setResyncPhrase").value.trim(), keyuses = el("setResyncKeyuses").value.trim();
      const keys = el("setResyncKeys").value.trim(), file = el("setResyncFile").value.trim(), password = el("setResyncPassword").value;
      if (phrase) {
        if (/["\\;\n\r\t]/.test(phrase)) { toast("Seed phrase has a \", \\, ; or line break the command can't carry.", "err"); return; }
        if (!/^\d+$/.test(keyuses)) { toast("Enter key-uses when providing a seed (0 if brand new) — reusing WOTS keys can lose funds.", "err"); return; }
        if (!/^\d{1,15}$/.test(keyuses) || Number(keyuses) > WW_KEYUSES_MAX) { toast(KEYUSES_TOO_HIGH, "err"); return; }   // 0.18.269
        cmdStr += ` phrase:"${phrase}"` + (el("setResyncAnyphrase").checked ? " anyphrase:true" : "");
        resetsWallet = true;
      }
      if (keyuses) { if (!/^\d+$/.test(keyuses)) { toast("Key-uses must be a whole number.", "err"); return; } if (!/^\d{1,15}$/.test(keyuses) || Number(keyuses) > WW_KEYUSES_MAX) { toast(KEYUSES_TOO_HIGH, "err"); return; } cmdStr += ` keyuses:${keyuses}`; }
      if (keys) { if (!/^\d+$/.test(keys)) { toast("Keys must be a whole number.", "err"); return; } cmdStr += ` keys:${keys}`; }
      if (file) { if (/[\s"\\;]/.test(file)) { toast("File path can't contain spaces, quotes or ;.", "err"); return; } cmdStr += ` file:${file}`; }
      if (password) { if (/[\s"\\;]/.test(password)) { toast("Password can't contain spaces, quotes or ;.", "err"); return; } cmdStr += ` password:${password}`; }
    }
    // A plain resync, the node on or off, is the rebuild from the network (0.18.385, review R3): the data folder is copied aside first, a
    // running node is stopped and rebuilt through its own boot rescue (main.js rebuildChain). One with a seed or a backup file needs the
    // node running, so it is started first (a chain that does not load is rebuilt first, then try again).
    if (cmdStr === `megammrsync action:resync host:${rhost}`) { await rebuildChainAsk(rhost); return; }
    try { await ensureNodeUp(); } catch (e) { toast(ipcMsg(e), "err"); return; }
    const warn = resetsWallet
      ? "⚠ This RESETS your wallet to the entered seed (regenerates keys, sets key-uses). Continue?"
      : "Re-fetches the chain and your coins. Your seed, keys and key-uses are NOT changed. Continue?";
    // showConfirm, not the browser's blocking confirm(): the rest of the app uses it, and this is the
    // dialog in front of a wallet RESET. A native modal also freezes the renderer while it is open.
    if (!await showConfirm("Resync from " + rhost + "?", warn, resetsWallet ? "Reset and resync" : "Resync", resetsWallet)) return;
    const btn = el("setResync"); btn.disabled = true; btn.textContent = "Resyncing…";
    try { await cmd(cmdStr); CFG = await api.saveConfig({ megammrHost: rhost });
      if (resetsWallet) { try { await api.mailInvalidate(); } catch (e) {} resetMailState(); try { await api.ppInvalidate(); } catch (e) {} resetPpState(); try { await api.axInvalidate(); } catch (e) {} resetAxState(); }   // seed reset → re-derive the mail identity
      toast("Resync complete ✓", "ok"); renderBalances(); }
    catch (e) { toast("Resync failed: " + e.message, "err"); }
    btn.disabled = false; btn.textContent = "Resync now";
  };
  el("setBackup").onclick = async () => {
    const pw = el("bkPw").value.trim();
    if (!pw) { toast("Enter a backup password."); return; }
    // A `"` closes password:"…" early, so the node encrypted the backup under a DIFFERENT password than the
    // one typed and reported success — the user only finds out when a restore fails, with funds behind it.
    // The resync handler forty lines up already guards its password this way; this one didn't.
    if (/["\\;]/.test(pw) || /[\n\r\t]/.test(pw)) {
      toast("Backup password can't contain a \", a \\, a ; or a line break: the node can't carry it safely.", "err"); return;
    }
    try { await ensureNodeUp(); await cmd(`backup password:"${pw}"`); toast("Encrypted backup written to the node data folder ✓", "ok"); }
    catch (e) { toast("Backup failed: " + e.message, "err"); }
  };
  host.querySelectorAll(".lbl-del").forEach(btn => btn.onclick = async () => {
    const nl = Object.assign({}, CFG.labels); delete nl[btn.dataset.addr];
    CFG = await api.saveConfig({ labels: nl }); toast("Label removed", "ok"); renderSettings();
  });
  el("setClearHist").onclick = async () => { await api.histClear(); toast("Local history cleared ✓", "ok"); };
  el("diagGo").onclick = async () => { const c = el("diagCmd").value.trim(); if (!c) return; try { const r = await api.cmd(c); el("diagOut").textContent = JSON.stringify(r, null, 2); } catch (e) { el("diagOut").textContent = e.message; } };
  el("setTheme").onclick = () => { cycleTheme(); renderSettings(); };
  el("setAutostart").onclick = async () => {
    const on = !CFG.openAtLogin;
    CFG = await api.saveConfig({ openAtLogin: on });
    const li = CFG.loginItem || {};
    if (li.ok === false) toast((on ? "Saved, but not registered: " : "Saved, but could not unregister: ") + (li.note || "unknown error"), "warn");
    else toast(on ? "minimaCore will open when you log in ✓" : "minimaCore will no longer open at login", "ok");
    renderSettings();
  };
  // key-uses panel: copy an address on click, and run the deep audit ONLY on the button (0.18.157: opening Settings sent
  // every public key of this node to the audit service by itself).
  if (el("kuList")) el("kuList").onclick = (e) => { const row = e.target.closest(".ku-row"); if (row && e.target.classList.contains("ku-addr") && row.dataset.addr) copy(row.dataset.addr); };
  if (el("kuAudit")) el("kuAudit").onclick = () => runKeyAudit(true);
}
function keysInfo(keys) {
  try {
    const arr = Array.isArray(keys) ? keys : (keys && keys.keys) || [];
    let used = 0, cap = 0;
    for (const k of arr) { used = Math.max(used, parseInt(k.uses, 10) || 0); cap = Math.max(cap, parseInt(k.maxuses, 10) || 0); }
    return { used, cap: cap || 262144, count: arr.length };
  } catch (e) { return { used: 0, cap: 262144, count: 0 }; }
}
// keys action:list has no address, so join each key to its default single-sig address via `scripts`
// (the `simple && default` row whose script is `RETURN SIGNEDBY(<pk>)`). Keyed on uppercased public key.
function keyAddrMap(scripts) {
  const arr = Array.isArray(scripts) ? scripts : (scripts && scripts.scripts) || [];
  const m = {};
  for (const s of arr) { if (s && s.publickey && s.simple && s.default) { const pk = String(s.publickey).toUpperCase(); if (!m[pk]) m[pk] = { address: s.address, miniaddress: s.miniaddress }; } }
  for (const s of arr) { if (s && s.publickey) { const pk = String(s.publickey).toUpperCase(); if (!m[pk]) m[pk] = { address: s.address, miniaddress: s.miniaddress }; } } // fallback: any script row
  return m;
}
function keyUsesRows(keys, scripts) {
  const arr = Array.isArray(keys) ? keys : (keys && keys.keys) || [];
  const map = keyAddrMap(scripts);
  return arr.map((k, i) => {
    const a = map[String(k.publickey || "").toUpperCase()] || {};
    return { i, publickey: k.publickey || "", address: a.address || "", miniaddress: a.miniaddress || "",
      uses: parseInt(k.uses, 10) || 0, cap: parseInt(k.maxuses, 10) || 262144 };
  }).sort((x, y) => y.uses - x.uses);   // most-used (riskiest) first
}
function kuRowHtml(r) {
  const pct = r.cap ? Math.min(100, Math.round(r.uses / r.cap * 100)) : 0;
  const near = pct >= 95 ? " ku-uses--red" : pct >= 80 ? " ku-uses--warn" : "";
  const who = r.miniaddress || r.address || ("key #" + (r.i + 1));   // full address; CSS ellipsizes only if too narrow
  return `<div class="row ku-row" data-pk="${esc(r.publickey)}" data-uses="${esc(r.uses)}" data-addr="${esc(r.miniaddress || r.address || "")}">
    <div class="row__mid"><div class="row__l1 ku-addr" title="Click to copy">${esc(who)}</div><div class="row__l2"><span class="ku-verdict"></span></div></div>
    <div class="row__r"><span class="ku-uses${near}">${esc(r.uses)}</span><span class="ku-cap"> / ${esc(r.cap)}</span></div></div>`;
}
// Deep reuse audit: send the node's public keys to the KeyUses service, join spend_blocks + reuse DB, classify
// each key (risk = reused OR on-chain sigs > local uses — the node counter can under-report). Patches rows in
// place (never rebuilds the panel). Graceful: an unreachable service leaves the local counts and says so.
let KU_AUDIT_AT = 0, KU_AUDITING = false;
const KU_AUDIT_GAP = 60000;
async function runKeyAudit(force) {
  const status = el("kuAuditStatus"); if (!status || KU_AUDITING) return;   // one audit at a time (button can't stack fetches)
  if (!force && KU_AUDIT_AT && (Date.now() - KU_AUDIT_AT) < KU_AUDIT_GAP) return;
  // Source public keys + local use-counts from the already-rendered rows (no redundant, race-prone re-fetch).
  const rows = Array.from(document.querySelectorAll("#kuList .ku-row"));
  const pubs = rows.map(r => r.dataset.pk).filter(Boolean);
  if (!pubs.length) return;
  KU_AUDIT_AT = Date.now(); KU_AUDITING = true;
  const btn = el("kuAudit"); if (btn) btn.disabled = true;
  const usesByPk = {}; rows.forEach(r => { if (r.dataset.pk) usesByPk[String(r.dataset.pk).toUpperCase()] = parseInt(r.dataset.uses, 10) || 0; });
  status.className = "status status--dim"; status.textContent = "Auditing your keys against the chain…";
  try {
  const audit = await api.keyAudit(pubs).catch(() => null);
  if (!audit || !audit.keys) {
    KU_AUDIT_AT = 0;   // transient failure → let the next panel-open retry instead of blocking for the whole window
    status.className = "status status--warn";
    status.textContent = "⚠ Reuse audit unavailable (KeyUses service unreachable) — showing local key-use counts only. Try again later.";
    return;
  }
  const byPk = {}; audit.keys.forEach(u => { if (u && u.publickey) byPk[String(u.publickey).toUpperCase()] = u; });
  const addrs = audit.keys.map(u => u && u.address).filter(Boolean);
  const reuse = await api.keyReuse(addrs).catch(() => null);
  const full = !!(reuse && reuse.results);
  const reuseByAddr = {}; if (full) reuse.results.forEach(r => { if (r && r.address) reuseByAddr[String(r.address).toUpperCase()] = r; });
  // 0.18.390: any confirmed re-use is red (one is enough to forge: a matured FutureCash stake was stolen one block after
  // payout from a leaf re-used once, 2026-12-16); a key signed in 2+ blocks is amber, never green. Precedence per key and
  // overall: confirmed re-use (red) > chain ahead of the node counter (red) > 2+ signatures (amber) > OK.
  let anyReuse = false, anyCountRisk = false, multi = 0, maxReuse = 0, recommended = 0;
  document.querySelectorAll("#kuList .ku-row").forEach(node => {
    const pk = String(node.dataset.pk || "").toUpperCase();
    const u = byPk[pk] || {};
    const local = usesByPk[pk] || 0;
    const sigs = Number(u.spend_blocks || 0);
    const rinfo = u.address ? reuseByAddr[String(u.address).toUpperCase()] : null;
    const reused = !!(rinfo && rinfo.reused);
    const reuseCount = reused ? Math.max(1, Number(rinfo.reuse_count) || 0) : 0;   // "reused" with no count is still one re-use
    const countRisk = sigs > local;
    if (reused) anyReuse = true; else if (countRisk) anyCountRisk = true; else if (sigs >= 2) multi++;
    if (reuseCount > maxReuse) maxReuse = reuseCount;
    recommended = Math.max(recommended, Math.max(sigs, local));
    const v = node.querySelector(".ku-verdict"); if (!v) return;
    if (reused) { v.className = "ku-verdict ku-v--risk"; v.textContent = "RE-USED ×" + reuseCount; }
    else if (countRisk) { v.className = "ku-verdict ku-v--risk"; v.textContent = "AT RISK · chain " + sigs + " > node " + local; }
    else if (sigs >= 2) { v.className = "ku-verdict ku-v--warn"; v.textContent = "USED ×" + sigs; }
    else { v.className = "ku-verdict ku-v--ok"; v.textContent = "OK · " + sigs + " on-chain"; }
  });
  const reco = recommended + 256;
  const cls = anyReuse || anyCountRisk ? "status--err" : multi ? "status--warn" : "status--ok";
  status.className = "status " + cls;
  status.textContent = (anyReuse
      ? "⛔ Key re-use detected — move these funds now (worst case: " + maxReuse + " uses). One re-use is enough to forge: the earlier signatures are public in block-explorer archives, and on 16 Dec 2026 a matured FutureCash stake was stolen from an address whose leaf had been re-used just once. Move all funds from the flagged addresses to a wallet from a brand-new seed now. "
      : anyCountRisk ? "⚠ Some keys are at risk (chain shows more signatures than the node counter). "
      : multi ? "⚠ Address signed more than once — not proven safe. Keys here that signed in 2 or more blocks: " + multi + ". That is safe only if every signature used a fresh one-time leaf. The witness archive found no leaf signed twice, but it cannot see every past signature (nothing before Aug 2024). If this seed was ever restored with too low a keyuses, run on two devices, or rolled back, treat it as re-used and move the funds to a brand-new seed. "
      : "✓ No reuse detected. ")
    + (full ? "" : "(reuse DB partial — treat as unverified.) ")
    + "Recommended key-uses for your next resync: " + reco + ".";
  } finally { KU_AUDITING = false; const b = el("kuAudit"); if (b) b.disabled = false; }
}

// ---- Send ------------------------------------------------------------------
async function renderSend() {
  const card = el("sendCard");
  if (!running) { card.innerHTML = `<div class="spin">Waiting for the node…</div>`; return; }
  // token dropdown source — the wallet's held coins/tokens (MINIMA first). No raw token-id typing.
  const bal = await tryCmd("balance") || [];
  SEND_TOKENS = bal.map(b => ({ tokenid: b.tokenid || MINIMA, name: TOK.tokenName(b.token, b.tokenid), sendable: b.sendable || "0",
    ticker: (b.tokenid || MINIMA) === MINIMA ? "MINIMA" : (TOK.ticker(b.token, b.tokenid) || "") }));
  if (!SEND_TOKENS.some(t => t.tokenid === MINIMA)) SEND_TOKENS.unshift({ tokenid: MINIMA, name: "Minima", sendable: "0", ticker: "MINIMA" });
  SEND_TOKENS.sort((a, b) => (a.tokenid === MINIMA ? -1 : b.tokenid === MINIMA ? 1 : 0));
  card.innerHTML = `
    <div class="seg" id="sendModes">
      <button class="btn btn--sm btn--primary" data-mode="send">Send</button>
      <button class="btn btn--sm btn--outline" data-mode="split">Split</button>
      <button class="btn btn--sm btn--outline" data-mode="consolidate">Consolidate</button>
    </div>
    <div id="sendForm"></div>`;
  const modes = card.querySelectorAll("#sendModes .btn");
  let mode = "send";
  const paint = () => {
    modes.forEach(b => b.className = "btn btn--sm " + (b.dataset.mode === mode ? "btn--primary" : "btn--outline"));
    sendForm(mode);
  };
  modes.forEach(b => b.onclick = () => { mode = b.dataset.mode; paint(); });
  paint();
}
function sendForm(mode) {
  const f = el("sendForm");
  if (mode === "send") {
    // Preselect the token if we arrived from a token-detail modal's "Send" action.
    const preselect = SEND_PRESELECT; SEND_PRESELECT = null;
    f.innerHTML = `
      <div class="field"><div class="field__label">To address</div><input class="field__input" id="sTo" placeholder="Mx… or 0x…" /></div>
      <div class="field"><div class="field__label">Amount</div>
        <div class="seg"><input class="field__input" id="sAmt" placeholder="0.0" /><button class="btn btn--outline btn--sm" id="sMax" type="button">Max</button></div>
        <div class="field__hint" id="sAvail"></div></div>
      <div class="field"><div class="field__label">Token</div><select class="field__input" id="sTok">${tokenOptions()}</select></div>
      <button class="btn btn--primary btn--full" id="sGo">Send</button>`;
    if (preselect) el("sTok").value = preselect;
    const tokOf = (tid) => SEND_TOKENS.find(x => x.tokenid === tid) || {};
    const sendableOf = (tid) => tokOf(tid).sendable || "0";
    const refreshAvail = () => {
      const t = tokOf(el("sTok").value);
      el("sAvail").textContent = "Available: " + TOK.tidyAmount(t.sendable || "0") + (t.ticker ? " " + t.ticker : "");
    };
    el("sTok").onchange = refreshAvail;
    el("sMax").onclick = () => { el("sAmt").value = TOK.tidyAmount(sendableOf(el("sTok").value)); };
    refreshAvail();
    el("sGo").onclick = async () => {
      const to = el("sTo").value.trim(), amt = el("sAmt").value.trim(), tok = el("sTok").value;
      if (!validAddr(to)) { toast("That doesn't look like a valid Mx… / 0x… address.", "err"); return; }
      if (!validAmt(amt)) { toast("Enter a positive amount (digits only).", "err"); return; }
      if (!validTok(tok)) { toast("Token id must be a 0x… hex value.", "err"); return; }
      const avail = sendableOf(tok);
      if (absCmp(amt, avail) > 0) { toast("Amount exceeds your spendable balance (" + TOK.tidyAmount(avail) + "). The rest is locked in scripts/pools.", "err"); return; }
      el("sGo").disabled = true; el("sGo").textContent = "Sending…";
      try {
        const chk = await tryCmd(`checkaddress address:${to}`);   // reject a malformed/unparseable recipient
        if (!chk) { toast("Couldn't validate the address (node busy?) — not sending.", "err"); el("sGo").disabled = false; el("sGo").textContent = "Send"; return; }
        // Review before it leaves. Every OTHER send in this app confirms first — minimaMail pay, ETH send,
        // AtomiX swap, the PandaPools actions, Vestr — and this is the one people use most. The recipient is
        // shown IN FULL so a mistyped or clipboard-swapped address has somewhere to be caught.
        const tname = tokOf(tok).name || (tok === MINIMA ? "MINIMA" : tok);
        if (!await showConfirm(`Send ${amt} ${tname}?`,
              `To\n${to}\n\nAmount\n${amt} ${tname}\n\nCheck the address above — this sends real funds and cannot be undone.`,
              "Send now", false)) {
          el("sGo").disabled = false; el("sGo").textContent = "Send"; return;
        }
        const r = await cmd(`send address:${to} amount:${amt}` + (tok && tok !== MINIMA ? ` tokenid:${tok}` : ""));
        toast("Sent ✓ " + short((r && r.txpowid) || "", 12), "ok", (r && r.txpowid) || null); el("sTo").value = el("sAmt").value = ""; refreshAvail();
      } catch (e) { toast(e.message, "err"); }
      el("sGo").disabled = false; el("sGo").textContent = "Send";
    };
  } else if (mode === "split") {
    f.innerHTML = `
      <div class="view__desc">Split your own coins into equal pieces (useful for parallel sends).</div>
      <div class="field"><div class="field__label">Token</div><select class="field__input" id="spTok">${tokenOptions()}</select></div>
      <div class="field"><div class="field__label">Amount to split</div><input class="field__input" id="spAmt" placeholder="0.0" /></div>
      <div class="field"><div class="field__label">Into how many coins (2–20)</div><input class="field__input" id="spN" value="10" /></div>
      <button class="btn btn--primary btn--full" id="spGo">Split</button>`;
    el("spGo").onclick = async () => {
      const amt = el("spAmt").value.trim(), n = parseInt(el("spN").value, 10) || 0, tok = el("spTok").value;
      if (!validAmt(amt)) { toast("Enter a positive amount (digits only).", "err"); return; }
      if (n < 2 || n > 20) { toast("Split into 2–20 coins."); return; }
      if (!validTok(tok)) { toast("Token id must be a 0x… hex value.", "err"); return; }
      el("spGo").disabled = true;
      try { const a = await cmd("getaddress"); const addr = a.miniaddress || a.address;
        await cmd(`send address:${addr} amount:${amt} split:${n}` + (tok && tok !== MINIMA ? ` tokenid:${tok}` : "")); toast("Split ✓", "ok"); }
      catch (e) { toast(e.message, "err"); }
      el("spGo").disabled = false;
    };
  } else {
    f.innerHTML = `
      <div class="view__desc">Merge many small coins of one token into fewer, larger coins.</div>
      <div class="field"><div class="field__label">Token</div><select class="field__input" id="coTok">${tokenOptions()}</select></div>
      <button class="btn btn--primary btn--full" id="coGo">Consolidate</button>`;
    el("coGo").onclick = async () => {
      const tok = el("coTok").value || MINIMA;
      if (!validTok(tok)) { toast("Token id must be a 0x… hex value.", "err"); return; }
      el("coGo").disabled = true;
      try { await cmd(`consolidate tokenid:${tok}`); toast("Consolidated ✓", "ok"); }
      catch (e) { toast(e.message, "err"); }
      el("coGo").disabled = false;
    };
  }
}

// ---- Node (status / config / update / logs) --------------------------------

/**
 * The "Network help" line for a contributing node.
 *
 * Only ONE thing proves inbound works: a real incoming peer. A router accepting the port mapping proves
 * nothing — verified on a Plusnet Hub Two, which stores the mapping with Enabled=1 and still leaves the
 * port shut. So the mapped copy says "asked your router", never "the port is open".
 *
 * We need no reachability service of our own: the Minima network IS the dial-back. A peer that learns our
 * address queues the connect-back immediately (P2PPeersChecker posts PEERS_CHECKPEERS as a Message, not a
 * timer), so a working setup shows incoming peers within seconds-to-minutes. That makes silence meaningful:
 * we hint at HINT_MS, and state it firmly once the jar's own hourly check has flipped isAcceptingInLinks off.
 */
const CONTRIB_HINT_MS = 15 * 60_000;

/** RFC1918 + CGNAT + link-local + loopback — i.e. not an address the outside world can reach. */
function isPrivateAddr(a) {
  return /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|127\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
    .test(String(a || ""));
}

function contribHelp(s, h, pm) {
  const port = CFG.basePort;
  if ((h.incoming || 0) > 0)
    return { color: "var(--green)", text: "● Reachable — " + h.incoming + " incoming peer" + (h.incoming === 1 ? "" : "s") };
  if (pm.state === "double_nat")
    return { color: "var(--amber)", text: "Your router is behind another one (carrier-grade NAT), so other nodes can't dial in. You still help by relaying blocks and transactions." };
  if (pm.state === "mapped") {
    const up = s.uptimeMs || 0;
    if (h.acceptingInLinks === false && up > 70 * 60_000)
      return { color: "var(--amber)", text: "Your router accepted the request but nothing is getting through — some routers report success without actually opening the port. You'll need to forward it yourself. You're still helping by relaying meanwhile.", howto: true };
    if (up > CONTRIB_HINT_MS)
      return { color: "var(--amber)", text: "No incoming peers yet. Other nodes normally dial back within minutes, so your router may have accepted the request without really opening the port — if this sticks, forward it yourself.", howto: true };
    return { color: "", text: "Asked your router to open port " + port + " — not confirmed yet. Waiting for the first incoming peer." };
  }
  if (pm.state === "searching") return { color: "", text: "Asking your router to open port " + port + "…" };
  if (pm.state === "no_gateway")
    return { color: "var(--amber)", text: "Your router didn't answer — automatic port opening (UPnP/NAT-PMP) is off or blocked. You can forward the port yourself, or keep helping as an outbound node.", howto: true };
  if (pm.state === "mapping_refused")
    return { color: "var(--amber)", text: "Your router refused to open port " + port + " — UPnP may be disabled, or that port is already forwarded to another device.", howto: true };
  if (pm.state === "error") return { color: "var(--amber)", text: "Port mapping error — retrying automatically." };
  return { color: "", text: "starting…" };
}

/**
 * The manual port-forward instructions. Automatic opening fails on a lot of home routers — silently, in
 * the Hub-2 case — so "forward it yourself" has to be a real answer, not a brush-off. Everything here is
 * discovered from the machine and the router (portmap.discoverHostInfo), so the user gets their own
 * numbers to copy rather than a generic doc telling them to go find them.
 */
function forwardHowTo(pm) {
  const port = CFG.basePort;
  const lan = pm.lanIp || "this Mac's IP address";
  const router = pm.routerName ? esc(pm.routerName) : "your router";
  const admin = pm.gatewayIp ? `<a href="http://${esc(pm.gatewayIp)}" target="_blank">http://${esc(pm.gatewayIp)}</a>` : "your router's admin page";
  return `<div class="howto">
    <div class="howto__h">How to open port ${esc(port)} yourself</div>
    <div class="howto__b">In ${router}'s settings (${admin}), find <b>Port forwarding</b> and add:</div>
    <div class="kv"><span class="kv__k">Protocol</span><span class="kv__v">TCP</span></div>
    <div class="kv"><span class="kv__k">External port</span><span class="kv__v">${esc(port)}</span></div>
    <div class="kv"><span class="kv__k">Internal port</span><span class="kv__v">${esc(port)}</span></div>
    <div class="kv"><span class="kv__k">Send to</span><span class="kv__v">${esc(lan)} (this Mac)</span></div>
    <div class="howto__b">Also reserve <b>${esc(lan)}</b> for this Mac in your router's DHCP settings — otherwise the
      address can change and the forward will quietly stop working.${pm.routerName ? ` Searching for “${router} port forwarding” will show the exact screens.` : ""}</div>
  </div>`;
}

/** A rebuild from the network (node-manager rescueChain), in words: where it is, or how it ended. */
function rescueWords(r) {
  if (r.result === "complete") return "Chain rebuilt from " + r.host + ". The node is running.";
  if (r.result === "notneeded") return "The node loaded its chain: no rebuild was needed.";
  if (r.result === "failed") return r.error || "The rebuild did not finish.";
  if (r.stage === "backup") return "Copying the node's data folder aside…";
  if (r.stage === "starting") return "Starting the node to rebuild its chain…";
  if (r.stage === "restarting") return "Chain rebuilt from " + r.host + ". Starting the node again…";
  return "Rebuilding the chain from " + r.host + "…" + (r.connected ? " Connected." : "") + (r.proofs != null ? " " + r.proofs + " coin proofs imported." : "");
}
const REBUILD_NOTE = "The app first copies the node's data folder aside, whole (wallet, keys and chain), and keeps the copy. Then the node rebuilds its chain from {host}, and the app starts it again.\n\n• Your wallet, keys and funds are not touched.\n• Any transaction still waiting to be mined is dropped.";
/**
 * The node, running, before an action that needs it (0.18.385, as Pandamonium Desktop 0.20.64): started if it is off, waited for (a
 * rebuild Rescue node begins after a broken boot is waited for too), and the reason said when it does not come up.
 */
async function ensureNodeUp() {
  let s = await api.nodeStatus();
  if (s.state !== "running") {
    if (s.state !== "starting") { toast("Starting the node first…"); s = await api.nodeStart(); }
    const grace = Date.now() + 5000;   // Rescue node on: its rebuild begins a moment after a broken boot has stopped (main.js brokenExit)
    for (const end = Date.now() + 10 * 60 * 1000; Date.now() < end && s.state !== "running"; await new Promise(r => setTimeout(r, 1000))) {
      s = await api.nodeStatus();
      if (s.state === "running" || (s.rescue && s.rescue.active)) continue;
      if (s.state === "error" && (s.cascadeBroken || s.megammrBroken) && CFG.rescueAuto !== false && Date.now() < grace) continue;
      if (s.state === "error" || s.state === "stopped") break;
    }
    if (s.state !== "running") {
      if (s.rescue && s.rescue.result === "failed" && s.rescue.error) throw new Error(s.rescue.error);
      if (s.cascadeBroken || s.megammrBroken) throw new Error("The node cannot load its chain. Rebuild it from the network first (Resync without advanced parameters, or the Node tab's button), then try again.");
      throw new Error(s.lastError || "The node did not start. Start it from the Node tab, then try again.");
    }
  }
  for (let i = 0; i < 100 && !running; i++) await new Promise(r => setTimeout(r, 50));   // the window has seen it too (renderActive), so nothing it opens next is closed by that
}
/** The Node tab's button (and Settings' Resync): rebuild the chain from the MegaMMR node, said in words. */
async function rebuildChainAsk(host) {
  host = host || CFG.megammrHost;
  if (!await showConfirm("Rebuild chain from the network?", REBUILD_NOTE.replace("{host}", host), "Rebuild chain from the network")) return null;
  toast("Rebuilding the chain from " + host + "…");
  try {
    const r = await api.rebuildChain(host); CFG = await api.getConfig();
    // the node's chain loaded, so it was resynced from host as asked, after the copy (main.js rebuildChain, 0.18.385)
    toast(r.how === "resync" ? (r.ok ? "Resync complete ✓ (the data folder was copied aside first)" : "Resync failed: " + (r.error || "the node did not run it. Look at the Logs.")) : r.rescue ? rescueWords(r.rescue) : "Done", r.ok ? "ok" : "err");
    return r;
  } catch (e) { toast(ipcMsg(e), "err"); return null; }
}
function renderNode(s) {
  s = s || { state: "?", health: null };
  const c = el("nodeCard");
  const h = s.health || {};
  const pm = s.portmap || {};
  const contributing = !!s.contribute;
  const help = contributing ? contribHelp(s, h, pm) : null;
  // The jar seeds its advertised address from a LAN guess and only learns the real one from the peer
  // req_ip/res_ip exchange, so for the first minutes p2pAddress is a private IP — never label that "public".
  const p2pIp = String(h.p2pAddress || "").split(":")[0];
  const showAddr = !!p2pIp && !isPrivateAddr(p2pIp);
  const addrOk = showAddr && !!pm.externalIp && p2pIp === pm.externalIp;
  c.innerHTML = `
    <div class="kv"><span class="kv__k">State</span><span class="kv__v">${esc(s.state)}</span></div>
    <div class="kv"><span class="kv__k">Version</span><span class="kv__v">${esc(h.version || "—")}</span></div>
    <div class="kv"><span class="kv__k">Block</span><span class="kv__v">${esc(h.block ?? "—")}</span></div>
    <div class="kv"><span class="kv__k">Peers</span><span class="kv__v">${esc(h.connections ?? "—")}</span></div>
    <div class="kv"><span class="kv__k">Role</span><span class="kv__v">${contributing ? "Contributing (server)" : "Light wallet"}</span></div>
    ${help ? `<div class="kv"><span class="kv__k">Network help</span><span class="kv__v"${help.color ? ` style="color:${help.color}"` : ""}>${esc(help.text)}</span></div>` : ""}
    ${help && help.howto ? forwardHowTo(pm) : ""}
    ${contributing && showAddr ? `<div class="kv"><span class="kv__k">Public address</span><span class="kv__v">${esc(h.p2pAddress)}${addrOk ? " ✓" : ""}</span></div>` : ""}
    <div class="kv"><span class="kv__k">Network</span><span class="kv__v">${esc(CFG.network)}</span></div>
    <div class="kv"><span class="kv__k">RPC port</span><span class="kv__v">${esc(s.rpcPort || CFG.basePort + 4)}</span></div>
    ${s.lastError ? `<div class="kv"><span class="kv__k">Error</span><span class="kv__v kv__v--red">${esc(s.lastError)}</span></div>` : ""}
    ${s.restartRequired ? `<div class="kv"><span class="kv__k">Restart required</span><span class="kv__v kv__v--red">${esc(s.restartRequired)}</span></div>` : ""}
    ${s.rescue ? `<div class="kv"><span class="kv__k">Rebuild from the network</span><span class="kv__v${s.rescue.result === "failed" ? " kv__v--red" : ""}">${esc(rescueWords(s.rescue))}</span></div>` : ""}
    ${s.rescue && s.rescue.backup ? `<div class="kv"><span class="kv__k">Copy of the data folder before the rebuild</span><span class="kv__v" style="word-break:break-all">${idHtml(s.rescue.backup)}</span></div>` : ""}
    ${s.rebuildOffered ? `<button class="btn btn--primary btn--full" id="nRebuild" style="margin-top:8px">Rebuild chain from the network</button>` : ""}
    ${s.portOwner ? `<div class="kv"><span class="kv__k">Port held by</span><span class="kv__v" style="word-break:break-all">pid ${esc(s.portOwner.pid)} · ${esc(s.portOwner.command)}</span></div>` : ""}
    <div class="seg" style="margin-top:10px">
      <button class="btn btn--sm btn--outline" id="nRestart">Restart node</button>
      ${s.state === "error" ? `<button class="btn btn--sm btn--outline" id="nReclaim">Stop any node on port ${esc(CFG.basePort)} and start</button>` : ""}
    </div>
    ${CFG.network !== "solo" ? `<button class="btn btn--outline btn--full" id="nContrib" style="margin-top:8px">Contribute to the network: ${contributing ? "On — turn off" : "Off — turn on"}</button>` : ""}
    <button class="btn btn--outline btn--full" id="nReconfig" style="margin-top:8px">Reconfigure node (network · new/restore · startup params)…</button>`;
  const nContrib = el("nContrib");
  if (nContrib) nContrib.onclick = async () => {
    const turnOn = !contributing;
    const msg = turnOn
      ? "Contribute to the network?\n\nYour node will accept incoming connections and help other nodes sync. This asks your router to open TCP " + CFG.basePort + " (UPnP), keeps ~50 days of block history (a one-time extra download), and restarts the node now.\n\nNot all routers allow this — if yours doesn't, you'll still help by relaying."
      : "Stop contributing?\n\nYour node goes back to a light wallet (outbound connections only), the router port is closed, and the node restarts now.";
    if (!await showConfirm(turnOn ? "Contribute to the network?" : "Stop contributing?",
        msg.slice(msg.indexOf("\n\n") + 2), turnOn ? "Contribute" : "Stop", !turnOn)) return;
    const params = Object.assign({}, CFG.params, turnOn ? MINIMA_PARAMS.ROLE_CONTRIBUTE : MINIMA_PARAMS.ROLE_LIGHT);
    toast(turnOn ? "Contributing — restarting node…" : "Back to light wallet — restarting node…");
    try { await api.nodeRestart({ contribute: turnOn, params }); CFG = await api.getConfig(); }   // saved by main only once its stop guard let the restart go (0.18.223)
    catch (e) { toast(ipcMsg(e), "err"); }
  };
  el("nReconfig").onclick = () => showSetup();
  if (el("nRebuild")) el("nRebuild").onclick = () => rebuildChainAsk();
  el("nRestart").onclick = () => { toast("Restarting node…"); api.nodeRestart().catch(e => toast(ipcMsg(e), "err")); };   // refused by main's stop guard: said (0.18.223)
  const nReclaim = el("nReclaim");
  if (nReclaim) nReclaim.onclick = async () => { nReclaim.disabled = true; nReclaim.textContent = "Stopping…"; try { await api.nodeReclaim(); toast("Node restarting…", "ok"); } catch (e) { toast(e.message || String(e), "err"); } };
  // The in-app jar updater is disabled — the node jar ships with the app. See main/updater.js.
  paintLogs();   // refresh the Node-tab log pane now that this view is active
}

let logLines = [];
const LOG_MAX = 2000;
async function initLogs() { logLines = await api.nodeLogs(); paintLogs(); }
function appendLog(line) { if (!line) return; logLines.push(line); if (logLines.length > LOG_MAX) logLines.splice(0, logLines.length - LOG_MAX); paintLogs(); }
function viewActive(v) { const s = document.getElementById("view-" + v); return !!(s && s.classList.contains("view--active")); }
function paintLogs() {
  const text = logLines.join("\n");
  const nodeBox = el("logbox"); if (nodeBox && viewActive("node")) { nodeBox.textContent = text; nodeBox.scrollTop = nodeBox.scrollHeight; }
  const logsBox = el("logsBox");
  if (logsBox && viewActive("logs")) { logsBox.textContent = text; const follow = el("logsFollow"); if (!follow || follow.checked) logsBox.scrollTop = logsBox.scrollHeight; }
}
// ---- Logs tab (full live node output) ----
async function renderLogs() {
  logLines = await api.nodeLogs();
  paintLogs();
  const box = el("logsBox"); if (box) box.scrollTop = box.scrollHeight;
  el("logsCopy").onclick = () => copy(logLines.join("\n"));
  el("logsClear").onclick = () => { logLines = []; paintLogs(); };
}

boot();
initLogs();

// ---- AtomiX — the panel lives in renderer/atomix-ui.js (APK parity, its own Onyx/Daylight palette) ----------
// app.js keeps only the wiring. Every engine call, the frozen-quote path, the maker save/withdraw, the OTC deal
// actions, the ETH send review → confirm → send and every guard moved across verbatim.
AtomixPanel.init({
  api, esc, el, toast, copy, TOK,
  showConfirm, showPrompt, relTime, idHtml, uncertainSend: showUncertainSend,
  running: () => running,
  activeView: () => activeView,
  exportKey: () => ewExportKey()   // the one gated way to the ETH key (0.18.152)
});
api.appVersion().then(v => AtomixPanel.setVersion(v)).catch(() => {});
function renderAtomix() { AtomixPanel.render(); }
function onAtomixUpdate() { AtomixPanel.onUpdate(); }
function resetAxState() { AtomixPanel.reset(); }

// ============================ ETH Wallet (standalone tab) ============================
// A full ERC20 wallet on the SAME seed-derived ethbridge address AtomiX uses (main/ethwallet.js → main/atomix.js
// glue → byte-identical AtomiX ETH engine). Reads: ETH + arbitrary tokens. Sends: ETH + any ERC20, Low/Med/High
// fee tiers. Etherscan links open externally (the safeLinkRow <a target=_blank> pattern the app already uses).
let ewStatusCache = { ready: false };
let ewUpdateTimer = null;
const EW_ETHERSCAN = "https://etherscan.io/";
function resetEwState() { ewStatusCache = { ready: false }; }

function ewEthIcon() { return `<span class="ew-ic ew-ic--eth">Ξ</span>`; }
function ewTokIcon(addr) { return `<img class="ew-ic" src="${TOK.identiconDataUri(addr)}" alt="" />`; }

async function renderEthWallet() {
  const host = el("ewBody"); if (!host) return;
  const st = await api.ewStatus().catch(() => ({ ready: false }));
  ewStatusCache = st;
  const title = `<div class="view__title" style="border:0;padding-bottom:2px">ETH Wallet <span class="ew-net">Mainnet · real funds</span></div>
    <div class="view__desc" style="margin-top:0">A full Ethereum wallet derived from this node's seed — the same address AtomiX and minimaSwap use. Send ETH and any ERC20 token; fees, tokens and RPC are yours to control.</div>`;
  if (!st.ready) {
    host.innerHTML = `${title}<div class="card"><div class="card__title">Setting up your wallet…</div>
      <div class="view__desc">${running ? "Your key is being derived from the node. This needs the node running with write access — if your vault is locked, unlock it first. Your wallet appears here automatically." : "Start your node to unlock your ETH wallet."}</div>
      <button class="btn btn--outline btn--sm" id="ewRetry" style="margin-top:10px">Refresh</button></div>`;
    el("ewRetry").onclick = renderEthWallet;
    return;
  }
  const b = await api.ewBalances().catch(() => null);
  if (!b) {
    host.innerHTML = `${title}<div class="card"><div class="card__title">Couldn't read balances</div>
      <div class="view__desc">The Ethereum RPC didn't respond just now — it auto-falls-back across public nodes. Try again in a moment.</div>
      <button class="btn btn--outline btn--sm" id="ewRetry" style="margin-top:10px">Refresh</button></div>`;
    el("ewRetry").onclick = renderEthWallet;
    return;
  }
  const tokenCards = b.tokens.map(t => `<div class="card ew-asset" data-ewtok="${esc(t.address)}">
      ${ewTokIcon(t.address)}
      <div class="ew-asset__main"><div class="card__title">${esc(t.symbol)}</div><div class="ew-val mono">${esc(TOK.tidyAmount(t.balance))} ${esc(t.symbol)}</div></div>
      <button class="btn btn--sm btn--outline ew-menu" data-ewmenu="${esc(t.address)}" title="Token options">⋯</button>
    </div>`).join("");
  host.innerHTML = `${title}
    <div class="card ew-addr" id="ewAddrCard"><div class="card__title">Your address · tap to receive</div><div class="mono ew-addr__v">${esc(b.address)}</div></div>
    <div class="card ew-asset" id="ewEthCard">${ewEthIcon()}<div class="ew-asset__main"><div class="card__title">Ethereum</div><div class="ew-val mono" style="color:var(--accent)">${esc(TOK.tidyAmount(b.eth))} ETH</div></div></div>
    ${tokenCards}
    <div class="seg ew-actions" style="flex-wrap:wrap;margin-top:12px">
      <button class="btn btn--primary btn--sm" id="ewSend">Send</button>
      <button class="btn btn--outline btn--sm" id="ewReceive">Receive</button>
      <button class="btn btn--outline btn--sm" id="ewRefresh">Refresh</button>
      <button class="btn btn--outline btn--sm" id="ewAddTok">+ Add token</button>
      <a class="btn btn--outline btn--sm" href="${EW_ETHERSCAN}address/${esc(b.address)}" target="_blank" rel="noreferrer">Etherscan ↗</a>
      <button class="btn btn--outline btn--sm" id="ewSettings">Settings</button>
    </div>`;
  el("ewAddrCard").onclick = () => ewReceive(b.address);
  el("ewEthCard").onclick = () => ewSendDialog(b, "eth");
  el("ewSend").onclick = () => ewSendDialog(b, "eth");
  el("ewReceive").onclick = () => ewReceive(b.address);
  el("ewRefresh").onclick = () => { toast("Refreshing…"); renderEthWallet(); };
  el("ewAddTok").onclick = () => ewAddTokenDialog();
  el("ewSettings").onclick = () => ewSettingsDialog(b);
  host.querySelectorAll("[data-ewtok]").forEach(c => c.onclick = e => { if (e.target.closest("[data-ewmenu]")) return; ewSendDialog(b, c.dataset.ewtok); });
  host.querySelectorAll("[data-ewmenu]").forEach(btn => btn.onclick = e => { e.stopPropagation(); ewTokenMenu(b, btn.dataset.ewmenu); });
}

function ewReceive(addr) {
  let qrHtml = "";
  if (typeof qrcode !== "undefined") { const qr = qrcode(0, "M"); qr.addData(addr); qr.make(); qrHtml = `<div style="background:#fff;padding:8px;border-radius:8px;width:fit-content;margin:10px auto">${qr.createImgTag(5, 6)}</div>`; }
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewRxOv"><div class="modal">
    <div class="modal__title">Receive · Ethereum</div>
    <div class="mono" style="user-select:all;word-break:break-all;text-align:center;font-size:13px">${esc(addr)}</div>${qrHtml}
    <div class="view__desc">Same address on all EVM networks — fund it with Ethereum ETH and tokens.</div>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="ewRxClose">Close</button><button class="btn btn--primary btn--full" id="ewRxCopy">Copy address</button></div></div></div>`);
  const ov = el("ewRxOv"); const close = () => ov && ov.remove();
  el("ewRxClose").onclick = close; el("ewRxCopy").onclick = () => copy(addr);
  ov.onclick = e => { if (e.target.id === "ewRxOv") close(); };
}

function ewSendDialog(b, startAsset) {
  const assets = [{ key: "eth", sym: "ETH" }].concat(b.tokens.map(t => ({ key: t.address, sym: t.symbol })));
  let asset = assets.some(a => a.key === startAsset) ? startAsset : "eth";
  const symOf = k => (assets.find(a => a.key === k) || { sym: "?" }).sym;
  const chips = assets.map(a => `<button class="btn btn--sm ew-tokpick" data-ewasset="${esc(a.key)}">${esc(a.sym)}</button>`).join("");
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewSendOv"><div class="modal">
    <div class="modal__title">Send</div>
    <div class="seg ew-tokrow" style="flex-wrap:wrap;gap:6px">${chips}</div>
    <div class="field"><div class="field__label">To</div><input class="field__input mono" id="ewTo" placeholder="0x… recipient" autocomplete="off" spellcheck="false" /></div>
    <div class="field"><div class="field__label">Amount <button class="btn btn--sm btn--outline" id="ewMax" style="float:right">Max</button></div><input class="field__input mono" id="ewAmt" placeholder="0.00" autocomplete="off" /></div>
    <div class="view__desc">Sends are irreversible. Double-check the address.</div>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="ewSendCancel">Cancel</button><button class="btn btn--primary btn--full" id="ewSendReview">Review</button></div></div></div>`);
  const ov = el("ewSendOv"); const close = () => ov && ov.remove();
  const paint = () => ov.querySelectorAll("[data-ewasset]").forEach(x => x.className = "btn btn--sm ew-tokpick " + (x.dataset.ewasset === asset ? "btn--primary" : "btn--outline"));
  ov.querySelectorAll("[data-ewasset]").forEach(x => x.onclick = () => { asset = x.dataset.ewasset; paint(); });
  paint();
  el("ewMax").onclick = async () => { const m = await api.ewSendMax(asset).catch(() => null); if (m != null) el("ewAmt").value = m; };
  el("ewSendCancel").onclick = close;
  ov.onclick = e => { if (e.target.id === "ewSendOv") close(); };
  el("ewSendReview").onclick = async () => {
    const to = el("ewTo").value.trim(), amt = el("ewAmt").value.trim();
    const r = await api.ewSendReview(asset, to, amt).catch(e => ({ err: String(e.message || e) }));
    if (r.err) { toast(r.err, "warn"); return; }
    close();
    ewConfirmSend(asset, symOf(asset), to, amt, r.fees, r.capped);
  };
}

// Confirm with the native Low/Med/High fee tiers (default Medium); live fee + gwei per tier.
function ewConfirmSend(asset, sym, to, amt, fees, capped) {
  let tier = "med";
  const cappedWarn = capped ? `<div class="view__desc" style="color:var(--red);margin-top:6px">⚠ Network gas looks abnormally high — your RPC endpoint may be faulty or hostile. Consider changing it in Settings before sending.</div>` : "";
  const label = t => (t === "low" ? "Low" : t === "high" ? "High" : "Medium");
  const tierBtns = ["low", "med", "high"].map(t => `<button class="btn btn--sm ew-tier" data-ewtier="${t}">${label(t)}</button>`).join("");
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewCfOv"><div class="modal">
    <div class="modal__title">Confirm send</div>
    <div class="kv"><span class="kv__k">Send</span><span class="kv__v mono">${esc(amt)} ${esc(sym)}</span></div>
    <div class="field__label" style="margin-top:8px">To — check every character</div>
    <div class="mono" style="word-break:break-all;font-size:12.5px;background:var(--surface2);border-radius:6px;padding:8px 10px">${esc(to)}</div>
    <div class="field__label" style="margin-top:10px">Network fee</div>
    <div class="seg ew-tierrow" style="gap:6px">${tierBtns}</div>
    <div class="mono ew-feeline" id="ewFee"></div>${cappedWarn}
    <div class="view__desc" style="color:var(--amber);margin-top:8px">This cannot be undone.</div>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="ewCfCancel">Cancel</button><button class="btn btn--primary btn--full" id="ewCfSend">Send now</button></div></div></div>`);
  const ov = el("ewCfOv"); const close = () => ov && ov.remove();
  const feeEl = el("ewFee");
  const paintFee = () => {
    const f = fees && fees[tier];
    feeEl.textContent = f ? `≈ ${TOK.tidyAmount(f.fee)} ETH  ·  ${TOK.tidyAmount(f.gwei)} gwei` : "";
    ov.querySelectorAll("[data-ewtier]").forEach(x => x.className = "btn btn--sm ew-tier " + (x.dataset.ewtier === tier ? "btn--primary" : "btn--outline"));
  };
  ov.querySelectorAll("[data-ewtier]").forEach(x => x.onclick = () => { tier = x.dataset.ewtier; paintFee(); });
  paintFee();
  el("ewCfCancel").onclick = close;
  ov.onclick = e => { if (e.target.id === "ewCfOv") close(); };
  el("ewCfSend").onclick = async () => {
    const btn = el("ewCfSend"); btn.disabled = true; btn.textContent = "Sending…";
    const wei = fees && fees[tier] && fees[tier].wei;
    let s = await api.ewSend(asset, to, amt, tier, wei).catch(e => ({ err: String(e.message || e) }));   // with the price shown (0.18.332)
    close();
    // 0.18.348: the same transfer after one that MAY have gone out: a second, explicit confirmation naming that transaction in full
    if (s && s.repeat) {
      if (!await showConfirm("Send it AGAIN?", s.err + "\n\nEarlier transaction:\n" + (s.txHash || "(its hash was not available)"), "Send again", true)) return;
      s = await api.ewSend(asset, to, amt, tier, wei, s.txHash || "").catch(e => ({ err: String(e.message || e) }));
    }
    // uncertain = MAY have gone out (the engine's words, the transaction hash in full); notSent = provably nothing went out
    // 0.18.349: one that MAY have gone out is a dialog that stays until closed, its transaction hash whole and one click to copy (as Pandamonium)
    if (s && s.uncertain) await showUncertainSend(s);
    else if (s && s.err) toast(s.err, "warn");
    else toast("✓ Broadcast — tx " + TOK.shortId(s.tx), "ok", (s && s.tx) || null);
    if (activeView === "ethwallet") renderEthWallet();
  };
}

async function ewAddTokenDialog() {
  const addr = await showPrompt("Add token", "", "0x… ERC20 contract address");
  if (!addr) return;
  toast("Reading token…");
  const r = await api.ewAddToken(String(addr).trim()).catch(e => ({ err: String(e.message || e) }));
  toast(r && r.err ? r.err : "✓ Added " + (r.token ? r.token.symbol : "token"), r && r.err ? "warn" : "ok");
  if (r && !r.err && activeView === "ethwallet") renderEthWallet();
}

function ewTokenMenu(b, addr) {
  const t = b.tokens.find(x => x.address === addr) || { symbol: "Token", address: addr };
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewMenuOv"><div class="modal">
    <div class="modal__title">${esc(t.symbol)}</div>
    <div class="seg" style="flex-direction:column;gap:8px">
      <button class="btn btn--outline btn--full" id="ewMenuSend">Send ${esc(t.symbol)}</button>
      <a class="btn btn--outline btn--full" href="${EW_ETHERSCAN}token/${esc(addr)}?a=${esc(b.address)}" target="_blank" rel="noreferrer">View on Etherscan ↗</a>
      <button class="btn btn--outline btn--full" id="ewMenuCopy">Copy contract address</button>
      <button class="btn btn--outline btn--full" id="ewMenuRemove" style="color:var(--red)">Remove from list</button>
    </div>
    <div class="seg" style="margin-top:10px"><button class="btn btn--outline btn--full" id="ewMenuClose">Close</button></div></div></div>`);
  const ov = el("ewMenuOv"); const close = () => ov && ov.remove();
  el("ewMenuClose").onclick = close; ov.onclick = e => { if (e.target.id === "ewMenuOv") close(); };
  el("ewMenuSend").onclick = () => { close(); ewSendDialog(b, addr); };
  el("ewMenuCopy").onclick = () => copy(addr);
  el("ewMenuRemove").onclick = async () => { close(); await api.ewRemoveToken(addr).catch(() => {}); if (activeView === "ethwallet") renderEthWallet(); };
}

function ewSettingsDialog(b) {
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewSetOv"><div class="modal">
    <div class="modal__title">ETH Wallet settings</div>
    <div class="seg" style="flex-direction:column;gap:8px">
      <button class="btn btn--outline btn--full" id="ewSetKey">Export private key</button>
      <button class="btn btn--outline btn--full" id="ewSetRpc">RPC endpoint</button>
      <button class="btn btn--outline btn--full" id="ewSetTok">Add token</button>
      <a class="btn btn--outline btn--full" href="${EW_ETHERSCAN}address/${esc(b.address)}" target="_blank" rel="noreferrer">View address on Etherscan ↗</a>
    </div>
    <div class="view__desc" style="margin-top:10px">Your key is derived from this node's seed — the same address AtomiX and minimaSwap use. There is nothing to back up separately; restore your Minima seed and this wallet returns.</div>
    <div class="seg" style="margin-top:8px"><button class="btn btn--outline btn--full" id="ewSetClose">Close</button></div></div></div>`);
  const ov = el("ewSetOv"); const close = () => ov && ov.remove();
  el("ewSetClose").onclick = close; ov.onclick = e => { if (e.target.id === "ewSetOv") close(); };
  el("ewSetKey").onclick = () => { close(); ewExportKey(); };
  el("ewSetRpc").onclick = () => { close(); ewRpcDialog(); };
  el("ewSetTok").onclick = () => { close(); ewAddTokenDialog(); };
}

// 0.18.152: the typed phrase, then the system's prompt where Electron offers one (Touch ID on a Mac that has it), both
// checked in the main process. The ETH Wallet and the AtomiX panel both come here; no other way to the key exists.
// Settings' Reveal seed phrase (0.18.165): the typed phrase, then the system's prompt where there is one, both checked in
// the main process (main/seedgate.js). The phrase is shown as text for a minute at most and only while the window is in front.
async function settingsRevealSeed() {
  const typed = await showPrompt("Reveal seed phrase", "", "SHOW SEED", { ok: "Show the seed",
    message: "Anyone who sees these words controls every coin of this wallet, permanently. Only continue if you are alone. Type SHOW SEED to continue." });
  if (typed == null) return;
  let r; try { r = await api.seedReveal(typed); } catch (e) { const m = String((e && e.message) || ""); toast(/cancel/i.test(m) ? "Cancelled" : /SHOW SEED/.test(m) ? "Type SHOW SEED exactly to continue." : "Couldn't read the seed.", "err"); return; }
  const box = el("setSeed"); if (!box || !r || !r.phrase) { toast("Couldn't read the seed.", "err"); return; }
  box.style.display = ""; box.textContent = r.phrase + (r.system === true ? "" : "\n\nNo Touch ID check took place: this computer offered none, so the typed phrase and a confirmation were the only checks.") + "\n\nThis hides itself after 60 seconds, and when you leave this window.";
  r.phrase = null;
  const hidden = () => { if (document.hidden) hide(); };
  const hide = () => { clearTimeout(timer); window.removeEventListener("blur", hide); document.removeEventListener("visibilitychange", hidden); box.textContent = ""; box.style.display = "none"; };
  const timer = setTimeout(hide, 60000);
  window.addEventListener("blur", hide); document.addEventListener("visibilitychange", hidden);
}
async function ewExportKey() {
  const typed = await showPrompt("Export ETH private key", "", "SHOW KEY", { ok: "Show the key",
    message: "This key controls your ETH funds, and it is the key AtomiX swaps sign with. Anyone who sees it can take them, permanently. It is derived from your Minima node seed. Never share it or type it into a website. Type SHOW KEY to continue." });
  if (typed == null) return;
  let r; try { r = await api.ewExportKey(typed); } catch (e) { const m = String((e && e.message) || ""); toast(/cancel/i.test(m) ? "Cancelled" : /SHOW KEY/.test(m) ? "Type SHOW KEY exactly to continue." : "Wallet not ready", "warn"); return; }
  if (!r || !r.key) { toast("Wallet not ready", "warn"); return; }
  ewRevealKey(r.key, r.system === true); r.key = null;
}
/** The key on the screen: for a minute at most, and only while the window is in front. It is set as text in one node that
 *  closing removes; Copy goes through the main process, which clears the clipboard again (main/clipsecret.js). */
function ewRevealKey(key, system) {
  let k = String(key || ""); key = null;
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewPkOv"><div class="modal">
    <div class="modal__title">ETH private key</div><div class="view__desc" style="color:var(--red)">⚠ Keep this secret. Anyone with this key controls these funds.</div>
    ${system ? "" : `<div class="view__desc" style="color:var(--red)">No Touch ID check took place: this computer offered none, so the typed phrase and a confirmation were the only checks.</div>`}
    <div class="mono" id="ewPkText" style="user-select:all;word-break:break-all;font-size:12px"></div>
    <div class="view__desc">This closes by itself after 60 seconds, and when you leave this window.</div>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="ewPkClose">Close</button><button class="btn btn--primary btn--full" id="ewPkCopy">Copy key</button></div></div></div>`);
  const ov = el("ewPkOv"); el("ewPkText").textContent = k;
  const hidden = () => { if (document.hidden) close(); };
  const close = () => { k = ""; clearTimeout(timer); window.removeEventListener("blur", close); document.removeEventListener("visibilitychange", hidden); if (ov) ov.remove(); };
  const timer = setTimeout(close, 60000);
  window.addEventListener("blur", close); document.addEventListener("visibilitychange", hidden);
  el("ewPkClose").onclick = close;
  el("ewPkCopy").onclick = () => { if (!k) return; api.clipSecret(k); toast("Key copied. The clipboard is cleared in 60 seconds and when the app quits", "ok"); };
  ov.onclick = e => { if (e.target.id === "ewPkOv") close(); };
}

async function ewRpcDialog() {
  const st = await api.ewStatus().catch(() => ({}));
  const cur = st && st.rpc ? st.rpc : "";
  document.body.insertAdjacentHTML("beforeend", `<div class="overlay" id="ewRpcOv"><div class="modal">
    <div class="modal__title">RPC endpoint</div>
    <div class="field"><div class="field__label">Custom HTTPS RPC (blank = built-in public nodes)</div><input class="field__input mono" id="ewRpcIn" placeholder="https://…" value="${esc(cur)}" autocomplete="off" spellcheck="false" /></div>
    <div class="view__desc">Falls back to public keyless nodes automatically. Only public https hosts are allowed — local/private addresses are blocked for safety. This endpoint is used for all Ethereum activity on this node, including AtomiX swap settlement.</div>
    <div class="seg" style="margin-top:12px"><button class="btn btn--outline btn--full" id="ewRpcDefault">Use default</button><button class="btn btn--primary btn--full" id="ewRpcSave">Save</button></div>
    <div class="seg" style="margin-top:8px"><button class="btn btn--outline btn--full" id="ewRpcCancel">Cancel</button></div></div></div>`);
  const ov = el("ewRpcOv"); const close = () => ov && ov.remove();
  el("ewRpcCancel").onclick = close; ov.onclick = e => { if (e.target.id === "ewRpcOv") close(); };
  el("ewRpcDefault").onclick = async () => { const r = await api.ewSetRpc("").catch(e => ({ err: String(e.message || e) })); toast(r && r.err ? r.err : "✓ Using default public RPCs", r && r.err ? "warn" : "ok"); close(); };
  el("ewRpcSave").onclick = async () => { const u = el("ewRpcIn").value.trim(); const r = await api.ewSetRpc(u).catch(e => ({ err: String(e.message || e) })); if (r && r.err) { toast(r.err, "warn"); return; } toast("✓ RPC saved", "ok"); close(); };
}

// live push: refresh the passive dashboard only, and never while a dialog is open (the frozen-form rule)
function onEthWalletUpdate() {
  if (ewUpdateTimer) return;
  ewUpdateTimer = setTimeout(() => {
    ewUpdateTimer = null;
    if (activeView !== "ethwallet" || !el("ewBody")) return;
    // Don't rebuild while a dialog is open. NB offsetParent is ALWAYS null for position:fixed (.overlay), so test
    // computed display instead — and skip the always-present hidden #setup overlay (display:none → excluded).
    if ([...document.querySelectorAll(".overlay")].some(o => getComputedStyle(o).display !== "none")) return;
    renderEthWallet().catch(() => {});
  }, 400);
}

// ============================ miniMall (shop · studio · orders) ============================
let shopView = "orders";        // orders | shop | studio
let shopIdentity = null;        // { publicId, vendorAddress }
let shopLoaded = null;          // the .shop config open in the Shop viewer
let shopCart = {};              // productId → qty
let shopOrderRef = null;        // open order detail
let shopDraft = null;           // Studio: the shop config being authored
let shopUpdateTimer = null;

async function onShopUpdate() {
  if (shopUpdateTimer) clearTimeout(shopUpdateTimer);
  shopUpdateTimer = setTimeout(async () => {
    refreshShopBadge();
    if (activeView !== "minimall") return;
    if (el("shopBody") && el("shopBody").querySelector("input:focus, textarea:focus")) return;   // never stomp a form
    if (shopView === "orders") renderShopSub();
  }, 350);
}
async function refreshShopBadge() {
  try { const n = await api.shopNewCount(); const b = el("shopBadge"); if (!b) return; if (n > 0) { b.textContent = n; b.hidden = false; } else b.hidden = true; } catch (e) {}
}

async function renderMiniMall() {
  const host = el("shopBody"); if (!host) return;
  if (!shopIdentity) { try { shopIdentity = await api.shopInit(); } catch (e) {} }
  const tab = (v, label) => `<button class="btn btn--sm ${shopView === v ? "btn--primary" : "btn--outline"}" data-shopview="${v}">${label}</button>`;
  host.innerHTML = `<div class="view__title" style="border:0;padding-bottom:2px">miniMall</div>
    <div class="view__desc" style="margin-top:0">Your on-chain shops — author, sell, and receive orders. Interoperates with the miniMall apps on the same network.</div>
    <div class="seg" style="margin-bottom:10px">${tab("orders", "Orders")}${tab("shop", "Shop")}${tab("studio", "Studio")}</div>
    <div id="shopSub"></div>`;
  document.querySelectorAll("#shopBody [data-shopview]").forEach(b => b.onclick = () => { shopView = b.dataset.shopview; shopOrderRef = null; renderMiniMall(); });
  renderShopSub();
}
function renderShopSub() {
  if (shopView === "orders") renderShopOrders();
  else if (shopView === "shop") renderShopBrowse();
  else renderShopStudio();
}
function shopStatusPill(status, unpaid) {
  const cls = ({ DELIVERED: "ok", SHIPPED: "ok", PAID: "acc", CONFIRMED: "acc", UNDERPAID: "warn", WRONG_TOKEN: "warn", BAD_TOTAL: "warn", UNCHECKED: "warn" })[status] || "";
  const label = unpaid && status === "PENDING" ? "unpaid" : status === "BAD_TOTAL" ? "nothing due" : String(status || "").toLowerCase();
  return `<span class="shop-pill ${cls}">${esc(label)}</span>`;
}

// ---- Orders (miniMail): Selling (incoming to my shops) + Buying (my placed orders) ----
async function renderShopOrders() {
  const host = el("shopSub"); if (!host) return;
  if (shopOrderRef) return renderShopOrderDetail(shopOrderRef);
  const orders = await api.shopOrders().catch(() => []);
  const scan = await api.shopScanState().catch(() => null);
  const scanLine = scan && scan.text ? `<div class="shop-warn" style="margin-bottom:8px">${esc(scan.text)}${(scan.unreadShown && !scan.readFailed && !scan.catchingUpTo) || scan.gaveUpNoOrder ? ` <button class="btn btn--sm btn--outline" id="shopUnreadOk">Dismiss</button>` : ""}</div>` : "";   // the unread notice can be dismissed (0.18.277)
  const id = shopIdentity ? idHtml(shopIdentity.publicId) : "…";   // RULE 1: the whole id, one click to copy (axShort left with the AtomiX panel)
  const wireDismiss = () => { const b = el("shopUnreadOk"); if (b) b.onclick = async () => { await api.shopDismissUnread().catch(() => {}); renderShopOrders(); }; };
  if (!orders.length) { host.innerHTML = scanLine + `<div class="card"><div class="empty">No orders yet. Orders to your shops (Selling) and orders you place (Buying) both land here.<br>Your shop id: ${id}</div></div>`; wireDismiss(); return; }
  const row = o => `<div class="card shop-order" data-oref="${esc(o.ref)}"><div class="row" style="justify-content:space-between;align-items:flex-start">
      <div><span class="mono">${esc(o.ref)}</span>${o.unread ? ' <span class="shop-dot"></span>' : ""}<div class="view__desc" style="margin:2px 0 0">${esc(o.shopName || "")}</div></div>
      <div style="text-align:right"><div class="mono">${esc(o.role === "sell" && o.due ? o.due : o.amount)} ${esc(ShopRules.cur(o.currency))}${o.role === "sell" && o.unchecked ? " (buyer's figure)" : ""}</div>${shopStatusPill(o.status, o.unpaid)}${o.held ? ` <span class="shop-pill warn">held</span>` : ""}</div></div></div>`;   // paid, still settling (0.18.308): said in the list too
  const sec = (title, list) => list.length ? `<div class="ax-seclabel">${title}</div>` + list.map(row).join("") : "";
  host.innerHTML = scanLine + sec("SELLING · orders to your shops", orders.filter(o => o.role === "sell")) + sec("BUYING · orders you placed", orders.filter(o => o.role === "buy"));
  host.querySelectorAll("[data-oref]").forEach(r => r.onclick = () => { shopOrderRef = r.dataset.oref; renderShopOrders(); });
  wireDismiss();
}
async function renderShopOrderDetail(ref) {
  const host = el("shopSub"); if (!host) return;
  const d = await api.shopOrder(ref).catch(() => null);
  if (!d || !d.order) { shopOrderRef = null; return renderShopOrders(); }
  const o = d.order, isSell = o.role === "sell";
  const items = (o.items || []).filter(Boolean).map(i => `<div class="row" style="justify-content:space-between"><span>${esc(i.product)}${i.size ? " · " + esc(i.size) : ""} × ${esc(String(i.quantity))}</span><span class="mono">${esc(i.lineTotal || "")}</span></div>`).join("");
  const chat = (d.chat || []).map(m => `<div class="mail-bubble ${m.incoming ? "" : "mail-bubble--me"}"><div class="mail-bubble__body">${esc(m.message)}</div></div>`).join("");
  host.innerHTML = `<button class="btn btn--sm btn--outline" id="shopBack">← Orders</button>
    <div class="card" style="margin-top:8px"><div class="card__title">${esc(o.ref)} · ${isSell ? "incoming order" : "your order"}</div>
      ${shopStatusPill(o.status, d.unpaid)}
      <div class="view__desc" style="margin-top:6px">${esc(o.shopName || "")}</div>${items}
      <div class="row" style="justify-content:space-between;margin-top:6px;font-weight:700"><span>${isSell ? "Buyer's total" : "Total"}</span><span class="mono">${esc(o.amount)} ${esc(ShopRules.cur(o.currency))}</span></div>
      ${isSell ? shopCheckBlock(o) : ""}
      ${isSell && d.sharedRef ? `<div class="shop-warn" style="margin-top:8px">Payments with the reference ${esc(o.wireRef)} are shown on order ${esc(d.sharedRef.ref)}, which another buyer sent first. Received so far with that reference: ${esc(d.sharedRef.received)} ${esc(ShopRules.cur(o.currency))}.</div>` : ""}
      ${o.shipping ? `<div class="view__desc">Shipping: ${esc(o.shipping)}</div>` : ""}
      ${isSell && o.delivery ? `<div class="view__desc">Deliver to: ${esc(o.delivery)}</div>` : ""}
      ${isSell ? `<div class="view__desc">${o.paid ? "Paid ✓ " + esc(o.paidAmount || "") : o.status === "BAD_TOTAL" ? "Your listing says nothing is due for this order, so it is never marked paid. Received so far: " + esc(o.paidAmount || "0") : "Received so far: " + esc(o.paidAmount || "0")}</div>` : ""}
      ${(!isSell && d.sending) ? `<div class="view__desc" style="margin-top:8px">The payment is being sent to the node now. Wait for its answer before you do anything else with this order.</div>` : ""}
      ${(!isSell && d.ambiguous && !o.paid) ? `<div class="shop-warn" style="margin-top:8px">⚠ This payment may already have gone through (the node did not answer, or the app closed while it was being sent). Check your Balance and History before you pay again, so you do not pay twice.
        <button class="btn btn--outline btn--full" id="shopNotSent" style="margin-top:8px">I checked my History: it was not sent</button></div>` : ""}
      ${(!isSell && d.unpaid && !d.ambiguous && !o.paid) ? `<button class="btn btn--primary btn--full" id="shopRetry" style="margin-top:8px">Retry payment</button>` : ""}
      ${isSell ? shopAdvanceRow(o, d) : ""}
    </div>
    <div class="card"><div class="card__title">Messages</div><div class="mail-thread" style="max-height:200px;overflow:auto">${chat || '<div class="empty">No messages yet.</div>'}</div>
      <div class="row" style="margin-top:8px;gap:6px"><input class="field__input" id="shopMsg" placeholder="Message the ${isSell ? "buyer" : "vendor"}…" style="flex:1" autocomplete="off"/><button class="btn btn--outline btn--sm" id="shopSend">Send</button></div>
    </div>`;
  el("shopBack").onclick = () => { shopOrderRef = null; renderShopOrders(); };
  if (el("shopNotSent")) el("shopNotSent").onclick = async () => {
    const yes = await showConfirm("Not sent?", "Confirm only if your History shows NO payment for this order:\n\nAmount\n" + o.amount + " " + ShopRules.cur(o.currency)
      + "\n\nToken id\n" + o.tokenid + "\n\nVendor's payment address\n" + String(o.vendorAddress || "")
      + "\n\nThis offers Retry again. If the payment did go through, paying again pays twice.", "It was not sent", true);
    if (!yes) return;
    try { await api.shopNotSent(ref); toast("Marked as not sent: Retry is available", "ok"); } catch (e) { toast(e.message || "failed", "warn"); }
    renderShopOrderDetail(ref);
  };
  if (el("shopRetry")) el("shopRetry").onclick = async () => { el("shopRetry").disabled = true; try { await api.shopRetryPay(ref); toast("Payment sent ✓", "ok"); } catch (e) { toast(e.message || "failed", "warn"); } renderShopOrderDetail(ref); };
  el("shopSend").onclick = async () => { const t = el("shopMsg").value.trim(); if (!t) return; try { await api.shopReply(ref, t); } catch (e) { toast(e.message || "failed", "warn"); } renderShopOrderDetail(ref); };
  if (el("shopHandCheck")) el("shopHandCheck").onclick = async () => {
    const yes = await showConfirm("Checked by hand?", ((o.problems || []).length ? "This order does not match your shop:\n" + (o.problems || []).map(p => "• " + p).join("\n")
      : d.settling ? "Paid. Held until block " + d.settling.block + " in case another order with the same reference arrives.\n\nAnother order with this reference can still arrive until block " + d.settling.block + "; it will put both orders back on a check by hand."   // 0.18.306
      : (o.notes || []).length && !o.paid ? "This order is not paid yet:\n" + o.notes.map(p => "• " + p).join("\n")   // a coin without its proof (0.18.304)
      : o.legacyVerdict && !o.legacyPaid ? "An older version of this app moved this order on (" + String(o.status).toLowerCase() + ") without a payment this version can see."
      : "An older version of this app recorded " + o.legacyPaid + " " + ShopRules.cur(o.currency) + " received for this order; the coins the node shows now come to " + (o.paidAmount || "0") + ".")
      + "\n\nThe buyer's total: " + o.amount + " " + ShopRules.cur(o.currency) + " (their own figure)\nReceived so far: " + (o.paidAmount || "0") + " " + ShopRules.cur(o.currency)
      + "\n\nConfirm only if you have checked the items and the payment yourself. It lets you confirm, ship and deliver this order.", "I checked it", true);
    if (!yes) return;
    try { await api.shopVendorCheck(ref); toast("Marked as checked by hand", "ok"); } catch (e) { toast(e.message || "failed", "warn"); }
    renderShopOrderDetail(ref);
  };
  document.querySelectorAll("[data-advance]").forEach(b => b.onclick = async () => { b.disabled = true; try { await api.shopAdvance(ref, b.dataset.advance); toast("Status updated ✓", "ok"); } catch (e) { toast(e.message || "failed", "warn"); } renderShopOrderDetail(ref); });
}
// What the vendor's own listing says about an incoming order (0.18.159): due by the listing, or unchecked with the reasons.
function shopCheckBlock(o) {
  const cur = esc(ShopRules.cur(o.currency));
  if (o.status === "INQUIRY") return "";
  if (o.legacyVerdict) {   // an older version's verdict on a paid or shipped order is kept as it was (0.18.195)
    if (o.paid || o.handChecked) return o.handChecked ? `<div class="view__desc" style="margin-top:6px">You checked this order by hand.</div>` : "";
    return `<div class="shop-warn" style="margin-top:8px">An older version of this app moved this order on (${esc(String(o.status).toLowerCase())}) without a payment this version can see. Check it by hand to move it on.
      <button class="btn btn--outline btn--full" id="shopHandCheck" style="margin-top:8px">I checked this order by hand</button></div>`;   // 0.18.218
  }
  // a coin with this order's reference and without its proof (0.18.304): a note, never a hold; an unpaid order with one can be checked by hand
  const notes = (o.notes || []).length ? `<div class="shop-warn" style="margin-top:8px"><div style="white-space:pre-wrap;overflow-wrap:anywhere">${o.notes.map(p => "• " + esc(p)).join("\n")}</div>
      ${o.paid || (o.problems || []).length || o.legacyPaid ? "" : o.handChecked ? `<div style="margin-top:6px">You checked this order by hand.</div>` : `<button class="btn btn--outline btn--full" id="shopHandCheck" style="margin-top:8px">I checked this order by hand</button>`}</div>` : "";
  const legacy = o.legacyPaid && !o.paid ? `<div class="shop-warn" style="margin-top:8px">An older version of this app recorded ${esc(o.legacyPaid)} ${cur} received for this order. It is counted again from the coins the node still shows; if that is less, check the payment yourself.
      ${o.handChecked ? `<div style="margin-top:6px">You checked this order by hand.</div>` : (o.problems || []).length ? "" : `<button class="btn btn--outline btn--full" id="shopHandCheck" style="margin-top:8px">I checked this order by hand</button>`}</div>` : "";
  if (!(o.problems || []).length) return `<div class="row" style="justify-content:space-between;font-weight:700"><span>Due by your listing</span><span class="mono">${esc(o.due)} ${cur}</span></div>` + legacy + notes;
  return legacy + notes + `<div class="shop-warn" style="margin-top:8px"><b>Unchecked: the items or total do not match your shop; check by hand.</b> It is never marked paid by the buyer's figure.
      <div style="white-space:pre-wrap;overflow-wrap:anywhere">${(o.problems || []).map(p => "• " + esc(p)).join("\n")}</div>
      ${o.handChecked ? `<div style="margin-top:6px">You checked this order by hand.</div>` : `<button class="btn btn--outline btn--full" id="shopHandCheck" style="margin-top:8px">I checked this order by hand</button>`}</div>`;
}
function shopAdvanceRow(o, d) {
  if (o.status === "INQUIRY") return "";
  // paid, still settling (0.18.300): no confirm yet; it can be checked by hand
  if (d && d.settling && !o.handChecked) return `<div class="view__desc" style="margin-top:8px">Paid. Held until block ${esc(String(d.settling.block))} in case another order with the same reference arrives.</div>
      <button class="btn btn--outline btn--full" id="shopHandCheck" style="margin-top:8px">I checked this order by hand</button>`;
  if (!o.paid && !o.handChecked) return `<div class="view__desc" style="margin-top:8px">${(o.problems || []).length ? "Check this order by hand before you can confirm it." : "Awaiting payment before you can confirm."}</div>`;
  const flow = ["CONFIRMED", "SHIPPED", "DELIVERED"], rank = { PAID: -1, CONFIRMED: 0, SHIPPED: 1, DELIVERED: 2 };
  const cur = rank[o.status] != null ? rank[o.status] : -1, next = flow[cur + 1];
  if (!next) return `<div class="view__desc" style="margin-top:8px">Order delivered ✓</div>`;
  return `<button class="btn btn--primary btn--full" data-advance="${next}" style="margin-top:8px">Mark ${next.toLowerCase()}</button>`;
}

// ---- Shop viewer: load a .shop → storefront → cart → checkout → order + payment ----
async function renderShopBrowse() {
  const host = el("shopSub"); if (!host) return;
  if (!shopLoaded) {
    const mine = await api.shopMyShops().catch(() => []);
    host.innerHTML = `<div class="card"><div class="card__title">Open a shop</div>
      <div class="view__desc">Load a <span class="mono">.shop</span> a vendor shared with you, or preview one of yours.</div>
      <button class="btn btn--primary btn--full" id="shopOpenFile" style="margin-top:8px">Open a .shop file…</button></div>
      ${mine.length ? `<div class="ax-seclabel">MY SHOPS</div>` + mine.map(s => `<div class="card shop-order" data-openmine="${esc(s.shopId)}"><div class="row" style="justify-content:space-between"><span>${esc(s.shopName)}</span><span class="view__desc">${(s.products || []).length} item(s) · ${esc(ShopRules.cur(s.currency))}</span></div></div>`).join("") : ""}`;
    el("shopOpenFile").onclick = async () => { try { const cfg = await api.shopImport(); if (cfg) { shopLoaded = cfg; shopCart = {}; renderShopBrowse(); } } catch (e) { toast(e.message || "not a valid .shop", "warn"); } };
    host.querySelectorAll("[data-openmine]").forEach(c => c.onclick = async () => { const mine2 = await api.shopMyShops(); const s = mine2.find(x => x.shopId === c.dataset.openmine); const why = ShopRules.problem(s); if (why) { toast(why, "warn"); return; } shopLoaded = s; shopCart = {}; renderShopBrowse(); });
    return;
  }
  const s = shopLoaded, cur = ShopRules.token(s).name || ShopRules.cur(s.currency);   // the token it is paid in, by its currency (0.18.150)
  const cartCount = Object.values(shopCart).reduce((a, b) => a + b, 0);
  const grid = (s.products || []).map(p => {
    const qty = shopCart[p.id] || 0, cap = Number(p.maxUnits) || 99;
    return `<div class="card shop-prod">
      <div class="shop-prod-imgwrap" data-open="${esc(p.id)}" title="View details">${ShopRules.image(p.image) ? `<img class="shop-prod-img" src="${esc(ShopRules.image(p.image))}" alt=""/>` : `<div class="shop-prod-img shop-prod-noimg">🛍</div>`}<span class="shop-zoom">⤢</span></div>
      <div class="shop-prod-name" data-open="${esc(p.id)}">${esc(p.name)}</div>
      <div class="view__desc shop-prod-desc">${esc(p.description || "")}</div>
      <div class="shop-prod-price mono">${esc(p.price)} ${esc(cur)}</div>
      ${shopStepper(p.id, qty, cap)}
    </div>`;
  }).join("");
  host.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center"><div><div class="card__title" style="margin:0">${esc(s.shopName)}</div><div class="view__desc">pays in ${esc(cur)}</div></div><button class="btn btn--sm btn--outline" id="shopClose">Close</button></div>
    <div class="shop-grid">${grid}</div>
    ${cartCount ? `<div class="shop-cartbar"><span>${cartCount} item(s) · <span class="mono">${esc(shopCartTotal())} ${esc(cur)}</span></span><button class="btn btn--primary btn--sm" id="shopCheckout">Checkout</button></div>` : ""}`;
  el("shopClose").onclick = () => { shopLoaded = null; shopCart = {}; renderShopBrowse(); };
  host.querySelectorAll("[data-open]").forEach(e => e.onclick = () => shopProductModal(e.dataset.open));
  host.querySelectorAll("[data-inc]").forEach(b => b.onclick = () => { const id = b.dataset.inc, cap = shopCapOf(id); shopCart[id] = Math.min(cap, (shopCart[id] || 0) + 1); renderShopBrowse(); });
  host.querySelectorAll("[data-dec]").forEach(b => b.onclick = () => { const id = b.dataset.dec; shopCart[id] = Math.max(0, (shopCart[id] || 0) - 1); if (!shopCart[id]) delete shopCart[id]; renderShopBrowse(); });
  if (el("shopCheckout")) el("shopCheckout").onclick = shopOpenCheckout;
}
function shopStepper(id, qty, cap) {
  return `<div class="shop-stepper"><button class="shop-step" data-dec="${esc(id)}" ${qty <= 0 ? "disabled" : ""}>−</button><span class="shop-qty mono">${qty}</span><button class="shop-step" data-inc="${esc(id)}" ${qty >= cap ? "disabled" : ""}>+</button></div>`;
}
function shopCapOf(id) { const p = (shopLoaded && shopLoaded.products || []).find(x => x.id === id); return p ? (Number(p.maxUnits) || 99) : 99; }
// Rich product detail modal — big image, full description, qty + add-to-cart.
function shopProductModal(id) {
  const s = shopLoaded; const p = (s && s.products || []).find(x => x.id === id); if (!p) return;
  const qty = shopCart[id] || 0, cap = Number(p.maxUnits) || 99;
  let ov = document.getElementById("shopModalOv");
  if (!ov) { ov = document.createElement("div"); ov.id = "shopModalOv"; ov.className = "shop-modal-ov"; document.body.appendChild(ov); }
  ov.innerHTML = `<div class="shop-modal">
    <button class="shop-modal-x" id="shopModalX" aria-label="Close">✕</button>
    ${ShopRules.image(p.image) ? `<img class="shop-modal-img" src="${esc(ShopRules.image(p.image))}" alt=""/>` : `<div class="shop-modal-img shop-prod-noimg" style="height:200px;font-size:56px">🛍</div>`}
    <div class="shop-modal-body">
      <div class="shop-modal-name">${esc(p.name)}</div>
      <div class="shop-modal-price mono">${esc(p.price)} ${esc(ShopRules.cur(s.currency))}</div>
      <div class="shop-modal-desc">${esc(p.description || "No description.")}</div>
      <div class="view__desc">Up to ${cap} per order · from ${esc(s.shopName)}</div>
      <div class="shop-modal-buy">${shopStepper(id, qty, cap)}<button class="btn btn--primary" id="mAdd">${qty > 0 ? "In cart ✓" : "Add to cart"}</button></div>
    </div></div>`;
  const close = () => { const o = document.getElementById("shopModalOv"); if (o) o.remove(); document.removeEventListener("keydown", onKey); renderShopBrowse(); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  el("shopModalX").onclick = close;
  ov.onclick = (e) => { if (e.target === ov) close(); };
  ov.querySelector("[data-inc]").onclick = () => { shopCart[id] = Math.min(cap, (shopCart[id] || 0) + 1); shopProductModal(id); };
  ov.querySelector("[data-dec]").onclick = () => { shopCart[id] = Math.max(0, (shopCart[id] || 0) - 1); if (!shopCart[id]) delete shopCart[id]; shopProductModal(id); };
  el("mAdd").onclick = () => { if (!shopCart[id]) shopCart[id] = 1; shopProductModal(id); };
}
// The cart's total as the exact decimal that is sent (ShopRules.totals: BigInt, never a floating-point number).
function shopCartTotal() { const s = shopLoaded; if (!s) return "0.000000"; return ShopRules.totals(s, shopCart, shopShipId).total || "0.000000"; }
let shopShipId = null;
function shopSelectedShipping() { const s = shopLoaded; if (!s || !s.shipping || !s.shipping.length) return null; return s.shipping.find(x => x.id === shopShipId) || s.shipping[0]; }
async function shopOpenCheckout() {
  const s = shopLoaded, cur = ShopRules.cur(s.currency);
  const shipOpts = (s.shipping || []).map(sh => `<option value="${esc(sh.id)}">${esc(sh.label)}${Number(sh.fee) > 0 ? " (+" + esc(String(sh.fee)) + " " + esc(cur) + ")" : " (free)"}</option>`).join("");
  const host = el("shopSub");
  host.innerHTML = `<button class="btn btn--sm btn--outline" id="shopBackStore">← Store</button>
    <div class="card" style="margin-top:8px"><div class="card__title">Checkout · ${esc(s.shopName)}</div>
      ${(ShopRules.totals(s, shopCart, "none").items || []).map(i => `<div class="row" style="justify-content:space-between"><span>${esc(i.product)} × ${esc(String(i.quantity))}</span><span class="mono">${esc(i.lineTotal)}</span></div>`).join("")}
      ${shipOpts ? `<div class="field" style="margin-top:8px"><div class="field__label">Shipping</div><select class="field__input" id="shopShip">${shipOpts}</select></div>` : ""}
      <div class="field"><div class="field__label">Delivery (address / email — encrypted, only the vendor sees it)</div><textarea class="field__input" id="shopDelivery" rows="2" placeholder="Where should this go?"></textarea></div>
      <div class="field"><div class="field__label">Note (optional)</div><input class="field__input" id="shopNote" placeholder="Anything for the vendor?" autocomplete="off"/></div>
      <div class="row" style="justify-content:space-between;margin-top:8px;font-weight:700"><span>Total</span><span class="mono" id="shopCkTotal">${esc(shopCartTotal())} ${esc(cur)}</span></div>
      <button class="btn btn--primary btn--full" id="shopPay" style="margin-top:10px">Pay & place order</button>
      <div class="view__desc" style="margin-top:6px">Sends an encrypted order to the vendor + the ${esc(cur)} payment in one go.</div>
    </div>`;
  el("shopBackStore").onclick = () => renderShopBrowse();
  if (el("shopShip")) el("shopShip").onchange = () => { shopShipId = el("shopShip").value; el("shopCkTotal").textContent = shopCartTotal() + " " + cur; };
  el("shopPay").onclick = shopDoPay;
}
async function shopDoPay() {
  const s = shopLoaded; const btn = el("shopPay"); btn.disabled = true; btn.textContent = "Placing order…";
  const again = () => { btn.disabled = false; btn.textContent = "Pay & place order"; };
  // 0.18.150: the token from the shop's currency (a mismatched .shop is refused), exact totals, and the question first:
  // the amount sent, the token id and the vendor's address, each whole on its own line.
  const t = ShopRules.totals(s, shopCart, shopShipId), tok = ShopRules.token(s);
  if (t.err || tok.err) { toast(t.err || tok.err, "warn"); again(); return; }
  const items = t.items;
  if (!items.length) { toast("Cart is empty", "warn"); again(); return; }
  if (t.zero) { toast("The total is zero. Nothing was sent.", "warn"); again(); return; }
  const ship = shopSelectedShipping(), total = t.total;
  const delivery = (el("shopDelivery") && el("shopDelivery").value.trim()) || "", note = (el("shopNote") && el("shopNote").value.trim()) || "";
  const yes = await showConfirm("Pay " + total + " " + tok.name + "?", "This sends your encrypted order to " + s.shopName + " and pays " + total + " " + tok.name + ". Payment is final."
    + "\n\nAmount sent\n" + total + "\n\nToken: " + tok.name + "\n" + tok.tokenid + "\n\nVendor's payment address\n" + String(s.vendorAddress), "Pay");
  if (!yes) { again(); return; }
  try {
    const r = await api.shopPlaceOrder(s, items, total, ship ? ship.label : "", delivery, note);
    if (r.payError) toast("Order sent, but payment failed: " + r.payError + " — retry from Orders.", "warn");
    else toast("Order placed ✓ " + r.ref, "ok");
    shopCart = {}; shopLoaded = null; shopView = "orders"; shopOrderRef = null; renderMiniMall();
  } catch (e) { toast(e.message || "order failed", "warn"); if (btn.isConnected) again(); }
}

// ---- Studio: author a .shop (auto vendor card from the node identity) ----
function shopSlug(s) { return String(s || "shop").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "shop"; }
// Standard shipping: Digital (always free), Domestic + International (fees configurable).
function shopStandardShipping() { return [{ id: "digital", label: "Digital", fee: "0" }, { id: "domestic", label: "Domestic", fee: "0" }, { id: "international", label: "International", fee: "0" }]; }
function shopNormalizeShipping(list) { const by = {}; (list || []).forEach(s => { if (s && s.id) by[s.id] = s; }); return shopStandardShipping().map(std => ({ id: std.id, label: std.label, fee: std.id === "digital" ? "0" : String((by[std.id] && by[std.id].fee) || "0") })); }
async function renderShopStudio() {
  const host = el("shopSub"); if (!host) return;
  if (!shopDraft) {
    const mine = await api.shopMyShops().catch(() => []);
    host.innerHTML = `<button class="btn btn--primary btn--full" id="shopNew">+ New shop</button>
      ${mine.length ? `<div class="ax-seclabel">MY SHOPS</div>` + mine.map(s => `<div class="card"><div class="row" style="justify-content:space-between;align-items:center"><div><b>${esc(s.shopName)}</b><div class="view__desc">${(s.products || []).length} item(s) · ${esc(ShopRules.cur(s.currency))}</div></div><div class="seg"><button class="btn btn--sm btn--outline" data-editshop="${esc(s.shopId)}">Edit</button><button class="btn btn--sm btn--outline" data-exportshop="${esc(s.shopId)}">Export</button></div></div></div>`).join("") : `<div class="card"><div class="empty">No shops yet. Create one — customers load the exported <span class="mono">.shop</span> file to buy.</div></div>`}`;
    el("shopNew").onclick = () => { shopDraft = { shopName: "", currency: "Minima", vendorPublicId: shopIdentity ? shopIdentity.publicId : "", vendorAddress: shopIdentity ? shopIdentity.vendorAddress : "", shipping: shopStandardShipping(), products: [] }; renderShopStudio(); };
    host.querySelectorAll("[data-editshop]").forEach(b => b.onclick = async () => { const m = await api.shopMyShops(); shopDraft = JSON.parse(JSON.stringify(m.find(s => s.shopId === b.dataset.editshop))); shopDraft.shipping = shopNormalizeShipping(shopDraft.shipping); renderShopStudio(); });
    host.querySelectorAll("[data-exportshop]").forEach(b => b.onclick = async () => { const m = await api.shopMyShops(); const s = m.find(x => x.shopId === b.dataset.exportshop); const p = await api.shopExport(JSON.stringify(s, null, 2), s.shopId); if (p) toast("Exported → " + p, "ok"); });
    return;
  }
  const d = shopDraft;
  const prods = d.products.map((p, i) => `<div class="card shop-prod-edit">
      <div class="row" style="justify-content:space-between"><b>Item ${i + 1}</b><button class="btn btn--sm btn--outline" data-delprod="${i}">Remove</button></div>
      <div class="shop-imgdrop" data-imgi="${i}">${ShopRules.image(p.image) ? `<img class="shop-prod-img" src="${esc(ShopRules.image(p.image))}"/>` : "drop / click to add a photo"}</div>
      <input class="field__input" data-pf="name" data-pi="${i}" placeholder="Name" value="${esc(p.name || "")}" autocomplete="off"/>
      <input class="field__input" data-pf="description" data-pi="${i}" placeholder="Description" value="${esc(p.description || "")}" autocomplete="off"/>
      <div class="row" style="gap:6px"><input class="field__input" data-pf="price" data-pi="${i}" inputmode="decimal" placeholder="Price" value="${esc(p.price || "")}" style="flex:1" autocomplete="off"/><input class="field__input" data-pf="maxUnits" data-pi="${i}" inputmode="numeric" placeholder="Max qty" value="${esc(p.maxUnits || "")}" style="flex:1" autocomplete="off"/></div>
    </div>`).join("");
  const ship = d.shipping.map((sh, i) => sh.id === "digital"
    ? `<div class="row" style="justify-content:space-between;margin-top:4px"><span>Digital</span><span class="view__desc">Free</span></div>`
    : `<div class="row" style="align-items:center;justify-content:space-between;margin-top:4px"><span>${esc(sh.label)}</span><input class="field__input" data-sf="fee" data-si="${i}" inputmode="decimal" placeholder="Fee (${esc(d.currency)})" value="${esc(sh.fee || "")}" style="flex:0 0 130px;text-align:right" autocomplete="off"/></div>`).join("");
  host.innerHTML = `<button class="btn btn--sm btn--outline" id="shopStudioBack">← My shops</button>
    <div class="card" style="margin-top:8px"><div class="card__title">${d.shopId ? "Edit shop" : "New shop"}</div>
      <div class="field"><div class="field__label">Shop name</div><input class="field__input" id="sdName" value="${esc(d.shopName)}" placeholder="My Shop" autocomplete="off"/></div>
      <div class="field"><div class="field__label">Currency</div><div class="seg"><button class="btn btn--sm ${d.currency === "Minima" ? "btn--primary" : "btn--outline"}" data-cur="Minima">MINIMA</button><button class="btn btn--sm ${d.currency !== "Minima" ? "btn--primary" : "btn--outline"}" data-cur="USDT">MxUSD</button></div></div>
      <div class="view__desc">Vendor card (auto-derived from your node — this is how buyers' orders reach you):</div>
      <div class="mono shop-card" style="overflow-wrap:anywhere">${idHtml(d.vendorPublicId || "")} | ${idHtml(d.vendorAddress || "")}</div>
    </div>
    <div class="card"><div class="card__title">Shipping</div><div class="view__desc">Digital delivery is free. Set your Domestic &amp; International fees.</div>${ship}</div>
    <div class="card"><div class="card__title">Products (max 40)</div>${prods || '<div class="empty">Add your first product.</div>'}<button class="btn btn--outline btn--full" id="sdAddProd" style="margin-top:8px">+ Add product</button></div>
    <button class="btn btn--primary btn--full" id="sdSave">Save${d.shopId ? "" : " & export .shop"}</button>`;
  const readForm = () => {
    d.shopName = el("sdName").value.trim();
    host.querySelectorAll("[data-pf]").forEach(inp => { const i = +inp.dataset.pi; d.products[i][inp.dataset.pf] = inp.value; });
    host.querySelectorAll("[data-sf]").forEach(inp => { const i = +inp.dataset.si; if (d.shipping[i]) d.shipping[i].fee = inp.value; });
  };
  el("shopStudioBack").onclick = () => { readForm(); shopDraft = null; renderShopStudio(); };
  host.querySelectorAll("[data-cur]").forEach(b => b.onclick = () => { readForm(); d.currency = b.dataset.cur; renderShopStudio(); });
  el("sdAddProd").onclick = () => { readForm(); if (d.products.length >= 40) return toast("Max 40 products", "warn"); d.products.push({ id: "p" + Date.now().toString(36), name: "", description: "", mode: "units", price: "", maxUnits: "10", image: "" }); renderShopStudio(); };
  host.querySelectorAll("[data-delprod]").forEach(b => b.onclick = () => { readForm(); d.products.splice(+b.dataset.delprod, 1); renderShopStudio(); });
  host.querySelectorAll(".shop-imgdrop").forEach(dz => {
    const i = +dz.dataset.imgi;
    const pick = () => { const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.onchange = async () => { if (inp.files[0]) { readForm(); d.products[i].image = await shopResizeImage(inp.files[0]); renderShopStudio(); } }; inp.click(); };
    dz.onclick = pick;
    dz.ondragover = e => { e.preventDefault(); dz.classList.add("drag"); };
    dz.ondragleave = () => dz.classList.remove("drag");
    dz.ondrop = async e => { e.preventDefault(); dz.classList.remove("drag"); const f = e.dataTransfer.files[0]; if (f) { readForm(); d.products[i].image = await shopResizeImage(f); renderShopStudio(); } };
  });
  el("sdSave").onclick = async () => {
    readForm();
    if (!d.shopName) return toast("Give the shop a name", "warn");
    if (!d.products.length) return toast("Add at least one product", "warn");
    const cfg = { shopName: d.shopName, shopId: d.shopId || shopSlug(d.shopName), vendorPublicId: d.vendorPublicId, vendorAddress: d.vendorAddress,
      currency: d.currency, tokenid: d.currency === "Minima" ? "0x00" : "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90",
      shipping: shopNormalizeShipping(d.shipping),
      products: d.products.filter(p => p.name && Number(p.price) > 0).map(p => ({ id: p.id, name: p.name, description: p.description || "", mode: "units", price: String(p.price).trim(), maxUnits: String(Number(p.maxUnits) || 10), image: ShopRules.image(p.image) })) };
    const why = ShopRules.problem(cfg); if (why) return toast(why, "warn");   // plain prices and fees only (0.18.150)
    try { await api.shopSave(cfg); } catch (e) { return toast(ipcMsg(e), "err"); }   // e.g. a payout address with a wrong checksum (0.18.227)
    const wasNew = !d.shopId;
    shopDraft = null;
    toast("Shop saved ✓", "ok");
    if (wasNew) { const p = await api.shopExport(JSON.stringify(cfg, null, 2), cfg.shopId); if (p) toast("Exported → " + p, "ok"); }
    renderShopStudio();
  };
}
function shopResizeImage(file) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => { const img = new Image(); img.onload = () => {
      let w = img.width, h = img.height; const scale = Math.min(1, 1024 / Math.max(w, h)); w = Math.round(w * scale); h = Math.round(h * scale);
      const cv = document.createElement("canvas"); cv.width = w; cv.height = h; cv.getContext("2d").drawImage(img, 0, 0, w, h);
      let q = 0.85, out = cv.toDataURL("image/jpeg", q);
      while (out.length > 150000 && q > 0.3) { q -= 0.1; out = cv.toDataURL("image/jpeg", q); }
      resolve(out);
    }; img.onerror = () => resolve(""); img.src = fr.result; };
    fr.onerror = () => resolve(""); fr.readAsDataURL(file);
  });
}


// ============================ Vestr (token vesting — shared covenant 0x3C432D5099AB27EA901079EF54D9A97AB4DB3BD1CFFF670296C31B7C83C1C8BE) ============================
// Reproduces the MDS 1.8.1 / native Vestr: lock a token amount to a beneficiary, released linearly start→end,
// collectable per grace cadence. Node computes the exact collectable (main/vestr.js runscript). Merged layout.
let vestrView = "list";          // list | create | calc
let vestrUpdateTimer = null;
let vestrTokMap = null;          // tokenid → name
let vestrBusy = {};
const VESTR_GRACE = [["None (continuous)", 0], ["Daily", 24], ["Weekly", 168], ["Monthly", 720], ["Every 3 Months", 2190], ["Every 6 Months", 4320], ["Yearly", 8640]];

// An amount as the node wrote it (0.18.170): never rounded (it was toLocaleString with 8 decimals, which rounds). A figure in
// exponent form is written out exactly; dp, when given, CUTS the decimals (the calculator's estimates), it never rounds.
function vFmt(v, dp) {
  let t = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v == null ? "" : v).trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(t); if (!m) return "0";
  let digits = m[2] + (m[3] || ""), point = m[2].length + Number(m[4] || 0);
  if (point <= 0) { digits = "0".repeat(1 - point) + digits; point = 1; } else if (point > digits.length) digits = digits.padEnd(point, "0");
  let whole = digits.slice(0, point).replace(/^0+(?=\d)/, ""), frac = digits.slice(point);
  if (dp != null) frac = frac.slice(0, dp);
  frac = frac.replace(/0+$/, "");
  return m[1] + whole + (frac ? "." + frac : "");
}
function vTok(tid) { return tokLabel(tid, vestrTokMap && vestrTokMap[tid]); }   // RULE 1: a token not known by its id shows its whole id (0.18.158)

function onVestrUpdate() {
  if (vestrUpdateTimer) clearTimeout(vestrUpdateTimer);
  vestrUpdateTimer = setTimeout(() => {
    if (activeView !== "vestr") return;
    if (el("vestrBody") && el("vestrBody").querySelector("input:focus, select:focus")) return;   // never stomp a form
    if (vestrView === "list") renderVestrSub();
  }, 350);
}

async function renderVestr() {
  const host = el("vestrBody"); if (!host) return;
  if (!vestrTokMap) { try { const t = await api.vestrTokens(); vestrTokMap = {}; (t || []).forEach(x => vestrTokMap[x.tokenid] = x.name); } catch (e) {} }
  const tab = (v, label) => `<button class="btn btn--sm ${vestrView === v ? "btn--primary" : "btn--outline"}" data-vv="${v}">${label}</button>`;
  host.innerHTML = `<div class="view__title" style="display:flex;align-items:center;gap:10px">Vestr <span style="font:600 11px/1 var(--mono);color:var(--dim)">TOKEN VESTING · shared covenant</span></div>`
    + `<div class="seg" style="margin:8px 0 12px">${tab("list", "My Contracts")}${tab("create", "Create")}${tab("calc", "Calculate")}</div>`
    + `<div id="vestrSub"></div>`;
  host.querySelectorAll("[data-vv]").forEach(b => b.addEventListener("click", () => { vestrView = b.dataset.vv; renderVestr(); }));
  renderVestrSub();
}
function renderVestrSub() {
  if (vestrView === "list") return renderVestrList();
  if (vestrView === "create") return renderVestrCreate();
  if (vestrView === "calc") return renderVestrCalc();
}

// ---- My Contracts ----
async function renderVestrList() {
  const host = el("vestrSub"); if (!host) return;
  let vs = []; try { vs = await api.vestrList(); } catch (e) {}
  if (el("vestrSub") !== host) return;
  if (!vs.length) { host.innerHTML = `<div class="card"><div class="view__desc" style="margin:0">You have no vesting contracts yet. <b>Create</b> one, or ask someone to vest to your address — contracts from the native app & web dapp appear here too.</div></div>`; return; }
  host.innerHTML = vs.map(v => {
    const badge = v.expired ? `<span class="v-badge done">fully vested</span>` : v.cliffed ? `<span class="v-badge cliff">not started</span>` : `<span class="v-badge">${v.pctVested}% vested</span>`;
    const availCol = v.canCollectNow ? "var(--green)" : "var(--dim)";
    let action;
    if (v.canCollectNow) action = `<div class="v-collect"><div class="v-fee"><span class="v-flabel">Fee (burn)</span><input class="field__input" id="vburn_${v.coinid}" value="0"></div><button class="btn btn--primary v-cbtn" data-coin="${v.coinid}" ${vestrBusy[v.coinid] ? "disabled" : ""}>${vestrBusy[v.coinid] ? "Collecting…" : "Collect " + vFmt(v.cancollect) + " " + esc(vTok(v.tokenid))}</button></div>`;
    else if (v.cliffed) action = `<div class="v-note">Vesting hasn't started — nothing collectable until block ${v.startBlock.toLocaleString()}.</div>`;
    else if (v.mustwait) action = `<div class="v-note">Grace period — collect again in ~${Number(v.mustwaitblocks).toLocaleString()} blocks.</div>`;
    else action = `<div class="v-note">Nothing available to collect right now.</div>`;
    return `<div class="card v-card">
      <div class="v-top"><span class="v-amt">${vFmt(v.amount)} <small>${esc(vTok(v.tokenid))}</small> <span style="color:var(--dim);font-weight:400">locked</span></span>${badge}</div>
      <div class="v-to mono">→ ${idHtml(v.beneficiary)}</div>
      <div class="v-bar"><i style="width:${v.pctVested}%;${v.expired ? "background:var(--green)" : ""}"></i></div>
      <div class="v-sub mono"><span>start · block ${v.startBlock.toLocaleString()}</span><span>end · block ${v.endBlock.toLocaleString()}</span></div>
      <div class="v-avail"><span class="k">Available to collect now</span><span class="val" style="color:${availCol}">${vFmt(v.cancollect)}</span></div>
      <div class="v-stats">
        <div><span>Collected</span><b>${vFmt(v.collected)}</b></div><div><span>Total locked</span><b>${vFmt(v.total)}</b></div>
        <div><span>Remaining</span><b>${vFmt(v.amount)}</b></div><div><span>Collect every</span><b>${esc(v.graceLabel)}</b></div>
      </div>
      ${action}
    </div>`;
  }).join("");
  host.querySelectorAll(".v-cbtn").forEach(btn => btn.addEventListener("click", () => {
    const coin = btn.dataset.coin, fee = (el("vburn_" + coin) || {}).value || "0";
    vestrDoCollect(coin, fee);
  }));
}
async function vestrDoCollect(coinid, burn) {
  if (vestrBusy[coinid]) return;
  vestrBusy[coinid] = true; renderVestrList();
  try { const r = await api.vestrCollect(coinid, burn); delete vestrBusy[coinid];
    if (r && r.unknown) toast("The collect was posted but the node did not answer, so its outcome is not known yet. Check History, and wait for the list to refresh before you collect again.", "warn");   // 0.18.322
    else toast("Collected " + vFmt(r && r.collected) + " " + vTok(r && r.tokenid) + " ✓", "ok");
    renderVestrList(); }
  catch (e) { delete vestrBusy[coinid]; toast("Collect failed: " + (e && e.message ? e.message : e), "err"); renderVestrList(); }
}

// ---- Create ----
async function renderVestrCreate() {
  const host = el("vestrSub"); if (!host) return;
  let toks = []; try { toks = await api.vestrTokens(); } catch (e) {}
  let myAddr = ""; try { myAddr = await api.vestrMyAddress(); } catch (e) {}
  if (el("vestrSub") !== host) return;
  const now = new Date(), toLocal = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const startDef = toLocal(now), endDef = toLocal(new Date(now.getTime() + 90 * 24 * 3600 * 1000));
  host.innerHTML = `<div class="card">
    <label class="v-flabel">Token</label>
    <select class="field__input" id="vcTok">${toks.map(t => `<option value="${t.tokenid}">${esc(tokLabel(t.tokenid, t.name))} — ${vFmt(t.sendable)} available</option>`).join("") || '<option value="0x00">MINIMA</option>'}</select>
    <label class="v-flabel">Amount to lock</label>
    <input class="field__input" id="vcAmt" inputmode="decimal" placeholder="e.g. 1000">
    <label class="v-flabel">Beneficiary (withdrawal) address</label>
    <div class="v-row"><input class="field__input" id="vcAddr" placeholder="0x… / Mx…" style="flex:1"><button class="btn btn--outline" id="vcMine" style="flex:0 0 auto">My address</button></div>
    <div class="v-row">
      <div style="flex:1"><label class="v-flabel">Start</label><input class="field__input" id="vcStart" type="datetime-local" value="${startDef}"></div>
      <div style="flex:1"><label class="v-flabel">End</label><input class="field__input" id="vcEnd" type="datetime-local" value="${endDef}"></div>
    </div>
    <label class="v-flabel">Release cadence (grace)</label>
    <select class="field__input" id="vcGrace">${VESTR_GRACE.map(([l, h], i) => `<option value="${h}" ${l === "Weekly" ? "selected" : ""}>${l}</option>`).join("")}</select>
    <div class="v-row">
      <div style="flex:1"><label class="v-flabel">Network fee (burn) · optional</label><input class="field__input" id="vcBurn" value="0"></div>
      <div style="flex:1"><label class="v-flabel">Vault password · optional</label><input class="field__input" id="vcPw" type="password" placeholder="if node locked"></div>
    </div>
    <button class="btn btn--primary btn--full" id="vcCreate">Review &amp; create</button>
    <div class="v-note" style="margin-top:9px">Funds lock into the shared vesting covenant and release linearly from Start to End; the beneficiary collects the vested-so-far amount, no more often than the grace cadence. <b>There is no cancel</b> — locked funds only ever flow to the beneficiary (which can be your own address).</div>
  </div>`;
  el("vcMine").addEventListener("click", () => { el("vcAddr").value = myAddr; });
  el("vcCreate").addEventListener("click", vestrDoCreate);
}
async function vestrDoCreate() {
  const btn = el("vcCreate"); if (!btn || btn.disabled) return;
  const opts = {
    tokenid: el("vcTok").value, amount: (el("vcAmt").value || "").trim(), beneficiary: (el("vcAddr").value || "").trim(),
    startMs: new Date(el("vcStart").value).getTime(), endMs: new Date(el("vcEnd").value).getTime(),
    graceHours: Number(el("vcGrace").value) || 0, burn: (el("vcBurn").value || "0").trim(), password: (el("vcPw").value || "")
  };
  if (!(Number(opts.amount) > 0)) { toast("Enter a valid amount", "warn"); return; }
  if (!opts.beneficiary) { toast("Enter a beneficiary address", "warn"); return; }
  // The beneficiary is shown IN FULL, on its own line. This dialog is the last thing between the user and a
  // contract with no cancel path, so it is the one place a truncated address is least excusable: 8 visible
  // characters plus 4 is exactly what an address-substitution swap is designed to survive.
  const ok = await showConfirm("Create vesting contract?",
    `Lock ${vFmt(opts.amount)} ${vTok(opts.tokenid)}\n\nBeneficiary\n${opts.beneficiary}\n\n` +
    `Released ${VESTR_GRACE.find(g => g[1] === opts.graceHours)?.[0] || ""} from start to end.\n` +
    `Check the address above character by character — this cannot be cancelled.`, "Lock funds", false);
  if (!ok) return;
  btn.disabled = true; btn.textContent = "Locking…";
  try { const r = await api.vestrCreate(opts); toast("Vesting contract created ✓", "ok"); vestrView = "list"; renderVestr(); }
  catch (e) { btn.disabled = false; btn.textContent = "Review & create"; toast("Create failed: " + (e && e.message ? e.message : e), "err"); }
}

// ---- Calculate (offline preview) ----
async function renderVestrCalc() {
  const host = el("vestrSub"); if (!host) return;
  host.innerHTML = `<div class="card">
    <div class="v-note" style="margin-top:0">Preview a schedule without locking anything.</div>
    <div class="v-row" style="margin-top:10px">
      <div style="flex:1"><label class="v-flabel">Amount</label><input class="field__input" id="vkAmt" value="1000"></div>
      <div style="flex:1"><label class="v-flabel">Grace</label><select class="field__input" id="vkGrace">${VESTR_GRACE.map(([l, h]) => `<option value="${h}" ${l === "Weekly" ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    </div>
    <div class="v-row">
      <div style="flex:1"><label class="v-flabel">Start</label><input class="field__input" id="vkStart" type="date"></div>
      <div style="flex:1"><label class="v-flabel">End</label><input class="field__input" id="vkEnd" type="date"></div>
    </div>
    <div id="vkOut"></div>
  </div>`;
  const rerun = async () => {
    const s = el("vkStart").value ? new Date(el("vkStart").value).getTime() : Date.now();
    const e = el("vkEnd").value ? new Date(el("vkEnd").value).getTime() : Date.now() + 90 * 24 * 3600 * 1000;
    const r = await api.vestrCalculate(el("vkAmt").value || "0", s, e, Number(el("vkGrace").value) || 0).catch(() => null);
    const out = el("vkOut"); if (!out || !r) return;
    const label = VESTR_GRACE.find(g => g[1] === (Number(el("vkGrace").value) || 0))?.[0] || "period";
    out.innerHTML = `<div class="v-avail" style="border-top:0;margin-top:14px"><span class="k">Released per ${esc(label.toLowerCase())}</span><span class="val" style="color:var(--accent)">≈ ${vFmt(r.perPeriod, 6)}</span></div>
      <div class="v-stats"><div><span>Duration</span><b>${r.durBlocks.toLocaleString()} blocks · ~${r.weeks.toFixed(1)} wks</b></div><div><span>Per-block</span><b>${vFmt(r.perBlock, 8)}</b></div></div>`;
  };
  ["vkAmt", "vkGrace", "vkStart", "vkEnd"].forEach(id => el(id).addEventListener("input", rerun));
  rerun();
}


// ---- Parlons: the account this node hosts (Parlons Node kind) ------------------------------------------
// The account serves its own web panel on loopback; the tab embeds it in ONE hardened <webview> and shows a
// native strip above it (address, pairing, open-in-browser). The panel signs in with a one-time link the
// account keeps beside its data; a fresh link is fetched whenever the account (re)starts.
let parlonsLoadedFor = "";     // exact node start we last loaded the panel for
let parlonsLastSig = "";       // readiness/error signature that last drove a re-render
let parlonsStatusCache = null;
let parlonsRenderSeq = 0, parlonsRetry = null;
async function renderParlons(attempt = 0) {
  const seq = ++parlonsRenderSeq; clearTimeout(parlonsRetry);
  const strip = el("parlonsStrip"), body = el("parlonsBody");
  function retry(message) {
    parlonsLoadedFor = "";
    strip.innerHTML = `<div class="parlons-strip"><span>${esc(message)}</span><button class="btn btn--sm btn--outline" id="parlonsReload">Reload</button></div>`;
    body.innerHTML = `<div class="spin" role="status">${esc(message)}</div>`;
    el("parlonsReload").onclick = () => renderParlons();
  }
  const st = await api.parlonsStatus().catch(() => null);
  if (seq !== parlonsRenderSeq) return;
  parlonsStatusCache = st;
  if (!st) { retry("Could not check the account. Reload to try again."); return; }
  if (st.kind !== "parlons") {
    parlonsLoadedFor = "";
    strip.innerHTML = "";
    body.innerHTML = `<div class="card"><div class="card__title">Parlons</div>
      <div class="view__desc">Your node can host your Parlons account: private chat, calls and payments under this node's own seed, with your phones and computers paired to it. This install still runs the plain Minima node.</div>
      ${st.blocker ? `<div class="status status--warn">${esc(st.blocker)}</div>` : `<button class="btn btn--primary btn--full" id="parlonsSwitch">Switch to the Parlons Node (restarts the node; wallet and data stay)</button>`}
      </div>`;
    const b = el("parlonsSwitch");
    if (b) b.onclick = async () => {
      if (!await showConfirm("Switch this node to the Parlons Node?",
          "Same chain, same wallet, same data folder — plus your Parlons account. The node restarts now.", "Switch")) return;
      b.disabled = true; b.textContent = "Switching…";
      try { await api.setNodeKind("parlons"); CFG = await api.getConfig(); toast("Parlons Node starting…", "ok"); renderParlons(); }
      catch (e) { toast(e.message || String(e), "err"); b.disabled = false; b.textContent = "Switch to the Parlons Node"; }
    };
    return;
  }
  // The panel IS the Parlons app: no native chrome above it. The strip only speaks when the account
  // is not up (starting / error).
  if (st.ready && !st.error) strip.innerHTML = "";
  else {
    strip.innerHTML = `<div class="parlons-strip"><span>${st.error ? "Account error" : "Starting the account…"}${st.version ? " · Parlons Node " + esc(st.version) : ""}</span>
        <button class="btn btn--sm btn--outline" id="parlonsReload">Reload</button></div>${st.error ? `<div class="status status--warn">${esc(st.error)}</div>` : ""}`;
    el("parlonsReload").onclick = () => { parlonsLoadedFor = ""; renderParlons(); };
  }
  if (!st.ready || st.error) {
    parlonsLoadedFor = "";
    body.innerHTML = `<div class="spin">${st.error ? "The account did not start — see the Logs tab." : "Waiting for the account to attach to the network…"}</div>`;
    return;
  }
  const ns = await api.nodeStatus().catch(() => null);
  if (seq !== parlonsRenderSeq) return;
  if (!ns || !ns.startedTs) { retry("Could not identify the running node. Reload to try again."); return; }
  const key = String(st.panelPort) + ":" + ns.startedTs;   // minimaDesk's exact one-key-per-start model
  if (body.querySelector("webview") && parlonsLoadedFor === key) return;   // already showing this start's session
  const url = await api.parlonsPanelUrl().catch(() => "");
  if (seq !== parlonsRenderSeq) return;
  if (!url) {
    retry(attempt >= 20 ? "Could not get a sign-in link. Reload to try again." : "Getting a sign-in link from the account…");
    if (attempt < 20) parlonsRetry = setTimeout(() => { if (seq === parlonsRenderSeq) renderParlons(attempt + 1); }, 1500);
    return;
  }
  parlonsLoadedFor = key;
  body.innerHTML = "";
  const wv = document.createElement("webview");
  wv.setAttribute("partition", "persist:parlons");
  wv.setAttribute("allowpopups", "false");
  wv.setAttribute("src", url);
  body.appendChild(wv);
}
