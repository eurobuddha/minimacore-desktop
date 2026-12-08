/*
 * rpc.js — the HTTP client for the local node's RPC (main process only).
 *
 * minimaCore RPC accepts `GET /<url-encoded command>` and `POST /` with the command in the body, replying
 * `{"command":…, "status":bool, "response":…}` — the same JSON contract the Android apps' NodeApi consumes,
 * so command strings port 1:1. URL-encoding the WHOLE command (encodeURIComponent) round-trips quoted KISS
 * scripts safely (verified live: runscript with a quoted script → parseok true) and structurally avoids the
 * JSONObject.quote `\/`-escaping class of bug. Long commands (txnimport blobs) go over POST.
 *
 * Auth is HTTP Basic (user "minima" + the app-generated secret). The node's RPC binds 127.0.0.1 by default since
 * minima 1.1.2.3-euro8 (0.18.287; -rpcbind all would open it to every interface, which this app never passes); the
 * password is still not optional: anything running on this machine can reach a loopback port. The renderer NEVER sees this module — it calls through the IPC proxy in main.js.
 */
const http = require("http");

const GET_MAX = 6000;          // command length above which we switch to POST (URL-length safety)
// A POST body is sent only when it is pure ASCII (0.18.240, as Pandamonium Desktop 0.19.305, correcting 0.18.239): the shipped node
// reads Content-Length as CHARACTERS (CMDHandler: char[] from a UTF-8 reader), a fixed node reads it as BYTES; only for ASCII are the
// two the same. A command with any other character goes by the GET path (percent-encoded UTF-8, which both nodes URL-decode: "+",
// "%", "/" and spaces are encoded, so they come back exactly), up to GET_NONASCII_MAX characters of encoded path; longer, it is
// refused before sending.
const GET_NONASCII_MAX = 65536;
const ASCII = /^[\x00-\x7f]*$/;
const TOO_LONG = "This command holds characters outside plain ASCII and is too long for the node's command line (over 65,536 characters once encoded). Shorten it, or write those characters in plain ASCII. Nothing was sent.";
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 180_000;   // txnpost/send can mine — mirror the Android NodeApi's write timeout

const WRITE_PREFIXES = ["send", "txn", "tokencreate", "consolidate", "burn", "vault", "restore", "backup",
  "archive", "megammr", "mysql", "reset", "seedrandom", "quit", "newaddress", "newscript", "coinimport",
  "cointrack", "removescript", "sign", "multisig"];

const V = require("./cmdverb");
function timeoutFor(command) {   // the verb read as the node reads it, in every piece of a chain (main/cmdverb.js, 0.18.175)
  return V.parts(command).some(part => WRITE_PREFIXES.some(p => V.beginsAs(part, p))) ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS;
}

/** A command that never reached the node (0.18.322): refused here, refused at the connection (ECONNREFUSED) or by the node's
 *  password check. Every other failure (a timeout, a reset, a cut or unreadable reply) may have been run: a write's outcome is unknown. */
const notSent = (e) => { e.notSent = true; return e; };
function neverSent(e) { return !!(e && e.notSent === true); }

// A node being rebuilt or stopped by a command (main/node-manager.js holdRpc): from that command until its process has exited,
// nothing else is sent to it, from any caller (7 Dec 2026: the app's balance / coins / getaddress reopened the databases of a node
// that a megammrsync was saving and resetting, and its cascade broke for good). Only the holder's own commands pass (opts.throughHold:
// that hold's key, which only its owner has). 0.18.385 (review R5, R6): a hold is OWNED (a second holder's commands do not pass the first
// one's hold), and whatever was already sent when it began is waited for (drained) before the holder sends its own command.
const holds = new Map();      // RPC port -> the hold's key { why }
const inflight = new Map();   // RPC port -> the commands sent to that node and not yet answered
/**
 * Hold the node on `port`: every command but the holder's own (opts.throughHold === release.key) is refused, not sent, with `why`, until
 * release() runs. release.drained() resolves once every command already sent when the hold began has its answer (or its failure): each
 * is bounded by its own timeout, so the wait is too.
 */
function holdNode(port, why) {
  const key = { why: String(why || "The node is busy.") }, before = [...(inflight.get(port) || [])]; holds.set(port, key);
  const release = () => { if (holds.get(port) === key) holds.delete(port); };
  release.key = key;
  release.drained = () => Promise.all(before.map((p) => p.then(() => {}, () => {})));
  return release;
}
/** Why the node on `port` takes no commands now ("" = it does). */
function heldWhy(port) { const h = holds.get(port); return h ? h.why : ""; }

