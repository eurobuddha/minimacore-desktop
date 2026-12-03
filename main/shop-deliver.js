/*
 * shop-deliver.js — miniMall Inbox: an NFT a buyer paid for is sent to the buyer's own address (0.20.42), with the CURRENT
 * phone Inbox's rules (apks/merchinbox-fix-2026-11-20, miniMall Inbox 0.5.67: DeliveryRules, DeliveryGuard, DeliveryLedger;
 * "the vendor cannot be drained", owner 2026-11-20). Nothing leaves the wallet unless every rule holds, checked from fresh
 * reads at the moment of sending, for automatic and pressed sends alike; there is no override:
 *
 * 1. A listing: the vendor's own shop on this computer (shop-store), whose vendor key is this node's shop key.
 * 2. Only what is listed: the order passed the listing check (main/shop-listing.js, run by shop-store: no problems) and the
 *    line is ONE listed product, in the quantity ordered and listed (a piece or a complete collection is 1); never Minima,
 *    never MxUSD, only a token the node says has 0 decimals; a piece or a collection only of a StateNFT token.
 * 3. Stock across orders: what was already delivered of the product (under this listing) plus this line never exceeds the
 *    listed stock; a complete collection and pieces of the same token exclude each other; what is in flight plus this line
 *    never exceeds what this wallet holds of the token (coins already being spent not counted).
 * 4. Paid in full on chain, read now: main/shop.js marked the order PAID against the listing with nothing to check by hand (no
 *    problems, no notes), no other buyer sent an order with its reference, and the chain tip, read fresh, is at least 3 blocks
 *    past the newest payment coin's block (o.coinBlock: an order with a secret, or one checked by hand, has no settling hold in
 *    main/shop.js, so this is where its confirmations are counted). Then each coin counted for the order (at most 32) is read
 *    back by id: it must still carry the order's reference in port 1 and its proof in port 2 (none for an order without a
 *    secret), be of the shop's token, and have at least 3 confirmations from its own block; once it has, it is kept confirmed
 *    (revenue the vendor spends later still counts). The confirmed coins must add up to at least the due recomputed from the
 *    listing, which is above zero. An order checked by hand but not paid is never delivered here.
 * 5. Once only (the ledger, store meta "nftledger:<line key>", one key per order line): a line is reserved on disk BEFORE the node is
 *    asked, and a write that fails sends nothing (shop-store setMetaStrict). A send that reached the node, or may have, stays
 *    reserved: never sent again, never counted as failed. A plain send is first a dry run whose input coins are kept: after the
 *    vendor says "it was not sent", a new send must spend at least one coin of the first attempt, so both can never go. A
 *    StateNFT coin is recorded before it is handed to the node and never moved again; it is delivered when it has LEFT this
 *    wallet and the tip has moved past the block it was posted at (a posted transaction is not proof).
 * 6. The recipient is the order's buyer address, a valid Minima address.
 *
 * Automatic delivery is OFF until the vendor switches it on (meta "nft_autosend"), and even then only for an order that came
 * with a secret (its payments carry its proof); an older Shop's order waits for the vendor's own Send. Once every line is
 * delivered the order is moved on to SHIPPED one step at a time (main/shop.js advanceStatus).
 * Not ported: the vendor-settable minimum confirmations (3 here, the phone's default).
 * A reference another buyer also sent (O1 / P3, as the phone 0.5.67): an order WITH a secret that main/shop.js marked PAID was paid by coins
 * proving it (main/shop.js payee), so the other order, and the note it left, do not stop its delivery (the phone clears its conflict once such
 * an order is PAID, MerchDb.recordPayment). An order WITHOUT a secret is not delivered, unless the vendor chooses "Deliver to the order of
 * record" and the phone's recordCameFirst holds, again at every send: its own order coin's block is earlier than every coin counted for it, no
 * other order with the reference has a coin counted, and every other order's coin is later than the earliest payment (cameFirst). Ported for
 * an order main/shop.js still has PAID; one main/shop.js unpaid as a duplicate (flagDuplicate: "a payment with it cannot be told apart")
 * stays unpaid, and delivery never overrides an unpaid verdict.
 */
"use strict";
const crypto = require("crypto");
const store = require("./shop-store");

let deps = null;
/** The node-facing parts, set by main.js (stand-ins in the tests): send, list, transfer, identity, cmd, myId, validAddress, advance, changed, log, nftFrozen. */
function setDeps(d) { deps = Object.assign({}, deps || {}, d); }
function need() { if (!deps) throw new Error("NFT delivery is not ready yet."); return deps; }

