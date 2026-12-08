// Engine 0.1.89 host glue (0.18.383; 0.1.82 before) (main/atomix.js + renderer/atomix-ui.js): the REAL vendored engine in its vm, behind the REAL
// command shim (main/atomix.js buildMds: ";"/control-character refusal, reply normalisation), against a scripted node.
// No app, no node, no network: every command the engine sends lands in `sent`, and nothing answers but the script.
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const atomix = require("../main/atomix");
const { createContext } = require("../main/atomix/loader");

const MXUSD = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
const CHANGE = "Mx" + "Q".repeat(60);
const coin = (n, amt) => ({ coinid: "0x" + String(n).padStart(64, "0"), tokenid: MXUSD, tokenamount: amt, amount: "0.000000000000000000000000000000000001" });
const until = async (f, ms = 3000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 5)); } return true; };

/** A fresh engine context whose commands go through the desktop's own MDS shim to `reply(cmd)`. */
function engine(reply) {
  const sent = [];
  atomix._setRunner(async (cmd) => { sent.push(cmd); return reply(cmd) || { status: false, message: "not scripted: " + cmd }; });
  const mds = atomix._buildMds();
  mds.sql = (q, cb) => { if (cb) cb({ status: true, rows: [] }); };
  return { A: createContext(mds).AX, sent };
}
const ME = { publicId: () => "0x" + "ee".repeat(32) };
const lastSweep = () => { const s = atomix.status().sweeps; return s[s.length - 1]; };

test("makerLive is asked with a callback and answers from a book scanned NOW (engine 0.1.76)", async () => {
  const { A } = engine(() => null);
  const live = { signerPk: "0xA" }, book = { "0xA": live };
  let scans = 0;
  A.book.scan = (cb) => { scans++; cb(null, book); };
  A.book.makerLive = (cur) => cur === live;
  const ask = (pk) => new Promise((r) => atomix._legHooks(A, pk, true, ME).makerLive(r));
  assert.equal(await ask("0xA"), true);
  assert.equal(await ask("0xB"), false, "a maker not in the fresh book is not live");
  assert.equal(scans, 2, "one fresh scan per question");
  A.book.scan = (cb) => cb(new Error("scan failed"));
  assert.equal(await ask("0xA"), false, "a failed scan proves nothing: not live");
  A.book.scan = () => { throw new Error("boom"); };
  assert.equal(await ask("0xA"), false, "a scan that throws: not live");
});

test("the real startLeg waits for the async makerLive and locks nothing when the maker is gone", async () => {
  const { A, sent } = engine(() => null);
  A.book.scan = (cb) => cb(null, {});
  const err = await new Promise((r) => A.engine.startLeg({ signerPk: "0xA" }, "USDT", true, "10", "10", atomix._legHooks(A, "0xA", true, ME), (e) => r(e)));
  assert.match(String(err && err.message), /that market was just withdrawn/);
  assert.deepEqual(sent, [], "no command reached the node");
});

test("halted: the real startSell refuses before anything is read, and the banner gets every key in full", async () => {
  const { A, sent } = engine(() => null);
  A.engine.configure({ rpc: {}, ethPriv: "k", ethAddr: "0x" + "ab".repeat(20), myMinimaPk: "0x" + "cd".repeat(32) });
  A.book.scan = (cb) => cb(null, { "0xA": { signerPk: "0xA" } });
  A.book.makerLive = () => true;
  A.identitywatch._setMismatch(true, true);
  const v = A.identitywatch.verdict(); v.orphanedPk = "0x" + "11".repeat(32); v.staleEth = "0x" + "22".repeat(20); v.nodeEth = "0x" + "33".repeat(20);
  const err = await new Promise((r) => A.engine.startLeg({ signerPk: "0xA", mpk: "0x01", eth: "0x02" }, "USDT", true, "10", "10", atomix._legHooks(A, "0xA", true, ME), (e) => r(e)));
  assert.equal(err.message, "Not started, nothing was locked. " + A.identitywatch.summary());
  assert.deepEqual(sent, [], "nothing was read, recorded or locked");
  const h = atomix._haltFrom(A.identitywatch);
  assert.deepEqual([h.minimaMismatch, h.ethMismatch, h.orphanedPk, h.staleEth, h.nodeEth], [true, true, v.orphanedPk, v.staleEth, v.nodeEth]);
  A.identitywatch._reset();
  assert.equal(atomix._haltFrom(A.identitywatch), null);
});

