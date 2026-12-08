/*
 * atomix.js — the desktop orchestrator for the AtomiX atomic-swap module (DESKTOP-ONLY glue; the engine under
 * main/atomix/ is a BYTE-IDENTICAL copy of ~/Projects/atomix-mds and runs VERBATIM in a vm — see loader.js).
 * Mirrors main/pandapools.js: build the MDS shim, init idempotently, drive the engine with the same three
 * events every peer uses (inited / NEWBLOCK / MDS_TIMER_60SECONDS), expose a JSON-safe read-model + promise-
 * wrapped actions to the renderer over IPC.
 *
 * THE GLUE RULE (the pandapools 752264c lesson, written in blood): every action here mirrors the donor's
 * app.js flow EXACTLY — frozen review data, makerLive re-check at lock time, raw-balance send validation,
 * review-then-broadcast. No desktop-side re-quoting, no improvised guards, no dropped displays.
 */
const { EventEmitter } = require("events");
const path = require("path");
const fs = require("fs");
const { rpcCall } = require("./rpc");
const { SIGNING } = require("./noderun");
const { createContext } = require("./atomix/loader");
const { makeSqlShim } = require("./pandapools/sqlshim");   // the proven generic H2→SQLite shim (3rd instance)
const netfetch = require("./netfetch");
const { pinMinimaSend } = require("./sendpin");   // the SHARED coin pin — see pinPublishSend below
// electron/config/node-manager are lazy so the headless gate harness can drive this module bare-node
// via _setRunner/_setDataDir (one implementation for tests AND the app — no harness drift).
let app = null; try { app = require("electron").app; } catch (e) {}

const emitter = new EventEmitter();

// Outbound HTTP allowlist for the engine's MDS.net — the ETH JSON-RPC endpoints baked into the engine
// (lib/ethhtlc.js NET.rpcs) + the MEXC feed. Anything else is refused here regardless of what the vm asks for.
const NET_HOSTS = new Set([
  "ethereum-rpc.publicnode.com", "eth.drpc.org", "eth-mainnet.public.blastapi.io", "eth-pokt.nodies.app",
  "eth.api.onfinality.io", "api.zan.top", "eth.rpc.blxrbdn.com", "gateway.tenderly.co", "1rpc.io",
  "api.mexc.com", "eurobuddha.com"   // the Minima faucet (engine 0.1.73), /faucet/api/request only: see allowedUrl
]);
function allowedUrl(u) {
  // NET_HOSTS = the built-in ETH RPCs + MEXC. ethUserHosts = a user-set custom RPC host, already SSRF-validated
  // (https + non-private) at the point it was saved — never a raw user string reaching here unchecked.
  // https only, no credentials in the url (0.19.244, as released 0.18.210): a plain http:// url to a listed host went out in
  // clear text, where anyone on the path could answer for the ETH chain (a fake receipt or balance)
  try { const x = new URL(String(u)); if (x.hostname === "eurobuddha.com" && x.pathname !== "/faucet/api/request") return false;   // that host is listed for the faucet call only
    return x.protocol === "https:" && !x.username && !x.password && (NET_HOSTS.has(x.hostname) || ethUserHosts.has(x.hostname)); } catch (e) { return false; }
}

let ctx = null;               // the vm context (ctx.AX / ctx.READY / ctx.CTX)
let sqlShim = null;
let serviceHandler = null;    // captured by MDS.init — WE fire the events
let ready = false;            // orchestrator init done (engine boot is async + self-healing inside the vm)
let initPromise = null;
let pollTimer = null, minuteTimer = null, lastTip = null;
let generation = 0;           // bumped on invalidate — a stale in-flight init from an old seed must not resurrect
let engineAbort = new AbortController();   // one per generation (0.18.107): invalidate() aborts it, so a signing command of the old engine still queued in main/noderun.js is never sent
let dataDir = null;
// HOLD (0.18.116): a command that may replace the wallet is about to run in the node (node-manager runResync). The
// engine is kept, with its store, but does nothing new: no timer, no start, no action from a screen, and no SIGNING
// command reaches the node (reads and txndelete still do, so a chain in flight ends cleanly). release() lifts it:
// on the same wallet the engine goes on exactly where it was; on another one invalidate() has run in between.
let held = false, heldLoop = false, busy = 0;
const HELD_REPLACING = "AtomiX is stopped while the wallet is being replaced. It starts again by itself.";
// The same hold serves the Apps tab's Freeze (0.19.117): the refusal then says so (main.js sets the reason), not "the wallet is being replaced".
let heldReason = null;
const heldText = () => { let why = ""; try { why = heldReason ? heldReason() : ""; } catch (e) {} return why || HELD_REPLACING; };
let runner = (cmd, opts) => {   // opts.signal: see makerStep
  const config = require("./config"), node = require("./node-manager");
  return rpcCall(node.rpcPort(), config.rpcSecret(), cmd, Object.assign({ owner: "atomix" }, opts));   // owner: main/reserve.js
};
const LOG_RING = [];          // last engine log lines for the renderer/status
const SCAN_EVERY_MS = 12000;

function dir() { return dataDir || app.getPath("userData"); }
function log(line) {
  line = String(line).replace(/^\[atomix\]\s*/, "");   // the engine's own MDS.log lines carry the prefix already
  const entry = new Date().toISOString().slice(11, 19) + " " + line;
  LOG_RING.push(entry); if (LOG_RING.length > 200) LOG_RING.shift();
  console.log("[atomix]", line);
  // an identity halt is kept ON DISK (15 Nov: a halt fired and its reason was lost with the console): the line
  // carries the full public key / ETH addresses, never a private key
  if (/IDENTITY MISMATCH|AtomiX halted/.test(line)) {
    try { fs.appendFileSync(path.join(dir(), "atomix-identity.log"), new Date().toISOString() + " " + line + "\n", { mode: 0o600 }); } catch (e) { /* the console still has it */ }
  }
}

// The order book publishes / tombstones by SENDing a 1-nano MINIMA coin that carries the signed order in state.
// On a SHARED node the wallet also holds anyone-can-spend sentinel/beacon dust (e.g. PandaPools 1-nano coins at
// 0x50414E4441504F4F4C53 = "PANDAPOOLS", main/pandapools/service.js SENTINEL) that has NO private key. The node's `send` auto-selects the SMALLEST coin first → it
// grabs that beacon dust → txnsign NPEs ("KeyRow.getPrivateKey() null") and the publish/withdraw fails. Fix:
// pin these sends to the smallest SIMPLE (wallet-signable) MINIMA coin via `fromaddress:` so an unsignable coin
// can never be selected. checkaddress → {simple:true} is the reliable signable test (beacon addrs return {}).
const FUND_DURABLE_WRITE = /INSERT INTO `secrets`|UPDATE `swaps` SET `mycoinid`|INSERT INTO `events` \([^)]*\) VALUES \('[^']*','CPTXN_TRY'|MERGE INTO ax_kv \(k, v\) KEY\(k\) VALUES \('maker_off_|MERGE INTO ax_kv \(k, v\) KEY\(k\) VALUES \('ethtx_unk_/i;   // see sql() — writes a refund or claim depends on, (0.20.06) a counter-leg attempt that MAY be on chain, and (0.20.07) the user's Withdraw; (engine 0.1.95) an Ethereum attempt's nonce and signed bytes, stored before its broadcast
const AX_PUBLISH_SEND = /^send\s+.*\bamount:0\.000000001\b.*\btokenid:0x00\b.*\bstate:/;
const AX_PUBLISH_AMOUNT = 0.000000001;
// Coins younger than this are NOT SPENDABLE yet, and `fromaddress:` pinned to one makes the node answer
// "No Coins of tokenid:0x00 available!". Proven on the live node: the same coin failed at age ~1 block and
// succeeded at age 5. This matters because a publish's own CHANGE output is a brand-new coin that becomes
// the new smallest — so without this filter EVERY publish poisoned the NEXT one, which is exactly how
// market publishing stayed broken. 5 gives margin over the node's ~3-confirmation spend rule.
const AX_PUBLISH_MIN_COINAGE = 5;
/**
 * Pin an order-book publish/tombstone send to a coin that can actually fund it.
 *
 * This used to be its own implementation and it DRIFTED. main/sendpin.js is the shared pin every other send
 * in the app goes through (mail, shop, vestr, webwallet, casino, the terminal), and it gained three fixes
 * this copy never got: it asks the node for `sendable:true` coins, it compares 44-decimal amounts exactly
 * instead of as doubles, and it falls back to an address whose coins TOTAL cover the amount.
 *
 * `sendable:true` is the one that broke publishing. `coinage:` does NOT imply it: a coin already spent by an
 * unconfirmed transaction is still `relevant` and still old enough, so a republish inside the ~1 block after
 * the previous publish re-picked that same coin, pinned to it, and the node refused the send with a bare
 * {status:false} — the "cmd failed: send … — undefined" seen after every node restart, where the engine
 * publishes immediately (maker.js lastPublishMs = 0) and the user then retries into that window.
 *
 * Only the AtomiX-specific part stays here: WHICH sends to pin (AX_PUBLISH_SEND) and the minimum coin age.
 */
async function pinPublishSend(command, exclude) {
  if (!AX_PUBLISH_SEND.test(command)) return command;
  const pinned = await pinMinimaSend(runner, command, { minCoinage: AX_PUBLISH_MIN_COINAGE, exclude, owner: "atomix" });   // owner: coins another part of the app holds are left out (main/reserve.js)
  if (pinned === command) {
    log("publish-send pin: no sendable signable MINIMA coin >= " + AX_PUBLISH_AMOUNT
        + " (coinage >= " + AX_PUBLISH_MIN_COINAGE + ") — sending unpinned");
  }
  return pinned;
}

// The node's own explanation for a failed send lives under `message`, not `error`: send.java:376-381 returns
// {status:false, message:"Insufficient funds.."} normally, and CommandRunner only sets `error` when an
// exception is thrown. mdsw.js reads r.error, so this rendered as "cmd failed: … — undefined" for months while
// the node was telling us exactly what was wrong. Copy it across before the reply reaches the vm.
function normReply(r) {
  if (r && r.status === false && !r.error && r.message) r.error = String(r.message);
  return r;
}
/** A publish send the node declined without throwing — the "pinned to a coin `send` will not spend" signature.
 *  Retryable: pick another address. A thrown/transport error is NOT this and must surface as-is. */
function bareRefusal(r) { return !!(r && r.status === false && !r.pending && !r.error); }
const AX_PUBLISH_MAX_PINS = 4;

/**
 * Publish send with candidate rotation. `coins` and `send` are separate code paths in the node, so even with
 * checkmempool:true the pin can, in principle, name a coin `send` refuses (e.g. a leaked mining-list entry).
 * Rather than surface that as a failure — which used to strand the maker until a node restart — try the
 * next signable address, then fall back to an unpinned send, and say which happened in the log.
 */
async function publishSendWithRetry(command, signal) {
  const opts = signal ? { signal } : undefined;
  const tried = new Set();
  for (let attempt = 0; attempt < AX_PUBLISH_MAX_PINS; attempt++) {
    const pinned = await pinPublishSend(command, tried);
    if (pinned === command) break;                                   // nothing left to pin → unpinned below
    const m = /\bfromaddress:(0x[0-9A-Fa-f]+)/.exec(pinned);
    const addr = m ? m[1] : "";
    const r = await runner(pinned, opts);
    if (!bareRefusal(r)) return r;                                   // success, pending, or a REAL error
    log("publish-send pin: node refused funding from " + addr + " (" + (r && r.message ? r.message : "no reason given")
        + ") — trying the next signable address");
    if (addr) tried.add(addr.toLowerCase());
  }
  log("publish-send pin: no pinned candidate accepted after " + tried.size + " — sending unpinned");
  return runner(command, opts);
}

function buildMds() {
  const gen = generation, signal = engineAbort.signal, GONE = "this wallet was replaced: the engine is restarting";
  return {
    minidappuid: "",
    cmd(command, cb0) {
      busy++; const cb = (r) => { busy--; cb0(r); };   // hold() waits for what is at the node
      // two-arg then (pandapools pattern): a throw inside the success cb must not double-fire the cb.
      // CROSS-REALM: the engine tests `r.response instanceof Array` (orderbook/otc/responder book scans) — a
      // main-realm array is NOT instanceof the VM realm's Array, so every cmd response is marshalled INTO the
      // vm realm (JSON round-trip via the vm's own parser). Without this the book always reads empty. (sql
      // rows are consumed by realm-independent ops — Array.isArray/.map/index — so they need no marshalling.)
      const c = String(command);
      // A REJECTION here used to become a bare {status:false}, which mdsw renders as "cmd failed: … —
      // undefined". That threw away the only clue (auth/timeout/bad-reply) and made a publish failure
      // undiagnosable from the UI. Carry the reason through as `error` instead.
      const failed = (e) => cb(toVm({ status: false, error: (e && e.message) ? e.message : String(e) }));
      // 0.18.107: an engine disowned by invalidate() (the wallet was replaced) reaches neither the node nor the new
      // engine's store; what it had already queued behind another signer is dropped by the signal.
      if (gen !== generation) return failed(new Error(GONE));
      if (/[;\r\n\u0000]/.test(c)) return failed(new Error(require("./cmdverb").refuse("AtomiX", c)));   // one command (0.19.418)
      if (held && SIGNING.test(c)) return failed(new Error(heldText()));
      if (AX_PUBLISH_SEND.test(c)) { publishSendWithRetry(c, makerOp ? AbortSignal.any([makerOp.signal, signal]) : signal).then(r => cb(toVm(normReply(r))), failed); return; }
      runner(c, { signal }).then(r => cb(toVm(normReply(r))), failed);
    },
    sql(query, cb) {
      if (gen !== generation) { if (cb) cb({ status: false, error: GONE }); return; }   // sqlShim is the NEW engine's store by now
      sqlShim.sql(query, cb);
      // FUND-SAFETY DURABILITY: the H2 peers persist synchronously; our sqlite image is debounced 400ms. A
      // crash in that window loses the row, so the two row classes that a refund or a claim DEPENDS on are
      // flushed synchronously. Both are rare; the cost is trivial.
      //   secrets    — the preimage that claims a leg; losing it degrades an in-flight swap to refund-only.
      //   mycoinid   — the coin WE locked, written once on first sighting. It is the ONLY durable route to a
      //                refund after the lock ages out of `coins depth:`; lose it and the coin is stranded,
      //                which is the exact bug this record exists to prevent. (native 0.1.68)
      //   CPTXN_TRY  — (0.20.06, engine 0.1.83) our USDT counter-leg broadcast with no clear answer: its nonce and tx hash. The
      //                engine resolves the row against the chain from it after a restart (the contract read back, or the nonce
      //                provably spent with no contract). Written only on an unknown outcome: rare.
      //   maker_off_ — (0.20.07) the user's Withdraw (engine kv maker_off_<ccy>, mdsw.kvSet). Lost in the window, a restart reads the
      //                market as live and the keep-alive publishes it again. Written only by the user's own buttons: rare.
      if (FUND_DURABLE_WRITE.test(String(query))) { try { sqlShim.flush(); } catch (e) {} }
    },
    net: {
      GET(url, cb) {
        if (!allowedUrl(url)) return cb({});
        // no redirects (0.19.244, as released 0.18.210): the list is checked on the first url only, and a redirect went to any host
        netfetch.fetchJson(String(url), { noRedirect: true }).then(obj => cb(obj == null ? {} : { response: obj }), () => cb({}));
      },
      POST(url, data, cb) {
        if (!allowedUrl(url)) return cb({});
        netfetch.postText(String(url), String(data)).then(text => cb(text == null ? {} : { response: text }), () => cb({}));
      }
    },
    notify(msg) { log("notify: " + msg); emitter.emit("notify", String(msg)); emitter.emit("update"); },   // 0.18.130: a halt (and every other notice) redraws the screens at once
    log(msg) { log(String(msg)); emitter.emit("update"); },
    init(cb) { serviceHandler = cb; }
    // .load is attached by loader.createContext (path-jailed file loader for service.js's own manifest)
  };
}

function fire(event) { if (serviceHandler) { try { serviceHandler({ event }); } catch (e) { log("handler error: " + e.message); } } }

// Marshal a main-realm value INTO the vm realm (so `instanceof Array` etc. use the vm's intrinsics). Lazy —
// ctx exists by the time any cmd response is marshalled. Falls back to identity before the ctx is built.
let vmJsonParse = null;
function toVm(obj) {
  try {
    if (!ctx) return obj;
    if (!vmJsonParse) vmJsonParse = require("vm").runInContext("JSON.parse", ctx);
    return vmJsonParse(JSON.stringify(obj));
  } catch (e) { return obj; }
}

async function init() {
  if (held) throw new Error(heldText());
  if (ready) return;
  if (initPromise) return initPromise;
  if (storeMoveOwed || owedOnDisk()) { try { moveStoreAside(); } catch (e) { throw new Error("AtomiX does not start: the replaced wallet's swap database could not be moved aside yet (" + e.message + ")."); } }
  const gen = generation;     // capture; invalidate() bumps this to disown an in-flight init from the old seed
  if (!firstTry) firstTry = Date.now();
  initPromise = (async () => {
    const shim = await makeSqlShim(path.join(dir(), "atomix.sqlite"), log);
    if (gen !== generation) { try { shim.dispose(); } catch (e) {} return; }   // invalidated mid-init → drop it, never written (0.19.245)
    sqlShim = shim;
    ctx = createContext(buildMds());
    gateEngine(ctx);
    if (gen !== generation) { try { shim.dispose(); } catch (e) {} ctx = null; sqlShim = null; return; }   // invalidated during context build
    ready = true; initError = "";
    fire("inited");            // service.js tryBoot: trust preflight → vault/seedrandom → engines → poll.
  })().catch(e => { if (gen === generation) { initError = String((e && e.message) || e || "it did not start"); initPromise = null; ready = false; } log("init failed: " + e.message); throw e; });
  return initPromise;
}

function startLoop() {
  if (held) { heldLoop = true; return; }   // started by release()
  if (pollTimer) return;
  const tick = () => init().then(() => {
    runner("block").then(r => {
      const tip = r && r.response && (r.response.block || r.response);
      if (tip && tip !== lastTip) { lastTip = tip; fire("NEWBLOCK"); emitter.emit("update"); }
    }).catch(() => {});
  }).catch(() => {});
  tick();
  pollTimer = setInterval(tick, SCAN_EVERY_MS);
  minuteTimer = setInterval(() => { if (ready) { fire("MDS_TIMER_60SECONDS"); emitter.emit("update"); } }, 60000);
}
function stopLoop() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (minuteTimer) { clearInterval(minuteTimer); minuteTimer = null; }
}