const HEX64 = /^0x[0-9A-Fa-f]{64}$/;
const MINIMA = "0x00", MXUSD = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
const FIRST = "nftfirst:";   // the vendor chose "Deliver to the order of record" for an order without a secret (P3)
const AUTO = "nft_autosend", L = "nftledger:", PAYCOIN = "nftpaycoin:", ATTEMPT = "nftattempt:", SPENTBY = "nftspentby:";
const RESERVED = "reserved", SENT = "sent", RELEASED = "released";
const MIN_CONF = 3, MAX_COIN_READS = 32;
const sending = new Set();     // line keys being checked or at the node in THIS process
const autoTried = new Set();   // line keys automatic delivery has tried in this process (a failure is never looped)
const whole = (v) => (typeof v === "number" ? (Number.isSafeInteger(v) ? v : 0) : typeof v === "string" && /^\d{1,9}$/.test(v) ? Number(v) : 0);
const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const dec = (v) => { const s = String(v == null ? "" : v); if (!/^\d{1,30}(\.\d{1,44})?$/.test(s)) return null; const [i, f = ""] = s.split("."); return [BigInt(i + f), f.length]; };
const scale = (x, dp) => x[0] * 10n ** BigInt(dp - x[1]);
const cmp = (a, b) => { const x = dec(a), y = dec(b); if (!x || !y) return null; const dp = Math.max(x[1], y[1]), p = scale(x, dp), q = scale(y, dp); return p === q ? 0 : p > q ? 1 : -1; };
const add = (a, b) => { const x = dec(a) || [0n, 0], y = dec(b) || [0n, 0], dp = Math.max(x[1], y[1]), n = (scale(x, dp) + scale(y, dp)).toString().padStart(dp + 1, "0"); return dp ? n.slice(0, -dp) + "." + n.slice(-dp) : n; };
const waiting = (w) => w.startsWith("the payment is still settling") || w.startsWith("not yet paid in full");   // waiting, never a failure

/** The NFT lines of an order: { key, name, tokenid, qty, idx, bundle }. key: <ref>#<line number>:<token>[#<edition>|#ALL], one per line. */
function linesOf(o) {
  if (!o || !Array.isArray(o.items)) return [];
  const out = [];
  o.items.forEach((it, i) => {
    if (!it || typeof it !== "object" || typeof it.nftTokenId !== "string" || !it.nftTokenId) return;
    const idx = whole(it.nftStateIdx), bundle = Number(it.nftBundle) > 0, qty = whole(it.quantity);
    out.push({ key: o.ref + "#" + i + ":" + it.nftTokenId + (bundle ? "#ALL" : idx > 0 ? "#" + idx : ""), name: String(it.product || "NFT").slice(0, 200), tokenid: it.nftTokenId, qty, idx: bundle ? 0 : idx, bundle });
  });
  return out;
}

// ---- the ledger (DeliveryLedger) ----
function ledger(key) { const v = store.getMeta(L + key); if (!v) return null; try { return typeof v === "string" ? JSON.parse(v) : v; } catch (e) { return { state: RESERVED }; } }   // unreadable: in flight
function reserveOnDisk(key, row) { store.setMetaStrict(L + key, JSON.stringify(row)); }   // throws: nothing is sent
function record(key, row) { store.setMetaSync(L + key, JSON.stringify(row)); }   // after the node answered: best effort, never "nothing was sent"
function rows() { const all = store.exportAll().meta || {}; return Object.keys(all).filter(k => k.startsWith(L)).map(k => ledger(k.slice(L.length))).filter(Boolean); }
function units(list, f) { let n = 0n; for (const r of list) if (f(r) && /^\d+$/.test(String(r.qty))) n += BigInt(r.qty); return n; }
/** The listing an order is checked against, named by a hash of what it sells (a re-saved shop is a new listing, as the phone's signedAt). */
function listingId(shop) { return crypto.createHash("sha256").update(JSON.stringify(((shop && shop.products) || []).map(p => Object.assign({}, p, { image: undefined })))).digest("hex").slice(0, 16); }
const productKey = (o, line) => o.shopId + "|" + line.tokenid.toLowerCase() + "|" + line.idx + "|" + (line.bundle ? 1 : 0);

/** A coin's state port, from either shape the node gives ({"1":"0x…"} or [{port,data}]). */
function statePort(coin, port) {
  const st = coin && coin.state; if (st == null) return null;
  if (Array.isArray(st)) { for (const e of st) if (e && String(e.port) === String(port)) return String(e.data == null ? "" : e.data); return null; }
  if (typeof st === "object") { const v = st[String(port)]; return v == null ? null : String(v); }
  return null;
}
const hexText = (h) => { const x = String(h || "").replace(/^0x/i, ""); return /^([0-9a-fA-F]{2})*$/.test(x) ? Buffer.from(x, "hex").toString("utf8") : ""; };
const coinAmount = (c) => String((c && (c.tokenid && c.tokenid !== MINIMA ? (c.tokenamount != null ? c.tokenamount : c.amount) : c.amount)) || "0");

