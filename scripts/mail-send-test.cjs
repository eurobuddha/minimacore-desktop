/*
 * mail-send-test.cjs — main/mail.js sending, run for real against a stand-in node (0.20.14+): what a row says after a
 * send the node refused, one it never answered, and one that found no coin to spend. Electron's userData is a
 * throw-away folder (the real main/mail-store.js writes there); the Keychain and the node manager are stood in for.
 * Run: node --test scripts/mail-send-test.cjs
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path"), Module = require("module");

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mail-send-"));
const SECRETS = {};
const realLoad = Module._load;
Module._load = function (request, parent) {
  if (request === "electron") return { app: { getPath: () => DIR, getVersion: () => "test" } };
  const from = (parent && parent.filename) || "";
  if (/[\\/]main[\\/]mail\.js$/.test(from) && request === "./config") return { getSecret: (a) => SECRETS[a] || null, setSecret: (v, a) => { SECRETS[a] = v; }, deleteSecret: (a) => { delete SECRETS[a]; }, rpcSecret: () => "" };
  if (/[\\/]main[\\/]mail\.js$/.test(from) && request === "./node-manager") return { rpcPort: () => 0, log() {} };
  return realLoad.apply(this, arguments);
};
process.on("exit", () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) {} });

const mc = require("../main/mailcrypto");
const store = require("../main/mail-store");
const mail = require("../main/mail");

const ADDR_OLD = "0x" + "22".repeat(32);
/** A node: `send` answers as `node.send` says; the pin's coin read returns `node.coins`. */
const node = { tip: 5000, coins: [{ amount: "4.25", address: ADDR_OLD, coinid: "0x01" }], send: "ok", sends: [] };
const RUNNER = async (cmd) => {
  if (cmd === "block") return { status: true, response: { block: node.tip } };
  if (cmd === "getaddress") return { status: true, response: { miniaddress: "MxG0" + "A".repeat(56) } };
  if (cmd.startsWith("coins relevant:true")) { if (node.coins === "throw") throw new Error("RPC timeout"); return { status: true, response: node.coins }; }
  if (cmd.startsWith("checkaddress")) return { status: true, response: { simple: true } };
  if (cmd.startsWith("coins address:")) return { status: true, response: [] };
  if (cmd.startsWith("send ")) {
    node.sends.push(cmd);
    if (node.send === "timeout") throw new Error("RPC timeout");
    if (node.send === "refused-at-door") throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9005"), { code: "ECONNREFUSED" });
    if (node.send === "bad request") return { status: false, error: "bad request" };
    return { status: true, response: { txpowid: "0xAB" } };
  }
  return { status: true, response: {} };
};
mail._setRunner(RUNNER);

let PEER = "";
test.before(async () => {
  await mc.ready();
  const me = await mc.deriveIdentity("0x" + "11".repeat(32)), peer = await mc.deriveIdentity("0x" + "22".repeat(32));
  SECRETS["mail-identity"] = mc.serializeIdentity(me);
  PEER = peer.publicId;
  await mail.init();
});
const rowOf = (r) => store.getMessage(r.hashref, r.randomid);
/** Send, and return the stored row whatever the send threw (and what it threw). */
async function send(text) {
  const before = new Set(store.all().map(m => m.randomid));
  let err = null; try { await mail.sendMessage(PEER, { message: text, subject: "" }); } catch (e) { err = e; }
  const row = store.all().find(m => !before.has(m.randomid));
  return { row, err };
}

// ---------------------------------------------------------------- 0.20.14: a send the node never answered is "may have been sent"
test("a send the node never answered is failed AND uncertain; one it refused, or one that never reached it, is a plain failure", async () => {
  node.send = "timeout";
  let { row, err } = await send("no answer");
  assert.equal(err && err.message, "The node did not answer in time, so this message may have been sent. Check with the recipient before retrying.");
  assert.equal(row.status, "failed"); assert.equal(row.uncertain, true, "the node may have posted it");
  assert.ok(mail.outbox().some(m => m.randomid === row.randomid && m.uncertain === true), "the Outbox row carries it");
  node.send = "bad request";
  ({ row, err } = await send("refused"));
  assert.equal(err.message, "bad request"); assert.equal(row.status, "failed"); assert.equal(row.uncertain, undefined, "the node answered: a definite refusal");
  node.send = "refused-at-door";
  ({ row, err } = await send("never reached"));
  assert.match(err.message, /ECONNREFUSED/); assert.equal(row.status, "failed"); assert.equal(row.uncertain, undefined, "nothing reached the node");
});

