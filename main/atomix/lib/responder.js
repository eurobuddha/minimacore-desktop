/**
 * responder — the MAKER's auto-responder: when a taker takes my published order I lock the counter-leg, a faithful
 * port of native SwapEngine's responder paths. TWO directions:
 *   • taker SELLS mxUSDT to me (their mxUSDT lock, receiver = my minima key, I don't hold the secret) → I pay USDT:
 *     acceptTakerSellMinima gate → lockEthCounterLeg (ETH newContract, chain-time+CP_SECS, STRICT clock).
 *   • taker BUYS mxUSDT from me (their USDT ETH lock, receiver = my eth; they announce the hash on the TAKE
 *     sentinel) → I give mxUSDT: acceptTakerBuyMinima gate → lockMinimaCounterLeg (lockFromCoins, block+CP_BLOCKS).
 *
 * FUND SAFETY (verbatim from native, the whole point of this module): the accept-guards are the boundary — auto-lock
 * ONLY if the take fits an enabled tranche of MY live ladder (per-take cap + price + minimum); the counter-leg
 * timelock anchors to CHAIN time STRICTLY (no device-clock fallback — a skew that inverts leg expiry is a loss);
 * record-before-broadcast + a persistent swap-row dedup so a lost txnpost can't double-lock (the mxUSDT leg has no
 * on-chain hash uniqueness); a burst cap + per-coin reservation so two concurrent takes never double-select a coin.
 * The OTC-deal path (state[7]=TRUE) is Phase 6 — skipped here.
 *
 * configure(ctx): { rpc, ethPriv, ethAddr, myMinimaPk, myMinimaAddr, myIdentity, getOrder(), notify?, onSwapsChanged? }.
 * getOrder() returns my current armSafe'd published order (or null if not live). Requires AX.swapdb, AX.htlc,
 * AX.ethops, AX.dec, AX.flow, AX.trading, AX.identity. Attaches to AX.responder.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, D = AX.dec, F = AX.flow, TR = AX.trading, ID = AX.identity;
    var SYM = AX.order.SYM;

    var CP_LOCK_BURST = 2, MAX_LOCK_COINS = 50, SCAN_DEPTH = 72;
    // incoming queue bounds: an announced hash whose USDT lock never appears can't be settled once the taker's own
    // TIMELOCK window is spent — drop it (else junk handshakes accumulate an eth_call per entry per poll, forever).
    var INCOMING_TTL_MS = 2 * AX.htlc.TIMELOCK_SECS * 1000, INCOMING_MAX = 128;
    // 0.1.89 (owner, 7 Dec 2026): a taker tells me about a buy BEFORE it locks USDT, and locks only once its notice was
    // accepted, within 10 minutes (agreed with the native app). A hash whose USDT lock has not appeared NOTICE_LOCK_WAIT_MS
    // after it was first seen is dropped (nothing was ever reserved for it: reservation starts only once the lock is
    // visible) and not taken up again from the same notice coin for INCOMING_TTL_MS. An OTC hash (force) never is.
    var NOTICE_LOCK_WAIT_MS = 30 * 60 * 1000, droppedAt = {};
    // cpInFlight: normHash → { c: reserved coinids csv, at: ms }; incoming: normHash → {h,t,b}
    var C = null, cpInFlight = {}, incoming = {};
    // 0.1.84 (review of 0.1.83, B3): a hash with a counter-leg send in flight is never started again by an overlapping
    // pass (the service watchdog restarts a pass after POLL_STUCK_MS while a slow send is still running; a desktop host's
    // calls are truly async). A reservation older than INFLIGHT_MAX_MS is treated as dead: a pass that threw never
    // releases its own, and must not block that hash (or the burst) until a restart.
    var INFLIGHT_MAX_MS = 15 * 60 * 1000;
    // decline reporting (native 0.1.84): takerOf = normHash → the taker's AUTHENTICATED comms id from the sealed
    // handshake (where a notice goes back to); noticesSent = normHash → count (each notice is a signed send).
    var takerOf = {}, noticesSent = {}, MAX_NOTICES_PER_HASH = 3;
    // HTLC v1.3 (review 7 Nov): hashes whose taker handshake said htlc:'1.3' — bounded with the incoming queue
    var htlc13 = {};
    var _now = function () { return Date.now(); };
    function nowUnix() { return Math.floor(_now() / 1000); }

    function configure(ctx) { C = ctx; }
    // HALTED (identitywatch): the responder is the ONE place this dapp commits fresh money against someone
    // else's lock, so the halt lands here — both onSellTake and scanIncomingBuys go through ready(). Settlement
    // of swaps already in flight is deliberately NOT gated: freezing that is how funds got stranded.
    function ready() {
        if (AX.identitywatch && AX.identitywatch.halted()) return false;
        return !!(C && C.rpc && C.ethPriv && C.ethAddr && C.myMinimaPk && C.myMinimaAddr);
    }
    function ops() { return EO.make(C.rpc, C.ethPriv, C.ethAddr); }
    function notify(t, b) { if (C && C.notify) C.notify(t, b); }
    function onChanged() { if (C && C.onSwapsChanged) C.onSwapsChanged(); }
    function myOrder() { return C && C.getOrder ? C.getOrder() : null; }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function validPos(d) { return isFinite(d) && d > 0; }
    function pair(order) { return order && order.pairs ? order.pairs[SYM] : null; }
    /** Strict positive decimal-string check for ON-CHAIN state values that later reach BigInt parsing (parseUnits):
     *  a crafted non-numeric state[1] would otherwise throw inside an async MDS callback and wedge the poll loop. */
    function validDec(s) { return /^[0-9]+(\.[0-9]+)?$/.test(String(s == null ? '' : s).trim()); }
    /** EXACT decimal compare of a vs b×c (-1/0/1). The accept-gates compared the taker's requested amount against
     *  amount×price as a DOUBLE product, and 44.4×0.99 = 43.955999999999996 < the exactly-priced 43.956 the taker
     *  (native, BigDecimal) computed — so a take sitting exactly ON the published price was silently declined every
     *  poll until it refunded at timelock (live 2026-10-05). Exactly-priced takes are the COMMON case, not an edge.
     *  Scaled-BigInt compare, exact at any length; a non-plain-decimal input (scientific notation) falls back to
     *  the old float compare, which is never worse than before. */
    function cmpAmtMul(a, b, c) {
        var re = /^[0-9]+(\.[0-9]+)?$/, as = String(a).trim(), bs = String(b).trim(), cs = String(c).trim();
        if (!re.test(as) || !re.test(bs) || !re.test(cs)) {
            var f = num(a) - num(b) * num(c); return f < 0 ? -1 : f > 0 ? 1 : 0;
        }
        function parse(s) { var i = s.indexOf('.'); return i < 0 ? [BigInt(s), 0] : [BigInt(s.slice(0, i) + s.slice(i + 1)), s.length - i - 1]; }
        var A = parse(as), B = parse(bs), C2 = parse(cs);
        var av = A[0], bv = B[0] * C2[0], d = A[1] - (B[1] + C2[1]);
        if (d < 0) av *= 10n ** BigInt(-d); else bv *= 10n ** BigInt(d);
        return av < bv ? -1 : av > bv ? 1 : 0;
    }

    // ============================ accept-guards (the fund-safety boundary) ============================
    /** Taker SELLS mxUSDT to me (they locked mxUSDT wanting USDT). Auto-lock only if it fits an enabled BID tranche:
     *  within the tranche cap AND the USDT I'd pay ≤ (mxUSDT received × tranche price), meeting my minimum. */
    function acceptTakerSellMinima(order, coin) { return sellFit(order, coin, null) !== null; }
    /** The bid a sell lock fits: its index, -1 for a legacy scalar-only order, null for none. The TIGHTEST fitting bid
     *  (lowest price) is chosen, so better-priced capacity stays for the locks that need it. hash given = a replaced
     *  order (0.1.83): a bid also needs room for this lock in its fill record, and a scalar-only order fits nothing. */
    function sellFit(order, coin, hash) {
        var p = pair(order);
        if (!p || !p.en) return null;
        if (AX.peg && AX.peg.jumpPending && (AX.peg.jumpPending() || AX.peg.pegOutdated())) return null;   // review 7 Nov: peg may be priced off an outdated MEXC mid
        var giveRaw = H.stateAt(coin, 1);                          // USDT they requested, I'd pay (ON-CHAIN, hostile)
        if (!validDec(giveRaw)) return null;                       // non-numeric → decline (never reach BigInt parse)
        var recvRaw = H.coinAmount(coin);                          // mxUSDT the taker locked, I receive
        var recvMinima = num(recvRaw);
        var giveUsdt = num(giveRaw);
        if (recvMinima <= 0 || giveUsdt <= 0) return null;         // 0-request = malformed take, decline (gas waste)
        if (validPos(p.min) && recvMinima < p.min) return null;
        if (!AX.order.meetsTakeMin(giveRaw)) return null;          // 0.1.75: the smallest swap (its USDT side, exact)
        if (!p.bids.length) return !hash && validPos(p.sell) && cmpAmtMul(giveRaw, recvRaw, p.sell) <= 0 ? -1 : null;   // legacy scalar
        for (var i = p.bids.length - 1; i >= 0; i--) {
            var t = p.bids[i];
            if (!validPos(t.p) || !validPos(t.a)) continue;
            if (recvMinima > t.a) continue;                       // per-take cap
            if (cmpAmtMul(giveRaw, recvRaw, t.p) > 0) continue;   // EXACT: I pay ≤ received × price
            if (hash && !roomFor(order, 'b' + i, hash, recvRaw, t.a)) continue;
            return i;
        }
        return null;
    }
    /** Taker BUYS mxUSDT from me (they locked USDT wanting mxUSDT). Auto-lock only if it fits an enabled ASK tranche:
     *  within the cap AND the USDT I'd receive ≥ (mxUSDT given × tranche price), meeting my minimum. */
    function acceptTakerBuyMinima(order, c) { return buyFit(order, c, null) !== null; }
    /** The ask a buy lock fits (index / -1 legacy scalar / null), the tightest (highest price) first; hash as sellFit. */
    function buyFit(order, c, hash) {
        if (AX.peg && AX.peg.jumpPending && (AX.peg.jumpPending() || AX.peg.pegOutdated())) return null;   // review 7 Nov: peg may be priced off an outdated MEXC mid
        // REAL USDT ONLY: the ETH HTLC vault is multi-token, so a taker could lock a WORTHLESS ERC20 as the paying
        // leg. Native rejects this via pairFor(c.tokenContract) (its allowlist returns null for a non-USDT token);
        // this is the same gate lockEthCounterLeg + otcVerifyBuy already enforce — never drop it on the buy path.
        if (!c.tokenContract || String(c.tokenContract).toLowerCase() !== EO.NET.usdt.toLowerCase()) return null;
        var p = pair(order);
        if (!p || !p.en) return null;
        var giveRaw = D.formatUnits(c.requestAmount, 18);                 // mxUSDT I'd give
        var recvRaw = D.formatUnits(c.amount, decimalsOf(c.tokenContract)); // USDT I'd receive
        var giveMinima = num(giveRaw);
        if (giveMinima <= 0) return null;
        if (validPos(p.min) && giveMinima < p.min) return null;
        if (!AX.order.meetsTakeMin(recvRaw)) return null;          // 0.1.75: the smallest swap (its USDT side, exact)
        if (!p.asks.length) return !hash && validPos(p.buy) && cmpAmtMul(recvRaw, giveRaw, p.buy) >= 0 ? -1 : null;   // legacy scalar
        for (var i = p.asks.length - 1; i >= 0; i--) {
            var t = p.asks[i];
            if (!validPos(t.p) || !validPos(t.a)) continue;
            if (giveMinima > t.a) continue;                       // per-take cap
            if (cmpAmtMul(recvRaw, giveRaw, t.p) < 0) continue;   // EXACT: I receive ≥ given × price
            if (hash && !roomFor(order, 'a' + i, hash, giveRaw, t.a)) continue;
            return i;
        }
        return null;
    }

    // ---- 0.1.83: honour a lock priced on my own recently REPLACED order (incident 30 Nov 2026, order.js
    //      HONOUR_GRACE_BLOCKS). Every gate above applies unchanged to a replaced order; on top, a replaced order's
    //      level is filled at most ONCE in total: fills are kept per order object and level (hash → amount, so the
    //      same lock re-judged every poll is counted once), recorded while it is current too and enforced once it is
    //      replaced. In memory: a restart forgets them, and the history with them. ----
    function fillsOf(order, key) { var f = order._fills || (order._fills = {}); return f[key] || (f[key] = {}); }
    function noteFill(order, key, hash, amt) { if (order && key) fillsOf(order, key)[normHash(hash)] = String(amt); }
    /** Does `amt` still fit level `key` of order, beside every OTHER lock already filled into it? Exact decimal. */
    function roomFor(order, key, hash, amt, size) {
        var f = fillsOf(order, key), sum = String(amt), sz = String(size), me = normHash(hash);
        if (!validDec(sz)) return false;
        for (var h in f) if (h !== me) sum = addDec(sum, f[h]);
        return D.sub(sz, sum).charAt(0) !== '-';
    }
    /** The current order answers takes: an enabled pair with a level (or a legacy best-price scalar). */
    function liveNow(o) { var p = pair(o); return !!(p && p.en && (p.bids.length || p.asks.length || validPos(p.sell) || validPos(p.buy))); }
    /** The chain tip, for the replaced-order history (it lives in the maker, which publishes). Every responder pass
     *  notes it, so a publish knows the tip it started at. */
    function noteTip(block) {
        var b = Number(block);
        if (b > 0 && !firstTip) firstTip = b;
        if (b !== declBlock) { declBlock = b; declN = 0; }
        if (AX.maker && AX.maker.noteTip) AX.maker.noteTip(block);
    }
    /** A replaced order this lock fits, `created` at most HONOUR_GRACE_BLOCKS after that order was replaced (a sell: the
     *  taker's lock coin's created block; a buy: the tip it is judged at, 0.1.84). Only while the current order is
     *  live: no live order = stop, and the history is cleared. On a match the fill is recorded. */
    function honour(fit, x, hash, created) {
        if (!AX.maker || !AX.maker.replacedOrders) return false;
        if (!liveNow(myOrder())) { AX.maker.clearHistory(); return false; }
        if (!(created > 0)) return false;
        var hs = AX.maker.replacedOrders();
        for (var k = 0; k < hs.length; k++) {
            if (created > hs[k].replacedAtBlock + AX.order.HONOUR_GRACE_BLOCKS) continue;
            var i = fit(hs[k].order, x, hash);
            if (i !== null) { noteFill(hs[k].order, (fit === sellFit ? 'b' : 'a') + i, hash, lockAmount(fit, x)); return true; }
        }
        return false;
    }
    /** What a fitted lock takes from a level, in the traded coin: the coin the taker locked (sell) / requested (buy). */
    function lockAmount(fit, x) { return fit === sellFit ? H.coinAmount(x) : D.formatUnits(x.requestAmount, 18); }
    function decimalsOf(tokenAddr) { return String(tokenAddr).toLowerCase() === EO.NET.usdt.toLowerCase() ? EO.NET.usdtDecimals : 18; }

    // ============================ Minima-leg discovery: a taker's SELL take ============================
    /** Called from settle.checkCanSwapCoin's secret-UNKNOWN branch: a mxUSDT coin locked to me that I can't claim
     *  (no secret) is a taker selling to me → lock the ETH counter-leg. Active-currency + not-OTC only. next(). */
    function onSellTake(coin, block, next) {
        if (!ready()) return next();
        noteTip(block);
        // BELT (0.1.83): settle routes only coins whose receiver (state port 4) is my key here; the scan sees everyone's
        // locks, and answering (or reporting) one I cannot claim is never right
        if (H.normKey(H.stateAt(coin, 4)) !== H.normKey(C.myMinimaPk)) return next();
        var hash = H.stateAt(coin, 5), reqTokenAddr = stripReqToken(H.stateAt(coin, 2));
        if (!/^0x[0-9A-Fa-f]{64}$/.test(String(hash || ''))) return next();   // SECURITY (review 7 Nov): 32-byte hashlocks only
        if (inFlight(hash)) return next();   // 0.1.84 (B3): this hash's counter-leg send is in flight in an overlapping pass
        // active-currency token only (a stale take of the OTHER currency after a switch would misprice)
        if (String(TR.active().tokenId).toLowerCase() !== String(coin.tokenid || '0x00').toLowerCase()) return next();
        var timelock = Number(H.stateAt(coin, 3)) || 0;
        var otc = String(H.stateAt(coin, 7)).toUpperCase() === 'TRUE';
        var tooClose = timelock - block < AX.htlc.CP_BLOCKS_CHECK;              // first leg too close to expiry
        if (tooClose && otc) return next();
        DB.hasEvent(hash, DB.EV_CPSENT, function (e, sent) {
            if (sent) return next();
            DB.getSwap(hash, function (e2, existing) {
                if (existing) {                                                  // persistent dedup (restart-proof)
                    // 0.1.83: my counter-leg row with no CPTXN_SENT: its broadcast failed with an unknown outcome
                    if (existing.role === 'RESPONDER' && !existing.myLegIsMinima && existing.status === DB.ST_LOCKED)
                        return resolveCounterLeg(coin, hash, block, existing, next);
                    return next();
                }
                // 0.1.83: a ladder lock not answered says why, once per hash and kind (an OTC lock stays quiet, as before)
                var u = unsentTries[normHash(hash)];
                if (tooClose) {
                    var why = 'this lock refunds at block ' + timelock + ', ' + (timelock - block) + ' blocks after the tip ' + block
                        + ' — under the ' + AX.htlc.CP_BLOCKS_CHECK + ' blocks this maker needs to answer it safely.';
                    // 0.1.84: after not-sent tries this is the final give-up (recorded once); a lock already past answering
                    // when this process first looked (its first pass) is recorded without a notification
                    if (u) return recordSellDecline(hash, 'gaveup', 'Not answered: gave up. The USDT counter-leg was not sent after '
                        + u.n + (u.n === 1 ? ' try' : ' tries') + ' (last: ' + u.why + ') and ' + why, next);
                    return recordSellDecline(hash, 'close', 'Not answered: ' + why, next, block === firstTip);
                }
                // 0.1.84 (N3): after UNSENT_FAST_TRIES not-sent tries in a row, try once a minute (while the lock leaves time)
                if (u && u.n >= UNSENT_FAST_TRIES && _now() - u.at < UNSENT_GAP_MS) return next();
                gateSell(coin, hash, reqTokenAddr, otc, function (ok) {          // OTC deal-match OR ladder-fit gate
                    if (!ok) return otc ? next() : recordSellDecline(hash, 'gate', sellDeclineReason(coin), next);
                    // check-and-reserve with nothing async in between (B3): an overlapping pass may have reserved meanwhile
                    if (inFlight(hash) || cpBurstFull(hash)) return next();      // waiting its turn: retried, not declined
                    reserveHash(hash, '');
                    lockEthCounterLeg(coin, hash, reqTokenAddr, next);
                });
            });
        });
    }
    /** The sell-take fund gate: an OTC lock must match an AGREED LP deal exactly; a ladder lock must fit my order, or
     *  (0.1.83) one of my orders replaced within HONOUR_GRACE_BLOCKS before the lock's coin was created. */
    function gateSell(coin, hash, reqTokenAddr, otc, cb) {
        if (otc) {
            if (!AX.otc || !AX.otc.ready()) return cb(false);
            return AX.otc.otcLpDeal(hash, function (deal) { cb(!!(deal && AX.otc.otcVerifySell(coin, deal, reqTokenAddr))); });
        }
        var cur = myOrder();
        if (!cur) return cb(false);
        var i = sellFit(cur, coin, null);
        if (i !== null) { if (i >= 0) noteFill(cur, 'b' + i, hash, lockAmount(sellFit, coin)); return cb(true); }
        cb(honour(sellFit, coin, hash, Number(coin.created)));
    }
    /** Why a ladder sell lock was not answered, in the maker's terms (reporting only — re-derives, never decides). */
    function sellDeclineReason(coin) {
        var order = myOrder(), label = TR.active().coinLabel, p = pair(order);
        if (!liveNow(order)) return 'Not answered: this maker has no live order.';
        if (AX.peg && AX.peg.jumpPending && (AX.peg.jumpPending() || AX.peg.pegOutdated()))
            return 'Not answered: the MEXC price is outdated or a price jump is pending, so no lock is answered until the market is re-priced.';
        var give = H.stateAt(coin, 1), recv = H.coinAmount(coin);
        if (!validDec(give) || !validDec(recv) || !(num(give) > 0) || !(num(recv) > 0)) return 'Not answered: this lock\'s amounts are not valid.';
        if (validPos(p.min) && num(recv) < p.min) return 'Not answered: this lock sells ' + recv + ' ' + label + ', below this maker\'s minimum of ' + p.min + '.';
        if (!AX.order.meetsTakeMin(give)) return 'Not answered: the smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(give) + '.';
        var grace = ' or replaced at most ' + AX.order.HONOUR_GRACE_BLOCKS + ' blocks before this lock was created';
        if (!p.bids.length) return 'Not answered: this lock pays ' + give + ' USDT for ' + recv + ' ' + label + ', above this maker\'s bid ' + p.sell + '.';
        var big = 0;
        for (var i = 0; i < p.bids.length; i++) if (p.bids[i].a > big) big = p.bids[i].a;
        if (num(recv) > big) return 'Not answered: this lock sells ' + recv + ' ' + label + ', more than any bid of this maker takes, current (largest ' + big + ')' + grace + '.';
        return 'Not answered: this lock pays ' + give + ' USDT for ' + recv + ' ' + label + ' (' + D.divFloor(give, recv, 10) + ' each), above this maker\'s bids, current (top '
            + p.bids[0].p + ')' + grace + '.';
    }
    /** 0.1.83: a sell lock addressed to me that I did not answer is recorded (the events table, so it survives a
     *  restart) and the host is notified. Reporting only: the dedup gates are the CPSENT event and the swap row, never
     *  this, so a lock declined now is still answered the moment it fits. No notice is sent: a sell lock carries no
     *  authenticated taker comms id (sendNotice needs takerOf, filled only by buy handshakes).
     *  0.1.84 (N4): once per hash AND kind (stored in the event's token column; a row from before 0.1.84 has none and
     *  counts as 'gate'), so a material change ('retry' → 'gaveup') is recorded once more. Kinds anyone can cause with a
     *  dust lock naming my key ('gate', 'close') take a per-poll record budget and a throttled notification; the
     *  failure kinds of a lock I really tried to answer ('retry', 'unknown', 'gaveup') are always recorded and told. */
    function recordSellDecline(hash, kind, reason, cb, quiet) {
        var dust = kind === 'gate' || kind === 'close';
        DB.getEvents(hash, function (e, evs) {
            if (e) return cb();
            for (var i = 0; evs && i < evs.length; i++) if (evs[i].event === DB.EV_DECLINED && (evs[i].token || 'gate') === kind) return cb();
            if (dust && !declineBudget()) return cb();                    // over this poll's budget: recorded on a later poll
            log('[AtomiX] sell lock ' + hash + ' not answered: ' + reason);
            DB.logEvent(hash, DB.EV_DECLINED, kind, '', reason, function () {
                if (!quiet) { if (dust) notifyDecline(reason, hash); else notify('Lock not answered', reason + ' Hashlock: ' + hash); }
                onChanged(); cb();
            });
        });
    }
    // 0.1.84 (N4): dust locks naming my key cannot flood the host or the events table
    var DECLINE_RECORDS_PER_POLL = 10, DECLINE_NOTIFY_GAP_MS = 60000;
    var firstTip = 0, declBlock = 0, declN = 0, declNotifyAt = 0, declHeld = 0;
    function declineBudget() { if (declN >= DECLINE_RECORDS_PER_POLL) return false; declN++; return true; }
    /** At most one "Lock not answered" notification per DECLINE_NOTIFY_GAP_MS; the next one counts those held back. */
    function notifyDecline(reason, hash) {
        var now = _now();
        if (declNotifyAt && now - declNotifyAt < DECLINE_NOTIFY_GAP_MS) { declHeld++; return; }
        var more = declHeld ? ' (' + declHeld + ' more lock' + (declHeld === 1 ? ' was' : 's were') + ' not answered since the last notice; each is in the node log.)' : '';
        declNotifyAt = now; declHeld = 0;
        notify('Lock not answered', reason + ' Hashlock: ' + hash + more);
    }

    /** [ETH] Lock the USDT counter-leg (now + CP_SECS, STRICT chain clock). Record-before-broadcast. next(). */
    function lockEthCounterLeg(coin, hash, reqTokenAddr, next) {
        var token = { address: EO.NET.usdt, decimals: EO.NET.usdtDecimals };
        if (String(reqTokenAddr).toLowerCase() !== token.address.toLowerCase()) { releaseHash(hash); return next(); }
        var o = ops();
        var tokenHuman = H.stateAt(coin, 1);                 // USDT the taker requested — what I lock
        var reqMinimaHuman = H.coinAmount(coin);             // mxUSDT they locked
        var receiverEth = H.stateAt(coin, 6);                // taker's ETH address (withdraws my USDT)
        // BELT (both gates route here): these are ON-CHAIN strings — a BigInt parse throw would escape the async
        // callback chain and wedge the poll loop, so decline malformed values instead of trusting the gate alone.
        var sellRaw, reqRaw;
        try { sellRaw = D.parseUnits(tokenHuman, token.decimals); reqRaw = D.parseUnits(reqMinimaHuman, 18); }
        catch (ePU) { releaseHash(hash); return next(); }
        if (sellRaw <= 0n) { releaseHash(hash); return next(); }
        ensureAllowance(o, token.address, sellRaw, function (eA, okA) {
            if (eA || !okA) { releaseHash(hash); return next(); }
            ethChainNowStrict(function (eT, chainNow) {
                if (eT) { releaseHash(hash); return next(); }   // no strict chain time → abort, retry next cycle
                var timelock = chainNow + Number(AX.htlc.CP_SECS);
                var swap = { hash: hash, role: 'RESPONDER', direction: 'MINIMA_TO_ERC20', sellToken: 'USDT',
                    sellAmount: tokenHuman, buyToken: TR.active().coinLabel, buyAmount: reqMinimaHuman,
                    counterparty: receiverEth, status: DB.ST_LOCKED, contractId: EO.contractId(hash),
                    myTimelock: timelock, myLegIsMinima: false };
                // 0.1.89: never a lock my USDT cannot cover — it would revert on chain, cost the gas, and leave the taker's
                // part waiting 2 hours. Short (or unreadable): nothing is sent, and the next block tries again.
                // 0.1.91 (re-review R4/R6/N1/N3): the check and the reservation are the ONE wallet-wide step every USDT lock
                // takes (EO.reserveUsdt, the taker's buys too). The reservation is this durable row; no row of this attempt
                // (a failed write, another attempt's row, a step given up) = nothing is sent.
                EO.reserveUsdt(o, swap, sellRaw, function (eR) {
                    if (eR && eR.short) { releaseHash(hash); return recordSellDecline(hash, 'short', 'Not answered yet: this maker\'s ' + eR.message + ' — tried again on the next block', next); }
                    if (eR) { log('[AtomiX] USDT counter-leg ' + hash + ' not reserved: ' + eR.message); releaseHash(hash); return next(); }
                    onChanged();
                    var gen = swap.resId;   // T2 (0.1.92): this reservation's unique id
                    o.newContract(C.myMinimaPk, receiverEth, hash, BigInt(timelock), token.address, sellRaw, reqRaw, false, function (eN, txhash) {
                        if (eN) return counterLegFailed(hash, eN, next, gen);
                        DB.logEvent(hash, DB.EV_CPSENT, 'ETH:' + token.address, tokenHuman, txhash, function () {
                            notify('Locked your USDT', 'Waiting for the counterparty to reveal the secret');
                            releaseHash(hash); onChanged(); next();
                        });
                    });
                });
            });
        });
    }

    // ---- 0.1.83: a failed USDT counter-leg (live 30 Nov 2026 20:10 UTC: three locks in 35 s, two answered; the third's
    //      newContract failed, its LOCKED row stayed with no CPTXN_SENT and no contract, and onSellTake dedups on that
    //      row, so it was never retried: before this only ETH_BUSY / ETH_FEE_REFUSED dropped the row, and no other
    //      failure was even logged). ethtx now says which failures PROVABLY sent nothing (err.notSent). ----
    // 0.1.84 (N3): a not-sent counter-leg is tried on each poll UNSENT_FAST_TRIES times, then once a minute, for as long
    // as the taker's lock leaves CP_BLOCKS_CHECK blocks (onSellTake's too-close rule then records the final give-up).
    // Nothing was sent, so there is nothing to lose by trying again; 0.1.83 abandoned the lock after 6 polls.
    var UNSENT_FAST_TRIES = 3, UNSENT_GAP_MS = 60000, unsentTries = {}, RESOLVE_GAP_MS = 60000, resolvedAt = {};
    // N6: the "this attempt can never land" proof is read this many Ethereum blocks below each endpoint's latest, so a
    // shallow reorg cannot undo it (the engine has no other Ethereum confirmation depth; settle reads `latest`)
    var ETH_PROOF_DEPTH = 3;
    /** N5: drop a counter-leg row so it can be locked again — never one with a CPTXN_SENT (another pass or host may have
     *  sent and recorded it meanwhile). resId given: only the very row that was judged (an overlapping pass may already
     *  have dropped it and written a new one for its own send). cb(dropped). */
    function dropRow(hash, cb, resId) {
        DB.hasEvent(hash, DB.EV_CPSENT, function (e, sent) {
            if (e || sent) return cb(false);
            if (resId == null) return DB.deleteSwap(hash, function () { cb(true); });
            DB.getSwap(hash, function (e2, row) {
                if (e2 || !row || (row.resId || '') !== (resId || '')) return cb(false);
                DB.deleteSwapIf(hash, resId, function () { cb(true); });   // N3 / T2: atomic on the unique id, a newer row is never touched
            });
        });
    }
    /** gen: the unique id (resId) of the reservation this attempt wrote; only that row is dropped (N3, T2). */
    function counterLegFailed(hash, eN, next, gen) {
        var unsent = !!(eN.notSent || eN.busy || eN.feeRefused);      // busy / fee-refused are refused before signing
        log('[AtomiX] USDT counter-leg ' + hash + (unsent ? ' not sent: ' : ' broadcast outcome unknown: ') + eN.message);
        if (unsent) return dropRow(hash, function () {   // nothing went out: drop the row, the next poll locks again
            releaseHash(hash); onChanged();
            if (eN.busy) return next();                            // the other instance is broadcasting: contention only
            var k = normHash(hash), u = unsentTries[k] || (unsentTries[k] = { n: 0, at: 0, why: '' });
            u.n++; u.at = _now(); u.why = eN.message;
            recordSellDecline(hash, 'retry', 'Not answered yet: the USDT counter-leg was not sent (' + eN.message + '). Nothing went out; it is '
                + 'tried again on each block (once a minute after ' + UNSENT_FAST_TRIES + ' tries) while this lock leaves at least '
                + AX.htlc.CP_BLOCKS_CHECK + ' blocks to answer it.', next);
        }, gen);
        // it MAY be on chain: the row stays (it is what stops a second lock), the attempt is recorded for resolveCounterLeg
        DB.logEvent(hash, DB.EV_CPTRY, 'ETH:' + EO.NET.usdt, eN.nonce == null ? '' : String(eN.nonce), eN.txHash || '', function () {
            releaseHash(hash);
            recordSellDecline(hash, 'unknown', 'Not answered yet: the USDT counter-leg broadcast got no clear answer (' + eN.message + ')'
                + (eN.txHash ? '; tx ' + eN.txHash + ', nonce ' + eN.nonce : '') + '. Ethereum is checked on each block: it is sent '
                + 'again only once two endpoints show that nonce used and no contract.', next);
        });
    }
    /** The newest recorded attempt with an unknown outcome FOR THIS ROW: { txHash, nonce } or null. B3: an attempt
     *  recorded before `since` (the current row's `created`) belongs to a row that was dropped and locked again; events
     *  survive deleteSwap, and reading it for the new row would let a second pass judge the new attempt by the old one. */
    function lastTry(hash, since, cb) {
        DB.getEvents(hash, function (e, evs) {
            for (var i = 0; !e && evs && i < evs.length; i++) if (evs[i].event === DB.EV_CPTRY && !(Number(evs[i].date) < Number(since))) {
                var n = Number(evs[i].amount);
                return cb(/^0x[0-9a-f]{64}$/i.test(String(evs[i].note || '')) && String(evs[i].amount) !== '' && n >= 0 ? { txHash: evs[i].note, nonce: n } : null);
            }
            cb(null);
        });
    }
    /** A LOCKED counter-leg row of mine with no CPTXN_SENT, seen again with the taker's lock (once a minute per hash).
     *  Contract mine on chain → CPTXN_SENT, carry on. Absent, and cantLand proves the attempt can never create it → send
     *  again if the taker's lock still leaves CP_BLOCKS_CHECK, else never-locked + ERROR with the reason. Otherwise
     *  (a row from before 0.1.83, or the nonce still free) it waits: settle's never-locked rule closes it at the latest. */
    function resolveCounterLeg(coin, hash, block, sw, next) {
        if (inFlight(hash)) return next();   // B3: this row's send is still in flight in an overlapping pass
        var k = normHash(hash), now = _now();
        if (resolvedAt[k] && now - resolvedAt[k] < RESOLVE_GAP_MS) return next();
        resolvedAt[k] = now;
        var cid = EO.contractId(hash);
        ops().getContract(cid, function (e, gc) {
            if (e) return next();
            if (gc) {
                if (String(gc.owner || '').toLowerCase() !== String(C.ethAddr).toLowerCase()) return next();
                return lastTry(hash, sw.created, function (t) {
                    DB.logEvent(hash, DB.EV_CPSENT, 'ETH:' + EO.NET.usdt, sw.sellAmount, t ? t.txHash : '', function () {
                        log('[AtomiX] USDT counter-leg ' + hash + ' is on chain after all (contract ' + cid + ')');
                        notify('Locked your USDT', 'Waiting for the counterparty to reveal the secret'); onChanged(); next();
                    });
                });
            }
            lastTry(hash, sw.created, function (t) {
                if (!t) return next();
                cantLand(cid, t, function (why) {
                    if (!why) return next();
                    var timelock = Number(H.stateAt(coin, 3)) || 0;
                    if (timelock - block >= AX.htlc.CP_BLOCKS_CHECK) return dropRow(hash, function (gone) {
                        if (!gone) return next();                          // N5: another pass or host sent it, or replaced the row
                        log('[AtomiX] USDT counter-leg ' + hash + ' never landed (' + why + ') — locking it again');
                        onChanged(); onSellTake(coin, block, next);
                    }, sw.resId);
                    DB.logEvent(hash, DB.EV_NEVER_LOCKED, 'ETH', '', why, function () {
                        DB.setSwapStatus(hash, DB.ST_ERROR, function () {
                            onChanged();
                            recordSellDecline(hash, 'gaveup', 'Not answered: gave up. The USDT counter-leg never landed (' + why + '), and this lock refunds at block '
                                + timelock + ', too close to the tip ' + block + ' to send it again.', next);
                        });
                    });
                });
            });
        });
    }
    /** cb(evidence) when attempt t can never create contract cid: on TWO endpoints, each at its own block B = latest -
     *  ETH_PROOF_DEPTH, my account nonce at B is past t.nonce (that slot is spent, by whatever tx) AND getContract at B
     *  is empty. cb(null)
     *  when it cannot be shown (the slot still free, a contract, an unreadable answer). A spent nonce cannot be mined
     *  again, so after this no tx of that attempt can lock USDT: sending again cannot double-lock. */
    function cantLand(cid, t, cb) {
        var rpc = C.rpc, eps = (rpc && rpc.endpoints) || [], i = 0, got = [], EH = AX.ethhtlc, big = AX.ethrpc.hexToBig;
        if (!rpc || typeof rpc.callOn !== 'function') return cb(null);
        (function step() {
            if (got.length >= 2) return cb('tx ' + t.txHash + ' nonce ' + t.nonce + ': ' + got.join('; '));
            if (i >= eps.length || i >= 5) return cb(null);
            var ep = eps[i++];
            rpc.callOn(ep, 'eth_getBlockByNumber', ['latest', false], function (e1, b) {
                var num; try { num = big(b && b.number); } catch (x) { num = 0n; }
                if (e1 || !(num > BigInt(ETH_PROOF_DEPTH))) return step();
                num = num - BigInt(ETH_PROOF_DEPTH);
                var tag = '0x' + num.toString(16);
                rpc.callOn(ep, 'eth_getTransactionCount', [C.ethAddr, tag], function (e2, r) {
                    var n; try { n = Number(big(r)); } catch (x) { n = -1; }
                    if (e2 || r == null || r === '' || !(n >= 0)) return step();
                    if (!(n > t.nonce)) return cb(null);                     // the slot is still free: it could yet land
                    var call = EH.getContractCall(cid);
                    rpc.callOn(ep, 'eth_call', [{ to: call.to, data: call.data }, tag], function (e3, ret) {
                        if (e3 || !/^0x[0-9a-f]{768}$/i.test(String(ret))) return step();
                        if (EH.decodeGetContract(cid, ret) != null) return cb(null);
                        got.push(ep + ' at block ' + num.toString() + ': account nonce ' + n + ', no contract');
                        step();
                    });
                });
            });
        })();
    }

    // ============================ ETH-leg discovery: a taker's BUY take (TAKE handshake) ============================
    /** Scan the TAKE sentinel for sealed hashlock announcements addressed to me, then process each. next(). */
    /** Queue an announced buy hashlock (from an OTC EXECUTE) for the next poll to process — an OTC LP has no ladder
     *  order but still must respond, so this path is independent of a published order. */
    /** Queue an announced hash. When FULL, evict the OLDEST scan entry (refusing new ones would let a 4h-TTL junk
     *  flood crowd out fresh legit takes, which are only visible in the sentinel scan ~1h). force=true (durable OTC
     *  re-arm, bounded by persisted EXECUTING deals) bypasses the cap so junk can never block an agreed deal. */
    function addIncoming(hash, force, created) {
        if (!hash) return;
        var k = normHash(hash);
        created = Number(created);
        // keep first-seen stamp; created = the take-notice coin's block (0.1.83, the earliest seen), for gateBuy's history
        if (incoming[k]) { if (created > 0 && !(incoming[k].b <= created)) incoming[k].b = created; if (force) incoming[k].f = true; return; }
        if (!force && droppedAt[k]) return;   // 0.1.89: its lock never appeared; the same notice coin does not bring it back
        var keys = Object.keys(incoming);
        if (keys.length >= INCOMING_MAX && !force) {
            var oldest = null;
            for (var i = 0; i < keys.length; i++) { if (oldest == null || incoming[keys[i]].t < incoming[oldest].t) oldest = keys[i]; }
            delete incoming[oldest];
        }
        incoming[k] = { h: hash, t: _now(), b: created > 0 ? created : 0, f: !!force };
    }
    /** Drop queue entries whose USDT lock never appeared within the taker's own spendable window. */
    function pruneIncoming() {
        var now = _now();
        for (var k in incoming) { if (now - incoming[k].t > INCOMING_TTL_MS) delete incoming[k]; }
        for (var d in droppedAt) { if (now - droppedAt[d] > INCOMING_TTL_MS) delete droppedAt[d]; }
        for (var t in takerOf) { if (!incoming[t]) { delete takerOf[t]; delete noticesSent[t]; } }   // bounded with the queue
        for (var h13 in htlc13) { if (!incoming[h13]) delete htlc13[h13]; }
    }

    /** Re-seed `incoming` from persisted EXECUTING SELL OTC deals (native SwapEngine re-arm). The in-memory set is
     *  lost on a restart and may have been consumed by the OTHER instance (fg vs bg) whose onIncomingHash is a no-op,
     *  so re-derive from the durable OtcDb every poll — else a SELL OTC deal stalls (its USDT refunds at timelock). */
    function rearmOtc(cb) {
        if (!AX.otc || !AX.otc.allDeals) return cb();
        AX.otc.allDeals(function (e, deals) {
            (deals || []).forEach(function (d) {
                if (d.role === AX.otc.ROLE_LP && d.status === AX.otc.ST_EXECUTING && d.side === AX.otc.SELL && d.hash) addIncoming(d.hash, true);
            });
            cb();
        });
    }

    function scanIncomingBuys(block, next) {
        if (!ready()) return next();
        noteTip(block);
        // 0.1.83: a current order that is not live (withdrawn, balance-blind, a host's pause / NUKE returning no order)
        // means stop — every poll, whether or not a lock is waiting, so a later resume honours nothing from before it
        if (!liveNow(myOrder()) && AX.maker && AX.maker.clearHistory) AX.maker.clearHistory();
        keepWallet(function () { rearmOtc(function () { doScanIncoming(block, next); }); });
    }
    function doScanIncoming(block, next) {
        // Scan the TAKE sentinel for LADDER buy-take handshakes if I have a live published order + identity, and
        // for MAKER NOTICES if I am a taker with a started buy waiting on a maker (0.1.39 — before this a taker
        // never read the channel, so a decline could not reach it). OTC buy-takes arrive as queued `incoming`
        // hashes (from EXECUTE / rearmOtc) and are processed regardless.
        if (!C.myIdentity) return processQueue();
        if (myOrder()) return scanTake(true);
        takerWaiting(function (waiting) { if (waiting) scanTake(false); else processQueue(); });
        function processQueue() {
            pruneIncoming();
            var hashes = [];
            for (var k in incoming) hashes.push(incoming[k].h);
            if (!hashes.length) return next();
            // ETH chain time once per cycle for the half-window guard (the clock the vault enforces); device-clock
            // fallback on error only (native SwapEngine:942 parity — never worse than native, usually better).
            C.rpc.latestBlockTimestamp(function (eT, chainNow) {
                var ethNow = eT ? nowUnix() : chainNow;
                F.each(hashes, function (hash, j, nx) { processIncomingBuy(hash, block, ethNow, nx); }, next);
            });
        }
        function scanTake(maker) {
            var addr = TR.active().takeAddr, notices = [];
            AX.mds.cmd('coinnotify action:add address:' + addr, function () {
                AX.mds.cmd('coins order:desc depth:' + SCAN_DEPTH + ' address:' + addr, function (r) {
                    var coins = (r && r.response instanceof Array) ? r.response : [];
                    for (var i = 0; i < coins.length; i++) {
                        var blob = AX.htlc.stateAt(coins[i], 99);
                        if (!blob) continue;
                        try {
                            var opened = ID.openValid(C.myIdentity, String(blob).replace(/^0x/i, ''));
                            if (!opened) continue;
                            var msg = JSON.parse(AX.hex.utf8Decode(opened.plaintext));
                            if (!msg || !msg.hash || msg.to !== C.myIdentity.publicId()) continue;
                            var authed = sameId(opened.fromPublicId, msg.from);   // the sealed signer IS the claimed sender
                            if (msg.notice != null) { if (authed) notices.push({ hash: msg.hash, from: opened.fromPublicId, state: String(msg.notice), reason: msg.reason }); continue; }
                            if (!maker) continue;
                            addIncoming(msg.hash, false, coins[i].created);
                            if (msg.htlc === '1.3') htlc13[normHash(msg.hash)] = true;
                            if (authed) takerOf[normHash(msg.hash)] = opened.fromPublicId;
                        } catch (e) { }
                    }
                    // Notices are informational (settle.onMakerNotice); sequential, then the buy queue as before.
                    F.each(notices, function (n, j, nx) {
                        if (!AX.settle || !AX.settle.onMakerNotice) return nx();
                        AX.settle.onMakerNotice(n.hash, n.from, n.state, n.reason, function () { nx(); });
                    }, function () { processQueue(); });
                });
            });
        }
    }
    function sameId(a, b) { return !!a && !!b && String(a).replace(/^0x/i, '').toLowerCase() === String(b).replace(/^0x/i, '').toLowerCase(); }
    /** A started buy of mine (ETH-first initiator) still waiting on its maker — only those can get a notice. */
    function takerWaiting(cb) {
        DB.allSwaps(function (e, all) {
            cb(!e && (all || []).some(function (s) { return s && s.role === 'INITIATOR' && s.status === DB.ST_STARTED && !s.myLegIsMinima; }));
        });
    }

    /** Find one announced buy's USDT lock by deterministic contractId, verify it's to me, run the responder path.
     *  ethNow = chain-time unix secs for the half-window guard (optional; falls back to the device clock). */
    function processIncomingBuy(hash, block, ethNow, next) {
        if (typeof ethNow === 'function') { next = ethNow; ethNow = nowUnix(); }   // legacy 3-arg callers
        if (inFlight(hash)) return next();   // 0.1.84 (B3): this hash's counter-leg lock is in flight in an overlapping pass
        noteTip(block);                      // (the poll's tip, already noted by scanIncomingBuys: the decline budget's poll)
        DB.getSwap(hash, function (e, existing) {
            if (existing) { delete incoming[normHash(hash)]; return next(); }
            DB.hasEvent(hash, DB.EV_CPSENT, function (e2, sent) {
                if (sent) { delete incoming[normHash(hash)]; return next(); }
                ops().getContract(EO.contractId(hash), function (e3, c) {
                    if (e3 || !c) return lockNotYet(hash, !e3, next);         // USDT lock not visible yet → retry (bounded)
                    if (c.withdrawn || c.refunded) { delete incoming[normHash(hash)]; return next(); }
                    // Every skip below RECORDS its reason and tells the taker (recordDecline) — the gates themselves
                    // are unchanged. Live 2026-10-26: these were bare `return next()`s and a taker waited two hours.
                    if (!c.receiver || String(c.receiver).toLowerCase() !== String(C.ethAddr).toLowerCase())   // foreign/stale
                        return recordDecline(hash, 'Maker declined: your USDT lock pays ' + (c.receiver || 'nobody') + ', not this maker\'s ' + C.ethAddr + '.', true, next);
                    if (c.timelock - ethNow < Number(AX.htlc.CP_SECS_CHECK))   // their USDT lock too close to timeout
                        return recordDecline(hash, 'Maker declined: your USDT lock expires at ' + isoUnix(c.timelock) + ', less than '
                            + Math.round(Number(AX.htlc.CP_SECS_CHECK) / 60) + ' min away — too close to its timeout to lock safely.', true, next);
                    // SECURITY (review 7 Nov, CRITICAL, mirror of APK 0.2.6): HTLC v1.2 checks SHA2(secret) EQ hash on a secret of
                    // ANY length; the vault's withdraw takes exactly 32 bytes. On an ETH-first take the TAKER makes the secret, so a
                    // 40-byte one would claim a v1.2 counter-leg my USDT withdraw can never match. Answer only a taker that can
                    // claim at HTLC v1.3 (which requires 32 bytes), and lock there.
                    if (AX.htlc.ETH_FIRST_PAUSED && !htlc13[normHash(hash)]) return recordDecline(hash, 'Maker declined: your AtomiX is too old for this maker — update it to buy with USDT (HTLC v1.3). Your USDT refunds after its timelock.', true, next);
                    gateBuy(c, hash, !!c.otc, block, function (ok) {   // OTC deal-match OR ladder-fit gate
                        if (!ok) return recordDecline(hash, buyDeclineReason(c, !!c.otc), !c.otc || !!(AX.otc && AX.otc.ready()), next);
                        withdrawGas(hash, function (gasWhy) {
                        if (gasWhy) return recordDecline(hash, gasWhy, false, next);
                        if (inFlight(hash)) return next();                   // B3: an overlapping pass reserved it meanwhile
                        if (cpBurstFull(hash)) return recordDecline(hash, 'Maker busy: already locking ' + CP_LOCK_BURST
                            + ' other buys — it retries on the next block.', false, next);
                        // B3: reserved from here (nothing async since the check) until lockMinimaCounterLeg finishes
                        reserveHash(hash, '');
                        // R4-6 (mirror of APK 0.2.3): a new liability never rests on one RPC's word — retried next cycle
                        if (AX.settle && AX.settle.secondEndpointAgrees) return AX.settle.secondEndpointAgrees(EO.contractId(hash), c, function (ok) {
                            if (!ok) { releaseHash(hash); return next(); }
                            lockMinimaCounterLeg(c, block, next);
                        });
                        lockMinimaCounterLeg(c, block, next);
                        });
                    });
                });
            });
        });
    }

    /** 0.1.97 (buy-side maker gas): a buy is answered only when the ETH not kept for the open swaps also covers ITS
     *  withdraw (the step that collects the taker's USDT once they claim; without it this maker's coins are lost).
     *  cb(reason) = not answered now, retried on the next block (an ETH top-up answers it); cb(null) = go on. */
    function withdrawGas(hash, cb) {
        AX.ethtx.reserve(C.rpc, C.ethAddr, 1, function (e, r) {
            if (e) return cb('Maker not answering yet: it could not check its ETH for the withdraw gas (' + e.message + ') — it retries on the next block.');
            if (r.free >= 0n) return cb(null);
            var why = 'Maker not answering yet: its ETH (' + AX.ethtx.ethText(r.balance) + ') does not cover the withdraw gas of this buy and its '
                + (r.n - 1) + ' other open swap' + (r.n === 2 ? '' : 's') + ' (' + AX.ethtx.ethText(r.keep + r.inFlight) + ') — it retries on the next block.';
            notifyDecline('A buy was not answered: send at least ' + AX.ethtx.ethText(-r.free) + ' on Ethereum to ' + C.ethAddr
                + ' to cover the gas of its withdraw and of your other open swaps.', hash);
            cb(why);
        });
    }

    /** 0.1.89: an announced buy whose USDT lock is not visible yet. answered = the read worked and found no contract (an
     *  RPC error proves nothing). A ladder notice is dropped once NOTICE_LOCK_WAIT_MS passed since it was first seen. */
    function lockNotYet(hash, answered, next) {
        var k = normHash(hash), inc = incoming[k];
        if (answered && inc && !inc.f && _now() - inc.t > NOTICE_LOCK_WAIT_MS) {
            delete incoming[k]; droppedAt[k] = _now();
            log('[AtomiX] buy ' + hash + ': its USDT lock did not appear within ' + (NOTICE_LOCK_WAIT_MS / 60000) + ' minutes of the notice — dropped, nothing was reserved');
        }
        next();
    }

    /** The buy-take fund gate: an OTC lock must match an AGREED LP deal exactly; a ladder lock must fit my order. */
    function gateBuy(c, hash, otc, block, cb) {
        if (otc) {
            if (!AX.otc || !AX.otc.ready()) return cb(false);
            return AX.otc.otcLpDeal(hash, function (deal) { cb(!!(deal && AX.otc.otcVerifyBuy(c, deal))); });
        }
        var cur = myOrder();
        if (!cur) return cb(false);
        var i = buyFit(cur, c, null);
        if (i !== null) { if (i >= 0) noteFill(cur, 'a' + i, hash, lockAmount(buyFit, c)); return cb(true); }
        // 0.1.83: a replaced order, only for a lock announced by a TAKE notice (scanTake records its block). 0.1.84: judged
        // at the TIP (tip <= replacedAtBlock + HONOUR_GRACE_BLOCKS), never by the notice block: a notice coin can be posted
        // in advance, so its block proves nothing about when the taker priced (a sell lock's coin is the lock itself)
        var inc = incoming[normHash(hash)];
        cb(honour(buyFit, c, hash, inc && inc.b > 0 ? Number(block) : 0));
    }

    /** Why gateBuy said no, in the taker's terms (reporting only — re-derives, never decides). */
    function buyDeclineReason(c, otc) {
        if (otc) return AX.otc && AX.otc.ready() ? 'Maker declined: no agreed OTC deal matches this lock.'
                                                 : 'Maker\'s OTC desk is not running yet — it retries.';
        var order = myOrder(), label = TR.active().coinLabel;
        if (!order) return 'Maker declined: this maker has no live order right now.';
        if (!c.tokenContract || String(c.tokenContract).toLowerCase() !== EO.NET.usdt.toLowerCase())
            return 'Maker declined: your lock pays token ' + (c.tokenContract || 'unknown') + ', not USDT ' + EO.NET.usdt + '.';
        var p = pair(order);
        if (!p || !p.en) return 'Maker declined: this maker is not selling ' + label + ' right now.';
        var give = D.formatUnits(c.requestAmount, 18), recv = D.formatUnits(c.amount, decimalsOf(c.tokenContract));
        if (!(num(give) > 0)) return 'Maker declined: your lock asks for no ' + label + '.';
        if (validPos(p.min) && num(give) < p.min) return 'Maker declined: you asked for ' + give + ' ' + label + ', below this maker\'s minimum of ' + p.min + '.';
        if (!AX.order.meetsTakeMin(recv)) return 'Maker declined: the smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(recv) + '.';
        var levels = p.asks.length ? p.asks.map(function (t) { return t.p + ' up to ' + t.a; }).join(', ') : (p.buy + ' (any size)');
        return 'Maker declined: you pay ' + recv + ' USDT for ' + give + ' ' + label + '; none of this maker\'s asks fits (price up to size: ' + levels + ').';
    }
    function isoUnix(t) { return new Date(Number(t) * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'); }

    /** Maker: record WHY a buy was not locked, once per (hash, reason) via the events log, and tell the taker
     *  (sealed, on the TAKE channel, at most MAX_NOTICES_PER_HASH per hash). fin = never (declined) vs retrying.
     *  Reporting only — never changes what happens to funds. cb() always. */
    function recordDecline(hash, reason, fin, cb) {
        cb = cb || function () {};
        if (!hash || !reason) return cb();
        DB.getEvents(hash, function (e, evs) {
            if (e) return cb();
            for (var i = 0; i < evs.length; i++) if (evs[i].event === DB.EV_DECLINED && evs[i].note === reason) return cb();
            if (!declineBudget()) return cb();                         // 0.1.84 (N4): over this poll's budget, a later poll
            log('[AtomiX] buy ' + hash + ' not locked: ' + reason);
            DB.logEvent(hash, DB.EV_DECLINED, '', '', reason, function () {
                sendNotice(hash, fin ? 'declined' : 'retrying', reason);
                onChanged(); cb();
            });
        });
    }
    function sendNotice(hash, state, reason) {
        var k = normHash(hash), to = takerOf[k], n = noticesSent[k] || 0;
        if (!to || !C || !C.myIdentity || !AX.take || n >= MAX_NOTICES_PER_HASH) return;
        noticesSent[k] = n + 1;
        try {
            AX.take.notice(C.myIdentity, to, C.myIdentity.publicId(), hash, state, reason, function (err) {
                if (err) log('[AtomiX] notice not sent for ' + hash + ': ' + (err.message || err));
            });
        } catch (ex) { log('[AtomiX] notice not sent for ' + hash + ': ' + ex.message); }
    }

    /** [Minima] Lock the mxUSDT counter-leg (block + CP_BLOCKS) from largest-first reserved coins. next(). */
    var lastCoinDecline = 0;
    function lockMinimaCounterLeg(c, block, next) {
        var hash = c.hashlock, timelock = block + Number(AX.htlc.CP_BLOCKS);
        var reqMinimaHuman = D.formatUnits(c.requestAmount, 18);    // mxUSDT they want from me
        var receiverPubkey = c.minimaPublicKey;
        var actTok = TR.active().tokenId;
        H.myFreeCoins(actTok, function (e, coins) {
            if (e) {
                releaseHash(hash);
                if (!lastCoinDecline || Date.now() - lastCoinDecline >= 1800000) {
                    lastCoinDecline = Date.now();
                    notify('Buy request declined', e.message + ' Hashlock: ' + hash);
                }
                return recordDecline(hash, 'Maker wallet: ' + e.message + ' — it consolidates automatically and retries.', false, next);
            }
            if (actTok !== TR.active().tokenId) {
                releaseHash(hash);
                return recordDecline(hash, 'Maker switched market while locking — it retries.', false, next);
            }
            var picked = selectCoins(coins, reqMinimaHuman);
            if (!picked.ids.length) {
                releaseHash(hash);
                notify('Buy request declined', 'Not enough free ' + TR.active().coinLabel + ' to fill ' + reqMinimaHuman);
                return recordDecline(hash, 'Maker wallet: not enough free ' + TR.active().coinLabel + ' to fill ' + reqMinimaHuman
                    + ' — it retries as its coins free up.', false, next);
            }
            reserveHash(hash, picked.ids.join(','));
            var swap = { hash: hash, role: 'RESPONDER', direction: 'ERC20_TO_MINIMA', sellToken: TR.active().coinLabel,
                sellAmount: reqMinimaHuman, buyToken: 'USDT', buyAmount: D.formatUnits(c.amount, decimalsOf(c.tokenContract)),
                counterparty: receiverPubkey, status: DB.ST_LOCKED, contractId: c.contractId,
                myTimelock: timelock, myLegIsMinima: true };
            // B3: the row is the durable dedup (a Minima lock has no on-chain hash uniqueness); re-read it under the reservation
            DB.getSwap(hash, function (eS, ex) {
            if (eS || ex) { releaseHash(hash); return next(); }
            DB.upsertSwap(swap, function () {
                onChanged();
                // 0.1.81: no change address is passed — lockFromCoins reads a fresh one from the node (getaddress, on this
                // service's command channel) whenever there is change. It used to be C.myMinimaAddr, the persisted swap
                // identity, which identitywatch cannot always prove owned: on an orphaned install, largest-first selection
                // sent almost a whole coin of change to an address nobody can spend.
                H.lockFromCoins({ coinids: picked.ids, totalSelected: picked.sum, amount: reqMinimaHuman,
                    requestAmount: reqMinimaHuman, reqToken: 'minima', receiverPubkey: receiverPubkey, ownerEthKey: C.ethAddr,
                    hashlock: hash, timelockBlock: timelock, otc: 'FALSE', myPubkey: C.myMinimaPk, tokenId: actTok,
                    htlc13: !!htlc13[normHash(hash)] },
                function (eL, txpowid) {
                    if (eL) {
                        // a build failure (no POSTED: tag) provably didn't broadcast → drop the row so it can retry. That
                        // includes every err.nothingBuilt (a failed change-address read): no EV_CPSENT, the hash stays in
                        // `incoming`, so the next poll locks it again
                        if (String(eL.message).indexOf('POSTED:') !== 0) {
                            dropRow(hash, function () {});   // N5: never a row with a CPTXN_SENT
                            releaseHash(hash);
                            return recordDecline(hash, 'Maker lock failed: ' + eL.message + ' — it retries on the next block.', false, next);
                        }
                        releaseHash(hash); return next();   // may have broadcast — the swap row is the dedup
                    }
                    DB.logEvent(hash, DB.EV_CPSENT, 'minima', reqMinimaHuman, txpowid, function () {
                        delete incoming[normHash(hash)];
                        notify('Locked your ' + TR.active().coinLabel, 'Waiting for the counterparty to reveal the secret');
                        releaseHash(hash); onChanged(); next();   // coin freed on confirm elsewhere; row is the durable dedup
                    });
                });
            });
            });
        });
    }

    /** Largest-first coin selection totalling ≥ need, skipping coins reserved by other in-flight locks. */
    function selectCoins(coins, needHuman) {
        var used = {};
        flights();
        for (var k in cpInFlight) { var v = cpInFlight[k].c; if (v) v.split(',').forEach(function (u) { if (u) used[u] = 1; }); }
        var pool = [];
        for (var i = 0; i < coins.length; i++) {
            var cid = coins[i].coinid, amt = H.coinAmount(coins[i]);
            if (!cid || used[cid]) continue;
            pool.push({ id: cid, amt: amt });
        }
        pool.sort(function (a, b) { return Number(b.amt) - Number(a.amt); });   // largest-first → fewest inputs
        var ids = [], sum = '0';
        for (var m = 0; m < pool.length && ids.length < MAX_LOCK_COINS; m++) {
            ids.push(pool[m].id); sum = addDec(sum, pool[m].amt);
            if (Number(D.sub(sum, needHuman)) >= 0) return { ids: ids, sum: sum };   // covered need
        }
        return { ids: [], sum: '0' };   // can't cover need in one tx
    }
    function addDec(a, b) { return D.sub(a, D.sub('0', b)); }   // a + b via a - (0 - b)

    // ---- wallet keeper: keep the active token's coins inside the band the engine can trade with ----
    // Every sell take lands as a new coin, so a busy maker fragments until the safe coin read (53 tokens / 200
    // MINIMA, htlc.guardedCoins) refuses and EVERY buy is declined (live 2026-10-26: 56 MxUSD coins). Merge well
    // before that; split when a single coin would serialise concurrent takes. Same commands as native AtomiX's
    // manual Wallet tools (MinimaHtlc.consolidateCoins / splitCoins). A split leaves 10 coins, merging stops at 30,
    // so the two can never chase each other.
    // coinage:3 — the node refuses anything lower on send AND consolidate ("Coinage MUST be >= 3", GlobalParams
    // MINIMA_CONFIRM_DEPTH). A failed op is logged, never notified, and the next try of THAT op backs off (2 min
    // doubling, 1 h cap; merge and split count separately) so a wallet the node will not split cannot raise a
    // notification every 2-3 minutes, and a failing split never slows a needed merge.
    //
    // The split names an address (consolidate does not: the node picks its own). It is the swap identity
    // (C.myMinimaAddr, persisted), and nothing else proves the node still owns it — identitywatch fails open by design
    // and an orphaned identity after a reseed has cost money for real. So immediately before every split the keeper
    // PROVES ownership (proveOwned: `scripts address:` is a simple row whose public key is in a COMPLETE `keys` list);
    // anything less sends nothing. The split also moves only HALF the sendable balance (9 coins; the other half
    // comes back as the node's own change coin = 10 coins): two takes at once is the whole purpose (CP_LOCK_BURST
    // is 2), and the large change coin still backs the biggest take.
    var KEEP_MERGE_ABOVE = 30, KEEP_MERGE_ABOVE_MINIMA = 120, KEEP_MERGE_INPUTS = 20;
    var KEEP_SPLIT_BELOW = 2, KEEP_SPLIT_INTO = 10, KEEP_GAP_MS = 120000, KEEP_BACKOFF_MAX_MS = 3600000;
    var keepBusy = false, keepLast = 0, keepFails = { merge: 0, split: 0 }, keepLastOf = { merge: 0, split: 0 };
    function keepGap(kind) { return Math.min(KEEP_GAP_MS * Math.pow(2, kind ? keepFails[kind] : 0), KEEP_BACKOFF_MAX_MS); }
    /** Pure: what (if anything) to run for this settled balance. null = wallet is fine. */
    function keepPlan(b, tokenId, myAddr) {
        if (!b || !isHexTok(tokenId) || Number(b.unconfirmed) !== 0) return null;   // only ever act on a settled wallet
        var minima = String(tokenId).toLowerCase() === '0x00';
        if (b.coins > (minima ? KEEP_MERGE_ABOVE_MINIMA : KEEP_MERGE_ABOVE))
            return { kind: 'merge', cmd: 'consolidate tokenid:' + tokenId + ' coinage:3 maxcoins:' + KEEP_MERGE_INPUTS + ' maxsigs:5',
                why: b.coins + ' coins (keeping it at or below ' + (minima ? KEEP_MERGE_ABOVE_MINIMA : KEEP_MERGE_ABOVE) + ')' };
        if (b.coins < KEEP_SPLIT_BELOW && Number(b.sendable) >= KEEP_SPLIT_INTO && myAddr) {
            var half = D.divFloor(b.sendable, '2', 8);   // truncated, never rounded
            return { kind: 'split', addr: myAddr, cmd: 'send amount:' + half + ' address:' + myAddr + ' tokenid:' + tokenId
                + ' split:' + (KEEP_SPLIT_INTO - 1) + ' coinage:3 mine:true',
                why: b.coins + ' coin holding ' + b.sendable + ', ' + half + ' split off (two takes cannot share one coin)' };
        }
        return null;
    }
    function isHexTok(t) { return /^0x[0-9a-fA-F]+$/.test(String(t || '')); }
    /** Does the node own `addr` RIGHT NOW? cb(null) when proven, cb(reason) otherwise. Proven = `scripts address:`
     *  answers a simple (single-key) row for exactly that address AND its public key is in a COMPLETE key list
     *  (htlc.loadKeys: every key the node reports came back well-formed). A failed or incomplete read is not proof. */
    function proveOwned(addr, cb) {
        AX.mds.cmdR('scripts address:' + addr, function (err, row) {
            if (err || !row || typeof row !== 'object') return cb('the node has no script for ' + addr + (err ? ' (' + err.message + ')' : ''));
            var a = String(addr).toUpperCase();
            if (String(row.miniaddress || '').toUpperCase() !== a && String(row.address || '').toUpperCase() !== a)
                return cb('the node answered a different address for ' + addr);
            if (!(row.simple === true || String(row.simple) === 'true') || !row.publickey)
                return cb(addr + ' is not a simple single-key address of this node');
            H.loadKeys(function (eK, keys) {
                if (eK || !keys || !keys.complete) return cb('key list read failed or incomplete' + (eK ? ' (' + eK.message + ')' : ''));
                if (keys.indexOf(H.normKey(row.publickey)) < 0) return cb('public key ' + row.publickey + ' of ' + addr + ' is not in the node\'s key list (' + keys.length + ' keys)');
                cb(null);
            });
        });
    }
    /** Runs at most one merge/split, never while a counter-leg lock holds coins; never waits for it (next() now). */
    function keepWallet(next) {
        if (keepBusy || flights().length || _now() - keepLast < KEEP_GAP_MS) return next();
        var tok = TR.active().tokenId;
        H.tokenBalance(tok, function (e, b) {
            var plan = e ? null : keepPlan(b, tok, C && C.myMinimaAddr);
            if (!plan || keepBusy || flights().length || _now() - keepLastOf[plan.kind] < keepGap(plan.kind)) return next();
            keepBusy = true; keepLast = keepLastOf[plan.kind] = _now();
            var label = TR.active().coinLabel, title = plan.kind === 'merge' ? 'Merging ' + label + ' coins' : 'Splitting ' + label + ' coins';
            function failed(why) {
                keepBusy = false; keepLast = keepLastOf[plan.kind] = _now(); keepFails[plan.kind]++;
                log('[AtomiX] wallet keeper ' + plan.kind + ' failed (next try in ' + Math.round(keepGap(plan.kind) / 60000) + ' min): ' + why);
            }
            function run() {
                log('[AtomiX] wallet keeper: ' + plan.kind + ' — ' + plan.why + ' — ' + plan.cmd);
                AX.mds.cmdR(plan.cmd, function (err, resp) {
                    var id = resp && (resp.txpowid || (resp.txpow && resp.txpow.txpowid)) || '';
                    if (err) return failed(err.message);
                    keepBusy = false; keepLast = keepLastOf[plan.kind] = _now(); keepFails[plan.kind] = 0;
                    log('[AtomiX] wallet keeper ' + plan.kind + ' posted ' + id); notify(title, plan.why + '. Coins stay in your wallet.' + (id ? ' txpow ' + id : ''));
                });
            }
            if (!plan.addr) run();
            else proveOwned(plan.addr, function (why) { if (why) failed('not sent — ' + why); else run(); });
            next();
        });
    }
    function log(s) { try { if (g.MDS && g.MDS.log) g.MDS.log(s); } catch (e) { } }

    // ---- burst + reservation ----
    /** The live reservations (expired ones dropped). */
    function flights() {
        var now = _now();
        for (var k in cpInFlight) if (now - cpInFlight[k].at > INFLIGHT_MAX_MS) delete cpInFlight[k];
        return Object.keys(cpInFlight);
    }
    function inFlight(hash) { flights(); return normHash(hash) in cpInFlight; }
    function cpBurstFull(hash) { return flights().length >= CP_LOCK_BURST && !inFlight(hash); }
    function reserveHash(hash, coinCsv) { cpInFlight[normHash(hash)] = { c: coinCsv || '', at: _now() }; }
    function releaseHash(hash) { delete cpInFlight[normHash(hash)]; }
    function normHash(h) { return String(h).replace(/^0x/i, '').toLowerCase(); }
    function stripReqToken(raw) { if (!raw) return ''; var s = String(raw); if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1); if (s.indexOf('ETH:') === 0) s = s.slice(4); return s; }

    // ---- non-blocking allowance gate (F4 zero-first) — the SINGLE shared copy in AX.ethops (one pending map
    // for engine + responder, so the two callers can't each fire a duplicate MAX approve). ----
    function ensureAllowance(o, token, needed, cb) { EO.ensureAllowance(o, token, needed, cb); }

    /** CHAIN time for the counter-leg — STRICT (no device-clock fallback). cb(err, unixSecs). Rejects a >24h skew. */
    function ethChainNowStrict(cb) {
        C.rpc.latestBlockTimestamp(function (e, chain) {
            if (e) return cb(e);
            if (Math.abs(chain - nowUnix()) > 24 * 60 * 60) return cb(new Error('chain/device clock skew too large'));
            cb(null, chain);
        });
    }

    AX.responder = {
        configure: configure, ready: ready,
        acceptTakerSellMinima: acceptTakerSellMinima, acceptTakerBuyMinima: acceptTakerBuyMinima,
        onSellTake: onSellTake, scanIncomingBuys: scanIncomingBuys, processIncomingBuy: processIncomingBuy, addIncoming: addIncoming,
        recordDecline: recordDecline, buyDeclineReason: buyDeclineReason, MAX_NOTICES_PER_HASH: MAX_NOTICES_PER_HASH,
        sellDeclineReason: sellDeclineReason,
        _takerOf: function () { return takerOf; },
        _reset: function () { EO._resetUsdtGate(); cpInFlight = {}; incoming = {}; droppedAt = {}; takerOf = {}; noticesSent = {}; htlc13 = {}; unsentTries = {}; resolvedAt = {};
            firstTip = 0; declBlock = 0; declN = 0; declNotifyAt = 0; declHeld = 0; EO._resetApprovals(); },
        UNSENT_FAST_TRIES: UNSENT_FAST_TRIES, UNSENT_GAP_MS: UNSENT_GAP_MS, DECLINE_RECORDS_PER_POLL: DECLINE_RECORDS_PER_POLL,
        DECLINE_NOTIFY_GAP_MS: DECLINE_NOTIFY_GAP_MS, ETH_PROOF_DEPTH: ETH_PROOF_DEPTH, INFLIGHT_MAX_MS: INFLIGHT_MAX_MS,
        _htlc13: function () { return htlc13; }, _setNow: function (fn) { _now = fn; EO._setNow(fn); },
        _selectCoins: selectCoins, keepPlan: keepPlan, keepWallet: keepWallet, _resetKeeper: function () { keepBusy = false; keepLast = 0; keepFails = { merge: 0, split: 0 }; keepLastOf = { merge: 0, split: 0 }; }, proveOwned: proveOwned, _incoming: function () { return incoming; }, pruneIncoming: pruneIncoming,
        CP_LOCK_BURST: CP_LOCK_BURST, INCOMING_TTL_MS: INCOMING_TTL_MS, INCOMING_MAX: INCOMING_MAX,
        NOTICE_LOCK_WAIT_MS: NOTICE_LOCK_WAIT_MS, USDT_GATE_MAX_MS: EO.USDT_GATE_MAX_MS
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