/** The coins counted for this order, read back by id now (DeliveryRules.settle): [{ coin, state: CONFIRMED|WAITING|GONE|UNREAD, amount, n }]. */
async function paidCoins(o, tip) {
  const d = need(), out = [], ref = String(o.wireRef || o.ref);
  for (const id of (Array.isArray(o.coins) ? o.coins : []).slice(0, MAX_COIN_READS)) {
    const kept = store.getMeta(PAYCOIN + id);
    if (kept && kept.ref === ref && same(kept.tokenid, o.tokenid)) { out.push({ coin: id, state: "CONFIRMED", amount: kept.amount, created: Number(kept.created) || 0 }); continue; }
    let reply = null; try { reply = await d.cmd("coins coinid:" + id); } catch (e) { reply = null; }
    if (!Array.isArray(reply)) { out.push({ coin: id, state: "UNREAD" }); continue; }
    const c = reply.find(x => x && same(x.coinid, id));
    if (!c) { out.push({ coin: id, state: "GONE" }); continue; }
    const p2 = statePort(c, 2), created = /^\d{1,15}$/.test(String(c.created)) ? Number(c.created) : 0, amount = coinAmount(c);
    const ok = hexText(statePort(c, 1)) === ref && (o.commit ? same(p2, o.commit) : p2 == null) && same(c.tokenid || MINIMA, o.tokenid) && dec(amount) && created > 0;
    if (!ok) { out.push({ coin: id, state: "GONE" }); continue; }
    const n = tip > 0 ? tip - created + 1 : 0;
    if (n >= MIN_CONF) { store.setMeta(PAYCOIN + id, { ref, tokenid: o.tokenid, amount, created }); out.push({ coin: id, state: "CONFIRMED", amount, created }); }
    else out.push({ coin: id, state: "WAITING", n: Math.max(0, n), created });
  }
  return out;
}

/** Rule 4 and the reference rule (O1), from fresh reads: what must hold for the order's payment before ANY coin is handed over, a first send
 *  or a resumed collection alike (the phone's in.resuming skips the ledger and stock rules, never these). [] = paid, confirmed, its own. */
function paymentReasons(o, reads) {
  const r = [], hold = store.settleBlock(o);
  // an order with a secret is paid only by coins proving it (main/shop.js payee), so a second buyer's order with its reference, and the note
  // main/shop.js puts on it, cannot make its payment someone else's (the phone clears its conflict once such an order is PAID, MerchDb 0.5.67)
  const proven = !!(o.commit && !o.noSecret && o.paid), DUP = "another buyer sent an order with the same reference";
  const notes = (o.notes || []).filter(n => !(proven && String(n).startsWith(DUP)));
  if (!o.paid || (o.problems || []).length) r.push("not yet paid in full: the order is not recorded as paid in full against your listing");
  else if (hold) r.push("the payment is still settling (until block " + hold + ")");
  if (notes.length) r.push("this order has a note to check by hand: nothing is sent for it");
  if (!proven && (o.wireRef || store.refOrders(o.ref).length > 1) && !(store.getMeta(FIRST + o.ref) === true && cameFirst(o, reads.paid)))
    r.push("two buyers sent orders with this reference: nothing is sent for it");
  if (o.paid) {
    if (!(reads.tip > 0)) r.push("the payment is still settling: the chain height could not be read");
    else if (!Number.isSafeInteger(o.coinBlock) || o.coinBlock <= 0 || reads.tip - o.coinBlock + 1 < MIN_CONF)
      r.push("the payment is still settling: its newest coin needs " + MIN_CONF + " confirmations (block " + (Number(o.coinBlock) || 0) + ", the chain is at " + reads.tip + ")");
    let paid = "0";
    for (const c of reads.paid || []) {
      if (c.state === "CONFIRMED") paid = add(paid, c.amount);
      else if (c.state === "WAITING") r.push("the payment is still settling: coin " + c.coin + " has " + c.n + " confirmation(s); " + MIN_CONF + " are needed");
      else if (c.state === "GONE") r.push("coin " + c.coin + " is not on chain any more as this order's payment and never reached " + MIN_CONF + " confirmation(s)");
      else r.push("coin " + c.coin + " could not be read");
    }
    if (!(cmp(o.due, "0") === 1) || !(cmp(paid, o.due) >= 0)) r.push("not yet paid in full on chain: " + paid + " of " + String(o.due || "an unknown amount") + " due has enough confirmations");
  }
  return r;
}
/** The phone's recordCameFirst (DeliveryRules, point release item 6) for an order without a secret that another buyer's order shares its
 *  reference with: it came first when its own order coin's block is known and earlier than the block of every coin counted for it (so it
 *  existed before its reference was public), no other order with the reference has a coin counted, and every other order's own order coin is
 *  later than the earliest payment. Coins or orders of unknown block give no evidence. */