test("Retry of an uncertain row: the mark stays through a refused, unanswered or coinless retry, and goes only once it is sent (0.20.22)", async () => {
  node.send = "timeout"; node.coins = [{ amount: "4.25", address: ADDR_OLD, coinid: "0x01" }];
  const { row } = await send("retry me");
  assert.equal(rowOf(row).uncertain, true);
  node.send = "bad request";
  await assert.rejects(mail.retrySend(row.hashref, row.randomid), /bad request/);
  assert.equal(rowOf(row).status, "failed"); assert.equal(rowOf(row).uncertain, true, "the retry's refusal says nothing of the first attempt");
  node.send = "timeout";
  await assert.rejects(mail.retrySend(row.hashref, row.randomid), /may have been sent/);
  assert.equal(rowOf(row).uncertain, true);
  // no coin: a row that was ever uncertain never waits; it goes as written, as before the wait existed
  const coins = node.coins; node.coins = []; node.send = "bad request"; node.sends.length = 0;
  await assert.rejects(mail.retrySend(row.hashref, row.randomid), /bad request/);
  assert.equal(node.sends.length, 1); assert.ok(!node.sends[0].includes("fromaddress:"));
  assert.equal(rowOf(row).status, "failed"); assert.equal(rowOf(row).waitsince, undefined); assert.equal(rowOf(row).uncertain, true);
  node.coins = coins; node.send = "ok"; node.sends.length = 0;
  await mail.retrySend(row.hashref, row.randomid);
  assert.equal(rowOf(row).status, "sent"); assert.equal(rowOf(row).uncertain, undefined, "a sent row is not uncertain");
  assert.equal(node.sends.length, 1);
  assert.ok(store.deleteFailed(row.hashref, row.randomid) === false, "a sent row is not deletable");
});

test("an uncertain row stays deletable, and the mark round-trips through a backup only when set, as the phone writes it", async () => {
  node.send = "timeout";
  const { row } = await send("delete me");
  const file = await mail.exportBackup("passphrase1");
  const plain = JSON.parse(require("../main/mailbackup").decrypt("passphrase1", file).toString("utf8"));
  const byId = Object.fromEntries(plain.messages.map(m => [m.randomid, m]));
  assert.equal(byId[row.randomid].uncertain, true);
  for (const m of plain.messages) assert.equal("uncertain" in m, store.getMessage(m.hashref, m.randomid).uncertain === true, "absent unless set (the phone reads absent as false)");
  await mail.importBackup("passphrase1", file);
  assert.equal(store.getMessage(row.hashref, row.randomid).uncertain, true, "restored");
  assert.equal(store.all().filter(m => m.uncertain).length, plain.messages.filter(m => m.uncertain).length);
  assert.equal(mail.discardFailed(row.hashref, row.randomid), true, "Delete stays available");
  assert.equal(store.getMessage(row.hashref, row.randomid), undefined);
});

// ---------------------------------------------------------------- 0.20.15: the display name is at most 64 characters
test("a display name is cut to 64 characters where it is set, restored and put on the wire, never inside a character", async () => {
  const long = "\u{1F600}".repeat(70);   // 140 UTF-16 units
  mail.setName(long);
  assert.equal(mail.myIdentity().name, "\u{1F600}".repeat(64), "set: 64 characters, no half of one");
  store.metaSet("myname", "n".repeat(300));   // a name saved before 0.20.15
  node.send = "ok"; node.sends.length = 0;
  await mail.sendMessage(PEER, { message: "hi", subject: "" });
  const peer = await mc.deriveIdentity("0x" + "22".repeat(32));
  const blob = /"99":"0x([0-9a-f]+)"/.exec(node.sends[0])[1], opened = await mc.open(peer, blob);
  assert.equal(JSON.parse(Buffer.from(opened.plaintext).toString("utf8")).fromname, "n".repeat(64), "on the wire");
  const file = await mail.exportBackup("passphrase1"), backup = require("../main/mailbackup");
  const root = JSON.parse(backup.decrypt("passphrase1", file).toString("utf8")); root.name = "r".repeat(500);
  await mail.importBackup("passphrase1", backup.encrypt("passphrase1", Buffer.from(JSON.stringify(root), "utf8")));
  assert.equal(mail.myIdentity().name, "r".repeat(64), "restored");
});

// ---------------------------------------------------------------- 0.20.17: no coin to spend yet → the message waits, then goes by itself
const COIN = [{ amount: "4.25", address: ADDR_OLD, coinid: "0x01" }];
const waiting = () => mail.outbox().filter(m => m.status === "posting" && m.waitsince);
test("a message that finds no coin to spend waits as posting, signs nothing, and is sent once by a later block", async () => {
  for (const m of waiting()) store.setStatus(m.hashref, m.randomid, { status: "failed" });
  node.send = "ok"; node.coins = []; node.sends.length = 0; node.tip = 6000;
  const { row, err } = await send("seconds after another");
  assert.equal(err, null, "not a failure");
  assert.equal(row.status, "posting"); assert.equal(row.waitsince, 6000, "waiting since this block");
  assert.deepEqual(node.sends, [], "nothing was sent: an unpinned send is what the node refused");
  await mail._sendWaiting(6001);
  assert.deepEqual(node.sends, [], "still no coin on the next block: still waiting");
  assert.equal(rowOf(row).waitsince, 6000, "the wait is counted from where it began");
  node.coins = COIN;
  await Promise.all([mail._sendWaiting(6002), mail._sendWaiting(6002), mail.retrySend(row.hashref, row.randomid).catch(e => e.message)]);
  assert.equal(node.sends.length, 1, "sent exactly once: one pass at a time, and Retry is refused for a row that is not failed");
  assert.ok(node.sends[0].includes(" fromaddress:" + ADDR_OLD), "pinned to the coin that came free");
  assert.equal(rowOf(row).status, "sent"); assert.equal(rowOf(row).sentblock, 6002); assert.equal(rowOf(row).waitsince, undefined);
  await mail._sendWaiting(6003);
  assert.equal(node.sends.length, 1, "and never again");
});

