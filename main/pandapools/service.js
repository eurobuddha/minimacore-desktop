/*
 * service.js — PandaPools background worker. Runs headless whenever the node is up (page open or not), so:
 *   (1) stale sentinel coin notification is removed on launch,
 *   (2) pool discovery stays fresh from owned tracked contracts plus the bounded registry beacon window;
 *       track-on-discovery for other creators' pools is deliberately removed so `scripts` cannot grow
 *       without bound, and
 *   (3) the GlobalFeed keeps capturing swaps across all pools even while the UI is closed.
 *
 * SELF-CONTAINED: the MDS service runtime injects only the `MDS` global (no decimal.js, no dapp modules), so
 * the covenant template, script-arg quoting, state reading and an exact BigInt fixed-point decimal are all
 * inlined here. It shares the `pp_feed` / `pp_kv` SQL tables with the page's store.js (same MDS database).
 */

PoolRuntimeGuard.install();

var SENTINEL = "0x50414E4441504F4F4C53";     // "PANDAPOOLS"
var FEED_MAX = 100;
var READY = false;
var PRIMED = false;   // first ingest of this service session suppresses CREATE (can't tell new from unpersisted)
var SESSION_SEEN = {}; // addresses seen at least once this service session — a pool's FIRST sighting only
                       // reseeds (never diffs a possibly-pre-restart snapshot), so no phantom events on restart
var MISS_CLOSE = 2;    // consecutive scans a pool must be absent before it's emitted as a close/withdraw
// Layer 5 (background re-announce) — keep faded discovery beacons alive while the page is closed.
var ANNOUNCE_DUST = "0.000000001";   // the beacon dust amount (matches poolmgr.js)
var VERSION_HEX = "0x505031";   // "PP1" (matches covenant.js / poolmgr addAnnounceState)
var PRESENT_BEACONS = {};       // beacon identity keys in the recent registry window (rebuilt each scan)
var ANN_SVC = {};               // keys re-announced this service session (no double-post before it confirms)
var lastAnnTs = 0;              // throttle: last faded-beacon re-announce sweep
var REANN_MS = 6 * 3600 * 1000; // sweep at most every 6h (beacons prune ~1 day; matches native's worker cadence)
var MAX_ANN_PER_RUN = 8;        // gossip cap: one node re-posts at most this many faded beacons per sweep
var annCounter = 0;
// PROACTIVE re-announce: re-post a beacon once it is older than this — BEFORE it leaves the depth:1500 discovery
// window — so a live pool's beacon never lapses on any node (parity with native REANNOUNCE_DEPTH). Below the
// discovery depth with margin, and below REFRESH_BLOCKS so an owner's own refresh usually pre-empts it.
var REANNOUNCE_BLOCKS = 1000;
// KEEP-FRESH (background) — recreate MY pools' reserves in place, keeping them young for every node's window.
var REFRESH_BLOCKS = 900;       // refresh a reserve older than this (lowered 1200→900 so a short/resynced node's
                                // window doesn't drop them first; must match native PoolRefresher.REFRESH_BLOCKS)
var REFRESH_MS = 30 * 60 * 1000;// check for aging own pools at most every ~30min (the 1200→1700 window is ~7h wide)
var lastRefreshTs = 0;
var REFRESH_SVC = {};           // address -> ts of last refresh attempt; TTL-guarded so a double-fire is blocked
var REFRESH_TTL_MS = 5 * 60 * 1000;   // ...while the refresh confirms (~2 blocks); far below the next real refresh (~19h)
// The node accepts 64 significant digits. Keep enough precision for all 44 fractional places as well.
var RefreshAmount;
var activeRefresh = null;       // one refresh across scans, including funding and signing
var refreshCounter = 0;
var SCANNING = false, scanStartTs = 0;   // re-entrancy guard: one scan at a time (avoids the snap/feed race under
                                         // NEWBLOCK bursts), with a 2-min stuck-guard so a dropped callback can't wedge it
var SIGN_QUEUE = [], SIGNING = false, SIGN_WATCHDOG = null, ACTIVE_SIGN = null, MAX_HOLD_MS = 200000;
var SIGN_LOCK_TTL_MS = 5 * 60 * 1000, SIGN_LOCK_RETRY_MS = 1000, SIGN_LOCK_HEARTBEAT_MS = 30000;
var LOCK_TTL_MS = 3 * 60 * 1000;

// The covenant template, ONE line, byte-identical to PoolCovenant/covenant.js (0.5% fee = *5/1000).
var TEMPLATE =
    "IF SIGNEDBY($OPK) THEN " +
    "IF VERIFYOUT(@INPUT $OADR @AMOUNT @TOKENID FALSE) THEN RETURN TRUE ENDIF " +
    "RETURN GETOUTADDR(@INPUT) EQ @ADDRESS AND GETOUTTOK(@INPUT) EQ @TOKENID AND GETOUTAMT(@INPUT) GTE @AMOUNT " +
    "ENDIF " +
    "IF @TOKENID EQ 0x00 THEN " +
    "ASSERT @INPUT % 2 EQ 0 LET s=@INPUT+1 " +
    "ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ $TOK " +
    "ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ $TOK " +
    "LET x=@AMOUNT LET y=GETINAMT(s) LET nx=GETOUTAMT(@INPUT) LET ny=GETOUTAMT(s) " +
    "ASSERT VERIFYOUT(@INPUT @ADDRESS nx 0x00 FALSE) " +
    "ELSE " +
    "ASSERT @TOKENID EQ $TOK AND @INPUT % 2 EQ 1 LET s=@INPUT-1 " +
    "ASSERT GETINADDR(s) EQ @ADDRESS AND GETINTOK(s) EQ 0x00 " +
    "ASSERT GETOUTADDR(s) EQ @ADDRESS AND GETOUTTOK(s) EQ 0x00 " +
    "LET y=@AMOUNT LET x=GETINAMT(s) LET ny=GETOUTAMT(@INPUT) LET nx=GETOUTAMT(s) " +
    "ASSERT VERIFYOUT(@INPUT @ADDRESS ny $TOK FALSE) " +
    "ENDIF " +
    "LET dx=nx-x LET dy=ny-y LET fx=MAX(dx 0)*5/1000 LET fy=MAX(dy 0)*5/1000 " +
    "RETURN (nx-fx)*(ny-fy) GTE MAX(x*y $KMIN)";

