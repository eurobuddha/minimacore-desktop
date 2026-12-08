// 0.20.06 — engine atomix-mds 0.1.88 behind Pandamonium Desktop. Everything here is the REAL host (main/atomix.js: its vm, its MDS
// command shim, its SQLite store, its maker / wallet glue) booted on a scripted Minima node, with the REAL vendored engine inside and
// its REAL service.js driving the polls. Ethereum is a scripted JSON-RPC node behind main/netfetch.js (the host's only way out).
// No app, no node, no network. Ported from the DexiconPro desk's test/ax0251.test.js (the reference host of this engine).
//   - the incident of 30 Nov 2026 replayed through the host: four locks priced on ladders the maker replaced, all answered, each once
//   - the user's Withdraw stays withdrawn through due keep-alives; a withdraw whose send failed is sent again; Publish brings it back
//   - an unanswered lock: the engine's reason and the taker's refund time (declines), and its notice
//   - wallet sends: MAY have gone out with the full hash, Not sent, and the same transfer again needs a second confirmation
const test = require("node:test"), { after } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto"), vm = require("node:vm");
const netfetch = require("../main/netfetch");
const atomix = require("../main/atomix");

const PK = "0x" + "CD".repeat(32), MYADDR = "Mx" + "C".repeat(60), USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const TAKER_PK = "0x" + "AB".repeat(32), TAKER_ETH = "0x" + "77".repeat(20);
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); } };

// ---------------- the scripted Ethereum node (every endpoint of the engine's list answers alike) ----------------
const ETH = { nonce: 0, mode: "ok", raws: [], known: new Map() };
netfetch.fetchJson = async () => null;   // MEXC / faucet: no answer (manual ladders need no feed)
netfetch.postText = async (url, body) => {
  const { method, params } = JSON.parse(body);
  const ok = (result) => JSON.stringify({ jsonrpc: "2.0", id: 1, result }), no = (message) => JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } });
  switch (method) {
    case "eth_chainId": return ok("0x1");
    case "eth_blockNumber": return ok("0x1000");
    case "eth_getBlockByNumber": return ok({ number: "0x1000", hash: "0x" + "00".repeat(32), timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16), baseFeePerGas: "0x3b9aca00", transactions: [] });
    case "eth_getTransactionCount": return ok("0x" + ETH.nonce.toString(16));
    case "eth_gasPrice": return ok("0x3b9aca00");
    case "eth_getBalance": return ok("0x" + (ETH.balance == null ? 10n ** 18n : ETH.balance).toString(16));   // 1 ETH unless a test sets it
    case "eth_call": {
      const d = String(params[0].data);
      if (/^0xdd62ed3e/i.test(d)) return ok("0x" + "f".repeat(64));                                          // allowance: max
      if (/^0x70a08231/i.test(d)) return ok("0x" + (100000n * 10n ** 6n).toString(16).padStart(64, "0"));   // 100000 USDT
      return ok("0x" + "0".repeat(768));                                                                     // getContract: none
    }
    case "eth_getTransactionByHash": return ok(ETH.known.get(String(params[0]).toLowerCase()) || null);
    case "eth_sendRawTransaction": {
      const raw = String(params[0]); ETH.raws.push(raw);
      const m = typeof ETH.mode === "function" ? ETH.mode(raw) : ETH.mode;
      if (m === "unknown") return null;                  // no answer from any endpoint: the outcome is unknown
      if (m !== "ok") return no(m);                      // every endpoint refuses with these words
      ETH.nonce++;
      return ok("0x" + crypto.createHash("sha256").update(raw).digest("hex"));
    }
    default: return no("method not scripted: " + method);
  }
};
const rawsFor = (hash) => [...new Set(ETH.raws.filter((r) => r.toLowerCase().includes(hash.slice(2).toLowerCase())))];   // one tx, however many endpoints were asked