test("a waiting message gives up after WAIT_BLOCKS blocks, as a plain failure that Retry can send", async () => {
  node.send = "ok"; node.coins = []; node.sends.length = 0; node.tip = 7000;
  const { row } = await send("never a coin");
  assert.equal(rowOf(row).waitsince, 7000);
  await mail._sendWaiting(7000 + mail._limits.WAIT_BLOCKS - 1);
  assert.equal(rowOf(row).status, "posting", "still waiting one block before the limit");
  await mail._sendWaiting(7000 + mail._limits.WAIT_BLOCKS);
  assert.equal(rowOf(row).status, "failed"); assert.equal(rowOf(row).uncertain, undefined, "nothing was ever signed for it"); assert.equal(rowOf(row).waitsince, undefined);
  assert.deepEqual(node.sends, []);
  // Retry with still no coin: it waits again
  await mail.retrySend(row.hashref, row.randomid);
  assert.equal(rowOf(row).status, "posting"); assert.ok(rowOf(row).waitsince > 0);
  store.setStatus(row.hashref, row.randomid, { status: "failed" });
});

test("never sent again by itself: an uncertain row, a row Delete or Retry changed, a payment's receipt; a failed coin read is not 'no coin'", async () => {
  node.coins = COIN; node.send = "timeout"; node.tip = 8000;
  const { row: maybe } = await send("maybe sent");
  assert.equal(rowOf(maybe).uncertain, true);
  node.send = "ok"; node.sends.length = 0;
  await mail._sendWaiting(8001);
  assert.deepEqual(node.sends, [], "an uncertain row is never retried automatically");
  // a payment's receipt with no coin goes as it always did: unpinned, now
  node.coins = []; node.sends.length = 0;
  const peerKey = PEER;
  const r = await mail.sendMessage(peerKey, { type: "payment", message: "", amount: "1", tokenid: "0x00", tokenname: "Minima", txpowid: "0xAA" });
  assert.equal(r.status, "sent"); assert.equal(node.sends.length, 1); assert.ok(!node.sends[0].includes("fromaddress:"), "payments are not held back");
  // a coin read that throws is not "no coin": the message goes as written, as before
  node.coins = "throw"; node.sends.length = 0;
  const { row: unread } = await send("coin read failed");
  assert.equal(rowOf(unread).status, "sent"); assert.equal(node.sends.length, 1);
  // a waiting row that something else moved on is left alone
  node.coins = []; node.sends.length = 0;
  const { row: moved } = await send("moved on");
  store.setStatus(moved.hashref, moved.randomid, { status: "failed" });
  node.coins = COIN;
  await mail._sendWaiting(8002);
  assert.deepEqual(node.sends, [], "only rows still waiting are sent");
  const src = fs.readFileSync(path.join(__dirname, "..", "main", "mail.js"), "utf8");
  assert.ok(src.includes("if (tip !== lastScanTip) { lastScanTip = tip; sendWaiting(tip).catch(() => {}); await scan(); }"), "the block loop drives it: no timer of its own");
});

// ---------------------------------------------------------------- 0.20.18: Mail's Outbox refusals said in the app's language
test("Retry of a message no longer there and Delete of one that did not fail are said through MainSaid in zh, ru and uk", async () => {
  const I18N = require("../renderer/i18n.js"); for (const c of ["en", "zh", "ru", "uk"]) require("../renderer/i18n/" + c + ".js");
  const MS = require("../renderer/mainsaid.js");
  const said = [];
  try { await mail.retrySend("nope", "nope"); } catch (e) { said.push(e.message); }
  node.send = "ok"; node.coins = COIN;
  const { row } = await send("a sent one");
  try { mail.discardFailed(row.hashref, row.randomid); } catch (e) { said.push(e.message); }
  assert.deepEqual(said, ["That message is no longer in the Outbox.", "Only a message that failed to send can be deleted."]);
  try {
    for (const msg of said) {
      assert.ok(MS.read(msg), "listed: " + msg);
      for (const code of ["zh", "ru", "uk"]) { I18N.set(code); assert.notEqual(MS.say(msg), msg, code + ": " + msg); }
      I18N.set("en"); assert.equal(MS.say(msg), msg);
    }
  } finally { I18N.set("en"); }
  const ui = fs.readFileSync(path.join(__dirname, "..", "renderer", "mail.js"), "utf8");
  assert.ok(ui.includes('return typeof MainSaid !== "undefined" ? MainSaid.say(m) : m;'), "the panel's errText says them through MainSaid (toasts did already)");
});