function flush() { try { if (sqlShim) sqlShim.flush(); } catch (e) {} }

/** HOLD (above). Resolves once nothing of the engine's is at the node any more (three quiet looks), or after maxMs. */
async function hold(maxMs = 15000) {
  if (!held) { held = true; heldLoop = !!pollTimer; stopLoop(); log("held: a command that may replace the wallet is about to run"); }
  // The engine is stopped: its unfinished builds died with it (posted coins stay held). Only once it went quiet (0.19.243):
  // a build still at the node after maxMs may yet post, so its coins stay held until it ends.
  if (await quiet(maxMs)) require("./reserve").releaseOwner("atomix");
  else log("held, but still busy at the node after " + maxMs + " ms: its coin holds are kept");
}
/** Resolves once nothing of the engine's is at the node (three quiet looks), or after maxMs; then the store is written.
 *  Also awaited before the node is told to quit (main.js onStopping): the engine outlives the node here, so the
 *  record it writes after a reply is written; this makes the reply arrive before the node goes. */
async function quiet(maxMs = 10000) {
  const end = Date.now() + maxMs; let n = 0;
  while (n < 3 && Date.now() < end) { await new Promise(r => setTimeout(r, 100)); n = busy ? 0 : n + 1; }
  flush();
  return n >= 3;   // true: it went quiet; false: maxMs ran out with work still at the node (0.19.243)
}
function release() { if (!held) return; held = false; log("released"); if (heldLoop) startLoop(); }
/** A screen's action that can sign or lock: refused while held. */
const whileHeld = (fn) => (...a) => (held ? Promise.reject(new Error(heldText())) : fn(...a));
// HALT (0.18.130): the identity watch says this node no longer owns the keys AtomiX saved. Whatever is locked under
// the saved key then cannot be refunded, so nothing that creates a NEW liability may start: a take, a publish, an OTC
// offer, proposal, accept or counter. The verdict is read from the engine at the moment of the call, never from a
// screen's copy of it. Claims, refunds, Check now, Refund now, both withdrawals, a reject and every read are NEVER
// gated (owner rule: a halt never freezes settlement).
const HALTED = "AtomiX is halted: this node no longer owns the keys AtomiX saved. Nothing was sent, published or locked.";
function haltedNow(c = ctx) { try { return !!(c && c.AX && c.AX.identitywatch && c.AX.identitywatch.halted()); } catch (e) { return false; } }
const whileHalted = (fn) => (...a) => (haltedNow() ? Promise.reject(new Error(HALTED)) : fn(...a));
/** The engine locks leg 1 of an agreed OTC deal BY ITSELF when the LP's ACCEPT arrives in the service poll
 *  (lib/otc.js apply → executeDeal → service.js onExecute → AX.engine.executeOtc, looked up at call time), with no
 *  screen and no glue action involved. Refused here while halted: executeDeal takes the error as a failed execute and
 *  puts the deal back to AGREED with no hash, no secret, no swap row and no lock. */
function gateEngine(c) {
  const eng = c && c.AX && c.AX.engine; if (!eng || !eng.executeOtc) return;
  const run = eng.executeOtc;
  // 0.18.139: a refused execute left the deal AGREED, and executeDeal's reset rewrites the row (upsertDeal stamps
  // `updated`), so the deal never aged out: the engine tried it again every 10 minutes for ever, and if the halt ever
  // cleared it would have locked leg 1 at the OLD price. So a deal refused for a halt is ENDED, through the engine's
  // own reject (lib/otc.js reject: REJECTED in the store, and a REJECT message so the counterparty knows the deal is
  // off). If that message cannot be sent the deal is still ended here. A REJECTED deal is terminal: never executed.
  eng.executeOtc = (deal, cb) => {
    if (!haltedNow(c)) return run(deal, cb);
    const otc = c.AX.otc, refused = () => cb(new Error(HALTED + " The agreed OTC deal was ended, so it cannot run later at its old price."));
    try {
      otc.getDeal(deal && deal.ref, (e, cur) => {
        if (!cur) return refused();
        otc.reject(cur, () => { cur.status = otc.ST_REJECTED; otc.upsertDeal(cur, () => { log("halted: the agreed OTC deal " + cur.ref + " was ended (rejected) instead of being retried"); emitter.emit("update"); refused(); }); });
      });
    } catch (err) { refused(); }
  };
}

/**
 * What a wallet replacement would strand, from the engine's own read models (main/restore.js activeWorkList):
 * swaps that are not finished (or are in ERROR but still inside their timelock, where a refund can still be
 * due), a live maker order, a live OTC offer, open OTC deals. Not booted: { ready:false, hasStore }.
 */
function activeWorkFrom(A, tip, now) {
  return p(cb => A.swapdb.allSwaps(cb)).then(async all => {
    const st = (s) => s && (s.status || s.STATUS);
    const open = (all || []).filter(s => !A.trading.isTerminalSwap(s) || (st(s) === "ERROR" && A.trading.withinWindow(s, tip, now))), swaps = open.map(s => String(s.hash || s.HASH));
    // 0.18.142, for the Quit and Shutdown warnings: when the first of these swaps' OWN locks times out, as a clock
    // time. An Ethereum lock's limit is unix seconds; a Minima lock's is a block, so its time is an estimate from the
    // tip (50 s a block) and is said as "about". null: not known (no limit recorded, or a block limit with no tip yet).
    let nearestMs = null, nearestApprox = false;
    for (const s of open) {
      const tl = Number(s.myTimelock !== undefined ? s.myTimelock : s.mytimelock) || 0; if (tl <= 0) continue;
      const blocks = !!(s.myLegIsMinima !== undefined ? s.myLegIsMinima : Number(s.mylegminima)); if (blocks && !(tip > 0)) continue;
      const at = blocks ? now + (tl - tip) * 50000 : tl * 1000;
      if (nearestMs === null || at < nearestMs) { nearestMs = at; nearestApprox = blocks; }
    }
    let maker = false;
    try { const o = A.maker.currentOrder(); maker = !!o && Object.keys(o.pairs || {}).some(k => { const pr = o.pairs[k]; return !!(pr && pr.en && ((pr.bids || []).length || (pr.asks || []).length)); }); } catch (e) { maker = true; }   // unreadable: not assumed absent
    const deals = await p(cb => A.otc.allDeals(cb)).catch(() => []);
    const offer = A.otc.myOffer();
    return { ready: true, swaps, nearestMs, nearestApprox, maker, otcOffer: !!(offer && offer.enable),
      otcDeals: (deals || []).filter(d => d && d.status !== "EXPIRED" && d.status !== "REJECTED" && d.status !== "COMPLETE").length };
  });
}
async function activeWork() {
  if (!ctx || !ctx.READY) {
    const w = { ready: false, hasStore: fs.existsSync(path.join(dir(), "atomix.sqlite")), error: initError, waitedMs: firstTry ? Date.now() - firstTry : 0 };
    const open = storeSwaps(); if (open) w.swaps = open;   // the store is open though the service is not READY: its unfinished swaps are known
    return w;
  }
  return activeWorkFrom(ctx.AX, Number(lastTip) || 0, Date.now());
}
/**
 * 0.19.101: the unfinished swaps, read STRAIGHT FROM THE OPEN STORE while the service is not READY (it boots only once
 * the node has answered its identity reads, which a locked or slow node never does). Before this a wallet replacement
 * could be confirmed past "cannot be checked" after two minutes, with a swap in flight in a store that was open all
 * along. The same rule as the READY path (activeWorkFrom): not terminal, or ERROR and still inside its own timelock;
 * when the window cannot be judged (the engine's rules are not loaded) an ERROR swap counts. Hashes whole.
 * null = no open store, or it could not be read (then nothing is claimed and the old path stands).
 */
function storeSwaps() {
  if (!sqlShim) return null;
  try {
    const r = sqlShim.sql("SELECT * FROM `swaps` WHERE `status` NOT IN ('COMPLETE','REFUNDED')");
    if (!r || !r.status) return /no such table/i.test(String(r && r.error)) ? [] : null;   // a store with no swaps table yet has no swap
    const T = ctx && ctx.AX && ctx.AX.trading, tip = Number(lastTip) || 0, now = Date.now(), f = (x, k) => (x[k.toUpperCase()] !== undefined ? x[k.toUpperCase()] : x[k]);
    return (r.rows || []).filter(x => {
      if (f(x, "status") !== "ERROR") return true;
      try { return T ? !!T.withinWindow({ mytimelock: f(x, "mytimelock"), mylegminima: f(x, "mylegminima") }, tip, now) : true; } catch (e) { return true; }
    }).map(x => String(f(x, "hash")));
  } catch (e) { return null; }
}

/** Wallet/seed restore: the engine identity + swap DB belong to the OLD seed — set the DB aside and re-init
 *  (mirrors pandapools.invalidate / mailInvalidate). The old DB is NEVER deleted: it holds the swap rows and
 *  preimages of the old wallet, and is kept beside the new one as atomix.sqlite-legacy-keys-YYYYMMDD. */
function invalidate() {
  generation++;              // disown any in-flight init (old seed) BEFORE we tear down
  engineAbort.abort(); engineAbort = new AbortController();   // and whatever the old engine still has queued to sign
  stopLoop();
  require("./reserve").releaseOwner("atomix");
  flush();
  try { if (sqlShim) sqlShim.dispose(); } catch (e) {}   // the old wallet's database never writes again (0.19.245: a pending save of it would land in the new wallet's file)
  // A store that cannot be moved aside is OWED (0.19.243): the engine does not start (init throws) until it is, else the
  // new wallet's engine would open the old wallet's swap records; and the failure is said to the caller.
  let moveFailed = null;
  moveRetry.at = 0;   // a replacement is tried at once, whatever pause an earlier failure set (0.19.314)
  try { moveStoreAside(); } catch (e) { moveFailed = e; }
  ctx = null; sqlShim = null; serviceHandler = null; ready = false; initPromise = null; lastTip = null; initError = ""; firstTry = 0;
  vmJsonParse = null; lastQuotes = {};   // realm-bound helpers + frozen quotes die with the old context
  ethRpcAppliedUrl = null;               // the new boot builds a fresh ctx.RPC → re-apply any saved custom RPC to it
  emitter.emit("update");
  startLoop();
  if (moveFailed) throw new Error("the old swap database could not be moved aside (" + moveFailed.message + "); AtomiX does not start until it is");
}
let storeMoveOwed = false;
// The debt survives a quit or a crash (0.19.267): it is written to config.json (main/config.js) BEFORE the rename is tried and
// cleared only once the store is moved; init() reads it there too. It was in memory only, so after a restart the new
// wallet's engine opened the old wallet's swap database.
// The debt names the file it is for (0.19.286): its inode and birth time. A debt whose clearing failed after the move (config.json
// unwritable) would otherwise have moved the NEW wallet's live atomix.sqlite aside at every later start; only that one file is moved.
const fileId = (f) => { try { const st = fs.statSync(f); return { ino: st.ino, birth: st.birthtimeMs }; } catch (e) { return null; } };
function owedOnDisk() {
  try {
    const o = require("./config").load().atomixStoreMoveOwed; if (o === true) return true;   // a debt written by 0.19.267, which named no file
    const id = o && typeof o === "object" ? fileId(path.join(dir(), "atomix.sqlite")) : null;
    return !!id && id.ino === o.ino && id.birth === o.birth;
  } catch (e) { return false; }
}
function markOwed(v) { try { require("./config").setAtomixStoreMoveOwed(v); } catch (e) { log("wallet replaced: the debt of moving the old swap database aside could not be recorded (" + e.message + ")"); } }
// A move that keeps failing is tried again with a growing pause (0.19.314, as the 0.18 review asked): the start loop asks every
// 12 s, and each try rewrote config.json and logged the same line. The debt is written only when it changes, a reason is logged
// once until it changes, and between tries init() refuses at once with the last reason (12 seconds doubling to 10 minutes, as 0.18.254).
let moveRetry = { at: 0, wait: 0, why: "", logged: "" };
function moveStoreAside() {
  if (storeMoveOwed && Date.now() < moveRetry.at) throw new Error(moveRetry.why);
  const file = path.join(dir(), "atomix.sqlite"), id = fileId(file);
  if (id) { let cur = null; try { cur = require("./config").load().atomixStoreMoveOwed; } catch (e) {} if (!(cur && cur.ino === id.ino && cur.birth === id.birth)) markOwed(id); }
  try { const kept = require("./restore").moveAside(file); if (kept) log("wallet replaced: the old swap database is kept as " + kept); storeMoveOwed = false; moveRetry = { at: 0, wait: 0, why: "", logged: "" }; markOwed(false); }   // whatever the debt's form, also with no file left to move (0.19.295)
  catch (e) {
    storeMoveOwed = true; const wait = Math.min(600000, moveRetry.wait ? moveRetry.wait * 2 : 12000);
    moveRetry = { at: Date.now() + wait, wait, why: e.message, logged: moveRetry.logged };
    if (moveRetry.logged !== e.message) { moveRetry.logged = e.message; log("wallet replaced: the old swap database could not be moved aside (" + e.message + "); AtomiX does not start until it is (tried again by itself)"); }
    throw e;
  }
}