function cameFirst(o, paid) {
  const ob = Number(o.orderBlock) || 0; if (!(ob > 0) || o.commit || !Array.isArray(paid) || !paid.length) return false;
  let earliest = Infinity;
  for (const c of paid) { if (!(c.created > ob)) return false; earliest = Math.min(earliest, c.created); }
  const others = store.refOrders(o.wireRef || o.ref).filter(x => x !== o && x.ref !== o.ref);
  if (!others.length) return false;
  for (const x of others) { if ((x.coins || []).length || cmp(x.paidAmount || "0", "0") === 1) return false; if (!((Number(x.orderBlock) || 0) > earliest)) return false; }
  return true;
}
/** Every rule (DeliveryRules.reasons): [] = this line may be sent now. `reads` are fresh answers (readsFor). */
function reasons(o, line, reads) {
  const r = [];
  if (!o || o.role !== "sell" || !line) return ["the order or the line could not be read"];
  if (o.status === "INQUIRY") return ["an enquiry has nothing to deliver"];
  store.ensureChecked(o);
  // 6. the recipient
  if (!need().validAddress(String(o.buyerPayaddr || "").trim())) r.push("the order's buyer address is not a valid Minima address");
  if (!/^[A-Za-z0-9-]{4,64}$/.test(String(o.wireRef || o.ref))) r.push("the order's reference is not one the Shop makes");
  // 4. paid in full against the listing, nothing to check by hand, no other buyer with its reference, confirmed on chain now
  r.push(...paymentReasons(o, reads));
  const own = store.shop(o.shopId);
  // 1 + 2. the listing, and only what is listed
  let stock = 0n;
  if (!own || !Array.isArray(own.products)) r.push("no listing: the shop this order names is not one of your shops on this computer");
  else {
    if (!reads.myId || (own.vendorPublicId && !same(own.vendorPublicId, reads.myId))) r.push("this shop's vendor key is not this node's shop key");
    const found = own.products.filter(p => p && String(p.name) === line.name && same(p.nftTokenId, line.tokenid) && whole(p.nftStateIdx) === line.idx && (Number(p.nftBundle) > 0) === line.bundle);
    if (found.length !== 1) r.push("\"" + line.name.slice(0, 60) + "\" (token " + line.tokenid.slice(0, 80) + ") is not one product in your listing");
    else stock = line.idx || line.bundle ? 1n : BigInt(Math.max(1, whole(found[0].maxUnits) || 10));
  }
  if (!(line.qty >= 1) || ((line.idx || line.bundle) && line.qty !== 1) || (stock && BigInt(line.qty) > stock)) r.push("the quantity " + line.qty + " is not one you list");
  // DeliveryGuard: never Minima, never MxUSD, whole units only, editions only of a StateNFT
  if (same(line.tokenid, MINIMA)) r.push("an order line names Minima (0x00); Minima is never sent as an NFT");
  else if (!HEX64.test(line.tokenid)) r.push("the token id is not a token id: " + line.tokenid.slice(0, 80));
  else if (same(line.tokenid, MXUSD)) r.push("an order line names MxUSD (" + MXUSD + "); MxUSD is never sent as an NFT");
  else {
    const t = reads.token;
    if (!t || !same(t.tokenid, line.tokenid)) r.push("the node did not confirm token " + line.tokenid + "; nothing was sent");
    else if (String(t.decimals).trim() !== "0") r.push("token " + line.tokenid + " has " + String(t.decimals) + " decimals; only whole-unit NFTs are sent");
    else if ((line.idx || line.bundle) && !reads.stateNft) r.push("token " + line.tokenid + " is not a StateNFT collection, so it has no editions to send");
  }
  // 3 + 5. stock across orders, holding, once only
  const mine = ledger(line.key), st = mine ? mine.state : "";
  if (st === RESERVED) r.push("this line's send did not finish and may have gone: check your wallet's history first");
  if (st === SENT) r.push("this line was already sent");
  if (own && stock) {
    const lid = listingId(own), pk = productKey(o, line), prefix = o.shopId + "|" + line.tokenid.toLowerCase() + "|", all = rows().filter(x => x.state !== RELEASED);
    const delivered = units(all, x => x.listing === lid && x.product === pk), ofToken = units(all, x => x.listing === lid && String(x.product).startsWith(prefix));
    if (line.bundle && ofToken > 0n) r.push("pieces of this collection were already delivered or are being sent: the complete collection is no longer whole");
    if (!line.bundle && all.some(x => x.listing === lid && String(x.product).startsWith(prefix) && String(x.product).endsWith("|1"))) r.push("the complete collection of this token was already delivered or is being sent");
    if (delivered + BigInt(line.qty || 0) > stock) r.push("you list " + stock + " of this product and " + delivered + " are already delivered or being sent");
  }
  // a piece NFTwallet holds as being sent (its transfer not confirmed yet): the true reason, never "you hold 0"
  const pend = (line.idx || line.bundle) && Array.isArray(reads.coins) && reads.coins.some(c => c && c.pending && same(c.tokenid, line.tokenid) && c.collection && (line.bundle || Number(c.edition) === line.idx));
  if (pend) r.push(line.bundle ? "a transfer of a piece of this collection is still being confirmed: send again once it has settled" : "a transfer of edition #" + line.idx + " is still being confirmed: send again once it has settled");
  else if (reads.held == null) r.push("your holdings of token " + line.tokenid + " could not be read");
  else { const inflight = units(rows(), x => x.state === RESERVED && same(x.token, line.tokenid)); if (inflight + BigInt(line.qty || 0) > reads.held) r.push("you hold " + reads.held + " of token " + line.tokenid + " and " + inflight + " are already being sent"); }
  return r;
}