// ---------------------------------------------------------------- 0.20.20: a quit while a waiting message's send is at the node
/** main/mail.js and main/mail-store.js loaded afresh over the same userData: a new run of the app. */
function freshRun(runner) {
  const keys = [require.resolve("../main/mail"), require.resolve("../main/mail-store")], saved = keys.map(k => require.cache[k]);
  for (const k of keys) delete require.cache[k];
  const run = { store: require("../main/mail-store"), mail: require("../main/mail") };
  keys.forEach((k, i) => { require.cache[k] = saved[i]; });
  run.mail._setRunner(runner);
  return run;
}
test("a waiting message whose send was at the node when the app stopped is never sent again: the next run makes it failed + uncertain", async () => {
  await new Promise(r => setTimeout(r, 400));   // the suite's own store has written what it holds
  const life = { tip: 9000, coins: [], sends: [], hang: false, release: null };
  const runner = async (cmd) => {
    if (cmd === "block") return { status: true, response: { block: life.tip } };
    if (cmd === "getaddress") return { status: true, response: { miniaddress: "MxG0" + "A".repeat(56) } };
    if (cmd.startsWith("coins relevant:true")) return { status: true, response: life.coins };
    if (cmd.startsWith("checkaddress")) return { status: true, response: { simple: true } };
    if (cmd === "balance") return { status: true, response: [{ tokenid: "0x00", confirmed: "4.25", unconfirmed: "0", sendable: "0" }] };
    if (cmd.startsWith("send ")) { life.sends.push(cmd); if (life.hang) return new Promise(r => { life.release = r; }); return { status: true, response: { txpowid: "0xAB" } }; }
    return { status: true, response: [] };
  };
  // the first run: no coin, so the message waits; then a coin, and the node takes the send but never answers
  const one = freshRun(runner);
  await one.mail.init();
  const local = await one.mail.sendMessage(PEER, { message: "sent once", subject: "" });
  assert.equal(one.store.getMessage(local.hashref, local.randomid).waitsince, 9000);
  life.coins = COIN; life.hang = true; life.tip = 9001;
  one.mail._sendWaiting(9001);
  while (!life.release) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 400));   // longer than the store's debounce: the app is quit now
  const disk = JSON.parse(fs.readFileSync(path.join(DIR, "mail.json"), "utf8")).messages[local.hashref + "|" + local.randomid];
  assert.equal(disk.status, "posting"); assert.equal(disk.waitsince, undefined, "on disk before the send left: no longer waiting");
  // the next run, within the 20 blocks
  life.hang = false; life.tip = 9002;
  const two = freshRun(runner);
  await two.mail.init();
  await two.mail._sendWaiting(9002);
  const row = two.store.getMessage(local.hashref, local.randomid);
  assert.equal(life.sends.length, 1, "sent once, never twice");
  assert.equal(row.status, "failed"); assert.equal(row.uncertain, true, "may have been sent: Retry or Delete is the owner's");
  life.release({ status: true, response: { txpowid: "0xAB" } });
});

// ---------------------------------------------------------------- 0.20.21: a coin read the node refused is not "no coin"
test("a coin read the node refused, or an address check with no answer, sends the message as written (as before), never waits", async () => {
  const base = { coins: node.coins };
  let mode = "";
  mail._setRunner(async (cmd) => {
    if (cmd === "block") return { status: true, response: { block: node.tip } };
    if (cmd.startsWith("coins relevant:true")) return mode === "refused" ? { status: false, error: "node busy" } : { status: true, response: COIN };
    if (cmd.startsWith("checkaddress")) { if (mode === "check") throw new Error("RPC timeout"); return { status: true, response: { simple: true } }; }
    if (cmd.startsWith("send ")) { node.sends.push(cmd); return { status: true, response: { txpowid: "0xAB" } }; }
    return { status: true, response: [] };
  });
  try {
    for (mode of ["refused", "check"]) {
      node.sends.length = 0;
      const { row, err } = await send("coin read: " + mode);
      assert.equal(err, null, mode); assert.equal(row.status, "sent", mode); assert.equal(row.waitsince, undefined, mode);
      assert.equal(node.sends.length, 1, mode); assert.ok(!node.sends[0].includes("fromaddress:"), mode + ": as written, unpinned");
    }
    const { pinSend } = require("../main/sendpin");
    const cmd = "send amount:0.000000001 address:0x434841494E4D41494C tokenid:0x00";
    assert.match((await pinSend(async () => ({ status: false, error: "busy" }), cmd, { minCoinage: 4 })).failed, /refused/);
    assert.equal((await pinSend(async (c) => (c.startsWith("coins ") ? { status: true, response: [] } : { status: true }), cmd, { minCoinage: 4 })).failed, undefined, "an empty list is no coin, not a failure");
  } finally { mail._setRunner(RUNNER); node.coins = base.coins; }
});

