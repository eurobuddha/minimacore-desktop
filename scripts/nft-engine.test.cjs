// The shared StateNFT mint engine (0.20.43, docs/ATELIER-SALON-PORT.md §4.1, slice S1): the REAL main/nftjobs.js host runs
// the REAL resources/nftwallet.jar (scripts/build-nft-helper.sh) against a scripted node, over the same stdio protocol the
// app uses. Needs a `java` on PATH: this suite runs the engine, so it is its own suite and never in the hermetic set.
"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), Module = require("module");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nft-engine-"));
const LOGS = [];
const load = Module._load;
Module._load = function (request) {
  if (request === "electron") return { app: { getPath: () => DIR, isPackaged: false, getVersion: () => "test" } };
  if (/(^|\/)node-manager$/.test(request)) return { javaPath: () => "java", log: (l) => LOGS.push(String(l)) };
  return load.apply(this, arguments);
};
const wallet = require("../main/webwallet");
const jobs = require("../main/nftjobs");
const nftwallet = require("../main/nftwallet");

const PK = "0x" + "AB".repeat(32), ADDR = "0x" + "CD".repeat(32);
const TOKEN = "0x" + "EF".repeat(32), T2 = "0x" + "E2".repeat(32), T3 = "0x" + "E3".repeat(32);
const coin = (n) => "0x" + n.toString(16).toUpperCase().padStart(64, "0");
const script = (mode) => "LET s=PREVSTATE(0) IF s EQ 0 AND SIGNEDBY(" + PK + ") THEN RETURN TRUE ENDIF RETURN SAMESTATE("
  + (mode === "url" ? "0 0" : "0 1") + ") AND VERIFYOUT(@INPUT GETOUTADDR(@INPUT) @AMOUNT @TOKENID TRUE)";

/** A scripted node: what the wallet holds, and every command sent, grouped per transaction. */
let TIP = 0;   // every scripted node starts at a block no earlier test used: the host runs one tick per block
function makeNode() {
  const n = { tip: (TIP += 10000), coins: [], chain: [], balance: [], tokens: {}, sent: [], txns: {}, posted: [], onPost: null, post: () => ({ status: true, response: { txpowid: coin(0xF00D) } }),
    create: () => ({ status: true, response: { txpowid: coin(0xBEEF) } }),
    txlist: (id) => {   // the transaction as built: its one input and one output
      const cmds = n.txns[id] || [], input = (cmds.find(c => c.startsWith("txninput")) || "").split("coinid:")[1], out = cmds.find(c => c.startsWith("txnoutput")) || "";
      const get = (k) => (out.match(new RegExp(" " + k + ":(\\S+)")) || [])[1];
      return { transactionid: coin(0x7A), inputs: [{ coinid: input }], outputs: [{ coinid: coin(0x0F), address: get("address"), tokenid: get("tokenid"), tokenamount: get("amount") }] };
    }, check: () => ({ status: true, response: { coins: [{ difference: "0" }], validtransaction: true } }), sign: null,
    tipBlock: () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "65536" } } } }) };
  n.reply = async (cmd) => {
    n.sent.push(cmd);
    const p = (k) => (cmd.match(new RegExp("(?:^| )" + k + ":(\\S+)")) || [])[1];
    const ok = (response) => ({ status: true, response });
    const verb = cmd.split(" ")[0];
    if (cmd === "keys action:list") return ok({ keys: [{ modifier: "0x00", publickey: PK }] });
    if (cmd === "block") return ok({ block: n.tip, hash: coin(n.tip) });
    if (cmd === "getaddress") return ok({ address: ADDR, publickey: PK, miniaddress: "MxTEST" });
    if (cmd === "balance") return ok(n.balance);
    if (verb === "tokens") { const t = n.tokens[p("tokenid")]; return t ? ok(t) : { status: false, error: "token not found" }; }
    if (verb === "checkaddress") return ok({ "0x": p("address"), relevant: p("address") === ADDR, simple: p("address") === ADDR });   // ADDR is this wallet's
    if (verb === "coins") {
      let list = /relevant:true/.test(cmd) ? n.coins : n.coins.concat(n.chain);
      if (p("tokenid")) list = list.filter(c => c.tokenid === p("tokenid"));
      if (p("coinid")) list = list.filter(c => c.coinid === p("coinid"));
      if (p("coinage")) list = list.filter(c => c.created === undefined || n.tip - Number(c.created) >= Number(p("coinage")));   // a coin made at block `created`
      return ok(JSON.parse(JSON.stringify(list)));
    }
    if (verb === "tokencreate") return n.create(cmd);
    if (cmd === "txpow txpowid:" + coin(n.tip)) return n.tipBlock();
    if (/^txn/.test(verb)) {
      const id = p("id");
      if (verb === "txncreate") n.txns[id] = [];
      (n.txns[id] = n.txns[id] || []).push(cmd);
      if (verb === "txncheck") return n.check(id);
      if (verb === "txnsign" && n.sign) return n.sign(cmd);
      if (verb === "txnpost") { n.posted.push([id, n.txns[id].slice()]); if (n.onPost) n.onPost(id, cmd); return n.post(id, cmd); }
      if (verb === "txnlist") return ok({ transaction: n.txlist(id) });
      if (verb === "txndelete") return ok("Deleted");
      return ok({});
    }
    if (verb === "history") return ok({ txpows: [] });
    if (verb === "txpow") return ok({ found: false });
    return { status: false, error: "not scripted: " + cmd };
  };
  wallet._setRunner(async (cmd) => n.reply(cmd));
  return n;
}
const stateFile = () => path.join(DIR, "nftwallet", PK + ".json");
function writeState(collections, extra = {}) {
  fs.mkdirSync(path.join(DIR, "nftwallet"), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify({ collections, pending: {}, payments: [], distributions: [], ...extra }));
}
const readState = () => JSON.parse(fs.readFileSync(stateFile(), "utf8"));
const row = (o) => ({ id: 1, name: "Gallery", description: "", mode: "url", size: 2, base: "https://x.org/a/", ext: ".png", icon: "", webvalidate: "", externalurl: "",
  creatoraddr: ADDR, creatorpk: PK, tokenid: TOKEN, phase: "STAMP", posted: 1, postedat: 1, error: "",
  items: [{ idx: 1, image: "https://x.org/a/1.png", coinid: "" }, { idx: 2, image: "https://x.org/a/2.png", coinid: "" }], ...o });
const blank = (id, amount = "1") => ({ coinid: coin(id), address: ADDR, tokenid: TOKEN, tokenamount: amount, amount: "0.000000000001", state: [{ port: 0, type: 1, data: "0" }] });
const sealed = (id, idx) => ({ ...blank(id), state: [{ port: 0, type: 1, data: String(idx) }] });
async function tick(n, blocks = 1) { n.tip += blocks; await jobs.tick(); }
/** [coinid, index] of every stamp the engine posted (a txn id can be built again: each post is kept as it was sent). */
const stamps = (n) => n.posted.filter(([id]) => /^st/.test(id))
  .map(([, cmds]) => [cmds.find(c => c.startsWith("txninput")).split("coinid:")[1], cmds.find(c => / port:0 value:/.test(c)).split("value:")[1]]);
const posts = (n, prefix) => n.sent.filter(c => c.startsWith("txnpost id:" + prefix));

test("★ a SPLIT signs with the creator key, not only publickey:auto (the Gallery Bibeau drop)", async () => {
  const n = makeNode();
  writeState([row({ phase: "SPLIT", size: 4 })]);
  n.coins = [blank(1, "4")];
  await tick(n);
  const split = Object.entries(n.txns).find(([id]) => /^sp/.test(id));
  assert.ok(split, "a split transaction was built");
  assert.ok(split[1].includes("txnsign id:" + split[0] + " publickey:" + PK), "split signed by the creator key: " + split[1].join(" | "));
  assert.ok(posts(n, split[0]).length === 1);
});

test("★ a STAMP signs with the creator key", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [blank(1), blank(2)];
  await tick(n);
  const s = Object.entries(n.txns).filter(([id]) => /^st/.test(id));
  assert.ok(s.length >= 1, "a stamp was built");
  for (const [id, cmds] of s) assert.ok(cmds.includes("txnsign id:" + id + " publickey:" + PK), "stamp " + id + " signed by the creator key");
});

test("★ a unit coin reported as tokenamount \"1.000000\" is a blank and gets stamped (the 2026-08-10 deadlock)", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [blank(1, "1.000000"), blank(2, "1.0")];
  await tick(n);
  assert.deepEqual(stamps(n).map(s => s[0]).sort(), [coin(1), coin(2)]);
});

test("★ the edition index is reserved in the saved row BEFORE the stamp's txnpost reaches the node", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [blank(1)];
  const seen = [];
  n.onPost = (id) => { if (/^st/.test(id)) seen.push(readState().collections[0].items.find(i => i.coinid === coin(1))); };
  await tick(n);
  assert.equal(seen.length, 1, "one stamp posted");
  assert.ok(seen[0] && seen[0].idx === 1 && Number.isInteger(seen[0].reservedat), "the index was on disk with its coin at post time: " + JSON.stringify(seen[0]));
});

test("★ two blanks and a stale chain view never seal the same index on two coins", async () => {
  const n = makeNode();
  writeState([row({ size: 3, items: [1, 2, 3].map(i => ({ idx: i, image: "https://x.org/a/" + i + ".png", coinid: "" })) })]);
  n.coins = [blank(1), blank(2), blank(3)];
  await tick(n);
  // Stale view: coin 1 is spent (its seal not visible yet), coins 2 and 3 still look blank
  n.coins = [blank(2), blank(3)];
  await tick(n);
  await tick(n, 7);   // past the 6-block spend lock: dead reservations are re-posted, onto their own coins only
  await tick(n);
  const byIndex = {};
  for (const [c, idx] of stamps(n)) (byIndex[idx] = byIndex[idx] || new Set()).add(c);
  for (const [idx, coins] of Object.entries(byIndex)) assert.equal(coins.size, 1, "index " + idx + " was sealed onto " + [...coins].join(", "));
});

test("★ every coin sealed but fewer distinct designs than the size is DAMAGED, and the engine stops posting", async () => {
  const n = makeNode();
  writeState([row({ size: 3, items: [1, 2, 3].map(i => ({ idx: i, image: "", coinid: "" })) })]);
  n.coins = [sealed(1, 1), sealed(2, 1), sealed(3, 2)];
  await tick(n);
  const r = readState().collections[0];
  assert.equal(r.phase, "DAMAGED");
  assert.match(r.error, /only 2 of 3 designs are distinct/);
  assert.equal(n.sent.filter(c => c.startsWith("txnpost")).length, 0);
});

test("★ a collection create is posted once: never again after a lost answer, a restart, 25 blocks, Retry or Recover", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => { throw new Error("RPC timeout"); };   // the node may have taken it: the outcome is unknown
  await tick(n);
  const creates = () => n.sent.filter(c => c.startsWith("tokencreate")).length;
  assert.equal(creates(), 1);
  assert.equal(readState().collections[0].error, "", "a create with no answer is not reported as failed");
  await tick(n, 25);
  try { await jobs.recover(PK, 1, "retry"); } catch (e) { /* refused: there is no retry */ }
  try { await jobs.recover(PK, 1, "recover"); } catch (e) { /* the old engine had no recover */ }
  await tick(n, 3);
  await tick(n, 30);
  assert.equal(creates(), 1, "tokencreate sent " + creates() + " times");
  await assert.rejects(jobs.recover(PK, 1, "retry"), /unavailable/);
});