/**
 * The identity watch's verdict, for the screens' halt card (main/atomix/lib/identitywatch.js; the engine itself
 * already refuses new liabilities while halted). Read only: null unless the watch says HALTED, which it does only
 * after two complete reads agree. Every key and address is passed whole.
 */
function haltFrom(watch) {
  try {
    if (!watch || !watch.halted()) return null;
    const v = watch.verdict() || {};
    return { summary: String(watch.summary() || ""), minimaMismatch: !!v.minimaMismatch, ethMismatch: !!v.ethMismatch,
      orphanedPk: String(v.orphanedPk || ""), staleEth: String(v.staleEth || ""), nodeEth: String(v.nodeEth || "") };
  } catch (e) { return null; }
}

/**
 * Why the store could not be opened (0.18.137): atomix.sqlite fails the shim's integrity check on EVERY start when it
 * is damaged, so the room said "Setting up" for ever and the restore gate never opened. initError is the last failed
 * start's own words ("" = none); firstTry is when this engine first tried. setAsideStore moves such a store aside
 * under a dated name (main/restore.js moveAside; NEVER deleted: it may hold what claims or refunds a swap) so the
 * engine can start on an empty one. Only after a failed start; the caller starts the engine (startLoop).
 */
let initError = "", firstTry = 0;
function setAsideStore() {
  if (ready || !initError) throw new Error("AtomiX's store is open, so nothing was moved.");
  if (held) throw new Error(heldText());
  // An init may be in flight on this very file (the loop tries again every few seconds): it is disowned first, as
  // invalidate() does, so it cannot finish beside the init that starts on the empty store (two engines on one wallet).
  generation++;
  const kept = require("./restore").moveAside(path.join(dir(), "atomix.sqlite"));
  if (kept) log("the swap database could not be opened (" + initError + "); it is kept as " + kept);
  ctx = null; sqlShim = null; serviceHandler = null; vmJsonParse = null;
  initError = ""; initPromise = null; firstTry = 0; emitter.emit("update");
  return kept;
}
/** Engine status for the renderer header: booted?, identity, block, active currency, recent log lines. */
function status() {
  const booted = !!(ctx && ctx.READY);
  return {
    ready: booted, error: booted ? "" : initError,
    store: path.join(dir(), "atomix.sqlite"),   // the whole path, for the set-aside dialog ("quit, then rename it back")
    eth: booted && ctx.CTX && ctx.CTX.eth ? ctx.CTX.eth.address : null,
    minimaPk: booted && ctx.CTX && ctx.CTX.htlc ? ctx.CTX.htlc.publickey : null,
    currency: ctx && ctx.AX ? ctx.AX.trading.active().key : null,
    block: lastTip,
    halt: booted && ctx.AX ? haltFrom(ctx.AX.identitywatch) : null,
    otcOffer: booted && ctx.AX ? !!(ctx.AX.otc.myOffer() || {}).enable : null,   // 0.18.133: my OTC availability, for the MINIMA-mode banner
    sweeps: sweepLines.map(x => ({ id: x.id, sell: x.sell, of: x.of, text: x.text, done: x.done, at: x.at })),   // engine 0.1.79+ sweep parts, its own words
    log: LOG_RING.slice(-30)
  };
}

// ============================ read-model + actions (S2) ============================
// Every flow below is a 1:1 transcription of the donor's lib/app.js — the engine does the thinking, this
// file only sequences it. Frozen quotes (pandapools quoteAndStash pattern): execute EXACTLY what was reviewed.

function AX() { if (!ctx || !ctx.READY) throw new Error("AtomiX engine not booted yet"); return ctx.AX; }
function vmCtx() { return ctx.CTX; }
function withTimeout(promise, ms, what) {
  let t;   // cleared when the race is over (a timer left running kept a finished test, and a quitting app, waiting)
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + " timed out")), ms); })]).finally(() => clearTimeout(t));
}
// Publish, withdraw and switch give up after 60 s, but the engine's `send` may then still be QUEUED behind another
// signer (main/noderun.js) and would sign later, after the user was told it failed; a retry would then sign twice.
// So each of them runs as a step with an abort signal. Every publish send issued while the step is open carries
// that signal (the MDS shim, cmd), and a step that fails or times out aborts it: the queue drops such an entry
// before it reaches the node. A send the node has already been given cannot be recalled.
let makerOp = null;
function makerStep(start, what, ms = 60000) {
  const ac = new AbortController(); makerOp = ac;
  return withTimeout(start(), ms, what)
    .catch(e => { ac.abort(); throw e; })
    .finally(() => { if (makerOp === ac) makerOp = null; });
}
function p(fn) { return new Promise((res, rej) => { try { fn((err, val) => err ? rej(err instanceof Error ? err : new Error(String(err))) : res(val)); } catch (e) { rej(e); } }); }
function jclone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

// ---- balances (donor refreshBalances/refreshEthBalances: display + RAW — raw gates every fund check) ----
async function balances() {
  const A = AX();
  const out = { minima: "0", meta: null, eth: "0", ethWei: "0", usdt: "0", usdtRaw: "0" };
  const bal = await runner("balance tokenid:" + A.trading.active().tokenId).catch(() => null);
  const r0 = bal && bal.response && bal.response[0];
  // a read that failed is not a balance of zero (main/makeravail.js): said to the maker's publish
  if (!bal || bal.status !== true || bal.pending === true || !Array.isArray(bal.response)) out.minimaErr = (bal && bal.error) ? String(bal.error) : "the node did not answer";
  // node returns response:[] for a token the wallet holds none of → a zeroed breakdown (consistent UI card).
  out.minima = r0 ? String(r0.sendable) : "0";
  out.meta = r0
    ? { confirmed: r0.confirmed, unconfirmed: r0.unconfirmed, sendable: r0.sendable, coins: r0.coins, at: Date.now() }
    : { confirmed: "0", unconfirmed: "0", sendable: "0", coins: 0, at: Date.now() };
  const ops = A.ethops.make(ctx.RPC, vmCtx().eth.privKey, vmCtx().eth.address);
  // Donor parity (atomix-mds app.js refreshEthBalances / native m:732,2589): a failed ETH read must NOT read as
  // a confident "0" — that says "your wallet is empty" when we simply could not see it. Show '—' and surface the
  // reason; ethErr is assigned on BOTH branches so the next good read clears the renderer's banner.
  // ethWei/usdtRaw stay numeric strings — sendMax/checkSend BigInt() them, and 0 there fails closed.
  await p(cb => ctx.RPC.getBalance(vmCtx().eth.address, cb))
    .then(wei => { out.ethWei = wei.toString(); out.eth = A.dec.formatUnits(wei, 18); out.ethErr = null; })
    .catch(e => { out.eth = "—"; out.ethErr = (e && e.message) ? e.message : String(e); });
  await p(cb => ops.balanceOf(A.ethops.NET.usdt, cb))
    .then(raw => { out.usdtRaw = raw.toString(); out.usdt = A.dec.formatUnits(raw, 6); })
    .catch(() => { out.usdt = "—"; });   // per-token failure shows in its own card, never in the ETH banner
  return out;
}

// ---- book + quote (donor onReview: single within the best level, else best-price-first sweep) ----
let lastQuotes = {}, quoteSeq = 0;
function myId() { const A = AX(); return A.boot.activeIdentity(vmCtx()).publicId(); }
async function bookScan() { const A = AX(); return p(cb => A.book.scan((e, book) => cb(e, book))); }

async function book() {
  const A = AX();
  const b = await withTimeout(bookScan(), 30000, "book scan");
  const q = A.book.bestMakers(b, myId());
  // `scanned` = orders the engine READ+VERIFIED on-chain (Ed25519 + parse); `makers` = EXTERNAL makers after
  // excluding our own identity's orders (0 is correct on a node whose own maker published the whole book).
  const mine = A.boot.activeIdentity(vmCtx()).publicId();
  const external = Object.keys(b).filter(pk => !A.book.isMine(b[pk], mine)).length;
  return jclone({
    scanned: Object.keys(b).length, makers: external,
    bestBid: q.bestBid, bestAsk: q.bestAsk, bidCap: q.bidCap, askCap: q.askCap,
    // Pass null (not myId) so aggSide INCLUDES our own levels — the ladder must show them (tagged `mine`), exactly
    // like the donor's `aggSide(book, sell, null)`. bestMakers above still excludes own (you can't take yourself).
    bids: A.book.aggSide(b, true, null).slice(0, 12).map(r => ({ signer: r.maker.signerPk, p: r.level.p, cap: A.book.levelCap(r.maker, r.level, true), mine: A.book.isMine(r.maker, myId()) })),
    asks: A.book.aggSide(b, false, null).slice(0, 12).map(r => ({ signer: r.maker.signerPk, p: r.level.p, cap: A.book.levelCap(r.maker, r.level, false), mine: A.book.isMine(r.maker, myId()) })),
    currency: A.trading.active().key, label: A.trading.active().coinLabel, pricingParity: !!A.trading.active().pricingParity
  });
}

// Shared quote computation (donor onReview): single within the best level, else best-price-first sweep. Returns
// {err} or {model, meta}. meta carries the fields the swap card shows live (donor parity): best price, sweep
// depth, per-side available balance. NOTHING is stashed here — quote() stashes for execution, swapPreview() doesn't.
function computeQuote(A, SP, sell, amountStr, slipPct, b, bals, basic) {
  const q = A.book.bestMakers(b, myId());
  const budget = basic && !sell ? String(amountStr) : null;
  if (basic) {
    if (A.trading.active().key !== "mxusdt") return { err: "Open the MxUSD market to swap." };
    if (!/^\d{1,30}(?:\.\d{1,6})?$/.test(String(amountStr))) return { err: "Enter a positive amount with up to six decimal places." };
    if (budget && q.bestAsk > 0) amountStr = SP.computeMinima(budget, q.bestAsk);
  }
  const want = Number(amountStr);
  const ccy = A.trading.active().coinLabel;
  const depth = SP.sweepDepthMinima(b, sell, myId(), (Number(slipPct) || 0) / 100);
  const meta = { bestBid: q.bestBid, bestAsk: q.bestAsk, bestPrice: sell ? q.bestBid : q.bestAsk,
    bestCap: sell ? q.bidCap : q.askCap, depth: depth, avail: sell ? bals.minima : bals.usdt,
    availToken: sell ? ccy : "USDT", label: ccy };
  if (!(want > 0)) return { err: "Enter a valid " + ccy + " amount.", meta };
  const bestMaker = sell ? q.bidMaker : q.askMaker, bestPrice = meta.bestPrice, bestCap = meta.bestCap;
  if (!bestMaker || bestPrice <= 0) return { err: "No quote available right now.", meta };
  let model;
  if (sell) {
    if (want > Number(bals.minima) + 1e-9) return { err: "You only have " + bals.minima + " " + ccy + " to sell.", meta };
    const bmin = (bestMaker.pairs.USDT && bestMaker.pairs.USDT.min) || 0;   // a sub-min single SELL would lock then be declined on-chain →
    if (want <= bestCap + 1e-9 && !(bmin > 0 && want < bmin - 1e-6)) {      // route below-best-min to the sweep planner (skips best, fills deeper/lower-min, or reports below-min)
      const minima = SP.legMinima(want), usdt = SP.computeUsdt(minima, bestPrice);
      if (!minima || !usdt) return { err: "Enter a valid amount", meta };
      if (!A.order.meetsTakeMin(usdt)) return { err: takeMinMsg(A, usdt), meta };   // said before Start, in the engine's words (donor reviewSingle, 0.1.75)
      model = { mode: "single", sell: true, minima, usdt, price: bestPrice, maker: bestMaker.signerPk };
    } else {
      const plan = SP.buildSweepPlan(b, true, amountStr, 0, myId());
      if (!plan.legs.length) return { err: sweepEmptyMsg(A, plan), meta };
      model = { mode: "sweep", sell: true, plan };
    }
  } else {
    const slip = (Number(slipPct) || 0) / 100;
    let plan = SP.buildSweepPlan(b, false, amountStr, slip, myId());
    if (budget && plan.legs.length) {
      // The planner rounds each USDT lock up. Size the coin target down, then verify the actual sum of locks.
      const spent = () => plan.legs.reduce((sum, leg) => sum + A.dec.parseUnits(leg.usdt, 6), 0n);
      const limit = A.dec.parseUnits(budget, 6), excess = spent() - limit;
      if (excess > 0n) {
        const shave = A.dec.divFloor(A.dec.formatUnits(excess, 6), String(q.bestAsk), 6);
        const smaller = A.dec.sub(A.dec.sub(amountStr, shave), "0.000001");
        plan = SP.buildSweepPlan(b, false, smaller, slip, myId());
        if (spent() > limit) return { err: "The current quote exceeds your USDT amount.", meta };
      }
    }
    if (!plan.legs.length) return { err: sweepEmptyMsg(A, plan), meta };
    // FAIL CLOSED on an unreadable balance: a failed ERC20 read gives '—', and Number('—') is NaN — every
    // comparison against NaN is false, so a bare `>` would wave the spend through exactly when we cannot see
    // the balance. Same guard as the donor (atomix-mds app.js onReview).
    const haveUsdt = Number(bals.usdt);
    if (!isFinite(haveUsdt)) return { err: "Can’t read your USDT balance right now — hit Refresh on the Wallet tab, then try again.", meta };
    if (plan.totalUsdt > haveUsdt + 1e-9) return { err: "Need " + truncDp(plan.totalUsdt, 6) + " USDT or more for that — you have " + bals.usdt + " USDT.", meta };   // cut, never rounded (0.19.260, as released 0.18.211 / 0.18.218)
    model = { mode: "sweep", sell: false, plan };
  }
  return { model, meta };
}
/** Why a sweep plan has no part (donor app.js sweepEmptyMsg / takeMinMsg, 0.1.75: a part worth under $1 is never planned). */
function takeMinMsg(A, usdt) { return "The smallest swap is $" + A.order.TAKE_MIN_USD + "; this one is worth $" + A.order.usdWorth(usdt) + "."; }
function sweepEmptyMsg(A, plan) {
  if (plan.stopReason === "below-take-min") return takeMinMsg(A, plan.underTakeMin);
  return plan.stopReason === "below-min" ? "That's below the makers' minimum trade size." : "No liquidity available to fill that right now.";
}
function shapeQuote(model, ccy, sell, meta, quoteId) {
  return jclone({ quoteId: quoteId || null, mode: model.mode, sell,
    single: model.mode === "single" ? { minima: model.minima, usdt: model.usdt, price: model.price, maker: model.maker } : null,
    plan: model.plan ? { legs: model.plan.legs.map(l => ({ maker: l.maker.signerPk, price: l.price, minima: l.minima, usdt: l.usdt })),
      filledMinima: model.plan.filledMinima, totalUsdt: model.plan.totalUsdt, avgPrice: model.plan.avgPrice,
      worstPrice: model.plan.worstPrice, target: model.plan.target, partial: model.plan.partial,
      stopReason: model.plan.stopReason, slippagePct: model.plan.slippagePct } : null,
    label: ccy, meta });
}

