/**
 * order — port of native swap/Order.java. The maker's advertised order: two-sided ladder per traded symbol
 * ("USDT"), wire-serialised as the signed state[99] blob. Byte-parity with native is an interop anchor, INCLUDING
 * the naming inversion: scalar `buy` = best ASK (maker SELLS mxUSDT, higher price), `sell` = best BID (maker BUYS
 * mxUSDT, lower); `bids` pair with `sell`, `asks` with `buy`. Attaches to AX.order.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var SYM = 'USDT';
    var MAX_LEVELS = 6;
    // The owner's trade limits (30 Nov 2026: "1 dollar minimum execution, $5 minimum market"), in USDT, as exact
    // decimal strings. MAKE_FLOOR_USD: a book level worth less is not published by its maker and is not shown to, nor
    // routed to by, takers. TAKE_MIN_USD: a swap worth less is not started by a taker and is declined by a maker.
    var MAKE_FLOOR_USD = '5', TAKE_MIN_USD = '1';
    // Stale makers (30 Nov 2026: a taker locked against a maker whose app had closed 72 blocks earlier). A maker signs
    // `ka` = how often it re-publishes (seconds); a taker treats its order as LIVE only while the coin that carries it
    // is at most ceil(ka / BLOCK_SECS) + FRESH_GRACE_BLOCKS blocks old (chain tip - the coin's created block; never the
    // order's `ts`, a device clock). No `ka` (every maker before 0.1.76) or one outside KEEPALIVE_MIN_SECS..
    // LEGACY_KEEPALIVE_SECS counts as the old cadence, LEGACY_KEEPALIVE_SECS. Windows: 24 blocks new, 60 blocks legacy.
    // 0.1.80: the LEGACY grace was raised from 6 to 12 blocks (a legacy maker re-publishes at exactly 1800 s; a 6-block
    // margin blinked out in 10-16 % of cycles). 0.1.81: 24 blocks, the Android app's new constant. Android measured a
    // DOZING legacy Android maker re-publishing about every 45 minutes (~54 blocks), which neither 42 nor 48 covers, and
    // nearly every maker is legacy until it updates. 36 + 24 = 60 blocks (~50 min) for those; 6 stays for a valid ka.
    // A valid ka is KEEPALIVE_MIN_SECS <= ka < LEGACY_KEEPALIVE_SECS: an explicit ka of 1800 is the legacy cadence and is
    // judged exactly as a missing one (60 blocks, not 36 + 6 = 42).
    var KEEPALIVE_SECS = 900, LEGACY_KEEPALIVE_SECS = 1800, KEEPALIVE_MIN_SECS = 300, FRESH_GRACE_BLOCKS = 6, LEGACY_FRESH_GRACE_BLOCKS = 24, BLOCK_SECS = 50;
    // 0.1.77: a maker re-publishes this much EARLIER than the `ka` it promises (every 900 - 300 = 600 s). Re-publishing
    // exactly at `ka` left the next coin landing after the taker's 24-block window in ~10-16% of cycles (block-time
    // variance + poll lag + confirmation), so a healthy maker blinked out of every book. `ka` stays 900 on the wire.
    var REPUBLISH_EARLY_SECS = 300;
    // 0.1.83 (incident 30 Nov 2026, the owner's own pegged maker): an older taker swept 4 x 5000 MINIMA into the bids of
    // the order at block 2447553, locking at 2447554/56/58/60; the peg re-priced at 2447556 and 2447566, and the maker
    // judged each lock against its CURRENT order only, so the two locks priced on the replaced top bids were never
    // answered and sat until their refund. A maker now also honours a lock priced on one of its own orders that was
    // REPLACED by another live order (never one it withdrew), when the lock's coin was created at most this many blocks
    // after the replacing publish started (~10 min: a six-level sequential sweep from an older taker lands inside it).
    var HONOUR_GRACE_BLOCKS = 12;
    // 0.1.84 (owner: every lock a taker made in good faith on a just-replaced order is answered even when the maker is
    // slow; live, the maker took 4 to 6 minutes per lock): a replaced order is KEPT this many blocks after its grace, so a
    // SELL lock created inside the grace (its coin's created block is consensus data) can still be answered ~50 min later;
    // the responder's timelock gate (CP_BLOCKS_CHECK) is then the only "too late" rule. A BUY lock is still judged at the
    // tip (tip <= replacedAtBlock + HONOUR_GRACE_BLOCKS): its take-notice coin can be posted in advance of the price.
    var HONOUR_KEEP_BLOCKS = 60;
    // 0.1.83: every PUBLISHED level price is a clean decimal of at most PRICE_DP places (a pegged ladder computed
    // 0.0029105999999999997 for 0.0029106, so a lock priced on one order missed the next by float noise).
    var PRICE_DP = 10;

    function level(p, a) { return { p: Number(p), a: Number(a) }; }
    function pair(enable, buy, sell, min) {
        return { en: !!enable, buy: Number(buy) || 0, sell: Number(sell) || 0, min: Number(min) || 0, bids: [], asks: [] };
    }

    /** A fresh empty order for identity `id` (used for a tombstone / disarmed responder). */
    function make() {
        return {
            mpk: '', eth: '', cid: '', ts: 0, ka: 0, minimaAvail: 0, usdtAvail: 0,
            signerPk: '', coinid: '', pairs: {}
        };
    }

    function finite(v) { return (isFinite(v) && v > 0) ? v : 0; }
    /** MA-19: a non-empty hex string (optional 0x). Local copy so ingest validation has no load-order dependency. */
    function isHex(v) {
        if (v == null) return false;
        var s = String(v).trim().replace(/^0x/i, '');
        return s.length > 0 && /^[0-9a-fA-F]+$/.test(s);
    }

    // ---- worth in USDT: exact decimal math (AX.dec, resolved at call time), never a float product. A float gate once
    //      declined exactly-priced takes by 4 femto-USDT (0.1.38); these limits compare the same way. ----
    /** A number or string as a plain decimal string (no sign, no exponent), else null. */
    function plainDec(v) { var s = String(v == null ? '' : v).trim(); return /^[0-9]+(\.[0-9]+)?$/.test(s) ? s : null; }
    function decGte(a, b) { return AX.dec.sub(a, b).charAt(0) !== '-'; }
    /** USDT a level is worth as its maker's published balance backs it, truncated to 6 dp: a bid pays USDT,
     *  min(size × price, usdtAvail); an ask sells coins, min(size, minimaAvail) × price. '0' when any figure is not a
     *  plain decimal (a value in exponent form is below 1e-6 or above 1e21: dust or absurd, so it is never shown). */
    function levelWorth(o, l, bid) {
        var D = AX.dec, p = plainDec(l && l.p), a = plainDec(l && l.a), bal = plainDec(bid ? o.usdtAvail : o.minimaAvail);
        if (!p || !a || !bal) return '0';
        if (bid) { var w = D.mulFloor(a, p, 6), u = D.floorDp(bal, 6); return decGte(w, u) ? u : w; }
        return D.mulFloor(decGte(a, bal) ? bal : a, p, 6);
    }
    function meetsMakeFloor(o, l, bid) { return decGte(levelWorth(o, l, bid), MAKE_FLOOR_USD); }
    /** The USDT side of a swap truncated to 6 dp, trailing zeros removed ('0' when it is not a plain decimal). */
    function usdWorth(usdt) { var s = plainDec(usdt); return s ? AX.dec.floorDp(s, 6) : '0'; }
    function meetsTakeMin(usdt) { return decGte(usdWorth(usdt), TAKE_MIN_USD); }

    // ---- effective levels: enable-aware; a disabled pair advertises NOTHING (this is how a tombstone works).
    //      Every taker path (book rows, best-maker quote, sweep planner, makerLive) reads levels through these, so a
    //      level under MAKE_FLOOR_USD is neither shown nor routed to, from any maker, old or new. ----
    function effectiveBids(o, sym) {
        var p = o.pairs[sym];
        if (!p || !p.en) return [];
        if (p.bids.length) return p.bids.filter(function (l) { return meetsMakeFloor(o, l, true); });
        // a legacy single-price bid is the maker's whole usdtAvail at `sell`: its worth IS usdtAvail, compared exactly. The
        // float size usdtAvail / sell times sell reads 4.999999 for exactly $5 at about half of all prices (0.99 among them).
        if (!(p.sell > 0) || !decGte(usdWorth(o.usdtAvail), MAKE_FLOOR_USD)) return [];
        return [level(p.sell, o.usdtAvail / p.sell)];
    }
    function effectiveAsks(o, sym) {
        var p = o.pairs[sym];
        if (!p || !p.en) return [];
        var lv = p.asks.length ? p.asks : (p.buy > 0 ? [level(p.buy, o.minimaAvail)] : []);
        return lv.filter(function (l) { return meetsMakeFloor(o, l, false); });
    }
    /** Maker side: remove every level worth under MAKE_FLOOR_USD as this order's own balances back it, and re-derive
     *  the best-price scalars so an emptied side cannot come back as a synthetic whole-balance level. Returns how
     *  many levels were removed. */
    function dropUnderMakeFloor(o) {
        var n = 0;
        for (var sym in o.pairs) {
            var p = o.pairs[sym], before = p.bids.length + p.asks.length;
            p.bids = p.bids.filter(function (l) { return meetsMakeFloor(o, l, true); });
            p.asks = p.asks.filter(function (l) { return meetsMakeFloor(o, l, false); });
            n += before - p.bids.length - p.asks.length;
            p.sell = p.bids.length ? p.bids[0].p : 0;
            p.buy = p.asks.length ? p.asks[0].p : 0;
        }
        return n;
    }
    /** The re-publish cadence (seconds) an order promises: its signed `ka` when KEEPALIVE_MIN_SECS <= ka <
     *  LEGACY_KEEPALIVE_SECS, else the legacy cadence (an explicit 1800 IS the legacy cadence, 0.1.81). */
    function hasKa(o) { var k = o && o.ka; return k >= KEEPALIVE_MIN_SECS && k < LEGACY_KEEPALIVE_SECS; }
    function keepAliveOf(o) { return hasKa(o) ? o.ka : LEGACY_KEEPALIVE_SECS; }
    /** How many blocks old the coin carrying this order may be and the order still be live. */
    function freshBlocks(o) { return Math.ceil(keepAliveOf(o) / BLOCK_SECS) + (hasKa(o) ? FRESH_GRACE_BLOCKS : LEGACY_FRESH_GRACE_BLOCKS); }
    /** Taker side: is this scanned order live? o.age = blocks from its coin's created block to the scan's chain tip;
     *  an order with no readable age is not live. */
    function isFresh(o) { return !!o && o.age >= 0 && o.age <= freshBlocks(o); }
    function hasLiquidity(o) {
        for (var sym in o.pairs) if (effectiveBids(o, sym).length || effectiveAsks(o, sym).length) return true;
        return false;
    }

    // ---- sanitize a pair: valid levels only, bids price-DESC / asks price-ASC (best first), ≤ MAX_LEVELS,
    //      derive the legacy best-price scalars. ----
    function validLevel(l) { return l && isFinite(l.p) && l.p > 0 && isFinite(l.a) && l.a > 0; }
    function sanitizePair(p) {
        p.bids = p.bids.filter(validLevel).sort(function (a, b) { return b.p - a.p; }).slice(0, MAX_LEVELS);
        p.asks = p.asks.filter(validLevel).sort(function (a, b) { return a.p - b.p; }).slice(0, MAX_LEVELS);
        p.sell = p.bids.length ? p.bids[0].p : 0;   // best (highest) bid
        p.buy = p.asks.length ? p.asks[0].p : 0;    // best (lowest) ask
    }
    function sanitize(o) { for (var sym in o.pairs) sanitizePair(o.pairs[sym]); return o; }

    /** A price as the nearest decimal of at most PRICE_DP places (moves it by at most 5e-11); a price that would
     *  round to 0, or is not a positive number, is left as it is. Prices only, never an amount. */
    function cleanPrice(v) {
        var n = Number(v);
        if (!isFinite(n) || !(n > 0)) return v;
        var r = Number(n.toFixed(PRICE_DP));
        return r > 0 ? r : n;
    }
    /** Publish side only (orderbook.publish, the one place every order is signed): clean every level price and the
     *  best-price scalars in place, so the signed JSON, a taker's quote and this maker's accept gate read the same
     *  number. Never applied to an order read from the book: a taker must price exactly what its maker signed. */
    function cleanPrices(o) {
        function lv(l) { l.p = cleanPrice(l.p); }
        for (var sym in o.pairs) {
            var p = o.pairs[sym];
            p.bids.forEach(lv); p.asks.forEach(lv);
            p.buy = cleanPrice(p.buy); p.sell = cleanPrice(p.sell);
        }
        return o;
    }

    /** Trim a pair's advertised ask ladder to its first k (best-price) tranches — a maker must never advertise
     *  a tranche its free balance can't back (native Order.trimAsks). If trimmed to nothing, ALSO clear the
     *  legacy best-ask scalar — else effectiveAsks would resurrect a synthetic single ask for the whole balance,
     *  exactly the unbacked tranche being avoided. */
    function trimAsks(p, k) {
        if (!p || !p.asks.length || k < 0) return;
        while (p.asks.length > k) p.asks.pop();
        if (!p.asks.length) p.buy = 0;
    }

    // ---- wire codec (exact native field names + inversion) ----
    function toJson(o) {
        var pairs = {};
        for (var sym in o.pairs) {
            var p = o.pairs[sym], j = { en: p.en, buy: p.buy, sell: p.sell, min: p.min };
            if (p.bids.length) j.bids = p.bids.map(function (l) { return { p: l.p, a: l.a }; });
            if (p.asks.length) j.asks = p.asks.map(function (l) { return { p: l.p, a: l.a }; });
            pairs[sym] = j;
        }
        // HTLC v1.3 (review 7 Nov, mirror of APK 0.2.6): asks this maker answers only for v1.3 takers travel as bal.m13 with
        // bal.m 0, so an older client (no funds = no asks) never offers a take this maker would decline.
        var bal = o.asksNeedHtlc13 ? { m: 0, m13: o.minimaAvail, u: o.usdtAvail } : { m: o.minimaAvail, u: o.usdtAvail };
        // Key order: mpk, eth, cid, ts, ka, bal, pairs; `ka` only when set, so an order without it (the interop vectors)
        // serialises byte-for-byte as before. Readers verify the signature over the posted state[99] bytes, never over a
        // re-serialisation, and skip keys they do not know: an older taker reads a `ka` order exactly as before.
        var j = { mpk: o.mpk, eth: o.eth, cid: o.cid, ts: o.ts };
        if (o.ka) j.ka = o.ka;
        j.bal = bal; j.pairs = pairs;
        return j;
    }
    function fromJson(j) {
        var o = make();
        o.mpk = j.mpk || ''; o.eth = j.eth || ''; o.cid = j.cid || ''; o.ts = Number(j.ts) || 0;
        // whole seconds, as org.json optInt reads it on Android; anything unreadable is 0 (= the legacy cadence)
        var ka = Number(j.ka); o.ka = isFinite(ka) ? Math.floor(ka) : 0;
        // MA-19 (defence in depth): the Ed25519 signature proves AUTHORSHIP, not well-formedness. Blank a non-hex
        // mpk/eth so a hostile maker can't smuggle a node-command-injecting string through to htlc.lock. A blanked
        // key makes the order un-tradeable, not fatal.
        if (o.mpk && !isHex(o.mpk)) o.mpk = '';
        if (o.eth && !isHex(o.eth)) o.eth = '';
        if (j.bal) {
            o.asksNeedHtlc13 = j.bal.m13 != null;
            o.minimaAvail = finite(Number(o.asksNeedHtlc13 ? j.bal.m13 : j.bal.m)); o.usdtAvail = finite(Number(j.bal.u));
        }
        var jp = j.pairs || {};
        for (var sym in jp) {
            var v = jp[sym], p = pair(v.en, v.buy, v.sell, v.min);
            if (v.bids) for (var i = 0; i < v.bids.length; i++) p.bids.push(level(v.bids[i].p, v.bids[i].a));
            if (v.asks) for (var k = 0; k < v.asks.length; k++) p.asks.push(level(v.asks[k].p, v.asks[k].a));
            o.pairs[sym] = p;
        }
        return o;
    }

    /** Canonical signed bytes = JSON.stringify(toJson(o)) — the blob in state[99] the signature covers. */
    function canonicalJson(o) { return JSON.stringify(toJson(o)); }

    AX.order = {
        SYM: SYM, MAX_LEVELS: MAX_LEVELS, make: make, level: level, pair: pair, finite: finite,
        MAKE_FLOOR_USD: MAKE_FLOOR_USD, TAKE_MIN_USD: TAKE_MIN_USD, levelWorth: levelWorth, meetsMakeFloor: meetsMakeFloor,
        usdWorth: usdWorth, meetsTakeMin: meetsTakeMin, dropUnderMakeFloor: dropUnderMakeFloor,
        KEEPALIVE_SECS: KEEPALIVE_SECS, LEGACY_KEEPALIVE_SECS: LEGACY_KEEPALIVE_SECS, KEEPALIVE_MIN_SECS: KEEPALIVE_MIN_SECS, REPUBLISH_EARLY_SECS: REPUBLISH_EARLY_SECS,
        FRESH_GRACE_BLOCKS: FRESH_GRACE_BLOCKS, LEGACY_FRESH_GRACE_BLOCKS: LEGACY_FRESH_GRACE_BLOCKS, BLOCK_SECS: BLOCK_SECS, keepAliveOf: keepAliveOf, freshBlocks: freshBlocks, isFresh: isFresh,
        effectiveBids: effectiveBids, effectiveAsks: effectiveAsks, hasLiquidity: hasLiquidity,
        sanitize: sanitize, sanitizePair: sanitizePair, trimAsks: trimAsks,
        HONOUR_GRACE_BLOCKS: HONOUR_GRACE_BLOCKS, HONOUR_KEEP_BLOCKS: HONOUR_KEEP_BLOCKS, PRICE_DP: PRICE_DP, cleanPrice: cleanPrice, cleanPrices: cleanPrices,
        toJson: toJson, fromJson: fromJson, canonicalJson: canonicalJson
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