// ---------------- the scripted Minima node ----------------
const node = { sent: [], tip: 2447500, book: [], refuseSend: null, visible: [] };
atomix._setRunner(async (cmd) => {   // (cmd, opts): the abort signal is not needed here
  node.sent.push(cmd);
  if (cmd === "checkmode") return { status: true, response: { writemode: true, dblocked: false } };
  if (/^random size:/.test(cmd)) return { status: true, response: { random: "0x" + crypto.randomBytes(64).toString("hex") } };
  if (cmd === "vault action:seed") return { status: true, response: { seed: "test seed words for this desktop only" } };
  if (cmd === "seedrandom modifier:ethbridge") return { status: true, response: { seedrandom: "0x" + "11".repeat(32) } };
  if (/^scripts address:/.test(cmd)) return { status: true, response: { miniaddress: cmd.slice("scripts address:".length) } };
  if (cmd === "getaddress") return { status: true, response: { miniaddress: MYADDR, address: "0x" + "AB".repeat(32), publickey: PK } };
  if (cmd === "keys action:list") return { status: true, response: { keys: [{ publickey: PK }], total: 1 } };
  if (cmd === "txnlist") return { status: true, response: [] };
  if (cmd === "block") return { status: true, response: { block: node.tip } };
  if (/^balance tokenid:/.test(cmd)) return { status: true, response: [{ tokenid: "0x00", confirmed: "100000", unconfirmed: "0", sendable: "100000", coins: "5" }] };
  // the takers' Minima HTLC locks addressed to my key (settle.runMinimaChecks scanByKey), at the first HTLC address only
  if (/^coins coinage:\d+ state:/.test(cmd) && cmd.includes(" address:" + atomix._ctx().AX.htlc.ADDRESS + " ")) return { status: true, response: node.visible };
  if (/^coins /.test(cmd) || /^coinnotify /.test(cmd)) return { status: true, response: [] };
  if (/^send amount:0\.000000001 /.test(cmd)) {
    const st = JSON.parse(cmd.slice(cmd.indexOf("state:") + 6)), o = JSON.parse(Buffer.from(st["99"].slice(2), "hex").toString("utf8"));
    const kind = o.pairs && o.pairs.USDT && o.pairs.USDT.en ? "order" : "tombstone";
    if (node.refuseSend) return { status: false, message: node.refuseSend };
    node.book.push({ kind, order: o });
    return { status: true, response: { txpowid: "0x" + crypto.randomBytes(32).toString("hex") } };
  }
  return { status: false, message: "not scripted: " + cmd };
});
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-ax088-"));
atomix._setDataDir(dir);
const notices = [];
atomix.emitter.on("notify", (m) => notices.push(String(m)));
after(() => { try { atomix.stopLoop(); atomix.flush(); } catch (e) { /* torn down */ } fs.rmSync(dir, { recursive: true, force: true }); });

let A = null, ctx = null;
const call = (fn) => new Promise((res) => fn(res));
/** one service poll at chain tip `tip` (main/atomix/service.js poll: reload, settle — which routes each visible lock to the
 *  responder —, peg, keep-alive, OTC), with `visible` the takers' locks the node shows */
async function poll(tip, visible = node.visible) {
  node.tip = tip; node.visible = visible;
  atomix._fire("NEWBLOCK"); await new Promise((r) => setImmediate(r)); await until(() => !ctx.POLLING);
}
/** the vm's clock, moved forward: the engine's keep-alive (maker.keepAlive: Date.now() - lastPublishMs) comes due */
const skew = (ms) => { ctx.__skew = (ctx.__skew || 0) + ms; };
const save = (bids) => atomix.makerSave({ pegEnable: false, min: 0 }, { bids: bids.map((p) => ({ p, a: 5000 })), asks: [] });
const kinds = () => node.book.map((x) => x.kind);
const events = (h) => call((cb) => A.swapdb.getEvents(h, (e, rows) => cb(rows || [])));
const answered = (l) => events(l.hash).then((ev) => ev.filter((e) => e.event === "CPTXN_SENT").length);