test("★ a tokencreate the node clearly refused frees the job: FAILED with the node's own error, never posted again; a new mint is a new job", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => ({ status: false, error: "Insufficient funds! Required 0.01" });
  await tick(n);
  await tick(n, 30);
  let st = readState(), r = st.collections[0];
  assert.deepEqual([r.phase, r.error], ["FAILED", "Insufficient funds! Required 0.01"], "the node's real reason, not \"already recorded\"");
  assert.deepEqual([r.posted, r.postedat, st.creates["1"]], [0, 0, undefined], "its create record is released, posted reset");
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 1, "parked: never reposted by itself");
  assert.deepEqual(await jobs.activeWork(), { mints: 0, sends: 0, distributions: 0 }, "a failed job holds nothing");
  // the user's own Recover starts it again (the wallet is read for an exact match first; nothing matches: it is posted)
  await jobs.recover(PK, 1, "recover");
  n.create = () => ({ status: false, error: "Insufficient funds! Required 0.01" });
  await tick(n);
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 2, "posted again only after the user's Recover");
  n.create = () => ({ status: true, response: { txpowid: coin(0xBEEF) } });
  // the same collection again is refused while job 1 can still be recovered (LOW-1); another one is a new job
  await assert.rejects(jobs.mint(PK, { kind: "Collection", name: "Gallery", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" }),
    /^Error: The same collection is already being created \(job 1\)\. Nothing was queued: its creation failed, so use Recover mint on it\.$/);
  const { job } = await jobs.mint(PK, { kind: "Collection", name: "Gallery II", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" });
  await tick(n);
  const creates = n.sent.filter(c => c.startsWith("tokencreate"));
  assert.equal(creates.length, 3);
  r = readState().collections.find(x => x.id === job);
  assert.notEqual(job, 1);
  assert.deepEqual([r.phase, r.posted, r.error], ["CREATE", 1, ""]);
});

test("★ an ambiguous tokencreate (no answer, pending, or refused with a txpowid) stays held: journaled, never reposted", async () => {
  for (const [what, create] of [["timeout", () => { throw new Error("RPC timeout"); }], ["pending", () => ({ status: true, pending: true })],
    ["status:false with a txpowid", () => ({ status: false, error: "mining interrupted", response: { txpowid: coin(0xABC) } })]]) {
    const n = makeNode();
    writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
    n.create = create;
    await tick(n);
    await tick(n, 30);
    const r = readState(), c = r.collections[0];
    assert.equal(c.phase, "CREATE", what);
    assert.match(c.error, /already recorded/, what);
    assert.ok(r.creates["1"], what + ": journaled");
    assert.equal(n.sent.filter(x => x.startsWith("tokencreate")).length, 1, what + ": never reposted");
  }
});

test("★ a stamp whose txnpost got no answer is counted as posted, cleaned up, and never re-posted as failed", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [blank(1)];
  n.post = (id) => { if (/^st/.test(id)) throw new Error("RPC timeout"); return { status: true, response: {} }; };
  await tick(n);
  const r = readState().collections[0];
  assert.equal(r.error, "", "no failure recorded: " + r.error);
  const [[id, cmds]] = Object.entries(n.txns);
  assert.equal(cmds[cmds.length - 1], "txndelete id:" + id, "the local transaction is deleted after the post");
  await tick(n);   // the coin is still blank in this view, inside its spend lock: nothing is posted again
  assert.equal(posts(n, "st").length, 1);
});

test("★ CREATE binds only an EXACT metadata match, and two exact matches wait for the user's choice", async () => {
  const meta = { name: "Gallery", description: "", mode: "url", size: 2, base: "https://x.org/a/", ext: ".png" };
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  // same name, size and mode, another description: a different collection, never adopted
  n.balance = [{ tokenid: TOKEN, token: { ...meta, description: "someone else's" }, confirmed: "2", sendable: "2" }];
  n.tokens[TOKEN] = { tokenid: TOKEN, token: { name: { ...meta, description: "someone else's" } }, script: script("url") };
  await tick(n);
  assert.notEqual(readState().collections[0].tokenid, TOKEN, "a near match was adopted");
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 1);

  const m = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  m.balance = [T2, T3].map(t => ({ tokenid: t, token: { ...meta, webvalidate: "", signtype: "minima", signedby: PK }, confirmed: "2", sendable: "2" }));
  for (const t of [T2, T3]) m.tokens[t] = { tokenid: t, token: { name: meta }, script: script("url") };
  await tick(m);
  let r = readState().collections[0];
  assert.deepEqual(r.creatematches, [T2, T3]);
  assert.match(r.error, /Choose the token to finish below; no new collection will be created/);
  assert.equal(m.sent.filter(c => c.startsWith("tokencreate")).length, 0);
  await jobs.recover(PK, 1, "choose", { tokenid: T3 });
  await tick(m);
  r = readState().collections[0];
  assert.equal(r.tokenid, T3);
  assert.equal(r.phase, "MOVE");
  assert.equal(m.sent.filter(c => c.startsWith("tokencreate")).length, 0);

  // one exact match: bound at once, nothing created
  const one = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  one.balance = [{ tokenid: T2, token: { ...meta, webvalidate: "" }, confirmed: "2", sendable: "2" }];
  one.tokens[T2] = { tokenid: T2, token: { name: meta }, script: script("url") };
  await tick(one);
  assert.deepEqual([readState().collections[0].tokenid, readState().collections[0].phase], [T2, "MOVE"]);
  assert.equal(one.sent.filter(c => c.startsWith("tokencreate")).length, 0);
});

const GOLDEN_URL = '{"name":"Gallery","description":"d\\/e","mode":"url","size":2,"base":"https:\\/\\/x.org\\/a\\/","ext":".png","url":"https:\\/\\/x.org\\/i.png","external_url":"https:\\/\\/x.org"}';
const GOLDEN_EMBED = '{"name":"Plates","description":"","mode":"embed","size":2,"url":"<artimage>QUJD"}';
test("★ the collection's tokencreate metadata is Android's org.json string, byte for byte (key order, \\/)", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0, description: "d/e", icon: "https://x.org/i.png", externalurl: "https://x.org" }),
    row({ id: 2, name: "Plates", mode: "embed", base: "", ext: "", phase: "CREATE", tokenid: "", posted: 0, postedat: 0, icon: "QUJD",
      items: [{ idx: 1, image: "AAAA", coinid: "" }, { idx: 2, image: "BBBB", coinid: "" }] })]);
  await tick(n);
  const sent = n.sent.filter(c => c.startsWith("tokencreate"));
  assert.equal(sent.length, 2);
  const metaOf = (c) => c.slice("tokencreate name:".length, c.indexOf(" amount:"));
  assert.equal(metaOf(sent[0]), GOLDEN_URL);
  assert.equal(sent[0].slice(sent[0].indexOf(" amount:")), " amount:2 decimals:0 script:\"" + script("url") + "\" state:{\"0\":\"0\"} signtoken:" + PK);
  assert.equal(metaOf(sent[1]), GOLDEN_EMBED);
  assert.ok(sent[1].endsWith(" signtoken:" + PK));
});

const MINT = { name: "Tok", description: "", amount: "1000", decimals: 2, ticker: "TK", burn: "0", external: "", webvalidate: "", extra: {} };
test("★ a Token minted without the old sign option is still signed (signtoken), in NFTwallet's key order", async () => {
  const n = makeNode();
  writeState([]);
  await jobs.mint(PK, { kind: "Token", ...MINT, icon: "https://x.org/t.png" });
  await jobs.mint(PK, { kind: "NFT", ...MINT, name: "Pic", amount: "3", decimals: 0, ticker: "", description: "a/b", creator: "Me", icon: "QUJD", webvalidate: "https://x.org/v.txt" });
  const [token, nft] = n.sent.filter(c => c.startsWith("tokencreate"));
  assert.equal(token, 'tokencreate name:{"name":"Tok","ticker":"TK","url":"https://x.org/t.png"} amount:1000 decimals:2 signtoken:' + PK);
  assert.equal(nft, 'tokencreate name:{"name":"Pic","url":"<artimage>QUJD</artimage>","description":"a/b","owner":"Me","webvalidate":"https://x.org/v.txt","nft":"true"} amount:3 decimals:0 webvalidate:https://x.org/v.txt signtoken:' + PK);
});

test("★ the stall watchdog re-derives a stamp that has not moved for 8 ticks", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [sealed(1, 1), blank(2)];   // the stamp of coin 2 is posted, then never shows on chain
  LOGS.length = 0;
  for (let i = 0; i < 11; i++) await tick(n);
  assert.ok(LOGS.some(l => /no progress for 8 ticks — self-recovering/.test(l)), LOGS.join("\n"));
  assert.ok(LOGS.some(l => /RECOVER — chain shows 2 coins/.test(l)));
});

test("★ embedded plates are capped by the signed-record budget, not a fixed 8000", async () => {
  makeNode();
  writeState([]);
  const plate = (n) => "A".repeat(n);
  // no icon: the room is 10567 − the record; a 9000-character plate fits
  await jobs.mint(PK, { kind: "Collection", name: "Big", description: "", size: 2, mode: "embed", images: [plate(9000), plate(9000)], icon: "" });
  // an embedded icon eats the room: refused before anything is queued, with the numbers
  await assert.rejects(jobs.mint(PK, { kind: "Collection", name: "Iconic", description: "", size: 2, mode: "embed", images: [plate(8000), plate(8000)], icon: plate(5000) }),
    /largest image 8000B exceeds the \d+B image budget left by the signed record/);
  assert.deepEqual(readState().collections.map(r => r.name), ["Big"]);
});

test("★ freezing NFTwallet is refused while a mint or a transfer is under way (decision 9), allowed when idle", async () => {
  const freeze = require("../main/freeze.js");
  const make = () => freeze.create({ load: () => [], save() {}, readMs: 2000,
    engines: { nftwallet: { blockers: async () => freeze.nftwalletBlockers(await jobs.activeWork().catch(() => null)) } } });
  writeState([row()], { payments: [{ id: "x", kind: "transfer", status: "unknown", time: Date.now(), inputs: [coin(9)] }] });
  await assert.rejects(make().set("nftwallet", true), /NFTwallet is still minting or sending NFTs[\s\S]*1 collection mint is under way[\s\S]*1 NFT transfer sent in the last hour is not confirmed yet/);
  writeState([row({ phase: "DONE" })], { payments: [{ id: "x", kind: "transfer", status: "confirmed", time: Date.now() }] });
  assert.deepEqual(await make().set("nftwallet", true), ["nftwallet"]);
});

// ---- a guard (this held on 0.20.42 too; kept so it stays true) ----

test("every failing transaction path ends in txndelete (unbalanced, refused signature, refused post)", async () => {
  for (const fail of ["check", "sign", "post"]) {
    const n = makeNode();
    writeState([row()]);
    n.coins = [blank(1)];
    if (fail === "check") n.check = () => ({ status: true, response: { coins: [{ difference: "1" }] } });
    if (fail === "sign") n.sign = () => ({ status: false, error: "no such key" });
    if (fail === "post") n.post = () => ({ status: false, error: "Coin already spent" });
    await tick(n);
    const [[id, cmds]] = Object.entries(n.txns);
    assert.equal(cmds[cmds.length - 1], "txndelete id:" + id, fail + ": " + cmds.join(" | "));
    assert.notEqual(readState().collections[0].error, "", fail + " is reported");
  }
});

test("main's mirror of the engine's record (the budget check before a job is queued) measures the jar's exact string", () => {
  const r = row({ description: "d/e", icon: "https://x.org/i.png", externalurl: "https://x.org", size: 2 });
  assert.equal(jobs._androidJson(jobs._collectionMeta(r)), GOLDEN_URL);
  assert.equal(jobs._androidJson(jobs._collectionMeta({ ...r, name: "Plates", mode: "embed", icon: "QUJD", externalurl: "", description: "" })), GOLDEN_EMBED);
});

test("★ a collection name survives the engine's round trip as UTF-8 under a C locale", async () => {
  const n = makeNode();
  const name = "Café · 日本 — ünï";
  const kept = { a: [1, "x/y", null, 1733200000000], b: "é" };
  writeState([row({ name, phase: "SPLIT", size: 2, keepme: kept, previousPhase: "MOVE", burialInputs: [] })]);
  n.coins = [blank(1, "2")];
  const env = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  process.env.LANG = "C"; process.env.LC_ALL = "C";
  try { await tick(n); } finally { for (const k of Object.keys(env)) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; } }
  const after = readState().collections[0];
  assert.equal(after.name, name);
  assert.deepEqual([after.keepme, after.previousPhase, after.burialInputs], [kept, "MOVE", []], "fields the engine does not know survive its round trip");
});

test("the web-validation document is uploaded once, with the token id as its bytes, after the token id is known", async () => {
  makeNode();
  writeState([row({ phase: "DONE", wvauto: 1, wvrel: "atelier/gallery-validate-abc.txt", wvdone: 0 })]);
  const calls = [];
  jobs.setValidationUploader(async (bytes, rel, type) => { calls.push([bytes.toString("utf8"), rel, type]); });
  try {
    await jobs.tick();
    for (let i = 0; i < 20 && readState().collections[0].wvdone !== 1; i++) await new Promise(r => setTimeout(r, 25));
    await jobs.tick();
  } finally { jobs.setValidationUploader(null); }
  assert.deepEqual(calls, [[TOKEN, "atelier/gallery-validate-abc.txt", "text/plain"]]);
  assert.equal(readState().collections[0].wvdone, 1);
});

test("★ a collection icon sealed as \"<artimage>B64\" with no closing tag (the engine's and the phones' form) is shown", () => {
  const ctx = { window: {} };
  require("vm").runInNewContext(fs.readFileSync(path.join(__dirname, "..", "renderer", "tokenicons.js"), "utf8"), ctx);
  const resolve = (raw) => ctx.window.TOK.resolveIcon(raw).data;
  const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  assert.equal(resolve("<artimage>" + b64), "data:image/jpeg;base64," + b64);
  assert.equal(resolve("<artimage>" + b64 + "</artimage>"), "data:image/jpeg;base64," + b64);
});

// ---- the 0.20.43 security audit ----

const items3 = (o = {}) => [1, 2, 3].map(i => ({ idx: i, image: "https://x.org/a/" + i + ".png", coinid: "", ...(o[i] || {}) }));
test("★ audit HIGH: an index whose coin left the wallet is never sealed again (the auditor's PoC: idx 1 on …51 gone, reserved tip-100; blanks 2 and 3)", async () => {
  const n = makeNode();
  const C51 = "0x" + "51".repeat(32);
  writeState([row({ size: 3, items: items3({ 1: { coinid: C51, reservedat: n.tip - 100 } }) })]);
  n.coins = [blank(2), blank(3)];
  for (let i = 0; i < 4; i++) await tick(n, 70);
  assert.ok(stamps(n).length >= 2, "the free indices are stamped");
  assert.ok(!stamps(n).some(([, idx]) => idx === "1"), "index 1 re-sealed: " + JSON.stringify(stamps(n)));
  // the same, as it happens: the chain showed #1 sealed on …51, then …51 was sold
  const m = makeNode();
  writeState([row({ size: 3, items: items3() })]);
  m.coins = [{ ...sealed(0x51, 1), coinid: C51 }, blank(2), blank(3)];
  await tick(m);
  assert.equal(readState().collections[0].items.find(i => i.idx === 1).sealed, 1, "a seal seen on chain is marked");
  m.coins = [blank(2), blank(3)];
  for (let i = 0; i < 4; i++) await tick(m, 70);
  assert.ok(!stamps(m).some(([, idx]) => idx === "1"), "index 1 re-sealed: " + JSON.stringify(stamps(m)));
});

