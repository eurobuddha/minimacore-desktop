/*
 * chat.js — KeetChat orchestration (main process). The node's keets sidecar is the
 * transport (pubkey-addressed E2E messages: direct when the peer is online, sealed
 * fleet-mailbox store-and-forward when not — keets/SERVICES.md). This module is the
 * ONE drainer of `keets action:inbox` on this node: it stores to chat-store (acks
 * only after the store write), then emits events for the renderer. Wire payloads
 * are maxima_chat_v1-compatible JSON (chatschema.js) so Parlons-native peers parse
 * them unchanged once parlons-node gains the keets transport.
 *
 * Both node kinds (0.18.17+): the Parlons kind launches the jar with
 * -Dparlons.node.keetschat=off (node-manager), so its KeetsChatBridge stands down
 * and this module is the one drainer there too. Keets chats come into KeetChat,
 * Parlons chats stay in Parlons.
 * Single-drainer exclusion: the embedded node NEVER runs with -mdsenable -
 * the fork's MDS keets poller would be a second acker. If MDS is ever added
 * to the desktop node params, this module must stand down first.
 */
const EventEmitter = require("events");
const crypto = require("crypto");
const config = require("./config");
const node = require("./node-manager");
const { rpcCall } = require("./rpc"), { oneCommand } = require("./cmdverb");
const store = require("./chat-store");
const { pinMinimaSend } = require("./sendpin");
const schema = require("./chatschema");
const chatfiles = require("./chatfiles");
const voice = require("./chatvoice");
const paylabel = require("../renderer/paylabel.js");
const os = require("os");
const fs = require("fs");
const path = require("path");
const { app } = require("electron");

const POLL_MS = 1500;   // loopback node command; the sidecar pushes, we must not lag it

/*
 * Companion fan-out — the desktop twin of the Android KEETS NOTIFY broadcast.
 * A companion chat app on this machine (e.g. Parlons Desktop) registers by
 * writing <node data folder>/keets-companions.json:
 *   [{ "url": "http://127.0.0.1:<port>/keets", "token": "<hex>" }]
 * Every drained message (real AND the read/payaddr controls, never payaddr-req)
 * is POSTed there pre-ack with the x-keets-token header. One-shot, best-effort:
 * a companion that is down misses the event; this app's KeetChat keeps the
 * durable copy. The file anchors in the NODE's data dir because both apps can
 * find that without any new configuration.
 */
// strict parse: startsWith("http://127.0.0.1") would admit 127.0.0.1.evil.com
function isLoopbackUrl(u) {
  try { const p = new URL(u); return p.protocol === "http:" && p.hostname === "127.0.0.1"; }
  catch (e) { return false; }
}
let companionsCache = { mtime: 0, list: [] };
let statusDataDir = null;   // the node's VERSIONED data dir from `status` - the
                            // same path a companion discovers via the RPC, so
                            // both sides anchor on one answer
async function refreshCompanionsDir() {
  if (statusDataDir) return;
  try { statusDataDir = (await nodeCmd("status")).data || null; } catch (e) { }
}
function companions() {
  try {
    if (!statusDataDir) return [];
    const f = path.join(statusDataDir, "keets-companions.json");
    const st = fs.statSync(f);
    if (st.mtimeMs !== companionsCache.mtime) {
      const list = JSON.parse(fs.readFileSync(f, "utf8"));
      companionsCache = { mtime: st.mtimeMs, list: Array.isArray(list) ? list.filter((c) => c && typeof c.url === "string" && isLoopbackUrl(c.url)) : [] };
    }
  } catch (e) {
    companionsCache = { mtime: 0, list: [] };
  }
  return companionsCache.list;
}

function fanout(msg, m) {
  const list = companions();
  if (!list.length) return;
  const body = JSON.stringify({ event: "KEETS", data: {
    id: m.id || msg.id, from: msg.from, ts: m.ts || parseInt(msg.ts) || Date.now(),
    payload: msg.payload, message: m.legacy ? msg.message : m.body,
    name: m.name, ref: m.ref, state: m.state || "", via: msg.via
  }});
  for (const c of list) {
    try {
      const u = new URL(c.url);
      const req = require("http").request({ host: u.hostname, port: u.port, path: u.pathname,
        method: "POST", timeout: 3000,
        headers: { "Content-Type": "application/json", "x-keets-token": c.token || "" } });
      req.on("error", () => {});
      req.on("timeout", () => req.destroy());
      req.end(body);
    } catch (e) { /* best-effort */ }
  }
}