test("sell sweep: the engine's driver, best price first, disjoint pinned coins, a refused part never stops the others", async () => {
  const { A, sent } = engine((cmd) => {
    if (cmd === "getaddress") return { status: true, response: { miniaddress: CHANGE } };
    if (cmd === "balance tokenid:" + MXUSD) return { status: true, response: [{ tokenid: MXUSD, coins: "3", confirmed: "30", unconfirmed: "0", sendable: "30" }] };
    if (cmd === "coins relevant:true sendable:true tokenid:" + MXUSD + " coinage:3 checkmempool:true") return { status: true, response: [coin(1, "10"), coin(2, "10"), coin(3, "10")] };
  });
  const book = { "0xA": { signerPk: "0xA" }, "0xC": { signerPk: "0xC" } };   // 0xB withdrew after the review
  A.book.scan = (cb) => cb(null, book);
  A.book.makerLive = (cur) => !!cur;
  A.book.levelCovers = () => null;   // the fake makers carry no ladder: their level takes every part (own test below)
  const locks = [];
  A.engine.startLeg = (maker, sym, sell, minima, usdt, hooks, cb) => {
    assert.equal(hooks.makerLive.length, 1, "makerLive takes a callback");
    hooks.makerLive((live) => {
      if (!live) return cb(new Error("that market was just withdrawn — refreshing the book, try again in a moment"));
      locks.push({ maker: maker.signerPk, ids: hooks.coins.ids.slice(), change: hooks.coins.change });
      hooks.coins.sent = true;
      setTimeout(() => cb(null, "0xHASH" + maker.signerPk), 1);
    });
  };
  const legs = [["0xA", "10"], ["0xB", "5"], ["0xC", "10"]].map(([pk, m]) => ({ maker: { signerPk: pk }, minima: m, usdt: m }));
  const entry = atomix._runSweep(A, legs, true, ME);
  assert.match(entry.text, /^Sweep in progress — part 1\/3/, "a line is said before the address read");
  assert.ok(await until(() => lastSweep().done), "the sweep finishes: " + lastSweep().text);
  const t = lastSweep().text;
  assert.match(t, /^Sweep finished — part 1\/3 \(10 \S+\): locked · part 2\/3 \(5 \S+\): did not lock — that market was just withdrawn/);
  assert.match(t, /part 3\/3 \(10 \S+\): locked$/);
  assert.deepEqual(locks.map((l) => l.maker), ["0xA", "0xC"], "best-price order kept");
  assert.equal(new Set(locks.flatMap((l) => l.ids)).size, locks.flatMap((l) => l.ids).length, "no coin pinned twice");
  assert.ok(locks.every((l) => l.change === CHANGE), "change goes to the node's fresh getaddress, never the swap identity");
  assert.equal(sent.filter((c) => c === "getaddress").length, 1, "one address read per sweep");
  for (const c of sent) assert.equal(require("../main/cmdverb").refuse("test", c), "", "the shim passes " + c);
});