/** a taker's Minima HTLC sell lock addressed to my key: 5000 MINIMA for `give` USDT */
let lockN = 0;
function lock(created, give, amount = "5000") {
  const hash = "0x" + crypto.createHash("sha256").update("lock" + (++lockN)).digest("hex");
  return { hash, coin: { coinid: "0x" + String(lockN).padStart(64, "0"), address: "", tokenid: "0x00", amount: String(amount), created: String(created),
    state: { 0: TAKER_PK, 1: String(give), 2: "[ETH:" + USDT + "]", 3: String(created + 200), 4: PK, 5: hash, 6: TAKER_ETH, 7: "FALSE" } } };
}

test("boot: the real host comes up on the scripted node, on the MINIMA market", async () => {
  await atomix.init();
  await until(() => atomix.status().ready);
  ctx = atomix._ctx(); A = ctx.AX;
  await until(() => !ctx.POLLING);
  vm.runInContext("(function () { var now = Date.now; Date.now = function () { return now() + (globalThis.__skew || 0); }; })();", ctx);
  await atomix.switchCurrency("minima");
  assert.equal(A.trading.active().key, "minima");
  node.book.length = 0;
});

test("Basic reads per-part fees and opens an idle market without publishing; an active private deal blocks switching", async () => {
  const before = kinds(), raws = ETH.raws.length;
  const w = await atomix.wallet(true);
  const price = A.ethtx.priced(1000000000n, 1000000000n);
  assert.equal(w.bals.buyFeeWei, String(price * A.engine.startGasLimit(true)));
  assert.equal(w.bals.sellFeeWei, String(price * A.engine.startGasLimit(false)));
  assert.equal((await atomix.wallet()).bals.buyFeeWei, undefined);
  await atomix.switchCurrency("mxusdt", true);
  assert.equal(atomix.status().currency, "mxusdt");
  // The standalone user enters USDT to spend. Across two price levels the advanced coin target costs more.
  const scan = A.book.scan;
  const maker = { signerPk: TAKER_PK, minimaAvail: 100, usdtAvail: 100, pairs: { USDT: { en: true, min: 0,
    bids: [{p: 1, a: 10}], asks: [{p: 1, a: 10}, {p: 1.02, a: 10}] } } };
  let frozen;
  try {
    A.book.scan = cb => cb(null, { [TAKER_PK]: maker });
    const old = await atomix.swapPreview(false, "15", 4.2);
    assert.equal(old.plan.filledMinima, 15);
    assert.ok(old.plan.totalUsdt > 15);
    frozen = await atomix.quote(false, "15", 4.2, true);
    assert.equal(frozen.plan.legs.length, 2);
    const raw = frozen.plan.legs.reduce((sum, leg) => sum + A.dec.parseUnits(leg.usdt, 6), 0n);
    assert.ok(raw <= 15000000n && raw > 14900000n, "the exact sum of all rounded locks fits the typed budget");
    const partial = await atomix.swapPreview(false, "40", 4.2, true);
    assert.equal(partial.plan.partial, true);
    const sell = await atomix.swapPreview(true, "8", 0, true);
    assert.equal(sell.single.minima, "8");
  } finally { A.book.scan = scan; }
  const read = A.otc.allDeals;
  try {
    A.otc.allDeals = cb => cb(null, [{currency: "mxusdt", status: "PROPOSED"}]);
    await assert.rejects(atomix.switchCurrency("minima", true), /private deal is active/);
    assert.equal(atomix.status().currency, "mxusdt");
  } finally { A.otc.allDeals = read; }
  await atomix.switchCurrency("minima", true);
  await assert.rejects(atomix.swapExecute(frozen.quoteId), /market changed/);
  assert.deepEqual(kinds(), before, "no market withdrawal or publication");
  assert.equal(ETH.raws.length, raws, "no Ethereum transaction");
});