function covScript(opk, oadr, tok, kmin) {
    return TEMPLATE.split("$OPK").join(opk).split("$OADR").join(oadr).split("$TOK").join(tok).split("$KMIN").join(kmin);
}
// Quote a KISS script WITHOUT escaping forward slashes (JSONObject.quote's `/`→`\/` makes *5/1000 unparseable
// → coins permanently unspendable). A script holding `"`, `\`, `;` or a control character is REFUSED, never escaped:
// the node's parameter parser honours no backslash escape (a quoted value ends at the FIRST `"`), so an escaped quote
// still closes the value and the rest becomes parameters of its own (same rule as covenant.js Covenant.scriptArg).
var UNSAFE_SCRIPT = /["\\;\x00-\x1f\x7f]/;
function scriptArg(s) {
    if (typeof s !== 'string' || !s || UNSAFE_SCRIPT.test(s)) return null;
    return '"' + s + '"';
}
function scriptCmd(head, s, cb) {
    var q = scriptArg(s);
    if (q === null) {
        var why = 'UNSAFE_SCRIPT: refused a covenant script holding a double quote, a backslash, ";" or a control character. Nothing was sent.';
        try { MDS.log('SECURITY ' + why + ' ' + JSON.stringify(String(s))); } catch (e) {}
        if (cb) cb({ status: false, pending: false, error: why });
        return;
    }
    MDS.cmd(head + ' script:' + q, cb);
}
function truthy(v) {
    if (v === true) return true;
    if (typeof v === "number") return v === 1;
    if (typeof v === "string") { var s = v.trim().toLowerCase(); return s === "1" || s === "true"; }
    return false;
}
function readState(coin, port) {
    if (!coin || !coin.state) return null;
    var st = coin.state;
    if (Array.isArray(st)) {
        for (var i = 0; i < st.length; i++) {
            var e = st[i];
            if (e && (e.port === port || String(e.port) === String(port))) { var d = e.data || ""; return d === "" ? null : d; }
        }
        return null;
    }
    if (typeof st === "object") { var v = st[String(port)]; return (v === undefined || v === null || v === "") ? null : v; }
    return null;
}

// covenant literal extractors (recover a pool from a tracked contract script)
var P_OPK = /SIGNEDBY\((0x[0-9A-Fa-f]+)\)/;
var P_OADR = /VERIFYOUT\(@INPUT (0x[0-9A-Fa-f]+) @AMOUNT/;
var P_TOK = /GETINTOK\(s\) EQ (0x[0-9A-Fa-f]+)/;
var P_KMIN = /GTE MAX\(x\*y ([0-9.]+)\)/;
function grp(re, s) { var m = re.exec(s); return m ? m[1] : null; }

// ---------------------------------------------------------------- exact fixed-point decimal (BigInt, float fallback)
var HAS_BIG = (typeof BigInt !== "undefined");
function splitDec(s) { s = String(s); var i = s.indexOf("."); return { I: i < 0 ? s : s.slice(0, i), F: i < 0 ? "" : s.slice(i + 1) }; }
function decCmp(a, b) {   // non-negative decimal strings -> -1/0/1
    var sa = splitDec(a), sb = splitDec(b);
    var aI = (sa.I.replace(/^0+/, "") || "0"), bI = (sb.I.replace(/^0+/, "") || "0");
    if (aI.length !== bI.length) return aI.length < bI.length ? -1 : 1;
    if (aI !== bI) return aI < bI ? -1 : 1;
    var L = Math.max(sa.F.length, sb.F.length);
    var aF = sa.F + Array(L - sa.F.length + 1).join("0");
    var bF = sb.F + Array(L - sb.F.length + 1).join("0");
    return aF === bF ? 0 : (aF < bF ? -1 : 1);
}
function pad0(s, n) { while (s.length < n) s = "0" + s; return s; }
function unscale(digits, L) {
    var neg = digits.charAt(0) === "-"; if (neg) digits = digits.slice(1);
    if (L === 0) return (neg ? "-" : "") + (digits.replace(/^0+/, "") || "0");
    digits = pad0(digits, L + 1);
    var I = digits.slice(0, digits.length - L), F = digits.slice(digits.length - L).replace(/0+$/, "");
    return (neg ? "-" : "") + (I.replace(/^0+/, "") || "0") + (F ? "." + F : "");
}
function scaleTo(s, L) { var sp = splitDec(s); var F = sp.F + Array(L - sp.F.length + 1).join("0"); return (sp.I + F).replace(/^0+/, "") || "0"; }
function decSub(a, b) {   // a-b, a>=b>=0
    if (!HAS_BIG) return String(parseFloat(a) - parseFloat(b));
    var L = Math.max(splitDec(a).F.length, splitDec(b).F.length);
    return unscale((BigInt(scaleTo(a, L)) - BigInt(scaleTo(b, L))).toString(), L);
}
function decDiv(a, b, dp) {   // a/b to dp fractional digits, non-negative
    if (!HAS_BIG) { var bf = parseFloat(b); return bf ? String(parseFloat(a) / bf) : "0"; }
    var la = splitDec(a).F.length, lb = splitDec(b).F.length;
    var num = BigInt(scaleTo(a, la)) * pow10(lb + dp);
    var den = BigInt(scaleTo(b, lb)) * pow10(la);
    if (den === BigInt(0)) return "0";
    return unscale((num / den).toString(), dp);
}
function pow10(n) { var r = BigInt(1), t = BigInt(10); for (var i = 0; i < n; i++) r = r * t; return r; }

// ---------------------------------------------------------------- init
MDS.init(function (msg) {
    if (msg.event === "inited") {
        // One-time cleanup (parity with native 0.9.14): stop tracking the unspendable sentinel. We used to
        // `coinnotify action:add` it, which made the node retain every dust beacon ever posted there (they never
        // spend) into an ever-growing set. Discovery now reads the recent chain via a depth-bounded scan instead.
        PoolRuntimeGuard.check(function (error) {
            if (error) { READY = false; MDS.log("PandaPools paused: " + error); return; }
            MDS.cmd("coinnotify action:remove address:" + SENTINEL, function () {});
            ensureTables(function () { READY = true; MDS.log("PandaPools service ready"); retrackOwn(); cleanForeign(); scan(); });
        });
    }
    // review 7 Nov (R2-3, native 0.9.84/0.9.87; same sweep as pandadex-mds 0.4.23): free posted-input claims whose
    // post provably never happened (two-phase: held >= 10 min, the coin unspent and NOT in the mempool). Read-only on the node.
    if (msg.event === "NEWBLOCK" && typeof PoolInputClaims !== "undefined") PoolInputClaims.sweepUnposted(function (q, cb) { MDS.cmd(q, cb); }, Date.now());
    if (msg.event === "NEWBLOCK") { PoolRuntimeGuard.check(function(error) { if(error) { READY=false; MDS.log("PandaPools paused: "+error); return; } if(READY) scan(); else ensureTables(function(){ READY=true; retrackOwn(); cleanForeign(); scan(); }); }); }
});

function ensureTables(cb) {
    function done() { ensureOwn(cb); }   // pp_ownpools shared with the page (store.js)
    MDS.sql("SELECT 1 FROM pp_feed LIMIT 1", function (r) {
        if (r && r.status) { migrateFeedKind(done); return; }   // exists (maybe a pre-kind install) → migrate
        MDS.sql(
            "CREATE TABLE IF NOT EXISTS `pp_feed` (" +
            " `id` bigint auto_increment, `pool` varchar(80) NOT NULL, `tokenlabel` varchar(80) NOT NULL," +
            " `kind` varchar(12) NOT NULL DEFAULT 'SWAP'," +
            " `minimain` int NOT NULL, `minimaamt` varchar(90) NOT NULL, `tokenamt` varchar(90) NOT NULL," +
            " `price` varchar(90) NOT NULL, `ts` bigint NOT NULL)", function () {
            MDS.sql("CREATE TABLE IF NOT EXISTS `pp_kv` (`k` varchar(64) NOT NULL PRIMARY KEY, `v` text NOT NULL)", function () { done(); });
        });
    });
}
// pp_ownpools is written by the page (store.js ownRecord); the service only reads it (re-track on launch).
function ensureOwn(cb) {
    var cols=[["opkuses","int DEFAULT -1"],["signing_unverified","int DEFAULT 1"],["lastcoinm","varchar(80)"],["lastcoint","varchar(80)"]];
    function columns(i){
        if(i===cols.length){cb();return;}
        MDS.sql("SELECT "+cols[i][0]+" FROM pp_ownpools LIMIT 1",function(r){
            if(r&&r.status===true){columns(i+1);return;}
            MDS.sql("ALTER TABLE pp_ownpools ADD COLUMN "+cols[i][0]+" "+cols[i][1],function(){columns(i+1);});
        });
    }
    MDS.sql("SELECT 1 FROM pp_ownpools LIMIT 1", function (r) {
        if (r && r.status) { columns(0); return; }
        MDS.sql(
            "CREATE TABLE IF NOT EXISTS `pp_ownpools` (" +
            " `address` varchar(80) NOT NULL PRIMARY KEY, `mx` varchar(80)," +
            " `opk` varchar(140) NOT NULL, `oadr` varchar(80) NOT NULL, `tok` varchar(80) NOT NULL," +
            " `tdec` int NOT NULL, `kmin` varchar(120) NOT NULL, `script` text)", function () { columns(0); });
    });
}
// Layer 2 — re-track on launch (headless): re-register every owned-pool covenant so a wiped/re-synced node
// re-tracks it and discovery finds it again, even while the page is closed. Gated on already-tracked (one
// `scripts` read up front) so a NORMAL launch fires ZERO writes — only a node that has actually LOST the
// tracking (wipe/resync) issues newscript, keeping restricted nodes prompt-free. Prefers the stored
// authoritative script; reconstructs from params only as a fallback.
function retrackOwn() {
    MDS.sql("SELECT * FROM pp_ownpools", function (r) {
        if (!r || !r.status || !r.rows || !r.rows.length) return;
        var recipes = r.rows;
        MDS.cmd("scripts", function (sres) {
            if (!sres || sres.status !== true || sres.pending || !Array.isArray(sres.response)) return;
            var tracked = {};
            sres.response.forEach(function (row) {
                if (row && typeof row.address === "string" && (row.track === true || row.track === undefined)) {
                    tracked[row.address.toLowerCase()] = true;
                }
            });
            recipes.forEach(function (row) {
                var pool = upkeepRecipe(row);
                if (!pool || tracked[pool.address.toLowerCase()]) return;
                ensureOwnTrackedSvc(pool, function () { return true; }, function () {});
            });
        });
    });
}
// Wallet-balance hygiene sweep (parity with native 0.9.27 cleanForeignTracking; once per launch, AFTER
// retrackOwn): demote every tracked FOREIGN pool covenant to trackall:false and cointrack-off its lingering
// relevant coins, so a stranger's pool reserves stop counting into this wallet's balance. Old builds' swap
// path ran `newscript trackall:true` on every routed pool and nothing ever untracked it; the swap path now
// registers foreign pools track:false, and this sweep heals nodes the old builds polluted. Fail-safe: if
// `keys` (or pp_ownpools) can't be read, ownership can't be proven → ZERO writes. Re-running each launch is
// deliberate — core keeps a demoted address in its in-memory relevance cache until the node restarts, so new
// pool coins can keep turning relevant in between.
function cleanForeign() {
    MDS.cmd("keys", function (kj) {
        var myKeys = {}, any = false;
        var resp = (kj && kj.status) ? kj.response : null;
        var karr = Array.isArray(resp) ? resp : (resp && Array.isArray(resp.keys) ? resp.keys : null);
        if (karr) for (var i = 0; i < karr.length; i++) {
            var pk = karr[i] && karr[i].publickey;
            if (pk) { myKeys[String(pk).toLowerCase()] = true; any = true; }
        }
        if (!any) return;   // keys unreadable/empty → ownership unprovable → zero writes
        readOwnSets(function (own) {
            if (!own) return;   // recipes unreadable → fail-safe abort
            MDS.cmd("scripts", function (sres) {
                var arr = (sres && sres.status && Array.isArray(sres.response)) ? sres.response : [];
                var foreign = [];   // {address, opk (lower), script (VERBATIM — newscript REPLACES the row), track}
                for (var i = 0; i < arr.length; i++) {
                    var row = arr[i]; if (!row) continue;
                    var sc = row.script || "";
                    if (sc.indexOf("VERIFYOUT(@INPUT @ADDRESS") < 0 || sc.indexOf("GTE MAX(x*y") < 0) continue;
                    var addr = row.address ? String(row.address) : "";
                    var opk = grp(P_OPK, sc);
                    if (!addr || !opk) continue;   // ownership unprovable for this row → never touched
                    var a = addr.toLowerCase(), k = opk.toLowerCase();
                    if (myKeys[k] || own.opks[k] || own.addrs[a]) continue;   // OWN (any route) → spared
                    foreign.push({ address: addr, opk: k, script: sc, track: truthy(row.track) });
                }
                if (!foreign.length) return;
                // Re-read pp_ownpools JUST before writing: a Restore that landed while this sweep was
                // classifying (ownRecord is persisted before the restore's newscript) must not see its
                // pool demoted moments later.
                readOwnSets(function (own2) {
                    if (!own2) return;   // fail-safe: write nothing
                    var confirmed = foreign.filter(function (f) {
                        return !own2.addrs[f.address.toLowerCase()] && !own2.opks[f.opk];
                    });
                    if (confirmed.length) demoteForeign(confirmed, 0);
                });
            });
        });
    });
}
// pp_ownpools → {addrs:{lower:true}, opks:{lower:true}}, or null on a failed read. Column-name case
// depends on the SQL layer — accept both, matching lockedMap's convention in poolmgr.js.
function readOwnSets(cb) {
    MDS.sql("SELECT ADDRESS, OPK FROM pp_ownpools", function (r) {
        if (!r || !r.status) { cb(null); return; }
        var own = { addrs: {}, opks: {} };
        var rows = r.rows || [];
        for (var i = 0; i < rows.length; i++) {
            var ad = rows[i] && (rows[i].ADDRESS || rows[i].address);
            var ok = rows[i] && (rows[i].OPK || rows[i].opk);
            if (ad) own.addrs[String(ad).toLowerCase()] = true;
            if (ok) own.opks[String(ok).toLowerCase()] = true;
        }
        cb(own);
    });
}
function stillForeign(row,cb){
    readOwnSets(function(own){cb(!!own&&!own.addrs[row.address.toLowerCase()]&&!own.opks[String(row.opk||"").toLowerCase()]);});
}
function demoteForeign(foreign,i){
    if(i>=foreign.length){untrackForeignCoins(foreign);return;}
    var row=foreign[i];if(!row.track){demoteForeign(foreign,i+1);return;}
    stillForeign(row,function(ok){
        if(!ok){demoteForeign(foreign,i+1);return;}
        scriptCmd("newscript trackall:false",row.script,function(){demoteForeign(foreign,i+1);});
    });
}
function untrackForeignCoins(foreign){untrackNextAddress(foreign,0);}
function untrackNextAddress(foreign,i){
    if(i>=foreign.length)return;var row=foreign[i];
    stillForeign(row,function(ok){
        if(!ok){untrackNextAddress(foreign,i+1);return;}
        MDS.cmd("coins relevant:true address:"+row.address,function(j){
            var cs=j&&j.status===true&&Array.isArray(j.response)?j.response:[];
            var ids=cs.filter(function(c){return c&&/^0x[0-9a-fA-F]{64}$/.test(c.coinid)&&String(c.address).toLowerCase()===row.address.toLowerCase();}).map(function(c){return c.coinid;});
            untrackNextCoin(row,ids,0,function(){untrackNextAddress(foreign,i+1);});
        });
    });
}
function untrackNextCoin(row,ids,i,then){
    if(i>=ids.length){then();return;}
    stillForeign(row,function(ok){
        if(!ok){then();return;}
        // READ-mode cointrack must not create a delayed cleanup approval after a future restore.
        MDS.cmd("checkmode",function(j){if(!j||j.status!==true||!j.response||j.response.writemode!==true){then();return;}
            stillForeign(row,function(current){if(!current){then();return;}MDS.cmd("cointrack enable:false coinid:"+ids[i],function(){untrackNextCoin(row,ids,i+1,then);});});
        });
    });
}

// Add the lifecycle `kind` column to a pre-0.2.0 pp_feed (default SWAP so old rows still render). The page
// (store.js) and this headless service both run this; whichever adds the column first wins, and a duplicate
// ALTER from the other just errors harmlessly (swallowed by the no-op callback).
function migrateFeedKind(cb) {
    MDS.sql("SELECT kind FROM pp_feed LIMIT 1", function (r) {
        if (r && r.status) { cb(); return; }
        MDS.sql("ALTER TABLE pp_feed ADD COLUMN kind varchar(12) DEFAULT 'SWAP'", function () { cb(); });
    });
}

// ---------------------------------------------------------------- discovery (mirrors book.js, self-contained)
function scan() {
    if (SCANNING && (Date.now() - scanStartTs) < 120000) return;   // one scan at a time (2-min stuck-guard)
    SCANNING = true; scanStartTs = Date.now();
    var params = {};   // "opk|tok|kmin" -> {opk,oadr,tok,kmin,script?}
    PRESENT_BEACONS = {};   // rebuilt from this scan's recent-window sentinel coins
    MDS.cmd("scripts", function (sres) {
        try {
            var arr = (sres && sres.status && Array.isArray(sres.response)) ? sres.response : [];
            for (var i = 0; i < arr.length; i++) {
                var sc = arr[i] ? (arr[i].script || "") : "";
                if (sc.indexOf("VERIFYOUT(@INPUT @ADDRESS") < 0 || sc.indexOf("GTE MAX(x*y") < 0) continue;
                var opk = grp(P_OPK, sc), oadr = grp(P_OADR, sc), tok = grp(P_TOK, sc), kmin = grp(P_KMIN, sc);
                if (!PoolRuntimeGuard.poolParams(opk, oadr, tok, kmin)) continue;   // strict hex / number before any use
                var k = opk + "|" + tok + "|" + kmin;
                if (!params[k]) params[k] = { opk: opk, oadr: oadr, tok: tok, kmin: kmin, script: sc };
            }
        } catch (e) {}
        // DISCOVERY depth bound (parity with native SENTINEL_SCAN_DEPTH) — bounded so a pathological pile can't
        // overflow, but near the full ~1700 cascade (~20h) so a pool stays discoverable for its whole life, not
        // just ~5.5h (the cross-device flicker fix). Safe now the coinnotify pile is removed (~8 KB unbounded).
        // PRESENT_BEACONS records each beacon's newest `created` block so the PROACTIVE re-announce (below) can
        // refresh a beacon once it passes REANNOUNCE_BLOCKS, BEFORE it leaves this wider window.
        MDS.cmd("coins simplestate:true order:desc depth:1500 address:" + SENTINEL, function (cres) {
            var coins = (cres && cres.status && Array.isArray(cres.response)) ? cres.response : [];
            for (var j = 0; j < coins.length; j++) {
                var c = coins[j];
                var t = readState(c, 2), o = readState(c, 3), pk = readState(c, 4), km = readState(c, 5);
                // a stranger's coin at the public sentinel: strict hex / number or skipped, before runscript, the
                // re-announce's txnstate or anything else (the node runs what follows a ";" as another command)
                if (!PoolRuntimeGuard.poolParams(pk, o, t, km)) continue;
                var abk = annKeySvc(pk, o, t, km);
                var cr = parseInt(c.created) || 0;
                if (!PRESENT_BEACONS[abk] || cr > PRESENT_BEACONS[abk]) PRESENT_BEACONS[abk] = cr;   // newest beacon block
                delete ANN_SVC[abk];           // confirmed back → allow a fresh re-announce when it next fades
                var key = pk + "|" + t + "|" + km;
                if (!params[key]) params[key] = { opk: pk, oadr: o, tok: t, kmin: km };
            }
            derive(params);
        });
    });
}

function derive(params) {
    var list = [];
    for (var k in params) if (params.hasOwnProperty(k)) list.push(params[k]);
    if (!list.length) { SCANNING = false; maybeRefreshSvc(); return; }
    var pools = [];
    var pending = list.length;
    function oneDone() { if (--pending === 0) fund(pools); }
    list.forEach(function (p) {
        var tracked = p.script || null;
        var script = tracked || covScript(p.opk, p.oadr, p.tok, p.kmin);
        scriptCmd("runscript", script, function (jr) {
            try {
                var resp = jr ? jr.response : null;
                if (resp && truthy(resp.parseok) && resp.script) {
                    pools.push({
                        opk: p.opk, oadr: p.oadr, tok: p.tok, kmin: p.kmin,
                        address: resp.script.address, covenantScript: tracked ? null : script,
                        reserveM: null, reserveT: null, coinidM: null, coinidT: null, reserveBlock: 0
                    });
                }
            } catch (e) {}
            oneDone();
        });
    });
}

function fund(pools) {
    if (!pools.length) { SCANNING = false; maybeRefreshSvc(); return; }
    var pending = pools.length;
    function oneDone() { if (--pending === 0) done(pools); }
    pools.forEach(function (pool) {
        MDS.cmd("coins address:" + pool.address, function (j) {
            var cs = (j && j.status && Array.isArray(j.response)) ? j.response : [];
            var mBlk = 0, tBlk = 0;   // created block of the kept coin per leg (for reserve age)
            for (var i = 0; i < cs.length; i++) {
                var c = cs[i];
                if (!c || c.spent === true) continue;
                var tid = c.tokenid || "";
                if (tid === "0x00") {
                    var m = c.amount || "0";
                    if (pool.reserveM === null || decCmp(m, pool.reserveM) > 0) { pool.reserveM = m; pool.coinidM = c.coinid || ""; mBlk = parseInt(c.created) || 0; }
                } else if (pool.tok && pool.tok.toLowerCase() === tid.toLowerCase()) {
                    var t = (c.tokenamount !== undefined ? c.tokenamount : (c.amount || "0"));
                    if (pool.reserveT === null || decCmp(t, pool.reserveT) > 0) { pool.reserveT = t; pool.coinidT = c.coinid || ""; tBlk = parseInt(c.created) || 0; pool.tokLabel = labelOf(c.token, tid); }
                }
            }
            pool.reserveBlock = Math.max(mBlk, tBlk);
            oneDone();
        });
    });
}

function labelOf(token, tid) {
    // 0.6.57: the Minima dollar token by its id; any OTHER token whose name reads as it is named by its whole id
    if (tid && String(tid).toLowerCase() === "0x7d39745fbd29049be29850b55a18bf550e4d442f930f86266e34193d89042a90") return "MxUSD";
    var n = labelOfRaw(token, tid);
    return /^(mx)?usdt?$|^mxusd$/i.test(String(n).trim()) ? (tid || "") : n;
}
function labelOfRaw(token, tid) {
    if (typeof token === "string") return token;
    if (token && typeof token === "object" && token.name) {
        if (typeof token.name === "object") return token.name.ticker || token.name.name || tid || "";
        if (typeof token.name === "string") return token.name;
    }
    return tid || "";   // RULE 1: an unnamed token is named by its WHOLE id (no shortening helper: it once cut 8 hex + …)
}
function isFunded(p) { return p.reserveM && p.reserveT && decCmp(p.reserveM, "0") > 0 && decCmp(p.reserveT, "0") > 0; }

function done(pools) {
    SCANNING = false;   // scan pipeline complete (this is the single terminal for a fully-run scan)
    var funded = [];
    for (var i = 0; i < pools.length; i++) {
        var p = pools[i];
        if (!isFunded(p)) continue;
        funded.push(p);
        // Track-on-discovery REMOVED (parity with native 0.9.14) — it grew the tracked set and hence the `scripts`
        // reply without bound, until it overflows the 256 KB cap. Already-tracked pools stay visible; new pools
        // stay discoverable via their fresh Source-2 beacon (kept alive by keep-fresh + the gossip mesh).
    }
    // Reserve snapshots are not transaction evidence. ActivityChain queries actual pool transactions.
    maybeReannounceSvc(funded);
    maybeRefreshSvc();   // sources its own owned pools from pp_ownpools (no longer the discovered set)
    // Finish moving withdrawn funds OFF the owner payout addresses. Driven here, not from a screen: the old
    // page-side loop gave up after 8 tries 20 s apart and died with the tab, against coins that are not even
    // spendable until 3 blocks after the close confirms. Success is the address being EMPTY, read back — never
    // a forward reporting that it posted. See PoolMgr.collectDecide.
    // PoolMgr (poolmgr.js) and Store (store.js) exist where the host loads the whole engine (desktop); the MDS service
    // bundle (build.sh) holds neither, and the bare name threw a ReferenceError that ended every headless scan here.
    if (typeof PoolMgr !== "undefined" && PoolMgr && PoolMgr.collectSweep) PoolMgr.collectSweep(function () {});
}

// ---------------------------------------------------------------- Layer 5: background faded-beacon re-announce
function annKeySvc(opk, oadr, tok, kmin) { return (opk + "|" + oadr + "|" + tok + "|" + kmin).toLowerCase(); }

// ---------------------------------------------------------------- fund-safety shared primitives
//
// Native 0.9.22 added two app-wide protections: a serial signing gate and CoinLock. The MDS page and service
// are separate JS contexts, so coin reservations are held in SQL (`pp_coinlocks`) rather than a local map.
function sqlEsc(s) { return String(s || "").replace(/'/g, "''"); }
function lockTableSvc(cb) {
    MDS.sql("CREATE TABLE IF NOT EXISTS `pp_coinlocks` (`coinid` varchar(160) primary key, `ts` bigint)", function () { cb(); });
}
function pruneLocksSvc(cb) {
    lockTableSvc(function () { MDS.sql("DELETE FROM `pp_coinlocks` WHERE `ts`<" + (Date.now() - LOCK_TTL_MS), function () { cb(); }); });
}
function lockedMapSvc(cb) {
    pruneLocksSvc(function () {
        MDS.sql("SELECT `coinid` FROM `pp_coinlocks`", function (r) {
            var rows = (r && r.status && r.rows) ? r.rows : [], m = {}, i, id;
            for (i = 0; i < rows.length; i++) { id = rows[i].COINID || rows[i].coinid; if (id) m[String(id)] = true; }
            cb(m);
        });
    });
}
function releaseIdsSvc(ids, cb) {
    if (!ids || !ids.length) { if (cb) cb(); return; }
    var quoted = ids.map(function (id) { return "'" + sqlEsc(id) + "'"; }).join(",");
    MDS.sql("DELETE FROM `pp_coinlocks` WHERE `coinid` IN (" + quoted + ")", function () { if (cb) cb(); });
}
function reserveLocksSvc(coins, cb) {
    var ids = [], i;
    for (i = 0; i < (coins || []).length; i++) if (coins[i] && coins[i].coinid) ids.push(String(coins[i].coinid));
    if (!ids.length) { cb(true); return; }
    lockTableSvc(function () {
        var n = 0, now = Date.now(), claimed = [];
        (function one() {
            if (n >= ids.length) { cb(true); return; }
            var id = ids[n++];
            MDS.sql("INSERT INTO `pp_coinlocks` (`coinid`,`ts`) VALUES ('" + sqlEsc(id) + "'," + now + ")", function (r) {
                if (!r || r.status !== true) { releaseIdsSvc(claimed, function () { cb(false); }); return; }
                claimed.push(id);
                one();
            });
        })();
    });
}
// smallest=true (keep-fresh refresh): the SMALLEST coin that covers `need`, so a pass never ties up the wallet's big
// coins that AtomiX and other apps lock against. Otherwise the largest (re-announce, unchanged).
function bestMinimaCoinSvc(excludeLower, need, retried, cb, smallest) {
    MDS.cmd("coins relevant:true sendable:true tokenid:0x00" + (smallest ? " checkmempool:true" : ""), function (res) {
        var arr = (res && res.status === true && !res.pending && Array.isArray(res.response)) ? res.response : [];
        lockedMapSvc(function (locks) {
            if (!smallest) { choose(locks); return; }
            arr = arr.filter(function (c) {
                return c && c.spent === false && c.tokenid === "0x00" && /^0x[0-9a-fA-F]{64}$/.test(c.coinid)
                    && /^0x[0-9a-fA-F]{64}$/.test(c.address) && typeof c.amount === "string" && /^\d+(?:\.\d+)?$/.test(c.amount);
            });
            if (!arr.length) { cb(null); return; }
            PoolInputClaims.heldIds(arr.map(function (c) { return c.coinid; }), function (held) {
                if (!held) { cb(null); return; }
                held.forEach(function (id) { locks[id] = true; });
                choose(locks);
            });
        });
        function choose(locks) {
            var best = null, i, c;
            for (i = 0; i < arr.length; i++) {
                c = arr[i];
                if (!c) continue;
                if (excludeLower && excludeLower[(c.address || "").toLowerCase()]) continue;
                if (locks[String(c.coinid || "")] || locks[String(c.coinid || "").toLowerCase()]) continue;
                if (smallest) {
                    if (decCmp(c.amount, need) >= 0 && (!best || decCmp(c.amount, best.amount) < 0)) best = c;
                } else if (!best || decCmp(c.amount || "0", best.amount || "0") > 0) best = c;
            }
            if (!best || decCmp(best.amount || "0", need) < 0) { cb(null); return; }
            reserveLocksSvc([best], function (ok) {
                if (ok) { cb(best); return; }
                if (!retried) { bestMinimaCoinSvc(excludeLower, need, true, cb, smallest); return; }
                cb(null);
            });
        }
    });
}
function signLockTableSvc(cb) {
    MDS.sql("CREATE TABLE IF NOT EXISTS `pp_signlock` (`id` int primary key, `owner` varchar(160), `ts` bigint)", function () { cb(); });
}
function acquireGlobalSignLockSvc(owner, cb) {
    signLockTableSvc(function () {
        MDS.sql("DELETE FROM `pp_signlock` WHERE `ts`<" + (Date.now() - SIGN_LOCK_TTL_MS), function () {
            MDS.sql("INSERT INTO `pp_signlock` (`id`,`owner`,`ts`) VALUES (1,'" + sqlEsc(owner) + "'," + Date.now() + ")", function (r) {
                if (r && r.status === true) { cb(true); return; }
                if(typeof setTimeout!=="function"){cb(false);return;}
                setTimeout(function () { acquireGlobalSignLockSvc(owner, cb); }, SIGN_LOCK_RETRY_MS);
            });
        });
    });
}
function touchGlobalSignLockSvc(owner) {
    MDS.sql("UPDATE `pp_signlock` SET `ts`=" + Date.now() + " WHERE `id`=1 AND `owner`='" + sqlEsc(owner) + "'", function () {});
}
function releaseGlobalSignLockSvc(owner, cb) {
    MDS.sql("DELETE FROM `pp_signlock` WHERE `id`=1 AND `owner`='" + sqlEsc(owner) + "'", function () { if (cb) cb(); });
}
function scheduleSignWatchdogSvc() {
    clearSignWatchdogSvc();
    if(typeof setTimeout!=="function")return;
    SIGN_WATCHDOG = setTimeout(function () { SIGN_WATCHDOG = null; forceReleaseActiveSignSvc(); }, MAX_HOLD_MS);
}
function clearSignWatchdogSvc() { if (SIGN_WATCHDOG) { clearTimeout(SIGN_WATCHDOG); SIGN_WATCHDOG = null; } }
function submitSignSvc(chain) { SIGN_QUEUE.push(chain); if (!SIGNING) startNextSignSvc(); }
function startNextSignSvc() {
    clearSignWatchdogSvc();
    var next = SIGN_QUEUE.shift();
    if (!next) { SIGNING = false; return; }
    SIGNING = true; next();
}
function forceReleaseActiveSignSvc() {
    var active = ACTIVE_SIGN;
    if (!active) { startNextSignSvc(); return; }
    if (active.heartbeat) clearInterval(active.heartbeat);
    releaseGlobalSignLockSvc(active.owner, function () {
        if (ACTIVE_SIGN && ACTIVE_SIGN.owner === active.owner) ACTIVE_SIGN = null;
        startNextSignSvc();
    });
}
function finishSignSvc(cb, ok, owner, heartbeat) {
    if (!ACTIVE_SIGN || ACTIVE_SIGN.owner !== owner) { cb(ok); return; }
    clearSignWatchdogSvc();
    if (heartbeat) clearInterval(heartbeat);
    releaseGlobalSignLockSvc(owner, function () {
        if (ACTIVE_SIGN && ACTIVE_SIGN.owner === owner) ACTIVE_SIGN = null;
        startNextSignSvc();
        cb(ok);
    });
}
function checkPostSvc(txid, cmds, cb, current, stillOwned) {
    submitSignSvc(function () {
        var owner = "service_" + Date.now() + "_" + Math.floor(Math.random() * 0xffffff).toString(16);
        acquireGlobalSignLockSvc(owner, function (locked) {
            if(locked===false){startNextSignSvc();cb(false);return;}
            var heartbeat = typeof setInterval==="function" ? setInterval(function () { touchGlobalSignLockSvc(owner); }, SIGN_LOCK_HEARTBEAT_MS) : null;
            ACTIVE_SIGN = { owner: owner, heartbeat: heartbeat };
            scheduleSignWatchdogSvc();
            var guarded = current ? PoolRuntimeGuard.refreshCommands(txid, function () {
                return current() && ACTIVE_SIGN && ACTIVE_SIGN.owner === owner;
            }) : MDS.cmd;
            function command(q, next) {
                if (stillOwned && /^(?:txnsign|txnpost) /.test(q)) {
                    stillOwned(function (ok) {
                        if (!ok) { next({status:false, pending:false, error:"Pool ownership or signing state changed."}); return; }
                        guarded(q, next);
                    });
                } else guarded(q, next);
            }
            var ids=cmds.filter(function(q){return q.indexOf("txninput ")===0;}).map(function(q){var m=q.match(/coinid:(0x[0-9a-fA-F]+)/);return m?m[1]:"";});
            PoolInputClaims.check(ids,function(q,cb){MDS.cmd(q,cb);},function(available){if(!available){finishSignSvc(cb,false,owner,heartbeat);return;}
            runCmds(cmds, 0, function (okChain) {
                if (!okChain) { finishSignSvc(cb, false, owner, heartbeat); return; }
                MDS.cmd("txncheck id:" + txid, function (rc) {
                    var resp = rc ? rc.response : null, v = resp ? resp.valid : null;
                    if (!(v && truthy(v.scripts) && truthy(resp.validamounts) && truthy(v.mmrproofs))) { finishSignSvc(cb, false, owner, heartbeat); return; }
                        PoolInputClaims.post(ids,txid,function(saved){if(!saved){PoolInputClaims.release(ids,txid,function(){finishSignSvc(cb,false,owner,heartbeat);});return;}
                            command("txnpost id:"+txid,function(rp){var ok=!!(rp&&rp.status===true&&!rp.pending);
                                /* Refused by the node (status:false, not pending): nothing was broadcast, so free the inputs. */
                                if(rp&&rp.status===false&&!rp.pending){PoolInputClaims.release(ids,txid,function(){finishSignSvc(cb,false,owner,heartbeat);});return;}
                                // review 7 Nov (D-1, native 0.9.83): keep-fresh recreated the reserves — the saved hints follow them
                                if(ok){ReserveRecovery.rememberPosted(rp,function(){finishSignSvc(cb,true,owner,heartbeat);});return;}
                                // No answer or pending: it may have been broadcast. The inputs stay claimed until chain reads
                                // settle it (PoolInputClaims.sweepUnposted on later blocks); this pass ends without retrying.
                                MDS.log("PandaPools "+txid+": posted, outcome unknown: check Activity before retrying"+(rp&&rp.error?" ("+rp.error+")":"")+" — claimed inputs "+ids.join(", ")+" stay held until the chain settles it");
                                finishSignSvc(cb,false,owner,heartbeat);});
                        });
                });
            }, command);
            });
        });
    });
}

// GOSSIP: for EVERY funded pool this node knows (its own + any it has discovered) whose beacon has FADED
// from the recent window, post ONE fresh beacon — so a pool created on a now-offline node stays discoverable
// to strangers' fresh nodes while its creator is away. Any node that has discovered a pool helps keep it
// alive → self-healing mesh. Throttled to every 6h; shuffled + capped per run so many nodes don't all
// re-beacon the same pools. Owner-WALLET funded, change back, spends NO covenant coin (the pool address is
// excluded from funding) and adds NO owner signature (sign auto only) — safe to do for a stranger's pool.
// Assumes the dapp has WRITE access; on a read-only node the txncheck gate simply never posts. NEVER megammr.
function maybeReannounceSvc(funded) {
    var now = Date.now();
    if (now - lastAnnTs < REANN_MS) return;   // throttle
    lastAnnTs = now;                          // stamp NOW → one sweep per interval regardless of outcome
    MDS.cmd("block", function (bj) {
        var tip = (bj && bj.status && bj.response) ? (parseInt(bj.response.block) || 0) : 0;
        var faded = [];
        funded.forEach(function (p) {
            if (!p || !p.address || !p.opk || !p.oadr || !p.tok || !p.kmin || !isFunded(p)) return;   // funded only (never a closed pool)
            var k = annKeySvc(p.opk, p.oadr, p.tok, p.kmin);
            if (ANN_SVC[k]) return;                        // a re-announce already in flight
            var bcreated = PRESENT_BEACONS[k];
            // Re-announce if the beacon is ABSENT, or PROACTIVELY once it is older than REANNOUNCE_BLOCKS — BEFORE
            // it would leave the depth:1500 discovery window (so it never lapses on any node). Unknown tip → skip.
            if (bcreated && !(tip > 0 && (tip - bcreated) > REANNOUNCE_BLOCKS)) return;
            faded.push({ p: p, k: k });
        });
        if (!faded.length) return;
        shuffleArr(faded);
        if (faded.length > MAX_ANN_PER_RUN) faded = faded.slice(0, MAX_ANN_PER_RUN);
        faded.forEach(function (f) {
            ANN_SVC[f.k] = true;   // in-flight guard; CLEARED on failure below, and cleared in scan() when the beacon
                                   // reappears young — so a later re-fade re-announces.
            reannounceSvc({ address: f.p.address, opk: f.p.opk, oadr: f.p.oadr, tok: f.p.tok, kmin: f.p.kmin }, f.k);
        });
    });
}
function shuffleArr(a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } }

function reannounceSvc(p, key) {
    // On any failure, re-open the key so the NEXT sweep retries (a one-shot skip would defeat background upkeep).
    // On success, ANN_SVC[key] stays set until the beacon confirms back into the window (scan() clears it then).
    function giveUp(txid) { if (txid) MDS.cmd("txndelete id:" + txid, function () {}); delete ANN_SVC[key]; }
    var excl = {}; excl[p.address.toLowerCase()] = true; if (p.oadr) excl[p.oadr.toLowerCase()] = true;
    bestMinimaCoinSvc(excl, ANNOUNCE_DUST, false, function (best) {
        if (!best || decCmp(best.amount || "0", ANNOUNCE_DUST) < 0) { giveUp(null); return; }
        var txid = "ppannsvc_" + (Date.now()) + "_" + (++annCounter);
        var cmds = ["txncreate id:" + txid, "txninput id:" + txid + " coinid:" + best.coinid];
        cmds.push("txnoutput id:" + txid + " amount:" + ANNOUNCE_DUST + " address:" + SENTINEL + " storestate:true");
        var change = decSub(best.amount, ANNOUNCE_DUST);
        if (decCmp(change, "0") > 0) cmds.push("txnoutput id:" + txid + " amount:" + change + " address:" + best.address + " storestate:false");
        cmds.push("txnstate id:" + txid + " port:0 value:" + p.opk);
        cmds.push("txnstate id:" + txid + " port:1 value:" + VERSION_HEX);
        cmds.push("txnstate id:" + txid + " port:2 value:" + p.tok);
        cmds.push("txnstate id:" + txid + " port:3 value:" + p.oadr);
        cmds.push("txnstate id:" + txid + " port:4 value:" + p.opk);
        cmds.push("txnstate id:" + txid + " port:5 value:" + p.kmin);
        cmds.push("txnsign id:" + txid + " publickey:auto");   // funding coin only — no $OPK, no covenant coin
        cmds.push("txnbasics id:" + txid);
        checkPostSvc(txid, cmds, function (ok) {
            if (!ok) { giveUp(txid); return; }
            MDS.cmd("txndelete id:" + txid, function () {});   // posted → keep ANN_SVC[key] until the beacon reappears
        });
    });
}

// ---------------------------------------------------------------- KEEP-FRESH (background): recreate MY aging reserves
// For each of MY pools (pp_ownpools) whose reserves are aging toward the ~1700-block cascade edge, recreate them in
// place (owner grow-in-place, same amounts + a fresh beacon — an owner-signed deposit(0)) so they stay young and every
// light node keeps seeing + trading them. OWNER-ONLY (spends the covenant, needs $OPK) — unlike the node-wide beacon
// gossip. Mirrors native PoolRefresher / the page's maybeRefresh. Assumes WRITE access (like the bg re-announce);
// txncheck gate never posts on a read-only node. The page + service use separate in-context guards → at most a
// duplicate refresh whose double-spent inputs are rejected at consensus (fund-safe).
// Largest coin per leg at the covenant address = the true reserve (a dust coin can't masquerade); record the
// newest kept-coin block for the reserve age. Same selection as the discovery fund() — mirrors native fillReserves.
function fillReservesSvc(pool,j){
    if(!ReserveRecovery.fill(pool,j)||!ReserveRecovery.complete(pool))return false;
    pool.reserveM=PP.plain(pool.reserveM);pool.reserveT=PP.plain(pool.reserveT);return true;
}

/** Warn out loud before a pool goes dark. Mirrors native StrandingWatch (0.9.56). A pool whose reserves are
 *  not recreated falls into the megammr-only archive and vanishes from every light node including its owner's,
 *  and the users who need the warning are exactly the ones whose app has not been running — so this fires from
 *  the background service, not a screen. A quarantined pool is told to Withdraw, not Re-publish: keep-fresh
 *  refuses to sign for it, so Re-publish is a button that cannot work. */
function strandWatchSvc(p, age, held) {
    // Needs PoolMgr + Store (see done()); without them the old bare call threw inside the keep-fresh read, so on MDS no
    // reserve was ever refreshed headlessly. The graded stranding notice stays desktop-only; the MDS bundle (no PoolMgr,
    // no Store) still says ONCE per pool, through MDS.notify + pp_kv, that a HELD pool can never refresh itself.
    if (typeof PoolMgr === "undefined" || !PoolMgr || typeof Store === "undefined" || !Store) {
        if (held) heldNoticeSvc(p, age);
        return;
    }
    var level = PoolMgr.strandLevel(age);
    if (!level) return;                                   // healthy, or age unknown — never escalate on unknown
    var k = "strand_" + p.address.toLowerCase();
    Store.kvGet(k, function (raw) {
        var prev = {}; try { prev = raw ? JSON.parse(raw) : {}; } catch (e) { prev = {}; }
        var now = Date.now();
        if (!PoolMgr.strandShouldNotify(level, Number(prev.level || 0), Number(prev.at || 0), now)) return;
        var what = level === 3 ? "Pool about to become unrecoverable"
                 : level === 2 ? "Others can no longer find your pool"
                 : "Your pool needs PandaPools open";
        var how = held ? "Withdraw it — its signing state was never confirmed, so it cannot refresh itself."
                       : "Open PandaPools and Re-publish it.";
        // Guarded: this engine also runs inside the Desktop app, whose MDS shim is a small subset. An
        // unguarded call would throw here and take the whole keep-fresh pass down with it.
        var line = what + " (" + age + " blocks since its reserves were recreated). " + how + "  " + p.address;
        if (typeof MDS.notify === "function") MDS.notify(line); else MDS.log("[strand] " + line);
        Store.kvSet(k, JSON.stringify({ level: level, at: now }), function () {});
    });
}

/** MDS bundle: an own pool whose signing state is held/quarantined cannot be refreshed by keep-fresh, so it WILL age out
 *  of every light node unless the owner acts. Told once per pool (pp_kv `<64 hex address digits>`), address in full. */
function heldNoticeSvc(p, age) {
    // pp_kv.k is VARCHAR(64) on H2. Bare hex digits occupy their own key space among the named settings.
    var k = p.address.slice(2).toLowerCase();
    MDS.sql("SELECT v FROM pp_kv WHERE k='" + k + "'", function (r) {
        if (!r || r.status !== true || !Array.isArray(r.rows) || r.rows.length) return;   // told already, or unreadable (never spam)
        var line = "PandaPools: your pool cannot keep itself fresh — its owner signing state was never confirmed on this node"
            + (age > 0 ? " (" + age + " blocks since its reserves were recreated)" : "")
            + ". Open Pool recovery in PandaPools to check the pool and its signing state.  " + p.address;
        MDS.sql("INSERT INTO pp_kv (k, v) VALUES ('" + k + "','" + Date.now() + "')", function (w) {
            if (!w || w.status !== true) return;   // only notify once the once-marker is stored
            if (typeof MDS.notify === "function") MDS.notify(line);
            MDS.log("[strand] " + line);
        });
    });
}

// KEEP-FRESH driven from the DURABLE pp_ownpools recipes + a per-covenant reserve scan — NOT the general
// discovery set. So an owned pool is refreshed while it's still young enough even if the registry scan
// momentarily didn't surface it (a discovery hiccup no longer lets a pool silently age out). Mirrors native
// 0.9.14 PoolRefresher.refreshAgingFromScan reading OwnPoolStore. The refresh tx (refreshSvc) is unchanged.
function maybeRefreshSvc() {
    var now = Date.now();
    if (now - lastRefreshTs < REFRESH_MS) return;   // throttle
    lastRefreshTs = now;
    MDS.sql("SELECT * FROM pp_ownpools", function (r) {
        var recipes = (r && r.status && r.rows) ? r.rows : [];
        if (!recipes.length) return;   // not an LP node → nothing of mine to refresh
        MDS.cmd("block", function (bj) {
            var tip = (bj && bj.status && bj.response) ? (parseInt(bj.response.block) || 0) : 0;
            if (!tip) return;
            var t = Date.now(), pending = recipes.length, aging = [];
            function fire() {
                if (--pending > 0) return;
                if (!aging.length || (activeRefresh && (SIGNING || Date.now() < activeRefresh.until))) return;
                shuffleArr(aging);
                var p = aging[0];
                var attempt = {until:Date.now() + REFRESH_TTL_MS};
                activeRefresh = attempt;
                REFRESH_SVC[p.address.toLowerCase()] = Date.now();
                refreshSvc(p, attempt);
            }
            recipes.forEach(function (row) {
                var p = upkeepRecipe(row);
                if (!p) { fire(); return; }
                // A quarantined pool must NOT be refreshed (keep-fresh would have to sign for it) but it MUST
                // still be watched: it cannot self-heal, so it is the one most likely to strand.
                var held = row.SIGNING_UNVERIFIED !== 0 && row.SIGNING_UNVERIFIED !== "0";
                var a = p.address.toLowerCase();
                if (REFRESH_SVC[a] && (t - REFRESH_SVC[a]) < REFRESH_TTL_MS) { fire(); return; }   // already refreshing
                ReserveRecovery.readCurrent(p,function(j){
                    if(fillReservesSvc(p,j)){
                        var oldest=Math.min(p.reserveBlockM,p.reserveBlockT),age=oldest>0?tip-oldest:Infinity;
                        strandWatchSvc(p, oldest>0?tip-oldest:0, held);
                        if(!held&&age>REFRESH_BLOCKS)aging.push(p);
                        MDS.sql("UPDATE pp_ownpools SET lastcoinm='"+p.coinidM+"',lastcoint='"+p.coinidT+"' WHERE address='"+p.address.toLowerCase()+"'",function(){});
                    } else if (held && typeof PoolMgr === "undefined") {
                        heldNoticeSvc(p, 0);
                    }
                    fire();
                });
            });
        });
    });
}

function upkeepRecipe(row) {
    if (!row || truthy(row.RETIRED) || typeof row.ADDRESS !== "string" || !/^0x[0-9A-Fa-f]{64}$/.test(row.ADDRESS)
            || !PoolRuntimeGuard.poolParams(row.OPK, row.OADR, row.TOK, row.KMIN)) return null;
    // SQL stores lowercase addresses. The wallet's script lookup uses canonical hex.
    return {address:"0x" + row.ADDRESS.slice(2).toUpperCase(), opk:row.OPK, oadr:row.OADR, tok:row.TOK, kmin:row.KMIN,
        script:row.SCRIPT, coinidM:row.LASTCOINM || "", coinidT:row.LASTCOINT || ""};
}

// Only re-register a proven absent or explicitly untracked own row. Verify the script address before
// newscript (which replaces a wallet row), then verify the node actually enabled tracking.
function ensureOwnTrackedSvc(p, current, cb) {
    function correct(row) {
        return row && typeof row.address === "string" && row.address.toLowerCase() === p.address.toLowerCase() && row.simple === false;
    }
    MDS.cmd("scripts address:" + p.address, function (j) {
        if (!current() || !j || j.pending) { cb(false); return; }
        var row = j.status === true && j.response;
        if (correct(row) && (row.track === true || row.track === undefined)) { cb(true); return; }
        if (!(correct(row) && row.track === false) &&
                !(j.status === false && /(?:^|: )Script with that address not found$/.test(String(j.error || "")))) { cb(false); return; }
        var script = p.script || covScript(p.opk, p.oadr, p.tok, p.kmin);
        scriptCmd("runscript", script, function (r) {
            var parsed = r && r.status === true && !r.pending && r.response;
            if (!current() || !parsed || !truthy(parsed.parseok) || !parsed.script ||
                    String(parsed.script.address).toLowerCase() !== p.address.toLowerCase()) { cb(false); return; }
            scriptCmd("newscript trackall:true", script, function (w) {
                cb(!!w && w.status === true && !w.pending && correct(w.response) && w.response.track === true);
            });
        });
    });
}
function refreshSvc(p, attempt) {
    var a = p.address.toLowerCase();
    function current() { return activeRefresh === attempt && Date.now() < attempt.until; }
    function stillOwned(cb) {
        MDS.sql("SELECT * FROM pp_ownpools WHERE LOWER(address)='" + a + "'", function (r) {
            var row = r && r.status === true && r.rows && r.rows.length === 1 && r.rows[0];
            cb(!!row && (row.SIGNING_UNVERIFIED === 0 || row.SIGNING_UNVERIFIED === "0") && !truthy(row.RETIRED)
                && row.OPK === p.opk && row.OADR === p.oadr && row.TOK === p.tok && row.KMIN === p.kmin);
        });
    }
    function end(ok, txid) {
        if (activeRefresh === attempt) {
            activeRefresh = null;
            if (!ok) delete REFRESH_SVC[a];
        }
        if (txid) MDS.cmd("txndelete id:" + txid, function () {});
    }
    ensureOwnTrackedSvc(p, current, function (tracked) {
        if (!tracked || !current()) { end(false); return; }
        var excl = {}; excl[a] = true; if (p.oadr) excl[p.oadr.toLowerCase()] = true;
        bestMinimaCoinSvc(excl, ANNOUNCE_DUST, false, function (best) {
            if (!best || !current()) { end(false); return; }
            var tokArg = " tokenid:" + p.tok;
            var txid = "pprefsvc_" + (Date.now()) + "_" + (++refreshCounter);
            var cmds = ["txncreate id:" + txid];
            cmds.push("txninput id:" + txid + " coinid:" + p.coinidM);   // 0 pool MINIMA (even)
            cmds.push("txninput id:" + txid + " coinid:" + p.coinidT);   // 1 pool token  (odd)
            cmds.push("txninput id:" + txid + " coinid:" + best.coinid); // beacon dust funding
            // outputs 0/1 recreate the SAME reserves at the SAME address (owner grow branch; GTE holds at equality)
            cmds.push("txnoutput id:" + txid + " amount:" + p.reserveM + " address:" + p.address + " storestate:false");
            cmds.push("txnoutput id:" + txid + " amount:" + p.reserveT + " address:" + p.address + tokArg + " storestate:false");
            cmds.push("txnoutput id:" + txid + " amount:" + ANNOUNCE_DUST + " address:" + SENTINEL + " storestate:true");   // fresh beacon
            if (!RefreshAmount) RefreshAmount = Decimal.clone({ precision: 160, rounding: Decimal.ROUND_DOWN });
            var change = new RefreshAmount(best.amount).minus(ANNOUNCE_DUST).toFixed();
            if (decCmp(change, "0") > 0) cmds.push("txnoutput id:" + txid + " amount:" + change + " address:" + best.address + " storestate:false");
            cmds.push("txnstate id:" + txid + " port:0 value:" + p.opk);
            cmds.push("txnstate id:" + txid + " port:1 value:" + VERSION_HEX);
            cmds.push("txnstate id:" + txid + " port:2 value:" + p.tok);
            cmds.push("txnstate id:" + txid + " port:3 value:" + p.oadr);
            cmds.push("txnstate id:" + txid + " port:4 value:" + p.opk);
            cmds.push("txnstate id:" + txid + " port:5 value:" + p.kmin);
            cmds.push("txnsign id:" + txid + " publickey:auto");        // funding coin
            cmds.push("txnsign id:" + txid + " publickey:" + p.opk);    // owner grow branch
            cmds.push("txnbasics id:" + txid);
            checkPostSvc(txid, cmds, function (ok) { end(ok, txid); }, current, stillOwned);
        }, true);
    });
}

// sequential command runner — abort (cb false) on the first non-success (matches poolmgr.js runChain)
function runCmds(cmds, i, cb, command) {
    if(i>=cmds.length){cb(true);return;}
    function execute() {
        command(cmds[i], function (res) {
            if (!res || res.status !== true || res.pending) { cb(false); return; }
            runCmds(cmds, i+1, cb, command);
        });
    }
    if(cmds[i].indexOf("txnsign ")===0){
        var inputs=cmds.slice(0,i).filter(function(q){return q.indexOf("txninput ")===0;}).map(function(q){var m=q.match(/(?:^|\s)coinid:(0x[0-9a-fA-F]+)(?:\s|$)/);return m?m[1]:"";});
        var signer=cmds[i].match(/(?:^|\s)publickey:(auto|0x[0-9a-fA-F]+)(?:\s|$)/);
        ReserveRecovery.checkSignature(inputs,signer?signer[1]:"",function(error){if(error)cb(false);else execute();});
    }else execute();
}

// ---------------------------------------------------------------- GlobalFeed ingest (shares pp_feed / pp_kv)
function ingestFeed(pools) {
    var firstScan = !PRIMED;
    MDS.sql("SELECT v FROM pp_kv WHERE k='snap'", function (r) {
        var snap = {};
        if (r && r.status && r.rows && r.rows.length) { try { snap = JSON.parse(r.rows[0].V) || {}; } catch (e) { snap = {}; } }
        var seen = {}, seenCount = 0, now = Date.now(), inserts = [];
        for (var i = 0; i < pools.length; i++) {
            var p = pools[i];
            if (!isFunded(p)) continue;
            var addr = p.address.toLowerCase();
            seen[addr] = true; seenCount++;
            var prevEnc = snap[addr];
            var label = p.tokLabel || p.tok || "";
            var firstSeen = !SESSION_SEEN[addr];
            SESSION_SEEN[addr] = true;
            snap[addr] = encSnap(p.reserveM, p.reserveT, label, 0);   // fresh reading, miss reset
            if (firstSeen) {
                // First sighting this service session — never diff a snapshot that may predate a restart. A pool
                // with no persisted snapshot appearing AFTER the first scan is genuinely new → CREATE; the first
                // scan, or a pool carried over from a prior session, reseeds silently.
                if (!firstScan && prevEnc === undefined)
                    inserts.push({ pool: addr, label: label, kind: "CREATE", min: 1, m: p.reserveM, t: p.reserveT, price: "0", ts: now });
                continue;
            }
            var prev = decSnap(prevEnc);   // prevEnc is from THIS session → safe to diff
            if (!prev) continue;
            var cm = decCmp(p.reserveM, prev.m), ct = decCmp(p.reserveT, prev.t);
            if (cm > 0 && ct < 0) {                 // SWAP — MINIMA in, token out
                var dm1 = decSub(p.reserveM, prev.m), dt1 = decSub(prev.t, p.reserveT);
                inserts.push({ pool: addr, label: label, kind: "SWAP", min: 1, m: dm1, t: dt1, price: decDiv(dt1, dm1, 12), ts: now });
            } else if (cm < 0 && ct > 0) {          // SWAP — token in, MINIMA out
                var dm2 = decSub(prev.m, p.reserveM), dt2 = decSub(p.reserveT, prev.t);
                inserts.push({ pool: addr, label: label, kind: "SWAP", min: 0, m: dm2, t: dt2, price: decDiv(dt2, dm2, 12), ts: now });
            } else if (cm > 0 && ct > 0) {          // ADD — both reserves up
                inserts.push({ pool: addr, label: label, kind: "ADD", min: 1, m: decSub(p.reserveM, prev.m), t: decSub(p.reserveT, prev.t), price: "0", ts: now });
            } else if (cm < 0 && ct < 0) {          // WITHDRAW (partial) — both reserves down
                inserts.push({ pool: addr, label: label, kind: "WITHDRAW", min: 0, m: decSub(prev.m, p.reserveM), t: decSub(prev.t, p.reserveT), price: "0", ts: now });
            }
        }
        // Only a scan that actually saw pools consumes the "first scan", so a fully-EMPTY first scan (node
        // still connecting) can't make a pool first seen on scan 2 look brand-new. A partial first scan can
        // still emit one phantom CREATE for a pool it missed — display-only, fresh-install-only, matches native.
        if (seenCount > 0) PRIMED = true;
        // Vanished pools → a real close (reserves fully drained; a once-seen pool stays discoverable via its
        // tracked contract, so a vanish is a drain not a beacon-fade). 2-scan grace for a transient miss; skip
        // the whole pass on the first scan (no wipe) and on an all-empty scan (systemic hiccup, no mass-close).
        if (!firstScan && seenCount > 0) {
            for (var kk in snap) {
                if (!snap.hasOwnProperty(kk) || seen[kk]) continue;
                var s = decSnap(snap[kk]);
                if (!s) { delete snap[kk]; continue; }
                if (s.miss + 1 >= MISS_CLOSE) {
                    inserts.push({ pool: kk, label: s.label, kind: "WITHDRAW", min: 0, m: s.m, t: s.t, price: "0", ts: now });
                    delete snap[kk];
                } else {
                    snap[kk] = encSnap(s.m, s.t, s.label, s.miss + 1);   // grace: keep one more scan
                }
            }
        }
        saveSnap(snap);
        inserts.forEach(function (ev) {
            MDS.sql("INSERT INTO pp_feed (pool, tokenlabel, kind, minimain, minimaamt, tokenamt, price, ts) VALUES ('" +
                esc(ev.pool) + "','" + esc(ev.label) + "','" + ev.kind + "'," + ev.min + ",'" + esc(ev.m) + "','" + esc(ev.t) + "','" + esc(ev.price) + "'," + ev.ts + ")");
        });
        if (inserts.length) trimFeed();
    });
}
// Snapshot value = "m|t|miss|label" (label sanitized of '|'). Backward-compatible with the old "m|t" form.
function sanitizeLabel(l) { return String(l == null ? "" : l).split("|").join("/"); }
function encSnap(m, t, label, miss) { return m + "|" + t + "|" + miss + "|" + sanitizeLabel(label); }
function decSnap(enc) {
    if (enc === undefined || enc === null) return null;
    var parts = String(enc).split("|");
    if (parts.length < 2) return null;
    return { m: parts[0], t: parts[1], miss: parts.length > 2 ? (parseInt(parts[2], 10) || 0) : 0, label: parts.length > 3 ? parts.slice(3).join("|") : "" };
}
function saveSnap(snap) {
    var v = esc(JSON.stringify(snap));
    MDS.sql("DELETE FROM pp_kv WHERE k='snap'", function () { MDS.sql("INSERT INTO pp_kv (k, v) VALUES ('snap','" + v + "')"); });
}
function trimFeed() {
    MDS.sql("SELECT id FROM pp_feed ORDER BY id DESC LIMIT 1 OFFSET " + FEED_MAX, function (r) {
        if (r && r.status && r.rows && r.rows.length) MDS.sql("DELETE FROM pp_feed WHERE id <= " + (parseInt(r.rows[0].ID) || 0));
    });
}
function esc(v) { return String(v).replace(/'/g, "''"); }