const ED = (id, idx) => ({ ...sealed(id, idx), token: { decimals: "0", script: script("url") }, age: "10" });
test("★ audit HIGH: no edition leaves the wallet while its collection is still minting (canDepart, in nftwallet.move itself)", async () => {
  const n = makeNode();
  writeState([row()]);
  n.coins = [ED(7, 1)];
  await assert.rejects(nftwallet.transfer(coin(7), ADDR, PK), /still being minted/);
  assert.equal(n.sent.filter(c => c.startsWith("txn")).length, 0, "nothing was built");
  writeState([row({ phase: "DONE" })]);
  assert.ok((await nftwallet.transfer(coin(7), ADDR, PK)).txpowid, "a finished collection's edition goes");
});

test("★ audit: a freeze is a hard barrier inside move: nothing is posted once NFTwallet is frozen", async () => {
  const n = makeNode();
  writeState([row({ phase: "DONE" })]);
  n.coins = [ED(7, 1)];
  nftwallet.setFrozenCheck(() => true);
  try { await assert.rejects(nftwallet.transfer(coin(7), ADDR, PK), /NFTwallet is frozen/); }
  finally { nftwallet.setFrozenCheck(null); }
  assert.equal(n.sent.filter(c => c.startsWith("txnpost")).length, 0);
});

test("a pending cancel or payment reply with a TxPoW id still holds the coin as unknown", async () => {
  const n=await notAccepted();
  n.post=()=>({status:true,pending:true,response:{txpowid:coin(90)}});
  await assert.rejects(jobs.recover(PK,1,"remint"), /may have been sent/);
  const cancel=readState().payments[0];
  assert.equal(cancel.status,"unknown"); assert.equal(cancel.txnDeleted,true);
  assert.equal(cancel.txpowid,undefined);
  n.coins.push(MINIMA(7));
  await assert.rejects(require("../main/nftcoins").pay(PK,{tokenid:"0x00",inputs:[coin(7)],outputs:[{address:ADDR,amount:"10"}]}), /Check History/);
  const pay=readState().payments[1];
  assert.equal(pay.status,"unknown"); assert.equal(pay.txnDeleted,true);
  await assert.rejects(require("../main/nftcoins").pay(PK,{tokenid:"0x00",inputs:[coin(7)],outputs:[{address:ADDR,amount:"10"}]}), /selected coin is unavailable/);
  assert.equal(n.posted.length,2);
});

test("★ audit MEDIUM-1: { } [ ] in any metadata field are refused before anything is queued or sent", async () => {
  const n = makeNode();
  writeState([]);
  const base = { description: "", amount: "1", decimals: 0, burn: "0", external: "", webvalidate: "", extra: {} };
  for (const opts of [{ kind: "Token", ...base, name: "a} burn:100 name:x decimals:{" }, { kind: "Token", ...base, name: "Smile :}" },
    { kind: "Token", ...base, name: "T", ticker: "[X]" }, { kind: "Token", ...base, name: "T", extra: { color: "{red}" } },
    { kind: "NFT", ...base, name: "Pic", creator: "me]", icon: "QUJD" }, { kind: "Collection", name: "Smile :}", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png" }])
    await assert.rejects(jobs.mint(PK, opts), /may not hold \{ \} \[ or \]/, JSON.stringify(opts));
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 0);
  assert.deepEqual(readState().collections, []);
  // a job already on disk with one (written by an older build): parked before its create is journaled, nothing sent
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0, name: "Smile :}" })]);
  await tick(n);
  const st = readState();
  assert.equal(st.collections[0].phase, "FAILED");
  assert.match(st.collections[0].error, /holds \{ \} \[ or \]/);
  assert.deepEqual(st.creates || {}, {});
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 0);
  // the node's own reading: exactly the expected parameters, none twice
  const pk = PK;
  assert.throws(() => jobs._checkTokencreate('tokencreate name:{"name":"a} burn:100 name:x decimals:{"} amount:2 decimals:0 signtoken:' + pk, ["name", "amount", "decimals", "signtoken"]), /other parameters/);
  assert.throws(() => jobs._checkTokencreate('tokencreate name:{"name":"Smile :}"} amount:2 decimals:0 signtoken:' + pk, ["name", "amount", "decimals", "signtoken"]), /differently/);
  assert.doesNotThrow(() => jobs._checkTokencreate('tokencreate name:{"name":"T"} amount:2 decimals:0 signtoken:' + pk, ["name", "amount", "decimals", "signtoken"]));
});

test("★ audit MEDIUM-2: the budget counts the bytes the node stores (UTF-8, its escapes), not UTF-16 characters", async () => {
  for (const ch of ["ж", "—"]) {
    const n = makeNode();
    writeState([]);
    const description = ch.repeat(1000), meta = { name: "Big", description, mode: "embed", size: 2 };
    const old = 10567 - jobs._androidJson(meta).length;   // the room the old character count left
    await assert.rejects(jobs.mint(PK, { kind: "Collection", name: "Big", description, size: 2, mode: "embed", images: ["A".repeat(old), "A".repeat(old)], icon: "" }),
      /largest image \d+B exceeds the \d+B image budget left by the signed record \(metadata \d+B\)/, ch);
    // and the engine's own gate, for a job already on disk
    writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0, name: "Big", description, mode: "embed", base: "", ext: "",
      items: [{ idx: 1, image: "A".repeat(old), coinid: "" }, { idx: 2, image: "A".repeat(old), coinid: "" }] })]);
    await tick(n);
    assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 0, ch + ": nothing past the cap is created");
    assert.match(readState().collections[0].error, /exceeds the \d+B image budget/);
  }
  assert.equal(jobs._nodeLen({ a: " \u0085é/" }), '{"a":"\\u2028\\u0085é\\/"}'.length + 1, "escapes as the node writes them; é is 2 bytes");
  assert.equal(jobs._androidJson({ a: " " }), '{"a":" "}', "org.json writes U+2028 as it is");
});

test("★ audit LOW-1: the same Token or NFT is never submitted twice while the first one's outcome is unknown; a clear refusal frees it", async () => {
  const n = makeNode();
  writeState([]);
  const T = { kind: "Token", name: "Once", description: "", amount: "5", decimals: 0, burn: "0", external: "", webvalidate: "", extra: {} };
  n.create = () => { throw new Error("RPC timeout"); };
  await assert.rejects(jobs.mint(PK, T), /may have been minted/);
  await assert.rejects(jobs.mint(PK, T), /outcome is not known yet/);
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 1);
  const m = makeNode();
  writeState([]);
  m.create = () => ({ status: false, error: "Insufficient funds" });
  await assert.rejects(jobs.mint(PK, T), /Insufficient funds/);
  m.create = () => ({ status: true, response: { txpowid: coin(1) } });
  assert.deepEqual(await jobs.mint(PK, T), { submitted: true });
  assert.deepEqual(readState().payments.map(p => p.status), ["refused", "submitted"]);
});

test("an uncertain single mint stays pending until a separate clear after 20 observed blocks", async () => {
  const n = makeNode();
  writeState([]);
  const opts = {kind:"Token", name:"River", amount:"5", decimals:0};
  n.create = () => ({ status:true, response:{} });
  await assert.rejects(jobs.mint(PK, opts), /may have been minted/);
  const id = readState().payments[0].id;
  assert.equal((await jobs.status()).pendingMints[0].id, id);
  n.tip += 19;
  await assert.rejects(jobs.recover(PK, id, "clearSingle"), /20 blocks/);
  n.tip++;
  await assert.rejects(jobs.mint(PK, opts), /outcome is not known yet/);
  n.balance = {};
  await assert.rejects(jobs.recover(PK, id, "clearSingle"), /read the wallet/);
  assert.equal(readState().payments[0].status, "unknown");
  n.balance = [];
  await jobs.recover(PK, id, "clearSingle");
  assert.equal(readState().payments[0].status, "cleared");
  assert.equal(n.sent.filter(c=>c.startsWith("tokencreate")).length, 1);
  n.create = () => ({status:true,response:{txpowid:coin(3)}});
  await jobs.mint(PK, opts);
  assert.equal(n.sent.filter(c=>c.startsWith("tokencreate")).length, 2);
});

test("legacy unconfirmed single mints retain a hold across upgrade; elapsed time cannot clear them", async () => {
  const n = makeNode(), id = require("node:crypto").randomUUID();
  writeState([], {payments:[{id,kind:"NFT",name:"River",status:"unconfirmed",time:1}]});
  await assert.rejects(jobs.mint(PK,{kind:"NFT",name:"River",amount:"1",decimals:0,icon:"https://example.invalid/river.png"}), /outcome is not known yet/);
  assert.equal(readState().payments[0].block,n.tip);
  await assert.rejects(jobs.recover(PK,id,"clearSingle"), /20 blocks/);
  n.tip += 20;
  n.balance = [{tokenid:TOKEN,token:{name:"River"}}];
  await assert.rejects(jobs.recover(PK,id,"clearSingle"), /matching token/);
  assert.ok(!n.sent.some(c=>c.startsWith("tokencreate")));
});

test("changing the default address within one wallet cannot queue a duplicate collection", async () => {
  const n = makeNode(), reply = n.reply;
  writeState([]);
  const options = {kind:"Collection",name:"River",size:2,mode:"url",base:"https://example.invalid/art/",ext:".png"};
  await jobs.mint(PK, options);
  n.reply = async c => c === "getaddress" ? {status:true,response:{address:coin(71),publickey:coin(72)}} : reply(c);
  await assert.rejects(jobs.mint(PK, options), /already being created/);
  assert.equal(readState().collections.length, 1);
  assert.equal(readState().collections[0].creatorpk, PK);
});

test("reordered nested traits identify the same collection after restart", async () => {
  makeNode();
  const pending = {phase:"STOPPED",previousPhase:"CREATE",tokenid:""};
  writeState([
    row({...pending,id:1,posted:1,itemtraits:{"1":{color:"blue",style:"ink"}}}),
    row({...pending,id:2,posted:0,postedat:0,itemtraits:{"1":{style:"ink",color:"blue"}}})
  ]);
  await assert.rejects(jobs.recover(PK,2,"resume"), /by job 1/);
});

test("a pending RPC reply cannot clear a legacy mint that lacks a receipt", async () => {
  const n = makeNode(), id = require("node:crypto").randomUUID();
  writeState([], {payments:[{id,kind:"Token",name:"River",status:"submitted",block:n.tip-30}]});
  const reply = n.reply;
  n.reply = async c => c === "balance" ? {status:true,pending:true,response:[]} : reply(c);
  await assert.rejects(jobs.recover(PK,id,"clearSingle"), /read the node reply/);
  assert.equal(readState().payments[0].status,"submitted");
  assert.equal((await jobs.status()).pendingMints[0].id,id);
});

test("an unreadable coin list keeps an edition's reservation", async () => {
  const n = makeNode();
  writeState([row({phase:"STAMP",items:[{idx:1,coinid:coin(1),reservedat:n.tip-80,goneat:n.tip-61}]})]);
  const original = n.reply;
  n.reply = async cmd => cmd === "coins relevant:true coinid:"+coin(1)
    ? {status:true,response:{}} : original(cmd);
  await assert.rejects(jobs.recover(PK,1,"release",{index:1}), /still reserved/);
  assert.equal(readState().collections[0].items[0].coinid,coin(1));
});

test("★ audit LOW-2: a collection job id is never reused (a stale create record stays with its own id)", async () => {
  makeNode();
  writeState([], { creates: { "1": { tip: 5, identity: {} } } });
  const { job } = await jobs.mint(PK, { kind: "Collection", name: "New", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" });
  assert.equal(job, 2);
  const second = await jobs.mint(PK, { kind: "Collection", name: "Next", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" });
  assert.equal(second.job, 3);
});

test("★ audit LOW-3: at most 8 posts per tick across every row, and a stopped worker names its open transaction", async () => {
  const n = makeNode();
  const tok = (k) => "0x" + String(k).repeat(64);
  writeState([1, 2, 3].map(id => row({ id, tokenid: tok(id), size: 4, items: [1, 2, 3, 4].map(i => ({ idx: i, image: "x", coinid: "" })) })));
  n.coins = [1, 2, 3].flatMap(id => [1, 2, 3, 4].map(k => ({ ...blank(id * 10 + k), tokenid: tok(id) })));
  await tick(n);
  assert.ok(n.posted.length <= 8 && n.posted.length >= 4, "posts this tick: " + n.posted.length);
  const m = makeNode();
  writeState([row()]);
  m.coins = [blank(1)];
  m.post = () => new Promise(() => {});   // the node never answers
  LOGS.length = 0;
  jobs._setWorkerTimeout(400);
  try { await assert.rejects(jobs.tick().then(() => tick(m)), /worker stopped/); } finally { jobs._setWorkerTimeout(180000); }
  assert.ok(LOGS.some(l => /mint worker stopped after 0\.4 s with transaction st1x1 open \(its txnpost was sent/.test(l)), LOGS.join("\n"));
});

test("★ audit LOW-4: a command the host will not send errors that row only; the other rows still advance", async () => {
  const n = makeNode();
  const BAD = "0xCD;quit";
  writeState([row({ id: 1, phase: "MOVE", creatoraddr: BAD }), row({ id: 2, tokenid: T2 })]);
  n.coins = [blank(1), { ...blank(2), tokenid: T2 }];
  await tick(n);
  const [a, b] = readState().collections;
  assert.notEqual(a.error, "", "the bad row says why");
  assert.ok(stamps(n).some(([c]) => c === coin(2)), "the other row was stamped");
});

test("★ audit LOW-5: a dead create holds no freeze; a stalled burial can go back to its mint phase", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 1, postedat: n.tip - 30, error: "A collection submission is already recorded." })], { tip: n.tip });
  assert.equal((await jobs.activeWork()).mints, 0);
  writeState([row({ phase: "BURY", previousPhase: "STAMP", buryat: n.tip - 20, burialInputs: [coin(1)] })]);
  await assert.rejects(jobs.recover(PK, 1, "resume"), /still under way/);
  writeState([row({ phase: "BURY", previousPhase: "STAMP", buryat: n.tip - 150, burialInputs: [coin(1)] })]);
  await jobs.recover(PK, 1, "resume");
  assert.equal(readState().collections[0].phase, "STAMP");
});

