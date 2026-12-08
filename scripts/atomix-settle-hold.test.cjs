// Engine 0.1.95, sixth review part 2 (Q3): a sweep held in its wait never delays settlement, proven through the REAL host.
// The real main/atomix.js (its vm, MDS shim, SQLite store) with the real vendored engine and its real service.js, driven by
// the real startLoop (its 12-second NEWBLOCK tick, SCAN_EVERY_MS), every node command through the real process-wide signing
// queue (main/noderun.js createNodeRunner). A sell sweep is parked in its split-mining wait (the split posts, its outputs
// never appear); then a claim (a MINIMA coin locked to me whose secret I hold) and a refund (my own Minima lock past its
// timelock) come due. Both must reach the scripted node within one tick, while the sweep is still waiting.
// No app, no node, no network: Ethereum is a scripted JSON-RPC node behind main/netfetch.js. Takes about 15 s (real timers).
const test = require("node:test"), { after } = test;
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const netfetch = require("../main/netfetch");
const atomix = require("../main/atomix");
const { createNodeRunner } = require("../main/noderun");

const PK = "0x" + "CD".repeat(32), MYADDR = "Mx" + "C".repeat(60), OTHER = "0x" + "0A".repeat(32);
const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); } };
const hex32 = () => "0x" + crypto.randomBytes(32).toString("hex").toUpperCase();

// ---------------- the scripted Ethereum node ----------------
netfetch.fetchJson = async () => null;
netfetch.postText = async (url, body) => {
  const { method } = JSON.parse(body);
  const ok = (result) => JSON.stringify({ jsonrpc: "2.0", id: 1, result }), no = (message) => JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } });
  switch (method) {
    case "eth_chainId": return ok("0x1");
    case "eth_blockNumber": return ok("0x1000");
    case "eth_getBlockByNumber": return ok({ number: "0x1000", hash: "0x" + "00".repeat(32), timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16), baseFeePerGas: "0x3b9aca00", transactions: [] });
    case "eth_getTransactionCount": return ok("0x0");
    case "eth_gasPrice": return ok("0x3b9aca00");
    case "eth_getBalance": return ok("0xde0b6b3a7640000");
    case "eth_call": return ok("0x" + "0".repeat(768));
    case "eth_getTransactionByHash": return ok(null);
    default: return no("method not scripted: " + method);
  }
};