test("sell sweep: an unreadable change address sends no part, said with the reason", async () => {
  const { A } = engine((cmd) => (cmd === "getaddress" ? { status: true, response: { miniaddress: "0xNOTMX" } } : null));
  let started = 0; A.engine.startLeg = () => { started++; };
  atomix._runSweep(A, [{ maker: { signerPk: "0xA" }, minima: "10", usdt: "10" }], true, ME);
  assert.ok(await until(() => lastSweep().done));
  assert.match(lastSweep().text, /NOT sent — the wallet's own address for the change could not be read \(the reply carried no Mx address\), so nothing was locked/);
  assert.equal(started, 0);
});

test("engine 0.1.89: right before a lock, the maker's CURRENT level must still take the part; else nothing is locked and the part says why", async () => {
  const { A, sent } = engine(() => null);
  const m = { signerPk: "0xA" }, asked = [];
  A.book.scan = (cb) => cb(null, { "0xA": m });
  A.book.makerLive = () => true;
  A.book.levelCovers = (cur, sell, minima, usdt) => { asked.push([cur === m, sell, minima, usdt]); return minima === "10" ? "the maker's price moved: its best bid that takes 10 is now 0.98 (this part: 9.9 USDT for 10)" : null; };
  const ask = (leg) => new Promise((r) => atomix._legHooks(A, "0xA", true, ME, leg).makerLive((live, why) => r([live, why])));
  assert.deepEqual(await ask({ minima: "10", usdt: "9.9" }), [false, "Not started, nothing was locked: the maker's price moved: its best bid that takes 10 is now 0.98 (this part: 9.9 USDT for 10)."]);
  assert.deepEqual(await ask({ minima: "5", usdt: "4.95" }), [true, null]);
  assert.deepEqual(asked, [[true, true, "10", "9.9"], [true, true, "5", "4.95"]], "asked with this part's own size and price");
  assert.deepEqual(await ask(undefined), [true, null], "no part to judge: liveness only");
  const err = await new Promise((r) => A.engine.startLeg(m, "USDT", true, "10", "9.9", atomix._legHooks(A, "0xA", true, ME, { minima: "10", usdt: "9.9" }), (e) => r(e)));
  assert.match(err.message, /^Not started, nothing was locked: the maker's price moved/);
  assert.deepEqual(sent, [], "no command reached the node");
});

test("buy sweep (engine 0.1.89): every part at once, each with its OWN pinned MINIMA notice coin; no part stops another", async () => {
  const MIN = [1, 2, 3, 4].map((n) => ({ coinid: "0x" + String(n).padStart(64, "a"), tokenid: "0x00", amount: "1", tokenamount: "1" }));
  const { A } = engine((cmd) => {
    if (cmd === "getaddress") return { status: true, response: { miniaddress: CHANGE } };
    if (cmd === "balance tokenid:0x00") return { status: true, response: [{ tokenid: "0x00", coins: "4", confirmed: "4", unconfirmed: "0", sendable: "4" }] };
    if (cmd === "coins relevant:true sendable:true tokenid:0x00 coinage:3 checkmempool:true") return { status: true, response: MIN };
  });
  A.engine.configure({ rpc: { getBalance: (a, cb) => cb(new Error("unread")), gasPrice: (cb) => cb(new Error("unread")), baseFeePerGasOrZero: (cb) => cb(null, 0n) },
    ethPriv: "0x" + "11".repeat(32), ethAddr: "0x" + "ab".repeat(20), myMinimaPk: "0x" + "0b".repeat(32), onSwapsChanged: () => {} });
  A.engine._resetPinned();
  A.ethops.ensureAllowance = (o, t, need, cb) => cb(null, true);
  const seen = [], ends = [];
  A.engine.startLeg = (maker, sym, sell, minima, usdt, hooks, cb) => {
    assert.equal(sell, false); assert.equal(typeof hooks.makerLive, "function");
    seen.push([maker.signerPk, hooks.noticeCoin.ids.join(","), hooks.noticeCoin.change]);
    ends.push(() => {
      if (maker.signerPk === "0x1") return cb(Object.assign(new Error("Not started, nothing was locked. This swap needs about 0.001 more ETH for gas. Send ETH on Ethereum to 0x" + "ab".repeat(20)), { nothingLocked: true }));
      if (maker.signerPk === "0x3") return cb(Object.assign(new Error("Not started, nothing was locked. The maker could not be told about this swap (take send: the node wallet is locked), so no USDT was locked."), { nothingLocked: true }));
      hooks.noticeCoin.sent = true; cb(null, "0xH" + maker.signerPk);
    });
  };
  atomix._runSweep(A, ["0x1", "0x2", "0x3", "0x4"].map((pk) => ({ maker: { signerPk: pk }, minima: "5", usdt: "5" })), false, ME);
  assert.ok(await until(() => seen.length === 4), "all four start before any finishes: " + lastSweep().text);
  assert.deepEqual(seen.map((x) => x[0]), ["0x1", "0x2", "0x3", "0x4"], "best price first");
  assert.equal(new Set(seen.map((x) => x[1])).size, 4, "a different notice coin per part");
  assert.ok(seen.every((x) => x[2] === CHANGE), "notice change to the node's fresh getaddress");
  ends.forEach((f) => f());
  assert.ok(await until(() => lastSweep().done), lastSweep().text);
  const t = lastSweep().text;
  assert.match(t, /^Buy sweep finished — part 1\/4 \(5 USDT\): not started: Not started, nothing was locked\. This swap needs about 0\.001 more ETH for gas\. Send ETH on Ethereum to 0x(ab){20}/);
  assert.match(t, /part 2\/4 \(5 USDT\): locked, maker notified/);
  assert.match(t, /part 3\/4 \(5 USDT\): not started: Not started, nothing was locked\. The maker could not be told about this swap/);
  assert.match(t, /part 4\/4 \(5 USDT\): locked, maker notified$/, "an untold maker of part 3 no longer stops part 4");
});

test("a never-locked row has no deadline and no Refund now; a plain failure keeps them", () => {
  const { A } = engine(() => null);
  const sw = { hash: "ab".repeat(32), role: "INITIATOR", direction: "MINIMA_TO_ERC20", sellToken: "mxUSDT", sellAmount: "10", buyToken: "USDT", buyAmount: "10",
    status: "ERROR", myTimelock: 500, myLegIsMinima: true, created: 1, updated: 2 };
  const row = atomix._projectRow(A, sw, [{ event: "ERROR", note: "" }, { event: "ETH_NEVER_LOCKED", note: "the node refused the lock: Insufficient funds" }], 2000000000, 400);
  assert.equal(row.neverLocked, "the node refused the lock: Insufficient funds");
  assert.equal(row.detail, "Never locked — nothing was locked, so there is nothing to refund. Why: the node refused the lock: Insufficient funds.");
  assert.equal(row.vis, null);
  const plain = atomix._projectRow(A, sw, [], 2000000000, 400);
  assert.equal(plain.neverLocked, null); assert.equal(plain.vis.canRefund, true);
});

test("publish and plan refusals reach the screen in the engine's words", () => {
  const { A } = engine(() => null);
  assert.deepEqual(atomix._publishNote(A, { dropped: 2, live: true }), { ok: true, live: true, note: "2 levels under $5 are not published." });
  assert.deepEqual(atomix._publishNote(A, { dropped: 0, live: true }), { ok: true, live: true, note: "" });
  assert.match(atomix._publishNote(A, { dropped: 3, live: false }).note, /^Nothing was published: every level of your market is under \$5/);
  assert.equal(atomix._sweepEmptyMsg(A, { stopReason: "below-take-min", underTakeMin: "0.5" }), "The smallest swap is $1; this one is worth $0.5.");
  assert.equal(atomix._sweepEmptyMsg(A, { stopReason: "below-min" }), "That's below the makers' minimum trade size.");
});

// ---- the screen (renderer/atomix-ui.js, headless as scripts/panels-test.cjs loads it) ----
function panel() {
  const sandbox = { setTimeout, clearTimeout, setInterval, clearInterval, Math, Date, JSON, String, Number, Boolean, Array, Object, RegExp, Promise, console,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, getComputedStyle: () => ({ getPropertyValue: () => "" }),
    document: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, activeElement: null, createElement: () => ({ style: {} }), body: { appendChild() {}, insertAdjacentHTML() {} } } };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "renderer", "atomix-ui.js"), "utf8"), vm.createContext(sandbox), { filename: "atomix-ui.js" });
  const P = sandbox.AtomixPanel;
  P.init({ api: {}, esc: (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    el: () => null, toast() {}, copy() {}, TOK: {}, showConfirm: async () => false, showPrompt: async () => null, relTime: () => "now", idHtml: (v) => v, running: () => true, activeView: () => "atomix", exportKey() {} });
  return P;
}