// ---------------------------------------------------------------- 0.20.23: a backup's messages are checked like received ones
test("restore: each message is bounded like a received one, a wrong thread key or a bad key drops it, posting becomes may-have-been-sent, waitsince is never taken", async () => {
  const backup = require("../main/mailbackup"), me = JSON.parse(SECRETS["mail-identity"]);
  const ME = me.publicId, tk = (a, b, s) => mail.threadKey(a, b, s);
  const row = (rid, extra) => Object.assign({ hashref: tk(ME, PEER, "Subj"), fromname: "Me", from: ME, to: PEER, subject: "Subj", message: "m", randomid: rid,
    incoming: false, read: true, date: 1700000000000, status: "sent", type: "text" }, extra);
  const file = { identity: { boxPk: me.boxPk, boxSk: me.boxSk, signPk: me.signPk, signSk: me.signSk }, name: "Me", contacts: [], messages: [
    row("ok"),
    row("posting", { status: "posting", waitsince: 9999 }),
    row("waiting-forged", { status: "posting", waitsince: 1 }),
    row("wrong-thread", { hashref: tk(ME, PEER, "Other") }),
    row("bad-key", { to: "0x1234" }),
    row("deep", { message: { a: [1, 2] }, fromname: ["x"], type: { t: 1 } }),
    row("long", { message: "x".repeat(10000000) }),
    row("", {}),
    row("odd-status", { status: "delivered!" }),
    "not an object", null
  ] };
  await mail.importBackup("passphrase1", backup.encrypt("passphrase1", Buffer.from(JSON.stringify(file), "utf8")));
  const got = Object.fromEntries(store.all().map(m => [m.randomid, m]));
  assert.deepEqual(Object.keys(got).sort(), ["deep", "long", "odd-status", "ok", "posting", "waiting-forged"], "the malformed rows are dropped");
  assert.equal(got.posting.status, "failed"); assert.equal(got.posting.uncertain, true, "a posting row's outcome is unknown");
  assert.equal(got.posting.waitsince, undefined); assert.equal(got["waiting-forged"].waitsince, undefined, "never taken from a file");
  assert.equal(typeof got.deep.message, "string"); assert.equal(typeof got.deep.fromname, "string"); assert.equal(typeof got.deep.type, "string");
  assert.ok(got.long.message.length < 10000000, "bounded like a received message");
  assert.equal(got["odd-status"].status, "");
  assert.equal(got.ok.status, "sent"); assert.equal(got.ok.subject, "Subj");
  await mail._sendWaiting(node.tip + 1);
  const ui = fs.readFileSync(path.join(__dirname, "..", "renderer", "mail.js"), "utf8");
  assert.ok(ui.includes("This replaces the identity, contacts and mail on this computer with the backup's. Messages newer than the backup will be removed."), "the restore question says it replaces, newer messages included");
});

// ---------------------------------------------------------------- 0.20.24: no MINIMA at all is said at once; a waiting message can be cancelled
test("a wallet with no MINIMA at all fails at once as before; MINIMA with no free coin waits; an unreadable balance waits", async () => {
  let bal = null;
  mail._setRunner(async (cmd) => (cmd === "balance" ? (bal === "throw" ? (() => { throw new Error("RPC timeout"); })() : { status: true, response: bal }) : RUNNER(cmd)));
  try {
    node.send = "ok"; node.coins = []; node.sends.length = 0; node.tip = 10000;
    for (const empty of [[{ tokenid: "0x00", confirmed: "0", unconfirmed: "0", sendable: "0" }], []]) {
      bal = empty;
      const { row, err } = await send("no minima");
      assert.match(err.message, /^Insufficient funds/, "the renderer's 'Not enough MINIMA' line, at once");
      assert.equal(row.status, "failed"); assert.equal(row.waitsince, undefined); assert.equal(row.uncertain, undefined);
    }
    for (bal of [[{ tokenid: "0x00", confirmed: "0", unconfirmed: "0.5" }], [{ tokenid: "0x00", confirmed: "3", unconfirmed: "0" }], "throw"]) {
      const { row, err } = await send("minima, no free coin");
      assert.equal(err, null); assert.equal(row.status, "posting"); assert.ok(row.waitsince > 0, JSON.stringify(bal));
      mail.cancelWaiting(row.hashref, row.randomid);
    }
    assert.deepEqual(node.sends, []);
  } finally { mail._setRunner(RUNNER); }
});

test("Cancel turns a waiting message into a plain failure, never sent; it cannot race a send already claimed", async () => {
  node.send = "ok"; node.coins = []; node.sends.length = 0; node.tip = 11000;
  const { row } = await send("cancel me");
  assert.equal(rowOf(row).waitsince, 11000);
  assert.equal(mail.cancelWaiting(row.hashref, row.randomid), true);
  assert.equal(rowOf(row).status, "failed"); assert.equal(rowOf(row).uncertain, undefined); assert.equal(rowOf(row).waitsince, undefined);
  assert.throws(() => mail.cancelWaiting(row.hashref, row.randomid), /Only a message waiting for a coin can be cancelled\./);
  // a cancel while the block loop is reading coins for it: the claim re-reads the row, and nothing is sent
  const { row: r2 } = await send("cancelled mid-read");
  let free = null;
  mail._setRunner(async (cmd) => (cmd.startsWith("coins relevant:true") ? new Promise(res => { free = () => res({ status: true, response: COIN }); }) : RUNNER(cmd)));
  try {
    const pass = mail._sendWaiting(11001);
    while (!free) await new Promise(r => setTimeout(r, 5));
    mail.cancelWaiting(r2.hashref, r2.randomid);
    free(); await pass;
  } finally { mail._setRunner(RUNNER); }
  assert.deepEqual(node.sends, [], "cancelled before its send left: never sent");
  assert.equal(rowOf(r2).status, "failed");
  const main = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), pre = fs.readFileSync(path.join(__dirname, "..", "main", "preload.js"), "utf8");
  assert.ok(main.includes('ipcMain.handle("mcd:mailCancelWait", (_e, hashref, randomid) => mail.cancelWaiting(hashref, randomid));'));
  assert.ok(pre.includes('mailCancelWait: (hashref, randomid) => ipcRenderer.invoke("mcd:mailCancelWait", hashref, randomid),'));
});

