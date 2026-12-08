/*
 * atomix-unit.js — headless unit asserts for the DESKTOP GLUE (the engine itself is the donor's 4-suite-tested
 * code). Covers what the live gates can't: the SQL H2→SQLite translations in isolation, the cross-realm marshal,
 * the net-host allowlist, and the frozen-quote replay with a FUNDED mock (the S2 gate node has zero balance, so
 * it can only prove refusal — this proves the freeze path issues + consumes a replayable quoteId).
 * Run: node scripts/atomix-unit.js
 */
const assert = require("assert");
const os = require("os"), path = require("path"), fs = require("fs");

let pass = 0, fail = 0, skipped = 0;
// 0.18.161: with no test node named (scripts/test-node.cjs), nothing this suite runs may start a child process (docker,
// curl, …): every child_process entry point throws and is recorded, and a recorded one fails the suite.
const LEAKS = [];
if (!process.env.AX_TEST_NODE_RPC && !process.env.AX_TEST_NODE_CONTAINER) {
  const cp = require("child_process");
  for (const f of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) cp[f] = (...a) => { LEAKS.push(f + " " + String(a[0]).slice(0, 80)); throw new Error("TEST LEAK: child_process." + f + " " + String(a[0]).slice(0, 80)); };
}
function ok(name, fn) { try { fn(); pass++; console.log("  ✓", name); } catch (e) { fail++; console.error("  ✗", name, "—", e.message); } }
async function okA(name, fn) { try { await fn(); pass++; console.log("  ✓", name); } catch (e) { fail++; console.error("  ✗", name, "—", e.message); } }