/** The StateNFT script fingerprints (main/nftwallet.js engineStateNftPk; the phone's StateNft.isStateNftScript). */
function stateNftScript(script) {
  return /^IF SIGNEDBY\((0x[0-9A-Fa-f]+)\) THEN RETURN TRUE ENDIF RETURN VERIFYOUT\(@INPUT GETOUTADDR\(@INPUT\) @AMOUNT @TOKENID TRUE\)$/.test(script)
    || /^LET s=PREVSTATE\(0\) IF s EQ 0 AND SIGNEDBY\((0x[0-9A-Fa-f]+)\) THEN RETURN TRUE ENDIF RETURN SAMESTATE\(0 [01]\) AND VERIFYOUT\(@INPUT GETOUTADDR\(@INPUT\) @AMOUNT @TOKENID TRUE\)$/.test(script);
}
async function tipNow() { try { const b = await need().cmd("block"), n = parseInt(b && (b.block != null ? b.block : b), 10); return Number.isSafeInteger(n) && n > 0 ? n : 0; } catch (e) { return 0; } }
/** Fresh reads: this node's shop key, the chain tip, the token's record, what this wallet holds (coins already being spent not
 *  counted), and the order's payment coins read back by id. */
async function readsFor(tokenid, o) {
  const d = need(), out = { token: null, stateNft: false, held: null, coins: null, myId: "", tip: 0, paid: [] };
  try { out.myId = String((await d.myId()) || ""); } catch (e) {}
  out.tip = await tipNow();
  if (o && o.paid) out.paid = await paidCoins(o, out.tip);
  if (!HEX64.test(tokenid) || same(tokenid, MXUSD)) return out;
  try {
    const t = await d.cmd("tokens tokenid:" + tokenid), rec = Array.isArray(t) ? (t.length === 1 ? t[0] : null) : t;
    const inner = rec && rec.token && typeof rec.token === "object" && rec.token.decimals != null ? rec.token : rec;   // a record, or a {token:{…}} envelope
    if (inner) out.token = { tokenid: inner.tokenid || (rec && rec.tokenid), decimals: inner.decimals };
    out.stateNft = stateNftScript(String((inner && inner.script) || (rec && rec.script) || ""));
  } catch (e) {}
  try { const c = await d.list(); if (Array.isArray(c)) { out.coins = c; let n = 0n; for (const x of c) if (x && !x.pending && same(x.tokenid, tokenid) && /^\d+$/.test(String(x.amount))) n += BigInt(x.amount); out.held = n; } } catch (e) {}
  return out;
}

/** The state of each NFT line of an order, for the Inbox (no node read: every reason is said when the vendor presses Send). */
function state(ref) {
  const o = store.order(ref); if (!o || o.role !== "sell") return { lines: [], auto: autoOn() };
  return { auto: autoOn(), contended: contended(ref), firstChosen: store.getMeta(FIRST + ref) === true, lines: linesOf(o).map(l => {
    const g = ledger(l.key), st = sending.has(l.key) ? "sending" : !g || g.state === RELEASED ? "ready" : g.state === SENT ? "sent" : (g.coins || []).length ? "posted" : "unknown";
    return Object.assign({}, l, { state: st, txpowid: (g && g.txpowid) || "", coins: (g && g.coins) || [], why: (g && g.state === RESERVED && g.why) || "", attempted: !!(g && g.state === RELEASED) });
  }) };
}

/** The input coins (lower case) of a send's reply (the node's body.txn.inputs), or []. */
function inputsOf(resp) { const ins = resp && resp.body && resp.body.txn && resp.body.txn.inputs; return Array.isArray(ins) ? ins.map(c => String((c && c.coinid) || "").toLowerCase()).filter(Boolean) : []; }
/** The phone's attemptCoins (item 9): a line's first attempt's coins are kept; a later attempt must spend at least one of them, so if the first
 *  went after all, the two conflict. Every coin of the first spent by another line of this app frees it. → why not, or "". */
function attemptCoins(key, inputs) {
  if (!inputs.length) return { why: "the node did not say which coins this send would spend; nothing was sent" };
  const first = Array.isArray(store.getMeta(ATTEMPT + key)) ? store.getMeta(ATTEMPT + key) : [];
  // whenever the check passes, THIS attempt becomes the record (the newest attempt is the one every later send must share a coin with): an
  // older record left in place let two later multi-coin attempts be disjoint, so both could go
  if (!first.length || first.some(c => inputs.includes(c))) return { why: "", replace: true };
  // every coin of the earlier attempt was spent by another line: it cannot have gone, and THIS attempt becomes the one a later send must
  // conflict with (the phone replaces it, MainActivity.attemptCoins); keeping the old record would let two later attempts both go
  if (first.every(c => { const by = store.getMeta(SPENTBY + c); return by && by !== key; })) return { why: "", replace: true };
  return { why: "this send would not spend any coin of the first attempt for this line (" + first.join(", ") + "): if the first send went, say so (It was sent); nothing was sent" };
}