// ---------------------------------------------------------------- 0.20.26: deleting a thread while one of its messages is being sent
test("a thread is not deleted while one of its messages is at the node; a waiting message deleted with its thread is never sent", async () => {
  node.send = "ok"; node.coins = COIN; node.sends.length = 0; node.tip = 12000;
  let answer = null;
  mail._setRunner(async (cmd) => (cmd.startsWith("send ") ? (node.sends.push(cmd), new Promise(r => { answer = r; })) : RUNNER(cmd)));
  let sending;
  try {
    sending = mail.sendMessage(PEER, { message: "at the node", subject: "thread race" });
    while (!answer) await new Promise(r => setTimeout(r, 5));
    const h = mail.threadKey(JSON.parse(SECRETS["mail-identity"]).publicId, PEER, "thread race");
    assert.throws(() => mail.deleteThread(h), /^Error: A message in this conversation is being sent now\. Delete it once the node has answered\.$/);
    assert.ok(store.thread(h).length === 1, "kept");
    answer({ status: true, response: { txpowid: "0xAB" } }); await sending;
    assert.equal(mail.deleteThread(h), true, "once answered, it can go");
  } finally { mail._setRunner(RUNNER); }
  // a waiting message: its thread deleted between the block loop's read and the send
  node.coins = []; node.sends.length = 0;
  const { row } = await send("waiting, then deleted");
  let free = null;
  mail._setRunner(async (cmd) => (cmd.startsWith("coins relevant:true") ? new Promise(res => { free = () => res({ status: true, response: COIN }); }) : RUNNER(cmd)));
  try {
    const pass = mail._sendWaiting(12001);
    while (!free) await new Promise(r => setTimeout(r, 5));
    mail.deleteThread(row.hashref);
    free(); await pass;
  } finally { mail._setRunner(RUNNER); }
  assert.deepEqual(node.sends, [], "never sent with no local copy");
});

// ---------------------------------------------------------------- 0.20.28: a long display name saved earlier is cut when it is loaded
test("a display name over 64 characters already in the store is cut to 64 when the next run loads it", async () => {
  store.metaSet("myname", "\u{1F600}".repeat(100)); store.flush();
  const run = freshRun(RUNNER);
  await run.mail.init();
  assert.equal(run.mail.myIdentity().name, "\u{1F600}".repeat(64));
  assert.equal(run.store.metaGet("myname"), "\u{1F600}".repeat(64), "the stored one too");
  run.store.flush();
});

// ---------------------------------------------------------------- 0.20.29: a backup with no subjects restores every message, and says how many
test("restore: a desktop backup with no subject field keeps its subject threads; a phone's null subject too; the count of restored and left-out messages comes back", async () => {
  const backup = require("../main/mailbackup"), me = JSON.parse(SECRETS["mail-identity"]), ME = me.publicId;
  const ident = { boxPk: me.boxPk, boxSk: me.boxSk, signPk: me.signPk, signSk: me.signSk };
  const restore = async (messages) => mail.importBackup("passphrase1", backup.encrypt("passphrase1", Buffer.from(JSON.stringify({ identity: ident, name: "Me", contacts: [], messages }), "utf8")));
  const row = (rid, subject, extra) => Object.assign({ hashref: mail.threadKey(ME, PEER, subject), fromname: "Me", from: ME, to: PEER, subject, message: "m-" + rid, randomid: rid,
    incoming: false, read: true, date: 1700000000000, status: "sent", type: "text" }, extra);
  const noSubject = (r) => { const o = Object.assign({}, r); delete o.subject; return o; };
  // the review's case: a backup as every desktop build before the subject was written made it
  let out = await restore([noSubject(row("plain", "")), noSubject(row("named-1", "Invoice 7")), noSubject(row("named-2", "Invoice 7"))]);
  assert.deepEqual([out.restored, out.skipped], [3, 0]);
  const got = Object.fromEntries(store.all().map(m => [m.randomid, m]));
  assert.equal(got["named-1"].hashref, mail.threadKey(ME, PEER, "Invoice 7"), "its own thread key kept"); assert.equal(got["named-1"].subject, "");
  assert.equal(store.thread(got["named-1"].hashref).length, 2, "the subject thread is whole");
  // a phone backup: subject written, and JSON null on an older row
  out = await restore([row("phone-1", "Rent"), Object.assign(row("phone-2", "Rent"), { subject: null })]);
  assert.deepEqual([out.restored, out.skipped], [2, 0]);
  // mixed: what cannot be read is left out and counted; a row with a subject still has to match it; a key that is not hex is unreadable
  out = await restore([row("good", "A"), noSubject(row("old", "B")), Object.assign(row("lies", "A"), { subject: "B" }), Object.assign(noSubject(row("bad-key", "")), { hashref: "not-hex" }),
    Object.assign(noSubject(row("upper", "")), { hashref: mail.threadKey(ME, PEER, "").toUpperCase() }), "junk", null]);
  assert.deepEqual([out.restored, out.skipped], [2, 5]);
  assert.deepEqual(store.all().map(m => m.randomid).sort(), ["good", "old"]);
  const ui = fs.readFileSync(path.join(__dirname, "..", "renderer", "mail.js"), "utf8");
  assert.ok(/Left out as unreadable: /.test(ui) && /Messages restored: /.test(ui), "the screen says both numbers");
});