test("★ audit LOW-6: Recover is refused on a finished (DONE) collection", async () => {
  makeNode();
  writeState([row({ phase: "DONE" })]);
  await assert.rejects(jobs.recover(PK, 1, "recover"), (e) => e.message === "This collection is finished: there is nothing to recover.");
  assert.equal(readState().collections[0].phase, "DONE");
});

test("★ audit: an unknown transfer is settled by its own coins, with no history window; one that never went lets its coin go", async () => {
  const n = makeNode();
  const OUT = coin(0x0F), A2 = "0x" + "A2".repeat(32), now = Date.now();
  writeState([], { payments: [
    { id: "t1", kind: "transfer", status: "unknown", transactionid: coin(0x7A), inputs: [coin(5)], token: TOKEN, outputs: [{ coinid: OUT, address: A2, amount: "1" }], change: -1, time: now },
    { id: "t2", kind: "transfer", status: "unknown", transactionid: coin(0x7B), inputs: [coin(6)], token: TOKEN, outputs: [{ coinid: coin(0x10), address: A2, amount: "1" }], change: -1, time: now - 7200000 }] });
  n.chain = [{ ...sealed(0x0F, 1), coinid: OUT, address: A2 }];
  n.coins = [ED(6, 2)];
  await tick(n);
  assert.deepEqual(readState().payments.map(p => p.status), ["confirmed", "unknown"], "a slow or stopped chain alone does not release an unanswered transfer");
  assert.equal(n.sent.some(c => c === "txndelete id:t2"), false, "a legacy row id is never sent to the node, even by reconcile");
  const state = readState();
  state.payments[1].postedAt = now - 7200000;
  writeState(state.collections, { payments: state.payments });
  n.tip += 12;
  await tick(n);
  assert.equal(readState().payments[1].status, "notsent");
});

// ---- the 0.20.43 re-audit ----

/** The scripted chain seals a stamp's coin when it is posted (its port 0 becomes the index). */
const sealOnPost = (n) => { n.onPost = (id) => {
  if (!/^st/.test(id)) return;
  const cmds = n.txns[id], cid = cmds.find(c => c.startsWith("txninput")).split("coinid:")[1], idx = cmds.find(c => / port:0 value:/.test(c)).split("value:")[1];
  n.coins = n.coins.map(c => c.coinid === cid ? { ...c, state: [{ port: 0, type: 1, data: idx }] } : c);
}; };
test("★ re-audit NEW-1: dead reservations 1, 2, 3 on coins 01, 02, 03 and a fresh blank 04: each index goes on its own coin and the mint ends DONE", async () => {
  const n = makeNode();
  const four = [1, 2, 3, 4].map(i => ({ idx: i, image: "https://x.org/a/" + i + ".png", coinid: i < 4 ? coin(i) : "", ...(i < 4 ? { reservedat: n.tip - 50 } : {}) }));
  writeState([row({ size: 4, items: four })]);
  n.coins = [blank(1), blank(2), blank(3), blank(4)];
  sealOnPost(n);
  for (let i = 0; i < 12 && readState().collections[0].phase !== "DONE"; i++) await tick(n, 7);
  assert.equal(readState().collections[0].phase, "DONE", JSON.stringify(stamps(n)));
  for (const [c, idx] of stamps(n)) assert.equal(c, coin(Number(idx)), "index " + idx + " went on " + c);
});

test("★ re-audit NEW-1: \"Release edition #k\" frees a reservation whose coin has been gone 60 blocks, and only then", async () => {
  const n = makeNode();
  writeState([row({ items: [{ idx: 1, image: "x", coinid: coin(1), reservedat: n.tip - 5 }, { idx: 2, image: "x", coinid: coin(2) }] })]);
  n.coins = [sealed(2, 2)];   // coin 01 left the wallet unstamped (sent away as a unit)
  await tick(n);
  const gone = readState().collections[0].items.find(i => i.idx === 1).goneat;
  assert.ok(gone > 0, "the engine records when the reserved coin was gone");
  await assert.rejects(jobs.recover(PK, 1, "release", { index: 1 }), /cannot be released/);
  assert.deepEqual((await jobs.status()).collections[0].releasable, []);
  await tick(n, 61);
  assert.deepEqual((await jobs.status()).collections[0].releasable, [1]);
  await jobs.recover(PK, 1, "release", { index: 1 });
  assert.equal(readState().collections[0].items.find(i => i.idx === 1).coinid, undefined);
  n.coins = [sealed(2, 2), blank(5)];
  await tick(n);
  assert.deepEqual(stamps(n), [[coin(5), "1"]], "the released index goes on a new blank");
});

test("★ re-audit NEW-2: a create after the stamps used the post budget is still sent (a tokencreate never counts), and journaled only when sent", async () => {
  const n = makeNode();
  const tok = (k) => "0x" + String(k).repeat(64);
  writeState([1, 2].map(id => row({ id, tokenid: tok(id), size: 4, items: [1, 2, 3, 4].map(i => ({ idx: i, image: "x", coinid: "" })) }))
    .concat([row({ id: 3, phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]));
  n.coins = [1, 2].flatMap(id => [1, 2, 3, 4].map(k => ({ ...blank(id * 10 + k), tokenid: tok(id) })));
  await tick(n);
  assert.equal(n.posted.length, 8);
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 1, "the create was sent");
  const st = readState(), r = st.collections.find(x => x.id === 3);
  assert.deepEqual([r.posted, !!st.creates["3"], r.phase], [1, true, "CREATE"]);
});

test("★ re-audit NEW-2: a tokencreate the host never sent (the wallet changed) frees its create record and parks the job", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  const reply = n.reply;
  let last = "";
  n.reply = async (cmd) => {
    if (cmd === "keys action:list" && ["balance", "txpow"].includes(last))   // the identity read just before the tokencreate (0.20.43: after the size cap)
    return { status: true, response: { keys: [{ modifier: "0x00", publickey: "0x" + "99".repeat(32) }] } };
    if (cmd !== "keys action:list") last = cmd.split(" ")[0];
    return reply(cmd);
  };
  await tick(n);
  const st = readState(), r = st.collections[0];
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 0, "nothing reached the node");
  assert.deepEqual([r.phase, r.posted, st.creates["1"]], ["FAILED", 0, undefined]);
  assert.match(r.error, /wallet changed/);
});

test("★ re-audit LOW: once the block's post budget is spent no further transaction is built or signed", async () => {
  const n = makeNode();
  const tok = (k) => "0x" + String(k).repeat(64);
  writeState([1, 2, 3].map(id => row({ id, tokenid: tok(id), size: 4, items: [1, 2, 3, 4].map(i => ({ idx: i, image: "x", coinid: "" })) })));
  n.coins = [1, 2, 3].flatMap(id => [1, 2, 3, 4].map(k => ({ ...blank(id * 10 + k), tokenid: tok(id) })));
  await tick(n);
  assert.equal(n.posted.length, 8);
  assert.equal(n.sent.filter(c => c.startsWith("txncreate")).length, 8, "built: " + n.sent.filter(c => c.startsWith("txncreate")).length);
  assert.equal(n.sent.filter(c => c.startsWith("txnsign")).length, 16, "two signatures per posted stamp, none more");
});

// ---- the 0.20.43 re-audit follow-ups ----

test("★ LOW-A: a 0.20.42 seal (a coinid with no reservedat) is marked sealed and never offered for Release, even after its coin left", async () => {
  const n = makeNode();
  writeState([row({ items: [{ idx: 1, image: "x", coinid: coin(0x51) }, { idx: 2, image: "x", coinid: "" }] })]);
  n.coins = [blank(2)];   // the sealed #1 was sold; #2 is still blank
  await tick(n);
  await tick(n, 70);
  const it = readState().collections[0].items.find(i => i.idx === 1);
  assert.deepEqual([it.sealed, it.reservedat, it.goneat], [1, undefined, undefined]);
  assert.deepEqual((await jobs.status()).collections[0].releasable, []);
  await assert.rejects(jobs.recover(PK, 1, "release", { index: 1 }), /cannot be released/);
  assert.ok(!stamps(n).some(([, idx]) => idx === "1"));
});

test("★ LOW-B: a tokencreate whose wallet check fails (node down) is answered refused: its record is freed, never \"already recorded\"", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  const reply = n.reply;
  let last = "";
  n.reply = async (cmd) => {
    if (cmd === "keys action:list" && ["balance", "txpow"].includes(last))   // the identity read just before the tokencreate (0.20.43: after the size cap)
    return { status: false, error: "node down" };
    if (cmd !== "keys action:list") last = cmd.split(" ")[0];
    return reply(cmd);
  };
  await tick(n);
  const st = readState(), r = st.collections[0];
  assert.equal(n.sent.filter(c => c.startsWith("tokencreate")).length, 0);
  assert.deepEqual([r.phase, r.posted, st.creates["1"]], ["FAILED", 0, undefined]);
  assert.match(r.error, /could not be read \(node down\)/);
});

// ---- cleanBuilt (0.20.42) with the 0.20.43 journal ----

test("cleanBuilt deletes the txn of unfinished transfers, burials and payments only (submitting, unknown, lapsed), each once", async () => {
  const n = makeNode();
  const id = (k) => "00000000-0000-4000-8000-00000000000" + k;
  writeState([], { payments: [
    { id: id(1), kind: "transfer", status: "submitting", time: 1 }, { id: id(2), kind: "burial", status: "unknown", time: 1 }, { id: id(3), kind: "payment", status: "lapsed", time: 1 },
    { id: id(4), kind: "transfer", status: "submitted", time: 1 }, { id: id(5), kind: "transfer", status: "confirmed", time: 1 },
    { id: id(6), kind: "Token", status: "unknown", time: 1 }, { id: id(7), kind: "NFT", status: "submitting", time: 1 }] });
  assert.equal(await jobs.cleanBuilt(), 3);
  assert.deepEqual(n.sent.filter(c => c.startsWith("txndelete")), [1, 2, 3].map(k => "txndelete id:" + id(k)));
  assert.equal(await jobs.cleanBuilt(), 0, "each once");
  assert.deepEqual(readState().payments.filter(p => p.txnDeleted).map(p => p.id), [1, 2, 3].map(id));
});

test("restart cleans owned submitted, confirmed, notsent and superseded transaction rows that lost their finally", async () => {
  const n = makeNode(), uuid = i => "14ae5d63-52a4-4df6-9d06-" + String(i).padStart(12, "0");
  const rows = [
    { kind:"transfer", status:"submitted", inputs:[coin(1)] },
    { kind:"burial", status:"confirmed", transactionid:coin(2) },
    { kind:"payment", status:"notsent", inputs:[coin(3)] },
    { kind:"cancel", status:"superseded", transactionid:coin(4) },
    { kind:"transfer", status:"confirmed" }, { kind:"Token", status:"submitted", transactionid:coin(5) }
  ].map((row,i) => ({...row,id:uuid(i)}));
  writeState([], {payments:rows});
  assert.equal(await jobs.cleanBuilt(), 4);
  const expected = rows.slice(0,4).map(r => "txndelete id:"+r.id);
  assert.deepEqual(n.sent.filter(c => c.startsWith("txndelete")), expected);
  assert.deepEqual(readState().payments.map(r => r.status), rows.map(r => r.status));
  assert.deepEqual(readState().payments.map(r => !!r.txnDeleted), [true,true,true,true,false,false]);
  assert.equal(await jobs.cleanBuilt(), 0);
});

test("cleanup holds a building coin on pending, silence, malformed or failed deletion, and frees it on the node's not-found reply", async () => {
  const n = makeNode(), id = "2f152a09-319f-4a9b-bb4c-f5081eaa8021", original = n.reply;
  let answer;
  n.reply = cmd => cmd === "txndelete id:"+id ? answer : original(cmd);
  writeState([], {payments:[{id, kind:"cancel",status:"building",inputs:[coin(1)]}]});
  for (answer of [null, {status:true,pending:true,response:"Deleted"}, {status:false,pending:true,error:"Transaction not found"},
    {status:true}, {status:false,error:"Wallet locked"}]) {
    assert.equal(await jobs.cleanBuilt(), 0);
    assert.equal(readState().payments[0].status,"building");
    assert.equal(readState().payments[0].txnDeleted, undefined);
  }
  answer = {status:true,response:"Not found"};
  assert.equal(await jobs.cleanBuilt(), 1);
  const row=readState().payments[0];
  assert.equal(row.status,"notsent"); assert.equal(row.txnDeleted,true);
});

test("pending cancel spends wait thirty minutes even after twelve blocks; ordinary transfers need both block and time thresholds", async () => {
  const n = makeNode(), now = Date.now(), uuid = i => "14ae5d63-52a4-4df6-9d06-" + String(i).padStart(12, "0");
  const payment=(i,kind,time,block)=>({id:uuid(i),kind,status:"unknown",time,postedAt:time,postedBlock:block,transactionid:coin(i+10),inputs:[coin(i)]});
  n.coins=[ED(1,1),ED(2,2),ED(3,3)];
  writeState([], {payments:[
    payment(1,"cancel",now-15*60_000,n.tip-20),
    payment(2,"transfer",now-40*60_000,n.tip-1),
    payment(3,"payment",now-15*60_000,n.tip-20)
  ]});
  await tick(n);
  let rows=readState().payments;
  assert.deepEqual(rows.map(r=>r.status),["unknown","unknown","notsent"]);
  rows[0].time=rows[0].postedAt=now-31*60_000;
  writeState([], {payments:rows});
  await tick(n,12);
  rows=readState().payments;
  assert.deepEqual(rows.map(r=>r.status),["lapsed","notsent","notsent"]);
  assert.deepEqual(rows.map(r=>r.txnDeleted),[true,true,true]);
  assert.equal(n.sent.filter(c=>c.startsWith("txnpost")).length,0);
});