/** Deliver one line now, every rule checked first. → { sent } | { posted } (pieces wait to leave the wallet) | { waiting, only } (auto)
 *  | throws every reason. A line already handed to the node only resumes: its coins that left are delivered, the rest of a
 *  collection is sent, nothing handed over is sent again. */
async function deliver(ref, key, auto) {
  const d = need(), line = linesOf(store.order(ref)).find(l => l.key === key);
  if (!line) throw new Error("Order not found.");
  if (sending.has(key)) throw new Error("This NFT is being sent to the node now. Wait for its answer.");
  sending.add(key);
  try {
    const o = store.order(ref), reads = await readsFor(line.tokenid, o);   // the fresh row, fresh reads
    const g = ledger(key);
    if (g && g.state === RESERVED && (line.idx || line.bundle) && (g.coins || []).length) return await resume(o, line, g, reads, auto);
    const why = reasons(o, line, reads);
    if (auto && why.length) return { waiting: why, only: why.every(waiting) };
    if (why.length) throw new Error(`Not sent:
• ` + why.join("\n• "));   // every reason, one a line (renderer/mainsaid.js NFTSEND_NOT_SENT reads them back one by one)
    if (auto && !(o.commit && !o.noSecret)) return { waiting: ["an order with no secret waits for your own Send"] };
    const row = { product: productKey(o, line), token: line.tokenid, qty: String(line.qty), state: RESERVED, listing: listingId(store.shop(o.shopId)), coins: [], txpowid: "", postBlock: reads.tip };
    if (!line.idx && !line.bundle) {
      const stamp = JSON.stringify({ "1": "0x" + Buffer.from(String(o.wireRef || o.ref), "utf8").toString("hex") });
      const to = String(o.buyerPayaddr).trim();
      let dry = null; try { dry = await d.cmd("send amount:" + line.qty + " address:" + to + " tokenid:" + line.tokenid + " state:" + stamp + " dryrun:true"); }
      catch (e) { throw new Error("The send could not be prepared (" + ((e && e.message) || e) + "). Nothing was sent."); }
      const inputs = inputsOf(dry), attempt = attemptCoins(key, inputs); if (attempt.why) throw new Error(`Not sent:
• ` + attempt.why);
      const again = reasons(store.order(ref), line, reads); if (again.length) throw new Error(`Not sent:
• ` + again.join("\n• "));   // the dry run awaited: the ledger is read again right before the reservation
      if (attempt.replace) store.setMetaStrict(ATTEMPT + key, inputs);   // on disk before the reservation: the coins a later attempt must share
      reserveOnDisk(key, row);   // on disk BEFORE the node is asked, or nothing is sent
      if (auto) d.log("miniMall: automatic NFT delivery: " + line.qty + " of token " + line.tokenid + " for order " + o.ref + " to " + o.buyerPayaddr);
      let r;
      try { r = await d.send(to, String(line.qty), line.tokenid, o.wireRef || o.ref, ""); }
      catch (e) { row.why = (e && e.message) || String(e); record(key, row); throw new Error("This NFT may already have been sent (" + row.why + "). Check your History before you send it again."); }   // at the node, or may have been: stays reserved
      const resp = r && r.response, txpow = (resp && (resp.txpowid || (resp.txpow && resp.txpow.txpowid))) || "", used = inputsOf(resp && resp.txpow ? resp.txpow : resp);
      row.state = SENT; row.txpowid = HEX64.test(txpow) ? txpow : ""; record(key, row);
      if (used.length) { store.setMeta(ATTEMPT + key, [...new Set((store.getMeta(ATTEMPT + key) || []).concat(used))]); for (const c of used) store.setMeta(SPENTBY + c, key); }
      return { sent: true };
    }
    reserveOnDisk(key, row);
    if (auto) d.log("miniMall: automatic NFT delivery: " + line.qty + " of token " + line.tokenid + " for order " + o.ref + " to " + o.buyerPayaddr);
    return await resume(o, line, row, reads, auto, true);
  } finally { sending.delete(key); d.changed(); }
}
/** Move the stamped coins of a piece (one) or a complete collection (every one) not yet handed to the node. Each coin is recorded on
 *  disk BEFORE it is handed over and never moved again. A transfer that throws never reached the node (main/nftwallet.js posts inside its
 *  own catch and answers { unknown }), so that coin is taken off the record; a line with nothing handed over is released. */