/** Run one node command. Resolves with the parsed JSON reply (status may be false — caller inspects). opts.throughHold: the holder's own command. */
function rpcCall(port, secret, command, timeoutMs = timeoutFor(command), opts) {
  const hold = holds.get(port);
  if (hold && hold !== (opts && opts.throughHold)) return Promise.reject(Object.assign(notSent(new Error(hold.why)), { held: true }));
  const sent = new Promise((resolve, reject) => {
    { const unsafe = V.refuse("", command); if (unsafe) { reject(notSent(new Error(unsafe))); return; } }   // 0.18.317: one command, under every caller (main/cmdverb.js refuse)
    const auth = "Basic " + Buffer.from("minima:" + secret).toString("base64");
    const ascii = ASCII.test(command), path = "/" + encodeURIComponent(command);
    const usePost = ascii && command.length > GET_MAX;
    if (!ascii && path.length > GET_NONASCII_MAX) { reject(notSent(new Error(TOO_LONG))); return; }   // no body whose length a node could misread (0.18.240)
    // The node's RPC handler reads a POST body ONLY via the Content-Length header (CMDHandler.java). Node's
    // http client would otherwise use chunked transfer-encoding — which the node ignores, reading an EMPTY body
    // and returning "[]" (zero commands run). So we MUST set Content-Length explicitly on POST, or every command
    // over GET_MAX (mail images, large txnimport/state blobs) silently no-ops.
    const headers = usePost
      // ... pure ASCII only (0.18.240): bytes and characters are the same, so the shipped node (characters) and a fixed one (bytes) agree
      ? { Authorization: auth, "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(command) }
      : { Authorization: auth };
    const options = {
      host: "127.0.0.1",
      port,
      method: usePost ? "POST" : "GET",
      path: usePost ? "/" : path,
      headers,
      timeout: timeoutMs,
      // Minima's lightweight Java RPC server emits response headers that Node's strict llhttp parser rejects
      // ("Invalid header value char"), so every call would fail to parse. Parse leniently, like curl. Safe:
      // localhost-only loopback to our own child process.
      insecureHTTPParser: true,
      // The node closes each connection, so a pooled keep-alive socket gives intermittent ECONNRESET on reuse
      // (seen under rapid calls e.g. the mail scan loop). A fresh socket per request avoids it.
      agent: false
    };
    const req = http.request(options, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", d => { body += d; });
      res.on("error", reject);
      res.on("end", () => {
        if (res.statusCode === 401) { reject(notSent(new Error("RPC authentication failed"))); return; }
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error("bad RPC reply (HTTP " + res.statusCode + ", " + body.length + " characters, not JSON)")); }   // never the body (0.18.211): a reply can carry a seed or a key
      });
    });
    req.on("timeout", () => { req.destroy(new Error("RPC timeout")); });
    req.on("error", (e) => { if (e && e.code === "ECONNREFUSED") notSent(e); reject(e); });
    if (usePost) req.write(command);
    req.end();
  });
  // in flight until answered or failed: a hold that begins meanwhile waits for it (holdNode drained)
  const list = inflight.get(port) || new Set(); list.add(sent); inflight.set(port, list);
  const done = () => { list.delete(sent); if (!list.size && inflight.get(port) === list) inflight.delete(port); };
  sent.then(done, done);
  return sent;
}

/**
 * oneCommand(text) (0.18.177): a command the APP builds is one command. The node splits a text on EVERY ";", even inside
 * quotes and JSON, so a ";" carried in by a pasted seed, a peer's media ref, a password or a coin's state on the chain
 * started a second command of the sender's choosing. Every builder outside the Terminal and the vendored engines (Mail,
 * miniMall, Chat, Vestr, Web Wallet) sends through this; it throws, and nothing is sent. The Terminal's own chains go
 * through mcd:cmd; the AtomiX and PandaPools engines chain txnbasics;txnpost of their own making.
 */
function oneCommand(command) {
  if (String(command).includes(";")) throw new Error("This command holds \";\", which would start a second command. Nothing was sent.");
  const esc = V.smuggled(command); if (esc) throw new Error(esc);   // an escaped one too (0.18.221): the node decodes \u003b in a JSON value
  for (const p of V.parts(command)) { const built = V.builtProblem(p); if (built) throw new Error(built); }   // and what a builder would paste (0.18.242: the Web Wallet's sendfrom)
  return command;
}

/** Does this text sign or change something (send, txn…, vault…): the commands that wait the long write timeout. */
function isWrite(command) { return timeoutFor(command) === WRITE_TIMEOUT_MS; }

module.exports = { rpcCall, holdNode, heldWhy, oneCommand, isWrite, neverSent, _timeoutFor: timeoutFor };
