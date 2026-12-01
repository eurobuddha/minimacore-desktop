/*
 * mail-store.js — persistent local store for minimaMail (messages / contacts / meta), mirroring the native
 * CommsDb. Messages are keyed by `hashref|randomid` (the native UNIQUE dedup). The node prunes coins, so this
 * local store is the source of truth for the inbox. Atomic tmp+rename writes, debounced.
 */
const { app } = require("electron");
const fs = require("fs");
const path = require("path");

const WRITE_DEBOUNCE_MS = 300;
const MAX_MESSAGES = 50000;
const REV = 2;   // 1 (no field) = the store up to 0.18.147; 2 = the same shape with more meta keys
const body = () => JSON.stringify({ version: 1, rev: REV, messages: mem.messages, contacts: mem.contacts, meta: mem.meta });

let mem = null;   // { messages:{ "hashref|randomid":msg }, contacts:{ publicId:{publicId,username} }, meta:{} }
let writeTimer = null;
// A save that fails is said (0.19.169; it was swallowed): once until the reason changes. main.js points it at the Logs view.
let logTo = (m) => { try { console.error(m); } catch (e) {} }, lastSaveError = "";
function setLog(fn) { if (typeof fn === "function") logTo = fn; }

function filePath() { return path.join(app.getPath("userData"), "mail.json"); }
function ensureLoaded() {
  if (mem) return;
  mem = { messages: {}, contacts: {}, meta: {} };
  let raw = null;
  try { raw = fs.readFileSync(filePath(), "utf8"); }
  catch (e) { return; }   // ENOENT → genuine first run; leave the empty store
  try {
    const j = JSON.parse(raw);
    if (j) { mem.messages = j.messages || {}; mem.contacts = j.contacts || {}; mem.meta = j.meta || {}; }
    // 0.18.148 and the merged Mail of 0.18.65 to 0.18.69 add keys to meta (theme, the publication opt-out) and nothing else. The file as the older
    // version left it is copied aside once, before this version writes anything: this store is the only complete inbox.
    if (j && j.rev !== REV) { try { fs.copyFileSync(filePath(), filePath() + ".before-0.18.148", fs.constants.COPYFILE_EXCL); } catch (e2) { /* already kept, or unreadable */ } }
  } catch (e) {
    // The file EXISTS but is unparseable. This store is the source of truth (the node prunes coins), so we must NOT
    // silently reset and let the next write clobber it. Preserve the bad file aside for recovery, then start fresh.
    try { fs.renameSync(filePath(), filePath() + ".corrupt-" + Date.now()); } catch (e2) { /* best effort */ }
  }
}
/** sync (0.20.32): the file's bytes, and then its new name, are forced to the disk before this returns (fsync), so a power loss
 *  right after a send cannot bring back what was written before it (main/mail.js postRow's claim). */
function writeNow(sync) {
  const dir = app.getPath("userData"); fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, "mail.json.tmp");
  if (!sync) fs.writeFileSync(tmp, body());
  else { const fd = fs.openSync(tmp, "w"); try { fs.writeFileSync(fd, body()); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  fs.renameSync(tmp, filePath());
  if (sync) try { const d = fs.openSync(dir, "r"); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch (e) { /* Windows cannot open a folder to sync it */ }
}
/** Write the store now, not after WRITE_DEBOUNCE_MS (0.20.20): main/mail.js calls it right before a send leaves, so the
 *  row that says so is on disk first. Throws when it cannot be written (the caller then sends nothing). */
function flush() {
  ensureLoaded();
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  writeNow(true);
  lastSaveError = "";
}
function persistSoon() {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      writeNow();
      lastSaveError = "";
    } catch (e) {   // retried next write
      const m = "[mail] mail.json could not be saved: " + ((e && e.message) || e);
      if (m !== lastSaveError) { lastSaveError = m; try { logTo(m); } catch (e2) {} }
    }
  }, WRITE_DEBOUNCE_MS);
}
const keyOf = (m) => m.hashref + "|" + m.randomid;

/** Upsert-if-new by (hashref,randomid). Returns true if it was a new message. */
function addMessage(m) {
  ensureLoaded();
  const k = keyOf(m);
  if (mem.messages[k]) return false;
  mem.messages[k] = m;
  const keys = Object.keys(mem.messages);
  if (keys.length > MAX_MESSAGES) {
    const arr = keys.map(x => mem.messages[x]).sort((a, b) => (a.date || 0) - (b.date || 0));
    for (let i = 0; i < arr.length - MAX_MESSAGES; i++) delete mem.messages[keyOf(arr[i])];
  }
  persistSoon();
  return true;
}
function all() { ensureLoaded(); return Object.values(mem.messages); }