test("restore: every message is read and counted before the mail on this computer is replaced", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "main", "mail.js"), "utf8"), i = src.indexOf("async function importBackup(");
  const body = src.slice(i, src.indexOf("\n}\n", i));
  const read = body.indexOf("for (const m of list) { const row = importRow(m); if (row) rows.push(row); }");
  assert.ok(read > 0 && read < body.indexOf("store.clear();"), "checked before the store is cleared");
  assert.ok(body.indexOf("for (const m of list)") < body.indexOf("identityGen++"), "and before anything else changes");
});

// ---------------------------------------------------------------- 0.20.30: one attempt owns a row; Cancel, Retry and the block loop cannot both send it
/** A node whose coin reads and sends wait until the test answers them, one by one. */
function heldNode() {
  const h = { reads: [], sends: [] };
  h.runner = async (cmd) => {
    if (cmd.startsWith("coins relevant:true")) return new Promise(res => h.reads.push(res));
    if (cmd.startsWith("send ")) { node.sends.push(cmd); return new Promise(res => h.sends.push(res)); }
    return RUNNER(cmd);
  };
  h.until = async (f) => { const end = Date.now() + 3000; while (!f()) { if (Date.now() > end) throw new Error("the node never saw what this step waits for"); await new Promise(r => setTimeout(r, 2)); } };
  return h;
}
test("Cancel then Retry while the block loop reads coins for the same message: sent once, and the thread stays guarded while it is at the node", async () => {
  node.send = "ok"; node.coins = []; node.sends.length = 0; node.tip = 13000;
  const { row } = await send("the review's interleaving");
  const h = heldNode(); mail._setRunner(h.runner);
  try {
    const pass = mail._sendWaiting(13001);
    await h.until(() => h.reads.length === 1);              // the loop is reading coins for it
    mail.cancelWaiting(row.hashref, row.randomid);           // the owner cancels ...
    const retry = mail.retrySend(row.hashref, row.randomid); // ... and retries
    await h.until(() => h.reads.length === 2);
    h.reads[1]({ status: true, response: COIN });            // the Retry finds a coin and sends
    await h.until(() => h.sends.length === 1);
    h.reads[0]({ status: true, response: COIN });            // then the loop's read answers too
    await pass;
    assert.equal(node.sends.length, 1, "the loop no longer owns it: no second send");
    assert.throws(() => mail.deleteThread(row.hashref), /being sent now/, "the loop's attempt did not take the Retry's send out of the guard");
    h.sends[0]({ status: true, response: { txpowid: "0xAB" } }); await retry;
    assert.equal(rowOf(row).status, "sent"); assert.equal(node.sends.length, 1);
  } finally { mail._setRunner(RUNNER); }
});

test("Cancel, Retry (no coin: it waits), Cancel again, all while the loop reads coins: nothing is sent and the row stays cancelled", async () => {
  node.coins = []; node.sends.length = 0; node.tip = 14000;
  const { row } = await send("cancel twice");
  const h = heldNode(); mail._setRunner(h.runner);
  try {
    const pass = mail._sendWaiting(14001);
    await h.until(() => h.reads.length === 1);
    mail.cancelWaiting(row.hashref, row.randomid);
    const retry = mail.retrySend(row.hashref, row.randomid);
    await h.until(() => h.reads.length === 2);
    h.reads[1]({ status: true, response: [] }); await retry;   // no coin: the Retry waits
    assert.equal(rowOf(row).status, "posting"); assert.ok(rowOf(row).waitsince > 0);
    mail.cancelWaiting(row.hashref, row.randomid);
    h.reads[0]({ status: true, response: COIN }); await pass;  // the loop's stale read now finds a coin
    assert.deepEqual(node.sends, [], "nothing sent");
    assert.equal(rowOf(row).status, "failed"); assert.equal(rowOf(row).waitsince, undefined, "a stale attempt does not make it wait again");
  } finally { mail._setRunner(RUNNER); }
});