/** Non-consuming preview for the swap card's live reciprocal + best-price + depth + available balance (donor
 *  shows all of these as you type). Returns {err, meta} OR {mode, single|plan, meta} — never a quoteId. */
async function swapPreview(sell, amountStr, slipPct, basic) {
  const A = AX(), SP = A.swapplan;
  const bals = await balances();
  const b = await withTimeout(bookScan(), 30000, "book scan");
  const r = computeQuote(A, SP, sell, amountStr, slipPct, b, bals, basic);
  if (r.err) return jclone({ err: r.err, meta: r.meta });
  return shapeQuote(r.model, A.trading.active().coinLabel, sell, r.meta, null);
}

async function quote(sell, amountStr, slipPct, basic) {
  const A = AX(), SP = A.swapplan;
  const bals = await balances();
  const b = await withTimeout(bookScan(), 30000, "book scan");
  const r = computeQuote(A, SP, sell, amountStr, slipPct, b, bals, basic);
  if (r.err) return jclone({ err: r.err, meta: r.meta });
  // FREEZE the quote (752264c rule): execution replays exactly this, against a fresh makerLive check.
  const qid = "q" + (++quoteSeq);
  lastQuotes[qid] = { model: r.model, book: b, at: Date.now(), currency: A.trading.active().key };
  const keys = Object.keys(lastQuotes); if (keys.length > 30) delete lastQuotes[keys[0]];
  return shapeQuote(r.model, A.trading.active().coinLabel, sell, r.meta, qid);
}

/**
 * The hooks engine.startLeg runs right before a lock (donor app.js makeHooks). makerLive is ASYNC since engine 0.1.76:
 * hooks.makerLive(cb(live)), answered from a book scanned NOW, at this chain tip, because a sweep part can start minutes
 * after its review and a maker that stopped re-publishing drops out of the book. A scan that fails, throws or does not
 * answer within MAKER_LIVE_MS proves nothing, so the part is not locked (false; the engine says the market was withdrawn).
 * The book is scanned once per part, and nothing is locked before the answer.
 */
const MAKER_LIVE_MS = 30000;
function legHooks(A, signerPk, sellMinima, me, leg) {
  return {
    makerLive: (cb) => {
      let answered = false;
      const once = (live, why) => { if (answered) return; answered = true; clearTimeout(t); cb(!!live, why || null); };
      const t = setTimeout(() => { log("maker check: the book scan did not answer within " + MAKER_LIVE_MS / 1000 + " s, so nothing is locked"); once(false); }, MAKER_LIVE_MS);
      try { A.book.scan((e, book) => once(...judgeLeg(A, !e && book, signerPk, sellMinima, leg))); } catch (e) { once(false); }
    },
    me, myPublicId: me.publicId(),   // the active identity, read once by the caller (a buy seals its take notice from it)
    onWithdrawn: () => emitter.emit("update"), onNote: (tag) => log("swap note: " + tag)
  };
}
/** [live, why] for one part from a book scanned now (donor app.js makeHooks, engine 0.1.89): the maker must be live AND its
 *  current effective level must still take this part (leg = {minima, usdt}) at its price and size; else nothing is locked
 *  and the part says why. */
function judgeLeg(A, book, signerPk, sellMinima, leg) {
  const cur = book ? book[signerPk] : null;
  if (!cur || !A.book.makerLive(cur, sellMinima)) return [false, null];
  const why = leg ? A.book.levelCovers(cur, sellMinima, leg.minima, leg.usdt) : null;
  return [!why, why ? "Not started, nothing was locked: " + why + "." : null];
}
function makerObj(book, signerPk) { return book[signerPk] || null; }

// The engine's own sweep drivers (engine 0.1.89, donor app.js startSweepSell/startSweepBuy): every part is an independent
// swap started at once, best price first. SELL parts lock disjoint pinned coins (one split into exact per-part coins first
// when the coins cannot fund every part); BUY parts each tell their maker first, from their own pinned MINIMA coin, and lock
// USDT only once that notice was accepted. Each status line names every part in the engine's own words. A sweep runs for
// minutes, so swapExecute returns once it has started and the lines reach the Swap tab through status().sweeps.
// The engine refuses each part by itself while halted (startSell/startBuy haltRefusal), and a held or replaced wallet's
// signing commands are refused by the shim (cmd), so a part started then does not lock.
const SWEEP_LINES_KEPT = 5;
let sweepLines = [], sweepSeq = 0;
function runSweep(A, legs, sell, me) {
  const id = ++sweepSeq, entry = { id, sell, of: legs.length, text: "", done: false, at: Date.now() };
  sweepLines = sweepLines.concat(entry).slice(-SWEEP_LINES_KEPT);
  const say = (text) => {
    entry.text = String(text); entry.at = Date.now();
    entry.done = /^(Sweep finished|Buy sweep finished)/.test(entry.text);
    log("sweep " + id + ": " + entry.text);
    emitter.emit("update");
  };
  (sell ? A.engine.sweepSell : A.engine.sweepBuy)(legs, (leg) => legHooks(A, leg.maker.signerPk, sell, me, leg), say);
  return entry;
}

async function swapExecute(quoteId) {
  const A = AX();
  const stash = lastQuotes[quoteId];
  if (!stash || Date.now() - stash.at > 120000) { if (stash) delete lastQuotes[quoteId]; throw new Error("That quote has expired — review the swap again."); }
  delete lastQuotes[quoteId];                       // single-use (consumed even on failure, donor pattern)
  if (stash.currency && stash.currency !== A.trading.active().key) throw new Error("That quote has expired — the market changed.");
  const m = stash.model, me = A.boot.activeIdentity(vmCtx());
  // NO timeout on a leg lock (donor has none): withTimeout only REJECTS — the engine's startLeg keeps going and
  // can still lock the coin / broadcast, so a "timed out" retry would DOUBLE-lock. Let the leg run to its real
  // callback; the engine's own record-before-broadcast + F1 make a slow leg safe.
  if (m.mode === "single") {
    const maker = makerObj(stash.book, m.maker);   // the FROZEN maker record (mpk/eth/cid from review time)
    if (!maker) throw new Error("maker vanished from the reviewed book");
    const hash = await p(cb => A.engine.startLeg(maker, "USDT", true, m.minima, m.usdt, legHooks(A, m.maker, true, me, { minima: m.minima, usdt: m.usdt }), cb));
    emitter.emit("update");
    return { ok: 1, of: 1, hashes: [hash] };
  }
  // the reviewed plan's legs, with their frozen maker records, in the planner's best-price order (never re-ordered)
  const entry = runSweep(A, m.plan.legs, !!m.sell, me);
  return { sweep: true, id: entry.id, of: entry.of, status: entry.text };
}

// ---- swaps / inspect (donor refreshSwaps + onSwapDetail) ----
async function swaps() {
  const A = AX();
  const all = await p(cb => A.swapdb.allSwaps(cb));
  // Donor 0.1.27: scope the list to the ACTIVE market, but never hide a swap in the OTHER currency that is
  // still actionable (non-terminal AND inside its timelock). Settlement is currency-agnostic, so a claimable
  // or refundable leg must stay visible; a long-dead row belongs in its own currency's history.
  const act = A.trading.active(), now = Date.now(), tip = Number(lastTip) || 0;
  const shown = all.filter(s => A.trading.visibleIn(s, act, tip, now));
  // The Activity list needs more than amounts+status to be usable: WHEN it happened, WHICH SIDE I was, WHO
  // with, and WHAT STATE it is actually in. `created` and `counterparty` were simply never projected, so the
  // renderer could not show them however it tried. `detail` is the engine's own plain-language line — the
  // same text the MiniDapp shows — so "waiting" is never ambiguous. statusDetail reads the lowercase field
  // names, which is exactly this projection's shape, so it is fed the row rather than a second mapping.
  // The newest *_FAILED event's reason rides on the row (`lastFail`) so statusDetail can say "Claim FAILING — …"
  // instead of "claiming now" while attempts are being refused. Engine 0.1.31 writes one such event per distinct
  // reason; before it, a claim could fail ~45 times over two hours with the row still reading "claiming".
  return projectSwaps(A, shown, tip);
}
/** All markets for Basic Home and Activity. Reading the store does not scan chat, change markets or settle a deal. */
function basicUsed() {
  if (!sqlShim) {
    try { fs.statSync(path.join(dir(), "atomix.sqlite")); }
    catch (e) { return e.code !== "ENOENT"; }
    return initError ? true : null;   // Known to exist and still opening. Retry after the engine starts.
  }
  const r = sqlShim.sql("SELECT hash FROM swaps LIMIT 1");
  if (!r || !r.status) return !/no such table/i.test(String(r && r.error));
  return !Array.isArray(r.rows) || r.rows.length > 0;
}
async function basicActivity(hidden) {
  const A = AX(), skip = new Set(Array.isArray(hidden) ? hidden : []);
  // The UI shows every live card and only twelve earlier ones. Page through hidden terminal swaps
  // using fixed-size batches so even years of history never produce years of per-swap event queries.
  function ids(sql, column) {
    const result = sqlShim.sql(sql);
    if (!result || !result.status) throw new Error("Trading activity could not be read.");
    return result.rows.map(r => r[column] || r[column.toLowerCase()]);
  }
  const live = "status NOT IN ('ERROR','COMPLETE','REFUNDED')";
  const swapQuery = "SELECT hash FROM swaps WHERE role='INITIATOR' AND ";
  const selected = ids(swapQuery + live, "HASH").filter(h => !skip.has(h));
  let ended = 0;
  for (let offset=0; ended<12; offset+=32) {
    const page = ids(swapQuery + "NOT (" + live + ") ORDER BY created DESC LIMIT 32 OFFSET " + offset, "HASH");
    for (const h of page) if (!skip.has(h) && ended<12) { selected.push(h); ended++; }
    if (page.length<32) break;
  }
  const swaps = [], now = Math.floor(Date.now()/1000), tip = Number(lastTip)||0;
  for (const h of selected) {
    const s = await p(cb => A.swapdb.getSwap(h,cb));
    if (!s) continue;
    const events = ["COMPLETE","REFUNDED"].includes(s.status) ? [] : await p(cb=>A.swapdb.getEvents(h,cb));
    swaps.push(projectRow(A,s,events,now,tip));
  }
  const dealsQuery = "SELECT ref FROM otc_deals WHERE side IN ('SELL','BUY') AND ";
  const closed = "status IN ('REJECTED','EXPIRED','COMPLETE')";
  const refs = ids(dealsQuery + "NOT (" + closed + ")", "REF").concat(ids(dealsQuery + closed + " ORDER BY updated DESC LIMIT 12", "REF"));
  const deals = [];
  for (const ref of refs) { const d = await p(cb=>A.otc.getDeal(ref,cb)); if (d) deals.push(d); }
  return jclone({ swaps, deals });
}
async function projectSwaps(A, shown, tip) {
  const rows = [], nowSecs = Math.floor(Date.now() / 1000);
  for (const s of shown) rows.push(projectRow(A, s, await p(cb => A.swapdb.getEvents(s.hash, cb)).catch(() => []), nowSecs, tip));
  return jclone(rows);
}
/**
 * 0.20.06 (engine 0.1.83+): takers' locks addressed to this maker that it did NOT answer, in the engine's own words (the newest
 * BUY_DECLINED reason): such a lock has events but no swap row (one that later fits is answered, gets its row, and leaves this
 * list). Newest first, from the last day, at most DECLINES_SHOWN. refundMs = when the taker's lock refunds to them by itself:
 * from its timelock block when the market collector saw its coin (about: 50 s a block), else (latest: true) at the latest 2 h
 * (both first legs run 2 h, htlc.js TIMELOCK_BLOCKS / TIMELOCK_SECS) after it was first declined. Hashes whole.
 */
const DECLINES_SHOWN = 10, DECLINES_DAY_MS = 86400000, TAKER_LOCK_MS = 7200 * 1000, MINIMA_BLOCK_MS = 50000;
/** 0.20.07: the engine's reasons for a lock it is still trying to answer (responder.js: "Not answered yet: …", "… it retries.") */
const DECLINE_RETRYING = /^Not answered yet|retries/;
async function declines() {
  const A = AX(), norm = A.swapdb.norm, now = Date.now(), tip = Number(lastTip) || 0;
  const evs = await new Promise((res, rej) => A.mds.sql("SELECT `hash`,`txnhash`,`eventdate` FROM `events` WHERE `event`='BUY_DECLINED' AND `eventdate`>" + (now - DECLINES_DAY_MS)
    + " ORDER BY `eventdate` DESC", r => (r && r.status ? res(r.rows || []) : rej(new Error("the swap records could not be read: " + ((r && r.error) || "no answer"))))));
  const rowed = new Set((await p(cb => A.swapdb.allSwaps(cb))).map(s => norm(s.hash))), by = new Map();
  for (const e of evs) {   // newest first: the first seen is the newest reason; the last seen is when it was first declined
    const h = norm(e.HASH); if (rowed.has(h)) continue;
    const d = by.get(h); if (d) d.firstAt = Number(e.EVENTDATE); else if (by.size < DECLINES_SHOWN) by.set(h, { hash: "0x" + h, reason: String(e.TXNHASH || ""), firstAt: Number(e.EVENTDATE) });
  }
  const out = [];
  for (const d of by.values()) {
    const t = await p(cb => A.swapdb.tradeByHash(d.hash, cb)).catch(() => null);
    if (t && t.timelock > 0 && tip > 0) { d.refundMs = now + (t.timelock - tip) * MINIMA_BLOCK_MS; d.latest = false; }
    else { d.refundMs = d.firstAt + TAKER_LOCK_MS; d.latest = true; }
    d.retrying = DECLINE_RETRYING.test(d.reason);   // still being retried: headed "Not answered yet", no refund headline
    out.push(d);
  }
  return jclone(out);
}
/** One Activity row. `vis` (engine 0.1.39, settle.visibility) is the swap-status block for a swap I started —
 *  steps done, the maker's respond-by deadline, its latest sealed notice, the timeout, the refund tx IN FULL —
 *  plus what the renderer needs to draw the "Refund now" button: `cur` (now, in the deadline's own unit: chain
 *  tip for a Minima-first lock, unix secs for an ETH-first one) and `refundOpen` (the contract / node accepts
 *  the refund only once cur > refundAt). null for a maker row. */
