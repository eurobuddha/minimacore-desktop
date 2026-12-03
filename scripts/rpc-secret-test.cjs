// The RPC secret is read from its store once and kept in memory (0.20.42): every RPC call asked for it, and each ask ran the `security`
// tool (1 835 times in one live run). It is read again only after the node refused a call's password (HTTP 401). Where it is stored is unchanged.
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), os = require("os"), path = require("path"), http = require("http");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rpc-secret-test-"));
process.on("exit", () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) {} });
const Module = require("module"), load = Module._load, electron = { app: { getPath: () => DIR, getVersion: () => "test", getName: () => "test", setName() {}, setPath() {}, isPackaged: false } };
Module._load = function (request) { return request === "electron" ? electron : load.apply(this, arguments); };
const cp = require("child_process"), asked = [];
let stored = "first-secret";
cp.execFileSync = (cmd, args) => { asked.push([cmd].concat(args).join(" ")); if (cmd === "security" && args[0] === "find-generic-password") return stored + "\n"; return ""; };   // the keychain, stood in
const config = require("../main/config"), { rpcCall } = require("../main/rpc");

test("the RPC secret is read once for many calls, and read again after the node refused it (401)", async () => {
  for (let i = 0; i < 50; i++) assert.equal(config.rpcSecret(), "first-secret");
  assert.equal(asked.filter(a => a.startsWith("security find-generic-password")).length, 1, "one read of the keychain for 50 calls");
  stored = "second-secret";
  assert.equal(config.rpcSecret(), "first-secret", "kept until the node refuses it");
  const server = http.createServer((req, res) => { res.statusCode = 401; res.end("no"); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  try { await assert.rejects(rpcCall(server.address().port, config.rpcSecret(), "status"), /RPC authentication failed/); }
  finally { await new Promise(r => server.close(r)); }
  assert.equal(config.rpcSecret(), "second-secret", "the refused secret is read again from its store");
  assert.equal(asked.filter(a => a.startsWith("security find-generic-password")).length, 2);
  assert.ok(!asked.some(a => /add-generic-password|delete-generic-password/.test(a)), "where it is stored is untouched");
});