test("screen: the halt banner is on the header of every tab, with every key whole; none when not halted", () => {
  const P = panel(), pk = "0x" + "11".repeat(32), stale = "0x" + "22".repeat(20), node = "0x" + "33".repeat(20);
  P._setStatus({ ready: true, currency: "mxusdt", halt: { summary: "Your Minima key AND your ETH wallet no longer match this node.", minimaMismatch: true, ethMismatch: true, orphanedPk: pk, staleEth: stale, nodeEth: node } });
  for (const tab of ["swap", "wallet", "activity", "market", "otc"]) {
    const h = P._header(tab);
    assert.ok(h.includes("Wallet mismatch — AtomiX halted") && h.includes(pk) && h.includes(stale) && h.includes(node), tab);
  }
  P._setStatus({ ready: true, currency: "mxusdt", halt: null });
  assert.ok(!P._header("swap").includes("halted"));
});

test("screen: a never-locked row says so, with no Refund now; sweep lines show every part", () => {
  const P = panel();
  P._setStatus({ ready: true, currency: "mxusdt" });
  const html = P._swapRows([{ hash: "ab".repeat(32), role: "INITIATOR", status: "ERROR", sellamount: "10", selltoken: "mxUSDT", buyamount: "10", buytoken: "USDT",
    neverLocked: "the node refused the lock: x", detail: "Never locked — nothing was locked, so there is nothing to refund. Why: the node refused the lock: x.", vis: null }]);
  assert.ok(html.includes(">never locked<") && html.includes("Never locked — nothing was locked") && !html.includes("Refund now"));
  P._setStatus({ ready: true, currency: "mxusdt", sweeps: [{ id: 1, text: "Sweep in progress — part 1/2 (10 mxUSDT): locked · part 2/2 (5 mxUSDT): MAY have locked (POSTED:x) — its swap card stays open until the lock is found or refunded", done: false, at: Date.now() }] });
  const s = P._sweepsHtml();
  assert.ok(s.includes("part 1/2 (10 mxUSDT): locked<br>part 2/2 (5 mxUSDT): MAY have locked"));
  P._setStatus({ ready: true, currency: "mxusdt", sweeps: [{ id: 1, text: "Sweep finished — x", done: true, at: Date.now() - 3600001 }] });
  assert.equal(P._sweepsHtml(), "", "a sweep finished over an hour ago is not shown");
});