const emitter = new EventEmitter();
let pollTimer = null;
const payAddrReplied = new Map();   // peer -> last auto-reply ms (10-min cooldown)
let generation = 0;
let polling = null;
let myinfo = null;      // { pubkey, drive } from `keets action:info`
let lastErr = "";

// swappable node-command runner (tests use _setRunner, same as mail.js)
let runner = (cmd) => {
  if (!node.keetsEnabled()) throw new Error("Keets is off.");
  return rpcCall(node.rpcPort(), config.rpcSecret(), cmd);
};
// 0.19.444 (review of 0.19.443): "delivered" and "read" receipts go out ONE at a time. Twenty messages drained from the mailbox
// sent twenty receipts at once, each dialling a sender who had gone offline for 15 s: both of the Parlons Node's two places for minutes.
let receiptQueue = Promise.resolve();
function receipt(cmd) {
  const mine = generation;
  receiptQueue = receiptQueue.then(() => { if (mine === generation) return nodeCmd(cmd); }).catch(() => {});
  return receiptQueue;
}
function _setRunner(fn) { runner = fn; }
async function nodeCmd(cmd) {
  const mine = generation;
  const r = await runner(oneCommand(cmd));   // ONE command each (main/rpc.js, 0.19.194)
  if (mine !== generation) throw new Error("Chat node changed");
  const j = typeof r === "string" ? JSON.parse(r) : r;
  if (!j || j.status !== true) throw new Error((j && j.error) || "keets command failed");
  return j.response;
}

function hexOf(s) { return "0x" + Buffer.from(s, "utf8").toString("hex"); }

// ---- files (0.19.2) ---------------------------------------------------------
// The phone's file transfer (ChatFiles / ChatFileDelivery over maxima-core's FileCrypto, KeetsFiles and
// FileDelivery), ported in main/chatfiles.js. One engine per running node; its state is under
// userData/chat-files/<id>/. Nothing is downloaded until the user asks, and nothing is ever opened.
let files = null;
function fileEngine() {
  if (!files) files = chatfiles.create({
    root: path.join(app.getPath("userData"), "chat-files"), nodeCmd,
    hasContact: (pk) => !!store.getContact(pk),
    myName: () => store.metaGet("myname") || "",
    addMessage: (m) => store.addMessage(m), setStatus: (id, patch) => store.setStatus(id, patch),
    onUpdate: () => emitter.emit("update")
  });
  return files;
}
function needPeer(pk) { const to = ("" + pk).trim().toLowerCase(); if (!/^0x[0-9a-f]{64}$/.test(to)) throw new Error("recipient must be a keets pubkey: 0x + 64 hex"); return to; }
function needId(id) { if (!/^[a-f0-9]{32}$/.test("" + id)) throw new Error("Invalid file transfer"); return "" + id; }
/** Encrypt, publish and offer a local file to a contact (the phone's "File (up to 100 MB)"). */
function fileSend(to, filePath) { return fileEngine().prepare(needPeer(to), filePath, { name: path.basename(filePath) }); }
/** What an offer says, and the state of its transfer if there is one. Reads nothing from the network. */
function fileOffer(peer, ref) { return fileEngine().offer(needPeer(peer), "" + ref); }
/** Run from the transfer sheet. One of ours is sent or resumed by its id; anything else is downloaded from its offer.
 *  An offer never downloaded before has no transfer on disk yet, and status() throws for it: that is the first
 *  download, not an error (0.19.2 failed every first download here with "Transfer not found"). */
function fileRun(peer, ref, id) {
  const e = fileEngine();
  let mine = false;
  if (id) { needId(id); try { mine = e.status(id).mine === true; } catch (x) { /* not on disk yet */ } }
  return mine ? e.resume(id) : e.download(needPeer(peer), "" + ref);
}
function _setFileEngine(e) { files = e; }   // tests
function filePause(id) { return fileEngine().pause(needId(id)); }
function fileStatus(id) { return fileEngine().status(needId(id)); }
function fileTransfers(peer) { return fileEngine().transfers(needPeer(peer)); }
function fileRemove(id) { return fileEngine().remove(needId(id)); }
function fileKeep(id, on) { return fileEngine().keep(needId(id), on === true); }
function fileShareAgain(id) { return fileEngine().shareAgain(needId(id)); }
/** Copy a verified file to the path the user chose in a save dialog. Never opened, never run. */
function fileSave(id, dest) { return fileEngine().save(needId(id), dest); }