async function resume(o, line, row, reads, auto, checked) {
  const d = need(), coins = reads.coins;
  if (!Array.isArray(coins)) throw new Error("Could not read the node wallet.");
  const done = new Set(row.coins || []);
  const mine = coins.filter(c => c && same(c.tokenid, line.tokenid) && c.collection && /^[1-9]\d*$/.test(String(c.edition || "")) && (line.bundle || Number(c.edition) === line.idx));
  const todo = line.bundle || !done.size ? mine.filter(c => !done.has(c.coinid) && !c.pending) : [];
  if (!todo.length) {
    if (done.size && left(row, mine, reads.tip, line.bundle)) { row.state = SENT; record(line.key, row); return { sent: true }; }   // gone: delivered
    if (done.size) return { posted: true };
    row.state = RELEASED; record(line.key, row);
    // a coin NFTwallet holds as being spent is still here: say so, never "not in this wallet"
    if (mine.some(c => c.pending)) throw new Error(line.bundle ? "A transfer of a piece of this collection is still being confirmed. Send again once it has settled." : "A transfer of edition #" + line.idx + " is still being confirmed. Send again once it has settled.");
    throw new Error(line.bundle ? "No pieces of this collection are in this wallet. Sold or moved?" : "Edition #" + line.idx + " is not in this wallet. Sold or moved?");
  }
  if (!line.bundle && todo.length !== 1) { row.state = RELEASED; record(line.key, row); throw new Error("This wallet holds two coins stamped #" + line.idx + ". Fix it on-chain before delivering."); }
  if (!checked) {   // a resumed line hands over NEW coins only while its payment still holds (the phone's in.resuming: no ledger or stock rules, the rest)
    const why = paymentReasons(o, reads).concat(need().validAddress(String(o.buyerPayaddr || "").trim()) ? [] : ["the order's buyer address is not a valid Minima address"]);
    if (why.length) { if (auto) return { waiting: why, only: why.every(waiting) }; throw new Error(`Not sent:
• ` + why.join("\n• ")); }
  }
  const wallet = await d.identity();
  let first = null;
  for (const c of todo) {
    row.coins = [...new Set([...(row.coins || []), c.coinid])];
    try { reserveOnDisk(line.key, row); } catch (e) { row.coins = row.coins.filter(x => x !== c.coinid); if (!first) first = e; break; }   // not on disk: this coin is not handed over
    try {
      const r = await d.transfer(c.coinid, String(o.buyerPayaddr).trim(), wallet);
      if (r && HEX64.test(String(r.txpowid || "")) && !row.txpowid) row.txpowid = r.txpowid;
      record(line.key, row);
    } catch (e) { row.coins = row.coins.filter(x => x !== c.coinid); record(line.key, row); if (!first) first = e; }   // never reached the node; a collection goes on with its other pieces
  }
  if (first && !(row.coins || []).length) { row.state = RELEASED; record(line.key, row); throw first; }
  if (first) throw new Error("Some pieces were handed to the node; the others failed (" + (first.message || first) + "). Send again to retry the rest.");
  return { posted: true };
}
/** Every coin handed over has left this wallet, read with the tip past the block the line was posted at (an empty wallet read only once the
 *  tip is 3 blocks past it), and no more pieces of a collection are left here. */
function left(row, mine, tip, bundle) {
  if (!(tip > 0) || !(tip > (Number(row.postBlock) || 0))) return false;
  if (!mine.length && tip < (Number(row.postBlock) || 0) + MIN_CONF) return false;
  return !mine.some(c => (row.coins || []).includes(c.coinid)) && !(bundle && mine.length);
}

/** A send that did not finish: the vendor checked their History and it was not sent. A plain NFT's line is released (its first attempt's coins
 *  stay: a new send must spend one of them); a piece or collection only when every coin on its record is still here and no transfer of it is open. */
async function notSent(ref, key) {
  const o = store.order(ref), line = linesOf(o).find(l => l.key === key), g = ledger(key);
  if (!line) throw new Error("Order not found.");
  if (sending.has(key)) throw new Error("This NFT is being sent to the node now. Wait for its answer.");
  if (!g || g.state !== RESERVED) throw new Error("Nothing here may have been sent.");
  if ((g.coins || []).length) {
    const coins = await need().list();
    if (!Array.isArray(coins) || !g.coins.every(id => coins.some(c => c && c.coinid === id && !c.pending))) throw new Error("Nothing here may have been sent.");   // a coin that left or is being spent is never released
  }
  g.state = RELEASED; g.coins = []; record(key, g); autoTried.add(key); need().changed(); return { ok: true };   // sent again only by the vendor's press
}
/** The vendor saw in the History that a send that did not finish DID go: the line is delivered (nothing is sent). */
function wasSent(ref, key) {
  const o = store.order(ref), line = linesOf(o).find(l => l.key === key), g = ledger(key);
  if (!line || !g || g.state === SENT) throw new Error("Nothing here may have been sent.");
  if (sending.has(key)) throw new Error("This NFT is being sent to the node now. Wait for its answer.");
  g.state = SENT; record(key, g); autoTried.add(key); need().changed(); return { ok: true };
}

/** "Deliver to the order of record" (P3): what the evidence says, and the vendor's choice, kept only while it holds (it is checked again at
 *  every send). → { eligible, orderBlock, earliest, others: [{ ref, orderBlock }] }. */