/** All threads, one row each (latest message + unread count), newest first — archived and not. */
function allThreadRows() {
  ensureLoaded();
  const byRef = {};
  for (const m of Object.values(mem.messages)) {
    const t = byRef[m.hashref] || (byRef[m.hashref] = { hashref: m.hashref, last: null, unread: 0, count: 0 });
    t.count++;
    if (m.incoming && !m.read) t.unread++;
    if (!t.last || (m.date || 0) >= (t.last.date || 0)) t.last = m;
  }
  return Object.values(byRef).sort((a, b) => ((b.last && b.last.date) || 0) - ((a.last && a.last.date) || 0));
}
/** Inbox = non-archived threads. */
function threads() { const arch = archivedSet(); return allThreadRows().filter(t => !arch.has(t.hashref)); }
/** The Archived view = archived threads only. */
function archivedThreads() { const arch = archivedSet(); return allThreadRows().filter(t => arch.has(t.hashref)); }
function thread(hashref) { ensureLoaded(); return Object.values(mem.messages).filter(m => m.hashref === hashref).sort((a, b) => (a.date || 0) - (b.date || 0)); }
/** Delete every message in a thread (and drop its archived flag). */
function deleteThread(hashref) {
  ensureLoaded(); let ch = false;
  for (const k of Object.keys(mem.messages)) if (mem.messages[k].hashref === hashref) { delete mem.messages[k]; ch = true; }
  if (mem.meta["arch:" + hashref]) { delete mem.meta["arch:" + hashref]; ch = true; }
  if (ch) persistSoon();
}
// archive state lives in meta under `arch:<hashref>`
function archivedSet() { ensureLoaded(); const s = new Set(); for (const k in mem.meta) if (k.indexOf("arch:") === 0 && mem.meta[k]) s.add(k.slice(5)); return s; }
function setArchived(hashref, on) { ensureLoaded(); if (on) mem.meta["arch:" + hashref] = true; else delete mem.meta["arch:" + hashref]; persistSoon(); }
function getMessage(hashref, randomid) {
  ensureLoaded();
  return mem.messages[hashref + "|" + randomid];
}
/** Remove ONE message, and only an outgoing one that FAILED: it never reached the chain, so nothing is lost but the
 *  draft. A posting, sent or confirmed message, and anything received, is refused (0.20.11). */
function deleteFailed(hashref, randomid) {
  const m = getMessage(hashref, randomid);
  // never a payment row (0.20.12): its money DID move (main/mail.js pay), only the receipt mail failed, and it can be the
  // only local record of that spend
  if (!m || m.incoming || m.status !== "failed" || m.type === "payment") return false;
  ensureLoaded(); delete mem.messages[keyOf(m)];
  persistSoon();
  return true;
}
/** Patch one message in place, found by its thread + dedup id. The send lifecycle needs this: a message is
 *  written as `posting` BEFORE the coin is broadcast (so the Outbox shows it and a crash can't lose it), then
 *  promoted to `sent` or demoted to `failed` by the same call site. */
function setStatus(hashref, randomid, patch) {
  const m = getMessage(hashref, randomid);
  if (!m) return false;
  // `uncertain` (0.20.14): a failed send whose outcome is unknown, so it may have been posted. As the phone's CommsDb: any
  // status change clears it, and only a patch that says so sets it.
  // `waitsince` (0.20.17): the block a message began to wait for a coin to spend; the same rule.
  // (0.20.22) It stays until the message is known to be on the chain, sent or confirmed: a Retry's own refusal or wait says nothing
  // of the first attempt. The phone still clears it on any status change; it is to follow this.
  if (patch && (patch.status === "sent" || patch.status === "confirmed") && !patch.uncertain) delete m.uncertain;
  if (patch && "status" in patch && !patch.waitsince) delete m.waitsince;
  Object.assign(m, patch);
  persistSoon();
  return true;
}
function markThreadRead(hashref) { ensureLoaded(); let ch = false; for (const m of Object.values(mem.messages)) if (m.hashref === hashref && m.incoming && !m.read) { m.read = true; ch = true; } if (ch) persistSoon(); return ch; }
function unreadCount() { ensureLoaded(); return Object.values(mem.messages).filter(m => m.incoming && !m.read).length; }
function markConfirmed(block) { ensureLoaded(); let ch = false; for (const m of Object.values(mem.messages)) if (!m.incoming && m.status === "sent" && m.sentblock && block >= m.sentblock) { m.status = "confirmed"; ch = true; } if (ch) persistSoon(); }

// contacts
function contacts() { ensureLoaded(); return Object.values(mem.contacts); }
function addContact(publicId, username) { ensureLoaded(); mem.contacts[publicId] = { publicId, username: username || "" }; persistSoon(); }
/** Rename (or name) a contact, creating the row if this peer wasn't a saved contact yet. */
function renameContact(publicId, username) { ensureLoaded(); const c = mem.contacts[publicId] || { publicId }; c.username = username || ""; mem.contacts[publicId] = c; persistSoon(); }
function getContact(publicId) { ensureLoaded(); return mem.contacts[publicId] || null; }
function removeContact(publicId) { ensureLoaded(); delete mem.contacts[publicId]; persistSoon(); }

// meta k/v
function metaGet(k) { ensureLoaded(); return mem.meta[k]; }
function metaSet(k, v) { ensureLoaded(); mem.meta[k] = v; persistSoon(); }

function clear() { mem = { messages: {}, contacts: {}, meta: {} }; persistSoon(); }
/** A wallet restore: the old identity's mail is kept on disk under a dated name (main/restore.js moveAside), never
 *  deleted; then the store starts empty. Returns where it went ("" when there was nothing to keep). */
function setAside() {
  ensureLoaded();
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  let kept = "";
  if (Object.keys(mem.messages).length || Object.keys(mem.contacts).length || Object.keys(mem.meta).length) {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    fs.writeFileSync(filePath(), body());   // what is in memory now, not the last debounced write
    kept = require("./restore").moveAside(filePath());
  }
  clear();
  return kept;
}
function exportAll() { ensureLoaded(); return { messages: mem.messages, contacts: mem.contacts, meta: mem.meta }; }

module.exports = { setLog, flush, addMessage, all, threads, archivedThreads, thread, deleteThread, setArchived, archivedSet,
  getMessage, markThreadRead, unreadCount, markConfirmed, setStatus, deleteFailed,
  contacts, addContact, renameContact, getContact, removeContact, metaGet, metaSet, clear, setAside, exportAll };
