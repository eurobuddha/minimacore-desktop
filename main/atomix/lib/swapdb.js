/**
 * swapdb — durable swap state over MDS.sql (H2), a faithful port of native SwapDb.java. Two layers:
 *   (1) the TRUSTLESS idempotency core — `secrets` (every known preimage), an append-only `events` log keyed on
 *       the hashlock (HTLC_STARTED/CPTXN_SENT/CPTXN_COLLECT/CPTXN_EXPIRED), and `myhtlc` (what I requested when I
 *       initiated, so on collect I re-verify the counterparty locked the right amount/token before revealing);
 *   (2) a UX projection — `swaps` (one resumable card per swap) + `market_trades` (the network-wide observed
 *       price feed — written ONLY by the service-side AX.market collector; the page just reads it).
 * The engine's guards read these so a restart never double-locks or double-claims. All calls are async (MDS.sql is
 * callback-based); every cb is cb(err[, value]). Column names come back UPPERCASE from H2. Attaches to AX.swapdb.
 * Requires AX.mds. Depends on Date.now() for timestamps (available under MDS Rhino, unlike the workflow sandbox).
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var M = AX.mds;

    // ---- event names (verbatim from native SwapDb / upstream sql.js) ----
    var EV_STARTED = 'HTLC_STARTED', EV_CPSENT = 'CPTXN_SENT', EV_COLLECT = 'CPTXN_COLLECT', EV_EXPIRED = 'CPTXN_EXPIRED';
    // MDS-only (backport to native): a counterparty amount/token MISMATCH is logged as its own event — native logs
    // EV_COLLECT here, and since the claim gates on haveCollect, ONE hostile dust coin carrying a victim's active
    // hash permanently poisons the REAL claim (mutual-refund grief). EV_MISMATCH never gates anything.
    var EV_MISMATCH = 'CPTXN_MISMATCH';
    var EV_MINIMA_CLAIM_SUBMITTED = 'MINIMA_CLAIM_SUBMITTED', EV_MINIMA_REFUND_SUBMITTED = 'MINIMA_REFUND_SUBMITTED';
    var EV_SECRET_OUT = 'SECRET_REVEALED';   // initiator: my secret went out in a claim/withdraw (the reveal margin no longer applies)
    // A claim/refund attempt the node refused — note = the reason (one row per distinct reason). Never gates
    // anything; it exists so a failing settlement is VISIBLE while there is still time to act.
    var EV_MINIMA_CLAIM_FAILED = 'MINIMA_CLAIM_FAILED', EV_MINIMA_REFUND_FAILED = 'MINIMA_REFUND_FAILED';
    // Terminal: the counterparty took the leg I paid and reclaimed theirs — nothing left to claim. Written once,
    // with the plain-language reason as its note, when a swap is finalised as lost (settle.finalizeMinimaLost /
    // finalizeEthLost). 2026-09-15: such a row read "claiming" for two days.
    var EV_LOST = 'SWAP_LOST';
    // my own lock never landed (note = evidence; native SwapDb): ETH — two endpoints showed no contract past timelock + 1h
    // (token 'ETH'); Minima (0.1.78, token 'minima') — the node refused the send, or two deep reads of both HTLC addresses
    // showed no coin past timelock + 72 blocks. The name predates the Minima use and is kept (stored rows, native parity).
    var EV_NEVER_LOCKED = 'ETH_NEVER_LOCKED';
    // 0.1.83: a responder's USDT counter-leg broadcast whose answer was lost (it MAY be on chain): token 'ETH:<usdt>',
    // amount = the nonce it was signed with, note = its tx hash. The row stays (it dedups a second lock) until the
    // contract reads back (CPTXN_SENT) or two endpoints prove the nonce used with no contract (re-lock / never locked).
    var EV_CPTRY = 'CPTXN_TRY';
    // Swap-status visibility (native 0.1.84 SwapDb, SAME strings). Live 2026-10-26: a maker declined a buy in
    // silence and the taker saw "started" for two hours. None of these gates anything — display + dedupe only.
    var EV_TAKE_SENT = 'TAKE_SENT';        // taker: buy handshake sent (note = maker comms id)
    var EV_MAKER_NOTICE = 'MAKER_NOTICE';  // taker: sealed notice from that maker (note = state|reason)
    var EV_DECLINED = 'BUY_DECLINED';      // maker: why I did not lock (note = reason)
    var EV_TIMEOUT = 'MAKER_TIMEOUT';      // taker: the maker's respond-by deadline passed
    var EV_REFUND_SENT = 'REFUND_SENT';    // taker: my ETH refund broadcast (note = tx hash)
    // ---- UX swap status ----
    var ST_STARTED = 'STARTED', ST_LOCKED = 'LOCKED', ST_CLAIMING = 'CLAIMING',
        ST_COMPLETE = 'COMPLETE', ST_REFUNDED = 'REFUNDED', ST_ERROR = 'ERROR';
    // ---- market-trade status (network price feed) ----
    var MT_OPEN = 'OPEN', MT_EXECUTED = 'EXECUTED', MT_REFUNDED = 'REFUNDED';

    function now() { return Date.now(); }
    /** Normalise a hashlock for keys: lower-case, strip 0x — so 0x-prefixed and bare forms collide to one row. */
    function norm(h) { if (h == null) return ''; var s = String(h).trim().toLowerCase(); return s.indexOf('0x') === 0 ? s.slice(2) : s; }
    function esc(s) { return M.esc(s == null ? '' : s); }
    /** A number safe to inline into SQL (finite → its decimal form, else 0) — never lets NaN/'' corrupt a query. */
    function num(n) { var v = Number(n); return isFinite(v) ? String(v) : '0'; }
    function sqlErr(r) { return (r && r.status) ? null : new Error('sql failed: ' + (r && r.error)); }
    function rows(r) { return (r && r.rows) ? r.rows : []; }

    // Run a write, report only the error. Run a read, hand back rows.
    function write(q, cb) { M.sql(q, function (r) { cb && cb(sqlErr(r)); }); }
    function read(q, cb) { M.sql(q, function (r) { var e = sqlErr(r); cb(e, e ? [] : rows(r)); }); }

    // ================= schema =================
    function init(cb) {
        var ddl = [
            "CREATE TABLE IF NOT EXISTS `secrets` (`hash` varchar(200) NOT NULL PRIMARY KEY, `secret` text NOT NULL, `added` bigint)",
            "CREATE TABLE IF NOT EXISTS `events` (`id` bigint auto_increment PRIMARY KEY, `hash` varchar(200), `event` varchar(60), `token` text, `amount` text, `txnhash` text, `eventdate` bigint)",
            "CREATE INDEX IF NOT EXISTS `idx_events_hash` ON `events`(`hash`)",
            "CREATE TABLE IF NOT EXISTS `myhtlc` (`hash` varchar(200) NOT NULL PRIMARY KEY, `reqamount` text, `token` text, `eventdate` bigint)",
            "CREATE TABLE IF NOT EXISTS `swaps` (`hash` varchar(200) NOT NULL PRIMARY KEY, `role` varchar(20), `direction` varchar(40), " +
                "`selltoken` varchar(40), `sellamount` text, `buytoken` varchar(40), `buyamount` text, `counterparty` text, " +
                "`status` varchar(20), `contractid` varchar(200), `mytimelock` bigint, `mylegminima` int, `created` bigint, `updated` bigint, " +
                // The coin WE locked. A refund must never depend on rediscovering it: `coins depth:` walks back
                // a fixed number of blocks, so a lock ages out of view and the engine can then never refund it,
                // because finding it was a precondition of refunding it. (native 0.1.68)
                "`mycoinid` varchar(200), `mycoinamount` text, `mycointoken` varchar(200), `mycoinowner` text)",
            "CREATE TABLE IF NOT EXISTS `market_trades` (`coinid` varchar(200) NOT NULL PRIMARY KEY, `hash` varchar(200), " +
                "`price` double, `size_minima` text, `req_amount` text, `req_token` text, `owner` text, `receiver` text, " +
                "`created_block` bigint, `timelock` bigint, `observed_at` bigint, `status` varchar(20), `secret` text, " +
                "`tokenid` varchar(200))"
        ];
        // Existing stores predate `tokenid` — add it, then back-attribute the untagged rows ONCE by price band.
        // A heuristic, but a wide one: the dollar market is pegged at parity (~1.00) while MINIMA trades around
        // 0.004, ~200x apart, so 0.5 sits in empty space between them. Display only — no fund decision reads it.
        //
        // These are BEST-EFFORT and run in their own pass: flow.each ABORTS on the first error, and on every
        // boot after the first the ALTER fails with "duplicate column" — which is the SUCCESS case, not a
        // failure. Letting that abort the chain would kill engine boot forever. Plain ADD COLUMN, no
        // "IF NOT EXISTS": that clause is H2-only and SQLite (the desktop shim runs this same engine) rejects
        // it outright with a syntax error, so the H2-only spelling broke boot on desktop.
        var migrations = [
            "ALTER TABLE `swaps` ADD COLUMN `mycoinid` varchar(200)",
            "ALTER TABLE `swaps` ADD COLUMN `mycoinamount` text",
            "ALTER TABLE `swaps` ADD COLUMN `mycointoken` varchar(200)",
            "ALTER TABLE `swaps` ADD COLUMN `mycoinowner` text",
            "ALTER TABLE `market_trades` ADD COLUMN `tokenid` varchar(200)",
            "UPDATE `market_trades` SET `tokenid` = CASE WHEN `price` >= 0.5 THEN '" + AX.trading.USDT_TOKENID +
                "' ELSE '" + AX.trading.MINIMA_TOKENID + "' END WHERE `tokenid` IS NULL OR `tokenid` = ''"
        ];
        // Serialise the DDL — H2 dislikes some concurrent DDL, and a table must exist before its index.
        AX.flow.each(ddl, function (stmt, i, next) { write(stmt, next); }, function (err) {
            if (err) return cb && cb(err);
            AX.flow.each(migrations, function (stmt, i, next) { write(stmt, function () { next(); }); },
                function () { ensureResid(function () { cb && cb(null); }); });
        });
    }

    // ================= secrets =================
    /** Store a preimage for its hashlock — ATOMIC + idempotent + never-overwrite: a single INSERT…WHERE NOT EXISTS
     *  so a concurrent re-insert can't PK-throw and an existing (first-written) secret is never clobbered. cb(err).
     *  Fund-safety: the preimage is the only thing that can claim MY leg, so first-write-wins is mandatory. */
    function insertSecret(hash, secret, cb) {
        if (!hash || !secret) return cb(null);
        var h = esc(norm(hash));
        write("INSERT INTO `secrets` (`hash`,`secret`,`added`) SELECT '" + h + "','" + esc(secret) + "'," + now() +
            " WHERE NOT EXISTS (SELECT 1 FROM `secrets` WHERE `hash`='" + h + "')", cb);
    }
    function getSecret(hash, cb) {
        read("SELECT `secret` FROM `secrets` WHERE `hash`='" + esc(norm(hash)) + "' LIMIT 1", function (e, rs) {
            if (e) return cb(e);
            cb(null, rs.length ? rs[0].SECRET : null);
        });
    }

    // ================= event log =================
    function logEvent(hash, event, token, amount, txnhash, cb) {
        write("INSERT INTO `events` (`hash`,`event`,`token`,`amount`,`txnhash`,`eventdate`) VALUES ('" +
            esc(norm(hash)) + "','" + esc(event) + "','" + esc(token) + "','" + esc(amount) + "','" + esc(txnhash) + "'," + now() + ")", cb);
    }
    function hasEvent(hash, event, cb) {
        read("SELECT 1 AS X FROM `events` WHERE `hash`='" + esc(norm(hash)) + "' AND `event`='" + esc(event) + "' LIMIT 1",
            function (e, rs) { cb(e, !e && rs.length > 0); });
    }
    function getEvents(hash, cb) {
        read("SELECT `event`,`token`,`amount`,`txnhash`,`eventdate` FROM `events` WHERE `hash`='" + esc(norm(hash)) + "' ORDER BY `eventdate` DESC",
            function (e, rs) {
                if (e) return cb(e);
                cb(null, rs.map(function (r) { return { event: r.EVENT, token: r.TOKEN, amount: r.AMOUNT, note: r.TXNHASH, date: Number(r.EVENTDATE) }; }));
            });
    }

    /** Every swap-status event in ONE query, newest first, grouped: { normHash: [{event, note, date}] }. The
     *  Activity cards need them for every shown swap; one SELECT beats one getEvents per row per refresh. */
    function statusEvents(cb) {
        read("SELECT `hash`,`event`,`txnhash`,`eventdate` FROM `events` WHERE `event` IN ('" + [EV_STARTED, EV_TAKE_SENT,
            EV_MAKER_NOTICE, EV_TIMEOUT, EV_REFUND_SENT, EV_NEVER_LOCKED].join("','") + "') ORDER BY `eventdate` DESC", function (e, rs) {
            var out = {};
            rs.forEach(function (r) { var k = norm(r.HASH); (out[k] = out[k] || []).push({ event: r.EVENT, note: r.TXNHASH, date: Number(r.EVENTDATE) }); });
            cb(e, out);
        });
    }

    // ================= myhtlc (what I requested when initiating) =================
    function insertMyHtlc(hash, reqAmount, reqToken, cb) {
        write("MERGE INTO `myhtlc` (`hash`,`reqamount`,`token`,`eventdate`) KEY(`hash`) VALUES ('" +
            esc(norm(hash)) + "','" + esc(reqAmount) + "','" + esc(reqToken) + "'," + now() + ")", cb);
    }
    /** {reqAmount, reqToken} for an initiated swap, or null if I did not start this HTLC. */
    function getRequest(hash, cb) {
        read("SELECT `reqamount`,`token` FROM `myhtlc` WHERE `hash`='" + esc(norm(hash)) + "' LIMIT 1", function (e, rs) {
            if (e) return cb(e);
            cb(null, rs.length ? { reqAmount: rs[0].REQAMOUNT, reqToken: rs[0].TOKEN } : null);
        });
    }

    // ================= swaps (UX projection) =================
    function upsertSwap(s, cb) {
        if (!s.created) s.created = now();
        write("MERGE INTO `swaps` (`hash`,`role`,`direction`,`selltoken`,`sellamount`,`buytoken`,`buyamount`," +
            "`counterparty`,`status`,`contractid`,`mytimelock`,`mylegminima`,`created`,`updated`) KEY(`hash`) VALUES ('" +
            esc(norm(s.hash)) + "','" + esc(s.role) + "','" + esc(s.direction) + "','" + esc(s.sellToken) + "','" + esc(s.sellAmount) + "','" +
            esc(s.buyToken) + "','" + esc(s.buyAmount) + "','" + esc(s.counterparty) + "','" + esc(s.status) + "','" + esc(s.contractId) + "'," +
            num(s.myTimelock) + "," + (s.myLegIsMinima ? 1 : 0) + "," + num(s.created) + "," + now() + ")", cb);
    }
    /** 0.1.92 (T2) needs `swaps.resid`, the USDT reservation's owner id. F3 (0.1.93): it is not a best-effort migration:
     *  added if missing, then CHECKED by reading it. While it cannot be read, every USDT reservation is refused with the
     *  reason (nothing is locked) and the next one tries to add it again; init says so loudly but lets the rest run.
     *  cb(err|null). */
    var residOk = false;
    function ensureResid(cb) {
        if (residOk) return cb(null);
        write("ALTER TABLE `swaps` ADD COLUMN `resid` varchar(80)", function () {   // fails harmlessly when it exists
            read("SELECT `resid` FROM `swaps` WHERE 1=0", function (e) {
                if (!e) { residOk = true; return cb(null); }
                var me = new Error('the swaps table has no usable `resid` column (' + e.message + '): USDT locks are refused until it is added; it is tried again on the next one');
                try { g.MDS.log('[AtomiX] SCHEMA ERROR — ' + me.message); } catch (x) { }
                cb(me);
            });
        });
    }
    /** Re-review N3 (0.1.91): a reservation row is only ever INSERTED, never written over: one statement that writes
     *  nothing when a row for this hash exists (another attempt owns it) or, with cond (mdsw.usdtLockHeldSql), when this
     *  context no longer holds the USDT lease. s.resId is the attempt's unique owner id (0.1.92, T2: it was `created`,
     *  which two contexts can share): the row is read back, and cb(err, mine) says whether the row stored is THIS
     *  attempt's. */
    function insertSwapIfAbsent(s, cond, cb) {
        var h = esc(norm(s.hash));
        if (!residOk) return ensureResid(function (eS) { if (eS) return cb(eS, false); insertSwapIfAbsent(s, cond, cb); });
        var put = function (q) { write(q, function (eW) { getSwap(s.hash, function (eR, got) { cb(eW || eR || null, !eW && !eR && !!got && !!s.resId && got.resId === s.resId); }); }); };
        put("INSERT INTO `swaps` (`hash`,`role`,`direction`,`selltoken`,`sellamount`,`buytoken`,`buyamount`," +
            "`counterparty`,`status`,`contractid`,`mytimelock`,`mylegminima`,`created`,`updated`,`resid`) SELECT '" +
            h + "','" + esc(s.role) + "','" + esc(s.direction) + "','" + esc(s.sellToken) + "','" + esc(s.sellAmount) + "','" +
            esc(s.buyToken) + "','" + esc(s.buyAmount) + "','" + esc(s.counterparty) + "','" + esc(s.status) + "','" + esc(s.contractId) + "'," +
            num(s.myTimelock) + "," + (s.myLegIsMinima ? 1 : 0) + "," + num(s.created) + "," + now() + ",'" + esc(s.resId) + "'" +
            " WHERE NOT EXISTS (SELECT 1 FROM `swaps` WHERE `hash`='" + h + "')" + (cond || ''));
    }
    /**
     * Remember the coin WE locked, the first time the engine sees it on-chain.
     *
     * Refunding our own lock must never depend on rediscovering it. `coins depth:` is a fixed walk back from
     * the tip, so a lock ages out of view (256 blocks on the hot path, 1024 on the expired sweep) and from
     * then on the engine cannot refund it, because it cannot find it. Live 2026-10-01: a 26.99025 MxUSD lock
     * 1,304 blocks old, provably unspent in the archive, invisible to the app and reported as "spent/claimed"
     * purely because the scan was empty. These four values are everything htlc.refund() needs.
     *
     * Write-once (`WHERE mycoinid IS NULL OR mycoinid=''`): the first sighting wins, so a later, worse scan
     * can never overwrite a good record. (native 0.1.68)
     */
    function rememberLockCoin(hash, coinid, amount, tokenid, owner, cb) {
        if (!hash || !coinid) return cb && cb(null);
        write("UPDATE `swaps` SET `mycoinid`='" + esc(coinid) + "',`mycoinamount`='" + esc(amount) +
            "',`mycointoken`='" + esc(tokenid) + "',`mycoinowner`='" + esc(owner) +
            "' WHERE `hash`='" + esc(norm(hash)) + "' AND (`mycoinid` IS NULL OR `mycoinid`='')",
            function () { cb && cb(null); });   // best-effort: never let bookkeeping break the settlement pass
    }

    /** The remembered lock coin in the shape htlc.refund() consumes, or null if we never saw it. */
    function rememberedLockCoin(hash, cb) {
        if (!hash) return cb(null, null);
        read("SELECT `mycoinid`,`mycoinamount`,`mycointoken`,`mycoinowner`,`mytimelock` FROM `swaps` WHERE `hash`='" +
            esc(norm(hash)) + "' LIMIT 1", function (e, rs) {
            if (e) return cb(e, null);   // 0.1.78: a failed read is not "never recorded" (the never-locked rule needs the difference)
            if (!rs.length || !rs[0].MYCOINID) return cb(null, null);
            var r = rs[0];
            cb(null, {
                coinid: r.MYCOINID,
                // BOTH fields, matching a real coin: a token coin carries amount (raw, token-scaled) AND
                // tokenamount (the human value). coinAmount prefers tokenamount, which is what we stored.
                tokenamount: r.MYCOINAMOUNT,
                amount: r.MYCOINAMOUNT,
                tokenid: r.MYCOINTOKEN,
                // Port 3 is carried so this coin is valid for checkExpiredMinima too, which drops a coin whose
                // timelock will not parse — silently, which is the very failure this record exists to prevent.
                state: [{ port: 0, data: r.MYCOINOWNER },
                        { port: 3, data: String(Number(r.MYTIMELOCK)) },
                        { port: 5, data: norm(hash) }]
            });
        });
    }

    function setSwapStatus(hash, status, cb) {
        write("UPDATE `swaps` SET `status`='" + esc(status) + "',`updated`=" + now() + " WHERE `hash`='" + esc(norm(hash)) + "'", cb);
    }
    function setSwapContractId(hash, contractId, cb) {
        write("UPDATE `swaps` SET `contractid`='" + esc(contractId) + "',`updated`=" + now() + " WHERE `hash`='" + esc(norm(hash)) + "'", cb);
    }
    function readSwap(r) {
        return {
            hash: r.HASH, role: r.ROLE, direction: r.DIRECTION,
            sellToken: r.SELLTOKEN, sellAmount: r.SELLAMOUNT, buyToken: r.BUYTOKEN, buyAmount: r.BUYAMOUNT,
            counterparty: r.COUNTERPARTY, status: r.STATUS, contractId: r.CONTRACTID,
            myTimelock: Number(r.MYTIMELOCK), myLegIsMinima: Number(r.MYLEGMINIMA) !== 0,
            created: Number(r.CREATED), updated: Number(r.UPDATED), resId: r.RESID == null ? '' : String(r.RESID)
        };
    }
    function getSwap(hash, cb) {
        read("SELECT * FROM `swaps` WHERE `hash`='" + esc(norm(hash)) + "' LIMIT 1", function (e, rs) {
            cb(e, e ? null : (rs.length ? readSwap(rs[0]) : null));
        });
    }
    /** Remove a swap row — release a record-before-broadcast reservation whose lock PROVABLY never broadcast. Never
     *  call for a lock that may have landed. */
    function deleteSwap(hash, cb) { write("DELETE FROM `swaps` WHERE `hash`='" + esc(norm(hash)) + "'", cb); }
    /** Re-review N3 (0.1.91), T2 (0.1.92): delete the row only while it is still reservation `resId` (compare-and-
     *  delete on the unique owner id; '' = a row written by no reservation, i.e. before 0.1.92). */
    function deleteSwapIf(hash, resId, cb) {
        write("DELETE FROM `swaps` WHERE `hash`='" + esc(norm(hash)) + "' AND " + (resId ? "`resid`='" + esc(resId) + "'" : "(`resid` IS NULL OR `resid`='')"), cb);
    }
    function allSwaps(cb) {
        read("SELECT * FROM `swaps` ORDER BY `created` DESC", function (e, rs) { cb(e, e ? [] : rs.map(readSwap)); });
    }
    /** Hashes of swaps not yet finished — the set the watcher still cares about (for secret matching). */
    function activeHashes(cb) {
        read("SELECT `hash` FROM `swaps` WHERE `status` NOT IN ('" + ST_COMPLETE + "','" + ST_REFUNDED + "','" + ST_ERROR + "')",
            function (e, rs) { cb(e, e ? [] : rs.map(function (r) { return r.HASH; })); });
    }

    // ================= market_trades (network-wide history from on-chain HTLC locks) =================
    /** Record/refresh an observed open lock (keyed by coinid); never downgrades a terminal row back to OPEN. */
    function upsertOpenTrade(t, cb) {
        if (!t.coinid) return cb && cb(null);
        // INSERT-if-absent (H2): a terminal row keeps its status; observed_at stays first-seen.
        write("INSERT INTO `market_trades` (`coinid`,`hash`,`price`,`size_minima`,`req_amount`,`req_token`,`owner`," +
            "`receiver`,`created_block`,`timelock`,`observed_at`,`status`,`tokenid`) SELECT '" + esc(t.coinid) + "','" + esc(norm(t.hash)) + "'," +
            num(t.price) + ",'" + esc(t.sizeMinima) + "','" + esc(t.reqAmount) + "','" + esc(t.reqToken) + "','" + esc(t.owner) + "','" +
            esc(t.receiver) + "'," + num(t.createdBlock) + "," + num(t.timelock) + "," + now() + ",'" + MT_OPEN +
            "','" + esc(t.tokenId || '') + "' WHERE NOT EXISTS (SELECT 1 FROM `market_trades` WHERE `coinid`='" + esc(t.coinid) + "')", cb);
    }
    function readTrade(r) {
        return {
            coinid: r.COINID, hash: r.HASH, price: Number(r.PRICE), sizeMinima: r.SIZE_MINIMA,
            reqAmount: r.REQ_AMOUNT, reqToken: r.REQ_TOKEN, owner: r.OWNER, receiver: r.RECEIVER,
            createdBlock: Number(r.CREATED_BLOCK), timelock: Number(r.TIMELOCK), observedAt: Number(r.OBSERVED_AT),
            status: r.STATUS, secret: r.SECRET, tokenId: r.TOKENID
        };
    }
    /** Trades still OPEN in ONE market. The token scope is MANDATORY, not a nicety: the scan that feeds the
     *  reconcile is itself token-filtered, so an unscoped read handed the collector the OTHER currency's open
     *  locks — absent from the scan through no fault of their own — and it duly marked every one of them
     *  EXECUTED or REFUNDED. */
    function openTrades(tokenId, cb) {
        read("SELECT * FROM `market_trades` WHERE `status`='" + MT_OPEN + "' AND `tokenid`='" + esc(tokenId || '') + "'",
            function (e, rs) { cb(e, e ? [] : rs.map(readTrade)); });
    }
    function markTradeExecuted(coinid, secret, cb) {
        var set = "`status`='" + MT_EXECUTED + "'" + (secret ? ",`secret`='" + esc(secret) + "'" : "");
        write("UPDATE `market_trades` SET " + set + " WHERE `coinid`='" + esc(coinid) + "'", cb);
    }
    function markTradeRefunded(coinid, cb) {
        write("UPDATE `market_trades` SET `status`='" + MT_REFUNDED + "' WHERE `coinid`='" + esc(coinid) + "'", cb);
    }
    /** The observed on-chain lock for ONE hashlock (the counterparty's leg as the market collector saw it) — its
     *  BLOCK timelock is what decides whether that leg can already have been refunded. Null when never observed. */
    function tradeByHash(hash, cb) {
        read("SELECT * FROM `market_trades` WHERE `hash`='" + esc(norm(hash)) + "' ORDER BY `created_block` DESC LIMIT 1",
            function (e, rs) { cb(e, (!e && rs && rs.length) ? readTrade(rs[0]) : null); });
    }
    /** Recent trades in ONE market (any status), newest first. */
    function recentTrades(limit, tokenId, cb) {
        read("SELECT * FROM `market_trades` WHERE `tokenid`='" + esc(tokenId || '') +
            "' ORDER BY `created_block` DESC, `observed_at` DESC LIMIT " + num(limit),
            function (e, rs) { cb(e, e ? [] : rs.map(readTrade)); });
    }
    /** Executed prints for ONE market's chart, oldest→newest so a line plots left-to-right. */
    function executedTrades(limit, tokenId, cb) {
        read("SELECT * FROM (SELECT * FROM `market_trades` WHERE `status`='" + MT_EXECUTED + "' AND `tokenid`='" +
            esc(tokenId || '') + "' ORDER BY `created_block` DESC LIMIT " +
            num(limit) + ") ORDER BY `created_block` ASC", function (e, rs) { cb(e, e ? [] : rs.map(readTrade)); });
    }

    AX.swapdb = {
        EV_MINIMA_CLAIM_SUBMITTED: EV_MINIMA_CLAIM_SUBMITTED, EV_SECRET_OUT: EV_SECRET_OUT, EV_MINIMA_REFUND_SUBMITTED: EV_MINIMA_REFUND_SUBMITTED,
        EV_MINIMA_CLAIM_FAILED: EV_MINIMA_CLAIM_FAILED, EV_MINIMA_REFUND_FAILED: EV_MINIMA_REFUND_FAILED,
        EV_LOST: EV_LOST, EV_NEVER_LOCKED: EV_NEVER_LOCKED, EV_CPTRY: EV_CPTRY,
        EV_TAKE_SENT: EV_TAKE_SENT, EV_MAKER_NOTICE: EV_MAKER_NOTICE, EV_DECLINED: EV_DECLINED, EV_TIMEOUT: EV_TIMEOUT, EV_REFUND_SENT: EV_REFUND_SENT,
        EV_STARTED: EV_STARTED, EV_CPSENT: EV_CPSENT, EV_COLLECT: EV_COLLECT, EV_EXPIRED: EV_EXPIRED, EV_MISMATCH: EV_MISMATCH,
        ST_STARTED: ST_STARTED, ST_LOCKED: ST_LOCKED, ST_CLAIMING: ST_CLAIMING, ST_COMPLETE: ST_COMPLETE, ST_REFUNDED: ST_REFUNDED, ST_ERROR: ST_ERROR,
        MT_OPEN: MT_OPEN, MT_EXECUTED: MT_EXECUTED, MT_REFUNDED: MT_REFUNDED,
        init: init, norm: norm,
        insertSecret: insertSecret, getSecret: getSecret,
        logEvent: logEvent, hasEvent: hasEvent, getEvents: getEvents, statusEvents: statusEvents,
        insertMyHtlc: insertMyHtlc, getRequest: getRequest,
        upsertSwap: upsertSwap, insertSwapIfAbsent: insertSwapIfAbsent, setSwapStatus: setSwapStatus, setSwapContractId: setSwapContractId,
        rememberLockCoin: rememberLockCoin, rememberedLockCoin: rememberedLockCoin,
        hasStore: function () { return !!(M && g.MDS && typeof g.MDS.sql === 'function'); }, getSwap: getSwap, deleteSwap: deleteSwap, deleteSwapIf: deleteSwapIf, allSwaps: allSwaps, activeHashes: activeHashes,
        upsertOpenTrade: upsertOpenTrade, openTrades: openTrades, tradeByHash: tradeByHash, markTradeExecuted: markTradeExecuted,
        markTradeRefunded: markTradeRefunded, recentTrades: recentTrades, executedTrades: executedTrades
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