function projectRow(A, s, events, nowSecs, tip) {
  const row = { hash: s.hash, role: s.role, direction: s.direction, selltoken: s.sellToken,
    sellamount: s.sellAmount, buytoken: s.buyToken, buyamount: s.buyAmount, status: s.status,
    created: s.created, updated: s.updated, counterparty: s.counterparty, contractId: s.contractId,
    timelock: s.myTimelock, legIsMinima: !!s.myLegIsMinima };   // 0.18.132: my own lock's deadline (a block for a Minima lock, unix seconds for an Ethereum one), for the halt card and the node-stopped notice
  // 0.18.133: a swap in ERROR is not finished while its timelock window is open (a lock may still be refundable):
  // the engine's own rule, as in activeWorkFrom. Unreadable: not assumed finished.
  try { row.inWindow = !!A.trading.withinWindow(s, tip, nowSecs * 1000); } catch (e) { row.inWindow = true; }
  row.lastFail = lastFailureNote(events);
  // engine 0.1.78: a lock that never existed is closed (ETH_NEVER_LOCKED, then ERROR). statusDetail says so with the
  // evidence's words; the row carries no deadline and no Refund now (donor ui.js visLines), and it is finished: nothing
  // was locked, so nothing waits for its window (inWindow false).
  row.neverLocked = s.status === "ERROR" ? A.inspect.neverLockedNote(events) : null;
  if (row.neverLocked != null) row.inWindow = false;
  row.detail = A.inspect.statusDetail(row);
  const vis = row.neverLocked != null ? null : A.settle.visibility(s, events);
  if (vis) {
    vis.cur = vis.blocks ? (Number(tip) || 0) : nowSecs;
    vis.refundOpen = vis.cur > vis.refundAt;
    vis.canRefund = s.status === "STARTED" || s.status === "ERROR";
  }
  row.vis = vis;
  return row;
}
/** "Refund now" (engine settle.refundNow): answers exactly when the refund opens, or clears the retry window and
 *  runs a settlement pass now (the service's own overlap-guarded poll). Resolves { msg, opened }. */
async function refundNow(hash) {
  const h = String(hash || "");
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(h)) throw new Error("not a swap hash: " + h);
  const A = AX();
  const r = await withTimeout(new Promise(res => A.settle.refundNow(h, (msg, opened) => res({ msg: String(msg), opened: !!opened }))), 30000, "refund check");
  emitter.emit("update");
  return r;
}
/** getEvents rows arrive newest-first; the reason of the newest *_FAILED or SWAP_LOST event, or "" when the newest
 *  settlement event is a success (a later SUBMITTED/COLLECT/EXPIRED supersedes an earlier failure). */
function lastFailureNote(events) {
  for (const e of events || []) {
    const ev = String(e.event || "");
    if (/_FAILED$|^SWAP_LOST$/.test(ev)) return String(e.note || "");
    if (/_SUBMITTED$|^CPTXN_COLLECT$|^CPTXN_EXPIRED$/.test(ev)) return "";
  }
  return "";
}
// Full per-swap history for CSV export — every swap column PLUS the on-chain leg tx ids joined from the events log.
// getEvents rows are {event, token, amount, note(=txnhash), date}: the Minima leg logs token 'minima' (note=txpowid),
// the ETH leg logs token 'ETH:<addr>' (note=eth tx hash). settle.js also logs ETH collect/expire with a NON-hash note
// ("confirmed on-chain") — so keep only real 0x… ids. role stays raw (INITIATOR/RESPONDER); the renderer labels it.
async function exportSwaps() {
  const A = AX();
  const all = await p(cb => A.swapdb.allSwaps(cb));
  const isTx = (v) => /^0x[0-9a-fA-F]{16,}$/.test(String(v == null ? "" : v));
  const out = [];
  for (const s of all) {
    const events = await p(cb => A.swapdb.getEvents(s.hash, cb)).catch(() => []);
    const pick = (pred) => { const seen = []; for (const e of (events || [])) { if (e && pred(e) && isTx(e.note) && seen.indexOf(e.note) < 0) seen.push(e.note); } return seen.join(";"); };
    out.push({ hash: s.hash, role: s.role, direction: s.direction, sellToken: s.sellToken, sellAmount: s.sellAmount,
      buyToken: s.buyToken, buyAmount: s.buyAmount, counterparty: s.counterparty, status: s.status, contractId: s.contractId,
      created: s.created, updated: s.updated,
      minimaTx: pick(e => String(e.token) === "minima"),
      ethTx: pick(e => String(e.token || "").slice(0, 3) === "ETH") });
  }
  return jclone(out);
}
async function inspect(hash) {
  const A = AX(), DB = A.swapdb, H = A.htlc, EO = A.ethops;
  const s = await p(cb => DB.getSwap(hash, cb));
  if (!s) return ["No record of this swap."];
  const block = await p(cb => H.currentBlock(cb)).catch(() => -1);
  let minimaError = null;
  const coins = await p(cb => H.scanByHashDeep(hash, 2, 1024, cb)).catch(e => { minimaError = e.message; return []; });
  let myMin = null, cpMin = null;
  const myPk = vmCtx().htlc.publickey;
  for (const c of coins || []) {
    if (!c || H.normKey(H.stateAt(c, 5) || "") !== H.normKey(hash)) continue;
    if (H.normKey(H.stateAt(c, 0) || "") === H.normKey(myPk)) myMin = c;
    if (H.normKey(H.stateAt(c, 4) || "") === H.normKey(myPk)) cpMin = c;
  }
  const secret = await p(cb => DB.getSecret(hash, cb)).catch(() => null);
  const events = await p(cb => DB.getEvents(hash, cb)).catch(() => []);
  // Whether the lock coin was recorded decides what the report can honestly promise about a lock that has
  // aged out of the scan window: refundable from the record, or needing manual recovery. Omit it and the
  // report silently takes the wrong branch and tells the user to go and recover a coin the engine will
  // actually refund by itself. (native 0.1.68)
  const recorded = await p(cb => DB.rememberedLockCoin(hash, cb)).catch(() => null);
  const ops = A.ethops.make(ctx.RPC, vmCtx().eth.privKey, vmCtx().eth.address);
  const facts = { swap: s, block, minimaError, secretKnown: !!secret, myMin, cpMin, gc: null, gcAmountHuman: "",
    myEthStillLocked: null, recordedLockCoin: !!recorded, events: events || [] };
  if (s.myLegIsMinima) {
    const gc = await p(cb => ops.getContract(EO.contractId(hash), cb)).catch(e => { facts.ethError = e.message; return null; });
    if (gc) { facts.gc = gc; facts.gcAmountHuman = A.dec.formatUnits(gc.amount, String(gc.tokenContract).toLowerCase() === EO.NET.usdt.toLowerCase() ? EO.NET.usdtDecimals : 18); }
  } else {
    facts.myEthStillLocked = await p(cb => ops.canCollect(s.contractId, cb)).catch(() => null);
  }
  return jclone(A.inspect.buildReport(facts));
}

// ---- market history / wallet / coins ----
async function marketHistory() {
  const A = AX();
  // Donor 0.1.28: market prints are TOKEN-SCOPED. Both reads now take the market's tokenid — without it the
  // chart mixed mxUSD's parity ~1.00 prints with MINIMA's ~0.004 in one series. Passing the callback in the
  // tokenid slot (the old 2-arg form) would silently never fire it, so this must move with the engine copy.
  const tok = A.trading.active().tokenId;
  const chart = await p(cb => A.swapdb.executedTrades(200, tok, cb)).catch(() => []);
  const recent = await p(cb => A.swapdb.recentTrades(50, tok, cb)).catch(() => []);
  return jclone({ chart, recent });
}
async function wallet(withSwapFees) {
  const A = AX();
  const b = await balances();
  if (withSwapFees) {
    // The same price and per-part gas limits that engine.startLeg uses immediately before a lock.
    const gp = await p(cb => ctx.RPC.gasPrice(cb)).catch(() => null);
    const bf = await p(cb => ctx.RPC.baseFeePerGasOrZero(cb)).catch(() => 0n);
    const price = gp != null && gp > 0n ? A.ethtx.priced(gp, bf) : null;
    if (price != null && price <= A.ethtx.MAX_GAS_PRICE_WEI) {
      b.buyFeeWei = String(price * A.engine.startGasLimit(true));
      b.sellFeeWei = String(price * A.engine.startGasLimit(false));
    }
  }
  return jclone({ addr: vmCtx().eth.address, bals: b,
    currency: A.trading.active().key, label: A.trading.active().coinLabel });
}
function exportKey() { AX(); return vmCtx().eth.privKey; }   // renderer shows the 2-step native warning flow
async function coins() {
  const A = AX();
  const result = await p(cb => A.htlc.myRelevantCoins(A.trading.active().tokenId, cb));
  const rows = result.map(c => ({ amount: A.htlc.coinAmount(c), coinid: c.coinid || "" }));
  rows.sort((a, b2) => Number(b2.amount) - Number(a.amount));
  return jclone(rows.slice(0, 50));
}

// ---- wallet send (donor onSendMax/onSendReview/doSend — raw balances, gas reserve, review-then-broadcast) ----
// The AtomiX tab's Send (0.18.323): the ETH Wallet tab's guarded path, not a second one. It sent at the RPC's raw gas price (no
// ceiling: a hostile RPC set the fee), with no EIP-55 check, no one-send-at-a-time guard and no "may have gone through" on a cut
// broadcast. "eth" stays; "usdt" is the USDT contract. The Medium tier, as the confirm dialog shows.
const AX_SEND_USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const axSendAsset = (asset) => asset === "usdt" ? AX_SEND_USDT : "eth";
async function sendMax(asset) { return ethSendMax(axSendAsset(asset)); }
async function sendReview(asset, to, amt) {
  const r = await ethSendReview(axSendAsset(asset), to, amt);
  if (!r || r.err) return { err: (r && r.err) || "Could not check this send — try again" };
  return { fee: r.fees.med.fee, gwei: r.fees.med.gwei, capped: r.capped };
}
async function sendExecute(asset, to, amt, confirmRepeat) { return ethSendExecute(axSendAsset(asset), to, amt, "med", confirmRepeat); }

// ---- maker (donor onSaveOrder/onPublish/onWithdraw; the vm service keep-alives whatever is saved) ----
async function makerAvail(strict, needs) { return require("./makeravail").makerAvailFrom(await balances(), !!strict, needs); }
async function makerCfg() {
  const A = AX();
  await p(cb => A.maker.loadConfig(() => cb(null)));
  // userOff (0.20.06, engine 0.1.86): withdrawn with the user's own button; nothing re-publishes it until their Publish / Save
  return Object.assign(jclone(A.maker._state()), { userOff: await makerUserOff(A) });
}
/** The engine's "withdrawn by you" key of the active market (engine 0.1.86 maker_off_<ccy>: '1' after the user's Withdraw). */
function makerUserOff(A) { return new Promise(res => A.mds.kvGet("maker_off_" + A.trading.active().key, "", v => res(v === "1"))); }
/** Preview the ladder a maker config WOULD publish — runs the engine's real applyPeg on a scratch order at the
 *  live mid, so the preview is byte-identical to what publish() posts. Returns { ok, mid, source, result, wide,
 *  bids:[{p,a}], asks:[{p,a}] }. Manual mode just echoes the entered levels (best-first). No state is persisted. */
async function makerPreview(cfg, manual) {
  const A = AX();
  const SYM = A.order.SYM || "USDT";
  cfg = cfg || {};
  if (cfg.pegEnable) {
    await p(cb => A.maker.refreshPeg(() => cb(null)));                 // fresh mid for the active currency
    const o = A.order.make();
    o.pairs[SYM] = A.order.pair(true, 0, 0, Number(cfg.min) || 0);     // enabled pair applyPeg will fill
    const size0 = Number(cfg.size) || 0;
    const pc = jvm({ enable: true, step: Number(cfg.step) || 0, size: size0,
      askSize: cfg.askSize != null ? (Number(cfg.askSize) || 0) : size0, bidSize: cfg.bidSize != null ? (Number(cfg.bidSize) || 0) : size0,
      bias: Number(cfg.bias) || 0, reprice: Number(cfg.reprice) || 1, levels: Number(cfg.levels) || 1, min: Number(cfg.min) || 0 });
    const r = A.peg.applyPeg(o, pc);
    const pair = o.pairs[SYM] || { bids: [], asks: [] };
    const st = A.peg.state ? A.peg.state() : {};
    return jclone({ ok: true, result: r.result, mid: r.mid || st.price || 0, wide: !!r.wide,
      source: A.peg.source ? A.peg.source() : "", fresh: !!st.fresh,
      bids: (pair.bids || []).map(l => ({ p: l.p, a: l.a })), asks: (pair.asks || []).map(l => ({ p: l.p, a: l.a })) });
  }
  const m = manual || { bids: [], asks: [] };
  const lv = arr => (arr || []).map(l => ({ p: Number(l.p), a: Number(l.a) })).filter(l => l.p > 0 && l.a > 0);
  return jclone({ ok: true, result: "MANUAL", mid: 0, source: "manual", bids: lv(m.bids), asks: lv(m.asks) });
}
// Publish and Save are the user's own buttons (engine 0.1.86 HOST CONTRACT: publish(avail, cb, user = true)): they clear the
// "withdrawn by you" key a Withdraw set. The engine's keep-alive (service.js) never passes it, so it never re-publishes a market
// the user withdrew; since engine 0.1.88 a publish WITHOUT it is refused while that key is set.
async function makerSave(cfg, manual) {
  const A = AX();
  // the balances are read BEFORE the config is stored: a Save refused for an unread balance leaves the saved order as it was (0.19.431)
  const info = await require("./makeravail").saveThenPublish({ read: balances,
    save: async () => { await p(cb => A.maker.saveConfig(jvm(cfg), jvm(manual), () => cb(null))); await p(cb => A.maker.refreshPeg(() => cb(null))); },
    publish: async (avail) => await makerStep(() => engineCall(cb => A.maker.publish(jvm(avail), cb, true)), "publish") }, cfg, manual);
  emitter.emit("update");
  return publishNote(A, info);
}
async function makerPublish() {
  const A = AX();
  await p(cb => A.maker.refreshPeg(() => cb(null)));
  const saved = jclone(A.maker._state()) || {};   // only the side the saved ladder uses must be readable
  const avail = await makerAvail(true, require("./makeravail").ladderNeeds(saved.cfg, saved.manual));
  const info = await makerStep(() => engineCall(cb => A.maker.publish(jvm(avail), cb, true)), "publish");
  emitter.emit("update");
  return publishNote(A, info);
}
/** p() for an engine call whose error is said to the user: the vm's Error is not this realm's, and p() rebuilt it as
 *  "Error: <message>". The engine's own sentence is kept as it is. */
