/**
 * settle — the TAKER settlement engine (service.js poll cycle), a faithful port of native SwapEngine's poll()
 * taker paths. On each NEWBLOCK it drives MY in-flight swaps to a terminal state:
 *   • BUY  (myLegIsMinima=false): I locked USDT on ETH; the maker locks mxUSDT on Minima to me → I CLAIM the
 *     Minima leg with my secret (reveals it via the notify coin). My ETH leg is withdrawn BY the maker, or I
 *     REFUND it past my timelock.
 *   • SELL (myLegIsMinima=true): I locked mxUSDT; the maker locks USDT on ETH with receiver=me → I WITHDRAW the
 *     ETH leg with my secret. My Minima leg is claimed BY the maker, or I REFUND it past my timelock.
 *
 * Fund-safety carried verbatim from native: amountTokenOk (never reveal my secret unless the counterparty locked
 * ≥ what I asked, in the right token); F1 broadcast-vs-confirmation split (terminal status ONLY from the ETH
 * contract's withdrawn/refunded flags re-read each cycle, never from a broadcast ack) with a self-healing
 * ETH_RETRY_SECS window so a dropped tx re-sends (nonce-healed) instead of stranding; per-cycle inflight dedup.
 * The responder path (secret unknown → lock the counter-leg) is wired via AX.responder; the RESPONDER's settlement
 * needs the secret HARVESTS (notify coin state[100] + ETH contract preimage — native SwapEngine:515/814): the maker
 * never generates the secret, so without them every filled maker order strands past its timelock (fund loss).
 *
 * configure(ctx) before use: { rpc, ethPriv, ethAddr, myMinimaPk, myMinimaAddr, notify?(t,b), onSwapsChanged? }.
 * Requires AX.swapdb, AX.htlc, AX.ethops, AX.dec, AX.flow, AX.trading. Attaches to AX.settle.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, D = AX.dec, F = AX.flow, TR = AX.trading;

    var HTLC_SCAN_DEPTH = 256, NOTIFY_SCAN_DEPTH = 256, ETH_RETRY_SECS = 150;
    /** REFUND discovery only. `coins depth:` is a walk-back over BLOCKS from the tip, so at 256 a coin I locked
     *  went invisible ~3h33m after creation — while the responder leg becomes refundable just 36 blocks in. Miss
     *  that window and the coin was stranded for good. 1024 is the practical ceiling
     *  (MINIMA_CASCADE_START_DEPTH: past it the tree cascades and there is no parent to walk), which is why the
     *  sweep also asks for MegaMMR. The hot path keeps 256 — this is used only by the per-hash expired sweep. */
    var REFUND_SCAN_DEPTH = 1024;
    var C = null, ethAttempt = {}, inflight = {};
    /** Last failure message reported per claim/refund key — one event row + one notification per DISTINCT
     *  reason, not one per attempt (a two-hour claim window is ~45 attempts). Cleared on success. */
    var lastFail = {};
    var feeTold = {};   // swap key → true once its ETH_FEE_REFUSED was notified (log every time, notify once per swap)
    var fundsTold = {};   // 0.1.97: swap key → when its "send ETH" notice last went out (repeated every FUNDS_NOTIFY_MS until it goes)
    var FUNDS_NOTIFY_MS = 600000;
    var _now = function () { return Date.now(); };
    function nowUnix() { return Math.floor(_now() / 1000); }

    function configure(ctx) { C = ctx; }
    function ready() { return !!(C && C.rpc && C.ethPriv && C.ethAddr && C.myMinimaPk && C.myMinimaAddr); }
    function ops() { return EO.make(C.rpc, C.ethPriv, C.ethAddr); }
    function notify(t, b) { if (C && C.notify) C.notify(t, b); }
    function log(s) { try { if (g.MDS && g.MDS.log) g.MDS.log(s); } catch (e) { } }
    /**
     * A claim/refund attempt failed. This used to be `if (err) return next();` — no log line, no event, no
     * notification, no status change — and on 2026-09-15 that hid ~45 consecutive failures of a 5 mxUSDT claim
     * for two hours, until the counterparty refunded at the timelock and kept both sides (the node had lost the
     * covenant's script row; every attempt was refused by txncheck; the reason was discarded each time).
     *   - log the full error + txncheck verdict on EVERY attempt (the node log is the operator's record);
     *   - write ONE event row per distinct reason (the Activity row and the Check report read it);
     *   - notify on the first failure and whenever the reason changes — the user had two hours to act;
     *   - when the cause was ours to fix (covenant re-registered) or the transport (RPC timeout), make the retry
     *     stamp due on the NEXT poll instead of after ETH_RETRY_SECS. A genuine rejection keeps the window.
     */
    function reportFailure(kind, hash, coin, err, next) {
        var msg = String((err && err.message) || err), key = (kind === 'claim' ? 'claimM:' : 'refundM:') + hash;
        var detail = err && err.detail ? ' ' + JSON.stringify(err.detail) : '';
        log('[AtomiX] ' + kind.toUpperCase() + ' FAILED ' + hash + (err && err.step ? ' at ' + err.step : '') + ': ' + msg + detail);
        // Due again in 1s — i.e. on the NEXT poll, not a second attempt by the other scan path in this pass.
        if (err && (err.code === 'SCRIPT_MISSING' || /RPC timeout|ECONN|timed out/i.test(msg))) ethAttempt[key] = nowUnix() - ETH_RETRY_SECS + 1;
        if (lastFail[key] === msg) return next();
        lastFail[key] = msg;
        var ev = kind === 'claim' ? DB.EV_MINIMA_CLAIM_FAILED : DB.EV_MINIMA_REFUND_FAILED;
        DB.logEvent(hash, ev, (coin && coin.tokenid) || '0x00', H.coinAmount(coin), msg, function () {
            notify('AtomiX ' + kind + ' failing', msg + ' — retrying automatically. Swap ' + hash);
            onChanged(); next();
        });
    }
    function onChanged() { if (C && C.onSwapsChanged) C.onSwapsChanged(); }
    function ethRetryDue(k) { return nowUnix() - (ethAttempt[k] || 0) >= ETH_RETRY_SECS; }
    function markEthAttempt(k) { ethAttempt[k] = nowUnix(); }
    function isMyPublishKey(pk) { return !!(C && C.myMinimaPk && H.normKey(pk) === H.normKey(C.myMinimaPk)); }
    function sameHash(a, b) {
        if (!a || !b) return false;
        a = String(a).replace(/^0x/i, ''); b = String(b).replace(/^0x/i, '');
        return a !== '' && a.toLowerCase() === b.toLowerCase();
    }
    function stripReqToken(raw) {
        if (!raw) return '';
        var s = String(raw);
        if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
        if (s.indexOf('ETH:') === 0) s = s.slice(4);
        return s;
    }
    function decimalsOf(tokenAddr) { return String(tokenAddr).toLowerCase() === EO.NET.usdt.toLowerCase() ? EO.NET.usdtDecimals : 18; }
    /** Log a counterparty amount/token mismatch ONCE, as EV_MISMATCH — NEVER as EV_COLLECT. The claim gates on
     *  hasEvent(EV_COLLECT), so logging COLLECT here (native SwapEngine:577 does — backport this fix) lets ANY
     *  third party poison a victim's real claim with one hostile dust coin carrying the victim's active hash. */
    function logMismatchOnce(hash, leg, note, next) {
        DB.hasEvent(hash, DB.EV_MISMATCH, function (e, have) {
            if (have) return next();
            DB.logEvent(hash, DB.EV_MISMATCH, leg, '0', note, function () { next(); });
        });
    }
    /** Never reveal my secret unless the counterparty locked ≥ req[0] of the right token. req=[amount, token]. */
    function amountTokenOk(req, gotHuman, tokenAddr, ethLeg) {
        try {
            if (Number(D.sub(gotHuman, req[0])) < 0) return false;   // they locked LESS than I asked
            var reqToken = req[1] || '';
            if (reqToken.indexOf('ETH:') === 0) reqToken = reqToken.slice(4);
            var t = String(tokenAddr).toLowerCase(), r = reqToken.toLowerCase();
            if (ethLeg) return r === t;
            return r === 'minima' || r === t;
        } catch (e) { return false; }
    }

    // ---- poll: Minima checks then ETH checks ----
    function poll(cb) {
        cb = F.once(cb || function () {});
        if (!ready()) return cb();
        H.currentBlock(function (e, block) {
            if (e) return cb();
            runMinimaChecks(block, function () {
                confirmPendingMinima(function () {
                runEthChecks(block, function () {
                noteTimeouts(block, function () {
                    // MAKER buy-take discovery (TAKE-sentinel handshakes → lock the mxUSDT counter-leg), if the
                    // responder is live on this instance (needs a published order). The same TAKE scan also delivers
                    // maker notices for MY started buys, so it runs for a taker with such a swap too (0.1.39).
                    if (AX.responder && AX.responder.ready()) AX.responder.scanIncomingBuys(block, cb);
                    else cb();
                });
                });
                });
            });
        });
    }

    function activeSwaps(all) { return all.filter(function (s) { return s && s.status !== DB.ST_COMPLETE && s.status !== DB.ST_REFUNDED && s.status !== DB.ST_ERROR; }); }

    /**
     * RESPONDER SECRET HARVEST (native SwapEngine:515/1208): the maker never generates the secret — it is REVEALED
     * by the taker's Minima claim in the notify coin (state[100], hash in state[101]). For every active swap whose
     * secret is still unknown, scan the notify sink and insertSecret (idempotent, first-write-wins). Without this
     * the maker can never withdraw the taker's USDT counter-leg → guaranteed fund loss on every buy-take fill.
     */
    function harvestNotifySecrets(all, done) {
        var unknown = activeSwaps(all);
        F.each(unknown, function (s, i, nextS) {
            DB.getSecret(s.hash, function (e, secret) {
                if (e || secret) return nextS();
                H.scanNotifySecret(s.hash, NOTIFY_SCAN_DEPTH, function (err, coins) {
                    coins = coins || [];
                    // Candidate preimages: every notify coin whose state[101] matches this hashlock and carries a
                    // state[100]. The NOTIFY sink is ANYONE-CAN-WRITE, so we must NOT trust the first match — we
                    // VERIFY each candidate hashes to the lock (SHA2) and pin the first VALID one. insertSecret is
                    // first-write-wins, so pinning a forged preimage here would permanently block MY claim (fund loss).
                    var cands = [];
                    for (var j = 0; j < coins.length; j++) {
                        var c = coins[j];
                        if (c && sameHash(H.stateAt(c, 101), s.hash) && H.stateAt(c, 100)) cands.push(H.stateAt(c, 100));
                    }
                    (function tryCand(k) {
                        if (k >= cands.length) return nextS();          // no valid preimage revealed yet
                        H.verifyPreimage(cands[k], s.hash, function (ve, ok) {
                            if (ok) return DB.insertSecret(s.hash, cands[k], function () { nextS(); });
                            tryCand(k + 1);                              // forged/garbage preimage → keep scanning
                        });
                    })(0);
                });
            });
        }, done);
    }

    function runMinimaChecks(block, done) {
        DB.allSwaps(function (e, all) {
            if (e) return done();
            all = all || [];
            harvestNotifySecrets(all, function () {
            // BUY-claim discovery per hash (reliable — a coin I only RECEIVE can be missed by relevant:true).
            // DEEP, like the refund sweep: the secret is revealed on the COUNTERPARTY's schedule, so by the time
            // it arrives the counter-coin can be older than the shallow walk-back — the shallow scan then finds
            // nothing forever and the swap freezes in CLAIMING with the funds claimable on-chain (the claim-side
            // twin of the stranded-refund bug the deep sweep already fixes; native parity: atomix 0.1.17).
            // Throttled HARD: the deep scan is a heavy per-hash node query (coinnotify + 1024-block walk) and
            // the node runs commands on ONE thread — unthrottled per-poll scans for several pending claims
            // build a backlog that outlives every callback timeout and nothing settles. ONE scan per cycle,
            // one per hash per ETH_RETRY_SECS window, round-robin across hashes (native parity: atomix 0.1.17).
            var claimHashes = all.filter(function (s) {
                if (!s || s.myLegIsMinima) return false;
                if (s.status === DB.ST_COMPLETE || s.status === DB.ST_REFUNDED || s.status === DB.ST_ERROR) return false;
                // ZOMBIE-SCAN REAPER (0.1.21, native SwapEngine parity): an ERC20→mxUSDT INITIATOR past its own ETH
                // refund window can never still claim the shorter mxUSDT counter-leg; if that leg's refund never
                // CONFIRMED on-chain the swap stays non-terminal and claimScan polls its dead hash forever.
                // Membership only, no fund decision. Scoped to this role+direction (a MINIMA_TO_ERC20 RESPONDER's
                // mxUSDT claim stays live ~2h, so a blanket cutoff would strand it).
                if (s.role === 'INITIATOR' && s.direction === 'ERC20_TO_MINIMA' && s.myTimelock > 0 && nowUnix() > s.myTimelock) return false;
                return true;
            }).map(function (s) { return s.hash; });
            var dueClaim = null;
            for (var ci = 0; ci < claimHashes.length; ci++) {
                if (ethRetryDue('claimScan:' + claimHashes[ci])) { dueClaim = claimHashes[ci]; break; }
            }
            if (dueClaim) markEthAttempt('claimScan:' + dueClaim);
            F.each(dueClaim ? [dueClaim] : [], function (hash, i, nextH) {
                H.scanByHashDeep(hash, 2, REFUND_SCAN_DEPTH, function (err, coins) {
                    coins = coins || [];
                    F.each(coins, function (coin, j, nextC) {
                        if (coin && isMyPublishKey(H.stateAt(coin, 4)) && sameHash(H.stateAt(coin, 5), hash)) checkCanSwapCoin(coin, block, nextC);
                        else nextC();
                    }, nextH);
                });
            }, function () {
                // REFUND discovery (my expired locks) + a claim backstop, bounded to MY key.
                H.scanByKey(C.myMinimaPk, 2, HTLC_SCAN_DEPTH, function (err, coins) {
                    coins = coins || [];
                    F.each(coins, function (coin, j, nextC) {
                        if (!coin) return nextC();
                        if (isMyPublishKey(H.stateAt(coin, 4))) checkCanSwapCoin(coin, block, nextC);   // locked to me → claim
                        else if (isMyPublishKey(H.stateAt(coin, 0))) checkExpiredMinima(coin, block, nextC);  // I locked → refund if expired
                        else nextC();
                    }, function () {
                        // The scan above reaches only HTLC_SCAN_DEPTH blocks back, so it stops finding my own
                        // expired locks long before they stop being refundable. Drive those from the DB, which
                        // has no depth window — exactly as the ETH side already does.
                        sweepExpiredMinima(all, block, done);
                    });
                });
            });
            });   // close harvestNotifySecrets
        });
    }

    /** The tokenid of the currency a swap BOUGHT (from its buyToken label), for verifying the received coin.
     *  Uses the one canonical label -> market map so the legacy mxUSDT spelling attributes too. */
    function expectedTokenId(sw) {
        var c = sw ? TR.forCoinLabel(sw.buyToken) : null;
        return c ? c.tokenId : TR.active().tokenId;
    }

    /** I am the receiver (state[4]) of a Minima HTLC coin and I hold the secret → claim it. */
    function checkCanSwapCoin(coin, block, next) {
        var hash = H.stateAt(coin, 5);
        if (!hash) return next();
        // SECURITY (review 7 Nov, CRITICAL, mirror of APK 0.1.98): the hashlock is counterparty-chosen. KISS compares it
        // byte-exact, but the ETH leg coerces it to 32 bytes (b32 keeps the last 32), so a 0x00‖H lock got an ETH
        // counter-leg on H the taker could withdraw while my Minima claim could never match. 32 bytes only.
        if (!/^0x[0-9A-Fa-f]{64}$/.test(String(hash))) return next();
        // SECURITY (review 7 Nov, mirror of APK 0.2.9): never answer or claim a lock its own script cannot run.
        if (!H.lockSpendable(coin)) return next();
        var reqTokenAddr = stripReqToken(H.stateAt(coin, 2));
        DB.getSecret(hash, function (e, secret) {
            if (e) return next();
            if (!secret) {   // no secret → I'm the maker responding to a taker SELLING mxUSDT to me (lock the ETH leg)
                if (AX.responder && AX.responder.ready()) return AX.responder.onSellTake(coin, block, next);
                return next();
            }
            // FUND-SAFETY: the coin locked to me MUST be the currency I'm buying — a taker's `reqToken` is the
            // currency-agnostic literal 'minima', so amountTokenOk can't catch a maker who locks a WORTHLESS coloured
            // token of the right AMOUNT. Verify the coin's OWN tokenid against the swap's buy-currency before revealing
            // my secret (an honest maker always locks the right token → no interop cost).
            DB.getSwap(hash, function (eS, sw) {
                var expTok = expectedTokenId(sw), got = String(coin.tokenid || '0x00').toLowerCase();
                if (got !== String(expTok).toLowerCase()) {
                    return logMismatchOnce(hash, 'minima', 'wrong token locked to me', next);
                }
                // SECURITY (review 7 Nov, mirror of APK 0.1.98): claiming reveals my secret. As the initiator, never into a
                // counter-leg whose refund opens within REVEAL_MIN_BLOCKS — its owner could race it with a refund and use the
                // secret on my first leg. My own first leg refunds instead (no trade, no loss). A responder is never blocked.
                // R2-1 (mirror of APK 0.1.99): once a claim/withdraw of mine carried the secret it is public — a retry is never blocked.
                var left = (Number(H.stateAt(coin, 3)) || 0) - block;
                secretStillMine(sw, hash, function (mine) {
                if (mine && left < AX.htlc.REVEAL_MIN_BLOCKS) {
                    return logMismatchOnce(hash, 'minima', 'counter-leg refund opens in ' + left + ' blocks — not revealing the secret', next);
                }
                DB.getRequest(hash, function (e2, req) {
                    if (req && !amountTokenOk([req.reqAmount, req.reqToken], H.coinAmount(coin), reqTokenAddr, false)) {
                        return logMismatchOnce(hash, 'minima', 'counterparty amount/token mismatch', next);
                    }
                    DB.hasEvent(hash, DB.EV_COLLECT, function (e3, have) {
                        if (have || !ethRetryDue('claimM:' + hash)) return next();
                        markEthAttempt('claimM:' + hash);
                        DB.setSwapStatus(hash, DB.ST_CLAIMING, function () {
                            onChanged();
                            H.claim(coin, hash, secret, C.myMinimaAddr, function (eC, txpowid) {
                                if (eC) return reportFailure('claim', hash, coin, eC, next);   // stamp stays unless reportFailure clears it
                                delete lastFail['claimM:' + hash];
                                markSecretOut(sw, hash, function () { });   // R3-1: only once the claim was really posted
                                DB.logEvent(hash, DB.EV_MINIMA_CLAIM_SUBMITTED, coin.tokenid || '0x00', H.coinAmount(coin), txpowid, function () {
                                    onChanged(); next();
                                });
                            });
                        });
                    });
                });
                });
            });
        });
    }

    /** SECURITY (review 7 Nov, mirror of APK 0.2.3): the same contract must read identically on a second, independent
     *  endpoint (the primary is endpoints[0]); no second answer = skip this cycle. cb(boolean). */
    function secondEndpointAgrees(cid, seen, cb) {
        // R4-3/R4-4 (mirror of APK 0.2.5): TWO distinct, explicitly named endpoints must each return the identical
        // contract — independent of which one served the first read; a stale or lying node is outvoted (up to five asked)
        var eps = ((C.rpc && C.rpc.endpoints) || []).slice(0, 5), i = 0, agree = 0;
        function same(a, b) {
            function eq(x, y) { return x != null && y != null && String(x).toLowerCase() === String(y).toLowerCase(); }
            return eq(a.owner, b.owner) && eq(a.receiver, b.receiver) && eq(a.tokenContract, b.tokenContract) && eq(a.hashlock, b.hashlock)
                && eq(a.amount, b.amount) && eq(a.requestAmount, b.requestAmount) && Number(a.timelock) === Number(b.timelock)
                && !!a.withdrawn === !!b.withdrawn && !!a.refunded === !!b.refunded;
        }
        (function tryNext() {
            if (i >= eps.length) return cb(false);
            ops().getContractOn(eps[i++], cid, function (e, c) {
                if (!e && c && same(seen, c) && ++agree >= 2) return cb(true);
                tryNext();
            });
        })();
    }

    /** R2-1 (review 7 Nov, mirror of APK 0.1.99): the secret is still mine only if I initiated and no claim/withdraw of
     *  mine has carried it yet. cb(boolean). */
    function secretStillMine(sw, hash, cb) {
        if (!sw || sw.role !== 'INITIATOR') return cb(false);
        DB.hasEvent(hash, DB.EV_SECRET_OUT, function (e, out) { cb(e ? true : !out); });   // R3-1: a DB error keeps the margin (fail closed)
    }
    /** Logged just BEFORE the first claim/withdraw carries my secret. cb(). */
    function markSecretOut(sw, hash, cb) {
        if (!sw || sw.role !== 'INITIATOR') return cb();
        DB.hasEvent(hash, DB.EV_SECRET_OUT, function (e, out) {
            if (e || out) return cb();
            DB.logEvent(hash, DB.EV_SECRET_OUT, '', '', '', function () { cb(); });
        });
    }

    /** REFUND backstop, driven from the DB rather than a bounded chain scan.
     *
     *  Refund eligibility used to be decided by the same shallow scan that found the coin, so a lock older than
     *  HTLC_SCAN_DEPTH blocks became permanently unrefundable — discovery and eligibility were tied together.
     *  `swaps` records every leg I locked and its absolute timelock, so eligibility is decided WITHOUT the chain.
     *  Only a swap already known to be past its timelock costs a node command, and then per-hash and deep. */
    function sweepExpiredMinima(all, block, done) {
        var due = (all || []).filter(function (s) {
            return s && s.hash && s.myLegIsMinima
                && s.status !== DB.ST_COMPLETE && s.status !== DB.ST_REFUNDED
                && s.myTimelock > 0 && block > s.myTimelock
                && ethRetryDue('refundM:' + s.hash) && ethRetryDue('refundScan:' + s.hash);      // same window as the refund itself
        });
        due.sort(function (a, b) { return (ethAttempt['refundScan:' + a.hash] || 0) - (ethAttempt['refundScan:' + b.hash] || 0); });
        F.each(due.slice(0, 1), function (s, i, nextS) {
            markEthAttempt('refundScan:' + s.hash);
            DB.hasEvent(s.hash, DB.EV_EXPIRED, function (e, have) {
                if (have) return nextS();
                H.scanByHashDeep(s.hash, 2, REFUND_SCAN_DEPTH, function (err, coins) {
                    // An ERROR is not evidence the coin is gone — only an empty RESULT is. refund() signs
                    // before txncheck, so acting on a failed lookup would burn a one-time Winternitz leaf in
                    // exactly the condition (node unreachable) where it cannot possibly succeed.
                    if (err) return nextS();
                    var found = false;
                    F.each(coins || [], function (coin, j, nextC) {
                        if (coin && isMyPublishKey(H.stateAt(coin, 0)) && sameHash(H.stateAt(coin, 5), s.hash)) {
                            found = true;
                            checkExpiredMinima(coin, block, nextC);
                        } else nextC();
                    }, function () {
                        if (found) return nextS();
                        // Out of the lookup window. We created this coin; rediscovering it was the mistake.
                        DB.rememberedLockCoin(s.hash, function (e2, recorded) {
                            if (!recorded) {
                                log('refund ' + s.hash +
                                    ': out of scan range and no recorded coin — needs manual recovery');
                                return nextS();
                            }
                            // The NODE arbitrates: a coin genuinely spent, or a timelock not yet passed, fails
                            // at txncheck and nothing is broadcast. The caller has already established from the
                            // DB that this swap is non-terminal and past its own timelock.
                            checkExpiredMinima(recorded, block, nextS);
                        });
                    });
                });
            });
        }, done);
    }

    /** A coin I locked (owner state[0]) past its timelock → reclaim it. */
    function checkExpiredMinima(coin, block, next) {
        var rawTimelock = H.stateAt(coin, 3), timelock = Number(rawTimelock);
        // Record the coin the FIRST time we see it, expired or not. The scan window is a fixed walk back from
        // the tip, so this lock WILL age out of view and we could then never refund it, because finding it was
        // a precondition of refunding it. Best-effort and write-once; never blocks the pass. (native 0.1.68)
        DB.rememberLockCoin(H.stateAt(coin, 5), coin.coinid, H.coinAmount(coin),
            coin.tokenid || '0x00', H.stateAt(coin, 0));
        if (!/^[0-9]+$/.test(String(rawTimelock)) || !isFinite(timelock) || timelock > 2147483647 || block <= timelock) return next();
        var hash = H.stateAt(coin, 5), key = 'refundM:' + hash;
        DB.hasEvent(hash, DB.EV_EXPIRED, function (e, have) {
            // SELF-HEALING gate, as on the claim path. The old guard was a bare `inflight[key] = true` cleared
            // only inside the post callback, so a callback that never arrived held it forever and the refund
            // NEVER retried. A timestamp cannot leak: a lost callback costs one ETH_RETRY_SECS window.
            if (have || !ethRetryDue(key)) return next();
            markEthAttempt(key);
            H.refund(coin, C.myMinimaAddr, function (eR, txpowid) {
                if (eR) return reportFailure('refund', hash, coin, eR, next);   // stamp stays unless reportFailure clears it
                delete lastFail[key];
                DB.logEvent(hash, DB.EV_MINIMA_REFUND_SUBMITTED, coin.tokenid || '0x00', H.coinAmount(coin), txpowid, function () {
                    onChanged(); next();
                });
            });
        });
    }

    /** 0.1.89 (owner, 7 Dec 2026): every claim/refund receipt that is due is confirmed in the same pass, oldest first, at
     *  most CONFIRM_PER_PASS (before: only the single oldest per pass, so the cards of a sweep that settled together on
     *  chain turned complete one per block, over 5-9 minutes). Status only, no money moves; status first, then event. */
    var CONFIRM_PER_PASS = 8;
    function confirmPendingMinima(done) {
        DB.allSwaps(function (err, swaps) {
            if (err) return done();
            var due = [];
            F.each(swaps || [], function (s, i, next) {
                if (!s || s.status === DB.ST_COMPLETE || s.status === DB.ST_REFUNDED) return next();
                DB.getEvents(s.hash, function (e, events) {
                    (events || []).forEach(function (r) {
                        if (r.event !== DB.EV_MINIMA_CLAIM_SUBMITTED && r.event !== DB.EV_MINIMA_REFUND_SUBMITTED) return;
                        if (!/^0x[0-9a-f]{64}$/i.test(String(r.note))) return;
                        var key = 'receiptM:' + r.note;
                        if (ethRetryDue(key)) due.push({ hash: s.hash, receipt: r, key: key, at: ethAttempt[key] || 0 });
                    });
                    next();
                });
            }, function () {
                due.sort(function (x, y) { return x.at - y.at; });
                F.each(due.slice(0, CONFIRM_PER_PASS), function (d, i, next) { confirmReceipt(d, next); }, function () { done(); });
            });
        });
    }
    function confirmReceipt(selected, done) {
        var r = selected.receipt, hash = selected.hash, refund = r.event === DB.EV_MINIMA_REFUND_SUBMITTED;
        markEthAttempt(selected.key);
        H.confirmationDepth(r.note, function (e, depth) {
            if (e || depth < 2) return done();
            DB.getSwap(hash, function (eS, s) {
                if (eS || !s || s.status === DB.ST_COMPLETE || s.status === DB.ST_REFUNDED) return done();
                DB.setSwapStatus(hash, refund ? DB.ST_REFUNDED : DB.ST_COMPLETE, function (eW) {
                    if (eW) return done();
                    DB.logEvent(hash, refund ? DB.EV_EXPIRED : DB.EV_COLLECT, 'minima', r.amount, r.note, function () {
                        delete ethAttempt[(refund ? 'refundM:' : 'claimM:') + hash];
                        notify(refund ? 'Swap refunded' : 'Swap complete', (refund ? 'Reclaimed ' : 'Claimed ') + r.amount + ' ' + TR.labelForToken(r.token) + ' — confirmed on-chain');
                        onChanged(); done();
                    });
                });
            });
        });
    }

    // ---- ETH side ----
    function runEthChecks(block, done) {
        DB.allSwaps(function (e, all) {
            if (e) return done();
            F.each(activeSwaps(all || []), function (s, i, next) { checkEthContractFor(s, next, block); }, done);
        });
    }

    /** RESPONDER SECRET HARVEST (native SwapEngine:814): a withdrawn ETH leg carries the revealed preimage IN the
     *  contract tuple — store it (idempotent) so the maker's Minima claim can fire. Without this the maker who
     *  locked USDT on a sell-take can never claim the taker's mxUSDT → guaranteed fund loss on every fill. cb(). */
    function harvestEthPreimage(hash, gc, cb) {
        try {
            if (gc && gc.preimage && AX.ethrpc.hexToBig(gc.preimage) !== 0n) {
                // Defence-in-depth: the ETH tuple comes from a single public RPC — verify the preimage hashes to
                // the lock before pinning, so a fabricated getContract can't poison the store.
                return H.verifyPreimage(gc.preimage, hash, function (ve, ok) {
                    if (ok) return DB.insertSecret(hash, gc.preimage, function () { cb(); });
                    cb();
                });
            }
        } catch (e2) { }
        cb();
    }

    function checkEthContractFor(swap, next, block) {
        var hash = swap.hash, cid = EO.contractId(hash);
        ops().getContract(cid, function (e, gc) {
            if (e) return next();
            if (!gc) return finalizeIfNeverLocked(swap, next, block);   // the ETH leg isn't locked (yet?)
            harvestEthPreimage(hash, gc, function () { checkEthContractBody(swap, hash, cid, gc, next); });
        });
    }
    function checkEthContractBody(swap, hash, cid, gc, next) {
            var myEth = String(C.ethAddr).toLowerCase();
            var iAmReceiver = gc.receiver && String(gc.receiver).toLowerCase() === myEth;
            var iAmSender = gc.owner && String(gc.owner).toLowerCase() === myEth;
            if (iAmReceiver) {
                if (gc.withdrawn) return confirmEthWithdrawn(hash, swap, next);   // AUTHORITATIVE: my claim settled
                if (gc.refunded) return finalizeEthLost(hash, next);             // counterparty refunded before I claimed
                DB.getSecret(hash, function (e2, secret) {
                    if (e2 || !secret) return next();
                    DB.getRequest(hash, function (e3, req) {
                        if (req) {
                            var gotHuman = D.formatUnits(gc.amount, decimalsOf(gc.tokenContract));
                            if (!amountTokenOk([req.reqAmount, req.reqToken], gotHuman, gc.tokenContract, true)) {
                                return logMismatchOnce(hash, 'ETH:' + gc.tokenContract, 'counterparty amount/token mismatch', next);
                            }
                        }
                        // SECURITY (review 7 Nov, CRITICAL, mirror of APK 0.1.98): withdraw() puts my secret in public calldata, even
                        // when it reverts. As the initiator, never into a counter-leg whose refund opens within REVEAL_MIN_SECS
                        // (chain time; an RPC failure skips this cycle). A responder's secret is already public — never blocked.
                        secretStillMine(swap, hash, function (mine) {
                            if (!mine) return broadcastEthWithdraw(cid, hash, secret, next);   // responder, or already public (R2-1)
                            C.rpc.latestBlockTimestamp(function (eT, chainNow) {
                                if (eT || !(Number(chainNow) > 0)) return next();
                                var left = Number(gc.timelock) - Number(chainNow);
                                if (!(left >= AX.htlc.REVEAL_MIN_SECS)) return logMismatchOnce(hash, 'eth', 'counter-leg refund opens in ' + left + 's — not revealing the secret', next);
                                // review 7 Nov (mirror of APK 0.2.3): one RPC's word never decides a reveal
                                secondEndpointAgrees(cid, gc, function (ok) {
                                    if (!ok) return next();
                                    broadcastEthWithdraw(cid, hash, secret, next, swap);
                                });
                            });
                        });
                    });
                });
            } else if (iAmSender) {
                if (gc.refunded) return confirmEthRefunded(hash, next);           // AUTHORITATIVE: my leg refunded
                if (gc.withdrawn) return checkMinimaLost(swap, hash, next);       // they hold my USDT: my mxUSDT arrives via the Minima claim — or never
                C.rpc.latestBlockTimestamp(function (eT, chainNow) {
                    var now = eT ? nowUnix() : chainNow;                          // chain time is what the vault enforces
                    if (now > gc.timelock) return broadcastEthRefund(cid, hash, next);
                    next();
                });
            } else next();
    }

    /** Past my timelock by this much, a lock that never landed can be told apart from one that is merely slow:
     *  my own refund window has been open an hour, so a contract that ever existed would still read back. */
    var NEVER_LOCKED_MARGIN_SECS = 60 * 60, neverLockedPair = 0;
    function ownEthLockPending(st) { return st === DB.ST_STARTED || st === DB.ST_LOCKED; }

    /** Port of native SwapEngine.finalizeIfNeverLocked (AtomiX 0.1.93–0.1.95). A row whose OWN Ethereum lock never
     *  landed (reverted, dropped, or never sent) stays STARTED (ETH-first initiator) or LOCKED (responder: the
     *  counter-leg row is written LOCKED before newContract) forever, and shows as a live swap that never clears
     *  (desktop, 2026-11-05: a maker's 58.615613 USDT newContract reverted on 29 Oct and the row sat LOCKED a week).
     *  Once chain time is past my timelock + 1h, neverLockedEvidence must hold on TWO independent built-in endpoints;
     *  only then is the row finalized: the ETH_NEVER_LOCKED evidence event FIRST, then ERROR. Any read failure or
     *  disagreement leaves it as it is; the next endpoint pair is tried after the retry window. */
    function finalizeIfNeverLocked(s, next, block) {
        if (s && s.myLegIsMinima) return finalizeMinimaNeverLocked(s, block, next);
        if (!s || !(Number(s.myTimelock) > 0) || !ownEthLockPending(s.status)) return next();
        var notBefore = Number(s.myTimelock) + NEVER_LOCKED_MARGIN_SECS, key = 'neverLocked:' + s.hash;
        if (nowUnix() <= notBefore || !ethRetryDue(key)) return next();
        markEthAttempt(key);
        function finish(evidence) {
            DB.getSwap(s.hash, function (eG, cur) {
                if (eG || !cur || !ownEthLockPending(cur.status)) return next();
                function mark() {
                    DB.setSwapStatus(s.hash, DB.ST_ERROR, function () {
                        log('[AtomiX] swap ' + s.hash + ': ETH lock never landed — ' + evidence);
                        onChanged(); next();
                    });
                }
                // Evidence BEFORE status: an ERROR row without it would leave nothing to re-check it by.
                if (evidence === 'recorded') return mark();
                DB.logEvent(s.hash, DB.EV_NEVER_LOCKED, 'ETH', '', evidence, function (eL) { if (eL) return next(); mark(); });
            });
        }
        DB.hasEvent(s.hash, DB.EV_NEVER_LOCKED, function (eH, recorded) {
            if (eH) return next();
            if (recorded) return finish('recorded');
            ethLockTx(s.hash, function (lockTx) {
                neverLockedEvidence(C.rpc, EO.contractId(s.hash), notBefore, neverLockedPair++, lockTx, C.ethAddr,
                    function (ev) { if (ev == null) return next(); finish(ev); });
            });
        });
    }

    /**
     * 0.1.78 — the Minima twin of the rule above, for a SELL row (INITIATOR, MINIMA_TO_ERC20, my leg on Minima) whose lock
     * never existed. Rows + secrets are recorded BEFORE the lock is sent (a lost reply must stay claimable/refundable), so
     * a lock the node refused left a card "waiting for the maker" forever (live 30 Nov 2026, 14:49 UTC: "Insufficient
     * funds.. you only have 95.68826522 require:110.092292"). engine.startSell now closes a DEFINITE refusal at once;
     * this clears the rows that were left before that, and any whose reply was lost. Chain evidence only. ALL must hold:
     *   - status STARTED (any later status means a counter-leg or claim was seen), and the ETH counter-leg contract for
     *     the hash reads back as absent (the caller's getContract returned no error and no contract);
     *   - the chain tip is past my own timelock + NEVER_LOCKED_MARGIN_BLOCKS (72 = the ETH rule's 1 h at 50 s/block), and
     *     the lock's creation block (timelock - TIMELOCK_BLOCKS) is still inside the deep scan's reach
     *     (REFUND_SCAN_DEPTH - SCAN_REACH_SPARE): past it an unspent lock would be invisible, so absence proves nothing;
     *   - its events hold nothing but MAKER_TIMEOUT: no HTLC_STARTED (the send returned success or a pending/approval
     *     reply), no claim / refund / collect / secret-out / mismatch / lost / notice — any trace that a lock existed;
     *   - no lock coin was ever remembered for it (rememberLockCoin, the record a refund uses after the coin ages out);
     *   - TWO deep reads of BOTH HTLC addresses (v1.2 and v1.3, coinage 0), at two different tips at least one retry
     *     window apart, each return no coin at all carrying the hash.
     * Any read failure or malformed reply, at any step, leaves the row as it is. Evidence event FIRST (EV_NEVER_LOCKED,
     * token minima), then ERROR. An ERROR row is still in the refund sweep, so even a misjudged row is refunded. One
     * check per hash per ETH_RETRY_SECS, as the ETH rule.
     */
    var NEVER_LOCKED_MARGIN_BLOCKS = NEVER_LOCKED_MARGIN_SECS / H.MINIMA_BLOCK_TIME, SCAN_REACH_SPARE = 24, firstEmptyRead = {};
    function finalizeMinimaNeverLocked(s, block, next) {
        var tl = Number(s.myTimelock), created = tl - Number(H.TIMELOCK_BLOCKS), key = 'neverLockedM:' + s.hash;
        if (s.role !== 'INITIATOR' || s.direction !== 'MINIMA_TO_ERC20' || s.status !== DB.ST_STARTED || !(tl > 0) || !(block > 0)) return next();
        if (block <= tl + NEVER_LOCKED_MARGIN_BLOCKS || block - created >= REFUND_SCAN_DEPTH - SCAN_REACH_SPARE) return next();
        if (!ethRetryDue(key)) return next();
        markEthAttempt(key);
        var h = '0x' + DB.norm(s.hash);
        function mark(evidence) {
            DB.getSwap(s.hash, function (eG, cur) {
                if (eG || !cur || cur.status !== DB.ST_STARTED) return next();
                function setError() {
                    DB.setSwapStatus(s.hash, DB.ST_ERROR, function () {
                        delete firstEmptyRead[key];
                        log('[AtomiX] swap ' + h + ': Minima lock never existed — ' + evidence);
                        onChanged(); next();
                    });
                }
                if (evidence === 'recorded') return setError();
                DB.logEvent(s.hash, DB.EV_NEVER_LOCKED, 'minima', s.sellAmount, evidence, function (eL) { if (eL) return next(); setError(); });
            });
        }
        DB.getEvents(s.hash, function (eE, evs) {
            if (eE || !Array.isArray(evs)) return next();
            if (evs.some(function (r) { return r.event === DB.EV_NEVER_LOCKED; })) return mark('recorded');   // evidence written, status lost
            if (evs.some(function (r) { return r.event !== DB.EV_TIMEOUT; })) return next();
            DB.rememberedLockCoin(s.hash, function (eR, recorded) {
                if (eR || recorded) return next();
                H.scanByHashDeep(s.hash, 0, REFUND_SCAN_DEPTH, function (eS, coins) {
                    if (eS || !Array.isArray(coins)) { delete firstEmptyRead[key]; return next(); }
                    if (coins.some(function (c) { return c && sameHash(H.stateAt(c, 5), s.hash); })) { delete firstEmptyRead[key]; return next(); }
                    var first = firstEmptyRead[key];
                    if (!(first > 0) || !(block > first)) { firstEmptyRead[key] = block; return next(); }   // the second read decides
                    mark('nothing was ever locked: no coin for hashlock ' + h + ' at either HTLC address (' + H.ADDRESS + ', ' + H.ADDRESS_V13
                        + ') in two reads, at blocks ' + first + ' and ' + block + ', both past its refund block ' + tl + ' + '
                        + NEVER_LOCKED_MARGIN_BLOCKS + '; the node never returned a transaction id for it, no coin was ever recorded for it, '
                        + 'and no claim or refund of it exists');
                });
            });
        });
    }

    /** The tx hash of my own Ethereum lock: EV_STARTED (initiator), EV_CPSENT (responder) or, 0.1.83, the newest
     *  EV_CPTRY (a responder broadcast whose answer was lost) on an "ETH:" token.
     *  null if none was ever recorded (newContract threw, or the answer was lost). */
    function ethLockTx(hash, cb) {
        DB.getEvents(hash, function (e, evs) {
            if (e || !evs) return cb(null);
            for (var i = 0; i < evs.length; i++) {
                var r = evs[i];
                if ((r.event === DB.EV_STARTED || r.event === DB.EV_CPSENT || r.event === DB.EV_CPTRY) && r.token && String(r.token).indexOf('ETH') === 0
                    && /^0x[0-9a-f]{64}$/i.test(String(r.note || ''))) return cb(r.note);
            }
            cb(null);
        });
    }

    /** Native SwapEngine.neverLockedEvidence: evidence that contract cid does not exist and never will, from two
     *  consecutive FALLBACKS entries starting at pair. EACH endpoint must show, in this order:
     *   1. a latest block whose time is past notBefore;
     *   2. if a lock tx was recorded: eth_getTransactionByHash null, or mined with a receipt of status 0x0
     *      (a pending or successful tx refuses);
     *   3. wallet's pending nonce equal to its latest nonce (nothing of mine waiting to mine);
     *   4. a zero-owner getContract pinned to the block read in 1 (not "latest", so 1 and 4 are one block).
     *  cb(null) on any failure, unreadable or malformed answer, a not-yet-late chain, a missing wallet, or a contract. */
    function neverLockedEvidence(rpc, cid, notBefore, pair, lockTx, wallet, cb) {
        if (!wallet || !rpc || typeof rpc.callOn !== 'function') return cb(null);
        var eps = AX.ethrpc.FALLBACKS, big = AX.ethrpc.hexToBig, EH = AX.ethhtlc;
        var ev = 'getContract ' + cid + ' returned no contract on', i = 0;
        (function step() {
            if (i >= 2) return cb(ev + ', both past timelock + ' + NEVER_LOCKED_MARGIN_SECS + 's (' + notBefore + ')');
            var ep = eps[((pair + i) % eps.length + eps.length) % eps.length];
            function fail(why) { log('[AtomiX] never-locked check ' + cid + ' on ' + ep + ': ' + why); cb(null); }
            rpc.callOn(ep, 'eth_getBlockByNumber', ['latest', false], function (e1, b) {
                if (e1) return fail(e1.message);
                var num, ts;
                try { num = big(b.number); ts = Number(big(b.timestamp)); } catch (x) { return fail('bad block header'); }
                if (!(num > 0n) || !(ts > 0)) return fail('bad block header');
                if (ts <= notBefore) return cb(null);
                lockTxNote(function (txNote) {
                    nonce('pending', function (pend) { nonce('latest', function (lat) {
                        if (pend !== lat) return cb(null);
                        var call = EH.getContractCall(cid);
                        rpc.callOn(ep, 'eth_call', [{ to: call.to, data: call.data }, '0x' + num.toString(16)], function (e4, ret) {
                            if (e4) return fail(e4.message);
                            if (!/^0x[0-9a-f]{768}$/i.test(String(ret))) return fail('malformed getContract reply');
                            if (EH.decodeGetContract(cid, ret) != null) return cb(null);
                            ev += (i === 0 ? ' ' : ' and ') + ep + ' at block ' + num.toString() + ' (time ' + ts + '; ' + txNote + '; '
                                + wallet + ' nonce ' + lat.toString() + ' with nothing pending)';
                            i++; step();
                        });
                    }); });
                });
            });
            function lockTxNote(k) {
                if (!lockTx) return k('no lock tx recorded');
                rpc.callOn(ep, 'eth_getTransactionByHash', [lockTx], function (e2, tx) {
                    if (e2) return fail(e2.message);
                    if (tx == null) return k('lock tx ' + lockTx + ' unknown');
                    if (typeof tx !== 'object' || !tx.blockNumber) return cb(null);   // pending
                    rpc.callOn(ep, 'eth_getTransactionReceipt', [lockTx], function (e3, rc) {
                        if (e3) return fail(e3.message);
                        if (!rc || typeof rc !== 'object' || rc.status !== '0x0') return cb(null);
                        k('lock tx ' + lockTx + ' reverted (status 0x0)');
                    });
                });
            }
            function nonce(tag, k) {
                rpc.callOn(ep, 'eth_getTransactionCount', [wallet, tag], function (e5, r) {
                    if (e5) return fail(e5.message);
                    var n; try { n = big(r); } catch (x) { return fail('bad nonce'); }
                    if (r == null || r === '') return fail('no nonce');
                    k(n);
                });
            }
        })();
    }

    // F1: broadcast (retryable, ack-only) vs. confirmation (terminal, from the contract flag on a later cycle).
    function broadcastEthWithdraw(cid, hash, secret, next, sw) {
        var key = 'wdEth:' + hash;
        if (!ethRetryDue(key) || inflight[key]) return next();
        inflight[key] = true; markEthAttempt(key);
        DB.setSwapStatus(hash, DB.ST_CLAIMING, function () {
            onChanged();
            // ETH_BUSY (the cross-instance lock deferred us) provably did NOT broadcast → clear the retry stamp so
            // the NEXT poll retries promptly instead of waiting out ETH_RETRY_SECS. Confirmed on-chain, not here.
            ops().withdraw(cid, secret, function (e) {
                if (e && (e.busy || e.gap)) delete ethAttempt[key]; delete inflight[key];   // 0.1.84: ETH_GAP signed nothing either
                if (e && e.feeRefused) return feeRefused('withdraw', key, hash, e, next);
                if (e && noEth(e)) return noFunds('withdraw', key, hash, e, next);
                if (!e) delete fundsTold[key];
                if (!e && sw) return markSecretOut(sw, hash, next);   // R3-1: only once it was really broadcast
                next();
            });
        });
    }
    function broadcastEthRefund(cid, hash, next) {
        var key = 'refundE:' + hash;
        if (!ethRetryDue(key) || inflight[key]) return next();
        inflight[key] = true; markEthAttempt(key);
        ops().refund(cid, function (e, tx) {
            if (e && (e.busy || e.gap)) delete ethAttempt[key];   // 0.1.84: ETH_GAP signed nothing either: retried on the next poll
            delete inflight[key];
            if (e && e.feeRefused) return feeRefused('refund', key, hash, e, next);
            if (e && noEth(e)) return noFunds('refund', key, hash, e, next);
            if (e || !tx) return next();
            delete fundsTold[key];
            // Say so the moment it is broadcast (native 0.1.84): the user may be watching the clock for exactly
            // this. Once per swap; terminal status still comes ONLY from the contract flag (F1).
            log('[AtomiX] refund SENT ' + hash + ' tx=' + tx);
            DB.hasEvent(hash, DB.EV_REFUND_SENT, function (eH, have) {
                if (have) return next();
                DB.logEvent(hash, DB.EV_REFUND_SENT, '', '', String(tx), function () {
                    notify('Refund sent', 'Returning your tokens to ' + C.ethAddr + ' — tx ' + tx);
                    onChanged(); next();
                });
            });
        });
    }

    /** A deadline send (withdraw / refund) refused by the fee ceiling — after the re-quote median also exceeded it.
     *  Nothing was signed, so it is retried on the very next poll (not after ETH_RETRY_SECS); every refusal is logged,
     *  and the user is told once per swap: this is a claim or refund racing a timelock, it must never be silent. */
    function feeRefused(kind, key, hash, e, next) {
        delete ethAttempt[key];
        log('[AtomiX] ETH ' + kind + ' NOT SENT ' + hash + ': ' + e.message);
        if (feeTold[key]) return next();
        feeTold[key] = true;
        notify('AtomiX ETH ' + kind + ' held back', e.message + ' — retrying every block. Swap ' + hash);
        next();
    }

    /** 0.1.97 (buy-side maker gas): a withdraw or refund refused for lack of ETH. It is a deadline: the user is told what
     *  to send and where (the full address), in a notification repeated every FUNDS_NOTIFY_MS until it goes out, one
     *  event per swap, and a log line on every attempt. It is retried on the usual ETH_RETRY_SECS window. */
    function noEth(e) { return !!(e && (e.funds || AX.ethtx.FUNDS.test(String(e.message)) || (e.rejectedByAll || []).some(function (m) { return AX.ethtx.FUNDS.test(m); }))); }
    function noFunds(kind, key, hash, e, next) {
        var need = e.shortWei != null ? e.shortWei : e.costWei;
        var what = 'Your ETH ' + kind + ' for swap ' + hash + ' could not be sent: this wallet does not hold enough ETH for its gas. Send '
            + (need != null ? 'at least ' + AX.ethtx.ethText(need) : 'ETH') + ' on Ethereum to ' + C.ethAddr
            + (kind === 'withdraw' ? ' before the other side\'s Ethereum timelock, or that side of the swap is lost' : ' so your tokens come back')
            + '. It is tried again every ' + Math.round(ETH_RETRY_SECS / 60 * 10) / 10 + ' min.';
        log('[AtomiX] ETH ' + kind + ' NOT SENT (no ETH for gas) ' + hash + ': ' + what + ' (' + e.message + ')');
        var now = _now(), first = !fundsTold[key];
        if (!first && now - fundsTold[key] < FUNDS_NOTIFY_MS) return next();
        fundsTold[key] = now;
        notify('AtomiX needs ETH for gas', what);
        if (!first) return next();
        DB.logEvent(hash, 'ETH_SHORT', 'ETH', need != null ? String(need) : '', what, function () { onChanged(); next(); });
    }

    function confirmEthWithdrawn(hash, swap, next) {
        delete ethAttempt['wdEth:' + hash];
        DB.getSwap(hash, function (e, cur) {
            if (cur && cur.status === DB.ST_COMPLETE) return next();
            finalize(hash, DB.EV_COLLECT, DB.ST_COMPLETE, function (have, cb2) {
                if (!have) DB.logEvent(hash, DB.EV_COLLECT, 'ETH', '', 'confirmed on-chain', cb2); else cb2();
            }, function () { notify('Swap complete', 'Withdrew your ' + (swap.buyToken ? TR.labelForToken(swap.buyToken) : 'USDT')); onChanged(); next(); });
        });
    }
    /** A human reason a swap refunded (0.1.21, native parity; role-aware since 0.1.24): prefer a stored
     *  EV_MISMATCH note; else by role — an INITIATOR's leg refunds because the counterparty never locked, a
     *  RESPONDER's counter-leg because the counterparty locked but never claimed (proven live 2026-08-27: a
     *  first-time buyer locked 438 USDT, never claimed the matching mxUSDT counter-leg, and the bare
     *  "Timelock passed" left the operator diagnosing on-chain). Returns the bare clause — callers prefix.
     *  Async (DB.getEvents + DB.getSwap). Read-only; no fund decision. */
    function refundReason(hash, cb) {
        DB.getEvents(hash, function (e, evs) {
            var m = null;
            (evs || []).forEach(function (ev) { if (!m && ev.event === DB.EV_MISMATCH && ev.note) m = ev.note; });
            if (m) return cb(m);
            DB.getSwap(hash, function (e2, sw) {
                cb(sw && sw.role === 'RESPONDER'
                    ? 'the counterparty locked their side but never claimed yours before the timeout'
                    : 'the counterparty never locked their side before the timeout');
            });
        });
    }
    function confirmEthRefunded(hash, next) {
        delete ethAttempt['refundE:' + hash];
        DB.getSwap(hash, function (e, cur) {
            if (cur && cur.status === DB.ST_REFUNDED) return next();
            finalize(hash, DB.EV_EXPIRED, DB.ST_REFUNDED, function (have, cb2) {
                if (!have) DB.logEvent(hash, DB.EV_EXPIRED, 'ETH', '', 'confirmed on-chain', cb2); else cb2();
            }, function () { refundReason(hash, function (reason) { notify('Swap refunded', 'Reclaimed your tokens — ' + reason); onChanged(); next(); }); });
        });
    }
    /** The counterparty refunded the ETH leg I was to receive — this swap failed for me. Mark terminal ONCE. */
    function finalizeEthLost(hash, next) {
        DB.getSwap(hash, function (e, cur) {
            if (!cur || cur.status === DB.ST_ERROR || cur.status === DB.ST_REFUNDED || cur.status === DB.ST_COMPLETE) return next();
            var note = 'counterparty refunded their ' + cur.buyAmount + ' ' + TR.labelForToken(cur.buyToken) + ' leg before you claimed it'
                + (cur.myLegIsMinima ? ' — your ' + cur.sellAmount + ' ' + TR.labelForToken(cur.sellToken) + ' lock is refundable at its timelock' : '');
            finalize(hash, DB.EV_LOST, DB.ST_ERROR, function (have, cb2) {
                if (!have) DB.logEvent(hash, DB.EV_LOST, 'ETH', cur.buyAmount, note, cb2); else cb2();
            }, function () { notify('Swap FAILED', note + '. Swap ' + hash); onChanged(); next(); });
        });
    }
    /**
     * The counterparty withdrew my ETH leg (they hold my USDT and revealed the secret) and my Minima claim never
     * confirmed. Once their coin is GONE and its timelock has passed, they reclaimed it and this swap is lost for
     * me — say so ONCE (ST_ERROR + SWAP_LOST + notify) instead of "claiming" forever. 2026-09-15: the row read
     * CLAIMING for two days after the loss, with nothing left to claim. Decision inputs, all read-only: no
     * COLLECT, no RECENT claim submission (a confirmed late claim still flips ERROR → COMPLETE via
     * confirmPendingMinima), no open coin for the hash in the deep scan, and the block past the leg's timelock —
     * from the market collector's row for the hash, or, if it never observed the lock, a bounded fallback: four
     * hours past my own ETH timelock, by when any 144-block Minima leg has long expired. Throttled per hash. */
    var LOST_FALLBACK_SECS = 4 * 3600, RECENT_SUBMIT_MS = 30 * 60 * 1000;
    function checkMinimaLost(swap, hash, next) {
        if (!swap || swap.myLegIsMinima) return next();
        var key = 'lostM:' + hash;
        if (!ethRetryDue(key)) return next();
        markEthAttempt(key);
        DB.hasEvent(hash, DB.EV_COLLECT, function (e, collected) {
            if (e || collected) return next();
            DB.getEvents(hash, function (e2, evs) {
                if (e2) return next();
                var recentSubmit = (evs || []).some(function (r) { return r.event === DB.EV_MINIMA_CLAIM_SUBMITTED && (_now() - Number(r.date || 0)) < RECENT_SUBMIT_MS; });
                if (recentSubmit) return next();
                H.currentBlock(function (e3, block) {
                    if (e3) return next();
                    H.scanByHashDeep(hash, 2, REFUND_SCAN_DEPTH, function (e4, coins) {
                        if (e4) return next();
                        var open = (coins || []).some(function (c) { return c && isMyPublishKey(H.stateAt(c, 4)) && sameHash(H.stateAt(c, 5), hash); });
                        if (open) return next();                       // still claimable — the claim path owns it
                        DB.tradeByHash(hash, function (e5, t) {
                            var expired = (t && t.timelock > 0) ? block > t.timelock
                                : (swap.myTimelock > 0 && nowUnix() > swap.myTimelock + LOST_FALLBACK_SECS);
                            if (!expired) return next();
                            finalizeMinimaLost(hash, next);
                        });
                    });
                });
            });
        });
    }
    function finalizeMinimaLost(hash, next) {
        DB.getSwap(hash, function (e, cur) {
            if (!cur || cur.status === DB.ST_ERROR || cur.status === DB.ST_REFUNDED || cur.status === DB.ST_COMPLETE) return next();
            var note = 'counterparty withdrew your ' + cur.sellAmount + ' ' + TR.labelForToken(cur.sellToken) + ' and reclaimed their '
                + cur.buyAmount + ' ' + TR.labelForToken(cur.buyToken) + ' at the timelock — our claim never posted';
            finalize(hash, DB.EV_LOST, DB.ST_ERROR, function (have, cb2) {
                if (!have) DB.logEvent(hash, DB.EV_LOST, 'minima', cur.buyAmount, note, cb2); else cb2();
            }, function () { notify('Swap FAILED', note + '. Swap ' + hash); onChanged(); next(); });
        });
    }
    // helper: log the terminal event (once) then set the terminal status.
    function finalize(hash, ev, status, logIfNeeded, done) {
        DB.hasEvent(hash, ev, function (e, have) {
            logIfNeeded(have, function () { DB.setSwapStatus(hash, status, function () { done(); }); });
        });
    }

    // ============================ swap-status visibility (native SwapEngine 0.1.84) ============================
    // Live 2026-10-26: a maker declined a buy ("too many coins") in silence; the taker saw "started" for two hours
    // and could neither learn why nor act. Now the maker SENDS every decline reason (responder.recordDecline), the
    // taker records it here, gets its deadlines + one timeout notice, and can ask for the refund by hand.
    // Informational only: nothing below changes what the engine does with funds.
    var NOTICE_RETRYING = 'retrying', NOTICE_DECLINED = 'declined';
    function sameId(a, b) { return !!a && !!b && String(a).replace(/^0x/i, '').toLowerCase() === String(b).replace(/^0x/i, '').toLowerCase(); }

    /** When things happen for a swap I initiated, or null. Unix seconds for an ETH-first lock, blocks for a
     *  Minima-first one: the maker must lock its counter-leg by respondBy (its own half-window guard refuses
     *  after that), and my lock refunds after refundAt. */
    function deadlines(s) {
        if (!s || s.role !== 'INITIATOR' || !(Number(s.myTimelock) > 0)) return null;
        var t = Number(s.myTimelock);
        return s.myLegIsMinima ? { blocks: true, respondBy: t - Number(H.CP_BLOCKS_CHECK), refundAt: t }
                               : { blocks: false, respondBy: t - Number(H.CP_SECS_CHECK), refundAt: t };
    }
    function clock(unix) { return new Date(Number(unix) * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'); }

    /** Taker: a sealed notice arrived on the TAKE channel (fromPublicId = the AUTHENTICATED sealed sender).
     *  Accepted only for MY initiator swap, only from the maker comms id recorded in TAKE_SENT; deduped per
     *  (state, reason). cb(isNew). */
    function onMakerNotice(hash, fromPublicId, state, reason, cb) {
        cb = cb || function () {};
        if (!hash || !fromPublicId) return cb(false);
        DB.getSwap(hash, function (e, s) {
            if (e || !s || s.role !== 'INITIATOR') return cb(false);
            DB.getEvents(hash, function (e2, evs) {
                if (e2) return cb(false);
                var maker = null, i;
                for (i = 0; i < evs.length; i++) if (evs[i].event === DB.EV_TAKE_SENT) maker = evs[i].note;
                if (!sameId(maker, fromPublicId)) return cb(false);
                var st = state === NOTICE_DECLINED ? NOTICE_DECLINED : NOTICE_RETRYING;
                var why = AX.take.cleanReason(reason), note = st + '|' + why;
                for (i = 0; i < evs.length; i++) if (evs[i].event === DB.EV_MAKER_NOTICE && evs[i].note === note) return cb(false);
                DB.logEvent(hash, DB.EV_MAKER_NOTICE, '', '', note, function () {
                    log('[AtomiX] maker notice ' + hash + ': ' + note);
                    notify(st === NOTICE_DECLINED ? 'Maker declined your swap' : 'Maker is retrying your swap',
                        why + (st === NOTICE_DECLINED ? ' Your lock refunds automatically at its timelock.' : '') + ' Swap ' + hash);
                    onChanged(); cb(true);
                });
            });
        });
    }

    /** Taker: once the maker's respond-by deadline passes with my swap still STARTED, say so ONCE, with when the
     *  refund opens. Device clock for the ETH case (a notice, not a fund decision). done(). */
    function noteTimeouts(block, done) {
        DB.allSwaps(function (e, all) {
            if (e) return done();
            var now = nowUnix();
            F.each(all || [], function (s, i, next) {
                var d = s && s.status === DB.ST_STARTED ? deadlines(s) : null;
                if (!d || (d.blocks ? block : now) < d.respondBy) return next();
                DB.hasEvent(s.hash, DB.EV_TIMEOUT, function (e2, have) {
                    if (e2 || have) return next();
                    DB.logEvent(s.hash, DB.EV_TIMEOUT, '', '', '', function () {
                        var when = d.blocks ? 'block ' + d.refundAt : clock(d.refundAt), h = '0x' + DB.norm(s.hash);
                        log('[AtomiX] maker timeout ' + h + ' — refund opens after ' + when);
                        notify('Maker did not respond in time', 'Your ' + s.sellAmount + ' ' + TR.labelForToken(s.sellToken) + ' refunds automatically after '
                            + when + ', app open or not. Swap ' + h);
                        onChanged(); next();
                    });
                });
            }, function () { done(); });
        });
    }

    /** The user asked for the refund now. cb(message, opened): exactly when the contract accepts it if not yet;
     *  otherwise clear the retry windows and run a settlement pass at once (ctx.kick — the host's overlap-guarded
     *  poll — else poll()). Unconfigured (the MiniDapp page) it only answers; the page then asks the service. */
    function refundNow(hash, cb) {
        DB.getSwap(hash, function (e, s) {
            if (e || !s) return cb('No such swap on this device.', false);
            if (s.status === DB.ST_REFUNDED || s.status === DB.ST_COMPLETE) return cb('This swap is already ' + s.status.toLowerCase() + '.', false);
            var d = deadlines(s);
            if (!d) return cb('Only a swap you started has a refund of your own lock.', false);
            function go() {
                delete ethAttempt['refundE:' + s.hash]; delete ethAttempt['refundM:' + s.hash]; delete ethAttempt['refundScan:' + s.hash];
                if (C && C.kick) C.kick(); else if (ready()) poll();
                cb('Refunding now — you\'ll get a notification with the transaction id.', true);
            }
            if (d.blocks) return H.currentBlock(function (eB, b) {
                // the node accepts the refund only once block > timelock (sweepExpiredMinima / checkExpiredMinima)
                if (eB || !(b > d.refundAt)) return cb('Your lock refunds after block ' + d.refundAt + (b > 0 ? ' (' + (d.refundAt - b + 1)
                    + ' blocks, about ' + Math.ceil((d.refundAt - b + 1) * H.MINIMA_BLOCK_TIME / 60) + ' min, from now).' : '.') + ' It then refunds automatically.', false);
                go();
            });
            function ethNow(k) { if (C && C.rpc) C.rpc.latestBlockTimestamp(function (eT, t) { k(eT ? nowUnix() : t); }); else k(nowUnix()); }
            ethNow(function (now) {
                // the vault accepts refund() only once chain time > timelock (checkEthContractBody)
                if (!(now > d.refundAt)) return cb('The Ethereum contract only accepts a refund after ' + clock(d.refundAt) + ' ('
                    + Math.ceil((d.refundAt - now + 1) / 60) + ' min from now). It then refunds automatically, app open or not.', false);
                go();
            });
        });
    }

    /** Card projection for one swap I started: deadlines, steps done, latest maker notice, timeout, refund tx.
     *  events = getEvents/statusEvents rows (newest first). null for a swap I did not start. Pure. */
    function visibility(s, events) {
        var d = deadlines(s);
        if (!d) return null;
        var v = { blocks: d.blocks, respondBy: d.respondBy, refundAt: d.refundAt, steps: [], notice: null,
            timedOut: false, refundSent: '', refunded: s.status === DB.ST_REFUNDED };
        var started = false, told = false;
        (events || []).forEach(function (ev) {
            if (ev.event === DB.EV_STARTED) started = true;
            else if (ev.event === DB.EV_TAKE_SENT) told = true;
            else if (ev.event === DB.EV_TIMEOUT) v.timedOut = true;
            else if (ev.event === DB.EV_REFUND_SENT && !v.refundSent) v.refundSent = String(ev.note || '');
            else if (ev.event === DB.EV_MAKER_NOTICE && !v.notice) {
                var n = String(ev.note || ''), bar = n.indexOf('|');
                v.notice = { state: bar < 0 ? n : n.slice(0, bar), reason: bar < 0 ? '' : n.slice(bar + 1), at: Number(ev.date) || 0 };
            }
        });
        if (started) v.steps.push('Locked your ' + s.sellAmount + ' ' + TR.labelForToken(s.sellToken));
        if (told) v.steps.push('Maker notified');
        if (s.status === DB.ST_CLAIMING || s.status === DB.ST_COMPLETE) v.steps.push('Maker locked — claiming');
        if (s.status === DB.ST_COMPLETE) v.steps.push('Complete');
        if (v.refundSent) v.steps.push('Refund sent');
        if (v.refunded) v.steps.push('Refunded');
        return v;
    }

    AX.settle = {
        configure: configure, ready: ready, poll: poll, confirmPendingMinima: confirmPendingMinima, CONFIRM_PER_PASS: CONFIRM_PER_PASS,
        secondEndpointAgrees: secondEndpointAgrees, amountTokenOk: amountTokenOk, stripReqToken: stripReqToken, decimalsOf: decimalsOf,
        deadlines: deadlines, onMakerNotice: onMakerNotice, noteTimeouts: noteTimeouts, refundNow: refundNow, visibility: visibility,
        NOTICE_RETRYING: NOTICE_RETRYING, NOTICE_DECLINED: NOTICE_DECLINED,
        _setNow: function (fn) { _now = fn; }, _reset: function () { ethAttempt = {}; inflight = {}; lastFail = {}; feeTold = {}; fundsTold = {}; firstEmptyRead = {}; },
        _ethAttempt: function () { return ethAttempt; },
        ETH_RETRY_SECS: ETH_RETRY_SECS
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