async function recordFirst(ref, choose) {
  const o = store.order(ref); if (!o || o.role !== "sell") throw new Error("Order not found.");
  const tip = await tipNow(), paid = o.paid ? await paidCoins(o, tip) : [], eligible = o.paid && !(o.problems || []).length && cameFirst(o, paid);
  if (choose) { if (!eligible) throw new Error("This order cannot be shown to have come first: nothing was changed."); store.setMetaSync(FIRST + o.ref, true); need().changed(); }
  const created = paid.map(c => c.created).filter(n => n > 0);
  return { eligible, chosen: store.getMeta(FIRST + o.ref) === true, orderBlock: Number(o.orderBlock) || 0, earliest: created.length ? Math.min(...created) : 0,
    others: store.refOrders(o.wireRef || o.ref).filter(x => x.ref !== o.ref).map(x => ({ ref: x.ref, orderBlock: Number(x.orderBlock) || 0 })) };
}
/** An order without a secret that another buyer's order shares its reference with (the order screen asks recordFirst then). */
function contended(ref) { const o = store.order(ref); return !!(o && o.role === "sell" && !o.commit && store.refOrders(o.wireRef || o.ref).length > 1); }

function autoOn() { return store.getMeta(AUTO) === true; }
function setAuto(on) { store.setMeta(AUTO, on === true); need().changed(); return { auto: on === true }; }

/** The order is fully delivered: move it on to SHIPPED, one step at a time, as the phone's Inbox does after an NFT send. */
async function shipIfDone(o) {
  const lines = linesOf(o); if (!lines.length || !lines.every(l => (ledger(l.key) || {}).state === SENT)) return;
  for (let i = 0; i < 2 && (o.status === "PAID" || o.status === "CONFIRMED"); i++) {
    try { await need().advance(o.ref, o.status === "PAID" ? "CONFIRMED" : "SHIPPED"); } catch (e) { return; }
    o = store.order(o.ref) || o;
  }
}

let sweeping = false;
/** After each scan: confirm coins that left the wallet, send what automatic delivery (only when ON) may send, move delivered orders on. Never throws. */
async function sweep() {
  if (sweeping || !deps) return; sweeping = true;
  try {
    let coins = null, tip = null;
    for (const o of store.orders()) {
      if (o.role !== "sell") continue;
      const lines = linesOf(o); if (!lines.length) continue;
      for (const l of lines) {
        if (sending.has(l.key)) continue;
        const g = ledger(l.key);
        if (g && g.state === RESERVED && (g.coins || []).length) {   // handed to the node: delivered once every coin has left
          if (tip == null) tip = await tipNow();
          if (!coins) { try { coins = await deps.list(); } catch (e) { coins = null; } }
          if (!Array.isArray(coins)) { coins = null; continue; }   // not read: nothing is judged from it
          const mine = coins.filter(c => c && same(c.tokenid, l.tokenid) && c.collection && /^[1-9]\d*$/.test(String(c.edition || "")) && (l.bundle || Number(c.edition) === l.idx));
          if (left(g, mine, tip, l.bundle)) { g.state = SENT; record(l.key, g); deps.changed(); }
          continue;
        }
        if (g || !autoOn() || autoTried.has(l.key)) continue;   // a reserved, sent or released line is never sent automatically
        if (!(o.paid && o.commit && !o.noSecret && (o.status === "PAID" || o.status === "CONFIRMED"))) continue;
        if ((l.idx || l.bundle) && deps.nftFrozen && deps.nftFrozen()) continue;   // a StateNFT piece waits while NFTwallet is frozen (tried again after); a plain NFT goes on
        autoTried.add(l.key);
        try { const r = await deliver(o.ref, l.key, true); if (r && r.waiting && r.only) autoTried.delete(l.key); coins = null; tip = null; }   // only waiting (confirmations, settling): tried again on a later block
        catch (e) { deps.log("miniMall: NFT delivery for " + o.ref + " failed: " + ((e && e.message) || e)); }
      }
      await shipIfDone(store.order(o.ref) || o);
    }
  } finally { sweeping = false; }
}

/** The sweep on every new tip (main.js: from the node's status), as the phone Inbox checks each block: a block seen once, debounced by
 *  `delayMs`, and never two sweeps at once (sweep's own guard). With delayMs 0 it sweeps at once and returns the sweep (the tests). */
function blockTicker(ok, delayMs) {
  let last = 0, timer = null;
  return (b) => {
    const n = Number(b); if (!Number.isSafeInteger(n) || n <= 0 || n === last) return Promise.resolve();
    last = n;
    if (!delayMs) return ok() ? sweep() : Promise.resolve();
    if (!timer) timer = setTimeout(() => { timer = null; if (ok()) sweep().catch(() => {}); }, delayMs);
    return Promise.resolve();
  };
}

module.exports = { setDeps, blockTicker, linesOf, state, deliver, notSent, wasSent, recordFirst, contended, autoOn, setAuto, sweep, reasons, listingId, _reset: () => { sending.clear(); autoTried.clear(); sweeping = false; } };