test("the loop sending one message while Retry sends another: each goes once, and each keeps its own thread guarded", async () => {
  node.coins = []; node.sends.length = 0; node.tip = 15000;
  const { row: x } = await send("waiting X");
  node.send = "bad request"; node.coins = COIN;
  const { row: y } = await send("refused Y");
  assert.equal(rowOf(y).status, "failed");
  node.send = "ok"; node.sends.length = 0;
  const h = heldNode(); mail._setRunner(h.runner);
  try {
    const pass = mail._sendWaiting(15001);
    await h.until(() => h.reads.length === 1);
    const retry = mail.retrySend(y.hashref, y.randomid);
    await h.until(() => h.reads.length === 2);
    h.reads[0]({ status: true, response: COIN });             // X (the loop) sends first
    await h.until(() => h.sends.length === 1);
    h.reads[1]({ status: true, response: COIN });             // then Y (the Retry)
    await h.until(() => h.sends.length === 2);
    h.sends[1]({ status: true, response: { txpowid: "0xAB" } }); await retry;   // Y answered first
    assert.equal(rowOf(y).status, "sent");
    assert.throws(() => mail.deleteThread(x.hashref), /being sent now/, "Y's end does not take X out of the guard");
    h.sends[0]({ status: true, response: { txpowid: "0xAB" } }); await pass;
    assert.equal(node.sends.length, 2, "one each");
    assert.equal(rowOf(x).status, "sent"); assert.equal(rowOf(y).status, "sent");
  } finally { mail._setRunner(RUNNER); }
});

// ---------------------------------------------------------------- 0.20.31: a payment's receipt left posting by the last run
test("a payment row the last run left posting: only its receipt is in doubt, and Retry re-sends only the receipt", async () => {
  const me = JSON.parse(SECRETS["mail-identity"]).publicId, h = mail.threadKey(me, PEER, "");
  store.addMessage({ hashref: h, fromname: "Me", frompublickey: me, topublickey: PEER, subject: "", message: "for the stall", randomid: "pay-receipt-1",
    incoming: false, read: true, date: Date.now(), status: "posting", sentblock: 16000, type: "payment", amount: "1", tokenid: "0x00", tokenname: "Minima", txpowid: "0xAA", payaddr: "" });
  store.flush();
  const run = freshRun(RUNNER);
  await run.mail.init();
  const r = run.store.getMessage(h, "pay-receipt-1");
  assert.equal(r.status, "failed"); assert.equal(r.uncertain, true);
  node.send = "ok"; node.coins = COIN; node.sends.length = 0;
  await run.mail.retrySend(h, "pay-receipt-1");
  assert.equal(node.sends.length, 1); assert.ok(node.sends[0].includes("address:" + mail.CHAINMAIL + " "), "the receipt coin, to the mail address");
  assert.ok(!/ amount:1 /.test(node.sends[0]), "never the payment again");
  run.store.flush();
});

// ---------------------------------------------------------------- the coin guard's refusal is a definite failure (review of 0.20.25)
test("a send the coin guard (main/reserve.js) refuses is a plain failure, never 'may have been sent'", async () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "main", "reserve.js"), "utf8");
  // the guard answers a refusal as a reply, status:false, in front of the node: it never throws one
  assert.ok(src.includes('const refusal = (verb, why) => ({ command: verb, status: false, pending: false, error: why, reserved: true });'));
  assert.ok(/if \(v\.refuse\) \{[^\n]*return refusal\("send", v\.refuse\); \}/.test(src), "a send it will not let through is answered with that reply");
  const why = "Not sent: the address this send takes its coins from holds coin 0x01, held for an AtomiX swap. Nothing was signed.";
  mail._setRunner(async (cmd) => (cmd.startsWith("send ") ? (node.sends.push(cmd), { command: "send", status: false, pending: false, error: why, reserved: true }) : RUNNER(cmd)));
  try {
    node.coins = COIN; node.sends.length = 0;
    const { row, err } = await send("held coin");
    assert.equal(err && err.message, why, "the guard's own words");
    assert.equal(row.status, "failed"); assert.equal(row.uncertain, undefined, "a definite refusal: today's wording, Delete says it never reached the chain");
  } finally { mail._setRunner(RUNNER); }
});

// ---------------------------------------------------------------- 0.20.32: flush reaches the disk itself, not only the OS
test("flush forces the file to the disk before the rename, and the rename after it (fsync), so a power loss cannot bring back waitsince", (t) => {
  const seen = [], fds = new Map();
  const open0 = fs.openSync, sync0 = fs.fsyncSync, rename0 = fs.renameSync;
  t.mock.method(fs, "openSync", (p, ...a) => { const fd = open0.call(fs, p, ...a); fds.set(fd, String(p)); return fd; });
  t.mock.method(fs, "fsyncSync", (fd) => { seen.push("fsync " + path.basename(fds.get(fd) || "?")); return sync0.call(fs, fd); });
  t.mock.method(fs, "renameSync", (a, b) => { seen.push("rename " + path.basename(String(a))); return rename0.call(fs, a, b); });
  store.metaSet("flush-probe", Date.now());
  store.flush();
  assert.deepEqual(seen, ["fsync mail.json.tmp", "rename mail.json.tmp", "fsync " + path.basename(DIR)], seen.join(" | "));
});
