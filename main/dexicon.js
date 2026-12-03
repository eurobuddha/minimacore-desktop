/*
 * dexicon.js — this app's host for the Dexicon engine (room 3, Exchange): the FAST book (signed orders over relays)
 * and the RESTING layer (on-chain orders + PandaPools routing). Ported from DexiconPro's host
 * (desktop/dexiconpro main/dexicon.js + the room.dex part of main/rooms.js) as the PUBLIC build.
 *
 * Same pattern as main/atomix.js: the engine (main/dexicon/, verbatim from mds/dexicon) runs in a vm behind an MDS
 * stand-in; this file builds the stand-in, drives the 10 s timer and the block watch, and gives the screens a read
 * model and a command bridge.
 *   cmd  -> the node, ONLY through rpcCall (main/rpc.js: every signing command passes the one process-wide queue)
 *   sql  -> its own SQLite file, userData/dexicon/dexicon-<trading identity>.sqlite (one per wallet, 0.18.120: STORE
 *           PER WALLET below), through the H2->SQLite shim PandaPools uses
 *   net  -> https only: the engine's current relay list (kv 'relays': the user's list, which is where a relay found
 *           by DISCOVER lands once the user adds it; the MiniDapp's three defaults on a fresh install) and the
 *           MiniDapp's own price source, api.mexc.com (resting/price.js: depth, then bookTicker), with its one
 *           fallback when MEXC cannot be reached: MEXC's own MINIMA/USDT ticker as CoinGecko rebroadcasts it
 *           (lib/ladder.js GECKO_MEXC_URL: api.coingecko.com, that one path). Nothing else.
 *
 * NOT ported from DexiconPro (its private parts): the injected MEXC feed (PandaPrice) and the take gate (DX_GATE),
 * PAUSE ALL / NUKE (pauseAll, the room gates), the Mandate, the SQL refusals (maker_state, mm_*, mxusd_tokenid), the
 * MAKER_* packet refusal, the hard-coded RELAY_HOSTS, the cockpit's merged book / ladder editor / create / edit /
 * cancelOne / chain(). The engine's AtomiX doors are never loaded (main/dexicon/service.desktop.js).
 * ADDED: an epoch guard (a wallet replaced under a running engine: the old context's late callbacks reach neither
 * the node nor the new store), stop(), invalidate() (the store is moved aside, never deleted).
 * STORE PER WALLET (0.18.120): the store is named by the wallet's public trading identity, whole
 * (dexicon-0x<128 hex>.sqlite). Until then there was one dexicon.sqlite, and a wallet that was not its owner had it
 * moved aside: with two data folders A and B, A -> B -> A set A's store aside for good, and the takes A had sent and
 * not yet had answered were never voided. Now each wallet opens its own file and finds it again. The host derives the
 * identity itself before it opens anything (the node's one-way seedrandom, then the engine's own
 * AX.identity.fromSeed, in the engine's context). A dexicon.sqlite from before is renamed once, to the name of the
 * identity recorded inside it (to this wallet's when it records none); it is never opened for writing under the old name.
 * STOP DRAINS (0.18.117): stop() ends the timer and every new event at once, but the engine is dropped only when what
 * it had in flight has ended: a maker's co-signed take writes its fill, tells the taker and reduces the order AFTER
 * txnpost answers, and an engine dropped in between left a fill on the chain that nothing recorded. node-manager waits
 * for this before it sends `quit` (main.js onStopping). Bounded (15 s), except that an unanswered txnpost is waited
 * for: it ends by itself when the node answers or is gone. A txnpost that ends without an answer is reported to the
 * engine as UNANSWERED, and the service records the unknown outcome (service.desktop.js POST UNANSWERED).
 * OUTBOUND LANES (0.18.108): Dexicon's relay and price traffic takes NO slot of the app's shared four-slot pool
 * (main/netfetch.js), which the AtomiX Ethereum RPC needs for a claim or a refund. It has two bounded lanes of its
 * own: WORK (2 at a time: takes, replies, publishes, book reads, the price) and POLL (3: the long polls, which hold
 * a connection for many seconds by design: the service's inbox and the page's inbox and book). Refusals to takers
 * wait in the WORK lane at low priority, at most 32 of them: the oldest is dropped beyond that. Nothing else is ever
 * dropped: a take, a "taken" reply and an order all carry a signature or its result. Every request has a time limit.
 * WALLET SAFETY (0.18.106): the engine never outlives the node it derived its identity from (stop() drops the whole
 * context; every node start derives the identity again and the service checks the store against it); a store written
 * by another identity is moved aside before anything trades on it; while a move aside is owed and fails, the store is
 * not opened at all. The own-order refusal
 * on LIMIT of 0.18.99 is gone: since engine 0.0.91 the planners route past own orders (docs/DEXICON_ENGINE_NOTES.md (a)).
 */
const { EventEmitter } = require("events");
const path = require("path");
const fs = require("fs");
const { rpcCall } = require("./rpc");
const { createContext } = require("./dexicon/loader");
const { makeSqlShim } = require("./pandapools/sqlshim");
const signgate = require("./dexicon-signgate");

let app = null; try { app = require("electron").app; } catch (e) {}

const TICK_MS = 10000;
const DRAIN_MS = 15000;   // STOP DRAINS (header)
/** In the error of a txnpost the node never answered (it may have posted). service.desktop.js looks for this text. */
const UNANSWERED = "the node did not answer txnpost";
/** Did this failed node call end with the node provably NOT having run it? (nothing listening, or turned away) As main/rpc.js `lost`. */
const notRun = (e) => !!e && (e.code === "ECONNREFUSED" || /RPC authentication failed/.test(String(e.message)));
const WORK_LANE = 2, POLL_LANE = 3, LOW_MAX = 32, NET_LIMIT_MS = 30000;   // OUTBOUND LANES (header); netfetch's own limit is 15 s idle, 20 s in all

/** A lane: at most `size` requests in flight, the rest waiting in order, low-priority ones behind the others. Each
 *  request ends after limitMs at the latest (null), so one that never settles cannot hold its place for good.
 *  push(start, low) resolves with the request's value, or null (failed, timed out, or a low one dropped: onDrop). */
function makeLane(size, limitMs, onDrop) {
  let active = 0; const waiting = [];
  function pump() {
    while (active < size && waiting.length) {
      let i = waiting.findIndex(j => !j.low); if (i < 0) i = 0;   // a refusal never goes before a take, a reply that carries a result, or a read
      const j = waiting.splice(i, 1)[0]; active++;
      let done = false;
      const end = (v) => { if (done) return; done = true; clearTimeout(t); active--; j.resolve(v); pump(); };
      const t = setTimeout(() => end(null), limitMs); if (t.unref) t.unref();
      Promise.resolve().then(j.start).then(end, () => end(null));
    }
  }
  return {
    push(start, low) {
      return new Promise(resolve => {
        waiting.push({ start, resolve, low: !!low });
        if (low) { const lows = waiting.filter(j => j.low); if (lows.length > LOW_MAX) { waiting.splice(waiting.indexOf(lows[0]), 1); lows[0].resolve(null); onDrop(); } }
        pump();
      });
    },
    active: () => active, waiting: () => waiting.length
  };
}
const ENGINE_VERSION = "0.0.156";    // mds/dexicon's dapp.conf version of the vendored engine (the manifest's donor.mdsVersion; a test holds them equal)
const PRICE_HOST = "api.mexc.com";   // resting/price.js DEPTH_URL / BOOK_URL
const GECKO_HOST = "api.coingecko.com", GECKO_PATH = "/api/v3/coins/minima/tickers";   // lib/ladder.js GECKO_MEXC_URL: MEXC's ticker, when MEXC itself cannot be reached
/** A GET of the engine's price source: MEXC, or that one CoinGecko path. x = a parsed https URL. */
const priceUrl = (x) => !x.port && (x.hostname === PRICE_HOST || (x.hostname === GECKO_HOST && x.pathname === GECKO_PATH));

// The MiniDapp page builds and signs its own FAST takes, so it needs node commands; it gets exactly the verbs its
// code issues and no others. Ported from DexiconPro's DEX_VERBS, then cut to what the page at mds/dexicon 0.0.89
// really issues (ui/*.js and the lib/ resting/ files index.html loads): coinexport, consolidate, runscript, tokens,
// txnbasics and txnstate are gone (the page never sends them: its consolidate is a CONSOLIDATE packet to the service).
const DEX_VERBS = new Set(["balance", "block", "checkmode", "coins", "getaddress", "history", "newscript", "random",
  "scripts", "status", "txpow", "txncheck", "txncreate", "txndelete", "txnexport", "txninput",
  "txnoutput", "txnpost", "txnsign", "txnview"]);   // txnimport left the list in 0.18.120: the page never sends it, and an imported transaction is one the frame did not build