// ---- identity -------------------------------------------------------------
async function init() {
  if (myinfo) return myinfo;
  myinfo = await nodeCmd("keets action:info");
  return myinfo;
}
function myIdentity() {
  return { pubkey: myinfo ? myinfo.pubkey : "", name: store.metaGet("myname") || "" };
}
function setName(n) { store.metaSet("myname", ("" + (n || "")).trim()); }
/** A restored chat backup replaced the keets keypair: ask the sidecar again on the next init(). */
function forgetIdentity() { myinfo = null; }

// ---- inbox drain ----------------------------------------------------------
async function pollOnce() {
  const mine = generation;
  if (polling === mine) return;
  polling = mine;
  try {
    if (!myinfo) await init();
    await refreshCompanionsDir();
    if (mine !== generation) return;
    const inbox = await nodeCmd("keets action:inbox");
    let fresh = 0, lastName = "", lastPreview = "";
    for (const msg of inbox) {
      if (mine !== generation) return;
      const m = schema.chatDecode(msg.message);
      // a peer's ref is at most a media url's length (0.19.233; the shared schema stays as mds/keetchat has it): a longer one is dropped
      if (typeof m.ref === "string" && m.ref.length > 600) m.ref = "";

      // control messages: consumed, never stored or notified
      if (m.state === "read") {
        // prefer the referenced message's own timestamp (peer clocks drift)
        let upto = m.ts || Date.now();
        if (m.ref) {
          const target = store.thread(msg.from).find(x => x.msgid === m.ref);
          if (target && target.ts) upto = target.ts;
        }
        store.markPeerRead(msg.from, upto);
        fanout(msg, m);
        await nodeCmd("keets action:ack id:" + msg.id);
        emitter.emit("update");
        continue;
      }
      if (m.state === "delivered") {
        // the peer stored our message (0.18.18+): single tick -> double tick
        // only OUR message to THIS peer can be marked delivered by this peer (0.19.233: any peer could tick any message)
        const target = m.ref ? store.message(m.ref) : null;
        if (target && !target.incoming && target.pubkey === msg.from) store.setStatus(m.ref, { status: "delivered" });
        await nodeCmd("keets action:ack id:" + msg.id);
        emitter.emit("update");
        continue;
      }
      if (m.state === "payaddr") {
        // contacts only: a control message must never create a contact, or any
        // stranger can plant a payee row with their address
        if (store.getContact(msg.from) && /^(0x|Mx)[0-9A-Za-z]+$/.test(m.addr)) {
          store.metaSet("payaddr:" + msg.from, m.addr);
          fanout(msg, m);
        }
        await nodeCmd("keets action:ack id:" + msg.id);
        emitter.emit("update");
        continue;
      }
      if (m.state === "payaddr-req") {
        await nodeCmd("keets action:ack id:" + msg.id);
        // contacts only: answering strangers links the chat identity to the wallet
        const last = payAddrReplied.get(msg.from) || 0;
        if (store.getContact(msg.from) && Date.now() - last > 10 * 60 * 1000) {
          payAddrReplied.set(msg.from, Date.now());
          try {
            const ga = await nodeCmd("getaddress");
            const payload = schema.chatEncodeTyped("", "", { state: "payaddr", addr: ga.miniaddress });
            await nodeCmd(sendCommand(msg.from, payload));
          } catch (e) { /* node busy — they can re-request */ }
        }
        continue;
      }

      if (m.state === "file-control") {
        // delivery receipts of a file transfer (FileDelivery): consumed, never stored or notified;
        // a malformed body from a contact is swallowed, so it cannot be re-delivered forever
        try { await fileEngine().inboundControl(msg.from, m.body); } catch (e) { /* not ours, or not valid */ }
        fanout(msg, m);
        await nodeCmd("keets action:ack id:" + msg.id);
        continue;
      }
      if (m.state === "file") {
        // an offer: the row is the file's name; an offer that does not parse is consumed. Nothing downloads.
        const offer = chatfiles.inboundOffer(m.ref);
        if (!offer) { await nodeCmd("keets action:ack id:" + msg.id); continue; }
        m.body = offer.name;
      }

      // unknown states: a future control type must never become a garbage
      // chat row (the keetchat 0.2.1 lesson) - ack + consume
      if (!m.legacy && !["", "image", "audio", "payment", "file"].includes(m.state)) {
        await nodeCmd("keets action:ack id:" + msg.id);
        continue;
      }

      const msgid = m.id || msg.id;
      const isNew = store.addMessage({
        msgid, pubkey: msg.from, incoming: true,
        body: m.body, name: m.name, ref: m.ref,
        state: m.state, amt: m.amt, tok: m.tok, tokname: m.tokname, txid: m.txid,   // tok: the token ID, the only thing a payment is named from (0.19.7)
        ts: m.ts || parseInt(msg.ts) || Date.now(),
        via: msg.via, read: false
      });
      if (isNew) {
        // contact auto-created, named by the sender's self-declared name (else full pubkey);
        // an auto-learned name FOLLOWS the sender until the user renames it by hand (0.18.18+)
        const c = store.getContact(msg.from);
        if (!c) store.addContact(msg.from, m.name || msg.from, undefined, true);
        else if (c.auto && m.name && c.name !== m.name) store.addContact(msg.from, m.name, undefined, true);
        // tell the sender we stored it: their single tick becomes a double tick
        const rcpt = JSON.stringify(Object.assign(JSON.parse(schema.chatEncodeTyped("", "", { state: "delivered" })), { ref: msgid }));
        receipt(sendCommand(msg.from, rcpt));
        fresh++;
        lastName = m.name || (store.getContact(msg.from) || {}).name || msg.from;
        lastPreview = m.state === "image" ? "📷 Photo"
                    : m.state === "audio" ? "🎤 Voice note"
                    : m.state === "payment" ? paylabel.preview({ incoming: true, amount: m.amt, tokenid: m.tok })   // a claim until this node finds it
                    : m.state === "file" ? "File: " + m.body
                    : m.body;
      }
      if (isNew) fanout(msg, m);
      // ack ONLY after the durable store write — this module owns the inbox
      await nodeCmd("keets action:ack id:" + msg.id);
    }
    lastErr = "";
    if (fresh > 0) {
      emitter.emit("update");
      emitter.emit("incoming", { count: fresh, name: lastName, preview: lastPreview });
    }
  } catch (e) {
    lastErr = e.message || "" + e;   // sidecar starting / node restarting — retry next tick
  } finally {
    if (polling === mine) polling = null;
  }
}