// ---------------- the scripted Minima node ----------------
const T00 = Date.now();
const node = { log: [], mine: [], splitPosted: 0, tip: () => 2447500 + Math.floor((Date.now() - T00) / 1000) };
const BIG = { coinid: "0x" + "B1".repeat(32), tokenid: "0x00", amount: "500", tokenamount: "500", address: MYADDR, state: {} };
async function scripted(cmd) {
  node.log.push([Date.now(), cmd]);
  if (cmd === "checkmode") return { status: true, response: { writemode: true, dblocked: false } };
  if (/^random size:/.test(cmd)) return { status: true, response: { random: "0x" + crypto.randomBytes(64).toString("hex") } };
  if (cmd === "vault action:seed") return { status: true, response: { seed: "test seed words for this desktop only" } };
  if (cmd === "seedrandom modifier:ethbridge") return { status: true, response: { seedrandom: "0x" + "11".repeat(32) } };
  if (/^scripts address:/.test(cmd)) return { status: true, response: { miniaddress: cmd.slice("scripts address:".length) } };
  if (cmd === "getaddress") return { status: true, response: { miniaddress: MYADDR, address: "0x" + "AB".repeat(32), publickey: PK } };
  if (cmd === "keys action:list") return { status: true, response: { keys: [{ publickey: PK }], total: 1 } };
  if (cmd === "txnlist") return { status: true, response: [] };
  if (cmd === "block") return { status: true, response: { block: node.tip() } };
  if (/^balance tokenid:/.test(cmd)) return { status: true, response: [{ tokenid: "0x00", confirmed: "500", unconfirmed: "0", sendable: "500", coins: "1" }] };
  // my sendable MINIMA: one big coin; the split's outputs never appear (the sweep waits for them)
  if (/^coins relevant:true sendable:true tokenid:0x00 /.test(cmd)) return { status: true, response: [BIG] };
  // settlement scans by state (my key, or a hashlock) at an HTLC address
  const st = /^coins coinage:\d+ state:([0-9A-F]+) address:(\S+)/.exec(cmd);
  if (st) return { status: true, response: st[2] === atomix._ctx().AX.htlc.ADDRESS ? node.mine.filter((c) => [c.state[0], c.state[4], c.state[5]].some((v) => String(v).replace(/^0x/i, "").toUpperCase() === st[1])) : [] };
  if (/^coins /.test(cmd) || /^coinnotify /.test(cmd)) return { status: true, response: [] };
  if (/^send amount:0\.000000001 /.test(cmd)) return { status: true, response: { txpowid: "0x" + crypto.randomBytes(32).toString("hex") } };   // the market's tombstone on switching
  if (/^txnpost /.test(cmd)) { if (node.log.some(([, c]) => /^txnoutput .* address:Mx/.test(c))) node.splitPosted++; return { status: true, response: { txpowid: "0x" + crypto.randomBytes(32).toString("hex") } }; }
  if (/^txncheck /.test(cmd)) return { status: true, response: { valid: { basic: true, signatures: true, mmrproofs: true, scripts: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 } };
  if (/^txn/.test(cmd)) return { status: true, response: { id: "x" } };
  return { status: false, message: "not scripted: " + cmd };
}
const queue = createNodeRunner(scripted, { pauseMs: 50, minHoldMs: 0 });
atomix._setRunner((cmd, opts) => queue.run(cmd, null, opts));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-axhold-"));
atomix._setDataDir(dir);
after(() => { try { atomix.stopLoop(); atomix.flush(); } catch (e) { /* torn down */ } fs.rmSync(dir, { recursive: true, force: true }); });

let A = null, ctx = null;
const call = (fn) => new Promise((res) => fn(res));

test("a sweep parked in its wait: a claim and a refund that come due go out on the next 12-second tick", { timeout: 90000 }, async () => {
  await atomix.init();
  await until(() => atomix.status().ready, 20000);
  ctx = atomix._ctx(); A = ctx.AX;
  await until(() => !ctx.POLLING, 20000);
  await atomix.switchCurrency("minima");
  assert.equal(A.trading.active().key, "minima");
  // the sweep's waits are the engine's own timers; unref'd only so this file can exit once the test is over
  A.engine._setLater((f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; });

  // 0. the real loop: its first tick at once, then every 12 s. Nothing in this test fires an event by hand.
  const loopAt = Date.now();
  atomix.startLoop();
  await until(() => !ctx.POLLING && Date.now() - loopAt > 1000, 10000);

  // 1. the sweep: two parts; it reads my one big coin, splits it, then waits for the split's outputs, which never come
  const said = [];
  A.engine.sweepSell([{ maker: { signerPk: OTHER }, minima: "100", usdt: "0.3" }, { maker: { signerPk: OTHER }, minima: "200", usdt: "0.6" }],
    () => ({}), (t) => said.push(t));
  await until(() => said.some((t) => /getting its own coin ready/.test(t)) && node.log.some(([, c]) => /^txnpost /.test(c)), 20000);
  const parked = said[said.length - 1];
  assert.match(parked, /^Sweep in progress/, "the sweep is in its wait: " + parked);

  // 2. a claim and a refund come due NOW: a MINIMA coin locked to me for a hashlock whose secret I hold, and my own lock
  //    past its timelock. Their swap rows are written the way the engine writes them.
  const secret = hex32(), CH = "0x" + crypto.createHash("sha256").update(Buffer.from(secret.slice(2), "hex")).digest("hex").toUpperCase(), RH = hex32();
  const tipNow = node.tip(), unix = Math.floor(Date.now() / 1000), H = A.htlc;
  await call((cb) => A.swapdb.upsertSwap({ hash: CH, role: "INITIATOR", direction: "ERC20_TO_MINIMA", sellToken: "USDT", sellAmount: "0.3", buyToken: "MINIMA",
    buyAmount: "100", counterparty: OTHER, status: "LOCKED", contractId: "", myTimelock: unix + 7200, myLegIsMinima: false }, cb));
  await call((cb) => A.swapdb.insertSecret(CH, secret, cb));
  await call((cb) => A.swapdb.upsertSwap({ hash: RH, role: "INITIATOR", direction: "MINIMA_TO_ERC20", sellToken: "MINIMA", sellAmount: "50", buyToken: "USDT",
    buyAmount: "0.15", counterparty: OTHER, status: "STARTED", contractId: "", myTimelock: tipNow - 10, myLegIsMinima: true }, cb));
  node.mine = [
    { coinid: "0x" + "C1".repeat(32), tokenid: "0x00", amount: "100", tokenamount: "100", address: H.ADDRESS, created: String(tipNow - 5),
      state: { 0: OTHER, 1: "0.3", 2: "[ETH:0xdac17f958d2ee523a2206206994597c13d831ec7]", 3: String(tipNow + 400), 4: PK, 5: CH, 6: "0x" + "77".repeat(20), 7: "FALSE" } },
    { coinid: "0x" + "C2".repeat(32), tokenid: "0x00", amount: "50", tokenamount: "50", address: H.ADDRESS, created: String(tipNow - 300),
      state: { 0: PK, 1: "0.15", 2: "[ETH:0xdac17f958d2ee523a2206206994597c13d831ec7]", 3: String(tipNow - 10), 4: OTHER, 5: RH, 6: "0x" + "77".repeat(20), 7: "FALSE" } }
  ];
  const due = Date.now(), seen = node.log.length;
  const nextTick = loopAt + 12000 * Math.ceil((due - loopAt) / 12000);   // the first tick after they came due
  const posted = (port, value) => node.log.slice(seen).find(([, c]) => /^txnstate /.test(c) && c.includes(" port:" + port + " value:" + value));
  const claimAt = () => { const s = posted(100, secret); return s && s[0]; };
  const refundTxn = () => node.log.slice(seen).find(([, c]) => /^txninput /.test(c) && c.includes(" coinid:" + node.mine[1].coinid));
  await until(() => claimAt() && refundTxn() && node.log.slice(seen).filter(([, c]) => /^txnpost /.test(c)).length >= 2, 30000);
  const claimMs = claimAt() - due, refundMs = refundTxn()[0] - due;
  const signs = node.log.slice(seen).filter(([, c]) => /^txnsign /.test(c)).length;
  atomix.stopLoop();

  const late = (ms) => due + ms - nextTick;   // how long after that tick it reached the node
  assert.ok(claimMs <= 12000 + 2000 && late(claimMs) >= -50 && late(claimMs) <= 2000, "the claim (its secret in the transaction) went out on the first tick after it came due: "
    + claimMs + " ms after, " + late(claimMs) + " ms after that tick");
  assert.ok(refundMs <= 12000 + 2000 && late(refundMs) >= -50 && late(refundMs) <= 2000, "the refund of my expired lock went out on the first tick after it came due: "
    + refundMs + " ms after, " + late(refundMs) + " ms after that tick");
  assert.ok(signs >= 2, "both were signed through the real signing queue (" + signs + " txnsign)");
  assert.match(said[said.length - 1], /^Sweep in progress/, "and the sweep is still in its wait, nothing locked: " + said[said.length - 1]);
  assert.ok(!said.some((t) => /: locked|locking…/.test(t)), "no part of the sweep locked or started locking");
});
