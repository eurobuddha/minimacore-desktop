/*
 * history-db.js — a rich, deep, LOCALLY-OWNED transaction-history store backed by SQLite (sql.js WASM).
 *
 * Supersedes the old JSON blob store (history-store.js). The node retains every wallet-relevant txpow
 * indefinitely (only isrelevant=0 rows age out), so `history relevant:true` gives the complete wallet history
 * forward from first sync — we capture it in FULL FIDELITY here so it is permanent, queryable, and immune to any
 * future node pruning. This DB is the sole source of truth for the History tab; the node is only the feed, and any
 * block-explorer link is a convenience, never a dependency.
 *
 * Reuses the sql.js engine that already backs PandaPools (main/pandapools/sqlshim.js) — a second DB instance at
 * <userData>/history.sqlite; no new dependency. We drive `_db` directly with prepared statements + BOUND params
 * (no string interpolation of user input → no SQL injection) and schedule the shim's debounced whole-image save.
 *
 * On first init an existing history.json is migrated in, then renamed history.json.migrated (never lose data).
 */
const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { makeSqlShim } = require("./pandapools/sqlshim");

const MAX_ROWS = 200000;     // cap; a node sync over it trims imported rows first, then the lowest blocks. An import is refused instead (importRows).

let shim = null, db = null, readyP = null;

function dbPath() { return path.join(app.getPath("userData"), "history.sqlite"); }

// Memoize init, but on failure clear the cache so a later call can retry (a transient WASM/fs error must not
// permanently disable history for the session). The rejection still propagates to this caller.
function ensureReady() { if (!readyP) readyP = init().catch(e => { readyP = null; throw e; }); return readyP; }