function startLoop() {
  if (pollTimer) return;
  pollTimer = setInterval(() => { pollOnce().catch(() => {}); }, POLL_MS);
  try { fileEngine().startLoop(); } catch (e) { /* no data folder yet: files start with the first use */ }
  pollOnce().catch(() => {});
}
function stopLoop() {
  generation++;
  mediaInFlight.clear();
  mediaForget();   // 0.19.444: what could not be fetched from the node that is going is asked for again from the next one
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (files) { try { files.close(); } catch (e) { /* transfers pause; their state is on disk */ } files = null; }
  myinfo = null;
  // a restarted node may run a different version = different data dir
  statusDataDir = null;
  companionsCache = { mtime: 0, list: [] };
}

// ---- sending --------------------------------------------------------------
/** A chat command is one request to the Parlons Node, which refuses a body over 65 536 bytes (maxima node AdminRpc.MAX_BODY),
 *  and a message travels as hex, two characters a byte: a text of about 32 000 bytes was answered "bad request" (0.20.19).
 *  The sidecar would carry four times that (keets wire.js MAX_PAYLOAD); the request is the limit. */
const MAX_COMMAND_BYTES = 65536;
const TOO_LONG = "This message is too long to send. Shorten it and try again.";
/** Every keets send is built here (0.20.27), so none can be longer than one node request: a voice note's, a file's or a payment's
 *  message too, not only a typed one (send). Throws before anything is kept or sent. */
