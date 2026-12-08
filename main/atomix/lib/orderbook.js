/**
 * orderbook — port of native swap/SwapOrderBook.java + the MainActivity routing (bestMakers/aggSide quote helpers).
 * Publishes/scans the shared on-chain order book (Ed25519-signed 1-nano coins at the currency's sentinel),
 * freshest-per-signer, tombstone-aware, age-limited (a maker that stopped re-publishing drops out), largest-cap-first
 * at equal price. Attaches to AX.book.
 * Requires AX.mds, AX.identity, AX.sodium, AX.hex, AX.order, AX.trading, AX.htlc, AX.flow.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var M = AX.mds, ID = AX.identity, S = AX.sodium, H = AX.hex, O = AX.order, TR = AX.trading;

    var SCAN_DEPTH = Math.floor(3600 / 50);   // 72 blocks (~1h): reaches past the longest live window (60 blocks, legacy, 0.1.81)
    var SYM = O.SYM;

    function sentinel() { return TR.active().orderBookAddr; }

    // ---------- publish ----------
    /** Sign the order's canonical JSON with the identity's signSk and post it as a 1-nano coin at the sentinel. */
    function publish(me, order, cb) {
        order.ts = nowMs();
        order.cid = me.publicId();
        order.ka = O.KEEPALIVE_SECS;   // 0.1.76: the cadence this maker promises; takers drop the order once it lapses
        order.asksNeedHtlc13 = !!AX.htlc.ETH_FIRST_PAUSED;   // review 7 Nov (HTLC v1.3): asks go out as bal.m13, v1.3 takers only
        // 0.1.83: clean decimal prices, in place, so the order the maker keeps answering against IS the one signed here
        O.cleanPrices(order);
        var msg = H.utf8(O.canonicalJson(order));
        var sig = S.signDetached(msg, me.signSk);
        var state = { '1': '0x' + H.to(me.signPk), '2': '0x' + H.to(sig), '99': '0x' + H.to(msg) };
        var cmd = 'send amount:0.000000001 address:' + sentinel() + ' tokenid:0x00 state:' + JSON.stringify(state);
        M.cmdR(cmd, function (err, resp, full) { cb(err, full); });
    }

    /** publishFresh: stamp the sendable balance (contract-locked coins excluded), then publish. */
    function publishFresh(me, order, cb) {
        M.cmdR('balance tokenid:' + TR.active().tokenId, function (err, r) {
            if (!err && r && r[0]) order.minimaAvail = Number(r[0].sendable) || 0;
            publish(me, order, cb);
        });
    }

    // ---------- scan + verify ----------
    /** scan(cb(err, bookMap)) — bookMap: signerPk(0x…) → freshest verified Order, only while it is live (buildBook).
     *  The chain tip is read right AFTER the coins, in the same scan: every coin in that answer was created at or before
     *  it, so an age can come out too old, never too young. No tip → cb(err) (the caller keeps its last book; the
     *  take-time check refuses). */
    function scan(cb) {
        var addr = sentinel();
        M.cmd('coinnotify action:add address:' + addr, function () {
            M.cmd('coins order:desc depth:' + SCAN_DEPTH + ' address:' + addr, function (r) {
                var coins = (r && r.response instanceof Array) ? r.response : [];
                AX.htlc.currentBlock(function (eB, tip) {
                    if (eB || !(tip > 0)) return cb(eB || new Error('the chain tip could not be read'));
                    cb(null, buildBook(coins, tip));
                });
            });
        });
    }

    /** The ONE place the taker's book is built (Market rows, best-maker quote, sweep planner and the take-time
     *  makerLive all read it). The freshest order per signer is picked over every coin first, and only then is that
     *  order's age tested: a maker's newest order decides, so an older live order can never resurface because the
     *  newer one (a tombstone, or a shorter `ka`) aged out first. o.age = tip - the coin's created block. */
    function buildBook(coins, tip) {
        var all = {}, book = {}, pk;
        for (var i = 0; i < coins.length; i++) {
            var o = verifyCoin(coins[i]);
            if (!o) continue;
            o.age = Math.max(0, tip - Number(coins[i].created));   // NaN (no created block) stays NaN: not live
            mergeFreshest(all, o);
        }
        for (pk in all) if (O.isFresh(all[pk])) book[pk] = all[pk];
        return book;
    }

    /** "maker last seen ~7 min ago" for a scanned order ('' when it carries no age). */
    function seenText(o) {
        if (!o || !(o.age >= 0)) return '';
        if (o.age === 0) return 'maker last seen in the latest block';
        return 'maker last seen ~' + Math.round(o.age * O.BLOCK_SECS / 60) + ' min ago (' + o.age + (o.age === 1 ? ' block)' : ' blocks)');
    }

    /** Recover signer from state[1], verify the detached Ed25519 sig over state[99], parse the order. */
    function verifyCoin(coin) {
        try {
            var orderHex = stateVal(coin, 99), pkHex = stateVal(coin, 1), sigHex = stateVal(coin, 2);
            if (!orderHex || !pkHex || !sigHex) return null;
            var msg = H.from(orderHex), pk = H.from(pkHex), sig = H.from(sigHex);
            if (sig.length !== 64 || pk.length !== 32) return null;
            if (!S.signVerify(sig, msg, pk)) return null;
            var o = O.fromJson(JSON.parse(H.utf8Decode(msg)));
            o.signerPk = '0x' + H.to(pk);
            o.coinid = coin.coinid || '';
            return o;
        } catch (e) { return null; }
    }

    function stateVal(coin, port) { return AX.htlc.stateAt(coin, port); }

    /** Freshest-per-signer by ts — a newer tombstone (no liquidity) suppresses older live orders. */
    function mergeFreshest(book, o) {
        var prev = book[o.signerPk];
        if (!prev || o.ts > prev.ts) book[o.signerPk] = o;
    }

    // ---------- routing helpers (native SwapOrderBook.levelCap/pxKey/compareForFill + makerLive) ----------
    /** Balance-clamped take cap of a level, in mxUSDT. sell → usdtAvail/price; buy → minimaAvail. 0 if price ≤ 0. */
    function levelCap(o, l, sell) {
        if (!o || !l || l.p <= 0) return 0;
        return sell ? Math.min(l.a, o.usdtAvail / l.p) : Math.min(l.a, o.minimaAvail);
    }
    /** Quantized 8dp price key so equal quotes tie exactly (transitive comparator). */
    function pxKey(price) { return Math.round(price * 1e8); }
    /** Fill order: best price first (sell → highest bid, buy → lowest ask), then DEEPEST maker first at equal price. */
    function compareForFill(oa, la, ob, lb, sell) {
        var ka = la ? pxKey(la.p) : 0, kb = lb ? pxKey(lb.p) : 0;
        var byPrice = sell ? cmp(kb, ka) : cmp(ka, kb);
        if (byPrice !== 0) return byPrice;
        return cmp(levelCap(ob, lb, sell), levelCap(oa, la, sell));   // larger cap first
    }
    function cmp(a, b) { return a < b ? -1 : (a > b ? 1 : 0); }

    /** Take-time guard: is a maker still live on the side a taker needs? sell → its bids; buy → its asks. */
    function makerLive(cur, sell) {
        if (!cur) return false;
        return (sell ? O.effectiveBids(cur, SYM) : O.effectiveAsks(cur, SYM)).length > 0;
    }

    /** 0.1.89 (owner, 7 Dec 2026): just before a part locks, does maker order `o` STILL take it at its price and size?
     *  sell (I sell coins into a bid): some bid pays at least what I asked — usdt <= minima × price — and takes minima
     *  (size and the maker's balance, levelCap). buy (I buy from an ask): some ask sells minima for at most what I pay —
     *  usdt >= minima × price. Levels as every taker path reads them (effectiveBids/Asks: enabled, at least $5). The
     *  price test is exact (AX.dec); a price that is not a plain decimal falls back to the float product, as the
     *  responder's gate does. null = it does; otherwise why it does not, in the trader's terms.
     *  R3 (review of 0.1.89): judged on the amount the lock will actually carry (a sell's coin amount: htlc.maybeGrain; a
     *  buy's requestAmount: grain6) against the responder's own acceptance rules (sellFit/buyFit): the pair's minimum
     *  trade size (recv/give < min → declined, the same float compare) and the smallest swap (order.meetsTakeMin). */
    var PLAIN = /^[0-9]+(\.[0-9]+)?$/;
    function levelCovers(o, sell, minima, usdt) {
        if (!o) return 'the maker is no longer in the book';
        var lv, D = AX.dec, label = TR.active().coinLabel, q = String(minima);
        // total: a hook that throws inside the book scan's callback would never answer and hang the part
        try { lv = sell ? O.effectiveBids(o, SYM) : O.effectiveAsks(o, SYM); } catch (e) { lv = []; }
        if (!lv.length) return 'the maker no longer ' + (sell ? 'buys' : 'sells') + ' ' + label;
        try { q = sell ? (AX.htlc && AX.htlc.maybeGrain ? String(AX.htlc.maybeGrain(q, TR.active().tokenId)) : q) : D.grain6(q); } catch (e) { q = String(minima); }
        var pr = o.pairs && o.pairs[SYM], min = pr ? Number(pr.min) || 0 : 0;
        if (isFinite(min) && min > 0 && Number(q) < min) return 'the maker takes at least ' + min + ' ' + label + ' in one swap (this part: ' + q + ' ' + label + ')';
        try { if (!O.meetsTakeMin(usdt)) return 'this part (' + usdt + ' USDT) is under the smallest swap the maker answers'; } catch (e) { return 'this part\'s USDT amount (' + usdt + ') is not valid'; }
        minima = q;
        var m = Number(minima), best = null;
        for (var i = 0; i < lv.length; i++) {
            var l = lv[i], p = String(l.p), cap = levelCap(o, l, sell);
            if (!(m > 0) || m > cap * (1 + 1e-12)) continue;
            var ok;
            if (PLAIN.test(p) && PLAIN.test(String(minima)) && PLAIN.test(String(usdt))) {
                var d = D.sub(D.mulFloor(minima, p, 30), usdt);   // minima × price − usdt, exact (30 dp holds any 18 dp × 12 dp)
                ok = sell ? d.charAt(0) !== '-' : (d.charAt(0) === '-' || !/[1-9]/.test(d));
            } else ok = sell ? Number(usdt) <= m * l.p : Number(usdt) >= m * l.p;
            if (ok) return null;
            if (!best || (sell ? l.p > best.p : l.p < best.p)) best = l;
        }
        return best ? 'the maker\'s price moved: its best ' + (sell ? 'bid' : 'ask') + ' that takes ' + minima + ' is now ' + best.p + ' (this part: ' + usdt + ' USDT for ' + minima + ')'
            : 'the maker\'s levels no longer take ' + minima + ' ' + TR.active().coinLabel + ' in one swap';
    }

    // ---------- quote (native bestMakers): best non-own bid/ask across the book, deepest-first at equal price ----
    function bestMakers(book, myPublicId) {
        var r = { bidMaker: null, askMaker: null, bidLevel: null, askLevel: null,
                  bestBid: 0, bestAsk: 0, bidCap: 0, askCap: 0 };
        for (var pk in book) {
            var o = book[pk];
            if (isMine(o, myPublicId)) continue;
            var b = O.effectiveBids(o, SYM), a = O.effectiveAsks(o, SYM), i;
            for (i = 0; i < b.length; i++) {
                var bc = levelCap(o, b[i], true);
                if (bc > 0 && (r.bidMaker == null || compareForFill(o, b[i], r.bidMaker, r.bidLevel, true) < 0)) {
                    r.bestBid = b[i].p; r.bidMaker = o; r.bidLevel = b[i]; r.bidCap = bc;
                }
            }
            for (i = 0; i < a.length; i++) {
                var ac = levelCap(o, a[i], false);
                if (ac > 0 && (r.askMaker == null || compareForFill(o, a[i], r.askMaker, r.askLevel, false) < 0)) {
                    r.bestAsk = a[i].p; r.askMaker = o; r.askLevel = a[i]; r.askCap = ac;
                }
            }
        }
        return r;
    }

    /** aggSide (native): all (maker, level) rows for one side, sorted best-price-first then deepest-first. */
    function aggSide(book, sell, myPublicId) {
        var agg = [];
        for (var pk in book) {
            var o = book[pk];
            if (isMine(o, myPublicId)) continue;
            var lv = sell ? O.effectiveBids(o, SYM) : O.effectiveAsks(o, SYM);
            for (var i = 0; i < lv.length; i++) agg.push({ maker: o, level: lv[i] });
        }
        agg.sort(function (x, y) { return compareForFill(x.maker, x.level, y.maker, y.level, sell); });
        return agg;
    }

    function isMine(o, myPublicId) {
        return !!(myPublicId && o.signerPk && o.signerPk.toLowerCase() === signerFromId(myPublicId));
    }
    /** the signer of a publicId is its signPk (second 32 bytes) — matches how verifyCoin sets signerPk. */
    function signerFromId(publicId) { return ('0x' + H.to(ID.signPkOf(publicId))).toLowerCase(); }

    function nowMs() { return (new Date()).getTime(); }

    AX.book = {
        SCAN_DEPTH: SCAN_DEPTH, sentinel: sentinel,
        publish: publish, publishFresh: publishFresh, scan: scan, buildBook: buildBook, seenText: seenText,
        verifyCoin: verifyCoin, mergeFreshest: mergeFreshest,
        levelCap: levelCap, levelCovers: levelCovers, pxKey: pxKey, compareForFill: compareForFill, makerLive: makerLive,
        bestMakers: bestMakers, aggSide: aggSide, isMine: isMine, signerFromId: signerFromId
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