function engineCall(fn) { return new Promise((res, rej) => { try { fn((e, v) => (e ? rej(new Error(String((e && e.message) || e))) : res(v))); } catch (x) { rej(x); } }); }
/** What a publish left out (engine 0.1.75: a level worth under $5 is not published; every level under it = not live), in the
 *  engine's own words (maker.floorNote, donor app.js publishStatus). live:false = nothing was published. */
function publishNote(A, info) {
  if (info && info.live === false) return { ok: true, live: false, note: String(A.maker.floorNote(info.dropped, false)) };
  return { ok: true, live: true, note: info ? String(A.maker.floorNote(info.dropped, true) || "") : "" };
}
/** The user's Withdraw (the button, or Save with Enabled off), and nothing else: user = true (engine 0.1.86 HOST CONTRACT). The
 *  engine records "withdrawn by you" BEFORE it sends, so a withdraw whose send fails or times out still stops the keep-alive
 *  from re-publishing it and the responder from answering it, and the keep-alive sends the withdraw again (0.1.88). A key that
 *  could not be recorded is said in the engine's words ("could not record the withdraw; the market may come back: try again"). */
async function makerWithdraw() {
  const A = AX();
  const avail = await makerAvail();
  try { await makerStep(() => engineCall(cb => A.maker.tombstone(jvm(avail), e => cb(e), null, true)), "withdraw"); }
  catch (e) {
    if (!/^could not record the withdraw/.test(e.message)) e.message = e.message.replace(/[.\s]+$/, "") + ". Your market stays off: AtomiX answers no take from it, does not publish it again, and sends the withdraw again by itself.";
    throw e;
  } finally { emitter.emit("update"); }
  return { ok: true };
}
// cross-realm safety: hand the vm engine COPIES built in its own realm (so it never sees a foreign object).
function jvm(obj) { return toVm(obj); }

// ---- currency switch (donor switchCurrency: tombstone under the OLD identity, flip the kv, then apply the
// switch IMMEDIATELY via the service's own reloadShared — see the comment inside for why not the poll nudge) ----
async function switchCurrency(key, idleOnly) {
  const A = AX();
  if (key !== "minima" && key !== "mxusdt") throw new Error("bad currency");
  if (A.trading.active().key === key) return { ok: true };
  if (idleOnly) {
    // Basic opens another book only on demand. An idle wallet has nothing to withdraw or post.
    const from = A.trading.active().key;
    const [mc, book, deals] = await Promise.all([makerCfg(), withTimeout(bookScan(), 30000, "book scan"), p(cb => A.otc.allDeals(cb))]);
    const mine = myId(), cfg = mc.cfg || {}, manual = mc.manual || {};
    const live = (o) => { const pair = o && o.pairs && o.pairs.USDT; return pair && pair.en && (pair.buy > 0 || pair.sell > 0 || pair.bids.length || pair.asks.length); };
    const configured = !mc.userOff && (cfg.pegEnable || (manual.bids || []).length || (manual.asks || []).length);
    const onBook = Object.values(book).some(o => A.book.isMine(o, mine) && live(o));
    const openDeal = deals.some(d => (!d.currency || d.currency === from) && !["COMPLETE", "EXPIRED", "REJECTED"].includes(d.status));
    if (A.trading.active().key !== from || haltedNow() || makerOp || configured || onBook || live(A.maker.currentOrder()) ||
        (A.otc.myOffer() || {}).enable || openDeal || sweepLines.some(s => !s.done))
      throw new Error("A market or private deal is active. Finish it or switch markets in Advanced.");
  } else {
    const avail = await makerAvail();
    await makerStep(() => p(cb => A.maker.onCurrencySwitch(jvm(avail), cb)), "switch");
  }
  // OTC quiesces WITH the order side (native 0.1.16 / atomix-mds 0.1.16): the OTC board sentinel is
  // per-currency, so an offer armed by otcGoLive would re-advertise the LEAVING currency's sizes on the
  // ARRIVING currency's board. Disarm only — the old board's coin ages out, as it does in both peers.
  A.otc.setMyOffer(false, 0, 0);
  // Propagate a failed MERGE: mdsw.js names trading_currency as the one write that must not fail silently,
  // and `() => cb(null)` was reporting success unconditionally — leaving the maker tombstoned under the old
  // currency with the row unchanged and {ok:true} returned.
  await p(cb => A.mds.kvSet("trading_currency", key, e => cb(e)));
  // Apply NOW. This used to fire MDS_TIMER_60SECONDS and hope: service.js's poll() returns early when a pass
  // is already in flight, and we have just spent up to 60s tombstoning, so a pass usually IS in flight — the
  // nudge was swallowed and the engine kept the old currency for up to a minute, while the renderer's stale
  // cache made the next click a server-side no-op. reloadShared is the donor's own function (a vm global,
  // same access class as the ctx.RPC.setUrl we already use): it re-reads the kv row, swaps the trading
  // context, resets the maker and reconfigures every engine. Idempotent — the next poll compares equal and
  // no-ops. Deliberately NOT ctx.POLLING = false: that would defeat the fund-safety watchdog and allow two
  // concurrent settlement passes. A pass already in flight continues under the new config, as it did on the
  // old 60s path; maker.resetForReload() has cleared ORDER, so a mid-flight keepAlive republishes nothing.
  await p(cb => ctx.reloadShared(() => cb(null)));
  emitter.emit("update");
  return { ok: true };
}

// ---- OTC (donor refreshOtc + onOtc*) ----
async function otc() {
  const A = AX();
  const board = await p(cb => A.otc.scanBoard(cb)).catch(() => []);
  await p(cb => A.otc.scanChat(() => cb(null))).catch(() => {});
  const deals = await p(cb => A.otc.allDeals(cb)).catch(() => []);
  return jclone({
    board: (board || []).map(o => ({ cid: o.commsPublicId, mpk: o.minimaPublicKey, eth: o.ethAddress, sell: o.sellSize, buy: o.buySize, ts: o.ts })),
    // drop deals with a malformed side (defense-in-depth vs a hostile peer's PROPOSE — the renderer also esc()s):
    deals: (deals || []).filter(d => d.status !== "EXPIRED" && d.status !== "REJECTED" && d.status !== "COMPLETE" && (d.side === "SELL" || d.side === "BUY")),
    myOffer: A.otc.myOffer()
  });
}
async function otcGoLive(sellSize, buySize) {
  const A = AX();
  A.otc.setMyOffer(true, Number(sellSize) || 0, Number(buySize) || 0);
  await p(cb => A.otc.publishOffer(e => cb(e)));
  emitter.emit("update"); return { ok: true };
}
async function otcWithdraw() {
  const A = AX();
  A.otc.setMyOffer(false, 0, 0);
  // 0.18.133: while halted the engine posts nothing (lib/otc.js publishOffer returns at once) and answers as if it
  // had: the screen is told, so it does not say the board entry was withdrawn. The offer is disarmed here either way.
  const posted = !haltedNow();
  await p(cb => A.otc.publishOffer(e => cb(posted ? e : null)));   // halted: the engine posts nothing and says "Not published." (0.1.82), as the screen is told
  emitter.emit("update"); return { ok: true, posted };
}
async function otcPropose(lp, side, amount, price) {
  const A = AX();
  side = String(side || "").trim().toUpperCase();
  if (side !== "SELL" && side !== "BUY") throw new Error("Deal side must be SELL or BUY.");   // never lock the wrong asset
  const lpVm = jvm({ commsPublicId: lp.cid, minimaPublicKey: lp.mpk, ethAddress: lp.eth });
  await p(cb => A.otc.propose(lpVm, side, String(amount), String(price), e => cb(e)));
  emitter.emit("update"); return { ok: true };
}
async function otcDealAction(ref, action, amount, price, side) {
  const A = AX();
  const d = await p(cb => A.otc.getDeal(ref, cb));
  if (!d) throw new Error("deal not found");
  if ((action === "accept" || action === "counter") && haltedNow()) throw new Error(HALTED);   // a reject is never gated
  // 0.19.234: an accept carries the terms the user confirmed on the screen; the deal must still say exactly that (a counter
  // that arrived after the screen was drawn changed the amount or the price under the button)
  if (action === "accept") {
    const num = /^[0-9]{1,30}(\.[0-9]{1,30})?$/;
    const norm = (x) => { const [i, f = ""] = String(x).split("."); const ff = f.replace(/0+$/, ""); return i.replace(/^0+(?=\d)/, "") + (ff ? "." + ff : ""); };   // exact, as decimal text
    const same = (a, b) => num.test(String(a)) && num.test(String(b)) && norm(a) === norm(b);
    if (d.side !== side || !same(d.amount, amount) || !same(d.price, price))
      throw new Error("The deal is no longer what was confirmed (it now says " + d.side + " " + d.amount + " at " + d.price + "). Nothing was accepted: look at it again.");
  }
  if (action === "accept") await p(cb => A.otc.accept(d, e => cb(e)));
  else if (action === "reject") await p(cb => A.otc.reject(d, e => cb(e)));
  else if (action === "counter") await p(cb => A.otc.counter(d, String(amount), String(price), e => cb(e)));
  else throw new Error("bad action");
  emitter.emit("update"); return { ok: true };
}

// ============================ ETH Wallet (standalone tab) — full-parity glue over the same engine ============
// The "ETH Wallet" top-level tab is a full ERC20 wallet on the SAME seed-derived ethbridge address AtomiX uses.
// EVERYTHING here CALLS the byte-identical engine primitives (AX.ethops / AX.wallet / AX.ethtx / AX.abi / AX.dec)
// — no engine file is edited (parity gate). New surface vs the AtomiX wallet sub-tab: an arbitrary ERC20 token
// list, generic per-token balances + sends, Low/Med/High fee tiers, and an SSRF-guarded custom RPC.

// --- token list (persisted; native TokenStore seed set) ---
const ETH_TOKENS_FILE = () => path.join(dir(), "ethtokens.json");
const ETH_SEED_TOKENS = [
  { symbol: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6 },
  { symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6 },
  { symbol: "DAI",  address: "0x6b175474e89094c44da98b954eedeac495271d0f", decimals: 18 },
  { symbol: "WETH", address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", decimals: 18 }
];
const isEthAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a == null ? "" : a).trim());
const lc = (a) => String(a || "").toLowerCase();
// One decimals validator shared by ADD (ethTokenMeta) and LOAD (ethTokensLoad) so they can never drift. An
// out-of-range value (e.g. a tampered ethtokens.json with decimals:1e40) would make formatUnits loop quadratically
// → main-process hang/OOM, so it must be rejected on BOTH paths, not just at add-time.
const ethValidDecimals = (n) => Number.isInteger(n) && n >= 0 && n <= 36;
/** EIP-55 checksum verify (reuses the engine keccak). Accepts all-lower / all-upper (no checksum present); for a
 *  MIXED-case address the casing must match the checksum, else it's a typo → refuse (a wrong address = unrecoverable
 *  funds). Mirrors how mainstream wallets guard address entry. Requires a booted engine (A = AX()). */