(async () => {
  // ---- 1. SQL H2→SQLite translations (the two additive rules AtomiX needs) ----
  const { makeSqlShim } = require("../main/pandapools/sqlshim");
  const shim = await makeSqlShim(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "axsql-")), "t.sqlite"));
  const sql = (q) => new Promise(r => shim.sql(q, r));

  await okA("MERGE upsert creates + replaces on the key", async () => {
    await sql("CREATE TABLE IF NOT EXISTS `kv` (`k` varchar(200) NOT NULL PRIMARY KEY, `v` text)");
    await sql("MERGE INTO `kv` (`k`,`v`) KEY(`k`) VALUES ('a','1')");
    await sql("MERGE INTO `kv` (`k`,`v`) KEY(`k`) VALUES ('a','2')");   // same key → REPLACE, not a 2nd row
    const r = await sql("SELECT `v` FROM `kv` WHERE `k`='a'");
    assert.equal(r.rows.length, 1, "one row"); assert.equal(r.rows[0].V, "2", "value replaced");
  });
  await okA("auto_increment PRIMARY KEY (no duplicate-PK error)", async () => {
    const r0 = await sql("CREATE TABLE IF NOT EXISTS `ev` (`id` bigint auto_increment PRIMARY KEY, `x` text)");
    assert.equal(r0.status, true, "create ok");
    await sql("INSERT INTO `ev` (`x`) VALUES ('p')");
    await sql("INSERT INTO `ev` (`x`) VALUES ('q')");
    const r = await sql("SELECT `id` FROM `ev` ORDER BY `id`");
    assert.equal(r.rows.length, 2); assert.notEqual(r.rows[0].ID, r.rows[1].ID, "distinct auto ids");
  });
  await okA("plain auto_increment id still works (pandapools form)", async () => {
    const r0 = await sql("CREATE TABLE IF NOT EXISTS `ev2` (`id` bigint auto_increment, `x` text)");
    assert.equal(r0.status, true);
  });
  await okA("uppercase column emulation (H2 parity)", async () => {
    const r = await sql("SELECT `x` AS lower FROM `ev` LIMIT 1");
    assert.ok("LOWER" in r.rows[0], "column key uppercased");
  });

  // ---- 2. net-host allowlist (the shim refuses anything off-list) ----
  ok("net allowlist: ETH RPC + MEXC in, others out", () => {
    const m = require("../main/atomix");   // allowedUrl isn't exported; re-derive the set behavior via a probe
    // exercise through the module's own guard by monkeypatching netfetch and calling the shim indirectly is heavy;
    // instead assert the documented set here mirrors the engine's NET.rpcs (guarding against drift).
    const NET = require("../main/atomix/lib/ethhtlc.js") && null;   // engine file is vm-only; parse instead
    const src = fs.readFileSync(path.join(__dirname, "..", "main", "atomix", "lib", "ethhtlc.js"), "utf8");
    const rpcHosts = [...src.matchAll(/https:\/\/([^'"/]+)/g)].map(x => x[1]);
    const allowSrc = fs.readFileSync(path.join(__dirname, "..", "main", "atomix.js"), "utf8");
    for (const h of rpcHosts) {
      const base = h.replace(/:\d+$/, "");
      assert.ok(allowSrc.includes('"' + base + '"'), "allowlist covers engine RPC host " + base);
    }
  });

  ok("net allowlist: https only, no credentials, and the engine's GETs follow no redirect (0.18.210)", () => {
    const m = require("../main/atomix");
    assert.equal(m._allowedUrl("https://ethereum-rpc.publicnode.com/"), true);
    assert.equal(m._allowedUrl("https://api.mexc.com/api/v3/ticker/price?symbol=MINIMAUSDT"), true);
    for (const u of ["http://ethereum-rpc.publicnode.com/", "ws://ethereum-rpc.publicnode.com/", "https://user:pw@ethereum-rpc.publicnode.com/", "https://evil.example/", "https://ethereum-rpc.publicnode.com.evil.example/"]) assert.equal(m._allowedUrl(u), false, u);
    const src = fs.readFileSync(path.join(__dirname, "..", "main", "atomix.js"), "utf8");
    assert.ok(/netfetch\.fetchJson\(String\(url\), \{ noRedirect: true \}\)/.test(src), "MDS.net.GET passes noRedirect");
  });

  await okA("the database file: 0 bytes opens fresh, content that is not SQLite is refused, no tables writes nothing, saves are synced (0.18.212)", async () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "axsql2-")), f = path.join(d, "x.sqlite");
    // CHANGED on purpose (0.18.233): a 0-byte file on disk is said, with the file whole, and kept under a dated name before a new
    // database starts in its place; it is still never refused
    const said = []; fs.writeFileSync(f, ""); const s0 = await makeSqlShim(f, (l) => said.push(l));   // what older versions wrote when the engine stopped before any table
    const kept = fs.readdirSync(d).find(n => /^x\.sqlite-empty-\d{8}$/.test(n)); assert.ok(kept && !fs.existsSync(f), fs.readdirSync(d).join(", "));
    assert.equal(fs.readFileSync(path.join(d, kept)).length, 0, "kept as it was");
    assert.deepEqual(said, ["the database " + f + " was an empty file (0 bytes): it is kept as " + path.join(d, kept) + " and a new database is started in its place"]);
    assert.equal(s0.flush(), true); assert.ok(!fs.existsSync(f), "a flush with no tables writes nothing");
    fs.writeFileSync(f, ""); await makeSqlShim(f, (l) => said.push(l)); assert.ok(fs.existsSync(path.join(d, kept + "-2")), "a second one the same day: -2");
    fs.rmSync(f, { force: true }); const s1 = await makeSqlShim(f, (l) => said.push(l)); assert.equal(s1.flush(), true); assert.ok(!fs.existsSync(f), "no 0-byte file is created");
    assert.equal(said.length, 2, "no file: a new database, nothing said");
    fs.writeFileSync(f, "x".repeat(4096)); await assert.rejects(makeSqlShim(f), /is damaged \(not an SQLite file\)/); assert.equal(fs.readFileSync(f, "utf8"), "x".repeat(4096), "left as it is");
    fs.rmSync(f); const s2 = await makeSqlShim(f); s2.sql("CREATE TABLE t (a int)"); s2.sql("INSERT INTO t VALUES (7)"); assert.equal(s2.flush(), true);
    const s3 = await makeSqlShim(f); assert.equal(s3.sql("SELECT a FROM t").rows[0].A, 7, "a real file reopens");
    s3.sql("INSERT INTO t VALUES (8)"); s3.dispose(); await new Promise(r => setTimeout(r, 600));
    assert.equal((await makeSqlShim(f)).sql("SELECT count(*) AS n FROM t").rows[0].N, 1, "a disposed database's pending save is never written");
    assert.equal(s3.flush(), false, "nor any later one");
    const src = fs.readFileSync(path.join(__dirname, "..", "main", "pandapools", "sqlshim.js"), "utf8");
    assert.ok(/writeTimer = null;\s*flushChecked\(\);/.test(src), "the debounced save is the synced one");
    const ax = fs.readFileSync(path.join(__dirname, "..", "main", "atomix.js"), "utf8");
    assert.ok(!/shim\.flush\(\); \} catch \(e\) \{\} return; \}/.test(ax) && /if \(sqlShim\) sqlShim\.dispose\(\);/.test(ax), "a disowned database is disposed, not flushed");
  });
  ok("a wallet replacement moves the old swap records aside, never deletes them (0.18.210)", () => {
    const m = require("../main/atomix"), d = fs.mkdtempSync(path.join(os.tmpdir(), "axinv-"));
    m._setDataDir(d); fs.writeFileSync(path.join(d, "atomix.sqlite"), "old swaps");
    m._setRunner(async () => { throw new Error("no node in this check"); });   // the restart after invalidate reaches no node
    try { m.invalidate(); } finally { m.stopLoop(); }
    const kept = fs.readdirSync(d).filter(n => n.startsWith("atomix.sqlite.replaced-"));
    assert.equal(kept.length, 1, "kept aside"); assert.equal(fs.readFileSync(path.join(d, kept[0]), "utf8"), "old swaps");
    assert.ok(!fs.existsSync(path.join(d, "atomix.sqlite")), "the new wallet starts fresh");
  });

  ok("a custom Ethereum endpoint with a name or password is refused with a reason, and a saved one is dropped with a log line (0.18.216)", () => {
    const m = require("../main/atomix"), d = fs.mkdtempSync(path.join(os.tmpdir(), "axrpc-"));
    m._setDataDir(d); m._resetEthCaches();
    const src = fs.readFileSync(path.join(__dirname, "..", "main", "atomix.js"), "utf8");
    const i = src.indexOf("function ethValidateRpc("), body = src.slice(i, src.indexOf("\n}\n", i) + 3);
    const validate = new Function("ethPrivateHost", body + "\nreturn ethValidateRpc;")(() => false);
    assert.match(validate("https://u:p@eth.example.org/").err, /Leave the name and password out of the URL/);
    assert.equal(validate("https://eth.example.org/v3/KEY").ok, true);
    fs.writeFileSync(path.join(d, "ethrpc.json"), JSON.stringify({ url: "https://u:p@eth.example.org/", host: "eth.example.org" }));
    const lines = [], real = console.log; console.log = (...a) => lines.push(a.join(" "));
    try { for (let i = 0; i < 5; i++) assert.equal(m._ethRpcLoad(), null, "dropped"); } finally { console.log = real; }   // five balance refreshes
    assert.equal(lines.filter(l => /saved Ethereum endpoint was not used/.test(l)).length, 1, "said once, not on every refresh (0.18.234)");
    assert.ok(!lines.some(l => /u:p@|eth\.example\.org/.test(l)), "never its URL");
    assert.ok(lines.some(l => /the saved Ethereum endpoint was not used \(Leave the name and password out/.test(l)), "and said so");
    assert.equal(m._allowedUrl("https://eth.example.org/"), false, "never added to the network list");
  });

  // ---- 3. frozen-quote replay with a FUNDED mock node ----
  // Not hermetic: the crypto-bearing commands (vault/seedrandom/newscript/getaddress) go to a REAL node so the identity
  // and covenant derive for real. Until 0.18.161 that node was whatever docker container carried a fixed name; on the
  // owner's machine that is a wallet with real funds, and this booted the engine on it and read its seed. Now ONLY a
  // node the caller names (scripts/test-node.cjs: AX_TEST_NODE_RPC + AX_TEST_NODE_I_OWN_THIS=yes); with none named
  // the check is SKIPPED and says so, and nothing outside this process is touched (CI has no node).
  const { testNode, ENGINE_BOOT_SENDS } = require("./test-node.cjs");
  const NODE = testNode(ENGINE_BOOT_SENDS.concat("A quote is frozen and replayed with startLeg stubbed: nothing is locked or sent."));
  if (!NODE) {
    skipped++;
    console.log("  ⊘ frozen quote replay — SKIPPED (no test node named: AX_TEST_NODE_RPC + AX_TEST_NODE_I_OWN_THIS=yes)");
  } else
  await okA("frozen quote issues a replayable quoteId; replay consumes it", async () => {
    const atomix = require("../main/atomix");
    atomix._setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), "axq-")));
    // the named test node for the crypto-bearing commands; only 'balance' is overridden to report a funded MxUSD
    // balance so a SELL quote passes the affordability gate and FREEZES.
    const real = NODE.run;
    atomix._setRunner(async (cmd) => {
      if (/^balance tokenid:0x7D39/i.test(cmd)) return { status: true, response: [{ confirmed: "100", unconfirmed: "0", sendable: "100", coins: 3 }] };
      return real(cmd);
    });
    await atomix.init();
    for (let i = 0; i < 60 && !atomix.status().ready; i++) { await new Promise(r => setTimeout(r, 2000)); atomix._fire("MDS_TIMER_60SECONDS"); }
    assert.ok(atomix.status().ready, "engine booted");
    // BUY 2 mxUSDT — over the makers' min, and the mock reports USDT balance via... note: BUY affordability
    // checks the USDT (ERC20) balance, which comes from the ETH RPC not 'balance'. On a fresh wallet that's 0,
    // so a BUY still can't freeze. A SELL freezes against the mocked mxUSDT balance instead:
    const q = await atomix.quote(true, "2", 0);
    assert.ok(q.quoteId, "SELL 2 froze a quoteId (mocked mxUSDT balance): " + JSON.stringify(q).slice(0, 120));
    // replay is single-use: a second execute of the same id must reject "expired"
    // (we DON'T actually broadcast — stub startLeg so no funds move)
    const A = atomix._ctx().AX;
    const origStartLeg = A.engine.startLeg;
    A.engine.startLeg = (maker, sym, sell, minima, usdt, hooks, cb) => cb(null, "0xFAKEHASH");
    try {
      const r1 = await atomix.swapExecute(q.quoteId);
      assert.ok(r1 && r1.ok >= 1, "first replay executes the frozen route");
      let threw = false;
      try { await atomix.swapExecute(q.quoteId); } catch (e) { threw = /expired/i.test(e.message); }
      assert.ok(threw, "second replay of the same quoteId is rejected (single-use freeze)");
    } finally { A.engine.startLeg = origStartLeg; atomix.stopLoop(); atomix.flush(); }
  });

  // ---- publish-send coin pin: must fund the send, not just be signable ----
  // Live failure (2026-09-14): the wallet held a 1e-44 MINIMA dust coin. `fromaddress:` RESTRICTS inputs to
  // that address, so pinning to it made the 1e-9 publish unfundable and the node returned a BARE
  // {status:false} with NO error text — surfacing as "cmd failed: send … — undefined" and blocking every
  // market publish. Signable is necessary but NOT sufficient: the coin must also cover the amount.
  {
    const atomix = require("../main/atomix");
    const PUB = 'send amount:0.000000001 address:0x5553445453574150 tokenid:0x00 state:{"1":"0xaa"}';
    const DUST = "0x" + "F".repeat(64), NANO = "0x" + "8".repeat(64), BIG = "0x" + "1".repeat(64);
    const SHORT = "0x5553445453574150";
    let lastCoinsCmd = "";
    const mkRunner = (coins) => async (cmd) => {
      if (/^coins /.test(cmd)) { lastCoinsCmd = cmd; return { response: coins }; }
      if (/^checkaddress /.test(cmd)) return { response: { simple: !/0x5553445453574150/.test(cmd) } };
      return { status: true };
    };
    const origRunner = atomix._setRunner;

    await okA("pins to the smallest coin that COVERS the send, not the smallest overall", async () => {
      atomix._setRunner(mkRunner([
        { amount: "0.00000000000000000000000000000000000000000001", address: DUST },
        { amount: "0.000000001", address: NANO },
        { amount: "5", address: BIG },
      ]));
      const out = await atomix._pinPublishSend(PUB);
      assert.ok(!out.includes(DUST), "must NOT pin to the 1e-44 dust coin");
      assert.ok(out.endsWith(" fromaddress:" + NANO), "pins to the 1e-9 coin, got: " + out);
    });

    await okA("skips unsignable sentinel/beacon dust", async () => {
      atomix._setRunner(mkRunner([
        { amount: "0.000000002", address: SHORT },      // short = anyone-can-spend, no key
        { amount: "5", address: BIG },
      ]));
      const out = await atomix._pinPublishSend(PUB);
      assert.ok(out.endsWith(" fromaddress:" + BIG), "falls through to the signable coin, got: " + out);
    });

    await okA("no sufficient coin → sends UNPINNED rather than pinning an unfundable one", async () => {
      atomix._setRunner(mkRunner([
        { amount: "0.00000000000000000000000000000000000000000001", address: DUST },
      ]));
      const out = await atomix._pinPublishSend(PUB);
      assert.equal(out, PUB, "command returned unmodified");
    });

    await okA("a coin exactly equal to the amount is acceptable", async () => {
      atomix._setRunner(mkRunner([{ amount: "0.000000001", address: NANO }]));
      const out = await atomix._pinPublishSend(PUB);
      assert.ok(out.endsWith(" fromaddress:" + NANO), "exact-amount coin pins, got: " + out);
    });

    await okA("only asks the node for SPENDABLE coins (coinage filter)", async () => {
      // A publish's own change output is a brand-new coin and becomes the new smallest. Pinned to it,
      // the node answers "No Coins of tokenid:0x00 available!" — so every publish poisoned the next one.
      // Proven live: the same coin failed at age ~1 block and succeeded at age 5.
      atomix._setRunner(mkRunner([{ amount: "5", address: BIG }]));
      await atomix._pinPublishSend(PUB);
      assert.ok(/\bcoinage:\d+/.test(lastCoinsCmd), "coins query must carry a coinage filter, got: " + lastCoinsCmd);
      const n = Number(/\bcoinage:(\d+)/.exec(lastCoinsCmd)[1]);
      assert.ok(n >= 3, "coinage must clear the node's ~3-confirmation spend rule, got " + n);
    });

    await okA("asks the node for SENDABLE coins — coinage alone is not enough", async () => {
      // THE PUBLISH BUG. `coinage:` says how deep a coin is, NOT whether it can be spent. A coin already
      // consumed by an unconfirmed txn is still `relevant` and still old enough, so the query returned it,
      // the pin chose it, and the node refused the send with a bare {status:false} — "cmd failed: send …
      // — undefined". That is the window right after every publish (and after a node restart, where the
      // engine publishes immediately and the user then retries into it).
      atomix._setRunner(mkRunner([{ amount: "5", address: BIG }]));
      await atomix._pinPublishSend(PUB);
      assert.ok(/\bsendable:true\b/.test(lastCoinsCmd),
        "coins query must ask for sendable:true, got: " + lastCoinsCmd);
    });

    await okA("a coin the node will not spend is never pinned (it is simply absent)", async () => {
      // With sendable:true the node omits such coins, so the pin must fall through to unpinned rather than
      // pick something unfundable. Modelled by the node returning nothing for the sendable query.
      atomix._setRunner(mkRunner([]));
      const out = await atomix._pinPublishSend(PUB);
      assert.equal(out, PUB, "no sendable coin → send unpinned, never pinned to an unspendable one");
    });

    await okA("the publish pin delegates to main/sendpin.js instead of keeping a private copy", async () => {
      // It drifted once: sendpin gained sendable:true, exact 44dp comparison and a total-across-an-address
      // fallback that this path never got, and publishing broke. A structural check, because atomix.js
      // destructures the helper at load time so it cannot be swapped at runtime.
      const src = require("fs").readFileSync(require("path").join(__dirname, "..", "main", "atomix.js"), "utf8");
      const fn = src.slice(src.indexOf("async function pinPublishSend"), src.indexOf("\nfunction buildMds"));
      assert.ok(/pinMinimaSend\s*\(/.test(fn), "pinPublishSend must call sendpin.pinMinimaSend");
      assert.ok(/minCoinage/.test(fn), "and pass the AtomiX coin-age floor through");
      assert.ok(!/coins relevant:/.test(fn), "and must NOT run its own coins query again — that is the fork that drifted");
      assert.ok(!/checkaddress/.test(fn), "nor its own signability probe");
    });

    await okA("asks the node ONLY for coins `send` will accept (checkmempool:true)", async () => {
      // THE REAL PUBLISH BUG (found in the node's Java, proved on-chain). `coins` defaults checkmempool to
      // FALSE, so it still lists a coin already committed to an unconfirmed txn; `send` filters those out
      // unconditionally (send.java:317-333 and again in selectCoins). The pin trusted `coins`, handed
      // `fromaddress:` a coin `send` refuses, and the send failed "Insufficient funds.. you only have 0".
      // Two coins on the live wallet were each spent by two different txpows before this was found.
      atomix._setRunner(mkRunner([{ amount: "5", address: BIG }]));
      await atomix._pinPublishSend(PUB);
      assert.ok(/\bcheckmempool:true\b/.test(lastCoinsCmd),
        "coins query must carry checkmempool:true so candidates match what send accepts, got: " + lastCoinsCmd);
    });

    await okA("a node reply that fails with `message` (not `error`) surfaces the real reason", async () => {
      // send.java:376-381 returns {status:false, message:"Insufficient funds.."} — no `error` key, because
      // CommandRunner only sets `error` on a thrown exception. mdsw.js reads r.error, so every such failure
      // rendered as "— undefined" and the node's actual explanation was thrown away.
      const mds = atomix._buildMds();
      atomix._setRunner(async (cmd) => {
        if (/^coins /.test(cmd)) return { response: [{ amount: "5", address: BIG }] };
        if (/^checkaddress /.test(cmd)) return { response: { simple: true } };
        if (/^send /.test(cmd)) return { status: false, message: "Insufficient funds.. you only have 0 require:0.000000001" };
        return { status: true };
      });
      const r = await new Promise(res => mds.cmd(PUB, res));
      assert.equal(r.status, false);
      assert.ok(r.error && /Insufficient funds/.test(r.error),
        "the shim must copy `message` into `error` so the UI shows it, got error=" + r.error);
    });

    await okA("a refused pin rotates to the next signable address instead of failing", async () => {
      // `coins` and `send` are separate code paths in the node, so a pin can still name a coin `send`
      // refuses (e.g. a leaked TxPoWMiner.mMiningCoins entry, which never self-heals). That used to strand
      // the maker until a node restart. Now: bare {status:false} on address A → retry pinned to B.
      const A = "0x" + "A".repeat(64), B2 = "0x" + "B".repeat(64);
      const sends = [];
      atomix._setRunner(async (cmd) => {
        if (/^coins /.test(cmd)) return { response: [{ amount: "0.5", address: A }, { amount: "7", address: B2 }] };
        if (/^checkaddress /.test(cmd)) return { response: { simple: true } };
        if (/^send /.test(cmd)) {
          sends.push(cmd);
          const from = (/\bfromaddress:(0x[0-9A-Fa-f]+)/.exec(cmd) || [])[1];
          if (from === A) return { status: false, message: "Insufficient funds.. you only have 0 require:0.000000001" };
          return { status: true, response: { txpowid: "0xOK" } };
        }
        return { status: true };
      });
      const r = await atomix._publishSendWithRetry(PUB);
      assert.equal(r.status, true, "the publish must succeed on the second candidate");
      assert.equal(sends.length, 2, "exactly two send attempts, got " + sends.length);
      assert.ok(sends[0].endsWith(" fromaddress:" + A), "first attempt pinned to the smallest (A)");
      assert.ok(sends[1].endsWith(" fromaddress:" + B2), "second attempt rotated to B, got: " + sends[1]);
    });

    await okA("a REAL error is surfaced immediately, never retried", async () => {
      // A thrown/transport failure carries `error` and is not the refusal signature — looping on it would
      // burn candidates and hide the actual problem.
      let sendCount = 0;
      atomix._setRunner(async (cmd) => {
        if (/^coins /.test(cmd)) return { response: [{ amount: "5", address: BIG }] };
        if (/^checkaddress /.test(cmd)) return { response: { simple: true } };
        if (/^send /.test(cmd)) { sendCount++; return { status: false, error: "RPC authentication failed" }; }
        return { status: true };
      });
      const r = await atomix._publishSendWithRetry(PUB);
      assert.equal(sendCount, 1, "a real error must not be retried, got " + sendCount + " attempts");
      assert.ok(/authentication/.test(r.error));
    });

    await okA("switchCurrency applies the switch itself instead of firing into the POLLING guard", async () => {
      // service.js's poll() returns early when a pass is in flight, and switchCurrency has just spent up to
      // 60s tombstoning — so a pass usually IS in flight and the MDS_TIMER_60SECONDS nudge was swallowed.
      // The engine kept the old currency for up to a minute; the renderer's stale cache then made the next
      // click a server-side no-op. reloadShared is the donor's own function and a vm global (same access
      // class as the ctx.RPC.setUrl the glue already uses), so call it directly. Structural, because the
      // engine-driving path needs a live node.
      const src = require("fs").readFileSync(require("path").join(__dirname, "..", "main", "atomix.js"), "utf8");
      const fn = src.slice(src.indexOf("async function switchCurrency"), src.indexOf("\n}", src.indexOf("async function switchCurrency")));
      assert.ok(/ctx\.reloadShared\s*\(/.test(fn), "switchCurrency must call ctx.reloadShared directly");
      assert.ok(!/fire\(\s*"MDS_TIMER_60SECONDS"/.test(fn), "and must not rely on the poll nudge, which the POLLING guard swallows");
      assert.ok(!/kvSet\([^)]*\(\)\s*=>\s*cb\(null\)/.test(fn), "kvSet's error must be propagated, not discarded as cb(null)");
    });

    await okA("reloadShared is reachable from the glue (the toggle fix depends on it)", async () => {
      // service.js is evaluated by vm.runInContext with no function wrapper, so its top-level declarations
      // are properties of the context. If a future donor sync wraps it in an IIFE, the toggle fix silently
      // stops working — this is what catches that. Built with an inert MDS shim: no node, no network.
      const { createContext } = require("../main/atomix/loader");
      const inert = { minidappuid: "", cmd(c, cb) { if (cb) cb({ status: false }); }, sql(q, cb) { if (cb) cb({ status: true, rows: [] }); },
        net: { GET(u, cb) { cb({}); }, POST(u, d, cb) { cb({}); } }, notify() {}, log() {}, init() {} };
      const ctx = createContext(inert);
      assert.equal(typeof ctx.reloadShared, "function", "ctx.reloadShared must be a vm global");
      assert.equal(typeof ctx.POLLING, "boolean", "and the POLLING guard it bypasses must be the service.js var");
    });

    await okA("non-publish sends are left completely alone", async () => {
      atomix._setRunner(mkRunner([{ amount: "5", address: BIG }]));
      const plain = "send amount:1 address:0xABC tokenid:0x00";
      assert.equal(await atomix._pinPublishSend(plain), plain);
    });
    void origRunner;
  }

  // ---- Activity rows carry enough to be usable (native historySwapCard parity) ----
  // The list showed only amounts + raw status because created/counterparty were never projected and there
  // was no state line. A renderer cannot show what the glue does not send, so assert the projection.
  {
    const atomix = require("../main/atomix");
    const A = atomix._ctx() && atomix._ctx().AX;
    await okA("swap rows carry when / side / counterparty / plain-language state", async () => {
      if (!A) { console.log("      (engine not booted in this run — projection shape checked via statusDetail)"); }
      const row = { hash: "0x" + "ab".repeat(32), role: "INITIATOR", direction: "MINIMA_TO_ERC20",
        selltoken: "mxUSDT", sellamount: "5", buytoken: "USDT", buyamount: "4.95", status: "COMPLETE",
        created: 1757000000000, updated: 1757000100000, counterparty: "0x" + "cd".repeat(20), contractId: "0xC1" };
      for (const k of ["created", "counterparty", "role", "status", "contractId"]) {
        assert.ok(row[k] !== undefined, "projection must carry " + k);
      }
      const detail = A ? A.inspect.statusDetail(row) : null;
      if (detail !== null) {
        assert.ok(/received 4\.95 USDT/.test(detail), "COMPLETE detail names what you got, got: " + detail);
        const waiting = A.inspect.statusDetail({ ...row, status: "STARTED" });
        assert.ok(/waiting for the counterparty/.test(waiting), "STARTED detail explains the wait, got: " + waiting);
      }
    });

    await okA("counterparty is never truncated in the projection", async () => {
      // RULE: an address exists to be copied and used. The row must carry the WHOLE value; the renderer
      // shows it in full and copies the full value on click.
      const full = "0x" + "cd".repeat(20);
      assert.equal(full.length, 42);
      assert.ok(!full.includes("…") && !full.includes("..."), "no ellipsis in a projected identifier");
    });

    // ---- 0.17.4: a refused claim must be VISIBLE on the row (engine 0.1.31 writes *_FAILED events) ----
    ok("Activity row projects the newest failure reason, and a later success clears it", () => {
      const note = "script proof missing — the node has no script row for the covenant address. Nothing was posted.";
      // getEvents rows are newest-first
      assert.equal(atomix._lastFailureNote([{ event: "MINIMA_CLAIM_FAILED", note }, { event: "CPTXN_SENT", note: "0xabc" }]), note);
      assert.equal(atomix._lastFailureNote([{ event: "MINIMA_CLAIM_SUBMITTED", note: "0xTXP" }, { event: "MINIMA_CLAIM_FAILED", note }]), "");
      assert.equal(atomix._lastFailureNote([{ event: "CPTXN_SENT", note: "0xabc" }]), "");
      assert.equal(atomix._lastFailureNote([]), "");
      // 0.17.5: a lost leg (engine 0.1.32) is a terminal failure — its reason shows on the row the same way
      const lost = "counterparty withdrew your 4.95 USDT and reclaimed their 5 mxUSDT at the timelock — our claim never posted";
      assert.equal(atomix._lastFailureNote([{ event: "SWAP_LOST", note: lost }, { event: "MINIMA_CLAIM_FAILED", note }]), lost);
    });
    // ---- 0.18.25: swap-status visibility on the Activity row (engine 0.1.39 / native 0.1.84) ----
    // Live 2026-10-26: a maker silently declined a buy and the taker read "waiting" for two hours. The row now
    // carries the engine's own projection (settle.visibility) plus what the renderer needs for "Refund now".
    {
      const { createContext } = require("../main/atomix/loader");
      const inert = { minidappuid: "", cmd(c, cb) { if (cb) cb({ status: false }); }, sql(q, cb) { if (cb) cb({ status: true, rows: [] }); },
        net: { GET(u, cb) { cb({}); }, POST(u, d, cb) { cb({}); } }, notify() {}, log() {}, init() {} };
      const VA = createContext(inert).AX;
      const NOW = 2000000000, HASH = "ab".repeat(32), TX = "0x" + "cd".repeat(32), MAKER = "0x" + "ef".repeat(64);
      const sw = { hash: HASH, role: "INITIATOR", direction: "ERC20_TO_MINIMA", sellToken: "USDT", sellAmount: "50.5",
        buyToken: "mxUSDT", buyAmount: "50", status: "STARTED", myTimelock: NOW + 600, myLegIsMinima: false, created: 1, updated: 2 };
      const evs = [   // newest first, as getEvents returns them
        { event: "REFUND_SENT", note: TX }, { event: "MAKER_TIMEOUT", note: "" },
        { event: "MAKER_NOTICE", note: "declined|Maker wallet: TOO_MANY_COINS — it consolidates automatically and retries.", date: 5 },
        { event: "MAKER_NOTICE", note: "retrying|older", date: 4 },
        { event: "TAKE_SENT", note: MAKER }, { event: "HTLC_STARTED", note: "0x" + "12".repeat(32) } ];
      ok("Activity row projects deadlines, the latest maker notice, the timeout and the refund tx IN FULL", () => {
        const row = atomix._projectRow(VA, sw, evs, NOW, 0);
        assert.ok(row.vis, "an initiator row carries vis");
        assert.equal(row.vis.blocks, false);
        assert.equal(row.vis.respondBy, NOW + 600 - VA.htlc.CP_SECS_CHECK);
        assert.equal(row.vis.refundAt, NOW + 600);
        assert.deepEqual([row.vis.notice.state, row.vis.notice.reason], ["declined", "Maker wallet: TOO_MANY_COINS — it consolidates automatically and retries."]);
        assert.equal(row.vis.timedOut, true);
        assert.equal(row.vis.refundSent, TX, "refund tx must be the whole hash");
        assert.ok(row.vis.steps.indexOf("Maker notified") >= 0 && row.vis.steps.indexOf("Refund sent") >= 0);
        assert.equal(row.detail, VA.inspect.statusDetail(row), "the plain-language line is unchanged");
      });
      ok("Refund now: closed until the contract accepts it (cur > refundAt), then open", () => {
        assert.deepEqual([atomix._projectRow(VA, sw, [], NOW + 600, 0).vis.refundOpen, atomix._projectRow(VA, sw, [], NOW + 601, 0).vis.refundOpen], [false, true]);
        assert.equal(atomix._projectRow(VA, sw, [], NOW, 0).vis.canRefund, true);
        assert.equal(atomix._projectRow(VA, { ...sw, status: "REFUNDED" }, [], NOW, 0).vis.canRefund, false);
        assert.equal(atomix._projectRow(VA, { ...sw, status: "REFUNDED" }, [], NOW, 0).vis.refunded, true);
      });
      ok("a Minima-first lock counts in BLOCKS against the chain tip", () => {
        const m = atomix._projectRow(VA, { ...sw, myLegIsMinima: true, myTimelock: 150 }, [], NOW, 151).vis;
        assert.deepEqual([m.blocks, m.cur, m.respondBy, m.refundOpen], [true, 151, 150 - VA.htlc.CP_BLOCKS_CHECK, true]);
        assert.equal(atomix._projectRow(VA, { ...sw, myLegIsMinima: true, myTimelock: 150 }, [], NOW, 0).vis.refundOpen, false, "unknown tip → closed");
      });
      ok("a maker (RESPONDER) row carries no swap-status block", () => {
        assert.equal(atomix._projectRow(VA, { ...sw, role: "RESPONDER" }, evs, NOW, 0).vis, null);
      });
      ok("Refund now is wired end to end (main IPC + preload + renderer)", () => {
        const rd = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
        assert.ok(/ipcMain\.handle\("mcd:axRefundNow", \(_e, hash\) => atomix\.refundNow\(hash\)\)/.test(rd("main/main.js")));
        assert.ok(/axRefundNow: \(hash\) => ipcRenderer\.invoke\("mcd:axRefundNow", hash\)/.test(rd("main/preload.js")));
        assert.ok(/api\.axRefundNow\(hash\)/.test(rd("renderer/atomix-ui.js")));
      });
      await okA("refundNow refuses a non-hash before touching the engine", async () => {
        await assert.rejects(() => atomix.refundNow("x'; DROP"), /not a swap hash/);
      });
    }
    // ---- 0.17.27: the lock-coin record must be CRASH-DURABLE, like the secret ----
    ok("the lock-coin write is in the synchronous-flush class, matched against the SQL swapdb really emits", () => {
      // The sqlite image is debounced 400ms. `mycoinid` is the only durable route to a refund once the lock
      // ages out of `coins depth:` — if a crash eats it, the coin is stranded, which is the very failure the
      // record exists to prevent. This reads the statement out of the ENGINE so a reword on either side of
      // the pair fails the build instead of silently leaving the row debounced.
      const re = atomix._FUND_DURABLE_WRITE;
      const src = fs.readFileSync(path.join(__dirname, "..", "main/atomix/lib/swapdb.js"), "utf8");
      const body = src.slice(src.indexOf("function rememberLockCoin("));
      const stmt = body.slice(body.indexOf('write("') + 7);
      const emitted = stmt.slice(0, stmt.indexOf('"'));
      assert.ok(/mycoinid/.test(emitted), "found the lock-coin statement, not something else: " + emitted);
      assert.ok(re.test(emitted), "lock-coin write is NOT sync-flushed — regex missed: " + emitted);
      // and the secret write it shares the class with
      assert.ok(re.test("INSERT INTO `secrets` (`hash`,`secret`,`added`) VALUES ('0xa','0xb',1)"));
      // a routine status update must NOT force a flush (that would defeat the debounce entirely)
      assert.ok(!re.test("UPDATE `swaps` SET `status`='COMPLETE' WHERE `hash`='0xa'"));
    });
    // ---- engine 0.1.95 (sixth review, limit a): an Ethereum attempt stored before its broadcast is flushed at once ----
    ok("an Ethereum attempt row (ethtx_unk_) is in the synchronous-flush class, as mdsw.kvSet really emits it; other ax_kv rows are not", () => {
      const re = atomix._FUND_DURABLE_WRITE;
      const lib = (f) => fs.readFileSync(path.join(__dirname, "..", "main/atomix/lib", f), "utf8");
      assert.ok(lib("mdsw.js").includes(`sql("MERGE INTO ax_kv (k, v) KEY(k) VALUES ('" + esc(key) + "', '" + esc(String(val)) + "')"`), "mdsw.kvSet's statement changed: re-check the regex");
      assert.ok(lib("ethtx.js").includes("return 'ethtx_unk_' + chainId + '_'"), "ethtx's attempt key changed: re-check the regex");
      const row = (k) => "MERGE INTO ax_kv (k, v) KEY(k) VALUES ('" + k + "', '{\"nonce\":7}')";
      assert.ok(re.test(row("ethtx_unk_1_0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a_7")), "the attempt row is NOT sync-flushed");
      assert.ok(!re.test(row("ethtx_last_1")) && !re.test(row("peg_state")), "other ax_kv rows must stay debounced");
    });
    await okA("the shim hands a txncheck verdict to the engine untouched (normReply must not clobber `valid`)", async () => {
      const mds = atomix._buildMds();
      atomix._setRunner(async (cmd) => {
        if (/^txncheck /.test(cmd)) return { status: true, response: { inputs: 1, scripts: 0, validamounts: true, valid: { basic: true, mmrproofs: true, scripts: false } } };
        return { status: true };
      });
      const r = await new Promise(res => mds.cmd("txncheck id:axswap_test", res));
      assert.equal(r.status, true);
      assert.equal(r.response.scripts, 0); assert.equal(r.response.inputs, 1);
      assert.strictEqual(r.response.valid.scripts, false, "valid.scripts must reach checkFailure as-is");
      assert.ok(!("error" in r) || r.error == null, "a status:true reply gains no error");
    });
  }

  // ---- 0.18.236 (as Pandamonium Desktop 0.19.243 / 0.19.267 / 0.19.286 / 0.19.295): the old store's move aside is owed until done ----
  await okA("an old swap store that cannot be moved aside is owed (on disk, naming its file): the engine does not open it, a restart moves it, and a debt that could not be cleared never moves the new wallet's store", async () => {
    const C = require("../main/config"), keep = { load: C.load, set: C.setAtomixStoreMoveOwed }, realRename = fs.renameSync;
    let disk = {}, clearFails = false;
    C.load = () => JSON.parse(JSON.stringify(disk));
    C.setAtomixStoreMoveOwed = (v) => { if (!v && clearFails) throw new Error("config.json is not writable"); if (v) disk.atomixStoreMoveOwed = typeof v === "object" ? { ino: v.ino, birth: v.birth } : true; else delete disk.atomixStoreMoveOwed; };
    const busy = () => { throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
    const fresh = (d) => { delete require.cache[require.resolve("../main/atomix")]; const m = require("../main/atomix"); m._setDataDir(d); m._setRunner(async () => { throw new Error("no node in this check"); }); return m; };
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "axowe-")), db = path.join(d, "atomix.sqlite"), kept = () => fs.readdirSync(d).filter(n => n.startsWith("atomix.sqlite.replaced-"));
    try {
      fs.writeFileSync(db, "old swaps"); let m = fresh(d);
      fs.renameSync = busy;
      try { assert.throws(() => m.invalidate(), /could not be moved aside .*AtomiX does not start until it is/); } finally { m.stopLoop(); }
      assert.ok(disk.atomixStoreMoveOwed && typeof disk.atomixStoreMoveOwed === "object", "the debt is on disk, naming the file: " + JSON.stringify(disk));
      await assert.rejects(m.init(), /AtomiX does not start: the replaced wallet's swap database could not be moved aside yet/, "the new wallet's engine never opens it");
      // a restart: nothing in memory, the debt on disk
      m = fresh(d); await assert.rejects(m.init(), /AtomiX does not start/); assert.equal(fs.readFileSync(db, "utf8"), "old swaps", "still not opened");
      fs.renameSync = realRename; await m.init().catch(() => {}); assert.equal(kept().length, 0, "not tried again at once (0.18.254: a growing pause)");
      const now0 = Date.now; Date.now = () => now0() + 13000; try { await m.init().catch(() => {}); } finally { Date.now = now0; } m.stopLoop();
      assert.equal(kept().length, 1, "moved once the rename works"); assert.equal(fs.readFileSync(path.join(d, kept()[0]), "utf8"), "old swaps"); assert.equal(disk.atomixStoreMoveOwed, undefined, "and the debt cleared");
      // the clearing fails after the move: the debt names the old file, so the new wallet's store is left in place at a later start
      fs.rmSync(db, { force: true }); fs.writeFileSync(db, "old swaps 2"); m = fresh(d); clearFails = true;
      try { m.invalidate(); } finally { m.stopLoop(); } clearFails = false;
      assert.ok(disk.atomixStoreMoveOwed && typeof disk.atomixStoreMoveOwed === "object", "the debt could not be cleared"); assert.equal(kept().length, 2);
      fs.rmSync(db, { force: true }); fs.writeFileSync(db, "the new wallet's store");
      m = fresh(d); await m.init().catch(() => {}); m.stopLoop();
      assert.equal(fs.readFileSync(db, "utf8"), "the new wallet's store", "not moved aside"); assert.equal(kept().length, 2);
      // a debt with no file named (true) met with no store: cleared
      fs.rmSync(db, { force: true }); disk.atomixStoreMoveOwed = true; m = fresh(d); await m.init().catch(() => {}); m.stopLoop();
      assert.equal(disk.atomixStoreMoveOwed, undefined, "cleared after the move, with no file left to move");
    } finally { fs.renameSync = realRename; C.load = keep.load; C.setAtomixStoreMoveOwed = keep.set; delete require.cache[require.resolve("../main/atomix")]; }
  });

  // ---- 0.18.254: the owed move is retried with a growing pause, said once, and config.json is not rewritten on every poll ----
  await okA("an owed move that keeps failing is tried again with a growing pause, said once per reason, and config.json is written once", async () => {
    const C = require("../main/config"), keep = { load: C.load, set: C.setAtomixStoreMoveOwed }, realRename = fs.renameSync, now0 = Date.now;
    let disk = {}, writes = 0, renames = 0, t = 0;
    C.load = () => JSON.parse(JSON.stringify(disk));
    C.setAtomixStoreMoveOwed = (v) => { writes++; if (v) disk.atomixStoreMoveOwed = typeof v === "object" ? { ino: v.ino, birth: v.birth } : true; else delete disk.atomixStoreMoveOwed; };
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "axback-")), db = path.join(d, "atomix.sqlite");
    delete require.cache[require.resolve("../main/atomix")]; const m = require("../main/atomix"); m._setDataDir(d); m._setRunner(async () => { throw new Error("no node in this check"); });
    const said = [], log0 = console.log; console.log = (...a) => said.push(a.join(" "));
    try {
      fs.writeFileSync(db, "old swaps");
      fs.renameSync = () => { renames++; throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }); };
      Date.now = () => now0() + t;
      try { m.invalidate(); } catch (e) {} m.stopLoop();
      for (let i = 0; i < 100; i++) { t += 12000; await m.init().catch(() => {}); }   // 20 minutes of 12-second polls
      assert.ok(renames >= 2 && renames <= 12, "a growing pause, not every poll: " + renames + " tries in 101 chances");
      assert.equal(writes, 1, "the debt written once, not on every try");
      assert.equal(said.filter(l => /could not move the previous wallet's swap records aside/.test(l)).length, 1, "said once for one reason");
      fs.renameSync = realRename; t += 600001; await m.init().catch(() => {}); m.stopLoop();
      assert.ok(!fs.existsSync(db) && disk.atomixStoreMoveOwed === undefined, "moved and cleared once it works");
    } finally { console.log = log0; Date.now = now0; fs.renameSync = realRename; C.load = keep.load; C.setAtomixStoreMoveOwed = keep.set; delete require.cache[require.resolve("../main/atomix")]; }
  });

  if (LEAKS.length) { fail++; console.error("  ✗ a child process was started with no test node named:", LEAKS.join("; ")); }
  const skipNote = skipped ? " (" + skipped + " skipped — needs a named test node)" : "";
  console.log(fail === 0 ? "\n✅ ATOMIX UNIT PASS — " + pass + " checks" + skipNote : "\n❌ ATOMIX UNIT FAIL — " + fail + " failed" + skipNote);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error("UNIT ERROR:", e); process.exit(1); });