test("screen (0.18.348): a market withdrawn with the user's own button says so and is never shown live", () => {
  const P = panel(), book = { bids: [{ p: 0.003, cap: 5000, mine: true }], asks: [] };
  const off = P._yourMarketStatus({ userOff: true, state: { withdrawn: true } }, book);
  assert.ok(off.includes("Withdrawn by you: press Publish to bring it back.") && !off.includes("LIVE"));
  assert.ok(P._yourMarketStatus({ userOff: false, state: {} }, book).includes("LIVE · 1 level on the book"));
});

test("screen (0.18.348): a taker's lock not answered: the engine's reason, when it refunds to the taker, the hashlock whole", () => {
  const P = panel(), h = "0x" + "8b".repeat(32), now = Date.now();
  const html = P._declineRows([{ hash: h, reason: "Not answered: this lock pays 20 USDT for 5000 MINIMA (0.004 each), above this maker's bids", refundMs: now + 3600000, latest: false },
    { hash: h, reason: "", refundMs: now - 60000, latest: true }], now);
  assert.ok(html.includes("Not answered: the taker's lock refunds to them at about "), html);
  assert.ok(html.includes("Not answered: the taker's lock refunded to them at about ") && html.includes(" at the latest"));
  assert.ok(html.includes("above this maker&#39;s bids") && html.includes('data-axcopy="' + h + '"') && html.includes(">" + h + "<"));
});