test("a pending coin observation cannot free a payment even if its response includes the input", async () => {
  const n=makeNode(), now=Date.now(), id="82fb0bbf-9c7c-48d0-986f-453310cb7cb4", original=n.reply;
  n.coins=[ED(1,1)];
  writeState([], {payments:[{id,kind:"payment",status:"unknown",time:now-900000,postedAt:now-900000,postedBlock:n.tip-20,
    txnDeleted:true,transactionid:coin(31),inputs:[coin(1)]}]});
  n.reply=async c=>c.startsWith("coins relevant:true checkmempool:true coinid:") ? {status:true,pending:true,response:n.coins} : original(c);
  await tick(n);
  assert.equal(readState().payments[0].status,"unknown");
  n.reply=original;
  await tick(n);
  assert.equal(readState().payments[0].status,"notsent");
});

test("cleanBuilt waits behind an in-flight nftwallet.transfer (the serial queue): it never deletes a txn while a transfer is at the node", async () => {
  const n = makeNode();
  const OLD = "00000000-0000-4000-8000-0000000000aa";
  writeState([row({ phase: "DONE" })], { payments: [{ id: OLD, kind: "transfer", status: "unknown", time: 1 }] });
  n.coins = [ED(7, 1)];
  let answer;
  n.post = () => new Promise((resolve) => { answer = () => resolve({ status: true, response: { txpowid: coin(0xF1) } }); });
  const moving = nftwallet.transfer(coin(7), ADDR, PK);
  for (let i = 0; i < 100 && !answer; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(answer, "the transfer is at the node");
  const cleaning = jobs.cleanBuilt();
  await new Promise(r => setTimeout(r, 100));
  assert.ok(!n.sent.includes("txndelete id:" + OLD), "cleanBuilt did not run while the transfer was in flight");
  answer();
  assert.ok((await moving).txpowid);
  assert.equal(await cleaning, 1);
  const at = (c) => n.sent.lastIndexOf(c), post = n.sent.findIndex(c => c.startsWith("txnpost"));
  assert.ok(at("txndelete id:" + OLD) > post, "it ran after the transfer was answered");
  const mine = readState().payments.find(p => p.id !== OLD);
  assert.equal(mine.status, "submitted");
  assert.equal(mine.txnDeleted, true, "the normal transfer finally journals the successful cleanup; the queued scan does not delete it again");
});

/** A tokencreate reply as a 1.1.2.31 node gives it (2026-12-03 live run): the TxPoW's size, the tip's magic numbers, the
 *  coins it spends. */
const created = (size, inputs, max = "65536") => ({ status: true, response: { txpowid: coin(0xBEEF), size, header: { magic: { currentmaxtxpowsize: max } },
  body: { txn: { inputs: inputs.map(c => ({ coinid: c })) }, burntxn: { inputs: [] } } } });
const MINIMA = (id) => ({ coinid: coin(id), address: ADDR, tokenid: "0x00", amount: "10", state: [] });
const creates = (n) => n.sent.filter(c => c.startsWith("tokencreate")).length;
/** txnlist of a plain Minima transaction as built (its one input and one output), for a node's txlist. */
const minimaTxn = function (id) {
  const cmds = this.txns[id] || [], input = (cmds.find(c => c.startsWith("txninput")) || "").split("coinid:")[1], out = cmds.find(c => c.startsWith("txnoutput")) || "";
  const get = (k) => (out.match(new RegExp(" " + k + ":(\\S+)")) || [])[1];
  return { transactionid: coin(0x7B), inputs: [{ coinid: input, tokenid: "0x00", amount: "10" }], outputs: [{ coinid: coin(0x0E), address: get("address"), tokenid: get("tokenid"), amount: get("amount") }] };
};

test("★ live C: a create whose whole TxPoW would pass the network's cap is refused before anything is journaled or sent", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "20000" } } } });   // consensus can lower the cap
  await tick(n);
  let st = readState(), r = st.collections[0];
  assert.equal(creates(n), 0, "nothing sent");
  assert.equal(r.phase, "FAILED");
  assert.match(r.error, /^This creation would be about \d+ bytes on chain, over the network's limit of 20000 bytes: the node would take it and then drop it, so nothing would be minted\./);
  assert.deepEqual([r.posted, r.postedat, st.creates["1"]], [0, 0, undefined], "nothing journaled");
  // the measured case: the live 70 KB name (a 75288-byte TxPoW) is refused at 65536 too
  n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "65536" } } } });
  const big = "tokencreate name:" + JSON.stringify({ name: "Oversize", description: "x".repeat(70000) }) + " amount:1 decimals:0";
  assert.match(await jobs._txpowRefusal(big), /over the network's limit of 65536 bytes/);
  assert.equal(await jobs._txpowRefusal("tokencreate name:" + JSON.stringify({ name: "x".repeat(8000) }) + " amount:1 decimals:0 signtoken:" + PK), "", "an engine-sized signed record fits");
  // a Token mint the same way: refused before its record is written
  n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "20000" } } } });
  await assert.rejects(jobs.mint(PK, { kind: "Token", name: "Big", description: "", amount: "1", decimals: 0 }), /over the network's limit of 20000 bytes/);
  assert.equal(readState().payments.length, 0);
  assert.equal(creates(n), 0);
  // a cap the node cannot tell is tried again next block: nothing journaled, the job not failed
  const m = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  m.tipBlock = () => ({ status: false, error: "busy" });
  await tick(m);
  r = readState().collections[0];
  assert.deepEqual([r.phase, creates(m), readState().creates["1"]], ["CREATE", 0, undefined]);
  m.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "65536" } } } });
  await tick(m);
  assert.equal(creates(m), 1, "sent once the cap is read");
});

test("★ live C: a create the node builds over the cap (status:true, a txpowid) is answered refused: FAILED, its record freed, never \"already recorded\"", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => created(75288, [coin(0xC1)]);
  await tick(n);
  await tick(n, 30);
  const st = readState(), r = st.collections[0];
  assert.equal(r.phase, "FAILED");
  assert.equal(r.error, "The node built this creation at 75288 bytes, over the network's limit of 65536 bytes: the network drops it, so nothing was minted.");
  assert.equal(st.creates["1"], undefined);
  assert.equal(creates(n), 1);
});

test("★ live C: a create that vanished (its coins idle 20 blocks on, no token) is shown not accepted; never re-sent by itself", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => created(13851, [coin(0xC1)]);
  n.coins = [MINIMA(0xC1)];
  await tick(n);
  let r = readState().collections[0];
  assert.deepEqual(r.createinputs, [coin(0xC1)], "the coins it spent are recorded");
  await tick(n, 19);
  assert.equal(readState().collections[0].notaccepted, undefined, "not before 20 blocks");
  await tick(n, 1);
  r = readState().collections[0];
  assert.ok(r.notaccepted > 0, "flagged once its coin is still idle 20 blocks on");
  assert.equal(r.phase, "CREATE", "still watching for its token");
  assert.ok(LOGS.some(l => /was not accepted by the network: its coins 0x0+C1 are unspent/.test(l)));
  assert.deepEqual(await jobs.activeWork(), { mints: 0, sends: 0, distributions: 0 }, "it holds no freeze");
  await tick(n, 40);
  assert.equal(creates(n), 1, "never re-sent by itself");
  // a create whose coin is spent (it may be mined) is never flagged
  const m = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  m.create = () => created(13851, [coin(0xC2)]);
  await tick(m);
  await tick(m, 30);
  assert.equal(readState().collections[0].notaccepted, undefined, "its coin left: it may still be mined");
  // and one with no answer (no coins known) is never flagged either
  const k = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  k.create = () => { throw new Error("RPC timeout"); };
  await tick(k);
  await tick(k, 30);
  assert.equal(readState().collections[0].notaccepted, undefined);
});