function ethAddrChecksumOk(A, addr) {
  const raw = String(addr == null ? "" : addr).trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{40}$/.test(raw)) return false;
  if (raw === raw.toLowerCase() || raw === raw.toUpperCase()) return true;   // no mixed case → nothing to check
  let hash; try { hash = A.hex.to(A.eth.keccakBytes(A.hex.utf8(raw.toLowerCase()))); } catch (e) { return true; }
  for (let i = 0; i < 40; i++) {
    const c = raw[i];
    if (c >= "0" && c <= "9") continue;
    if ((parseInt(hash[i], 16) >= 8) !== (c === c.toUpperCase())) return false;
  }
  return true;
}
let ethTokenList = null;
function ethTokensLoad() {
  if (ethTokenList) return ethTokenList;
  try {
    const raw = fs.readFileSync(ETH_TOKENS_FILE(), "utf8");
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length) {
      ethTokenList = arr.filter(t => t && isEthAddr(t.address) && ethValidDecimals(t.decimals))
        .map(t => ({ symbol: ethCleanSymbol(t.symbol, t.address), address: lc(t.address), decimals: t.decimals }));
      if (ethTokenList.length) return ethTokenList;
    }
  } catch (e) {}
  ethTokenList = ETH_SEED_TOKENS.map(t => ({ ...t, address: lc(t.address) }));
  ethTokensSave();
  return ethTokenList;
}
// a whole new file or the old one, never half of one (0.19.260, as released 0.18.211)
function writeAtomic(file, text) { const tmp = file + ".tmp"; fs.writeFileSync(tmp, text, "utf8"); fs.renameSync(tmp, file); }
function ethTokensSave() { try { writeAtomic(ETH_TOKENS_FILE(), JSON.stringify(ethTokenList || [])); } catch (e) { log("ethtokens save failed: " + (e && e.message)); } }
/** A figure cut to dp decimals, never rounded, an exponent form written out exactly (as released 0.18.211 / 0.18.218). */
function truncDp(x, dp) {
  let t = String(x), neg = "";
  if (t[0] === "-") { neg = "-"; t = t.slice(1); }
  const m = /^(\d+)(?:\.(\d*))?e([+-]?\d+)$/i.exec(t);
  if (m) { const digits = m[1] + (m[2] || ""), point = m[1].length + Number(m[3]);
    t = point <= 0 ? "0." + "0".repeat(-point) + digits : point >= digits.length ? digits + "0".repeat(point - digits.length) : digits.slice(0, point) + "." + digits.slice(point); }
  const [i, f = ""] = t.split(".");
  return neg + (dp > 0 ? (i.replace(/^0+(?=\d)/, "") || "0") + "." + (f + "0".repeat(dp)).slice(0, dp) : i);
}
/** sanitise a contract-supplied symbol(): printable, trimmed, capped — it is attacker-controlled (any contract). */
function ethCleanSymbol(sym, addr) {
  // printable-only, and ALSO strip HTML-dangerous chars server-side (defense-in-depth: the renderer esc()s every
  // sink, but stripping < > " ' ` & \ here means a single future missed esc can't regress into stored injection —
  // and no legitimate ERC20 symbol contains these).
  let s = String(sym == null ? "" : sym).replace(/[^\x20-\x7e]/g, "").replace(/[<>"'`&\\]/g, "").trim();
  if (!s) return "0x" + lc(addr).replace(/^0x/, "");   // no symbol: the whole contract address, never four characters of it (0.19.240)
  return s.slice(0, 12);
}
function hexToAscii(h) { let s = ""; for (let i = 0; i + 1 < h.length; i += 2) { const c = parseInt(h.slice(i, i + 2), 16); if (c) s += String.fromCharCode(c); } return s; }
/** Decode an ERC20 symbol() return — tolerant of dynamic-string OR bytes32 encodings (native fetchSymbol). */
function ethDecodeSymbol(retHex, addr) {
  const h = String(retHex == null ? "" : retHex).replace(/^0x/i, "");
  try {
    if (h.length >= 128) {
      const off = parseInt(h.slice(0, 64), 16) * 2;
      const len = parseInt(h.slice(off, off + 64), 16);
      if (len > 0 && len <= 64) { const s = hexToAscii(h.slice(off + 64, off + 64 + len * 2)); if (/^[\x20-\x7e]+$/.test(s)) return ethCleanSymbol(s, addr); }
    }
  } catch (e) {}
  const b32 = hexToAscii(h.slice(0, 64)).replace(/\x00+$/, "");
  if (b32 && /^[\x20-\x7e]+$/.test(b32)) return ethCleanSymbol(b32, addr);
  return ethCleanSymbol("", addr);
}
/** Read decimals()+symbol() for a contract via eth_call (for add-by-address). Throws if not an ERC20. */
async function ethTokenMeta(address) {
  const A = AX();
  const addr = lc(address);
  const decData = A.abi.encodeCall("decimals()", []);
  const decRet = await p(cb => ctx.RPC.ethCall(addr, decData, cb));
  // An EOA / non-ERC20 returns "0x" (empty success, no revert) → decode would silently yield 0. Reject a short
  // return so a bare address can't be added as a bogus 0-decimals token (native fetchDecimals throws here too).
  if (!decRet || String(decRet).replace(/^0x/i, "").length < 64) throw new Error("no decimals() — not an ERC20?");
  let decimals;
  try { decimals = Number(A.abi.decode(["uint256"], decRet)[0]); } catch (e) { decimals = NaN; }
  if (!ethValidDecimals(decimals)) throw new Error("no decimals() — not an ERC20?");
  let symRet = null;
  try { symRet = await p(cb => ctx.RPC.ethCall(addr, A.abi.encodeCall("symbol()", []), cb)); } catch (e) {}
  return { symbol: ethDecodeSymbol(symRet, addr), address: addr, decimals };
}
function ethTokens() { return jclone(ethTokensLoad()); }
async function ethAddToken(address) {
  if (!isEthAddr(address)) return { err: "Enter a valid contract address (0x + 40 hex)." };
  const addr = lc(address);
  ethTokensLoad();
  if (ethTokenList.some(t => t.address === addr)) return { err: "That token is already in your list." };
  let meta;
  try { meta = await ethTokenMeta(addr); } catch (e) { return { err: "Couldn't read that token — is it an ERC20? (" + (e && e.message ? e.message : e) + ")" }; }
  ethTokenList.push(meta); ethTokensSave();
  emitter.emit("update");
  return { ok: true, token: jclone(meta) };
}
function ethRemoveToken(address) {
  const addr = lc(address);
  ethTokensLoad();
  ethTokenList = ethTokenList.filter(t => t.address !== addr); ethTokensSave();
  emitter.emit("update");
  return { ok: true };
}

// --- balances: native ETH + every listed token (raw + display; raw gates fund checks) ---
async function ethBalances() {
  const A = AX();
  const addr = vmCtx().eth.address;
  await ensureRpcOverride();
  const ops = A.ethops.make(ctx.RPC, vmCtx().eth.privKey, addr);
  // A balance that could not be read is null (0.19.260), never "0": the screen says "Not read yet" instead of an empty wallet.
  const out = { address: addr, eth: null, ethWei: null, tokens: [], at: Date.now() };
  await p(cb => ctx.RPC.getBalance(addr, cb)).then(wei => { out.ethWei = wei.toString(); out.eth = A.dec.formatUnits(wei, 18); }).catch(() => {});
  for (const t of ethTokensLoad()) {
    let raw = null, bal = null;
    try { const r = await p(cb => ops.balanceOf(t.address, cb)); raw = r.toString(); bal = A.dec.formatUnits(r, t.decimals); } catch (e) {}
    out.tokens.push({ symbol: t.symbol, address: t.address, decimals: t.decimals, balance: bal, raw });
  }
  return jclone(out);
}
async function ethWallet() {
  const A = AX();
  return jclone({ address: vmCtx().eth.address,
    rpc: ctx.RPC.url, tiers: ["low", "med", "high"] });
}

// --- fee tiers: scale gas price via a proxy rpc so the ENTIRE F1 nonce serializer in AX.ethtx is reused ---
const ETH_FEE_MULT = { low: 100, med: 130, high: 170 };   // native FEE_MULT, % of network gas price
const ETH_FALLBACK_GP = 2000000000n;                      // mirror AX.ethtx FALLBACK_GAS_PRICE
function ethTierMult(tier) { return ETH_FEE_MULT[tier] || ETH_FEE_MULT.med; }
/** The realistic gas ANCHOR: max(network gasPrice, 2×baseFee). AX.ethtx hard-floors EVERY send at 2×baseFee (F5),
 *  so on mainnet — where gasPrice ≈ 1.1×baseFee — a tier that merely scales gasPrice lands BELOW that floor and
 *  gets clamped, making Low/Med/High identical (the "selector does nothing" bug). Anchoring the tiers to effBase
 *  and scaling ABOVE the floor makes them actually differ while never underpricing. Low = effBase (= the engine's
 *  own floor, the cheapest a send can go without editing the byte-identical ethtx.js). */
// A hostile / transiently-wrong RPC can report an absurd eth_gasPrice; since gas is paid in ETH and a plain send
// uses gasLimit×gasPrice exactly, an uncapped value lets a colluding node capture up to the whole ETH balance as
// fee. Clamp the anchor at a ceiling far above any real mainnet price (~50× extreme congestion) — legit sends are
// unaffected; catastrophic overpay is bounded to gasLimit×cap. Applied identically here and in the send proxy.
const ETH_MAX_GAS_PRICE = 5000000000000n;   // 5000 gwei
function ethCapGas(g) { return g > ETH_MAX_GAS_PRICE ? ETH_MAX_GAS_PRICE : g; }
async function ethGasNow() {
  let base = await p(cb => ctx.RPC.gasPrice(cb)).catch(() => 0n);
  if (base == null || base <= 0n) base = ETH_FALLBACK_GP;
  let baseFee = await p(cb => ctx.RPC.baseFeePerGasOrZero(cb)).catch(() => 0n);
  if (baseFee == null || baseFee < 0n) baseFee = 0n;
  const floor2 = baseFee > 0n ? baseFee * 2n : 0n;
  const effBase = ethCapGas(base > floor2 ? base : floor2);
  return { base, baseFee, effBase, capped: effBase >= ETH_MAX_GAS_PRICE };
}
function ethTierGp(effBase, multPct) { return ethCapGas((effBase * BigInt(multPct)) / 100n); }   // final per-tier gas price: the ceiling after the multiplier (0.18.323)
/** proxy rpc: delegate everything to `base`, scaling ONLY gasPrice → the tier price (effBase×mult/100, then the ceiling), pre-scaled
 *  ×8/9 for the +12.5% AX.ethtx re-applies, so the broadcast lands on the previewed tier price. Because effBase ≥ 2×baseFee,
 *  the engine's F5 floor never re-clamps it — the tier is authoritative. The whole F1 nonce serializer is reused. */
function ethGasScaledRpc(base, multPct) {
  return {
    getTransactionCount: (a, cb) => base.getTransactionCount(a, cb),
    // engine 0.1.94: an unknown send stays tracked until the MINED count is past its nonce; without this it never clears
    getMinedCount: (a, cb) => base.getMinedCount(a, cb),
    sendRawTransaction: (h, cb) => base.sendRawTransaction(h, cb),
    // CRITICAL: the engine (AX.ethtx.doSend) re-floors the final gas price to 2×baseFee AFTER our scaling — using
    // THIS value. A hostile RPC could report an astronomical baseFee to force gas = whole balance, bypassing the
    // anchor cap. Clamp baseFee to ETH_MAX_GAS_PRICE/2 so the engine's 2×baseFee floor can never exceed the cap.
    baseFeePerGasOrZero: (cb) => base.baseFeePerGasOrZero((e, bf) => cb(e, (bf != null && bf > ETH_MAX_GAS_PRICE / 2n) ? ETH_MAX_GAS_PRICE / 2n : bf)),
    ethCall: (to, data, cb) => base.ethCall(to, data, cb),
    getBalance: (a, cb) => base.getBalance(a, cb),
    // 0.20.06 (engine 0.1.85): before it signs a retry, ethtx looks an earlier attempt of the same transfer up on EVERY endpoint
    // (eth_getTransactionByHash); without these the proxy answered "no endpoint answered" and a retry was refused as ETH_GAP
    callOn: (ep, method, params, cb) => base.callOn(ep, method, params, cb),
    get endpoints() { return base.endpoints; }, get url() { return base.url; },
    gasPrice: (cb) => base.gasPrice((e, gp) => {
      if (e) return cb(e);
      const g = (gp == null || gp <= 0n) ? ETH_FALLBACK_GP : gp;
      base.baseFeePerGasOrZero((e2, bf) => {                 // baseFeePerGasOrZero never errs (cb(null, 0n) on failure)
        const floor2 = (bf != null && bf > 0n) ? bf * 2n : 0n;
        const effBase = ethCapGas(g > floor2 ? g : floor2);  // same sane ceiling as ethGasNow (hostile-RPC overpay bound)
        // the tier price with the ceiling AFTER the multiplier, pre-scaled ×8/9 for the engine's ×9/8 (0.18.323: it was ÷1.2 for a ×1.2
        // the engine no longer applies, so every tier broadcast 6% under its preview, and High could reach 1.6× the ceiling)
        cb(null, (ethTierGp(effBase, multPct) * 8n) / 9n);
      });
    })
  };
}

// --- send: native ETH or any listed/added ERC20, with a chosen fee tier (fund checks on RAW balances) ---
function ethTokenBy(address) { const addr = lc(address); return ethTokensLoad().find(t => t.address === addr) || (addr === AX_SEND_USDT ? { symbol: "USDT", address: AX_SEND_USDT, decimals: 6 } : null); }   // USDT for the AtomiX tab's Send even when removed from the list
// Reserve gas for the PRICIEST tier (High ×1.7) so Max — or any reviewed send — stays affordable at whatever tier
// the user picks in the confirm dialog. gasReserveWei applies the engine's own ×9/8 (AX.wallet, AX.ethtx since 0.1.40; this was
// ÷1.2, from when it was ×1.2), so ×8/9 lands the reserve on the tier price: ×175% (a hair above High's 170%) with the ceiling applied
// after the multiplier, plus the engine's 0.2 gwei floor tip, rounded up, so the reserve is never a wei short of the actual cost.
const ETH_FLOOR_TIP = 200000000n;   // AX.ethtx PRIORITY_TIP_WEI
function ethReserveGp(effBase) { const b = (effBase != null && effBase > 0n) ? effBase : ETH_FALLBACK_GP; return ((ethCapGas((b * 175n) / 100n) + ETH_FLOOR_TIP) * 8n) / 9n + 1n; }
/** engine 0.1.97: the ETH a send may use = the balance minus what the engine keeps for the open swaps' withdraws and refunds
 *  and its own transactions not yet mined (AX.ethtx.reserve, the rule every send is held to). Unreadable = an error.
 *  The engine keeps that gas at the send's own signing price, so a tiered send is judged through its tier's rpc (High for Max). */
async function ethSpare(A, wei, rpc) { const r = await p(cb => A.ethtx.reserve(rpc || ctx.RPC, vmCtx().eth.address, 0, cb)); const s = BigInt(wei) - r.inFlight - r.keep; return s > 0n ? s : 0n; }
async function ethSendMax(asset) {
  const A = AX();
  await ensureRpcOverride();
  if (asset === "eth") {
    const wei = await p(cb => ctx.RPC.getBalance(vmCtx().eth.address, cb));
    const g = await ethGasNow();
    return A.dec.formatUnits(A.wallet.maxEthSendWei(await ethSpare(A, wei, ethGasScaledRpc(ctx.RPC, ethTierMult("high"))), ethReserveGp(g.effBase)), 18);
  }
  const t = ethTokenBy(asset); if (!t) return "0";
  const ops = A.ethops.make(ctx.RPC, vmCtx().eth.privKey, vmCtx().eth.address);
  const raw = await p(cb => ops.balanceOf(t.address, cb)).catch(() => 0n);
  return A.dec.formatUnits(raw, t.decimals);
}
/** Validate + preview a send. asset = 'eth' | <token contract 0x…>. Returns {err} or {ok, sym, decimals, fees}. */
async function ethSendReview(asset, to, amt) {
  const A = AX();
  await ensureRpcOverride();
  if (!A.wallet.isEthAddr(to)) return { err: "Enter a valid Ethereum address (0x + 40 hex characters)." };
  if (!ethAddrChecksumOk(A, to)) return { err: "That address has an invalid checksum — double-check it. A single wrong character sends funds somewhere unrecoverable." };
  if (!A.wallet.validDec(amt)) return { err: "Enter a plain decimal amount." };
  const ethWeiR = await p(cb => ctx.RPC.getBalance(vmCtx().eth.address, cb)).catch(() => null);
  if (ethWeiR == null) return { err: "Could not read your ETH balance — try again." };
  let ethWei; try { ethWei = await ethSpare(A, ethWeiR, ethGasScaledRpc(ctx.RPC, ethTierMult("high"))); } catch (e) { return { err: "Could not check the ETH kept for open swaps (" + e.message + ") — try again." }; }
  const g = await ethGasNow();
  const isEth = asset === "eth";
  const gasLimit = isEth ? A.wallet.GAS_ETH : A.wallet.GAS_ERC20;
  let sym = "ETH", decimals = 18;
  if (isEth) {
    let wei; try { wei = A.dec.parseUnits(amt, 18); } catch (e) { return { err: "Enter a plain decimal amount." }; }
    if (wei <= 0n) return { err: "Enter an amount above zero." };
    if (wei + A.wallet.gasReserveWei(ethReserveGp(g.effBase), A.wallet.GAS_ETH) > ethWei) return { err: "Not enough ETH for that amount plus network gas (open swaps keep some ETH for their withdraws and refunds) — try Max." };
  } else {
    const t = ethTokenBy(asset); if (!t) return { err: "Unknown token — add it first." };
    sym = t.symbol; decimals = t.decimals;
    let raw; try { raw = A.dec.parseUnits(amt, decimals); } catch (e) { return { err: "Enter a plain decimal amount." }; }
    if (raw <= 0n) return { err: "Enter an amount above zero — that is below the token's smallest unit." };
    const ops = A.ethops.make(ctx.RPC, vmCtx().eth.privKey, vmCtx().eth.address);
    const held = await p(cb => ops.balanceOf(t.address, cb)).catch(() => 0n);
    if (raw > held) return { err: "That is more " + sym + " than this wallet holds." };
    if (A.wallet.gasReserveWei(ethReserveGp(g.effBase), A.wallet.GAS_ERC20) > ethWei) return { err: "Sending " + sym + " needs a little ETH for gas — fund the wallet with ETH first." };
  }
  const fees = {};
  for (const tier of ["low", "med", "high"]) {
    const gp = ethTierGp(g.effBase, ethTierMult(tier));
    fees[tier] = { fee: A.dec.formatUnits(gp * gasLimit, 18), gwei: A.dec.formatUnits(gp, 9) };
  }
  return { ok: true, sym, decimals, fees, capped: g.capped };   // capped = RPC reported an absurd gas price (warn)
}
// Main-side duplicate-intent guard (F1): the F1 nonce serializer prevents a nonce COLLISION but each queued send
// gets a distinct consecutive nonce — so two executes for one intent = two real transfers. The renderer disables
// the button, but the main process must not rely on that: one send per address at a time, full stop.
const ethSendInFlight = new Set();
// ---- 0.20.06 (engine 0.1.85–0.1.88): a wallet transfer that got no clear answer ----
// The engine's send error says itself whether anything went out (ethtx: err.notSent, err.gap, err.txHash, err.nonce); its words are
// AX.wallet.sendErrorText. F2 guessed that from the message text, and a refusal by every endpoint read as "may have gone through".
// A transfer that MAY have gone out is remembered here (both Send buttons: AtomiX's and the ETH Wallet's, one Ethereum key):
// key -> { txHash, at }. The engine answers a retry of the same call within 120 s with the first transaction; after that a second
// send is a second payment, so the SAME transfer again needs a second confirmation naming that transaction in full.
// ponytail: in memory, a restart forgets them; persist them if a repeat across a restart ever matters.
const UNCERTAIN_SENDS = new Map(), UNCERTAIN_KEEP_MS = 24 * 3600000;
/** A transfer's identity: this wallet, the asset ("eth" or the token contract), the recipient, the amount in base units (1.5 = 1.50). */
function sendIntent(A, token, to, amt, dec, sym) {
  let raw; try { raw = A.dec.parseUnits(String(amt), dec).toString(); } catch (e) { raw = String(amt); }
  return { key: [vmCtx().eth.address, token, String(to).trim(), raw].map(x => String(x).toLowerCase()).join("|"), what: amt + " " + sym + " to " + String(to).trim() };
}
/** One wallet transfer. run(cb) is the engine's send. Answers { tx } | { err, notSent: true } (provably nothing went out) |
 *  { err, uncertain: true, txHash } (MAY have gone out: never "failed", the hash in full) | { repeat: true, txHash, err } (the same
 *  transfer as one that MAY have gone out, not sent: confirmRepeat must name that transaction). */
async function walletSend(intent, confirmRepeat, run) {
  const A = AX(), prior = UNCERTAIN_SENDS.get(intent.key);
  if (prior && Date.now() - prior.at >= UNCERTAIN_KEEP_MS) UNCERTAIN_SENDS.delete(intent.key);
  else if (prior && !(confirmRepeat != null && String(confirmRepeat) === prior.txHash)) {
    return { repeat: true, txHash: prior.txHash, err: "Not sent: you sent this same transfer (" + intent.what + ") before and it MAY have gone out: Ethereum transaction "
      + (prior.txHash || "(its hash was not available)") + ". Look it up on a block explorer first. Send again only if it is NOT on the network: a second send is a second payment." };
  }
  // the engine's error comes from the vm's realm: read as it is (p() would rebuild it and drop notSent / gap / txHash)
  const r = await new Promise(res => run((e, tx) => res({ e, tx })));
  emitter.emit("update");
  if (!r.e) { UNCERTAIN_SENDS.delete(intent.key); return { tx: r.tx }; }
  const e = r.e, err = String(A.wallet.sendErrorText(e));
  if (e.notSent && !e.gap) return { err, notSent: true };
  // 0.20.07: a gap (ETH_GAP: an earlier attempt at that nonce has no clear answer) is not THIS transfer's transaction: nothing is recorded
  // for it under another one's hash; an earlier record of this transfer is kept (donor lib/app.js doSend)
  if (e.gap) { if (prior) prior.at = Date.now(); return { err, uncertain: true, txHash: prior ? prior.txHash : "" }; }
  const txHash = String(e.txHash || (String(e.message || "").match(/0x[0-9a-fA-F]{64}/) || [""])[0]);
  UNCERTAIN_SENDS.set(intent.key, { txHash, at: Date.now() });
  log("wallet send " + intent.what + ": MAY have gone out, tx " + (txHash || "(no hash)") + ": " + String(e.message));
  return { err, uncertain: true, txHash };
}
/** Broadcast the send at the chosen tier. Reuses AX.wallet.sendEth (ETH) or AX.ethtx.send (any ERC20) through the
 *  gas-scaled proxy rpc — so the F1 per-address nonce serializer is fully in force. NO timeout (a rejected-but-
 *  broadcasting send must not be retried into a double transfer). confirmRepeat: see walletSend. */
async function ethSendExecute(asset, to, amt, tier, confirmRepeat) {
  const A = AX();
  await ensureRpcOverride();
  const toClean = String(to == null ? "" : to).trim();                                 // F7: trim before any use
  if (!A.wallet.isEthAddr(toClean)) throw new Error("Invalid recipient address.");
  if (!ethAddrChecksumOk(A, toClean)) throw new Error("That address has an invalid checksum — double-check it.");   // F4
  if (!A.wallet.validDec(amt)) throw new Error("Invalid amount.");
  // checked before anything is sent: a mistake here is a plain refusal, never "MAY have gone out"
  let t = null, data = null;
  if (asset !== "eth") {
    t = ethTokenBy(asset); if (!t) throw new Error("Unknown token — add it first.");
    let raw; try { raw = A.dec.parseUnits(amt, t.decimals); } catch (e) { throw new Error("Invalid amount."); }
    if (raw <= 0n) throw new Error("Amount below the token's smallest unit.");
    data = A.abi.encodeCall("transfer(address,uint256)", [{ t: "address", v: toClean }, { t: "uint256", v: raw }]);
  }
  const from = vmCtx().eth.address, priv = vmCtx().eth.privKey;
  if (ethSendInFlight.has(from)) return { err: "A send from this wallet is already in progress — wait for it to finish." };   // F1
  ethSendInFlight.add(from);
  try {
    const proxy = ethGasScaledRpc(ctx.RPC, ethTierMult(tier));
    return await walletSend(t ? sendIntent(A, t.address, toClean, amt, t.decimals, t.symbol) : sendIntent(A, "eth", toClean, amt, 18, "ETH"), confirmRepeat,
      (cb) => (t ? A.ethtx.send(proxy, priv, from, A.ethops.NET.chainId, t.address, data, 0n, A.wallet.GAS_ERC20, cb) : A.wallet.sendEth(proxy, priv, from, toClean, amt, cb)));
  } finally {
    ethSendInFlight.delete(from);
  }
}

// --- custom RPC override (SSRF-guarded): https only, no private/loopback host; added to the allowlist for the
//     engine's net shim + prepended to the endpoint list. Persisted and re-applied after each (re)boot. ---
const ethUserHosts = new Set();
let ethRpcOverride = null;      // {url, host} — desired custom primary, or null
let ethRpcAppliedUrl = null;    // the override URL actually pushed to ctx.RPC — compare against THIS, not ctx.RPC.url
                                // (which drifts on sticky-endpoint failover and would else re-apply + resetAll spuriously)
const ETH_RPC_FILE = () => path.join(dir(), "ethrpc.json");
function ethPrivateHost(host) {
  const h = lc(host).replace(/^\[|\]$/g, "").replace(/\.$/, "");   // strip IPv6 brackets + a trailing FQDN dot
  if (!h) return true;
  // Block EVERY IPv6 literal outright: public RPC providers use hostnames or IPv4, so a raw IPv6 endpoint is
  // vanishingly rare — and this kills the whole evasion class at once (::1, [fd00::1], [::ffff:127.0.0.1], etc.).
  if (h.indexOf(":") >= 0) return true;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost")) return true;
  if (/^127\.|^10\.|^192\.168\.|^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true;   // CGNAT 100.64.0.0/10 (parity with netfetch)
  if (/^0\.|^255\./.test(h)) return true;
  return false;
}
function ethValidateRpc(url) {
  let u; try { u = new URL(String(url)); } catch (e) { return { err: "That doesn't look like a URL." }; }
  if (u.protocol !== "https:") return { err: "Use an https:// endpoint." };
  // the network list refuses a url with a name or password in it, so it is refused here with the reason (0.19.244, as released 0.18.216)
  if (u.username || u.password) return { err: "Leave the name and password out of the URL (user:password@host is not allowed); use a URL with the key in its path if your provider gives one." };
  if (ethPrivateHost(u.hostname)) return { err: "That host isn't allowed (local/private addresses are blocked)." };
  return { ok: true, url: u.toString(), host: u.hostname };
}
// The text of a saved endpoint file already refused (0.19.275): it is said once, not again on every balance refresh (each
// said it, and the 200-line log ring filled with it); a file written since is read again.
let ethRpcRefused = null;
function ethRpcLoad() {
  if (ethRpcOverride !== null) return ethRpcOverride;
  try { const raw = fs.readFileSync(ETH_RPC_FILE(), "utf8"); if (raw === ethRpcRefused) { ethRpcOverride = null; return null; }
    const o = JSON.parse(raw); const v = ethValidateRpc(o && o.url); if (v.ok) { ethRpcOverride = { url: v.url, host: v.host }; ethUserHosts.add(v.host); return ethRpcOverride; }
    // a saved endpoint that is no longer allowed is dropped with a reason in the log (0.19.244, as released 0.18.216), never used in silence; never its URL
    ethRpcRefused = raw; log("the saved Ethereum endpoint was not used (" + v.err + "); the built-in endpoints are used instead"); } catch (e) {}
  ethRpcOverride = null; return null;
}
// NB we deliberately do NOT call AX.ethtx.resetAll() when repointing the RPC. This wallet is MAINNET-ONLY and an
// override is just a different mainnet endpoint — the account's nonce is the SAME across all mainnet nodes, so the
// F1 nonce cache stays valid (any endpoint lag is reconciled by F1's own STALE_MS self-heal). resetAll would wipe
// the WHOLE per-address map, and if it fired while a swap sweep had ETH locks queued it could split the queue and
// drop a leg (bounded, never a double-send — but avoidable). Skipping it removes that interaction entirely.
/** Apply a saved override to the (possibly freshly re-booted) engine rpc — ONCE per override value. Compares
 *  against ethRpcAppliedUrl (not ctx.RPC.url, which drifts on failover) so an endpoint failover never re-applies
 *  spuriously. A fresh engine boot resets ctx.RPC, so re-apply when the marker is cleared (invalidate) or a new
 *  override is saved. */
async function ensureRpcOverride() {
  const o = ethRpcLoad();
  if (!o || !ctx || !ctx.READY || !ctx.RPC) return;
  if (ethRpcAppliedUrl === o.url && ctx.RPC.url) return;   // already applied to a live rpc
  ethUserHosts.add(o.host);
  try { ctx.RPC.setUrl(o.url); ethRpcAppliedUrl = o.url; } catch (e) {}
}
async function ethSetRpc(url) {
  if (url == null || String(url).trim() === "") {   // clear → back to the built-in fallbacks
    if (ethRpcOverride && ethRpcOverride.host) ethUserHosts.delete(ethRpcOverride.host);   // drop the cleared host from the allowlist
    ethRpcOverride = null; ethRpcAppliedUrl = null; try { fs.unlinkSync(ETH_RPC_FILE()); } catch (e) {}
    try { ctx.RPC.setUrl(AX().ethrpc.FALLBACKS[0]); } catch (e) {}
    emitter.emit("update"); return { ok: true, rpc: ctx && ctx.RPC ? ctx.RPC.url : null };
  }
  const v = ethValidateRpc(url);
  if (v.err) return { err: v.err };
  ethRpcOverride = { url: v.url, host: v.host }; ethUserHosts.add(v.host);
  try { writeAtomic(ETH_RPC_FILE(), JSON.stringify(ethRpcOverride)); } catch (e) {}
  try { ctx.RPC.setUrl(v.url); ethRpcAppliedUrl = v.url; } catch (e) {}
  emitter.emit("update");
  return { ok: true, rpc: v.url };
}

module.exports = {
  emitter, init, startLoop, stopLoop, flush, invalidate, hold, release, setHeldReason: (fn) => { heldReason = fn; }, quiet, status, activeWork, setAsideStore, _activeWorkFrom: activeWorkFrom,
  book, quote, swapPreview, swapExecute: whileHeld(whileHalted(swapExecute)), swaps, basicActivity, basicUsed, declines, refundNow: whileHeld(refundNow), exportSwaps, inspect, marketHistory, wallet, exportKey, coins,
  sendMax, sendReview, sendExecute: whileHeld(sendExecute),
  makerCfg, makerPreview, makerSave: whileHeld(whileHalted(makerSave)), makerPublish: whileHeld(whileHalted(makerPublish)), makerWithdraw: whileHeld(makerWithdraw), switchCurrency: whileHeld(switchCurrency),
  otc, otcGoLive: whileHeld(whileHalted(otcGoLive)), otcWithdraw: whileHeld(otcWithdraw), otcPropose: whileHeld(whileHalted(otcPropose)), otcDealAction: whileHeld(otcDealAction),
  ethWallet, ethBalances, ethTokens, ethAddToken, ethRemoveToken, ethSendMax, ethSendReview, ethSendExecute: whileHeld(ethSendExecute), ethSetRpc,
  _setRunner: (fn) => { runner = fn; }, _setDataDir: (d) => { dataDir = d; }, _allowedUrl: allowedUrl,
  // test-only: the publish-send coin pin (scripts/atomix-unit.js) — drive it with _setRunner
  _pinPublishSend: pinPublishSend, _AX_PUBLISH_AMOUNT: AX_PUBLISH_AMOUNT,
  _buildMds: buildMds,   // test-only: the MDS shim, so the cmd reply normalisation can be asserted
  _lastFailureNote: lastFailureNote,   // test-only: the Activity row's failure projection
  _projectRow: projectRow,             // test-only: the whole Activity row incl. the swap-status block
  _legHooks: legHooks, _runSweep: runSweep, _publishNote: publishNote, _sweepEmptyMsg: sweepEmptyMsg,   // test-only: engine 0.1.82 glue (scripts/atomix-sweep-test.cjs)
  _FUND_DURABLE_WRITE: FUND_DURABLE_WRITE,   // test-only: asserted against the SQL swapdb.js really emits
  _publishSendWithRetry: publishSendWithRetry, _makerStep: makerStep,
  _ctx: () => ctx, _fire: fire, _haltFrom: haltFrom, _uncertainSends: UNCERTAIN_SENDS,
  _setCtx: (c) => { ctx = c; }, _setStore: (st) => { sqlShim = st; },   // _setStore: test-only, the open store without a booted service (scripts/dexicon-ax.test.cjs)
  _gateEngine: gateEngine, _lastQuotes: () => lastQuotes, HALTED,   // test-only: the halt gate (scripts/dexicon-ax.test.cjs)
  // pure helpers exposed for the ETH-wallet unit harness (scripts/ethwallet-unit.js) — no engine/ctx needed
  _ethtest: { ethPrivateHost, ethValidateRpc, ethDecodeSymbol, ethCleanSymbol, ethTierGp, ethTierMult, ethReserveGp,
    ethGasScaledRpc, ethCapGas, ethAddrChecksumOk, ethValidDecimals, hexToAscii, isEthAddr,
    ethTokensLoad, ethRpcLoad, ETH_FALLBACK_GP, ETH_FEE_MULT, ETH_MAX_GAS_PRICE },
  // test-only: reset the module-level ETH caches so a harness can drive a fresh userData dir per case
  _truncDp: truncDp,
  _resetEthCaches: () => { ethTokenList = null; ethRpcOverride = null; ethRpcAppliedUrl = null; ethRpcRefused = null; ethUserHosts.clear(); }
};
