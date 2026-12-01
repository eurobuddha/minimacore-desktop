/**
 * maker — the maker controller: build the published order from the saved config (a pegged auto-MM ladder or a
 * manual ladder), publish it (sign + post via the order book), keep it alive (republish on reprice / the keep-alive
 * interval), and tombstone it (an all-disabled no-liquidity order) on a currency switch or a dead feed. It is the
 * single source of the LIVE order the responder answers takes against (currentOrder(), armSafe'd while withdrawn).
 *
 * Config lives in kv (async), loaded into plain objects — keys are PER-CURRENCY (suffix `_<currency.key>`), the
 * native 0.1.5 market-memory: switching currency parks one market's config and restores the other's, no bleed:
 *   maker_cfg_<ccy>   = { pegEnable, step, size, bias, reprice, levels, min, manualEnable, spread, rand, randSeed }
 *   maker_manual_<ccy>= { bids:[{p,a}], asks:[{p,a}] }   (used when pegEnable=false)
 *   peg_state_<ccy>   = { lastMid, withdrawn, wide, lastOk, lastPrice }   (runtime; commitPeg advances it)
 *   maker_off_<ccy>   = '1' while the USER has withdrawn this market (0.1.86), else ''. Written ONLY by the user's own
 *                       Withdraw (tombstone(..., user = true)) and cleared ONLY by the user's own Publish / Save
 *                       (publish(..., user = true)); never by the keep-alive or an automatic withdraw (stale feed, $5
 *                       floor, unreadable balance), which keep restoring themselves through peg_state.withdrawn.
 *                       While it is set (0.1.88): publish() without user refuses, and the keep-alive sends the tombstone
 *                       whenever this context's newest send is not one (offSent).
 *   maker_rev_<ccy>   = a stamp moved by every user Publish / Save / Withdraw (0.1.86): a context that sees it moved
 *                       drops its in-memory ORDER and re-publishes from the saved config at once.
 * The service RE-LOADS these + the active currency every poll (loadConfig is cheap) so a UI edit / withdraw /
 * currency switch is honored within one poll — without this the service's stale in-memory copy silently
 * republishes a withdrawn or outdated market on the next keep-alive.
 *
 * configure({ mds, identity, myMinimaPk, ethAddr, onOrder?(order), notify? }). Requires AX.order, AX.orderbook,
 * AX.peg, AX.trading, AX.mds, AX.flow. Attaches to AX.maker.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var O = AX.order, B = AX.book, PEG = AX.peg, TR = AX.trading, M = AX.mds, F = AX.flow;
    var SYM = O.SYM;
    // republish at least this often: REPUBLISH_EARLY_SECS before the cadence every published order promises (`ka`, after
    // which takers drop it), so the next coin is in the chain well inside every taker's window (0.1.77: 600 s)
    var REPUBLISH_MS = (O.KEEPALIVE_SECS - O.REPUBLISH_EARLY_SECS) * 1000;
    // balance-blind after this long: the promised cadence itself (900 s), NOT the early re-publish. It answers "how long
    // may a ladder whose balance nobody can confirm keep answering takes", and a taker trusts the order for `ka`.
    var KEEPALIVE_MS = O.KEEPALIVE_SECS * 1000;

    var C = null, ORDER = null, lastPublishMs = 0;
    // 0.1.86 (third review of 0.1.84): userOff = maker_off_<ccy> as last read or written here; seenRev = maker_rev_<ccy>
    // as last read or written here (null = not read yet)
    var userOff = false, seenRev = null;
    // 0.1.88 (fourth review of 0.1.86): offSent = the newest thing THIS context put on the book is a tombstone and nothing
    // moved since (true when a tombstone send succeeded; false when a publish succeeded, when loadConfig sees the
    // revision moved, and on a currency change). While the user-off key is set and offSent is false, the keep-alive sends
    // the tombstone: a Withdraw whose own send failed, or that a keep-alive publish already in flight landed on top of,
    // would otherwise leave the market LIVE on the book with nobody answering it and nobody withdrawing it.
    var offSent = false;
    // 0.1.83 (incident 30 Nov 2026, AX.order.HONOUR_GRACE_BLOCKS): my own orders REPLACED by another live order, newest
    // first, at most HISTORY_MAX: { order (as published), replacedAtBlock (the chain tip known when the replacing publish
    // started) }, kept until replacedAtBlock + HONOUR_GRACE_BLOCKS + HONOUR_KEEP_BLOCKS (0.1.84). The responder may
    // honour a lock priced on one of them. Any withdraw, halt, market switch, jump / outdated-MEXC gate or not-live
    // current order clears it (clearHistory): stopping means stop, nothing old is honoured after it.
    // 0.1.84 (review of 0.1.83): histGen moves on every clear and every published order is stamped with the generation
    // it was published in (_gen); an order enters the history only if it was published in the CURRENT generation and was
    // answerable when replaced (live, not withdrawn, not outdated, not halted, not balance-blind, a known tip). So a stop
    // that left ORDER in memory (a host pause, the page's Withdraw seen here, balance-blind, a halt lifted) can never
    // re-admit the pre-stop order through the next publish.
    var HISTORY_MAX = 12, history = [], histGen = 0, tipSeen = 0;
    // A balance the host could not read: since when (0 = the last read was good), and whether the user was told.
    var balBadSince = 0, balBadNotified = false;
    var _now = function () { return Date.now(); };

    function configure(ctx) { C = ctx; if (!cfgCache) cfgCache = {}; if (!manualCache) manualCache = { bids: [], asks: [] }; if (!stateCache) stateCache = {}; }
    function num(v, d) { var n = (v == null || v === '') ? d : Number(v); return isFinite(n) ? n : d; }
    function onOrder(o) { ORDER = o; if (C && C.onOrder) C.onOrder(o); }
    function notify(t, b) { if (C && C.notify) C.notify(t, b); }
    /** The live order the responder answers takes against, armSafe'd (withdrawn → empty, declines all). Uses the
     *  merged pegCfg so armSafe sees BOTH enable (user config) and withdrawn (runtime state). */
    // 0.1.86: withdrawn (by the user, or automatically) answers nothing for a MANUAL market too: armSafe empties only a
    // pegged one, so the service kept answering a manual ladder the page had withdrawn.
    function currentOrder() { return balanceBlind() || userOff || (stateCache && stateCache.withdrawn) ? O.make() : PEG.armSafe(ORDER, pegCfg()); }
    /** The keep-alive has not read a balance for longer than KEEPALIVE_MS: the live ladder was published against
     *  figures nobody can confirm any more, so the responder stops answering takes from it (empty order = decline
     *  all) until a read succeeds. */
    function balanceBlind() { return balBadSince > 0 && _now() - balBadSince > KEEPALIVE_MS; }
    /** A usable balance pair: both legs real numbers (a failed read is null / NaN / a string, never a 0). */
    function validAvail(a) { return !!a && typeof a.minima === 'number' && typeof a.usdt === 'number' && isFinite(a.minima) && isFinite(a.usdt); }

    // ---- replaced-order history (0.1.83) ----
    /** An order that answers takes: an enabled pair with at least one level. */
    function liveOrder(o) { var p = o && o.pairs && o.pairs[SYM]; return !!(p && p.en && (p.bids.length || p.asks.length)); }
    function clearHistory() { history = []; histGen++; }
    /** The chain tip as the responder last saw it (every poll). Drops every entry whose replacedAtBlock +
     *  HONOUR_GRACE_BLOCKS + HONOUR_KEEP_BLOCKS is behind the tip. */
    function noteTip(block) {
        var b = Number(block);
        if (!(b > 0)) return;
        tipSeen = b;
        history = history.filter(function (h) { return h.replacedAtBlock + O.HONOUR_GRACE_BLOCKS + O.HONOUR_KEEP_BLOCKS >= b; });
    }
    /** The replaced orders a lock may still be honoured against, newest first. Empty, and cleared, while halted,
     *  withdrawn (also a withdraw made by the other context: peg_state is re-read every poll) or balance-blind. */
    function replacedOrders() {
        if ((AX.identitywatch && AX.identitywatch.halted()) || userOff || (stateCache && stateCache.withdrawn) || balanceBlind()) clearHistory();
        return history.slice();
    }
    /** The MEXC price is outdated or a jump is pending: the responder answers nothing (sellFit / buyFit). */
    function priceGated() { return !!(PEG.jumpPending() || PEG.pegOutdated()); }
    /** May ORDER enter the history if it is replaced right now? Only an order answerable at this moment: published in
     *  the current generation, live as the responder sees it (currentOrder: armSafe, balance-blind), not withdrawn (the
     *  flag is read too: armSafe ignores it for a manual market), not price-gated, not halted, and a chain tip known. */
    function answerableNow() {
        return !!ORDER && ORDER._gen === histGen && tipSeen > 0 && liveOrder(currentOrder()) && !userOff && !(stateCache && stateCache.withdrawn)
            && !priceGated() && !(AX.identitywatch && AX.identitywatch.halted());
    }
    function sameLadder(a, b) { return JSON.stringify(O.toJson(a).pairs) === JSON.stringify(O.toJson(b).pairs); }

    var cfgCache = null, manualCache = null, stateCache = null;

    // ---- config load/save (kv, PER-CURRENCY keys — market memory, no cross-currency bleed) ----
    function kvKey(base) { return base + '_' + TR.active().key; }
    /** One-time adopt of a pre-0.1.3 install's UN-suffixed keys into the ACTIVE currency's keys (the legacy config
     *  belonged to whatever currency was persisted active) — else an upgrade silently loses the maker's ladder. */
    function migrateLegacy(cb) {
        M.kvGet(kvKey('maker_cfg'), '', function (cur) {
            if (cur) return cb();                                   // already per-currency
            M.kvGet('maker_cfg', '', function (legacy) {
                if (!legacy) return cb();                           // fresh install — nothing to adopt
                F.waterfall([
                    function (n) { M.kvSet(kvKey('maker_cfg'), legacy, function () { n(); }); },
                    function (n) { M.kvGet('maker_manual', '', function (v) { if (!v) return n(); M.kvSet(kvKey('maker_manual'), v, function () { n(); }); }); },
                    function (n) { M.kvGet('peg_state', '', function (v) { if (!v) return n(); M.kvSet(kvKey('peg_state'), v, function () { n(); }); }); },
                    function (n) { M.kvDel('maker_cfg', function () { M.kvDel('maker_manual', function () { M.kvDel('peg_state', function () { n(); }); }); }); }
                ], function () { cb(); });
            });
        });
    }
    function loadConfig(cb) {
        migrateLegacy(function () { doLoadConfig(cb); });
    }
    function doLoadConfig(cb) {
        F.waterfall([
            function (n) { M.kvGet(kvKey('maker_cfg'), '', function (v) { try { cfgCache = v ? JSON.parse(v) : {}; } catch (e) { cfgCache = {}; } n(); }); },
            function (n) { M.kvGet(kvKey('maker_manual'), '', function (v) { try { manualCache = v ? JSON.parse(v) : { bids: [], asks: [] }; } catch (e) { manualCache = { bids: [], asks: [] }; } n(); }); },
            function (n) { M.kvGet(kvKey('peg_state'), '', function (v) { try { stateCache = v ? JSON.parse(v) : {}; } catch (e) { stateCache = {}; } n(); }); },
            function (n) { M.kvGet(kvKey('maker_off'), '', function (v) { userOff = v === '1'; n(); }); },
            function (n) {
                M.kvGet(kvKey('maker_rev'), '', function (v) {
                    // the other context (the page) published, saved or withdrew: this context's ORDER is not what the user
                    // last set. Drop it (nothing answers from it) and let the keep-alive re-publish from the config now.
                    // Nothing old is honoured after a user's change either (the clear is eager: a Publish right after the
                    // Withdraw must not find the pre-Withdraw history still standing).
                    if (seenRev !== null && v !== seenRev) { ORDER = null; lastPublishMs = 0; clearHistory(); offSent = false; }
                    seenRev = v; n();
                });
            }
        ], function () {
            if (userOff || stateCache.withdrawn) clearHistory();   // 0.1.86: at once, not only when the responder next asks
            PEG.init({ lastOk: stateCache.lastOk, lastPrice: stateCache.lastPrice }); cb && cb();
        });
    }
    function newRev() { return String(_now()) + '.' + Math.floor(Math.random() * 1e9); }
    /** A user action changed the market: move the revision stamp (seenRev first, so this context never reacts to its own).
     *  cb(err): the kv write's error, if any. */
    function stampRev(cb) { seenRev = newRev(); M.kvSet(kvKey('maker_rev'), seenRev, function (e) { cb && cb(e || null); }); }
    /** The user's own Withdraw (off = true) or Publish / Save (off = false): the user-off key, then the stamp. cb(err).
     *  0.1.88 (fourth review of 0.1.86): a failed kv write is an error (err.offNotRecorded), never success: the other
     *  context (and this one after a restart) reads the key, so an unrecorded Withdraw may come back and an unrecorded
     *  Publish may be withdrawn again. */
    function setUserOff(off, cb) {
        userOff = off;
        M.kvSet(kvKey('maker_off'), off ? '1' : '', function (e1) {
            stampRev(function (e2) {
                if (!e1 && !e2) return cb(null);
                var e = new Error(off ? 'could not record the withdraw; the market may come back: try again'
                    : 'your market went out, but the publish could not be recorded, so it may be withdrawn again: press Publish again');
                e.offNotRecorded = true;
                cb(e);
            });
        });
    }
    function saveConfig(cfg, manual, cb) {
        cfgCache = cfg || cfgCache || {}; if (manual) manualCache = manual;
        F.waterfall([
            function (n) { M.kvSet(kvKey('maker_cfg'), JSON.stringify(cfgCache), function () { n(); }); },
            function (n) { M.kvSet(kvKey('maker_manual'), JSON.stringify(manualCache), function () { n(); }); },
            function (n) { stampRev(function () { n(); }); }   // 0.1.86: only a user saves a config (the service never does)
        ], function () { cb && cb(); });
    }
    /** peg runtime state = the commitPeg fields; persisted so a restart keeps the reprice baseline + withdrawn flag. */
    function saveState(cb) { M.kvSet(kvKey('peg_state'), JSON.stringify(stateCache || {}), function () { cb && cb(); }); }
    function pegCfg() {   // the object peg.applyPeg/shouldReprice read (config + runtime state merged)
        var c = cfgCache || {}, s = stateCache || {};
        return { enable: !!c.pegEnable, step: num(c.step, 0), size: num(c.size, 0),
            askSize: num(c.askSize, num(c.size, 0)), bidSize: num(c.bidSize, num(c.size, 0)),   // independent per-side sizes (0 = don't publish that side)
            bias: num(c.bias, 0), reprice: num(c.reprice, 1), levels: num(c.levels, 1), min: num(c.min, 0), spread: num(c.spread, 0), rand: num(c.rand, 0), randSeed: num(c.randSeed, 1),
            lastMid: s.lastMid, withdrawn: !!s.withdrawn, wide: !!s.wide };
    }

    // ---- build the order (identity + balances + ladder) ----
    function buildOrder(avail) {
        var o = O.make();
        o.mpk = C.myMinimaPk; o.eth = C.ethAddr; o.cid = C.identity.publicId();
        o.minimaAvail = num(avail && avail.minima, 0); o.usdtAvail = num(avail && avail.usdt, 0);
        var c = cfgCache || {};
        var p = O.pair(true, 0, 0, num(c.min, 0));
        o.pairs[SYM] = p;
        if (!c.pegEnable) {   // manual ladder
            var man = manualCache || { bids: [], asks: [] };
            p.bids = (man.bids || []).map(function (l) { return O.level(l.p, l.a); });
            p.asks = (man.asks || []).map(function (l) { return O.level(l.p, l.a); });
            O.sanitizePair(p);
        }
        return o;
    }

    // ---- publish / tombstone / keep-alive ----
    /** What the maker is told about levels under the make floor (owner, 30 Nov 2026): dropped = how many were left
     *  out; live = whether anything was published. '' when nothing was left out. */
    function floorNote(dropped, live) {
        var f = '$' + O.MAKE_FLOOR_USD;
        if (!live) return 'Nothing was published: every level of your market is under ' + f + ' (size × price, as your balance backs it), so your market is not live.';
        if (!dropped) return '';
        return dropped + (dropped === 1 ? ' level under ' + f + ' is' : ' levels under ' + f + ' are') + ' not published.';
    }
    /** Every level was under the floor: the market must not be live. Withdraw it with the ordinary tombstone, once —
     *  an order already withdrawn is left alone (the keep-alive would otherwise post a tombstone every pass). */
    function floorEmpty(avail, dropped, cb) {
        var info = { dropped: dropped, live: false };
        if (stateCache.withdrawn) return cb(null, info);
        tombstone(avail, function (err) { cb(err, info); }, floorNote(dropped, false));
    }
    function noLevels(o) { return !o.pairs[SYM].bids.length && !o.pairs[SYM].asks.length; }
    /** Publish the live order. avail = { minima, usdt }. cb(err, info). Pegged + no usable price → auto-tombstone.
     *  Levels worth under AX.order.MAKE_FLOOR_USD (as avail backs them) are left out; info = { dropped, live } says
     *  how many, and whether anything was published (floorNote words it).
     *  user (0.1.86): true ONLY from the user's own Publish / Save (a host's explicit button): once it went through, the
     *  user-off key is cleared and the revision stamp moved. The keep-alive never passes it.
     *  0.1.88 (fourth review of 0.1.86): WITHOUT user while the user's Withdraw stands, nothing is published: a host that
     *  adopted tombstone(…, true) but not publish(…, true) would otherwise put a live order on the book that
     *  currentOrder() never answers, stranding every taker who locks on it until their timelock. */
    function publish(avail, cb, user) {
        cb = cb || function () {};
        if (!user && userOff) return cb(new Error('Not published: this market was withdrawn by you; press Publish to bring it back'));
        if (user) {
            var done = cb;
            cb = function (err, info) { if (err) return done(err, info); setUserOff(false, function (e) { done(e, info); }); };
        }
        // 0.1.82 (review of 0.1.81): HALTED = no live order, from ANY path. The page's Publish / Save order reached here
        // ungated once the halt became a banner; an order signed under a key the node no longer owns strands every
        // taker who hits it until their timelock. tombstone() stays open, so Withdraw still works.
        if (AX.identitywatch && AX.identitywatch.halted()) { clearHistory(); return cb(new Error('Not published. ' + AX.identitywatch.summary())); }
        // every publish path routes here: a live order is never stamped with a balance that was not read
        if (!validAvail(avail)) return cb(new Error('your balances could not be read, so nothing was published — try again in a moment'));
        // 0.1.84 (review of 0.1.83, B2): read BEFORE the publish (since 0.1.85 only a confirmed publish moves the applied
        // mid, which clears pegOutdated). While the price is gated nothing is answered; the order this publish replaces
        // must not come back as history at its pre-move price once the maker re-prices.
        if (priceGated()) clearHistory();
        var o = buildOrder(avail);
        var c = cfgCache || {};
        if (c.pegEnable) {
            var r = PEG.applyPeg(o, pegCfg());
            if (r.result === PEG.PEG_STALE) return tombstone(avail, cb);   // no usable price → withdraw, don't publish stale
            if (r.result === PEG.PEG_OFF) { /* unconfigured peg → manual ladder already on o (empty) */ }
            var mid = r.mid, wide = !!r.wide, pegDropped = O.dropUnderMakeFloor(o);
            if (pegDropped && noLevels(o)) return floorEmpty(avail, pegDropped, cb);
            return doPublish(o, function (err) {
                if (err) return cb(err);
                // commitPeg: advance the reprice baseline + clear withdrawn/wide ONLY after the publish confirmed.
                PEG.commitApplied(mid);   // 0.1.85: the mid the live order is priced off (pegOutdated) moves only here
                stateCache.lastMid = mid; stateCache.withdrawn = false; stateCache.wide = wide;
                stateCache.lastOk = Date.now(); stateCache.lastPrice = mid;
                saveState(function () { cb(null, { dropped: pegDropped, live: true }); });
            });
        }
        // manual: publish as-is (or tombstone if empty). A confirmed manual publish is LIVE again: clear the withdrawn
        // flag a tombstone set (15 Nov: only the pegged path cleared it, so a live manual market stayed "Offline ·
        // market withdrawn" on screen while takers could trade it)
        var dropped = O.dropUnderMakeFloor(o);
        if (noLevels(o)) return dropped ? floorEmpty(avail, dropped, cb) : tombstone(avail, cb);
        doPublish(o, function (err) {
            if (err) return cb(err);
            var info = { dropped: dropped, live: true };
            if (!stateCache.withdrawn) return cb(null, info);
            stateCache.withdrawn = false;
            saveState(function () { cb(null, info); });
        });
    }
    /** BACKING CLAMP (native SwapEngine.checkLadderCoins): before publishing a MULTI-tranche ask ladder,
     *  advertise only the largest PREFIX of ask tranches whose CUMULATIVE size the total free balance covers —
     *  the responder locks by COMBINING coins, so backing is the sum, not per-coin. Coin-read failure fails
     *  SAFE (trim to the best tranche only), never open. Single/no ladder → publish as-is. cb(order). */
    function clampAsks(o, cb) {
        var p = o.pairs[SYM];
        if (!p || !p.en || p.asks.length < 2) return cb(o);
        AX.htlc.tokenBalance(TR.active().tokenId, function (err, balance) {
            if (err) { O.trimAsks(p, 1); return cb(o); }               // fail SAFE, not open
            var total = Number(balance.sendable);
            var cum = 0, backable = 0;
            for (var j = 0; j < p.asks.length; j++) { cum += p.asks[j].a; if (cum <= total + 1e-9) backable++; else break; }
            O.trimAsks(p, backable);
            cb(o);
        });
    }
    function doPublish(o, cb) {
        // the order this publish replaces, the tip and generation as it starts, and whether prev may become history
        var prev = ORDER, tip = tipSeen, gen = histGen, keep = answerableNow();
        clampAsks(o, function (clamped) {
            B.publishFresh(C.identity, clamped, function (err) {
                if (err) return cb(err);
                lastPublishMs = Date.now(); offSent = false;
                clamped._gen = gen;   // a clear while this publish was in flight leaves it in the old generation: never history
                if (prev && prev === ORDER && liveOrder(prev) && liveOrder(clamped)) {
                    // an unchanged ladder hands its fill record on (one ladder is never counted twice), history or not
                    if (sameLadder(prev, clamped)) { if (prev._fills) clamped._fills = prev._fills; }
                    else if (keep && gen === histGen) {
                        history.unshift({ order: prev, replacedAtBlock: tip });
                        if (history.length > HISTORY_MAX) history.length = HISTORY_MAX;
                    }
                }
                onOrder(clamped); cb(null);
            });
        });
    }

    /** Withdraw: publish an all-disabled no-liquidity order (all effective levels empty → makerLive false). cb(err).
     *  why (optional) replaces the notification's body. user (0.1.86): true ONLY from the user's own Withdraw: sets the
     *  user-off key BEFORE anything is sent (a failed tombstone still stops answering and re-publishing), so nothing but
     *  the user's own Publish / Save brings the market back. Automatic withdraws never pass it: they restore themselves.
     *  0.1.88: the tombstone is sent even when the user-off key could not be recorded (it takes the market off the book);
     *  the callback then gets that error (err.offNotRecorded), never success. */
    function tombstone(avail, cb, why, user) {
        cb = cb || function () {};
        clearHistory();   // 0.1.83: withdrawing means stop, before anything is sent (a failed send stops honouring too)
        if (user) return setUserOff(true, function (eOff) {
            sendTombstone(avail, function (err) {
                if (!eOff) return cb(err);
                if (err) eOff.message += ' (and the withdraw was not sent: ' + err.message + ')';
                cb(eOff);
            }, why);
        });
        sendTombstone(avail, cb, why);
    }
    /** quiet: no notification (the keep-alive re-sending the user's Withdraw, 0.1.88). */
    function sendTombstone(avail, cb, why, quiet) {
        var o = buildOrder(avail);
        var p = o.pairs[SYM]; p.en = false; p.bids = []; p.asks = []; p.buy = 0; p.sell = 0;
        B.publishFresh(C.identity, o, function (err) {
            if (err) return cb(err);
            lastPublishMs = Date.now(); offSent = true; onOrder(null);   // no live order → responder declines all
            stateCache.withdrawn = true;
            saveState(function () { if (!quiet) notify('Market withdrawn', why || ('Your ' + TR.active().coinLabel + ' order is no longer live')); cb(null); });
        });
    }

    /** Background keep-alive: republish when the peg says reprice, or once the keep-alive interval elapses. cb(err). */
    function keepAlive(avail, cb) {
        // HALTED (identitywatch): never publish an order under a key the node does not own.
        if (AX.identitywatch && AX.identitywatch.halted()) { clearHistory(); return cb && cb(); }
        cb = cb || function () {};
        // 0.1.88 (fourth review of 0.1.86): withdrawn by the user (the key as loadConfig read it this poll). Nothing is
        // published; but unless this context's newest send is a tombstone, the book may still show the market LIVE (the
        // Withdraw's own send failed, or a keep-alive publish in flight when Withdraw was pressed landed after it) while
        // nobody answers it: send the tombstone. Before the balance check: a tombstone carries no liquidity, and an
        // unreadable balance must not keep a withdrawn market on the book. In the MiniDapp this costs one extra (quiet)
        // tombstone from the service per user Withdraw.
        if (userOff) {
            if (offSent) return cb(null);
            clearHistory();
            // re-read first: a Publish pressed since this poll's loadConfig is not withdrawn again (the next poll sees it)
            return M.kvGet(kvKey('maker_off'), '', function (off) { if (off !== '1') return cb(null); sendTombstone(avail, cb, null, true); });
        }
        // A balance the host could not read (null, or a leg that is not a number) is never published as 0: that drops
        // the market from every taker's book and spends a key use. The live order keeps its last good figures.
        if (!validAvail(avail)) return unreadBalance(cb);
        balBadSince = 0; balBadNotified = false;
        var c = cfgCache || {};
        if (!c.pegEnable && !(manualCache && ((manualCache.bids || []).length || (manualCache.asks || []).length))) return cb(null);  // nothing configured
        var due = (Date.now() - lastPublishMs) >= REPUBLISH_MS;
        if (!(c.pegEnable && PEG.shouldReprice(pegCfg(), lastPublishMs)) && !due) return cb(null);
        // The currency can be switched by the OTHER context (the page) while this pass is already past
        // reloadShared: the UI tombstones the old ladder, and a keep-alive still running as the OLD currency
        // would republish it for one interval. Re-read the shared kv right before publishing; if it moved,
        // skip — the next pass reconfigures every engine and publishes under the new currency. 0.1.86: the user-off
        // key likewise (a Withdraw pressed on the page while this pass was running).
        M.kvGet('trading_currency', TR.active().key, function (k) {
            if (k !== TR.active().key) return cb(null);
            M.kvGet(kvKey('maker_off'), '', function (off) {
                if (off === '1') { userOff = true; return cb(null); }
                publish(avail, cb);
            });
        });
    }

    /** keepAlive with no readable balance. The published market stands — EXCEPT that the dead-feed safety still runs:
     *  a pegged market whose price is gone (never fetched, or older than the hard ceiling: applyPeg's PEG_STALE) is
     *  tombstoned and marked withdrawn exactly as the normal path would, so an unreadable balance can never keep a
     *  ladder live on a price nobody has. Reads failing longer than KEEPALIVE_MS are told once (and currentOrder()
     *  stops answering takes until a read succeeds). cb(err). */
    function unreadBalance(cb) {
        if (!balBadSince) balBadSince = _now();
        if (balanceBlind() && !balBadNotified) {
            balBadNotified = true;
            notify('Balance unreadable', 'Your ' + TR.active().coinLabel + ' / USDT balance has not been readable for over '
                + Math.round(KEEPALIVE_MS / 60000) + ' min — new takes are declined until it reads again');
        }
        var c = cfgCache || {};
        if (!c.pegEnable || (stateCache && stateCache.withdrawn) || !PEG.noUsablePrice()) return cb(null);
        M.kvGet('trading_currency', TR.active().key, function (k) {
            if (k !== TR.active().key) return cb(null);
            tombstone(null, cb);   // a tombstone carries no liquidity: no balance needed
        });
    }

    /** The sellable amount in a `balance tokenid:` reply, or null when the node did not answer it (status not true,
     *  pending, no array, a sendable that is not a number). An empty array is a real zero: no coins of that token. */
    function sellableFrom(r) {
        if (!r || r.status !== true || r.pending === true || !Array.isArray(r.response)) return null;
        if (!r.response.length) return 0;
        var s = r.response[0] && r.response[0].sendable;
        if (typeof s !== 'string' && typeof s !== 'number') return null;
        var v = Number(s);
        return String(s).trim() !== '' && isFinite(v) && v >= 0 ? v : null;
    }

    /** Refresh the oracle price (drives shouldReprice), persisting the last-good stamp. cb(). */
    function refreshPeg(cb) {
        PEG.fetch(function (e, saved) {
            if (!e && saved) { stateCache.lastOk = saved.lastOk; stateCache.lastPrice = saved.lastPrice; saveState(function () { cb && cb(); }); }
            else cb && cb();
        });
    }

    /** Currency switch (UI, BEFORE the flip): tombstone the OLD market + wipe the OLD currency's peg state so the
     *  new currency can't price off the old. Call while TR is still the OLD currency (saveState keys off it). */
    function onCurrencySwitch(avail, cb) {
        cb = cb || function () {};
        // A tombstone that FAILED must stop the switch: proceeding flips the currency while the old ladder is
        // still live and, from the next poll, mispriced — the exact hazard the tombstone exists to prevent.
        tombstone(avail, function (err) {   // clears the replaced-order history first, sent or not
            if (err) return cb(err);
            PEG.resetForSwitch(); ORDER = null; stateCache = {}; clearHistory(); offSent = false; saveState(cb);
        });
    }

    /** Currency reload (service, AFTER the flip was detected in kv): drop the old in-memory order/peg WITHOUT
     *  tombstoning (the UI that switched already did) — then loadConfig picks up the new currency's market. */
    function resetForReload() { PEG.resetForSwitch(); ORDER = null; lastPublishMs = 0; clearHistory(); tipSeen = 0; cfgCache = {}; manualCache = { bids: [], asks: [] }; stateCache = {}; userOff = false; seenRev = null; offSent = false; }

    AX.maker = {
        configure: configure, loadConfig: loadConfig, saveConfig: saveConfig, pegCfg: pegCfg,
        buildOrder: buildOrder, publish: publish, tombstone: tombstone, keepAlive: keepAlive, floorNote: floorNote,
        refreshPeg: refreshPeg, onCurrencySwitch: onCurrencySwitch, resetForReload: resetForReload, currentOrder: currentOrder,
        liveOrder: liveOrder, noteTip: noteTip, replacedOrders: replacedOrders, clearHistory: clearHistory, HISTORY_MAX: HISTORY_MAX,
        clampAsks: clampAsks, sellableFrom: sellableFrom, validAvail: validAvail, balanceBlind: balanceBlind,
        _setNow: function (fn) { _now = fn; }, _resetBalanceWatch: function () { balBadSince = 0; balBadNotified = false; },
        _state: function () { return { cfg: cfgCache, manual: manualCache, state: stateCache, lastPublishMs: lastPublishMs }; },
        _setLastPublish: function (t) { lastPublishMs = t; }, KEEPALIVE_MS: KEEPALIVE_MS, REPUBLISH_MS: REPUBLISH_MS
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