test("the incident of 30 Nov 2026 through the host: locks priced on a ladder the maker replaced are ALL answered, each once", async () => {
  const O1 = [0.0029403, 0.0029106, 0.0028809, 0.0028512];
  const O2 = [0.0029105999999999997, 0.0028812, 0.0028518, 0.0028223999999999996];
  const O3 = [0.0028809, 0.0028518000000000003, 0.0028226999999999996, 0.0027936];
  const L = [lock(2447554, "14.7015"), lock(2447556, "14.553"), lock(2447558, "14.4045"), lock(2447560, "14.256")];
  await poll(2447552, []); await save(O1);                 // published at 2447553
  await poll(2447555, []); await save(O2);                 // re-priced at 2447556
  assert.deepEqual(node.book.at(-1).order.pairs.USDT.bids.map((b) => b.p), [0.0029106, 0.0028812, 0.0028518, 0.0028224], "published as clean decimals");
  await poll(2447556, [L[0].coin]); await poll(2447558, [L[0].coin, L[1].coin]);
  await poll(2447560, L.slice(0, 3).map((l) => l.coin)); await poll(2447562, L.map((l) => l.coin));
  await poll(2447565, L.map((l) => l.coin)); await save(O3);   // re-priced at 2447566
  for (let t = 2447566; t <= 2447590; t += 2) await poll(t, L.map((l) => l.coin));
  assert.deepEqual(await Promise.all(L.map((l) => answered(l))), [1, 1, 1, 1], "a counter-leg recorded for each of the four");
  assert.deepEqual(L.map((l) => rawsFor(l.hash).length), [1, 1, 1, 1], "exactly one Ethereum lock sent per hashlock");
  for (const l of L) assert.equal((await events(l.hash)).filter((e) => e.event === "BUY_DECLINED").length, 0, "none declined");
  node.visible = [];
});