test("★ live C: a create shown not accepted that appears late is adopted, never minted again; Mint again is the user's, and two tokens ask which", async () => {
  const meta = { name: "Gallery", description: "", mode: "url", size: 2, base: "https://x.org/a/", ext: ".png" };
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => created(13851, [coin(0xC1)]);
  n.coins = [MINIMA(0xC1)];
  await tick(n);
  await tick(n, 20);
  assert.ok(readState().collections[0].notaccepted > 0);
  // the first create appears after all: bound to this job, nothing created
  n.balance = [{ tokenid: T2, token: { ...meta, webvalidate: "" }, confirmed: "2", sendable: "0" }];
  n.tokens[T2] = { tokenid: T2, token: { name: meta }, script: script("url") };
  await tick(n);
  let r = readState().collections[0];
  assert.deepEqual([r.tokenid, r.phase, creates(n)], [T2, "MOVE", 1]);

  // Mint again: the first create is killed by consensus first (its coin spent back to me), then the same job sends one new create
  const m = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  m.create = () => created(13851, [coin(0xC1)]);
  m.coins = [MINIMA(0xC1)];
  await tick(m);
  await tick(m, 20);
  await assert.rejects(jobs.mint(PK, { kind: "Collection", name: "Gallery", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" }),
    /^Error: The same collection is already being created \(job 1\)\. Nothing was queued: the network did not accept its creation, so use Mint again on it\.$/);
  m.coins = [];
  await assert.rejects(jobs.recover(PK, 1, "remint"), /coins are moving: it may still be mined/);
  m.coins = [MINIMA(0xC1)];
  m.txlist = minimaTxn;
  await jobs.recover(PK, 1, "remint");   // the invalidation spend
  m.coins = []; m.chain = [{...MINIMA(0x0E), created:m.tip+1}];
  for (let i = 0; i < 4; i++) await tick(m);   // its coin spent, then 3 confirmations
  await jobs.recover(PK, 1, "remint");   // re-armed
  r = readState().collections[0];
  assert.deepEqual([r.posted, r.postedat, r.notaccepted, readState().creates["1"]], [0, 0, undefined, undefined]);
  m.create = () => created(13851, [coin(0xC3)]);
  await tick(m);
  assert.equal(creates(m), 2, "the user's Mint again sent one new create");
  await tick(m, 10);
  assert.equal(creates(m), 2);
  // both creates land: the job asks which token to use, it never mints a third
  m.balance = [T2, T3].map(t => ({ tokenid: t, token: { ...meta, webvalidate: "" }, confirmed: "2", sendable: "0" }));
  for (const t of [T2, T3]) m.tokens[t] = { tokenid: t, token: { name: meta }, script: script("url") };
  await tick(m);
  r = readState().collections[0];
  assert.deepEqual([r.creatematches, r.tokenid, creates(m)], [[T2, T3], "", 2]);
  // and Mint again is refused while a token that may be the first create's is in the wallet
  await assert.rejects(jobs.recover(PK, 1, "remint"), /the first creation may have landed\. Nothing was minted again; use Recover mint\./);
});

// ---- the 0.20.43 S1 audit (e4234a7) ----

/** A collection create posted spending coin C1, shown not accepted 20 blocks on (C1 unspent, in no pending transaction). */
async function notAccepted() {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => created(13851, [coin(0xC1)]);
  n.coins = [MINIMA(0xC1)];
  n.txlist = minimaTxn;
  await tick(n);
  await tick(n, 20);
  assert.ok(readState().collections[0].notaccepted > 0, "shown not accepted");
  return n;
}
const COLLECTION = { kind: "Collection", name: "Gallery", description: "", size: 2, mode: "url", base: "https://x.org/a/", ext: ".png", icon: "" };

test("★ S1 audit MEDIUM-1: Mint again kills the first create by consensus (its coin spent back to me) and re-arms only once that spend has 3 confirmations", async () => {
  const n = await notAccepted();
  await jobs.recover(PK, 1, "remint");
  assert.equal(n.posted.length, 1, "one invalidation spend posted");
  const [[id, cmds]] = n.posted;
  assert.deepEqual(cmds, ["txncreate id:" + id, "txninput id:" + id + " coinid:" + coin(0xC1), "txnoutput id:" + id + " address:" + ADDR + " amount:10 tokenid:0x00 storestate:false",
    "txnlist id:" + id, "txnsign id:" + id + " publickey:auto", "txnbasics id:" + id, "txncheck id:" + id, "txnpost id:" + id + " mine:false"]);
  assert.ok(n.sent.indexOf("txndelete id:" + id) > n.sent.indexOf("txnpost id:" + id + " mine:false"), "its txn deleted after the post");
  let st = readState(), r = st.collections[0];
  assert.deepEqual([r.posted, st.creates["1"] !== undefined, creates(n)], [1, true, 1], "nothing re-armed by the spend");
  assert.deepEqual(st.payments.map(p => [p.kind, p.job, p.status, p.inputs]), [["cancel", 1, "submitted", [coin(0xC1)]]]);
  await assert.rejects(jobs.recover(PK, 1, "remint"), /^Error: The first creation is being made impossible to mine \(transaction [0-9a-f-]{36}, coin 0x0+C1\)\. Mint again sends a new creation once that transaction has 3 confirmations\. Nothing was minted again\.$/);
  // the spend is mined: C1 leaves the unspent coins, its output appears; refused at 0, 1 and 2 confirmations
  n.coins = []; n.chain = [{ ...MINIMA(0x0E), created: n.tip + 1 }];
  for (const k of [0, 1, 2]) {
    await tick(n);
    await assert.rejects(jobs.recover(PK, 1, "remint"), /has 3 confirmations\. Nothing was minted again\.$/, k + " confirmations");
    assert.equal(readState().collections[0].createdead, undefined, k + " confirmations");
  }
  await tick(n);
  st = readState(); r = st.collections[0];
  assert.ok(r.createdead > 0, "dead at 3 confirmations");
  assert.equal(st.payments[0].status, "confirmed", "the spend settled by its own coin");
  await jobs.recover(PK, 1, "remint");
  st = readState(); r = st.collections[0];
  assert.deepEqual([r.phase, r.posted, r.postedat, r.createinputs, r.notaccepted, r.createdead, st.creates["1"]], ["CREATE", 0, 0, undefined, undefined, undefined, undefined]);
  assert.equal(n.posted.length, 1, "never a second spend");
  n.create = () => created(13851, [coin(0xC3)]);
  n.coins = [MINIMA(0xC3)];
  await tick(n);
  assert.equal(creates(n), 2, "one new create");
});

test("★ S1 audit MEDIUM-1: the invalidation spend is journaled \"building\" before txncreate and \"submitting\" before txnpost; every error path ends in txndelete", async () => {
  const n = await notAccepted();
  const seen = {}, reply = n.reply;
  n.reply = async (cmd) => {
    const verb = cmd.split(" ")[0];
    if (verb === "txncreate" || verb === "txnpost") seen[verb] = readState().payments.map(p => [p.kind, p.status, p.inputs]);
    return reply(cmd);
  };
  await jobs.recover(PK, 1, "remint");
  assert.deepEqual(seen.txncreate, [["cancel", "building", [coin(0xC1)]]], "on disk before txncreate");
  assert.deepEqual(seen.txnpost, [["cancel", "submitting", [coin(0xC1)]]], "submitting on disk before txnpost");
  for (const [what, set, signed] of [
    ["a different transaction than reviewed", (m) => { m.txlist = function (id) { const t = minimaTxn.call(this, id); t.outputs[0].address = "0x" + "99".repeat(32); return t; }; }, false],
    ["a refused signature", (m) => { m.sign = () => ({ status: false, error: "signature refused" }); }, true],
    ["an invalid transaction", (m) => { m.check = () => ({ status: true, response: { validtransaction: false } }); }, true]]) {
    const m = await notAccepted();
    set(m);
    await assert.rejects(jobs.recover(PK, 1, "remint"), what);
    const p = readState().payments.find(x => x.kind === "cancel");
    assert.equal(p.status, "notsent", what + ": its coin is free again");
    assert.ok(m.sent.indexOf("txndelete id:" + p.id) > m.sent.indexOf("txncreate id:" + p.id), what + ": txndelete");
    assert.equal(m.sent.filter(c => c.startsWith("txnpost")).length, 0, what + ": nothing posted");
    assert.equal(m.sent.some(c => c.startsWith("txnsign")), signed, what + ": signed only once reviewed");
    assert.equal(readState().collections[0].posted, 1, what + ": nothing re-armed");
  }
});

test("★ S1 audit LOW-3: a create whose coin was spent elsewhere (3 confirmations, no token) is offered Mint again directly, with no spend", async () => {
  const n = makeNode();
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  n.create = () => created(13851, [coin(0xC1), coin(0xC2)]);
  n.coins = [MINIMA(0xC1), MINIMA(0xC2)];
  await tick(n);
  n.coins = [MINIMA(0xC1)];   // C2 spent by another transaction: the create can never be mined
  for (const k of [0, 1, 2]) await tick(n);
  assert.equal(readState().collections[0].createdead, undefined, "not before 3 confirmations");
  await assert.rejects(jobs.recover(PK, 1, "remint"));
  assert.equal(readState().collections[0].posted, 1, "not re-armed before 3 confirmations");
  await tick(n);
  assert.ok(readState().collections[0].createdead > 0, "shown dead: Mint again offered");
  assert.ok(LOGS.some(l => /can no longer be mined: its coin 0x0+C2 has been spent since block \d+/.test(l)));
  n.balance = [{ tokenid: T2, token: { name: { name: "Gallery" } }, confirmed: "2", sendable: "0" }];
  await assert.rejects(jobs.recover(PK, 1, "remint"), new RegExp("token id " + T2 + "\\): the first creation may have landed"));
  n.balance = [];
  await jobs.recover(PK, 1, "remint");
  assert.equal(n.sent.filter(c => c.startsWith("txncreate")).length, 0, "no spend of mine");
  assert.deepEqual([readState().collections[0].posted, readState().creates["1"]], [0, undefined]);
  await tick(n);
  assert.equal(creates(n), 2);
});

test("★ S1 audit LOW-1: a paused twin resumed after an identical job started is refused (and a new mint while one is paused)", async () => {
  makeNode();
  writeState([]);
  const { job } = await jobs.mint(PK, COLLECTION);
  await jobs.recover(PK, job, "stop");
  await assert.rejects(jobs.mint(PK, COLLECTION), /^Error: The same collection is already being created \(job 1\)\. Nothing was queued: it is paused, so resume it\.$/);
  // the sequence a build without the rule allowed: job 1 paused in CREATE, job 2 started
  writeState([row({ id: 1, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 0, postedat: 0 }), row({ id: 2, phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  await assert.rejects(jobs.recover(PK, 1, "resume"), /^Error: The same collection is already being created by job 2\. Nothing was changed; finish that job first\.$/);
  assert.equal(readState().collections[0].phase, "STOPPED");
  // two parked twins never hold each other: the first one back goes; the other is then refused
  writeState([row({ id: 1, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 0, postedat: 0 }), row({ id: 2, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  await jobs.recover(PK, 2, "resume");
  await assert.rejects(jobs.recover(PK, 1, "resume"), /by job 2\./);
  // another collection, or a twin past CREATE, is no twin
  writeState([row({ id: 1, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 0, postedat: 0 }), row({ id: 2, phase: "CREATE", tokenid: "", name: "Other", posted: 0, postedat: 0 }), row({ id: 3 })]);
  await jobs.recover(PK, 1, "resume");
  assert.equal(readState().collections[0].phase, "CREATE");
});

test("★ S1 audit LOW-1: a failed twin recovered after an identical job started is refused (and a new mint while one is FAILED)", async () => {
  makeNode();
  writeState([row({ id: 1, phase: "FAILED", tokenid: "", posted: 0, postedat: 0, error: "Insufficient funds! Required 0.01" }), row({ id: 2, phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  await assert.rejects(jobs.recover(PK, 1, "recover"), /^Error: The same collection is already being created by job 2\. Nothing was changed; finish that job first\.$/);
  assert.deepEqual([readState().collections[0].phase, readState().collections[0].error], ["FAILED", "Insufficient funds! Required 0.01"]);
  writeState([row({ id: 1, phase: "FAILED", tokenid: "", posted: 0, postedat: 0, error: "x" })]);
  await assert.rejects(jobs.mint(PK, COLLECTION), /^Error: The same collection is already being created \(job 1\)\. Nothing was queued: its creation failed, so use Recover mint on it\.$/);
  // Mint again on a dead create is refused while an identical job is being created
  writeState([row({ id: 1, phase: "CREATE", tokenid: "", posted: 1, postedat: 5, createinputs: [coin(0xC1)], notaccepted: 30 }), row({ id: 2, phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  await assert.rejects(jobs.recover(PK, 1, "remint"), /by job 2\./);
});

test("★ S1 audit LOW-2: a fractional MiniNumber TxPoW cap is read, floored as consensus floors it", async () => {
  const n = makeNode();
  n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "65536.75" } } } });
  const of = (bytes) => "tokencreate name:" + JSON.stringify({ name: "y".repeat(bytes - 12000 - 11) }) + " amount:1 decimals:0";   // the whole TxPoW at `bytes`
  assert.equal(await jobs._txpowRefusal(of(65536)), "", "65536 bytes fit");
  assert.match(await jobs._txpowRefusal(of(65537)), /^This creation would be about 65537 bytes on chain, over the network's limit of 65536 bytes/);
  for (const bad of ["0.5", "Infinity", "-1", "", null]) {
    n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: bad } } } });
    await assert.rejects(jobs._txpowRefusal(of(20000)), /Could not read the network's size limit/, String(bad));
  }
  // and a collection create goes out under a fractional cap
  n.tipBlock = () => ({ status: true, response: { header: { magic: { currentmaxtxpowsize: "65536.5" } } } });
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0 })]);
  await tick(n);
  assert.deepEqual([creates(n), readState().collections[0].phase], [1, "CREATE"]);
});

// ---- the 0.20.43 S1 re-audit (91dc18e, ad3f97c) ----

test("★ S1 re-audit LOW-A: a paused twin whose create is on record (its coins unspent) stops an identical FAILED job's Recover and Mint again", async () => {
  const n = makeNode();
  n.coins = [MINIMA(0xC1), MINIMA(0xC2)];
  // the auditor's reproduction: a 0.20.42 twin paused with its create sent, and an identical job FAILED
  writeState([row({ id: 1, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 1, postedat: 5, createinputs: [coin(0xC1)] }),
    row({ id: 2, phase: "FAILED", tokenid: "", posted: 0, postedat: 0, error: "Insufficient funds! Required 0.01" })], { creates: { "1": { tip: 5 } } });
  await assert.rejects(jobs.recover(PK, 2, "recover"), /^Error: The same collection is already being created by job 1\. Nothing was changed; finish that job first\.$/);
  assert.equal(readState().collections[1].phase, "FAILED", "never sent back to CREATE");
  await tick(n, 3);
  assert.equal(creates(n), 0, "no second create");
  // the paused one may go back: its create is on record, so it never sends another
  await jobs.recover(PK, 1, "resume");
  assert.equal(readState().collections[0].phase, "CREATE");
  // Mint again on a dead create is refused while a paused twin's create may still be mined; once that one is dead too, it goes
  const tip = n.tip;
  const dead1 = { id: 1, phase: "CREATE", tokenid: "", posted: 1, postedat: 5, createinputs: [coin(0xC3)], notaccepted: 30, createdead: tip, inputgone: { [coin(0xC3)]: tip - 10 } };
  writeState([row(dead1), row({ id: 2, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 1, postedat: 6, createinputs: [coin(0xC2)] })], { creates: { "1": { tip: 5 }, "2": { tip: 6 } } });
  await assert.rejects(jobs.recover(PK, 1, "remint"), /by job 2\./);
  writeState([row(dead1), row({ id: 2, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 1, postedat: 6, createinputs: [coin(0xC2)], createdead: tip })], { creates: { "1": { tip: 5 }, "2": { tip: 6 } } });
  await jobs.recover(PK, 1, "remint");
  assert.deepEqual([readState().collections[0].posted, readState().creates["1"]], [0, undefined], "re-armed once the twin's create is dead too");
});

test("★ S1 re-audit LOW-A (auditor's cases): Recover of a FAILED twin, resume of a paused one, and the re-arm of a dead one are each refused beside a paused job whose create is on record", async () => {
  const n = makeNode();
  n.coins = [MINIMA(0xC1)];
  const live = row({ id: 1, phase: "STOPPED", previousPhase: "CREATE", tokenid: "", posted: 1, postedat: 5, createinputs: [coin(0xC1)] }), onRecord = { creates: { "1": { tip: 5 } } };
  const TWIN1 = /^Error: The same collection is already being created by job 1\. Nothing was changed; finish that job first\.$/;
  for (const [twin, action] of [[{ phase: "FAILED", posted: 0, postedat: 0 }, "recover"], [{ phase: "STOPPED", previousPhase: "CREATE", posted: 0, postedat: 0 }, "resume"],
    [{ phase: "CREATE", posted: 1, postedat: 6, createinputs: [coin(0xC3)], notaccepted: 30, createdead: n.tip, inputgone: { [coin(0xC3)]: n.tip - 10 } }, "remint"]]) {
    writeState([live, row({ id: 2, tokenid: "", ...twin })], action === "remint" ? { creates: { "1": { tip: 5 }, "2": { tip: 6 } } } : onRecord);
    await assert.rejects(jobs.recover(PK, 2, action), TWIN1, action);
    const r = readState().collections[1];
    assert.deepEqual([r.phase, r.posted], [twin.phase, twin.posted], action + ": nothing changed");
    await tick(n, 2);
    assert.equal(creates(n), 0, action + ": no tokencreate");
  }
});

test("★ S1 re-audit INFO-1: a create input that is a token coin is never spent by Mint again", async () => {
  const n = await notAccepted();
  n.coins = [{ coinid: coin(0xC1), address: ADDR, tokenid: TOKEN, tokenamount: "1", amount: "0.000000000001", state: [] }];
  await assert.rejects(jobs.recover(PK, 1, "remint"), /^Error: The creation's coin 0x0+C1 is not a Minima coin of this wallet\. Nothing was sent\.$/);
  assert.deepEqual([n.sent.filter(c => c.startsWith("txncreate")).length, readState().payments.length], [0, 0]);
});

test("★ S1 re-audit INFO-2: Mint again spends the coin only back to a plain address of this wallet", async () => {
  const n = makeNode();
  const OTHER = "0x" + "99".repeat(32);
  writeState([row({ phase: "CREATE", tokenid: "", posted: 0, postedat: 0, creatoraddr: OTHER })]);
  n.create = () => created(13851, [coin(0xC1)]);
  n.coins = [MINIMA(0xC1)];
  n.txlist = minimaTxn;
  await tick(n);
  await tick(n, 20);
  await assert.rejects(jobs.recover(PK, 1, "remint"), new RegExp("^Error: The creator address " + OTHER + " is not a plain address of this wallet\\. Nothing was sent\\.$"));
  assert.deepEqual([n.sent.filter(c => c.startsWith("txncreate")).length, readState().payments.length], [0, 0]);
});

test("★ S1 re-audit INFO-4: a token that may be the first create's is named, and Mint again is not offered", async () => {
  const n = await notAccepted();
  n.balance = [{ tokenid: T2, token: { name: { name: "Gallery" } }, confirmed: "2", sendable: "0" }];   // its name only: not bound by itself
  await tick(n);
  let r = readState().collections[0];
  assert.deepEqual([r.createlanded, r.tokenid], [T2, ""], "named in full on the row");
  const R = fs.readFileSync(path.join(__dirname, "..", "renderer", "companion-wallets.js"), "utf8");
  assert.ok(R.includes('landed?th("A token that may be from the first creation is in this wallet, so nothing is minted again. Use it below, or use Recover mint.")'), "the screen says so");
  assert.ok(R.includes('${!landed && (dead || (dropped && !killing))?'), "and offers no Mint again");
  n.balance = [];
  await tick(n);
  assert.equal(readState().collections[0].createlanded, undefined, "gone with the token");
});

test("★ S1 re-audit INFO-6: a Mint again spend that lost to the first create is closed \"superseded\" once the job binds its token, and leaves reconcile's polling", async () => {
  const meta = { name: "Gallery", description: "", mode: "url", size: 2, base: "https://x.org/a/", ext: ".png" };
  const n = await notAccepted();
  await jobs.recover(PK, 1, "remint");
  const id = readState().payments[0].id;
  // the first create is mined first: C1 spent by it, its token bound; the spend can never be mined
  n.coins = [];
  n.balance = [{ tokenid: T2, token: { ...meta, webvalidate: "" }, confirmed: "2", sendable: "0" }];
  n.tokens[T2] = { tokenid: T2, token: { name: meta }, script: script("url") };
  await tick(n);
  await tick(n);
  const st = readState();
  assert.equal(st.collections[0].tokenid, T2);
  assert.equal(st.payments.find(p => p.id === id).status, "superseded");
  assert.ok(LOGS.some(l => l.includes("(transaction " + id + ") is superseded: the first creation's token " + T2)));
  const reads = () => n.sent.filter(c => c.includes(coin(0x0E))).length, before = reads();
  await tick(n); await tick(n);
  assert.equal(reads(), before, "never read again");
});

test("★ S1 re-audit INFO-7: a Mint again spend the node did not answer says so in its own words", async () => {
  const m = await notAccepted();
  m.post = () => { throw new Error("RPC timeout"); };
  await assert.rejects(jobs.recover(PK, 1, "remint"), /^Error: The node did not answer: the spend of coin 0x0+C1 may have been sent\. Mint again waits for it to confirm or lapse \(30 minutes\)\.$/);
  const p = readState().payments.find(x => x.kind === "cancel");
  assert.equal(p.status, "unknown", "its coin held: the chain decides");
  assert.ok(m.sent.indexOf("txndelete id:" + p.id) > m.sent.indexOf("txnpost id:" + p.id + " mine:false"));
});

test("★ S1 re-audit INFO-8: a \"building\" row with an id this app never makes is freed by cleanBuilt (it never reached txnpost)", async () => {
  const n = makeNode();
  writeState([], { payments: [{ id: "legacy-1", kind: "transfer", status: "building", inputs: [coin(5)], time: 1 }, { id: "legacy-2", kind: "transfer", status: "submitting", inputs: [coin(6)], time: 1 }] });
  await jobs.cleanBuilt();
  assert.deepEqual(readState().payments.map(p => [p.status, p.txnDeleted]), [["notsent", true], ["submitting", true]]);
  assert.equal(n.sent.filter(c => c.startsWith("txndelete")).length, 0, "never sent to the node");
});

test("★ S1 re-audit INFO-9: a frozen NFTwallet sends nothing: Mint again, Pay and Distribute are refused before any journal row", async () => {
  const nftcoins = require("../main/nftcoins");
  const n = await notAccepted();
  n.coins.push(MINIMA(0xD1));
  nftwallet.setFrozenCheck(() => true);
  try {
    await assert.rejects(jobs.recover(PK, 1, "remint"), /^Error: NFTwallet is frozen: nothing is sent from it until it is unfrozen on the Apps tab\. Nothing was sent\.$/);
    await assert.rejects(nftcoins.pay(PK, { tokenid: "0x00", outputs: [{ address: ADDR, amount: "1" }] }), /NFTwallet is frozen/);
    await assert.rejects(nftcoins.distribute(PK, { tokenid: "0x00", per: "1", recipients: [ADDR] }), /NFTwallet is frozen/);
  } finally { nftwallet.setFrozenCheck(null); }
  const st = readState();
  assert.deepEqual([st.payments.length, st.distributions.length, n.sent.filter(c => c.startsWith("txncreate")).length], [0, 0, 0]);
});

test("★ S1 re-audit INFO-9: a freeze that lands while a payment is being built stops it before txnpost (it ends notsent, its txn deleted)", async () => {
  const nftcoins = require("../main/nftcoins");
  const n = makeNode();
  writeState([row({ phase: "DONE" })]);
  n.coins = [MINIMA(0xD1)];
  n.txlist = minimaTxn;
  let asked = 0;
  nftwallet.setFrozenCheck(() => ++asked > 1);   // open at the start, frozen by the last check
  try { await assert.rejects(nftcoins.pay(PK, { tokenid: "0x00", inputs: [coin(0xD1)], outputs: [{ address: ADDR, amount: "10" }] }), /^Error: NFTwallet is frozen/); }
  finally { nftwallet.setFrozenCheck(null); }
  const p = readState().payments[0];
  assert.equal(p.status, "notsent");
  assert.ok(n.sent.includes("txndelete id:" + p.id));
  assert.equal(n.sent.filter(c => c.startsWith("txnpost")).length, 0);
});

test("a fund- or key-moving command naming a parameter twice is refused for every caller (the node keeps the last)", async () => {
  const V = require("../main/cmdverb");
  assert.equal(V.refuse("", "tokencreate name:DupParam amount:1 amount:2 decimals:0"), "This command names amount more than once (the node would use only the last). Write each once. Nothing was run.");
  assert.equal(V.refuse("", "coins tokenid:0x00 tokenid:0x01"), "", "a read is not refused");
  assert.equal(V.refuse("", "txnoutput id:a amount:1 address:0x01 tokenid:0x00"), "");
  const rpc = require("../main/rpc");
  await assert.rejects(rpc.rpcCall(1, "x", "send amount:1 address:0x01 amount:5"), (e) => e.notSent === true && /names amount more than once/.test(e.message));
});

test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

test("Atelier can retry an explicitly oversized burial to the graveyard without state only with the creator key", async () => {
  const n = makeNode(), grave = "0xABA005476D2B3CD7F251B9783E64C124C9670BB358695F04D91B2057BB64CB49";
  const piece = {...sealed(8,1),token:{decimals:"0",script:script("url")},tokenamount:"1.000000"};
  n.coins = [piece];
  writeState([row({phase:"DONE"})]);
  let posts = 0;
  n.post = () => ++posts === 1 ? {status:false,error:"Size too large"} : {status:true,response:{txpowid:coin(11)}};
  assert.deepEqual(await nftwallet.buryCollection(PK,TOKEN,[piece.coinid]),{submitted:1,total:1});
  const rows = readState().payments;
  assert.deepEqual(rows.map(r => [r.preserveState,r.status,r.txnDeleted]),[[true,"notsent",true],[false,"submitted",true]]);
  const second = n.txns[rows[1].id];
  assert.ok(second.some(c=>c.includes("address:"+grave) && c.includes("storestate:false")));
  assert.ok(second.some(c=>c.endsWith("publickey:"+PK)));
  assert.ok(!second.some(c=>c.startsWith("txnstate")));
});

test("an ambiguous burial receipt never authorizes a stripped retry", async () => {
  const n = makeNode(), piece = {...sealed(9,1),token:{decimals:"0",script:script("url")}};
  n.coins=[piece];writeState([row({phase:"DONE"})]);
  n.post=()=>({status:false,pending:true,error:"Size too large"});
  assert.deepEqual(await nftwallet.buryCollection(PK,TOKEN,[piece.coinid]),{submitted:0,total:1});
  assert.deepEqual(readState().payments.map(r=>[r.preserveState,r.status]),[[true,"unknown"]]);
});

test("the collection viewer includes departed editions once and never signs", async () => {
  const n=makeNode();
  n.tip=259;
  n.chain=[{...sealed(0x83,1),address:coin(0x99),created:1}];
  const survey=await jobs.survey(PK,TOKEN);
  assert.equal(survey.partial,false);
  assert.deepEqual(survey.coins.map(c=>c.coinid),[coin(0x83)]);
  assert.ok(n.sent.every(c=>c==="keys action:list" || c==="block" || c.startsWith("coins tokenid:")));
  await assert.rejects(jobs.survey(PK,"invalid"),/token ID/);
  const reply=n.reply;
  n.reply=c=>c.startsWith("coins ") ? {status:false,error:"unavailable"} : reply(c);
  assert.equal((await jobs.survey(PK,TOKEN)).partial,true);
});

// S8 uses the real wallet journal, transfer builder and serialization queue. No chain or real wallet is used.
const dispatch = require("../main/atelier-airdrop");
function dropNode(count=1) {
  const n=makeNode();
  writeState([row({phase:"DONE"})]);
  n.coins=Array.from({length:count},(_,i)=>({...ED(i+1,i+1),spent:false,storestate:true}));
  n.tokens[TOKEN]={tokenid:TOKEN,script:script("url")};
  const existing=n.txlist;
  n.txlist=id=>{
    const tx=existing(id), c=n.coins.find(c=>c.coinid===tx.inputs[0].coinid);
    tx.inputs[0]={...c};tx.transactionid=coin(180+Number(c.state[0].data));tx.state=c.state;
    tx.outputs[0]={...tx.outputs[0],coinid:coin(100+Number(c.state[0].data)),storestate:true};return tx;
  };
  return n;
}
const recipients=(n)=>n.coins.map(c=>({coinid:c.coinid,idx:Number(c.state[0].data),to:coin(80+Number(c.state[0].data))}));
const drops=()=>readState().airdrops[0];
test("S8: Airdrop reviews exact coins/destinations, persists the receipt before submission, and posts only one lot per tick",async()=>{
  const n=dropNode(2), map=recipients(n);
  assert.equal(await dispatch.status(PK,TOKEN),null);
  await assert.rejects(dispatch.start(PK,TOKEN,[map[0],map[0]]),/verified/);
  await assert.rejects(dispatch.start(PK,TOKEN,[{...map[0],idx:2}]),/verified/);
  await dispatch.start(PK,TOKEN,map); await assert.rejects(dispatch.start(PK,TOKEN,map),/already/);
  await assert.rejects(nftwallet.transfer(map[0].coinid,coin(777),PK),/queued in an airdrop/);
  n.onPost=()=>{const s=readState(), e=s.airdrops[0].entries.find(e=>e.status==="POSTING");
    const p=s.payments.find(p=>p.id===e.record);assert.equal(p.status,"submitting");assert.equal(p.recipient,e.address);assert.ok(p.outputs[0].coinid);};
  await tick(n); assert.deepEqual(drops().entries.map(e=>e.status),["POSTED","PENDING"]);assert.equal(n.posted.length,1);
  await tick(n); assert.deepEqual(drops().entries.map(e=>e.status),["POSTED","POSTED"]);assert.equal(n.posted.length,2);
  // Disappearance proves nothing. A different recipient, amount, edition state or output ID proves nothing either.
  const first=n.coins.shift(), original=readState().payments[0], out=original.outputs[0];
  for(const difference of [{address:coin(999)},{tokenamount:"2"},{storestate:false},{state:[{port:0,data:"7"}]},{coinid:coin(902)}]){
    n.chain=[{...first,...out,tokenamount:"1",coinid:out.coinid,...difference}];
    await tick(n);assert.equal(drops().entries[0].status,"POSTED");
  }
  n.chain=[{...first,...out,tokenamount:"1",coinid:out.coinid}];
  await tick(n);assert.equal(drops().entries[0].status,"DONE");
  n.chain=[];await tick(n);assert.equal(drops().entries[0].status,"DONE","recipient may have moved it on");
  n.coins.push(first);await tick(n);assert.equal(drops().entries[0].status,"UNKNOWN","owned input returned after a reorg");
  assert.equal(n.posted.length,2);
});
test("S8: An uncertain post survives restart and elapsed blocks without a second send, and clear cannot erase its hold",async()=>{
  const n=dropNode(), map=recipients(n);await dispatch.start(PK,TOKEN,map);
  n.post=()=>({status:true,pending:true,response:{txpowid:coin(711)}});
  await tick(n);const j=drops();assert.equal(j.entries[0].status,"UNKNOWN");
  await tick(n,100);assert.equal(n.posted.length,1);
  await dispatch.action(PK,TOKEN,j.id,"check");await tick(n,100);assert.equal(n.posted.length,1);
  await assert.rejects(dispatch.action(PK,TOKEN,j.id,"clear"),/Unsettled/);
  const s=readState();s.airdrops[0].entries[0].status="POSTING";s.payments[0].status="submitting";writeState(s.collections,s);
  await tick(n,200);assert.equal(drops().entries[0].status,"UNKNOWN");assert.equal(n.posted.length,1);
});
test("S8: Only a proven pre-post failure requeues at six blocks; it cannot override another pending spend",async()=>{
  const n=dropNode();await dispatch.start(PK,TOKEN,recipients(n));n.check=()=>({status:true,response:{validtransaction:false}});
  await tick(n);let s=readState(),e=s.airdrops[0].entries[0],r=s.payments[0];
  assert.equal(r.status,"notsent");assert.equal(r.txnDeleted,true);assert.equal(e.status,"PENDING");
  n.check=()=>({status:true,response:{validtransaction:true}});await tick(n,5);assert.equal(s.payments.length,1);assert.equal(n.posted.length,0);
  s=readState();s.payments.push({id:"other",kind:"transfer",inputs:[e.coinid],status:"unknown"});writeState(s.collections,s);
  await tick(n);assert.equal(n.posted.length,0);assert.equal(drops().entries[0].error,"held");
  s=readState();s.payments.pop();writeState(s.collections,s);await tick(n);
  s=readState();assert.equal(n.posted.length,1);assert.equal(s.payments[0].status,"superseded");
  assert.equal(s.payments[0].supersededBy,s.airdrops[0].entries[0].record);
});
test("S8: Missing reviewed input and oversized token/state fail before signing, unfinished lots can be abandoned and cleared",async()=>{
  const n=dropNode(2);await dispatch.start(PK,TOKEN,recipients(n));n.coins.shift();n.tokens[TOKEN].payload="a".repeat(21000);
  await tick(n);assert.deepEqual(drops().entries.map(e=>e.error),["missing","large"]);assert.equal(n.posted.length,0);
  await dispatch.action(PK,TOKEN,drops().id,"clear");assert.equal(await dispatch.status(PK,TOKEN),null);
  await dispatch.start(PK,TOKEN,recipients(n));await dispatch.action(PK,TOKEN,drops().id,"abandon");
  assert.equal(drops().entries[0].error,"abandoned");await tick(n,100);assert.equal(n.posted.length,0);
});
test("S8: interrupted cleanup, changing node replies and wallet state cannot turn an uncertain transfer into a retry",async()=>{
  const n=dropNode();await dispatch.start(PK,TOKEN,recipients(n));
  // An unsigned transaction with a forged state fails before txnpost and is eventually eligible for the proven pre-post path.
  const build=n.txlist;n.txlist=id=>({...build(id),state:[{port:0,data:"6"}]});
  await tick(n);assert.equal(n.posted.length,0);assert.equal(drops().entries[0].error,"prepost");
  const s=readState();s.payments[0].txnDeleted=false;writeState(s.collections,s);
  const original=n.reply;n.reply=cmd=>cmd.startsWith("txndelete ") ? {status:true,pending:true,response:"Deleted"} : original(cmd);
  n.txlist=build;await tick(n,20);assert.equal(n.posted.length,0,"definite cleanup is required independently of age");
  n.reply=original;await tick(n);assert.equal(n.posted.length,1,"the next tick recovers without a restart");
  await assert.rejects(nftwallet.buryCollection(PK,TOKEN,[n.coins[0].coinid]),/unsettled airdrop/);
  assert.equal(readState().collections[0].phase,"DONE");
});
test("S8: a positive status with a pending or malformed RPC answer cannot establish input absence, delivery or a queue",async()=>{
  const n=dropNode(), map=recipients(n), original=wallet.nodeReply;
  try {
    wallet.nodeReply=async cmd=>cmd.startsWith("coins ") ? {status:true,pending:true,response:[]} : original(cmd);
    await assert.rejects(dispatch.start(PK,TOKEN,map),/verify the node/);
    wallet.nodeReply=original;await dispatch.start(PK,TOKEN,map);
    wallet.nodeReply=async cmd=>cmd.startsWith("coins ") ? {status:true,pending:true,response:[]} : original(cmd);
    await tick(n);assert.equal(drops().entries[0].status,"PENDING");assert.equal(n.posted.length,0);
    wallet.nodeReply=original;await tick(n);assert.equal(drops().entries[0].status,"POSTED");
    wallet.nodeReply=async cmd=>cmd.startsWith("coins coinid:") ? {status:true,response:{}} : original(cmd);
    await tick(n);assert.equal(drops().entries[0].status,"POSTED");assert.equal(n.posted.length,1);
  } finally {wallet.nodeReply=original;}
});
test("S8: a corrupted saved queue cannot post or free reserved editions",async()=>{
  const n=dropNode(), map=recipients(n);await dispatch.start(PK,TOKEN,map);
  const s=readState();s.airdrops[0].schema=1;writeState(s.collections,s);
  assert.deepEqual(await dispatch.status(PK,TOKEN),{invalid:true});
  await tick(n);assert.equal(n.posted.length,0);
  await assert.rejects(nftwallet.transfer(map[0].coinid,coin(200),PK),/queued in an airdrop/);
  await assert.rejects(dispatch.action(PK,TOKEN,drops().id,"clear"),/verified/);
});
test("S8: an edition already moved on is delivered by its exact signed transaction at three confirmations, not a different on-chain body",async()=>{
  const n=dropNode(), map=recipients(n);await dispatch.start(PK,TOKEN,map);await tick(n);
  const r=readState().payments[0],tx=n.txlist(r.id);n.coins=[];
  const original=wallet.nodeReply;let depth=2,found=true,wrong=true;
  try {
    wallet.nodeReply=async cmd=>{
      if(cmd==="txpow onchain:"+r.txpowid)return {status:true,response:{found,blockid:coin(400),block:300,tip:300+depth,confirmations:depth}};
      if(cmd==="txpow txpowid:"+r.txpowid)return {status:true,response:{txpowid:r.txpowid,body:{txn:wrong?{...tx,state:[{port:0,data:"99"}]}:tx}}};
      return original(cmd);
    };
    await tick(n);assert.equal(drops().entries[0].status,"POSTED");
    depth=3;await tick(n);assert.equal(drops().entries[0].status,"POSTED");
    wrong=false;await tick(n);assert.equal(drops().entries[0].status,"DONE");
    found=false;await tick(n);assert.equal(drops().entries[0].status,"UNKNOWN");assert.equal(n.posted.length,1);
  } finally {wallet.nodeReply=original;}
});

test("S8: saved DONE without its confirmed transfer journal is never displayed or cleared as delivered",async()=>{
  const n=dropNode();await dispatch.start(PK,TOKEN,recipients(n));await tick(n);
  const s=readState(),j=s.airdrops[0];Object.assign(j.entries[0],{status:"DONE",confirmed:true,confirmedAt:n.tip});
  writeState(s.collections,s);assert.deepEqual(await dispatch.status(PK,TOKEN),{invalid:true});
  await assert.rejects(dispatch.action(PK,TOKEN,j.id,"clear"),/verified/);assert.equal(n.posted.length,1);
});

test("S8: node decimal notation for one edition survives signing and receipt checks; a fractional lot never queues",async()=>{
  const n=dropNode(), mapping=recipients(n);
  n.coins[0].tokenamount="1.5";
  await assert.rejects(dispatch.start(PK,TOKEN,mapping),/verified/);
  n.coins[0].tokenamount="1.0";
  await dispatch.start(PK,TOKEN,mapping);await tick(n);
  assert.equal(drops().entries[0].status,"POSTED");
  const input=n.coins.shift(), output=readState().payments[0].outputs[0];
  n.chain=[{...input,...output,tokenamount:"1.000"}];
  await tick(n);assert.equal(drops().entries[0].status,"DONE");
});

test("Atelier Studio persists web validation and edition traits, and a repeated single seal after timeout never sends twice",async()=>{
  const n=makeNode();writeState([]);
  const traits=[{trait_type:"Paper",value:"Linen"}];
  await jobs.mint(PK,{...COLLECTION,itemtraits:{"1":traits},wvauto:true,wvhost:"hp_1",wvrel:"atelier/gallery-validate-abc.txt",webvalidate:"https://host.test/atelier/gallery-validate-abc.txt"});
  const row=readState().collections[0];assert.deepEqual(row.itemtraits["1"],traits);assert.equal(row.wvauto,1);assert.equal(row.wvhost,"hp_1");assert.equal(row.wvdone,0);
  n.create=()=>{throw Error("fixture timeout");};
  const nft={kind:"NFT",studio:true,name:"Edition",description:"",amount:"1",decimals:0,icon:"aGVsbG8=",attributes:traits};
  await assert.rejects(jobs.mint(PK,nft),/may have been minted/);
  await assert.rejects(jobs.mint(PK,nft),/outcome is not known/);
  const commands=n.sent.filter(v=>v.startsWith("tokencreate "));assert.equal(commands.length,1);
  assert.match(commands[0],/"name":"Edition","description":"","url":/);assert.match(commands[0],/"attributes":\[{"trait_type":"Paper","value":"Linen"}\]/);assert.match(commands[0],/ signtoken:0xAB/);
});

test("the Atelier log follows the verified mint wallet, clears only its own history, and leaves the node diagnostic log intact",async()=>{
  await notAccepted();
  const entries=await jobs.engineLog(PK);
  assert.ok(entries.some(line=>line.includes("was not accepted")));
  const global=LOGS.slice();
  await assert.rejects(jobs.engineLog(T2,true),/wallet changed/);
  const otherLog=path.join(DIR,"nftwallet","logs",T2,"node.log");
  fs.mkdirSync(path.dirname(otherLog),{recursive:true});fs.writeFileSync(otherLog,"another wallet");
  assert.deepEqual(await jobs.engineLog(PK,true),[]);
  assert.deepEqual(await jobs.engineLog(PK),[]);
  assert.equal(fs.readFileSync(otherLog,"utf8"),"another wallet");
  assert.deepEqual(LOGS,global);
});

test("the first observation of a spent create input starts at the height after its coin read", async () => {
  const n=makeNode(), source=coin(0xC1);
  writeState([row({phase:"CREATE",tokenid:"",createinputs:[source],postedat:n.tip-24})]);
  n.coins=[MINIMA(0xC1)];
  const original=n.reply;
  let landed=0;
  n.reply=async c=>{
    if(!landed && c==="coins relevant:true coinid:"+source){landed=++n.tip;n.coins=[];}
    return original(c);
  };
  await tick(n);
  assert.equal(readState().collections[0].inputgone[source],landed);
  await tick(n,2);
  assert.equal(readState().collections[0].createdead,undefined);
  await assert.rejects(jobs.recover(PK,1,"remint"));
  assert.equal(readState().collections[0].posted,1);
  await tick(n);
  assert.equal(readState().collections[0].createdead,landed+3);
});

test("a submitted cancel needs its own confirmed coin or actual signed receipt even when another create input disappeared",async()=>{
  const n=makeNode(), source=coin(0xC1), other=coin(0xC2), output=coin(0xC3), receipt=coin(0xF00D),id=coin(0x7A);
  const payment={kind:"cancel",job:1,id:"cancel-1",time:Date.now(),status:"submitted",transactionid:id,txpowid:receipt,
    token:"0x00",inputs:[source],outputs:[{coinid:output,address:ADDR,amount:"10"}]};
  writeState([row({phase:"CREATE",tokenid:"",createinputs:[source,other],postedat:n.tip-25,
    inputgone:{[source]:n.tip-8,[other]:n.tip-9},notaccepted:n.tip-5})],{payments:[payment]});
  const original=n.reply;
  let matched=false, onchain=true, rightOutput=false;
  n.reply=async c=>{
    if(c==="txpow onchain:"+receipt)return {status:true,response:{found:onchain,blockid:coin(101),block:n.tip-4,tip:n.tip,confirmations:4}};
    if(c==="txpow txpowid:"+receipt)return {status:true,response:{txpowid:receipt,istransaction:true,body:{txn:{transactionid:matched?id:coin(0xBADD),inputs:[{coinid:source,tokenid:"0x00"}],outputs:[{...MINIMA(0xC3),coinid:rightOutput?output:other}]}}}};
    return original(c);
  };
  await tick(n);
  assert.equal(readState().collections[0].createdead,undefined);
  assert.equal(readState().payments[0].status,"submitted");
  await assert.rejects(jobs.recover(PK,1,"remint"),/being made impossible/);
  matched=true;await tick(n);
  assert.equal(readState().collections[0].createdead,undefined);
  rightOutput=true;await tick(n);
  assert.ok(readState().collections[0].createdead);
  assert.equal(readState().payments[0].status,"confirmed");
  onchain=false;
  await assert.rejects(jobs.recover(PK,1,"remint"),/being made impossible/);
  assert.equal(readState().collections[0].posted,1);
  onchain=true;await jobs.recover(PK,1,"remint");
  assert.equal(readState().collections[0].posted,0);
});

test("an earlier confirmed cancellation on the same job cannot block a later create on different inputs",async()=>{
  const n=makeNode(),source=coin(0xC1),nextSource=coin(0xD1);
  n.txlist=minimaTxn;
  writeState([row({phase:"CREATE",tokenid:"",posted:0,postedat:0})]);
  n.create=()=>created(13851,[source]);n.coins=[MINIMA(0xC1)];await tick(n);
  await tick(n,20);await jobs.recover(PK,1,"remint");
  const originalCancel=readState().payments[0];assert.ok(originalCancel);
  const out=originalCancel.outputs[0];
  n.coins=[];n.chain=[{...MINIMA(0),coinid:out.coinid,created:n.tip}];await tick(n,3);
  assert.equal(readState().payments[0].status,"confirmed");await jobs.recover(PK,1,"remint");
  n.create=()=>created(13851,[nextSource]);n.coins=[MINIMA(0xD1)];await tick(n);
  assert.deepEqual(readState().collections[0].createinputs,[nextSource]);
  n.coins=[];await tick(n);await tick(n,3);
  assert.ok(readState().collections[0].createdead);await jobs.recover(PK,1,"remint");
  assert.equal(readState().collections[0].posted,0);
  assert.equal(readState().payments.length,1);
});