test("a replaced wallet: the old engine's shim reaches neither the node nor the store (a waiting sweep part cannot lock the new wallet's coins)", async () => {
  const sent = [];
  atomix._setRunner(async (cmd) => { sent.push(cmd); return { status: true, response: {} }; });
  const old = atomix._buildMds();
  const before = await new Promise((r) => old.cmd("balance", r));
  assert.equal(before.status, true);
  assert.equal(sent.length, 1);
  atomix._disown();   // invalidate() bumps the generation exactly so
  const after = await new Promise((r) => old.cmd("txncreate id:x", r));
  assert.equal(after.status, false);
  assert.match(String(after.message), /this wallet was replaced/, "0.18.348: refused before the node, so said as the node's own refusal (message)");
  assert.equal(sent.length, 1, "nothing of the old engine reached the node");
  const sql = await new Promise((r) => old.sql("SELECT 1", r));
  assert.equal(sql.status, false);
  const fresh = await new Promise((r) => atomix._buildMds().cmd("balance", r));
  assert.equal(fresh.status, true, "the new engine's shim works");
});

test("screen (0.18.349): a lock the engine is still retrying is headed Not answered yet, with no refund headline; its reason stays", () => {
  const P = panel(), h = "0x" + "9c".repeat(32), now = Date.now();
  const html = P._declineRows([{ hash: h, reason: "Not answered yet: the USDT counter-leg was not sent (x). Nothing went out; it is retried", refundMs: now + 3600000, latest: false, retrying: true }], now);
  assert.ok(html.includes(">Not answered yet</div>") && html.includes(">not answered yet<"), html);
  assert.ok(!html.includes("refunds to them") && !html.includes("refunded to them"), "no refund headline for a lock still being answered");
  assert.ok(html.includes("Nothing went out; it is retried") && html.includes('data-axcopy="' + h + '"'));
});

test("screen (0.18.349): a wallet send that MAY have gone out is a dialog held until closed, the hash whole, one click copies it all", async () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8"), i = app.indexOf("async function showUncertainSend(");
  const src = app.slice(i, app.indexOf("\n}\n", i) + 3), tx = "0x" + "5e".repeat(32), shown = [], copied = [];
  for (const [answer, s, wantCopy] of [[true, { err: "The transfer MAY have gone out: Look up tx " + tx, uncertain: true, txHash: tx }, [tx]], [false, { err: "x", uncertain: true, txHash: tx }, []],
    [true, { err: "Nothing new was sent, but an earlier attempt of a transfer MAY have gone out.", uncertain: true, txHash: "" }, []]]) {
    copied.length = 0;
    const box = { showConfirm: async (t, m, ok) => { shown.push([t, m, ok]); return answer; }, copy: (v) => copied.push(v) };
    vm.runInContext(src + "\nthis.run = showUncertainSend;", vm.createContext(box));
    await box.run(s);
    assert.deepEqual(copied, wantCopy);
  }
  assert.equal(shown[0][0], "Not confirmed"); assert.ok(shown[0][1].includes("\n\nTransaction:\n" + tx) && shown[0][2] === "Copy the transaction hash");
  assert.equal(shown[2][2], "OK", "no hash: nothing to copy");
  // both Send buttons use it, never a toast that is gone in seconds
  assert.ok(app.includes("if (s && s.uncertain) await showUncertainSend(s);") && app.includes("uncertainSend: showUncertainSend,"));
  const ui = fs.readFileSync(path.join(__dirname, "..", "renderer", "atomix-ui.js"), "utf8");
  assert.ok(ui.includes("if (s && s.uncertain) await uncertainSend(s);") && ui.includes("uncertainSend = d.uncertainSend;"));
});
