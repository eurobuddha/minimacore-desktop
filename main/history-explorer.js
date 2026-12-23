/*
 * history-explorer.js — History "Backfill from block.minima.global" (0.20.78; main process). After PandaMinima for Android
 * 2.2.235 (apks/base integrated/history HistoryExplorer.java, scripts/adapt-pandamonium-review-history-backfill.py).
 *
 * Owner, 22 Dec 2026: "I should also have the ability to sync from the chain ... I know it's external, but that should be an
 * option as well, so we can backfill history"; 23 Dec: the same for Pandamonium Desktop. A resync starts the node from
 * today's chain, so `history` holds nothing older. The public explorer at block.minima.global indexes every transaction.
 *
 * ONE read per call: the explorer's tRPC search.get for one wallet address and one page. The screen names the address
 * and the page; it never hands over a URL. The address must be a whole 0x + 64 hex value (a wallet address as `scripts`
 * gives it), the page a small whole number. https to HOST only, never a redirect, connect/read timeouts, BODY_MAX bytes.
 *
 * What comes back is DATA from someone else's server. A hit counts only when the address is exactly one of its input or
 * output addresses and its id is 0x + 64 hex; it is reshaped as the node's txpow (txpowid, header.block/timemilli,
 * body.txn) so the screen classifies it with its own classify() over the wallet's own coins, as for a node row. A
 * transaction carrying a token coin without `tokenamount` is not passed on: its `amount` would be coloured dust.
 * The screen stores rows through importRows (adds only, never replaces a stored row; the node's row replaces it later).
 */
"use strict";
const https = require("https");

const HOST = "block.minima.global";
const PER_PAGE = 50;            // the explorer's page; fewer hits than this = the last page
const MAX_PAGES = 40;           // per address (2,000 transactions)
const MAX_REQUESTS = 1500;      // per backfill run, enforced by the screen
const BODY_MAX = 8 * 1024 * 1024;
const CONNECT_MS = 15000, READ_MS = 30000;
const ADDR = /^0x[0-9a-fA-F]{64}$/;
const TXPOW_ID = /^0x[0-9a-fA-F]{64}$/;

/** The request path for one address and page (both checked by the caller). */
function searchPath(address, page) {
  const input = JSON.stringify({ "0": { json: { query: address, filter: "all", page, perPage: PER_PAGE } } });
  return "/api/trpc/search.get?batch=1&input=" + encodeURIComponent(input);
}

/** HTTPS GET of `path` on HOST. Resolves the body (Buffer); rejects on a non-200, a redirect, a timeout or past BODY_MAX. */
function httpsGet(path) {
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e instanceof Error ? e : new Error(String(e))); } };
    const req = https.request({ host: HOST, path, method: "GET", timeout: CONNECT_MS,
      headers: { Accept: "application/json", Referer: "https://" + HOST + "/", "User-Agent": "Mozilla/5.0" } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); fail(new Error("Explorer replied " + res.statusCode)); return; }
      const len = parseInt(res.headers["content-length"] || "0", 10);
      if (len > BODY_MAX) { res.destroy(); fail(new Error("Explorer reply too large")); return; }
      const parts = []; let size = 0;
      res.on("data", (b) => { size += b.length; if (size > BODY_MAX) { res.destroy(); fail(new Error("Explorer reply too large")); } else parts.push(b); });
      res.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
      res.on("error", fail);
    });
    req.on("timeout", () => { req.destroy(new Error("Explorer did not answer in time")); });
    req.setTimeout(CONNECT_MS);
    const read = setTimeout(() => req.destroy(new Error("Explorer did not answer in time")), READ_MS);
    req.on("close", () => clearTimeout(read));
    req.on("error", fail);
    req.end();
  });
}

/** The exact address must be one of the transaction's input or output addresses (case is not significant in hex). */
function mentions(doc, address) {
  const a = String(address).toLowerCase();
  for (const f of ["input_addresses", "output_addresses"]) {
    const list = doc && Array.isArray(doc[f]) ? doc[f] : [];
    if (list.some((x) => typeof x === "string" && x.toLowerCase() === a)) return true;
  }
  return false;
}

/** The explorer document as the node's txpow shape, or null. The id is written in capitals after 0x, as the node writes it. */
function txpow(doc) {
  if (!doc || typeof doc !== "object") return null;
  const id = doc.txpow_id;
  if (typeof id !== "string" || !TXPOW_ID.test(id)) return null;
  const txn = doc.body && doc.body.txn;
  if (!txn || typeof txn !== "object" || !Array.isArray(txn.inputs || []) || !Array.isArray(txn.outputs || [])) return null;
  const h = doc.header && typeof doc.header === "object" ? doc.header : {};
  const block = parseInt(h.block != null ? h.block : doc.block, 10);
  if (!Number.isFinite(block) || block < 0) return null;
  const time = parseInt(h.timemilli != null ? h.timemilli : doc.datetime, 10);
  return { txpowid: "0x" + id.slice(2).toUpperCase(), header: { block: String(block), timemilli: String(Number.isFinite(time) ? time : 0) },
    body: { txn: { inputs: txn.inputs || [], outputs: txn.outputs || [], state: Array.isArray(txn.state) ? txn.state : [] } } };
}

/** A token coin's value is its tokenamount; one without it would be counted as coloured dust. */
function tokenWithoutAmount(tx) {
  const t = tx.body.txn;
  for (const c of (t.inputs || []).concat(t.outputs || [])) {
    if (!c || typeof c !== "object") return true;
    const tid = String(c.tokenid || "0x00");
    if (!/^0x0*$/i.test(tid) && c.tokenamount == null) return true;
  }
  return false;
}

/** The hits of one reply, as { txpows, hits, tokens }: hits = how many the page had (the screen stops below PER_PAGE). */
function parse(body, address) {
  let j;
  try { j = JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : String(body)); } catch (e) { throw new Error("Explorer reply is not JSON"); }
  const data = Array.isArray(j) && j[0] && j[0].result && j[0].result.data && j[0].result.data.json;
  if (!data || !Array.isArray(data.hits)) throw new Error("Explorer reply has no results");
  const txpows = []; let tokens = 0;
  for (const h of data.hits) {
    const doc = h && h.document;
    if (!doc || !mentions(doc, address)) continue;
    const tx = txpow(doc);
    if (!tx) continue;
    if (tokenWithoutAmount(tx)) { tokens++; continue; }
    txpows.push(tx);
  }
  return { txpows, hits: data.hits.length, tokens };
}

/** One page for one address. get(path) is the transport (httpsGet; a test passes its own). */
async function page(address, n, get) {
  if (typeof address !== "string" || !ADDR.test(address)) throw new Error("Not a wallet address");
  const p = parseInt(n, 10);
  if (!Number.isInteger(p) || p < 1 || p > MAX_PAGES || String(p) !== String(n)) throw new Error("Not a page number");
  return parse(await (get || httpsGet)(searchPath(address, p)), address);
}

module.exports = { HOST, PER_PAGE, MAX_PAGES, MAX_REQUESTS, BODY_MAX, searchPath, mentions, txpow, tokenWithoutAmount, parse, page };