const PROOF_SHAPES = {
  coinexport: { re: /^coinexport coinid:0x[0-9A-Fa-f]{64}$/, why: "only exporting one coin's proof, by its id" },
  coinimport: { re: /^coinimport data:0x[0-9A-Fa-f]{144,15998} track:false$/, why: "only an untracked coin proof import" },
  verify: { re: /^verify publickey:0x[0-9A-Fa-f]{64} data:0x[0-9A-Fa-f]{64} signature:0x[0-9A-Fa-f]{2,15998}$/, why: "only checking one coin-key attestation" }
};
// THE FRAME'S TRANSACTIONS (0.18.120, main/dexicon-signgate.js): the exact commands the page's two builders issue
// (lib/fill.js buildSigned, lib/maker.js relock). Any other spelling of a txn command is refused.
const TXID = "([A-Za-z0-9]{3,40})", HEX = "0x[0-9A-Fa-f]{64}";
const PAGE_TX = "pgx";   // the frame's transactions at the node: this prefix + the page's own id (0.19.228); nothing else in the app uses it
const FRAME_TXN = {
  txncreate: new RegExp("^txncreate id:" + TXID + "$"),
  txninput: new RegExp("^txninput id:" + TXID + " coinid:" + HEX + " scriptmmr:true$"),
  txnoutput: new RegExp("^txnoutput id:" + TXID + " amount:[0-9]{1,45}(?:\\.[0-9]{1,45})? address:" + HEX + "(?: tokenid:0x[0-9A-Fa-f]{2,64})?$"),
  txnsign: new RegExp("^txnsign id:" + TXID + " publickey:(?:auto|" + HEX + ")$"),
  txnpost: new RegExp("^txnpost id:" + TXID + "$"),
  txncheck: new RegExp("^txncheck id:" + TXID + "$"),
  txnexport: new RegExp("^txnexport id:" + TXID + "$"),
  txndelete: new RegExp("^txndelete id:" + TXID + "$")
};
// THE PAGE'S READS, PARAMETER BY PARAMETER (0.19.424, full review 23 Nov: MAJOR). The verb list alone let a page that had
// been taken over send `history action:customsize where:<SQL>` (the node pastes it into a query on its H2 database, which
// can write and read FILES), `coins megammr:true` with no coin id (copies the whole unspent-coin table under the database
// lock) and a `newscript` with any parameters. Each verb now carries only the parameters, in the shapes, that the engine
// files the page loads really send (main/dexicon/{lib,resting}, renderer/dexicon/ui); anything else is refused.
const H64 = /^0x[0-9A-Fa-f]{64}$/, HEXID = /^0x[0-9A-Fa-f]{2,64}$/, ADDR = /^(0x[0-9A-Fa-f]{2,64}|Mx[0-9A-Za-z]{30,120})$/, BOOL = /^(true|false)$/;
const READ_PARAMS = {
  status: {}, block: {}, getaddress: {}, checkmode: {}, scripts: {},
  random: { size: /^\d{1,3}$/ },
  balance: { tokenid: HEXID, address: ADDR },
  history: { relevant: BOOL, max: /^\d{1,4}$/, offset: /^\d{1,7}$/ },
  txpow: { onchain: H64, txpowid: H64 },
  txnview: { data: /^0x[0-9A-Fa-f]{2,200000}$/ },
  coins: { coinid: H64, address: ADDR, tokenid: HEXID, relevant: BOOL, sendable: BOOL, simplestate: BOOL, checkmempool: BOOL, megammr: BOOL,
    // depth to 7 digits (0.19.436): the page's Activity reads `depth:` tip + 6 for a trade with no post block yet (renderer/dexicon/ui/activity.js
    // outCreated), and the tip has 7 digits: with 6 that read was refused
    order: /^(asc|desc)$/, depth: /^\d{1,7}$/, coinage: /^\d{1,7}$/ }
};
const NEWSCRIPT = /^newscript (?:script:"[^"\\]{1,60000}" trackall:false|trackall:false script:"[^"\\]{1,60000}")$/;
/** throws unless c is exactly `verb name:value …` with each name once, known for this verb, and its value in shape */
function readShape(verb, c) {
  if (verb === "newscript") { if (!NEWSCRIPT.test(c)) throw new Error("only registering one script, untracked (newscript script:\"…\" trackall:false)"); return; }
  const P = READ_PARAMS[verb]; if (!P) return;
  const parts = c.split(" ");
  if (parts[0] !== verb) throw new Error("not available to Dexicon: " + verb + " written another way");
  const seen = new Set();
  for (const t of parts.slice(1)) {
    const i = t.indexOf(":"), name = i > 0 ? t.slice(0, i) : "", value = i > 0 ? t.slice(i + 1) : "";
    if (!name || !Object.prototype.hasOwnProperty.call(P, name) || seen.has(name) || !P[name].test(value)) throw new Error("not available to Dexicon: " + verb + " with " + (name || "that") + (seen.has(name) ? " twice" : ""));
    seen.add(name);
  }
  if (verb === "coins" && seen.has("megammr") && !seen.has("coinid")) throw new Error("not available to Dexicon: coins megammr without one coin id");
  if (verb === "txpow" && seen.size !== 1) throw new Error("not available to Dexicon: txpow needs exactly one of onchain / txpowid");
}
/** One node command from a Dexicon screen, or a refusal. No chained ";" (it would also slip past the signing queue's
 *  per-command check), no parameter that reads or writes a FILE, picks key uses, carries a private key or a password,
 *  or makes txnpost sign / mine / burn. */
function dexCommand(c) {
  if (typeof c !== "string" || !c.trim() || c.length > 300000 || /[;\x00-\x1f\x7f]/.test(c) || require("./cmdverb").smuggled(c)) throw new Error("bad command");   // an escaped ";" too (0.19.291)
  // The verb and the parameter names are read the way the node reads them (main/cmdverb.js, 0.19.193): EVERY reading of
  // the verb must be on the list, and a parameter is seen quoted or spaced (`"privatekey":0x…`, `file : x` passed before).
  const verbs = require("./cmdverb").verbs(c), verb = verbs.length === 1 ? verbs[0] : "";
  // The identity secret is never an answer on this bridge (0.18.110): main derives it and puts it straight into the
  // page's own sandboxed frame (identitySeed below, main/dexicon-room.js deliverIdentity).
  if (verbs.includes("seedrandom")) throw new Error("the trading identity is not read through this bridge");
  if (!verb) throw new Error("not available to Dexicon: " + verbs.join(" / "));
  // 0.19.406, Dexicon 0.0.111-0.0.153 (lib/proofs.js): the coin proof hand-over and the coin-key attestation, in exactly
  // the engine's shapes (from DexiconPro main/rooms.js): a proof is exported for one coin by id (never to a file), imported
  // UNTRACKED and size-capped as lib/proofs.js accepts one (146 to 16000 characters, MAX_PROOF_CHARS), and an attestation
  // is only CHECKED (`verify`: a read, no key, no key use). `sign` and `cointrack` stay refused (not on the list).
  const SHAPE = PROOF_SHAPES[verb];
  if (SHAPE) { if (!SHAPE.re.test(c)) throw new Error(SHAPE.why); return c; }
  if (!DEX_VERBS.has(verb)) throw new Error("not available to Dexicon: " + verb);
  const names = require("./cmdverb").paramNames(c);   // as the node reads them (main/cmdverb.js read, 0.19.266)
  if (/\b(file|keyuses|privatekey|password|txnpostauto|txnpostmine|txnpostburn)\s*:/i.test(c) || names.some(n => /^(file|keyuses|privatekey|password|txnpostauto|txnpostmine|txnpostburn)$/.test(n))) throw new Error("that parameter is not available to Dexicon");
  readShape(verb, c);   // 0.19.424: the reads, and newscript, in the engine's own shapes only
  if (verb === "txnpost" && (/\b(auto|burn|mine)\s*:/i.test(c) || names.some(n => /^(auto|burn|mine)$/.test(n)))) throw new Error("that parameter is not available to Dexicon");   // the page posts plain `txnpost id:`
  return c;
}
/** The page's SQL runs on the engine's own store, as page and service share one database in the MiniDapp. Since
 *  0.18.110 it is not "any SQL": exactly the statements the page (lib/mdsw.js kv*, ui/app.js, ui/activity.js at
 *  mds/dexicon 0.0.91) and the native screens (renderer/dexicon-ui.js load) issue, on ax_kv and one read of
 *  fill_state. One statement, every value a quoted literal. The store's own record of whose it is (publicId) is the
 *  service's to write. A page statement that is not here is refused and logged: add it with the line that issues it. */