test("an unanswered lock: one notice, and the Activity list says why in the engine's words and when it refunds to the taker", async () => {
  await poll(2447600, []); await save([0.003]);
  const high = lock(2447601, "20");                         // 0.004 each: above every bid of this maker
  await poll(2447602, [high.coin]); await poll(2447604, [high.coin]);
  assert.equal(await answered(high), 0);
  assert.equal(rawsFor(high.hash).length, 0, "no Ethereum send");
  const said = notices.filter((m) => m.includes(high.hash));
  assert.equal(said.length, 1, "one notice for it: " + JSON.stringify(said));
  assert.match(said[0], /^Lock not answered: Not answered: this lock pays 20 USDT for 5000 MINIMA/);
  const d = (await atomix.declines()).find((x) => x.hash.toLowerCase() === high.hash.toLowerCase());
  assert.ok(d, "listed as not answered");
  assert.equal(d.hash, high.hash.toLowerCase(), "the hashlock whole");
  assert.match(d.reason, /^Not answered: this lock pays 20 USDT for 5000 MINIMA \(0\.004 each\), above this maker's bids, current \(top 0\.003\)/);
  assert.ok(d.refundMs > Date.now() && d.refundMs <= Date.now() + 7200 * 1000, "refunds to the taker within its 2 h: " + d.refundMs);
  node.visible = [];
});

test("the user's Withdraw stays withdrawn through due keep-alives; Publish brings it back", async () => {
  await poll(2447700, []); await save([0.003]);
  // control: with nothing withdrawn, the skewed clock makes the keep-alive publish (so the check below is not vacuous)
  const n0 = node.book.length; skew(700000); await poll(2447701, []);
  assert.equal(node.book.length, n0 + 1, "a due keep-alive re-publishes a live market");
  assert.equal(node.book.at(-1).kind, "order");
  assert.deepEqual(await atomix.makerWithdraw(), { ok: true });
  assert.equal(node.book.at(-1).kind, "tombstone");
  assert.equal((await atomix.makerCfg()).userOff, true, "the maker screen reads it: Withdrawn by you");
  const n1 = node.book.length;
  for (let i = 0; i < 3; i++) { skew(700000); await poll(2447702 + i, []); }
  assert.equal(node.book.length, n1, "three due keep-alives: nothing published, nothing re-sent");
  const c = lock(2447706, "15"); await poll(2447707, [c.coin]);
  assert.equal(await answered(c), 0, "a lock at the old price is not answered");
  // the engine refuses an automatic publish of it (a host path that forgot the user flag)
  const refused = await call((cb) => A.maker.publish({ minima: 100000, usdt: 100000 }, (e) => cb(e)));
  assert.match(String(refused && refused.message), /^Not published: this market was withdrawn by you/);
  // the user's Publish brings it back
  const r = await atomix.makerPublish();
  assert.equal(r.ok, true); assert.equal(node.book.at(-1).kind, "order");
  assert.equal((await atomix.makerCfg()).userOff, false);
  node.visible = [];
});

test("a Withdraw whose send failed still stops the market, says so, and the keep-alive sends it again", async () => {
  await poll(2447800, []); await save([0.003]);
  node.refuseSend = "Insufficient funds.. you only have 0";
  await assert.rejects(atomix.makerWithdraw(), /Your market stays off: AtomiX answers no take from it, does not publish it again, and sends the withdraw again by itself\.$/);
  node.refuseSend = null;
  assert.equal(node.book.at(-1).kind, "order", "the book still shows it live");
  assert.equal((await atomix.makerCfg()).userOff, true);
  const c = lock(2447801, "15"); await poll(2447802, [c.coin]);
  assert.equal(await answered(c), 0, "not answered meanwhile");
  assert.equal(node.book.at(-1).kind, "tombstone", "the keep-alive sent the withdraw (the newest thing on the book)");
  const n = node.book.length; skew(700000); await poll(2447803, []);
  assert.equal(node.book.length, n, "and only once");
  // the user's Save (enabled) brings it back too
  await save([0.003]);
  assert.equal(node.book.at(-1).kind, "order"); assert.equal((await atomix.makerCfg()).userOff, false);
  node.visible = [];
});

test("wallet sends: the engine's own words; MAY have gone out with the full hash; the same transfer again needs a second confirmation", async () => {
  const to = "0x" + "12".repeat(20);
  // every endpoint refuses: provably nothing went out
  ETH.mode = "insufficient funds for gas * price + value";
  const ns = await atomix.ethSendExecute("eth", to, "0.01", "med");
  assert.equal(ns.notSent, true); assert.match(ns.err, /^Not sent, nothing went out: /);
  // no answer from any endpoint: MAY have gone out, the tx hash whole
  ETH.mode = "unknown";
  const u = await atomix.ethSendExecute("eth", to, "0.02", "med");
  assert.equal(u.uncertain, true); assert.match(u.txHash, /^0x[0-9a-f]{64}$/);
  assert.ok(u.err.startsWith("The transfer MAY have gone out: the network gave no clear answer. Look up tx " + u.txHash), u.err);
  // the same transfer again (0.020 is 0.02): refused, nothing signed or sent, the earlier transaction named in full
  ETH.mode = "ok"; const before = ETH.raws.length;
  const rep = await atomix.ethSendExecute("eth", to, "0.020", "med");
  assert.equal(rep.repeat, true); assert.equal(rep.txHash, u.txHash); assert.ok(rep.err.includes(u.txHash));
  assert.equal(ETH.raws.length, before, "nothing reached Ethereum");
  // confirmed against that transaction: sent (the engine looked it up first: not on the network)
  const ok = await atomix.ethSendExecute("eth", to, "0.02", "med", u.txHash);
  assert.match(String(ok.tx), /^0x[0-9a-f]{64}$/, JSON.stringify(ok));
  assert.equal(atomix._uncertainSends.size, 0, "a confirmed send clears it");
  // the AtomiX tab's Send takes the same path
  assert.equal(typeof atomix.sendExecute, "function");
  // the fee proxy reaches every endpoint, so ethtx can look an earlier attempt up
  const proxy = atomix._ethtest.ethGasScaledRpc(ctx.RPC, 130);
  assert.equal(typeof proxy.callOn, "function"); assert.deepEqual(proxy.endpoints, ctx.RPC.endpoints); assert.equal(proxy.url, ctx.RPC.url);
});

test("a counter-leg attempt that MAY be on chain (CPTXN_TRY) is flushed to disk at once, as swapdb.logEvent writes it; other events are not", () => {
  const re = atomix._FUND_DURABLE_WRITE;
  const sqlOf = (ev) => "INSERT INTO `events` (`hash`,`event`,`token`,`amount`,`txnhash`,`eventdate`) VALUES ('ab','" + ev + "','ETH:0x1','7','0xcd',1)";
  const src = fs.readFileSync(path.join(__dirname, "..", "main/atomix/lib/swapdb.js"), "utf8");
  assert.ok(src.includes("write(\"INSERT INTO `events` (`hash`,`event`,`token`,`amount`,`txnhash`,`eventdate`) VALUES ('\" +"), "the statement form this test assumes");
  assert.ok(re.test(sqlOf("CPTXN_TRY")));
  for (const ev of ["CPTXN_SENT", "BUY_DECLINED", "HTLC_STARTED"]) assert.ok(!re.test(sqlOf(ev)), ev + " stays debounced");
});

// ---- 0.20.07: review of 0.20.06 ----
test("0.20.07: a gap (ETH_GAP) is not recorded as this transfer under another transaction's hash; an earlier record of the transfer is kept", async () => {
  const to = "0x" + "34".repeat(20);
  atomix._uncertainSends.clear(); ETH.mode = "unknown";
  const x = await atomix.ethSendExecute("eth", to, "0.03", "med");
  assert.equal(x.uncertain, true); assert.match(x.txHash, /^0x[0-9a-f]{64}$/);
  assert.equal(atomix._uncertainSends.size, 1);
  // another transfer while that one is unresolved: the engine re-sends the earlier bytes, signs nothing new (ETH_GAP naming x)
  const y = await atomix.ethSendExecute("eth", to, "0.04", "med");
  assert.equal(y.uncertain, true); assert.match(y.err, /^Nothing new was sent, but an earlier attempt of a transfer MAY have gone out/);
  assert.ok(y.err.includes(x.txHash), "the engine's words name the earlier transaction in full");
  assert.equal(y.txHash, "", "never this transfer's hash: it signed nothing");
  assert.equal(atomix._uncertainSends.size, 1, "nothing recorded for 0.04");
  const y2 = await atomix.ethSendExecute("eth", to, "0.04", "med");
  assert.notEqual(y2.repeat, true, "0.04 again is not refused as a repeat of a transfer that sent nothing");
  // the earlier transfer, confirmed against its own hash: a gap again; its record is kept, with its own hash
  const x2 = await atomix.ethSendExecute("eth", to, "0.03", "med", x.txHash);
  assert.equal(x2.uncertain, true); assert.equal(x2.txHash, x.txHash);
  assert.equal(atomix._uncertainSends.size, 1); assert.equal([...atomix._uncertainSends.values()][0].txHash, x.txHash);
  ETH.mode = "ok"; atomix._uncertainSends.clear();
});

test("0.20.07: a lock the engine is still retrying is flagged retrying (headed Not answered yet); a declined one is not", async () => {
  const h = (s) => "0x" + crypto.createHash("sha256").update(s).digest("hex");
  const yet = h("retry-yet"), cons = h("retry-cons"), no = h("declined");
  await call((cb) => A.swapdb.logEvent(yet, "BUY_DECLINED", "minima", "", "Not answered yet: the USDT counter-leg was not sent (x). Nothing went out; it is retried", () => cb()));
  await call((cb) => A.swapdb.logEvent(cons, "BUY_DECLINED", "minima", "", "Maker wallet: too many coins — it consolidates automatically and retries.", () => cb()));
  await call((cb) => A.swapdb.logEvent(no, "BUY_DECLINED", "minima", "", "Not answered: this lock pays 20 USDT for 5000 MINIMA (0.004 each), above this maker's bids", () => cb()));
  const ds = await atomix.declines(), of = (x) => ds.find((d) => d.hash.toLowerCase() === x);
  assert.equal(of(yet).retrying, true); assert.equal(of(cons).retrying, true); assert.equal(of(no).retrying, false);
});

test("0.20.07: the user's Withdraw (engine kv maker_off_<ccy>) is flushed to disk at once, as mdsw.kvSet writes it; other kv writes are not", () => {
  const re = atomix._FUND_DURABLE_WRITE, kv = (k, v) => "MERGE INTO ax_kv (k, v) KEY(k) VALUES ('" + k + "', '" + v + "')";
  const src = fs.readFileSync(path.join(__dirname, "..", "main/atomix/lib/mdsw.js"), "utf8");
  assert.ok(src.includes("sql(\"MERGE INTO ax_kv (k, v) KEY(k) VALUES ('\" + esc(key) + \"', '\" + esc(String(val)) + \"')\""), "the statement form this test assumes");
  assert.ok(src.length && fs.readFileSync(path.join(__dirname, "..", "main/atomix/lib/maker.js"), "utf8").includes("M.kvSet(kvKey('maker_off'), off ? '1' : ''"), "the key maker.setUserOff writes");
  for (const ccy of ["minima", "mxusdt"]) for (const v of ["1", ""]) assert.ok(re.test(kv("maker_off_" + ccy, v)), ccy + " " + JSON.stringify(v));
  for (const k of ["maker_cfg_minima", "maker_rev_minima", "trading_currency", "swap_identity"]) assert.ok(!re.test(kv(k, "1")), k + " stays debounced");
});

// ---- engine 0.1.97 (review "Buy-side maker gas"): the ETH an open swap's withdraw or refund may need is kept ----
test("engine 0.1.97: Max leaves the withdraw/refund gas of the open swaps; Review and Send refuse to dip into it, naming the full address", async () => {
  const to = "0x" + "56".repeat(20), open = "ef".repeat(32), addr = ctx.CTX.eth.address;
  const T = atomix._ethtest, high = T.ethGasScaledRpc(ctx.RPC, T.ethTierMult("high"));   // Max is judged at the High tier's signing price
  const kept = async () => (await call((cb) => A.ethtx.reserve(high, addr, 0, (e, r) => cb(r || e)))).keep;
  ETH.mode = "ok"; ETH.balance = 10n ** 17n; atomix._uncertainSends.clear();   // 0.1 ETH (earlier tests left unknown sends in flight: they count too)
  // the earlier tests left attempts with no clear answer: a first send settles them (this scripted node never lowers its balance)
  assert.match(String((await atomix.ethSendExecute("eth", to, "0.0001", "high")).tx), /^0x[0-9a-f]{64}$/);
  const max0 = A.dec.parseUnits(await atomix.ethSendMax("eth"), 18), keep0 = await kept();
  await call((cb) => A.swapdb.upsertSwap({ hash: open, role: "RESPONDER", direction: "MINIMA_TO_ERC20", sellToken: "MINIMA", sellAmount: "10", buyToken: "USDT",
    buyAmount: "1", status: "LOCKED", myTimelock: 2447900 + 144, myLegIsMinima: true, created: Date.now(), updated: Date.now() }, () => cb()));
  try {
    const keep1 = await kept(), max1 = A.dec.parseUnits(await atomix.ethSendMax("eth"), 18);
    assert.ok(keep1 > keep0, "one more open swap keeps more ETH");
    assert.equal(max0 - max1, keep1 - keep0, "Max is lower by exactly that swap's withdraw/refund gas");
    const over = A.dec.formatUnits(max0, 18);   // the old Max: now it would use the kept ETH
    const rv = await atomix.ethSendReview("eth", to, over);
    assert.match(String(rv.err), /open swaps keep some ETH for their withdraws and refunds/);
    const before = ETH.raws.length;
    const r = await atomix.ethSendExecute("eth", to, over, "high");
    assert.equal(r.notSent, true, JSON.stringify(r)); assert.match(r.err, /ETH_RESERVE: /); assert.ok(r.err.includes(addr), "the full address");
    assert.equal(ETH.raws.length, before, "nothing reached Ethereum");
  } finally { await call((cb) => A.swapdb.deleteSwap(open, () => cb())); ETH.balance = null; }
});