function sendCommand(to, payload) {
  const cmd = "keets action:send to:" + to + " datahex:" + hexOf(payload);
  if (Buffer.byteLength(cmd) > MAX_COMMAND_BYTES) throw new Error(TOO_LONG);
  return cmd;
}
async function send(toPubkey, text) {
  const to = ("" + toPubkey).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(to)) throw new Error("recipient must be a keets pubkey: 0x + 64 hex");
  const payload = schema.chatEncode(store.metaGet("myname") || "", text);
  const cmd = sendCommand(to, payload);   // before it is kept: the screen gives the text back
  const msgid = JSON.parse(payload).id;
  // write-before-send so a crash can't lose the message (mail.js lifecycle rule)
  store.addMessage({ msgid, pubkey: to, incoming: false, body: "" + text, name: "", ref: "",
    ts: Date.now(), via: "", read: true, status: "sending" });
  emitter.emit("update");
  try {
    const r = await nodeCmd(cmd);
    store.setStatus(msgid, { via: r.delivered, status: r.delivered === "direct" ? "delivered" : "mailboxed" });
  } catch (e) {
    store.setStatus(msgid, { status: "failed", error: e.message });
    emitter.emit("update");
    throw e;
  }
  emitter.emit("update");
  return store.thread(to).find(m => m.msgid === msgid);
}

