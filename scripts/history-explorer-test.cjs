// History "Backfill from block.minima.global" (0.20.78): what the explorer's reply may put in the store, and how a row is
// classified from the wallet's own coins. main/history-explorer.js is run as is; the screen's pieces are lifted from app.js.
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), path = require("path");
require("../renderer/i18n.js");
const X = require("../main/history-explorer.js");
const R = path.join(__dirname, "..");
const app = require("./i18n-plain.cjs").plain(fs.readFileSync(path.join(R, "renderer", "app.js"), "utf8"));
const db = fs.readFileSync(path.join(R, "main", "history-db.js"), "utf8");

const MINE = "0x" + "AB".repeat(32), THEM = "0x" + "CD".repeat(32), POOL = "0x" + "EF".repeat(32);
const ID = "0x" + "0f".repeat(32);
const coin = (address, amount, extra) => Object.assign({ address, amount, tokenid: "0x00", coinid: "0x01" }, extra || {});
const doc = (over) => Object.assign({ txpow_id: ID, block: "2481442", datetime: 1800000000000, header: { block: "2481442", timemilli: "1800000000000" },
  input_addresses: [MINE], output_addresses: [THEM, MINE],
  body: { txn: { inputs: [coin(MINE, "10")], outputs: [coin(THEM, "3"), coin(MINE, "7")], state: [] } } }, over || {});
const reply = (hits) => Buffer.from(JSON.stringify([{ result: { data: { json: { hits: hits.map(d => ({ document: d })) } } } }]));

test("one checked read: a whole wallet address, a small page number, the fixed host", async () => {
  let asked = "";
  const get = async (p) => { asked = p; return reply([doc()]); };
  const r = await X.page(MINE, 1, get);
  assert.equal(r.hits, 1); assert.equal(r.txpows.length, 1);
  assert.ok(asked.startsWith("/api/trpc/search.get?batch=1&input="), asked);
  assert.deepEqual(JSON.parse(decodeURIComponent(asked.split("input=")[1])), { "0": { json: { query: MINE, filter: "all", page: 1, perPage: 50 } } });
  for (const bad of ["", "Mx123", MINE + " ", MINE + ";send", "0x" + "AB".repeat(31), null, 5])
    await assert.rejects(X.page(bad, 1, get), /Not a wallet address/, String(bad));
  for (const bad of [0, 41, -1, 1.5, "1 ", "2x", null]) await assert.rejects(X.page(MINE, bad, get), /Not a page number/, String(bad));
  assert.equal(X.HOST, "block.minima.global");
  const src = fs.readFileSync(path.join(R, "main", "history-explorer.js"), "utf8");
  assert.ok(/https\.request\(\{ host: HOST, path,/.test(src) && !/require\("http"\)/.test(src), "https to the one host only");
  assert.ok(!/followRedirect|location/i.test(src.replace(/\/\*[\s\S]*?\*\//, "")), "a redirect is never followed");
});

test("a hit counts only when the address is exactly on it and its id is 0x + 64 hex", () => {
  const r = X.parse(reply([doc(), doc({ txpow_id: "0x12" }), doc({ input_addresses: [MINE + "00"], output_addresses: [THEM] }),
    doc({ txpow_id: ID.replace("0x0f", "0xAA"), input_addresses: [MINE.toLowerCase()], output_addresses: [] }), null, { document: 5 }]), MINE);
  assert.equal(r.hits, 6);
  assert.deepEqual(r.txpows.map(t => t.txpowid), ["0x" + "0F".repeat(32), "0xAA" + "0F".repeat(31)], "ids in capitals, as the node writes them");
  assert.equal(r.txpows[0].header.block, "2481442"); assert.equal(r.txpows[0].header.timemilli, "1800000000000");
  assert.throws(() => X.parse(Buffer.from("<html>"), MINE), /not JSON/);
  assert.throws(() => X.parse(Buffer.from("[{}]"), MINE), /no results/);
});

test("a token coin without tokenamount: the transaction is not passed on (its amount is coloured dust)", () => {
  const tok = (extra) => doc({ body: { txn: { inputs: [coin(MINE, "0.000000000001", Object.assign({ tokenid: "0x" + "77".repeat(32) }, extra))], outputs: [coin(THEM, "0.000000000001", Object.assign({ tokenid: "0x" + "77".repeat(32) }, extra))] } } });
  const r = X.parse(reply([tok(), tok({ tokenamount: "5" })]), MINE);
  assert.equal(r.tokens, 1); assert.equal(r.txpows.length, 1);
});

const screen = () => {
  const names = ["coinLite", "absCmp", "decAdd", "ownAddr", "signedNet", "tokDec", "quantTok", "classify", "normalize", "histOwnership", "histInvolvesWallet", "histWalletHexAddresses", "histExplorerRow"];
  const m = (name) => { const r = app.match(new RegExp("\\n((?:async )?function " + name + "\\b[^\\n]*)")); assert.ok(r, name); return app.slice(r.index + 1, app.indexOf("\n}", r.index) + 2); };
  return new Function('const MINIMA = "0x00"; const TOK = { tokenName: (t, id) => id === "0x00" ? "Minima" : id };'
    + "let HIST_OWN = new Set(" + JSON.stringify([MINE.toLowerCase(), "MxMINE"]) + "); let HIST_CONTRACT = new Set();\n"
    + names.map(m).join("\n") + "; return { " + names.join(", ") + " };")();
};

test("the screen: a row is classified over the wallet's own coins, a foreign one is skipped, and it is marked explorer", () => {
  const S = screen();
  assert.deepEqual(S.histWalletHexAddresses(), [MINE.toLowerCase()], "only the 0x form is searched");
  const tx = X.txpow(doc());
  const row = S.histExplorerRow(tx);
  assert.equal(row.direction, "out"); assert.equal(row.amount, "3"); assert.equal(row.tokenid, "0x00");
  assert.equal(row.counterparty, THEM); assert.equal(row.source, "explorer"); assert.equal(row.txpowid, "0x" + "0F".repeat(32));
  const recv = S.histExplorerRow(X.txpow(doc({ body: { txn: { inputs: [coin(THEM, "4")], outputs: [coin(MINE, "4")] } } })));
  assert.equal(recv.direction, "in"); assert.equal(recv.amount, "4");
  assert.equal(S.histExplorerRow(X.txpow(doc({ body: { txn: { inputs: [coin(POOL, "4")], outputs: [coin(THEM, "4")] } } }))), null, "touches no wallet address");
});

test("the store: explorer rows only ever ADD (importRows), and only an import may carry the explorer source", () => {
  const run = app.slice(app.indexOf("async function histBackfill()"), app.indexOf("\n}", app.indexOf("async function histBackfill()")));
  assert.ok(run.includes("api.histImport(rows)") && !run.includes("api.histAdd("), "never histAdd (INSERT OR REPLACE)");
  assert.ok(run.includes("await showConfirm("), "asked first: the addresses leave this computer");
  assert.ok(/r\.imported && r\.source === "explorer" \? "explorer" : null/.test(db), "a node row (merge) never has a source");
  assert.ok(/ADD COLUMN source TEXT/.test(db));
  assert.ok(app.includes('block.minima.global explorer (not from this node)'), "the detail says where the row came from");
});