const SQL_LIT = "'(?:[^']|'')*'", LOCK_ID = "(myorders|coinimport)", LOCK_TOK = "[A-Za-z0-9._-]{1,80}";
const SQL_OK = [
  "CREATE TABLE IF NOT EXISTS `ax_kv` \\(`k` varchar\\(200\\) NOT NULL PRIMARY KEY, `v` text NOT NULL\\)",
  "SELECT v FROM ax_kv WHERE k=" + SQL_LIT,
  "SELECT k, v FROM ax_kv WHERE k LIKE " + SQL_LIT,
  "SELECT k, v FROM ax_kv WHERE k IN \\(" + SQL_LIT + "(?:," + SQL_LIT + ")*\\)",
  "MERGE INTO ax_kv \\(k, v\\) KEY\\(k\\) VALUES \\(" + SQL_LIT + ", " + SQL_LIT + "\\)",
  "DELETE FROM ax_kv WHERE k=" + SQL_LIT,
  "SELECT `json` FROM `fill_state` WHERE `id`=1",
  // 0.19.406, Dexicon 0.0.132-0.0.153 (lib/maker.js withLock / fencedWrite): the store lease lock the page shares with the
  // service, for its orders save ('myorders') and its proof imports ('coinimport'), and the orders save fenced by the
  // lock's token. Exactly the engine's shapes (DexiconPro 5be80b8 main/rooms.js dexSql): those two ids, a token of the
  // engine's charset, a millisecond time. Anything else naming dx_lock (another id, DROP, DELETE, a free-form steal) is
  // refused, so the page can neither block the service's saves for good nor forge a hold.
  "CREATE TABLE IF NOT EXISTS `dx_lock` \\(`id` varchar\\(32\\) NOT NULL PRIMARY KEY, `owner` varchar\\(80\\), `ts` bigint\\)",
  "INSERT INTO `dx_lock` \\(`id`,`owner`,`ts`\\) SELECT '" + LOCK_ID + "','',0 WHERE NOT EXISTS \\(SELECT 1 FROM `dx_lock` WHERE `id`='\\1'\\)",
  "UPDATE `dx_lock` SET `owner`='" + LOCK_TOK + "', `ts`=\\d{1,16} WHERE `id`='" + LOCK_ID + "' AND \\(`owner`='' OR `owner` IS NULL OR `owner`='(?:" + LOCK_TOK + ")?'\\)",
  "UPDATE `dx_lock` SET `owner`='' WHERE `id`='" + LOCK_ID + "' AND `owner`='" + LOCK_TOK + "'",
  "SELECT `owner` FROM `dx_lock` WHERE `id`='" + LOCK_ID + "'",
  "INSERT INTO ax_kv \\(k, v\\) SELECT 'myorders', '\\[\\]' WHERE NOT EXISTS \\(SELECT 1 FROM ax_kv WHERE k='myorders'\\)",
  "UPDATE ax_kv SET v=" + SQL_LIT + " WHERE k='myorders' AND EXISTS \\(SELECT 1 FROM `dx_lock` WHERE `id`='myorders' AND `owner`='" + LOCK_TOK + "'\\)",
  // 0.19.409 (lib/maker.js pageHolds, every FAST create and edit): the resting engine's input claims, read only, so the page
  // never backs an order with a coin a posted on-chain trade is spending
  "SELECT coinid FROM pp_posted_inputs"
].map(p => new RegExp("^" + p + "$"));
/** kv keys the page may never write: the store's identity, the service's coin reservations, the attestation settings
 *  (0.19.406: signing stays OFF on this wallet; requiring attestations is not offered yet) and the FAST backing-coin
 *  settings (written by the app's own Dexicon Settings, main fastCoinsSave). */
const ENGINE_KEYS = ["publicId", "coinlock_held", "attest_sign", "require_attest", "legacy_fresh", "coin_max_age"];
/** Would the engine's `k LIKE 'fill_%'` read this key? "fill" in any case, then at least one more character (a superset:
 *  toLowerCase folds a little more than SQLite's ASCII-only LIKE, which only refuses more). */
const isFillKey = (k) => k.length > 4 && k.slice(0, 4).toLowerCase() === "fill";
function dexSql(q) {
  if (typeof q !== "string" || !q.trim() || q.length > 1000000) throw new Error("bad query");
  if (!SQL_OK.some(re => re.test(q))) throw new Error("that statement is not available to Dexicon's screens");
  const w = /^(?:MERGE INTO ax_kv \(k, v\) KEY\(k\) VALUES \(|DELETE FROM ax_kv WHERE k=)'((?:[^']|'')*)'(?:, '((?:[^']|'')*)'\))?$/.exec(q);
  if (w) {
    const k = w[1].replace(/''/g, "'");
    if (ENGINE_KEYS.includes(k)) throw new Error("that record is the engine's own");
    // 0.19.406: the orders store is written only by its fenced save (its store lock held), never a plain MERGE or DELETE
    if (k === "myorders") throw new Error("the orders store is written only by the engine's fenced save");
    // 0.19.406 (DexiconPro 0.2.155): the refresh's reconcileFills applies a MAKER fill_ record of any size, a negative one
    // too (a forged record of -50 would put 50 back on an order and sell it again): the page writes its own taker fills only.
    // 0.19.407: a fill record is any key the engine's `k LIKE 'fill_%'` reads: `_` is ANY one character and SQLite's LIKE
    // ignores ASCII case, so `fillZ0x…` and `FILL_0x…` are fill records too (both were written, and a live order rose 60 → 160)
    if (isFillKey(k)) { let f = null; try { f = w[2] === undefined ? null : JSON.parse(w[2].replace(/''/g, "'")); } catch (e) { f = null; }
      if (!f || typeof f !== "object" || f.role !== "taker") throw new Error("the maker's fill records are the engine's own"); }
  }
  return q;
}