// ---- media ------------------------------------------------------------------
function mediaDir() {
  const d = path.join(app.getPath("userData"), "chatimg");
  fs.mkdirSync(d, { recursive: true });
  return d;
}
// 0.19.443 (owner, 24 Nov 2026: "Send failed: RPC timeout" in a thread whose photos could not be fetched). A photo whose
// host is offline takes the node 30 s to give up on, the thread screen asked for each of its photos again at every redraw,
// and the Parlons Node answers only TWO commands at a time: two fetches in flight held both, and every other command of
// the app (a chat send, the balance, a trading engine's read) waited behind them until its own time ran out.
// So: ONE fetch at the node at a time (the other place stays free), one request per photo however often it is asked
// for, and a photo that could not be fetched is not asked for again for a while (2 minutes, doubling to 30).
// 0.19.444 (review of 0.19.443): a photo already on this disk never waits in the queue; a sender whose drive just failed costs
// ONE 30 s wait, not one per photo of the thread (the others are refused when their turn comes); only a failure of the PEER
// is remembered (not a stopped node, a file too large, a full disk); a node restart forgets it all; and a click asks again at once.
const MEDIA_RETRY_MS = 2 * 60 * 1000, MEDIA_RETRY_MAX_MS = 30 * 60 * 1000, MEDIA_DRIVE_DOWN_MS = 2 * 60 * 1000;
const MEDIA_PEER_SIDE = /media unavailable|RPC timeout/;   // the sidecar found no peer in its 30 s, or the node's answer took longer than ours
const MEDIA_LATER = "This photo could not be fetched just now (its sender may be offline). It is tried again later.";
const mediaInFlight = new Map(), mediaFailed = new Map(), mediaDriveDown = new Map();
let mediaQueue = Promise.resolve();
const mediaNow = () => Date.now();
function mediaForget() { mediaFailed.clear(); mediaDriveDown.clear(); }
/** Where a keets:// photo or voice note is kept on disk, and its type. Throws "bad media ref". */
function mediaPlace(ref) {
  // An inbound ref is attacker-adjacent data: no whitespace (would inject
  // command params) and the extension comes from an ALLOWLIST match, never a
  // raw slice (a crafted "extension" with ../ walked out of mediaDir).
  // 0.19.194 (released 0.18.177): \S allowed ";", ":" and quotes, so a peer's ref could carry a second command into keets action:fetch.
  if (typeof ref !== "string" || !/^keets:\/\/[A-Za-z0-9._~\/-]{1,400}(\?[A-Za-z0-9._~=&%-]{0,200})?$/.test(ref)) throw new Error("bad media ref");
  const key = crypto.createHash("sha256").update(ref).digest("hex").slice(0, 40);
  const clean = ref.split("?")[0].toLowerCase();
  const m2 = clean.match(/\.(ogg|m4a|webm|wav|png|jpe?g)$/);
  const ext = m2 ? m2[0] : ".jpg";
  const mime = ext === ".png" ? "image/png"
             : ext === ".ogg" ? "audio/ogg"
             : ext === ".m4a" ? "audio/mp4"
             : ext === ".webm" ? "audio/webm"
             : ext === ".wav" ? "audio/wav"
             : "image/jpeg";
  const drive = (ref.match(/^keets:\/\/([^\/?]+)/) || [])[1] || "";
  return { f: path.join(mediaDir(), key + ext), mime, drive: drive.toLowerCase() };
}
/** The fetched file as a data url for the renderer. */
function mediaData(place) {
  const f = place.f;
  // 16MB mesh files exist; a >8MB base64 data: URL stalls main + the DOM.
  if (!fs.existsSync(f)) throw new Error("fetch failed");
  if (fs.statSync(f).size > 8 * 1024 * 1024) throw new Error("media too large to inline");
  if (fs.statSync(f).size === 0) { fs.unlinkSync(f); throw new Error("fetch failed"); }
  return "data:" + place.mime + ";base64," + fs.readFileSync(f).toString("base64");
}
/** Fetch a keets:// photo (disk-cached) and return it as a data url for the renderer. force: the user asked for it (a click). */
function fetchMedia(ref, force) {
  let place;
  try { place = mediaPlace(ref); if (fs.existsSync(place.f) && fs.statSync(place.f).size > 0) return Promise.resolve(mediaData(place)); }   // on disk: no node, no queue
  catch (e) { return Promise.reject(e); }
  if (mediaInFlight.has(ref)) return mediaInFlight.get(ref);
  const blocked = () => { const now = module.exports.mediaNow(), r = mediaFailed.get(ref), d = mediaDriveDown.get(place.drive); return (r && now < r.until) || (d && now < d); };
  if (!force && blocked()) return Promise.reject(new Error(MEDIA_LATER));
  // asked again when its turn comes: the photo before it may just have shown that this sender's drive cannot be reached
  const mine = generation;
  const run = mediaQueue.then(() => { if (mine !== generation) throw new Error("Chat node changed"); if (!force && blocked()) throw new Error(MEDIA_LATER); return fetchMediaNow(ref, place); });
  mediaQueue = run.then(() => {}, () => {});   // the next one starts when this one has ended, whatever its end
  const p = run.then((v) => { mediaFailed.delete(ref); mediaDriveDown.delete(place.drive); return v; }, (e) => {
    if (mine === generation && MEDIA_PEER_SIDE.test(String(e && e.message))) {
      const now = module.exports.mediaNow(), was = mediaFailed.get(ref), wait = Math.min(MEDIA_RETRY_MAX_MS, was ? was.wait * 2 : MEDIA_RETRY_MS);
      mediaFailed.set(ref, { until: now + wait, wait });
      if (mediaFailed.size > 2000) mediaFailed.delete(mediaFailed.keys().next().value);
      mediaDriveDown.set(place.drive, now + MEDIA_DRIVE_DOWN_MS);
      if (mediaDriveDown.size > 500) mediaDriveDown.delete(mediaDriveDown.keys().next().value);
    }
    throw e;
  }).finally(() => { if (mediaInFlight.get(ref) === p) mediaInFlight.delete(ref); });
  mediaInFlight.set(ref, p);
  return p;
}
async function fetchMediaNow(ref, place) {
  const f = place.f;
  if (!fs.existsSync(f)) {
    // the file path is quoted (0.19.196, as released 0.18.188): the data folder of the app holds a space on a Mac,
    // and the node's parser takes a "quoted" value whole and drops the quotes
    if (/["\u0000-\u001f;]/.test(f)) throw new Error("The app's data folder name holds a character a node command cannot carry.");
    await nodeCmd("keets action:fetch url:" + ref + ' file:"' + f + '"');
  }
  return mediaData(place);
}
/** Publish a local image file to our media drive and send it as a photo message. */
async function sendImageFile(to, filePath) {
  // 0.19.196 (released 0.18.188): said plainly, before anything is sent: a node command cannot carry ; or " (or a control character) in a path
  if (typeof filePath !== "string" || !filePath || /["\u0000-\u001f;]/.test(filePath)) throw new Error("This file's name or folder holds a ; or a \" , which a node command cannot carry. Rename the file or move it to another folder, then try again.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(to))) throw new Error("recipient must be a keets pubkey: 0x + 64 hex");
  const ext = path.extname(filePath).toLowerCase(), name = "/chat/img-" + Date.now() + (/^\.[a-z0-9]{1,5}$/.test(ext) ? ext : ".jpg");
  const pub = await nodeCmd("keets action:publish path:" + name + ' file:"' + filePath + '"');   // quoted: a path may hold spaces
  const payload = schema.chatEncodeTyped(store.metaGet("myname") || "", "", { state: "image", ref: pub.url });
  return sendTyped(to, payload, { state: "image", ref: pub.url, body: "" });
}

/**
 * Send a recorded voice note, as ChatThreadActivity.sendAudio: the bytes are published to our keets drive
 * (/chat/vn-<ms><ext>, handed over as a file) and a state:"audio" message carries the keets:// url with the
 * body "M:SS|waveformhex". bytes: the recording (at most 60 s; the size is bounded here as well).
 */
const VOICE_MAX_BYTES = 2 * 1024 * 1024;   // 60 s at the phone's 16 kbps is about 120 KB; a browser encoder may ignore the bitrate
async function sendVoice(to, bytes, mime, secs, waveHex) {
  to = needPeer(to);
  const data = Buffer.from(bytes || []);
  secs = voice.clampSecs(Number(secs) || 0);
  if (!voice.sendable(data.length, secs)) throw new Error("Too short — hold on a moment longer");
  if (data.length > VOICE_MAX_BYTES) throw new Error("Recording failed");
  if (!/^audio\/(mp4|webm|ogg)\b/i.test("" + mime)) throw new Error("Recording failed");
  const wave = voice.decode("" + (waveHex || "")) ? "" + waveHex : "";
  const now = Date.now(), ext = voice.extFor(mime);
  const tmp = path.join(chatfiles.spaceFreeDir(os.tmpdir()), "chat-vn-" + now + "-" + crypto.randomBytes(6).toString("hex") + ext);
  let pub;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    pub = await nodeCmd("keets action:publish path:" + voice.publishPath(mime, now) + " file:" + tmp);
  } finally { try { fs.unlinkSync(tmp); } catch (e) { /* already gone */ } }
  const body = voice.buildBody(secs, wave);
  const payload = schema.chatEncodeTyped(store.metaGet("myname") || "", body, { state: "audio", ref: pub.url });
  return sendTyped(to, payload, { state: "audio", ref: pub.url, body });
}

// ---- payments ---------------------------------------------------------------
function payAddrOf(pubkey) { return store.metaGet("payaddr:" + pubkey) || ""; }
async function requestPayAddr(to) {
  const payload = schema.chatEncodeTyped("", "", { state: "payaddr-req" });
  await nodeCmd(sendCommand(to, payload));
}
// The currencies a chat payment can carry. MxUSD is the Minima dollar-pegged token; the wire
// (tok/tokname) and every renderer already carried it, only the send path hard-coded Minima.
const PAY_TOKENS = {
  minima: { id: "0x00", name: "Minima" },
  mxusd: { id: "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90", name: "MxUSD" }
};
async function sendPayment(to, amount, token) {
  const tk = PAY_TOKENS[(token || "minima").toLowerCase()];
  if (!tk) throw new Error("Unknown currency");
  const addr = payAddrOf(to);
  if (!addr) { await requestPayAddr(to); throw new Error("No pay address yet — requested it over chat, try again shortly"); }
  // 0.19.238, as mail.pay: a plain amount above zero; the node checks the address before anything moves; a MINIMA payment is
  // pinned off beacon dust; no answer is "may have gone" (never a clean failure that invites a second payment); a payment that
  // went but whose chat message failed says so (receiptFailed), never "failed"
  if (!/^[0-9]+(\.[0-9]+)?$/.test("" + amount) || !/[1-9]/.test("" + amount)) throw new Error("Invalid amount");
  if (!/^(0x[0-9A-Fa-f]{2,128}|Mx[0-9A-Za-z]{20,200})$/.test(String(addr))) throw new Error("Invalid pay address.");
  let chk; try { chk = await nodeCmd("checkaddress address:" + addr); } catch (e) { chk = null; }
  if (!chk) throw new Error("The recipient's pay address could not be checked by the node, so nothing was sent.");
  const cmd = "send address:" + addr + " amount:" + amount + (tk.id === "0x00" ? "" : " tokenid:" + tk.id);
  let txp;
  try { txp = await runner(oneCommand(await pinMinimaSend((c, o) => runner(oneCommand(c), o), cmd, { minCoinage: 3 }))); }
  catch (e) { const amb = new Error("The node did not answer, so the payment may have gone. Check your balance and History before you send it again."); amb.ambiguous = true; throw amb; }
  const j = typeof txp === "string" ? (() => { try { return JSON.parse(txp); } catch (e) { return null; } })() : txp;
  if (!j || (j.status !== true && j.pending !== true)) throw new Error((j && j.error) || "payment failed");
  const txid = (j.response && j.response.txpowid) ? "" + j.response.txpowid : "";
  const fields = { state: "payment", amt: "" + amount, tok: tk.id, tokname: tk.name, txid, addr };
  const payload = schema.chatEncodeTyped(store.metaGet("myname") || "", "", fields);
  try { return await sendTyped(to, payload, { state: "payment", amt: "" + amount, tok: tk.id, tokname: tk.name, txid, body: "" }); }
  catch (e) { return { state: "payment", amt: "" + amount, tok: tk.id, tokname: tk.name, txid, receiptFailed: true }; }   // the payment is committed: never reported as failed
}

/** Shared write-before-send for typed messages. */
async function sendTyped(to, payload, fields) {
  const cmd = sendCommand(to, payload);   // before it is kept (0.20.27)
  const msgid = JSON.parse(payload).id;
  store.addMessage(Object.assign({ msgid, pubkey: to, incoming: false, name: "", ref: "",
    ts: Date.now(), via: "", read: true, status: "sending" }, fields));
  emitter.emit("update");
  try {
    const r = await nodeCmd(cmd);
    store.setStatus(msgid, { via: r.delivered, status: r.delivered === "direct" ? "delivered" : "mailboxed" });
  } catch (e) {
    store.setStatus(msgid, { status: "failed", error: e.message });
    emitter.emit("update");
    throw e;
  }
  emitter.emit("update");
  return store.thread(to).find(m => m.msgid === msgid);
}

// ---- renderer API ---------------------------------------------------------
function threads() {
  // one row per contact, merged with contact names; contacts with no messages still show
  const rows = store.threadRows();
  const byPk = {};
  for (const r of rows) byPk[r.pubkey] = r;
  const out = [];
  for (const c of store.contacts()) {
    const r = byPk[c.pubkey] || { pubkey: c.pubkey, last: null, unread: 0, count: 0 };
    r.name = c.name || c.pubkey;
    delete byPk[c.pubkey];
    out.push(r);
  }
  for (const r of Object.values(byPk)) { r.name = r.pubkey; out.push(r); }   // messages from non-contacts
  return out.sort((a, b) => ((b.last && b.last.ts) || 0) - ((a.last && a.last.ts) || 0));
}
function thread(pubkey) {
  store.markThreadRead(pubkey);
  const msgs = store.thread(pubkey);
  // read receipt to the peer (blue ticks their side), deduped on the newest incoming id
  const latestIn = [...msgs].reverse().find(m => m.incoming);
  if (latestIn && store.metaGet("receipt:" + pubkey) !== latestIn.msgid) {
    store.metaSet("receipt:" + pubkey, latestIn.msgid);
    const payload = JSON.stringify(Object.assign(JSON.parse(schema.chatEncodeTyped("", "", { state: "read" })), { ref: latestIn.msgid }));
    receipt(sendCommand(pubkey, payload));
  }
  return msgs;
}
function addContact(pubkey, name) {
  const pk = ("" + pubkey).trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(pk)) throw new Error("pubkey must be 0x + 64 hex");
  return store.addContact(pk, name);
}
function renameContact(pubkey, name) { return store.addContact(pubkey, name); }
function removeContact(pubkey) { store.removeContact(pubkey); store.deleteThread(pubkey); }
/** "Delete chat" on the phone (ChatDb.clearMessages): the conversation goes, the contact stays. */
function clearThread(pubkey) { store.deleteThread(pubkey); emitter.emit("update"); return true; }
/** "Delete (this device)": one message, here only. */
function deleteMessage(msgid) { const ok = store.deleteMessage("" + msgid); if (ok) emitter.emit("update"); return ok; }
/** Saved contacts, for "New chat": every contact, with or without a conversation. */
function contacts() { return store.contacts().map(c => ({ pubkey: c.pubkey, name: c.name || c.pubkey })).sort((a, b) => a.name.localeCompare(b.name)); }
function unreadCount() { return store.unreadCount(); }
function status() { return { running: !!pollTimer, pubkey: myinfo ? myinfo.pubkey : "", lastError: lastErr, unread: store.unreadCount() }; }

module.exports = { emitter, init, myIdentity, setName, startLoop, stopLoop, pollOnce, send,
  threads, thread, addContact, renameContact, removeContact, unreadCount, status, _setRunner, _setFileEngine,
  fetchMedia, mediaNow, mediaForget, sendImageFile, sendPayment, requestPayAddr, payAddrOf, forgetIdentity,
  sendVoice, clearThread, deleteMessage, contacts,
  fileSend, fileOffer, fileRun, filePause, fileStatus, fileTransfers, fileRemove, fileKeep, fileShareAgain, fileSave };