async function init() {
  shim = await makeSqlShim(dbPath());
  db = shim._db;
  db.run(`CREATE TABLE IF NOT EXISTS tx (
    txpowid TEXT PRIMARY KEY,
    block INTEGER, time INTEGER,
    istransaction INTEGER, isblock INTEGER, size INTEGER,
    burn TEXT,
    direction TEXT, kind TEXT,
    primary_tokenid TEXT, primary_tokenname TEXT, primary_amount TEXT,
    counterparty TEXT,
    in_count INTEGER, out_count INTEGER,
    difference_json TEXT, inputs_json TEXT, outputs_json TEXT, state_json TEXT,
    raw_json TEXT,
    captured_at INTEGER
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_tx_block ON tx(block DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_tx_time  ON tx(time DESC)`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_tx_token ON tx(primary_tokenid)`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_tx_dir   ON tx(direction)`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_tx_cp    ON tx(counterparty)`);
  // 0.18.90: a row that came from an import file is marked, so the node's own row for the same transaction replaces it
  const cols = db.exec(`PRAGMA table_info(tx)`)[0].values.map(v => v[1]);
  if (!cols.includes("imported")) db.run(`ALTER TABLE tx ADD COLUMN imported INTEGER`);
  // 0.20.78: where an imported row came from: "explorer" (History backfill from block.minima.global) or NULL (a file)
  if (!cols.includes("source")) db.run(`ALTER TABLE tx ADD COLUMN source TEXT`);
  migrateFromJson();
}

// One-time import of the legacy JSON store, then rename it aside so we never re-import or lose it.
function migrateFromJson() {
  const legacy = path.join(app.getPath("userData"), "history.json");
  let rows;
  try { rows = JSON.parse(fs.readFileSync(legacy, "utf8")); }
  catch (e) { return; }   // no legacy file / unreadable
  try {
    const list = rows && rows.rows && typeof rows.rows === "object" ? Object.values(rows.rows) : [];
    // Flush SYNCHRONOUSLY (not the debounced persist) so history.sqlite is on disk BEFORE we rename the JSON
    // aside — otherwise a hard-kill in the ~400ms debounce window would orphan the rows (json already renamed).
    if (list.length) { insertBatch(list); shim.flush(); }
    fs.renameSync(legacy, legacy + ".migrated");
  } catch (e) { /* best-effort; leave the JSON in place if the rename fails */ }
}

// ---- helpers: coerce a normalized renderer row → column values ----
function iOr(v) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; }
function bI(v) { return v ? 1 : 0; }
function sOr(v) { return (v === undefined || v === null) ? null : String(v); }
function jOr(v) { try { return v == null ? null : JSON.stringify(v); } catch (e) { return null; } }
function pJson(s) { if (s == null) return null; try { return JSON.parse(s); } catch (e) { return null; } }

const INSERT_SQL = `INSERT OR REPLACE INTO tx
  (txpowid, block, time, istransaction, isblock, size, burn, direction, kind,
   primary_tokenid, primary_tokenname, primary_amount, counterparty, in_count, out_count,
   difference_json, inputs_json, outputs_json, state_json, raw_json, captured_at, imported, source)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

function rowParams(r) {
  return [
    String(r.txpowid),
    iOr(r.block), iOr(r.time),
    bI(r.istransaction), bI(r.isblock), iOr(r.size),
    sOr(r.burn),
    sOr(r.direction), sOr(r.kind),
    sOr(r.tokenid), sOr(r.tokenName), sOr(r.amount),
    sOr(r.counterparty),
    iOr(r.inCount), iOr(r.outCount),
    jOr(r.difference), jOr(r.inputs), jOr(r.outputs), jOr(r.state),
    r.raw != null ? jOr(r.raw) : null,
    Date.now(),
    bI(r.imported),
    r.imported && r.source === "explorer" ? "explorer" : null   // only an import can carry a source; a node row has none
  ];
}

// Insert many rows in one transaction with a single reused prepared statement (fast); caller persists.
function insertBatch(rows) {
  const valid = rows.filter(r => r && typeof r.txpowid === "string" && r.txpowid);
  if (!valid.length) return 0;
  const stmt = db.prepare(INSERT_SQL);
  db.run("BEGIN");
  try {
    for (const r of valid) { stmt.run(rowParams(r)); }
    db.run("COMMIT");
  } catch (e) { try { db.run("ROLLBACK"); } catch (e2) {} throw e; }
  finally { stmt.free(); }
  return valid.length;
}

function trimIfNeeded() {
  const n = countSync();
  if (n <= MAX_ROWS) return;
  // delete rows beyond the cap: imported ones first (a file can claim any block), then the lowest blocks
  db.run(`DELETE FROM tx WHERE txpowid IN (
    SELECT txpowid FROM tx ORDER BY imported DESC, block ASC, time ASC LIMIT ?
  )`, [n - MAX_ROWS]);
}

function countSync() {
  const stmt = db.prepare(`SELECT COUNT(*) AS c FROM tx`);
  stmt.step(); const c = stmt.getAsObject().c; stmt.free();
  return c || 0;
}

// Map a DB row back to the shape the renderer already consumes (histGet / renderHistoryList).
function toRow(d) {
  return {
    txpowid: d.txpowid, block: d.block, time: d.time,
    istransaction: !!d.istransaction, isblock: !!d.isblock, size: d.size,
    burn: d.burn,
    direction: d.direction, kind: d.kind,
    tokenid: d.primary_tokenid, tokenName: d.primary_tokenname, amount: d.primary_amount,
    counterparty: d.counterparty,
    inCount: d.in_count, outCount: d.out_count,
    difference: pJson(d.difference_json) || {},
    inputs: pJson(d.inputs_json) || [],
    outputs: pJson(d.outputs_json) || [],
    state: pJson(d.state_json) || [],
    imported: !!d.imported,
    source: d.source === "explorer" ? "explorer" : ""
  };
}

function selectRows(where, params, limit, offset) {
  let sql = `SELECT * FROM tx`;
  if (where) sql += ` WHERE ${where}`;
  sql += ` ORDER BY block DESC, time DESC`;
  const lim = parseInt(limit, 10);
  if (Number.isFinite(lim) && lim > 0) sql += ` LIMIT ${lim}`;   // >0 only; 0/NaN ⇒ no limit (not empty result)
  if (offset) sql += ` OFFSET ${parseInt(offset, 10) || 0}`;
  const stmt = db.prepare(sql);
  if (params && params.length) stmt.bind(params);
  const out = [];
  while (stmt.step()) out.push(toRow(stmt.getAsObject()));
  stmt.free();
  return out;
}

// ---- public API (all async; await ready) ----

/** Upsert normalized rows. Returns the total stored row count. */
async function merge(rows) {
  await ensureReady();
  if (!Array.isArray(rows) || !rows.length) return countSync();
  insertBatch(rows);
  trimIfNeeded();
  shim.persist();
  return countSync();
}

/**
 * Add rows read from an export file (0.18.90). Never replaces a stored row and never trims one: if the rows the
 * store does not have would take it past the cap, nothing is written and the numbers are returned. One
 * transaction, one save. Each added row is marked imported, so a later node sync replaces it with the node's own.
 */
async function importRows(rows) {
  await ensureReady();
  const seen = new Set(), has = db.prepare(`SELECT 1 FROM tx WHERE txpowid = ?`);
  const fresh = (Array.isArray(rows) ? rows : []).filter(r => {
    if (!r || typeof r.txpowid !== "string" || !/^0x[0-9A-F]{64}$/.test(r.txpowid) || seen.has(r.txpowid)) return false;
    seen.add(r.txpowid);
    has.bind([r.txpowid]); const stored = has.step(); has.reset();
    return !stored;
  });
  has.free();
  const existing = countSync();
  if (existing + fresh.length > MAX_ROWS) return { added: 0, refused: true, existing, fresh: fresh.length, cap: MAX_ROWS };
  if (fresh.length) { insertBatch(fresh.map(r => Object.assign({}, r, { imported: true, raw: null, source: r.source === "explorer" ? "explorer" : null }))); shim.persist(); }
  return { added: fresh.length, refused: false, existing, fresh: fresh.length, cap: MAX_ROWS };
}

/** All rows, newest chain-height first. Optional limit (default: everything — the History tab renders these). */
async function all(limit) {
  await ensureReady();
  return selectRows(null, null, limit != null ? limit : null, 0);
}

/**
 * Filtered, paged query (Stage 2). filters:
 *   { search, token, direction, from, to, limit, offset }
 * search → LIKE across counterparty / token name / txpowid / amount; token → primary_tokenid equality;
 * direction → one of in|out|self|split|consolidation (matched against direction OR kind);
 * from/to → time range (ms). All values are BOUND, never interpolated.
 */
async function query(filters) {
  await ensureReady();
  filters = filters || {};
  const clauses = [], params = [];
  if (filters.search) {
    const like = "%" + String(filters.search).trim() + "%";
    clauses.push(`(counterparty LIKE ? OR primary_tokenname LIKE ? OR txpowid LIKE ? OR primary_amount LIKE ?)`);   // address, token, id, amount: the phone's four
    params.push(like, like, like, like);
  }
  if (filters.token) { clauses.push(`primary_tokenid = ?`); params.push(String(filters.token)); }
  if (filters.direction) { clauses.push(`(direction = ? OR kind = ?)`); params.push(String(filters.direction), String(filters.direction)); }
  if (filters.from != null) { clauses.push(`time >= ?`); params.push(iOr(filters.from)); }
  if (filters.to != null) { clauses.push(`time <= ?`); params.push(iOr(filters.to)); }
  const where = clauses.length ? clauses.join(" AND ") : null;
  const limit = filters.limit != null ? filters.limit : 500;
  return selectRows(where, params, limit, filters.offset || 0);
}

/** Distinct tokens seen in history (for the filter dropdown): [{tokenid, name}]. */
async function tokens() {
  await ensureReady();
  const stmt = db.prepare(`SELECT primary_tokenid AS tokenid, primary_tokenname AS name, COUNT(*) AS c
                           FROM tx GROUP BY primary_tokenid ORDER BY c DESC`);
  const out = [];
  while (stmt.step()) { const o = stmt.getAsObject(); if (o.tokenid) out.push({ tokenid: o.tokenid, name: o.name }); }
  stmt.free();
  return out;
}

async function count() { await ensureReady(); return countSync(); }

async function stats() {
  await ensureReady();
  const stmt = db.prepare(`SELECT COUNT(*) AS c, MIN(block) AS minb, MAX(block) AS maxb,
                                  MIN(time) AS mint, MAX(time) AS maxt FROM tx`);
  stmt.step(); const o = stmt.getAsObject(); stmt.free();
  return { cap: MAX_ROWS, count: o.c || 0, minBlock: o.minb || null, maxBlock: o.maxb || null, minTime: o.mint || null, maxTime: o.maxt || null };
}

async function clear() {
  await ensureReady();
  db.run(`DELETE FROM tx`);
  shim.persist();
}

/** Synchronous whole-image save; called from app before-quit. No-op if never initialised. */
function flush() { if (shim) shim.flush(); }

module.exports = { merge, importRows, all, query, tokens, count, stats, clear, flush };