function makeHost(opts = {}) {
  const emitter = new EventEmitter();
  const net = () => opts.net || require("./netfetch");   // asked for at the first call, so a test's stand-in is all that ever loads
  const tickMs = opts.tickMs || TICK_MS;
  let dropped = 0;
  const netLimit = opts.netLimitMs || NET_LIMIT_MS;
  const work = makeLane(WORK_LANE, netLimit, () => { if (dropped++ % LOW_MAX === 0) log("more than " + LOW_MAX + " refusals to takers were waiting to be sent: the oldest are dropped (a refusal carries no signature; the taker voids an unanswered take by itself)"); });
  const polls = makeLane(POLL_LANE, netLimit, () => {});
  const OWN = { noRedirect: true, ownCap: true };   // netfetch: no redirects, and none of the shared four slots (this host bounds itself)
  // A message to a relay may be as large as the protocol allows (lib/envelope.js MAX_MSG_BYTES = 256K characters): a
  // sealed take is about eight times its transaction, so netfetch's 64K default refused every take over about 7.8 KB
  // of transaction ("no relay accepted the take", after the key uses were spent). Reached only past netAllowed().
  const OWN_POST = Object.assign({ maxBody: 256 * 1024 }, OWN);
  /** One relay or price request, in its lane. A GET that asks the relay to hold (a long poll) is a POLL; all else WORK. */
  const netGet = (url, alive) => (/[?&]hold=[1-9]/.test(url) ? polls : work).push(() => (alive() ? net().fetchJson(url, OWN) : null));
  const netPost = (url, body, alive, low) => work.push(() => (alive() ? net().postText(url, body, OWN_POST) : null), low);
  let dataDir = opts.dataDir || null;
  let ctx = null, sqlShim = null, serviceHandler = null, ready = false, initPromise = null, timer = null;
  let epoch = 0;   // bumped by drop(): everything built before it is disowned
  let asideOwed = false;   // the store on disk belongs to another wallet: it is moved aside before any store is opened
  let problem = "";        // why Dexicon is not running although the node is, in plain words (status().problem)
  // THE FRAME'S TRANSACTIONS (main/dexicon-signgate.js): the ids the page created in this engine's life, the trade the
  // user last reviewed, and one queue so a transaction cannot change between the check and the signature
  let frameTx = new Map(), budget = null, frameTail = Promise.resolve(), ownCache = null;
  let busy = 0, posts = 0;  // engine commands at the node, and the txnposts among them (STOP DRAINS)
  let draining = null;     // the promise of a stop() that is waiting for the engine to finish
  let held = false;        // HOLD (0.18.116): a command that may replace the wallet is running in the node; no engine, no bridge, until release()
  let last = null;         // what the engine had open when a stop dropped it (workNow), said by activeWork while held: a held engine changes nothing
  const HELD_REPLACING = "Dexicon is stopped while the wallet is being replaced. It starts again by itself.";
  // The same hold serves the Apps tab's Freeze (0.19.117): the refusal then says so (main.js sets the reason), not "the wallet is being replaced".
  let heldReason = null;
  const heldText = () => { let why = ""; try { why = heldReason ? heldReason() : ""; } catch (e) {} return why || HELD_REPLACING; };
  // opts.signal: a SIGNING command still waiting in the process-wide queue (main/noderun.js) when its engine is
  // dropped is rejected there and never reaches the node (0.18.107)
  let runner = opts.runner || ((cmd, o) => {
    const config = require("./config"), node = require("./node-manager");
    return rpcCall(node.rpcPort(), config.rpcSecret(), cmd, Object.assign({ owner: "dexicon" }, o));   // owner: main/reserve.js
  });
  let abort = new AbortController();   // one per engine epoch: aborted by drop() (stop, invalidate, a foreign store)
  const LOG = [];

  /** The shared coin reservation (main/reserve.js): the app's own for the app's one host, a test's when it gives one, else none. */
  const registry = () => opts.reserve || (opts.appHost ? require("./reserve") : null);
  function dir() { return dataDir || path.join(app.getPath("userData"), "dexicon"); }
  let store = "";   // the store this host opened last (STORE PER WALLET, header); "" before the first engine
  const ID_RE = /^0x[0-9a-f]{128}$/;
  const legacyPath = () => path.join(dir(), "dexicon.sqlite");                      // the one name before 0.18.120
  const storeFor = (id) => path.join(dir(), "dexicon-" + id + ".sqlite");
  /** The open store's file; before any engine, the old single name when such a file is still there. */
  function storePath() { return store && path.dirname(store) === dir() ? store : legacyPath(); }
  const anyStore = () => { try { return fs.readdirSync(dir()).some(f => /^dexicon(-0x[0-9a-f]{128})?\.sqlite$/.test(f)); } catch (e) { return false; } };
  /** A dexicon.sqlite from before 0.18.120: whose is it? null = there is none; "" = it records no identity (the engine
   *  never went READY on it). Read only. Throws when the file cannot be read as a database: it is then left where it
   *  is and no engine starts (as before: a damaged store is never silently replaced). */
  async function legacyOwner() {
    if (!fs.existsSync(legacyPath())) return null;
    const old = await makeSqlShim(legacyPath());
    try { const r = old.sql("SELECT v FROM ax_kv WHERE k='publicId'"); const v = r.status && r.rows.length ? String(r.rows[0].V || "").toLowerCase() : ""; return ID_RE.test(v) ? v : ""; }
    finally { try { old._db.close(); } catch (e) {} }
  }
  /** Rename the old single file to its owner's name, once. Never over an existing store: then it is kept aside. */
  function adoptLegacy(owner, me) {
    const to = storeFor(owner || me), R = require("./restore");
    if (fs.existsSync(to)) { const kept = R.moveAside(legacyPath()); log("a Dexicon store from before 0.18.120 is kept as " + kept + " (this wallet already has " + to + ")"); return; }
    fs.renameSync(legacyPath(), to);
    log("the Dexicon store from before 0.18.120 is now " + to + (owner && owner !== me ? " (it belongs to trading identity " + owner + ", not to this wallet " + me + "; it is opened again when that wallet is back)" : ""));
  }
  function log(line) {
    const s = new Date().toISOString().slice(11, 19) + " " + String(line).replace(/^\[dexicon\]\s*/, "");
    LOG.push(s); if (LOG.length > 300) LOG.shift();
    if (!opts.quiet) console.log("[dexicon]", s.slice(9));
    emitter.emit("log", s);
    // 0.19.373: why the on-chain engine did not start goes to the node log too (main.js), not only to this ring
    if (NODE_LOG.test(String(line).replace(/^\[dexicon\]\s*/, ""))) emitter.emit("nodelog", String(line).replace(/^\[dexicon\]\s*/, ""));
  }
  let vmJsonParse = null;
  /** Replies cross into the engine's realm as its own objects (Array.isArray, instanceof inside the vm). */
  function toVm(obj) {
    try {
      if (!ctx) return obj;
      if (!vmJsonParse) vmJsonParse = require("vm").runInContext("JSON.parse", ctx);
      return vmJsonParse(JSON.stringify(obj));
    } catch (e) { return obj; }
  }

  /** https only, and only a URL under one of the engine's current relays, or the MiniDapp's price source. */
  function netAllowed(u, method, noPrice) {
    let x; try { x = new URL(String(u)); } catch (e) { return false; }
    if (x.protocol !== "https:" || x.username || x.password) return false;
    if (priceUrl(x)) return method === "GET" && !noPrice;   // read, never written; never for the page
    let relays = []; try { relays = (ctx && ctx.DX && ctx.DX.relays()) || []; } catch (e) {}
    return relays.some(r => typeof r === "string" && /^https:\/\//.test(r) && x.href.startsWith(r + "/dex/"));   // x.href: dot segments already resolved
  }
  // Written to disk at once, not after the shim's 400 ms pause: the records a crash must not lose (takes sent, fills,
  // input claims, and the resting engine's own order / pending / ladder state).
  const WRITES_NOW = /fill_|pending_takes|void_takes|mm_cross_pending|pp_posted_inputs|pending_state|maker_state|my_orders|my_coins|cancelled_coins|processor_inflight/;

  /** box.storage: this engine's store, set by init() before the engine's first event (it opens after the identity is known). */
  function buildMds(box) {
    const mine = epoch, live = () => mine === epoch, signal = abort.signal;
    return {
      minidappuid: "",
      cmd(command, cb) {
        const c = String(command);
        if (!live()) return cb(toVm({ status: false, error: "this wallet was replaced: the engine is restarting" }));
        if (/[;\r\n\u0000]/.test(c)) return cb(toVm({ status: false, error: require("./cmdverb").refuse("Dexicon", c) }));   // one command (0.19.418)
        // checkmode: the node RPC is the node's own admin interface, so the engine's WRITE-trust preflight always passes.
        if (/^checkmode\b/.test(c)) return cb(toVm({ status: true, response: { writemode: true, dblocked: false } }));
        // two-arg then(): one reply = exactly one cb call (the engine's signing lock is freed by that call and by nothing else)
        // The epoch is checked here, at entry; the signal covers what entry cannot: a signing command that is still
        // QUEUED behind another signer when the engine is dropped is never sent.
        const post = /^\s*txnpost\b/i.test(c); busy++; if (post) posts++;
        const end = (r) => { if (live()) { busy--; if (post) posts--; } cb(toVm(r)); };
        Promise.resolve().then(() => runner(c, { signal })).then(r => end(r && typeof r === "object" ? r : { status: false, error: "no reply" }),
          e => end({ status: false, error: (post && !notRun(e) ? UNANSWERED + ": " : "") + ((e && e.message) || String(e)) }));
      },
      sql(query, cb) {
        const storage = box.storage;
        if (!live() || !storage) { if (cb) cb(toVm({ status: false, error: "this wallet was replaced" })); return; }
        const r = storage.sql(String(query));
        if (/^\s*(INSERT|UPDATE|MERGE|DELETE)/i.test(String(query)) && WRITES_NOW.test(String(query))) { try { storage.flush(); } catch (e) {} }
        if (HOLD_KEYS.test(String(query)) && /^\s*(MERGE|DELETE|UPDATE|INSERT)/i.test(String(query))) syncHolds();   // COIN HOLDS: before the engine's next step
        if (cb) cb(toVm(r));
      },
      net: {
        GET(url, cb) {
          if (!live() || !netAllowed(url, "GET")) return cb(toVm({ status: false, error: "host not allowed" }));
          netGet(String(url), live).then(obj => cb(toVm(obj == null ? { status: false, error: "no reply" } : { status: true, response: obj })));
        },
        /** low (service.desktop.js reply): a refusal to a taker. It waits behind everything else and may be dropped. */
        POST(url, data, cb, low) {
          if (!live() || !netAllowed(url, "POST")) return cb(toVm({ status: false, error: "host not allowed" }));
          netPost(String(url), String(data), live, low === true).then(text => cb(toVm(text == null ? { status: false, error: "no reply" } : { status: true, response: text })));
        }
      },
      // the service's packets (STATE / ERROR / POSTED, fill, ladder) go to the screens, as MDS.comms does in the MiniDapp
      comms: { solo(message, cb) { if (live()) emitter.emit("comms", String(message)); if (cb) cb(toVm({ status: true })); } },
      notify(msg) { if (live()) emitter.emit("notify", String(msg)); },
      /** The service found that this store was written by another trading identity (service.desktop.js
       *  retireOldIdentity): it has not gone READY. The store is moved aside and an empty engine starts. */
      foreignStore(old, now) {
        if (!live()) return;
        log("WALLET CHANGED under Dexicon: the store belongs to trading identity " + old + ", this wallet is " + now + ". The store is being moved aside (never deleted); nothing was traded on it.");
        const again = !!timer;
        asideOwed = true; drop(); emitter.emit("update");
        if (again) init().catch(() => {});   // a failed move is tried again by the timer; the store is not opened before it worked
      },
      persistRecovery(cb) { cb(live() && !!box.storage && !!box.storage.flushChecked()); },
      log(msg) { log(String(msg)); },
      init(cb) { serviceHandler = cb; }
    };
  }

  function fire(event, extra) { if (serviceHandler && !draining) { try { serviceHandler(toVm(Object.assign({ event }, extra))); } catch (e) { log("handler error: " + e.message); } } }

  async function init() {
    if (held) throw new Error(heldText());
    if (ready) return;
    if (initPromise) return initPromise;
    const mine = epoch;
    initPromise = (async () => {
      fs.mkdirSync(dir(), { recursive: true });
      if (asideOwed) aside();   // throws while it cannot be moved: the engine does not start on another wallet's store
      // STORE PER WALLET (header): whose store, before any store is opened
      const owner = await legacyOwner();   // throws on a damaged dexicon.sqlite: nothing is asked of the node, nothing starts
      if (mine !== epoch) return;
      const before = serviceHandler, box = { storage: null };
      const c = createContext(buildMds(box)), handler = serviceHandler;   // the engine's code, loaded; nothing runs before "inited"
      serviceHandler = before;
      const r = await runner("seedrandom modifier:dexicon-identity-v1", { signal: abort.signal });
      if (mine !== epoch) return;   // the wallet was replaced meanwhile: drop it, write nothing
      const seed = r && r.status === true && r.pending !== true && r.response ? String(r.response.seedrandom || "") : "";
      if (!/^0x[0-9A-Fa-f]{64}$/.test(seed)) throw new Error("this wallet's trading identity could not be read from the node (" + ((r && (r.error || r.message)) || "no derived seed: is the node locked?") + ")");
      const me = String(c.AX.identity.fromSeed(seed, c.IDENTITY_CONTEXT).publicId()).toLowerCase();
      if (!ID_RE.test(me)) throw new Error("the engine gave no trading identity");
      if (owner !== null) adoptLegacy(owner, me);
      const shim = await makeSqlShim(storeFor(me), log);
      if (mine !== epoch) return;
      box.storage = sqlShim = shim; store = storeFor(me);
      ctx = c; serviceHandler = handler;
      ready = true;
      syncHolds();   // what the store already says is held, before the engine's first event
      fire("inited");
    })().catch(e => { if (mine === epoch) { initPromise = null; ready = false; ctx = null; sqlShim = null; serviceHandler = null; } if (lastInitError !== e.message) { lastInitError = e.message; log("init failed: " + e.message); } throw e; });
    return initPromise;
  }
  let lastInitError = "";
  /** Move the store aside under its dated name (main/restore.js moveAside; never deleted). Returns the kept path, ""
   *  when there was no file. Throws, with `problem` set, while the move fails: asideOwed stays, so nothing opens it. */
  function aside() {
    try {
      const kept = require("./restore").moveAside(storePath());   // the store this host had open; before any engine, an old dexicon.sqlite
      asideOwed = false; problem = "";
      if (kept) log("the old wallet's Dexicon store is kept as " + kept);
      return kept;
    } catch (e) {
      problem = "The old wallet's Dexicon store could not be moved aside (" + e.message + "), so Dexicon is not running: it must not trade on another wallet's records. Free the file " + storePath() + " (close what holds it, or check the folder's permissions); Dexicon tries again by itself.";
      throw new Error(problem);
    }
  }
  /** Disown the engine: its late callbacks reach neither the node nor a store (epoch), what it wrote is on disk. */
  function drop() {
    epoch++;
    abort.abort(); abort = new AbortController();   // queued signers of the dropped engine are never sent
    flush();
    ctx = null; sqlShim = null; serviceHandler = null; ready = false; initPromise = null; vmJsonParse = null; lastTip = 0; last = null;
    frameTx = new Map(); budget = null; ownCache = null; lists = null; listsFresh = false; intents = [];
    busy = 0; posts = 0;   // the dropped engine's late answers are counted by nobody (its `end` still runs: see below)
    const R = registry(); if (R) R.releaseOwner("dexicon");   // its unfinished builds died with it; posted coins and live orders' coins stay held
  }

  // NEWBLOCK for the RESTING engine (the node pushes it to a MiniDapp; here the timer looks for a new tip)
  let lastTip = 0;
  function blockWatch() {
    Promise.resolve().then(() => runner("block")).then(r => { const t = Number(r && r.response && r.response.block) || 0; if (t > lastTip) { lastTip = t; fire("NEWBLOCK"); emitter.emit("update"); } }, () => {});
  }
  /** The trading identity's seed for the page, derived here in the main process (the node's one-way derivation, as
   *  the service's own). It is returned to main.js only, which puts it into the page's sandboxed frame and nowhere
   *  else: it never travels as an IPC answer, so the app's own window never holds it. Throws when it cannot be read. */
  async function identitySeed() {
    if (!ready) throw new Error("Dexicon is still starting");
    const r = await runner("seedrandom modifier:dexicon-identity-v1", { signal: abort.signal });
    const v = r && r.status === true && r.pending !== true && r.response ? String(r.response.seedrandom || "") : "";
    if (!/^0x[0-9A-Fa-f]{64}$/.test(v)) throw new Error((r && (r.error || r.message)) || "the node gave no derived seed (is it locked?)");
    return v;
  }

  let startedAt = 0;
  /** Start with the node (main.js calls this once the node is "running": after the wallet exists and the key-mode
   *  gate has passed). Nothing is sent to the node before that. */
  function start() {
    if (held || timer) return Promise.resolve();
    if (draining) return draining.then(start);   // the node is back before the last engine had finished
    startedAt = Date.now(); last = null;   // a new engine: what the last one had open is read from it again
    timer = setInterval(() => { if (!ready) { init().catch(() => {}); return; } fire("MDS_TIMER_10SECONDS"); blockWatch(); }, tickMs);   // a failed init is tried again
    if (timer.unref) timer.unref();
    return init().then(() => { if (timer) blockWatch(); }, () => {});
  }
  /** Stop with the node: no timer, no block watch and no new event at once; the store written out; and the engine
   *  itself dropped once what it had in flight has ended (STOP DRAINS, header). The engine holds an identity derived
   *  from the node that just stopped; the node that starts next may hold another wallet (a restore, a resync, another
   *  data folder), so the next start() builds a new engine that derives it again and checks the store against it.
   *  Returns a promise: resolved when the engine is dropped. */
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (draining) return draining;
    if (!(ctx || initPromise)) { flush(); return Promise.resolve(); }
    flush();
    abort.abort();   // 0.18.107 still holds: a signer of this engine that is only QUEUED is never sent. What is AT the node ends, with what follows it.
    const mine = epoch, t0 = Date.now(), bound = opts.drainMs || DRAIN_MS;
    draining = (async () => {
      // quiet: nothing at the node and nothing in the WORK lane (the reply to the taker, the republished order), three looks running
      for (let quiet = 0; quiet < 3 && mine === epoch;) {
        await new Promise(r => setTimeout(r, 40));
        quiet = busy || work.active() || work.waiting() ? 0 : quiet + 1;
        if (Date.now() - t0 > bound && !posts) { if (quiet < 3) log("stopping: the engine was still working after " + Math.round(bound / 1000) + " s; no txnpost is unanswered, so it is dropped now"); break; }
      }
      draining = null;
      if (mine === epoch) { const was = workNow(); drop(); last = was; emitter.emit("update"); }
    })();
    emitter.emit("update");
    return draining;
  }
  function flush() { try { if (sqlShim) sqlShim.flush(); } catch (e) {} }

  // COIN HOLDS (0.18.145, docs/COIN_RESERVATION.md). A FAST order locks nothing on the chain: it only NAMES its backing
  // coins, and the engine keeps them from its own other orders (lib/maker.js coinsBackingOthers) and from a second take
  // (service.desktop.js lockCoins). Nothing kept them from AtomiX, PandaPools or a wallet send. The engine is not
  // edited: its own records are read here and mirrored into the shared reservation, whenever it writes them and at
  // every sweep. Held: the coins of every live order that has not expired (`myorders`), and this wallet's own coins in
  // takes sent and not yet answered, or being voided (`pending_takes`, `void_takes`, field `mine`: a signed take has no
  // expiry, and the maker can post it until one of those coins is spent).
  const HOLD_KEYS = /'(?:myorders|pending_takes|void_takes)'/;
  /** [{ coinid, why, until }] from the open store; null when it cannot be said now (no store, or the table is not made yet). */
  function coinHolds() {
    if (!sqlShim) return null;
    const out = [], hex = /^0x[0-9A-Fa-f]{64}$/;
    try {
      const kv = (k, empty) => { const r = sqlShim.sql("SELECT v FROM ax_kv WHERE k='" + k + "'"); if (!r.status) throw new Error(r.error); return r.rows.length ? JSON.parse(r.rows[0].V || empty) || JSON.parse(empty) : JSON.parse(empty); };
      for (const o of kv("myorders", "[]")) if (o && o.status === "live") for (const c of (o.coins || [])) if (hex.test(String(c))) out.push({ coinid: String(c), why: "a live Dexicon order", until: Number(o.expiry) > 0 ? Number(o.expiry) * 1000 : 0 });
      const takes = (k, why) => { const all = kv(k, "{}"); for (const id of Object.keys(all)) for (const c of ((all[id] && all[id].mine) || [])) if (hex.test(String(c))) out.push({ coinid: String(c), why }); };
      takes("pending_takes", "a Dexicon take that has not been answered yet");
      takes("void_takes", "a Dexicon take that is being voided");
    } catch (e) { return null; }
    return out;
  }
  function syncHolds() { const R = registry(), l = R && coinHolds(); if (l) { try { R.setHolds("dexicon", l); } catch (e) {} } }
  /** HOLD: stopped, and not started again by a node status, the timer or a screen until release(). The store stays. */
  function hold() { if (!held) { held = true; log("held: a command that may replace the wallet is about to run"); } return stop(); }
  function release() { held = false; }   // main.js starts it again when the node is running
  /** GATE (0.19.119, the Apps tab's Freeze): nothing NEW from a screen or the page from now on, while the engine and its
   *  store stay as they are, so that what is in flight can be read before it is decided whether to stop. release() lifts it. */
  function gate() { if (!held) { held = true; log("held: Dexicon is about to be frozen, if nothing is in flight"); } }

  /**
   * The wallet under the app was replaced (main/restore.js): the identity (seedrandom of the OLD seed), the orders it
   * signed and the fills it recorded belong to the old wallet. The store is MOVED ASIDE as
   * dexicon.sqlite-legacy-keys-YYYYMMDD, never deleted, and the engine starts again empty for the new wallet.
   * Returns the kept file's path ("" when there was none). Called by the MAIN process (main.js walletReplaced, from
   * node-manager's runResync) while the node is stopped, with hold: the engine then starts with the node, not before.
   * If the move fails this throws, and the move stays owed: no later start opens the store until it has worked.
   */
  function invalidate(o) {
    const again = !!timer && !(o && o.hold);
    if (timer) { clearInterval(timer); timer = null; }
    drop();                        // disown the old context and any init still opening the old store, BEFORE the move
    asideOwed = true;
    emitter.emit("update");
    let kept = "";
    try { kept = aside(); }
    catch (e) { log("wallet replaced: " + e.message); if (again) start(); throw e; }
    if (again) start();
    return kept;
  }

  const DX = () => { if (!ctx || !ctx.DX) throw new Error("Dexicon is still starting"); return ctx.DX; };
  const plain = (v) => JSON.parse(JSON.stringify(v));   // out of the engine's vm realm

  // No store yet is a fresh installation. An existing unopened or unreadable store could hold trades.
  function basicHistory() {
    if (sqlShim) return sqlShim.sql("SELECT k, v FROM ax_kv WHERE k IN ('myorders','activity')");
    try {
      const exists = fs.readdirSync(dir()).some(f => /^dexicon(-0x[0-9a-f]{128})?\.sqlite$/.test(f));
      return { status: !exists, opening: exists && !problem, rows: [] };
    } catch (e) { return { status: e.code === "ENOENT", rows: [] }; }
  }
  function status() {
    // epoch: which engine this is. The screens' hidden page frame belongs to one engine and is remade when it changes.
    const s = { version: ENGINE_VERSION, started: !!timer, problem, epoch, ready: false, restingReady: false, restingWhy: "", publicId: null, block: 0, relays: [],
      price: { mid: 0, ageMs: null, label: "", source: "" }, log: LOG.slice(-20) };
    try {
      if (!ctx || !ctx.DX || draining) return s;   // draining: this engine takes nothing new and is about to go
      s.ready = !!ctx.DX.ready(); s.restingReady = !!ctx.DX.restingReady(); s.restingWhy = s.restingReady ? "" : String(ctx.DX.restingWhy() || ""); s.publicId = s.ready ? String(ctx.DX.publicId()) : null;
      s.block = ctx.DX.block(); s.relays = plain(ctx.DX.relays());
      const P = ctx.PandaPrice, age = P.ageMs();
      // source: the engine's own field (lib/ladder.js feed): "MEXC", or "MEXC via CoinGecko" when the last read was the fallback
      s.price = { mid: P.mid(), ageMs: age >= Number.MAX_SAFE_INTEGER ? null : age, label: String(P.stateLabel()), source: P.mid() > 0 ? String(P.source || "MEXC") : "" };
    } catch (e) {}
    return s;
  }
  /** FAST + on-chain + pool levels, each source apart, `ours` / `mine` marked (service.desktop.js mergedBook). */
  function book() { try { return ctx && ctx.DX && ctx.DX.ready() ? JSON.parse(ctx.DX.book()) : null; } catch (e) { return null; } }
  /** this node's own on-chain orders + those waiting for a block */
  function mine() { try { return ctx && ctx.DX ? JSON.parse(ctx.DX.mine()) : { orders: [], pending: [] }; } catch (e) { return { orders: [], pending: [] }; } }

  /**
   * What a wallet replacement would strand (main/restore.js activeWorkList): this node's on-chain orders (only the old
   * wallet's keys can cancel or collect them), placements still waiting for a block, and takes sent but not yet
   * answered (voiding one spends a coin of the old wallet). FAST orders are not listed: they are signed offers with no
   * coin locked, and they lapse on the relays by themselves. Not booted: { ready:false, hasStore }.
   */
  // Takes awaiting an answer (signed and sent, not yet co-signed; or being voided): the page's own records, which it
  // writes BEFORE it sends. Read from the store, so they are counted whether or not any screen is open.
  const kv = (k) => { const r = sqlShim.sql("SELECT v FROM ax_kv WHERE k='" + k + "'"); if (!r.status) throw new Error(r.error); return r.rows.length ? JSON.parse(r.rows[0].V || "{}") || {} : {}; };
  const takes = () => Object.keys(kv("pending_takes")).length + Object.keys(kv("void_takes")).length;
  // 0.18.142: fills of this node's orders whose txnpost was never answered (service.desktop.js POST UNANSWERED): the
  // chain decides which way they went, and the engine can only read that while it runs. For the Quit and Shutdown warnings.
  // 0.19.436: only the records the engine itself settles (service.desktop.js settleFills since 0.19.425: its OWN unanswered record, role
  // maker under a fill_unanswered_ key with its unanswered id and a plain positive fill). Any fill_% record saying "unknown" was counted,
  // so one the page wrote, which nothing ever settles, kept the Quit warning and the Freeze blocker on for good.
  const UNANSWERED_ID = /^0x0{48}[0-9a-f]{16}$/;
  const unknown = () => { const r = sqlShim.sql("SELECT k, v FROM ax_kv WHERE k LIKE 'fill_%'"); if (!r.status) throw new Error(r.error); return r.rows.filter(x => { try { const f = JSON.parse(x.V || x.v || "{}");
    return f.status === "unknown" && f.role === "maker" && String(x.K || x.k).indexOf("fill_unanswered_") === 0 && UNANSWERED_ID.test(String(f.applied)) && /^\d+(\.\d+)?$/.test(String(f.filled)) && /[1-9]/.test(String(f.filled)); } catch (e) { return false; } }).length; };
  /** The ready answer, read now from the running engine and its store, unswallowed; null when it cannot be said whole. Kept by a
   *  stop (last): a held engine does nothing, so what it had open when it stopped is what it has open until it runs again. */
  function workNow() {
    if (!sqlShim || !ctx || !ctx.DX || !ctx.DX.restingReady()) return null;
    try { const m = JSON.parse(ctx.DX.mine()); return { orders: m.orders.map(o => String(o.coinid)), pending: m.pending.length, takes: takes(), unknown: unknown() }; } catch (e) { return null; }
  }
  async function activeWork() {
    if (!ctx || !ctx.DX || !ctx.DX.restingReady()) {
      const w = { ready: false, hasStore: anyStore(), waitedMs: timer && startedAt ? Date.now() - startedAt : 0 };   // waitedMs: main/restore.js lets the user go on after two minutes of this
      if (sqlShim && ctx && ctx.DX && ctx.DX.ready()) { try { w.takes = takes(); w.unknown = unknown(); } catch (e) {} }   // the FAST half is up: its takes are known even while the chain is still being read
      if (held && last && !ctx) w.last = last;   // held and dropped: what it had open when it stopped (main/restore.js heldRead, for a flow of the app's own that stopped it)
      return w;
    }
    const m = mine();
    return { ready: true, orders: m.orders.map(o => String(o.coinid)), pending: m.pending.length, takes: takes(), unknown: unknown() };
  }

  // A PAGE newscript NEVER TOUCHES ONE OF THIS WALLET'S OWN ADDRESSES (0.19.428, full review 23 Nov: MAJOR; as DexiconPro
  // 0.2.183). `newscript` REPLACES the node's row for a script's address (simple:false, key 0x00, the caller's trackall): a
  // page newscript of `RETURN SIGNEDBY(<one of our keys>)` turned our own address into an untracked one, and its coins left
  // the balance until a seed restore. Refused when the script names one of this wallet's own keys (any 32-byte literal) or
  // IS one of our tracked scripts (a pool covenant: same text = same address). `keys` is kept 60 s and read again at once
  // when a simple row names a key it does not hold; either list unreadable → refused, nothing registered.
  // ONE short-lived read of this wallet's own `scripts` and `keys` (0.19.437), shared by the page newscript guard and the signing check
  // (frameCheck). A take sends up to 32 newscripts and each read `scripts` again. A whole read is kept LISTS_MS; it is dropped when the
  // page itself reads `scripts` or `getaddress` (how a page can learn a key this wallet has just made), and read again when a simple row
  // names a key the kept list does not hold. When a read fails, the last whole one serves for LISTS_STALE_MS, as the keys did before.
  const LISTS_MS = 5000, LISTS_STALE_MS = 60000;
  let lists = null, listsFresh = false;
  async function ownLists(fresh, opts) {
    if (!fresh && lists && listsFresh && Date.now() - lists.at <= LISTS_MS) return lists;
    const scripts = await runner("scripts", opts), keys = await runner("keys", opts);
    const whole = scripts && scripts.status === true && Array.isArray(scripts.response) && keys && keys.status === true && keys.response && Array.isArray(keys.response.keys) && keys.response.keys.length > 0;
    if (whole) { lists = { scripts, keys, at: Date.now() }; listsFresh = true; return lists; }
    return { scripts, keys, at: Date.now(), partial: true };
  }
  async function notOurScript(c) {
    const m = /script:"([^"]*)"/.exec(c), script = m ? m[1] : null;
    if (script == null) throw new Error("no script");
    const read = async (fresh) => {
      let L = null; try { L = await ownLists(fresh); } catch (e) { L = null; }
      if ((!L || L.partial) && lists && Date.now() - lists.at <= LISTS_STALE_MS) L = lists;
      if (!L || L.partial) return null;
      return { rows: L.scripts.response, keys: new Set(L.keys.response.keys.map((k) => String((k && k.publickey) || "").toLowerCase()).filter(Boolean)) };
    };
    let w = await read(false);
    if (w && w.rows.some((r) => r && r.simple === true && /^0x[0-9A-Fa-f]{64}$/.test(String(r.publickey || "")) && !w.keys.has(String(r.publickey).toLowerCase()))) w = await read(true);
    if (!w || !w.keys.size) throw new Error("this wallet's own keys and scripts could not be read, so no script is registered from the Dexicon page now");
    for (const x of script.matchAll(/0x([0-9A-Fa-f]+)/g)) if (x[1].length === 64 && w.keys.has(x[0].toLowerCase())) throw new Error("that script names one of this wallet's own keys (" + x[0] + "): registering it would hide your own coins");
    const mine = w.rows.find((r) => r && r.track === true && r.script === script);
    if (mine) throw new Error("that script is one of this wallet's own (address " + mine.address + "): registering it again would hide your own coins");
  }
  // ---- the command bridge: what a Dexicon screen (the MiniDapp page's MDS) may ask for ----
  function pageCmd(command) {
    const c = dexCommand(command);
    if (/^checkmode\b/.test(c)) return Promise.resolve({ status: true, response: { writemode: true, dblocked: false } });
    const signal = abort.signal;   // the page's take, queued behind another signer when the engine is dropped, is not sent either
    let fwd = c;   // what reaches the node: a transaction of the frame's goes under its own page-only id (below)
    const send = () => Promise.resolve().then(() => runner(fwd, { signal })).then(r => (r && typeof r === "object" ? r : { status: false, error: "no reply" }), e => ({ status: false, error: (e && e.message) || String(e) }));
    const verb = require("./cmdverb").verbs(c)[0];   // one reading only: dexCommand refused any other
    if (verb === "scripts" || verb === "getaddress") listsFresh = false;   // the page may now know a key made since the kept read: the next guard reads again
    if (verb === "newscript") return notOurScript(c).then(send, (e) => { const why = (e && e.message) || String(e); log("REFUSED from the Dexicon page: `newscript` — " + why); return { status: false, error: "Refused by the app: " + why + ". Nothing was registered." }; });
    if (!/^txn/.test(verb) || verb === "txnview") return send();   // reads; txnview decodes hex and touches no transaction
    // ---- a transaction of the frame's (header of main/dexicon-signgate.js) ----
    const refuse = (why) => { log("REFUSED from the Dexicon page: `" + verb + "` — " + why); return Promise.resolve({ status: false, error: "Refused by the app's signing check: " + why + ". Nothing was signed." }); };
    const m = FRAME_TXN[verb] && FRAME_TXN[verb].exec(c.trim());
    if (!m) return refuse("not one of the transaction commands the page builds a trade with");
    // 0.19.228: the frame's transaction ids live under a page-only prefix at the node (PAGE_TX + the page's id), so the page
    // can never name a transaction of the engine, the ladder (sp…), maker (dm…, rl…), Vestr (vc…) or anyone else; and one
    // is registered only once the node has created it (a refused duplicate id registered before, and was then usable).
    const id = m[1], mine = epoch, nodeId = PAGE_TX + id;
    fwd = c.trim().replace(new RegExp("^(" + verb + " id:)" + id + "(?= |$)"), "$1" + nodeId);
    const step = async () => {
      if (mine !== epoch) return { status: false, error: "this wallet was replaced: the engine is restarting" };
      if (verb === "txncreate") {
        if (frameTx.has(id)) return refuse("transaction id " + id + " is already in use");
        const r = await send(); if (r && r.status === true && mine === epoch) frameTx.set(id, { counted: "0" });
        return r;
      }
      if (!frameTx.has(id)) return refuse("transaction " + id + " was not created by the page in this session");
      if (verb === "txndelete") { const r = await send(); frameTx.delete(id); return r; }
      if (verb !== "txnsign" && verb !== "txnpost") return send();
      const v = await frameCheck(id, verb === "txnpost", nodeId);
      if (mine !== epoch) return { status: false, error: "this wallet was replaced: the engine is restarting" };
      if (!v.ok) return refuse(v.why + " (transaction " + id + ")");
      if (v.kind === "take") {   // counted once per transaction, however many keys sign it
        const F = ctx.AX.fill, rec = frameTx.get(id);
        budget.left = F.d(budget.left).plus(F.d(rec.counted)).minus(F.d(v.minima)).toFixed(); rec.counted = v.minima;
      }
      return send();
    };
    // one at a time: a txnoutput sent while a txnsign is being checked waits for that signature
    const out = frameTail.then(step, step); frameTail = out.catch(() => {});
    return out.catch(e => ({ status: false, error: (e && e.message) || String(e) }));
  }
  /** What the NODE holds under that id, checked by the rules of main/dexicon-signgate.js. Never throws. */
  async function frameCheck(id, post, nodeId) {
    try {
      const F = ctx && ctx.AX && ctx.AX.fill; if (!F) return { ok: false, why: "Dexicon is still starting" };
      const signal = abort.signal;
      const t = await runner("txnlist id:" + (nodeId || PAGE_TX + id), { signal });
      const txn = t && t.status === true && t.response && t.response.transaction;
      if (!txn) return { ok: false, why: "the node could not show the transaction (" + ((t && (t.error || t.message)) || "no reply") + ")" };
      const rec = frameTx.get(id), b = budget && Object.assign({}, budget, { left: F.d(budget.left).plus(F.d(rec ? rec.counted : "0")).toFixed() });
      const orders = () => { try { return plain(ctx.RELAY ? ctx.RELAY.orders() : []); } catch (e) { return []; } };
      const own = async (fresh) => { if (fresh || !ownCache) { const L = await ownLists(fresh, { signal }); ownCache = signgate.ownAddresses(L.scripts, L.keys); } return ownCache; };
      let v = signgate.check({ txn, own: await own(false), orders: orders(), budget: b, post, now: Date.now(), F });
      if (v.ok) return v;
      // A refusal may only mean that this side is behind: a new wallet address, or an order the page has heard of and
      // the service has not read yet (it reads one relay every 10 s). Both are read again, once, before it stands.
      if (ctx.RELAY && ctx.RELAY.relays) for (let i = 0; i < ctx.RELAY.relays.length; i++) await new Promise(res => { let done = false; const end = () => { if (!done) { done = true; res(); } }; setTimeout(end, 5000); try { ctx.RELAY.pollBook(0, end); } catch (e) { end(); } });
      v = signgate.check({ txn, own: await own(true), orders: orders(), budget: b, post, now: Date.now(), F });
      return v;
    } catch (e) { return { ok: false, why: "the check itself failed (" + ((e && e.message) || e) + ")" }; }
  }
  /** The app's own window says what the user has just reviewed on the Trade screen (renderer/dexicon-ui.js submit):
   *  side, limit price, amount. The frame cannot send this (renderer/dexicon-core.js bridgeCall forwards only its five
   *  ops), so it is the one statement of intent the signing check can rest on. A new review replaces the last. */
  function pageReviewed(a) {
    const num = /^[0-9]{1,30}(\.[0-9]{1,30})?$/;
    if (!a || typeof a.buy !== "boolean" || !num.test(String(a.price)) || !num.test(String(a.amount))) throw new Error("bad review");
    budget = { buy: a.buy, price: String(a.price), left: String(a.amount), until: Date.now() + signgate.BUDGET_MS };
    for (const rec of frameTx.values()) rec.counted = "0";
    return { status: true };
  }
  // ---- what the page may make the engine sign: only what the user confirmed in the app's OWN window (0.19.231) ----
  // The page is hidden and driven by the native screens. A packet that makes the engine sign (LIMIT, EDIT, SPLIT, MAKER_*,
  // CONSOLIDATE, LADDER, a CROSS_REVIEW release) and a write of a key that steers it (mm_config, mm_cross_ack, relays,
  // mxusd_tokenid) is let through only (a) against a fresh intent the native chrome recorded when the user confirmed it
  // (op "intent": the frame's bridge cannot send it), or (b) after a main-process question naming what it is. Cancels of
  // the user's own orders, MAKER_WITHDRAW and REFRESH pass: they move nothing to anyone else.
  let intents = [];
  const INTENT_MS = 120000, INTENT_TYPES = ["LIMIT", "EDIT", "KV"];
  const STEER_KEYS = ["mm_config", "mm_cross_ack", "relays", "mxusd_tokenid"];
  const decEq = (a, b) => { try { return /^[0-9]{1,30}(\.[0-9]{1,30})?$/.test(String(a)) && /^[0-9]{1,30}(\.[0-9]{1,30})?$/.test(String(b)) && ctx.AX.fill.d(String(a)).eq(ctx.AX.fill.d(String(b))); } catch (e) { return false; } };
  function pageIntent(a) {
    const num = /^[0-9]{1,30}(\.[0-9]{1,30})?$/;
    if (!a || !INTENT_TYPES.includes(a.type)) throw new Error("bad intent");
    const i = { type: a.type, until: Date.now() + INTENT_MS };
    if (a.type === "LIMIT") { if (typeof a.buy !== "boolean" || !num.test(String(a.price)) || !num.test(String(a.amount))) throw new Error("bad intent"); Object.assign(i, { buy: a.buy, price: String(a.price), amount: String(a.amount) }); }
    if (a.type === "EDIT") { if (!/^0x[0-9A-Fa-f]{64}$/.test(String(a.coinid)) || !num.test(String(a.price))) throw new Error("bad intent"); Object.assign(i, { coinid: String(a.coinid).toLowerCase(), price: String(a.price) }); }
    if (a.type === "KV") { if (!STEER_KEYS.includes(a.key)) throw new Error("bad intent"); i.key = a.key; }
    intents = intents.filter(x => x.until > Date.now()).concat(i).slice(-8);
    return { status: true };
  }
  function takeIntent(pred) {
    const now = Date.now(); intents = intents.filter(x => x.until > now);
    const k = intents.findIndex(pred); if (k < 0) return false;
    intents.splice(k, 1); return true;
  }
  async function askNative(title, detail) {
    const ask = opts.confirm || confirmFn;
    if (typeof ask !== "function") return false;
    try { return (await ask(title, detail)) === true; } catch (e) { return false; }
  }
  const NOT_CONFIRMED = "Refused: the Exchange page asked for something that was not confirmed in the app's own window. Nothing was signed.";
  /** "" = this page write may go on; else why it is refused. A write that steers the engine needs an intent or a question. */
  async function steerWrite(q) {
    const m = /^(MERGE INTO ax_kv \(k, v\) KEY\(k\) VALUES \(|DELETE FROM ax_kv WHERE k=)'((?:[^']|'')*)'(?:, '((?:[^']|'')*)'\))?/i.exec(q);
    if (!m) return "";
    const key = m[2].replace(/''/g, "'"), value = m[3] == null ? null : m[3].replace(/''/g, "'");
    if (!STEER_KEYS.includes(key)) return "";
    if (key === "mm_config" && value != null) { let c = null; try { c = JSON.parse(value); } catch (e) { c = null; } if (c && c.enabled !== true) return ""; }   // a stopped maker signs nothing
    if (takeIntent(x => x.type === "KV" && x.key === key)) return "";
    const L = require("./lang");
    const ok = await askNative(L.t("Allow this change to Dexicon?"), value == null ? L.t("The Exchange page wants to clear {key}.\n\nAllow it only if you just made this change yourself.", { key })
      : L.t("The Exchange page wants to set {key} to:\n\n{value}\n\nAllow it only if you just made this change yourself.", { key, value }));
    if (ok && key === "mm_config") intents = intents.concat({ type: "LADDER", until: Date.now() + INTENT_MS });   // its wake-up goes with it
    return ok ? "" : NOT_CONFIRMED;
  }
  async function pageSql(query) {
    let q; try { q = dexSql(query); } catch (e) { log("refused SQL from a screen (" + e.message + "): " + String(query).slice(0, 80)); throw e; }
    if (!sqlShim) throw new Error("Dexicon is still starting");
    const steer = await steerWrite(q); if (steer) { log("REFUSED a page write of a key that steers the engine: " + String(query).slice(0, 120)); throw new Error(steer); }
    if (!sqlShim) throw new Error("Dexicon is still starting");
    const r = sqlShim.sql(q);
    if (/^\s*(INSERT|UPDATE|MERGE|DELETE)/i.test(q) && WRITES_NOW.test(q)) { try { sqlShim.flush(); } catch (e) {} }
    if (HOLD_KEYS.test(q) && /^\s*(MERGE|DELETE|UPDATE|INSERT)/i.test(q)) syncHolds();   // the page writes its takes (pending_takes, void_takes) and, since 0.19.406, its orders (the fenced UPDATE) through here
    return r;
  }
  /** a page MDS.comms.solo → the service's MDSCOMMS event. Only the page's own two origins. */
  async function pageComms(message) {
    if (typeof message !== "string" || message.length > 100000) throw new Error("bad message");
    let p = null; try { p = JSON.parse(message); } catch (e) { p = null; }
    if (!p || (p.origin !== "ui" && p.origin !== "dexicon") || typeof p.type !== "string") throw new Error("bad message");
    DX();   // not booted: say so instead of dropping the packet
    const d = p.data && typeof p.data === "object" ? p.data : {};
    const free = (p.origin === "ui" && ["CANCEL", "CANCEL_ALL", "MAKER_WITHDRAW", "REFRESH"].includes(p.type)) || (p.origin === "dexicon" && p.type === "CROSS_REVIEW" && !d.release);
    if (!free) {
      let ok = false;
      if (p.origin === "ui" && p.type === "LIMIT") ok = takeIntent(x => x.type === "LIMIT" && x.buy === !!d.buy && decEq(x.price, d.price) && decEq(x.amount, d.minima));
      else if (p.origin === "ui" && p.type === "EDIT") ok = takeIntent(x => x.type === "EDIT" && x.coinid === String(d.coinid || "").toLowerCase() && decEq(x.price, d.price));
      else if (p.origin === "dexicon" && p.type === "LADDER") ok = takeIntent(x => x.type === "LADDER");
      if (!ok && ["SPLIT", "MAKER_SAVE", "MAKER_PUBLISH", "MAKER_APPLY", "CONSOLIDATE", "CROSS_REVIEW", "LADDER"].includes(p.type))
        ok = await askNative(require("./lang").t("Allow this Dexicon action?"), require("./lang").t("The Exchange page asks your node to act: {type}\n\n{data}\n\nYour node may sign for it. Allow it only if you just asked for this yourself.", { type: p.type, data: JSON.stringify(d) }));
      if (!ok) { log("REFUSED a page packet with no confirmation in the app's own window: " + p.origin + " " + p.type); throw new Error(NOT_CONFIRMED); }
    }
    fire("MDSCOMMS", { data: { public: false, message } });
    return { status: true };
  }
  /** The page's relay transport (its XMLHttpRequest, renderer/dexicon/mds.js): only a URL under one of the engine's
   *  current relays, https, no redirects. Not the price host: the page asks no exchange for anything. The reply is
   *  text, as an XMLHttpRequest gives it. */
  function pageNet(a) {
    const method = a && a.method === "POST" ? "POST" : "GET", url = String((a && a.url) || "");
    if (!ready || !netAllowed(url, method, true)) return Promise.resolve({ status: false, error: "host not allowed" });
    const mine = epoch, alive = () => mine === epoch;   // the page's take carries a signature: WORK lane, never low, never dropped
    const asked = method === "POST" ? netPost(url, String(a.body == null ? "" : a.body), alive, false) : netGet(url, alive).then(o => (o == null ? null : JSON.stringify(o)));
    return asked.then(text => (text == null ? { status: false, error: "no reply" } : { status: true, response: String(text) }));
  }
  /** The one entry for the screens: { op: "cmd", command } | { op: "sql", query } | { op: "comms", message } | { op: "net", method, url, body }
   *  | { op: "reviewed", buy, price, amount } (the native Trade screen only). */
  /** A call that says which engine it is for (the page frame's: renderer/dexicon-ui.js adds Page.epoch) is refused
   *  when that engine is no longer the one running (0.18.121). A frame can outlive its engine by a moment, and its
   *  commands then met the NEXT engine: another wallet's, after a restore. */
  function checkEpoch(a) { if (a && a.epoch != null && a.epoch !== epoch) throw new Error("this page belongs to a Dexicon engine that has stopped. Nothing was done."); }
  async function command(a) {
    if (held) throw new Error(heldText());   // the page's own txnsign / txnpost included
    checkEpoch(a);
    const op = a && a.op;
    if (op === "cmd") return pageCmd(a.command);
    if (op === "sql") return pageSql(a.query);
    if (op === "comms") return pageComms(a.message);
    if (op === "net") return pageNet(a);
    if (op === "reviewed") return pageReviewed(a);
    if (op === "intent") { if (a.epoch != null) throw new Error("bad intent"); return pageIntent(a); }   // the native chrome only (no epoch: the frame's calls carry one, and its bridge never forwards this op)
    throw new Error("unknown Dexicon op");
  }

  // ---- FAST backing coins (Dexicon 0.0.101-0.0.122): kv legacy_fresh and coin_max_age, read and written as the engine reads
  // them (lib/maker.js legacyOn / maxAgeOf: unset legacy_fresh = ON; coin_max_age 1..900, empty = 900). The app's own
  // Dexicon Settings write them here; the page may not (dexSql ENGINE_KEYS). From DexiconPro main/dexicon.js fastCoins. ----
  const kvRead = (k) => { const r = sqlShim.sql("SELECT v FROM ax_kv WHERE k='" + k + "'"); if (!r.status) throw new Error(r.error || "the store could not be read"); return r.rows.length ? String(r.rows[0].V || "") : ""; };
  function fastCoins() {
    if (!sqlShim || !ctx || !ctx.AX || !ctx.AX.maker) throw new Error("Dexicon is still starting");
    const M = ctx.AX.maker, raw = kvRead("coin_max_age");
    return { legacyFresh: !!M.legacyOn(kvRead("legacy_fresh")), coinMaxAge: raw ? String(M.maxAgeOf(raw)) : "", maxAgeLimit: M.COIN_MAX_AGE };
  }
  /** { legacyFresh?: boolean, coinMaxAge?: "" | whole blocks 1..900 } → fastCoins(). Only the fields given are written. */
  function fastCoinsSave(input) {
    if (held) throw new Error(heldText());
    if (!sqlShim || !ctx || !ctx.AX || !ctx.AX.maker) throw new Error("Dexicon is still starting");
    const has = (k) => input && input[k] !== undefined, max = ctx.AX.maker.COIN_MAX_AGE;
    if (!has("legacyFresh") && !has("coinMaxAge")) throw new Error("nothing to save");
    if (has("legacyFresh") && typeof input.legacyFresh !== "boolean") throw new Error("legacyFresh must be true or false");
    const age = !has("coinMaxAge") || input.coinMaxAge === null ? "" : String(input.coinMaxAge).trim();
    if (age !== "" && !(/^\d{1,4}$/.test(age) && Number(age) >= 1 && Number(age) <= max)) throw new Error("The coin max age is a whole number of blocks from 1 to " + max + ", or empty for " + max + ".");
    const put = (k, v) => { const r = sqlShim.sql("MERGE INTO ax_kv (k, v) KEY(k) VALUES ('" + k + "', '" + v + "')"); if (!r.status) throw new Error(r.error || "not saved"); };
    if (has("legacyFresh")) put("legacy_fresh", input.legacyFresh ? "1" : "0");
    if (has("coinMaxAge")) put("coin_max_age", age);
    flush();
    return fastCoins();
  }

  let confirmFn = null;   // main.js: a main-process question (dialog.showMessageBox) for a page action with no recorded intent
  return { setConfirm: (fn) => { confirmFn = fn; }, emitter, init, start, stop, hold, gate, release, setHeldReason: (fn) => { heldReason = fn; }, flush, invalidate, status, basicHistory, activeWork, book, mine, command, storePath, coinHolds,
    identitySeed, checkEpoch, fastCoins, fastCoinsSave,
    _sql: (q) => { const r = sqlShim.sql(String(q)); try { sqlShim.flush(); } catch (e) {} return r; },   // tests only: any statement, on the open store
    _lanes: () => ({ work: work.active(), workWaiting: work.waiting(), polls: polls.active(), pollsWaiting: polls.waiting(), dropped }),
    _setRunner: (fn) => { runner = fn; }, _setDataDir: (d) => { dataDir = d; }, _ctx: () => ctx, _fire: fire, _netAllowed: netAllowed };
}

/** The engine's lines that the node log shows as well: a start of the on-chain engine that failed or hung (service.desktop.js pdNotReady). */
const NODE_LOG = /^on-chain engine not ready: /;
const host = makeHost({ appHost: true });   // the app's one Dexicon engine (main.js); tests build their own with makeHost(opts)
module.exports = Object.assign(host, { NODE_LOG, makeHost, dexCommand, dexSql, DEX_VERBS, ENGINE_VERSION, UNANSWERED });
