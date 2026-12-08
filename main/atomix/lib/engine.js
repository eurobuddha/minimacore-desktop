/**
 * engine — the taker (initiator) leg of the atomic swap, a faithful port of native SwapEngine's user-driven start
 * paths. Two directions, each locking MY first leg and generating the secret, with record-before-broadcast so a
 * lost RPC response never loses funds:
 *   • startSell  (MINIMA_TO_ERC20): give the active currency (mxUSDT/MINIMA), receive ERC20 USDT — lock the Minima
 *     coin FIRST (block + 144), state[0..7]; the responder locks USDT and I claim by revealing the secret.
 *   • startBuy   (ERC20_TO_MINIMA): give ERC20 USDT, receive the active currency — approve (F4 zero-first) then
 *     newContract FIRST (chain-time + 7200s), then hand the maker our hashlock over the TAKE channel so they can
 *     locate the lock via getContract (contractId = sha256(hash)).
 * confirmMyLock gates a sweep's next (worse-priced) leg on the current leg actually landing on-chain.
 * First of all (0.1.75) a swap whose USDT side is worth under AX.order.TAKE_MIN_USD is not started (takeMinRefusal).
 * Before EITHER direction records or locks anything (0.1.72, native 0.2.46) the Ethereum wallet must cover the gas
 * the taker will pay (gasForStart); a shortfall refuses the start, an unreadable wallet or price never does.
 * A buy additionally needs a speck of MINIMA to pay its take notice (0.1.73, native 0.2.47, minimaForNotice); a wallet
 * with none is given some from the Minima faucet (AX.mds.netGet — every host must allow eurobuddha.com).
 *
 * Platform note (vs native): native's UI-initiated buy BLOCKS on an allowance-confirm poll (Thread.sleep). MDS/
 * Rhino has no blocking sleep or event loop, so — exactly like native's non-blocking watcher approveIfReady — a
 * short allowance submits the approve (TTL-guarded) and asks the user to retry once it confirms; a wallet that
 * already has MAX allowance (the common case on the shared seed-derived wallet) locks in one shot.
 *
 * configure(ctx) before use: ctx = { rpc, ethPriv, ethAddr, myMinimaPk, onSwapsChanged? }. Active currency
 * (label + tokenId) is read live from AX.trading. Requires AX.swapdb, AX.htlc, AX.ethops, AX.dec, AX.flow,
 * AX.trading, AX.take. Attaches to AX.engine.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, D = AX.dec, F = AX.flow, TR = AX.trading, M = AX.mds;

    var HTLC_SCAN_DEPTH = 256;
    var MAX_UINT = EO.MAX_UINT;

    var C = null;                          // context (set by configure)
    var _now = function () { return Date.now(); };

    function configure(ctx) { C = ctx; }
    function ready() { return !!(C && C.rpc && C.ethPriv && C.ethAddr && C.myMinimaPk); }
    function ops() { return EO.make(C.rpc, C.ethPriv, C.ethAddr); }
    function usdt() { return { address: EO.NET.usdt, decimals: EO.NET.usdtDecimals }; }
    function notifyChanged() { if (C && typeof C.onSwapsChanged === 'function') C.onSwapsChanged(); }

    /** Unix seconds from CHAIN time for the initiator's first ETH timelock (F2); device-clock fallback is safe here
     *  — it only makes MY leg LONGER, and a slow clock is independently rejected by the responder's half-window. */
    function ethChainNow(cb) {
        C.rpc.latestBlockTimestamp(function (e, ts) { cb(e ? Math.floor(_now() / 1000) : ts); });
    }

    function baseSwap(hash, role, dir, sellTok, sellAmt, buyTok, buyAmt, cp, timelock, legIsMinima, contractId) {
        return {
            hash: hash, role: role, direction: dir, sellToken: sellTok, sellAmount: sellAmt,
            buyToken: buyTok, buyAmount: buyAmt, counterparty: cp, status: DB.ST_STARTED,
            contractId: contractId || '', myTimelock: timelock, myLegIsMinima: !!legIsMinima
        };
    }

    /** Record the secret + myhtlc request + swap row BEFORE broadcasting the lock (record-before-broadcast). */
    function recordStart(hash, secret, reqAmount, reqToken, swap, cb) {
        F.waterfall([
            function (n) { DB.insertSecret(hash, secret, function (e) { n(e); }); },
            function (n) { DB.insertMyHtlc(hash, reqAmount, reqToken, function (e) { n(e); }); },
            function (n) { DB.upsertSwap(swap, function (e) { n(e); }); }
        ], cb);
    }

    // ---- 0.1.72 (native 0.2.46): a swap is not started when the Ethereum wallet cannot pay its gas ----
    // The per-step check only spoke once a swap was under way, and a sell had already locked its Minima leg by then.
    var NOT_STARTED = 'Not started, nothing was locked. ';

    // ---- 0.1.75 (owner, 30 Nov 2026): the smallest swap is TAKE_MIN_USD, measured on its USDT side ----
    /** null when the swap's USDT side is worth at least AX.order.TAKE_MIN_USD; otherwise what the taker is told
     *  INSTEAD of starting. Checked first, before the gas and MINIMA reads and before anything is recorded or locked. */
    function takeMinRefusal(usdtAmount) {
        if (AX.order.meetsTakeMin(usdtAmount)) return null;
        return NOT_STARTED + 'The smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(usdtAmount) + '.';
    }

    /** The gas a TAKER must be able to pay before a swap is started (BigInt). Buying (the taker locks USDT on
     *  Ethereum): approve + newContract. Selling (the taker locks on Minima first): the later USDT withdraw. */
    function startGasLimit(takerLocksOnEthereum) {
        var G = AX.ethhtlc.NET.gas;
        return BigInt(takerLocksOnEthereum ? G.approve + G.newContract : G.withdraw);
    }

    /** null when haveWei covers needWei (or either is unreadable); otherwise what the taker is told INSTEAD of
     *  starting: the exact shortfall (never rounded) and the wallet's FULL address (RULE 1). */
    function startGasShortfall(haveWei, needWei, ethAddress) {
        try {
            if (haveWei == null || needWei == null || haveWei >= needWei) return null;
            return NOT_STARTED + 'This swap needs about ' + D.formatUnits(needWei - haveWei, 18)
                + ' more ETH for gas. Send ETH on Ethereum to ' + ethAddress;
        } catch (e) { return null; }   // an unreadable value never blocks a start
    }

    /** Start one read whose callback is cb(err, ...); a read that THROWS (host without that call) reports an error
     *  instead. A throw from inside cb itself is not swallowed, and a host that answers twice cannot start twice. */
    function guarded(start, cb) {
        var called = false;
        try { start(function () { if (called) return; called = true; cb.apply(null, arguments); }); }
        catch (e) { if (called) throw e; cb(e); }
    }

    /** cb(message|null): a fresh read of the ETH balance and of the price the engine BROADCASTS at (AX.ethtx.priced:
     *  the quote +12.5%, floored at base fee +12.5% + tip). null = start; anything unreadable lets the start go on —
     *  the per-step checks stay the safety net. */
    function gasForStart(takerLocksOnEthereum, cb) {
        guarded(function (k) { C.rpc.getBalance(C.ethAddr, k); }, function (e, bal) {
            if (e) return cb(null);
            guarded(function (k) { C.rpc.gasPrice(k); }, function (e2, gp) {
                if (e2) return cb(null);
                guarded(function (k) { C.rpc.baseFeePerGasOrZero(k); }, function (e3, bf) {
                    var price;
                    try { price = AX.ethtx.priced(gp, e3 ? 0n : bf); } catch (x) { return cb(null); }
                    // a quote above the signing ceiling is refused by the broadcast itself (ETH_FEE_REFUSED): it is
                    // no reason to ask the user for ETH
                    if (!(price <= AX.ethtx.MAX_GAS_PRICE_WEI)) return cb(null);
                    cb(startGasShortfall(bal, price * startGasLimit(takerLocksOnEthereum), C.ethAddr));
                });
            });
        });
    }

    // ---- 0.1.73 (native 0.2.47): a buyer needs a speck of MINIMA to tell the maker ----
    // A buy locks USDT on Ethereum and then TELLS the maker with a 1-nano Minima message (take.js). A new user who
    // arrives with USDT and ETH holds no MINIMA: the message could not be sent, the maker never heard, and the USDT sat
    // locked until its refund. So before a buy locks anything, the MINIMA of the wallet the notice is paid from is read
    // (through the SAME command channel take.js sends on, AX.mds.cmdR), and an empty wallet is given a little from the
    // Minima faucet, automatically.
    var FAUCET_API = 'https://eurobuddha.com/faucet/api/request';
    var FAUCET_AGAIN_MS = 10 * 60 * 1000;   // the faucet's own per-address cooldown
    var faucetAskedAt = 0, faucetAskedFor = null;

    /** 'ok' = the notice can be paid; 'wait' = MINIMA is here but not spendable yet; 'none' = the wallet holds none.
     *  Exact decimal compares; anything unreadable is 'ok' (it never blocks a start). */
    function noticeFunds(sendable, confirmed, unconfirmed) {
        try {
            if (sendable == null || confirmed == null || unconfirmed == null) return 'ok';
            if (String(sendable).trim() === '' || String(confirmed).trim() === '' || String(unconfirmed).trim() === '') return 'ok';   // 0.1.74: a blank field is unreadable, not zero
            if (D.sub(sendable, AX.take.AMOUNT).charAt(0) !== '-') return 'ok';
            return D.gt0(confirmed) || D.gt0(unconfirmed) ? 'wait' : 'none';
        } catch (e) { return 'ok'; }
    }
    function noticeWaitMessage() {
        return NOT_STARTED + 'The MINIMA in the wallet this app trades from is still confirming, and a speck of it is needed to tell the maker about your swap. Start the swap again in a few minutes.';
    }
    /** faucetError null = the faucet accepted the request (or was asked in the last ten minutes). The address in full. */
    function noticeFaucetMessage(address, faucetError) {
        var why = 'A swap needs a speck of MINIMA in the wallet this app trades from to tell the maker about it, and it has none. ';
        return NOT_STARTED + why + (faucetError == null
            ? 'A little was requested for you from the Minima faucet, to ' + address + '. It arrives in a few minutes: then start the swap again.'
            : 'The Minima faucet could not help (' + faucetError + '). Send any small amount of MINIMA to ' + address + ' and start the swap again.');
    }
    /** The faucet's reply ({status, message}, already parsed) as an error, or null when it sent OR only says this
     *  address was served in the last ten minutes ("Faucet is recharging. Try again in N seconds."): the MINIMA is
     *  already on its way. The reason is the faucet's own text, cleaned like a maker notice. */
    function faucetError(reply) {
        if (!reply || typeof reply !== 'object') return 'no answer';
        if (reply.status === true) return null;
        var msg = typeof reply.message === 'string' && reply.message ? reply.message : 'it refused';
        return /recharging/i.test(msg) ? null : AX.take.cleanReason(msg);
    }

    // 0.1.81: the fresh `getaddress` read lives in htlc.js (H.nodeAddress), shared with lockFromCoins
    var MX_ADDRESS = H.MX_ADDRESS, nodeAddress = H.nodeAddress;

    /** null when trading is not halted; otherwise what the taker is told INSTEAD of starting (0.1.81). identitywatch
     *  halts when the node no longer owns this install's keys; the UI stops the user, but a sweep part started after
     *  the halt lands and an OTC deal agreed before it reach the engine directly. A sell lock would carry the orphaned
     *  key as its owner (state 0) and could not be refunded. Absent module = not halted. */
    function haltRefusal() {
        var IW = AX.identitywatch;
        return IW && IW.halted() ? NOT_STARTED + IW.summary() : null;
    }

    /** cb(message|null). null = start; a balance or address that cannot be read lets the start go on. */
    function minimaForNotice(cb) {
        guarded(function (k) { M.cmdR('balance tokenid:0x00', k); }, function (e, r) {
            var b = !e && r && r[0];
            if (!b) return cb(null);
            var state = noticeFunds(b.sendable, b.confirmed, b.unconfirmed);
            if (state === 'ok') return cb(null);
            if (state === 'wait') return cb(noticeWaitMessage());
            nodeAddress(function (mx) {
                if (!mx) return cb(null);
                if (faucetAskedFor === mx && _now() - faucetAskedAt < FAUCET_AGAIN_MS) return cb(noticeFaucetMessage(mx, null));   // 0.1.74: per address, as the faucet's own cooldown is
                guarded(function (k) { M.netGet(FAUCET_API + '?address=' + encodeURIComponent(mx), function (res) { k(null, res); }); }, function (e3, res) {
                    var reply = null;
                    try { reply = e3 ? null : JSON.parse(M.netText(res)); } catch (x) { reply = null; }
                    var err = faucetError(reply);
                    if (err === null) { faucetAskedAt = _now(); faucetAskedFor = mx; }
                    cb(noticeFaucetMessage(mx, err));
                });
            });
        });
    }

    // ---- 0.1.78: a sell is sent only when the wallet can send it (live 30 Nov 2026, 14:47-14:49 UTC) ----
    // A sweep sold 110.1 MxUSD in two parts. Part 2 started once part 1's lock had ONE confirmation, but a node spends
    // only coins 3 deep (GlobalParams.MINIMA_CONFIRM_DEPTH), so the change from the coin part 1 spent was not sendable
    // yet: "send: Insufficient funds.. you only have 95.68826522 require:110.092292". The wallet's `balance` SENDABLE is
    // exactly what `send` may spend (confirmed, simple-address coins), read on the channel the lock's send uses.
    var SENDABLE_POLL_MS = 10 * 1000, SENDABLE_WAIT_MS = 5 * 60 * 1000;
    var APPROVING = 'Approving USDT spend — try the buy again in ~30s';
    var _later = function (fn, ms) { g.setTimeout(fn, ms); };   // the page only: Rhino has no timers and never sweeps

    /** cb(have|null): the wallet's sendable of tokenId exactly as the node states it (an empty answer is '0'); null
     *  when it cannot be read. */
    function sendableOf(tokenId, cb) {
        guarded(function (k) { M.cmdR('balance tokenid:' + tokenId, k); }, function (e, r) {
            if (e || !Array.isArray(r)) return cb(null);
            if (!r.length) return cb('0');
            var s = r[0] && r[0].sendable;
            cb(H.isDecimal(s) ? String(s) : null);
        });
    }
    /** have >= need, exact decimals (AX.dec, never floats); null when either is not a plain decimal. */
    function covers(have, need) {
        if (!H.isDecimal(have) || !H.isDecimal(need)) return null;
        return D.sub(have, need).charAt(0) !== '-';
    }
    function spendableWhy() {
        return 'Coins that arrived in the last 3 blocks — such as the change from a swap you just started — can be sent only once they have 3 confirmations (about 3 minutes).';
    }
    /** null when the wallet can send `need`, or its sendable cannot be read (an unreadable wallet never blocks a start;
     *  the node still refuses what it cannot send). Otherwise what the seller is told INSTEAD of starting. */
    function sellFundsRefusal(have, need, label) {
        if (have == null || covers(have, need) !== false) return null;
        return NOT_STARTED + 'Your wallet can send ' + have + ' ' + label + ' right now and this swap needs ' + need + ' ' + label + '. ' + spendableWhy();
    }

    /** Close a row that DEFINITELY never locked — the node refused it (H.lock's refusal, a failed build step) or nothing
     *  was built at all (0.1.81, err.nothingBuilt): the never-locked evidence event FIRST (why = its note, the node's own
     *  words where it spoke), then ERROR, as settle.finalizeIfNeverLocked does for an ETH lock. cb(). */
    function closeNeverLocked(hash, amount, why, cb) {
        DB.logEvent(hash, DB.EV_NEVER_LOCKED, 'minima', amount, why, function (eL) {
            if (eL) { notifyChanged(); return cb(); }   // no evidence written → the row stays as it is
            DB.setSwapStatus(hash, DB.ST_ERROR, function () { notifyChanged(); cb(); });
        });
    }

    // ---- SELL: give active currency (Minima leg), receive ERC20 USDT ----
    /** pin (0.1.79, a sweep part) = { ids, sum, change }: lock exactly these whole coins (htlc.lockFromCoins) instead of
     *  letting the node pick (send). The sweep reads pin.sent: true once a lock transaction may have gone out.
     *  0.1.80: the change goes to pin.change, an address the sweep read fresh from the node (nodeAddress) — NEVER the
     *  persisted swap identity, which htlc.setup adopts even when the node no longer owns its key (a reseed, a restore,
     *  a key-mode migration): the change of every pinned coin would go where nobody can spend it. `send` (the single
     *  sell) has always returned its change to the node's own address; a pin without a valid one is not sent. */
    function startSell(maker, sellMinima, symbol, buyTokenAmount, otc, cb, pin) {
        if (!ready()) return cb(new Error('Not ready'));
        var halt = haltRefusal();
        if (halt) return cb(new Error(halt));
        var small = takeMinRefusal(buyTokenAmount);
        if (small) return cb(new Error(small));
        if (pin && !MX_ADDRESS.test(String(pin.change || ''))) return cb(new Error(NOT_STARTED + 'The wallet\'s own address for the change could not be read, so this part was not sent.'));
        var token = usdt();
        var reqToken = 'ETH:' + token.address;
        var actTok = TR.active().tokenId, actLabel = TR.active().coinLabel;
        gasForStart(false, function (noGas) {
        if (noGas) return cb(new Error(noGas));
        // pinned coins were read spendable by the sweep a moment ago: they are the proof, not the wallet total
        (pin ? function (k) { k(null); } : function (k) { sendableOf(actTok, k); })(function (have) {
        var short = sellFundsRefusal(have, H.maybeGrain(sellMinima, actTok), actLabel);
        if (short) return cb(new Error(short));
        H.generateSecret(function (e, sec) {
            if (e) return cb(e);
            H.currentBlock(function (e2, block) {
                if (e2) return cb(e2);
                var timelock = block + H.TIMELOCK_BLOCKS;
                var swap = baseSwap(sec.hash, 'INITIATOR', 'MINIMA_TO_ERC20', actLabel, sellMinima, symbol, buyTokenAmount, maker.eth, timelock, true, null);
                recordStart(sec.hash, sec.secret, buyTokenAmount, reqToken, swap, function (eRec) {
                    if (eRec) return cb(eRec);
                    notifyChanged();
                    var p = {
                        amount: sellMinima, requestAmount: buyTokenAmount, reqToken: token.address,
                        receiverPubkey: maker.mpk, ownerEthKey: C.ethAddr, hashlock: sec.hash,
                        timelockBlock: timelock, otc: otc ? 'TRUE' : 'FALSE', myPubkey: C.myMinimaPk, tokenId: actTok
                    };
                    function landed(eLock, txpowid, refusal, nothingBuilt) {
                        // unknown outcome (lost reply, timeout, pending approval, exception, a txnpost that may have
                        // broadcast): the row stays open, as before
                        if (eLock && !refusal) { eLock.hash = sec.hash; return cb(eLock); }   // 0.1.93: which swap MAY have locked
                        if (eLock) {
                            if (pin) pin.sent = false;   // definitely not locked: nothing went out, the coins are free again
                            var said = nothingBuilt ? 'nothing was built: ' + refusal : 'the node refused the lock: ' + refusal;
                            return closeNeverLocked(sec.hash, sellMinima, said, function () {
                                cb(new Error(NOT_STARTED + said.charAt(0).toUpperCase() + said.substring(1)));
                            });
                        }
                        DB.logEvent(sec.hash, DB.EV_STARTED, 'minima', sellMinima, txpowid, function () { cb(null, sec.hash); });
                    }
                    if (!pin) return H.lock(p, landed);
                    pin.sent = true;
                    // v1.2, as H.lock; the change goes to the address the sweep read from the node (re-validated there)
                    p.coinids = pin.ids; p.totalSelected = pin.sum; p.nodeChange = pin.change; p.htlc13 = false;
                    p.pendingIsUnknown = true;   // 0.1.89: a sweep write the node only queued (pending:true) is unknown, never success
                    H.lockFromCoins(p, function (eLock, txpowid) {
                        if (!eLock) return landed(null, txpowid);
                        // definite when nothing of the transaction was sent (err.nothingBuilt: raised before txncreate —
                        // a guard, the change-address read, the covenant check) or a node step of the BUILD failed
                        // (err.step: txnpost is the only broadcast, and runSeq already txndeleted); "POSTED:" is unknown
                        var msg = String(eLock.message);
                        if (eLock.nothingBuilt) return landed(eLock, '', msg, true);
                        if (eLock.step && msg.indexOf('POSTED:') !== 0) return landed(eLock, '', msg);
                        landed(eLock);
                    });
                });
            });
        });
        });
        });
    }

    // ---- BUY: give ERC20 USDT, receive active currency (Minima leg) ----
    // 0.1.89 (owner, 7 Dec 2026, decision 2): the maker notice goes BEFORE the USDT lock. notice = { me, cid, myPub,
    // pin? } (startLeg, never OTC: an OTC deal announces itself on the OTC channel). The lock goes out only once the node
    // ACCEPTED the notice (take.send is strict: pending:true or a lost reply is unknown → no lock), and only within
    // NOTICE_TO_LOCK_MAX_MS of it (agreed with the native app: a maker waits NOTICE_LOCK_WAIT_MS for the lock to appear).
    // A maker that cannot be told therefore never has USDT locked against it. Errors: err.nothingLocked = definitely
    // nothing locked; err.lockMaybeSent = the newContract outcome is unknown (the row stays open as before).
    var NOTICE_TO_LOCK_MAX_MS = 10 * 60 * 1000;
    function nothingLocked(e) { e.nothingLocked = true; return e; }
    function startBuy(maker, symbol, sellTokenAmount, buyMinima, otc, cb, notice) {
        if (!ready()) return cb(nothingLocked(new Error('Not ready')));
        var halt = haltRefusal();
        if (halt) return cb(nothingLocked(new Error(halt)));
        var small = takeMinRefusal(sellTokenAmount);
        if (small) return cb(nothingLocked(new Error(small)));
        // a maker that cannot be told is never sent USDT (0.1.89: before, the USDT locked first and sat 2 h)
        if (notice && (!notice.me || !notice.cid))
            return cb(nothingLocked(new Error(NOT_STARTED + 'This maker publishes no contact id, so it could not be told about the swap and no USDT was locked.')));
        var token = usdt();
        var reqMinima = D.grain6(buyMinima);                   // M1: quantize the request to the 6dp fillable grain
        var sellRaw = D.parseUnits(sellTokenAmount, token.decimals);   // USDT at 6dp
        var reqRaw = D.parseUnits(reqMinima, 18);              // requestAmount carried at 18dp (interop constant)
        var actLabel = TR.active().coinLabel;
        var o = ops(), pin = notice && notice.pin;
        gasForStart(true, function (noGas) {
        if (noGas) return cb(nothingLocked(new Error(noGas)));
        // a pinned notice coin was read spendable by the sweep a moment ago: it is the proof, not the wallet total
        (pin ? function (k) { k(null); } : minimaForNotice)(function (noMinima) {
        if (noMinima) return cb(nothingLocked(new Error(noMinima)));
        ensureAllowance(o, token.address, sellRaw, function (eAllow, ok) {
            if (eAllow) return cb(nothingLocked(eAllow));
            if (!ok) return cb(nothingLocked(new Error(APPROVING)));
            H.generateSecret(function (e, sec) {
                if (e) return cb(nothingLocked(e));
                tellMaker(notice, sec.hash, function (eTell, toldAt) {
                if (eTell) return cb(eTell);
                // R2 (review of 0.1.89): the deadline binds the broadcast itself, not just this point. It is asked here, again
                // after the rows are written, and inside the Ethereum queue right before signing and broadcasting (ethtx).
                var late = function () {
                    return notice && _now() - toldAt > NOTICE_TO_LOCK_MAX_MS
                        ? NOT_STARTED + 'The maker was told about this swap more than ' + (NOTICE_TO_LOCK_MAX_MS / 60000) + ' minutes ago, so no USDT was locked. Hashlock: ' + sec.hash
                        : null;
                };
                ethChainNow(function (now) {
                    if (late()) return cb(nothingLocked(new Error(late())));
                    var timelock = now + Number(H.TIMELOCK_SECS);
                    var swap = baseSwap(sec.hash, 'INITIATOR', 'ERC20_TO_MINIMA', symbol, sellTokenAmount, actLabel, reqMinima, maker.mpk, timelock, false, EO.contractId(sec.hash));
                    // the secret first (record-before-broadcast); the swap row is the USDT reservation, written by the
                    // ONE wallet-wide check-and-reserve every USDT lock takes, the maker's counter-legs too (0.1.91,
                    // re-review R4): short, busy, or not written as this attempt's = nothing locked
                    F.waterfall([
                        function (n) { DB.insertSecret(sec.hash, sec.secret, function (e) { n(e); }); },
                        function (n) { DB.insertMyHtlc(sec.hash, reqMinima, 'minima', function (e) { n(e); }); }
                    ], function (eRec) {
                    if (eRec) return cb(nothingLocked(eRec));
                    reserveWaiting(o, swap, sellRaw, function (eRes) {
                        if (eRes) return cb(nothingLocked(new Error(NOT_STARTED + (eRes.short ? 'Your ' + eRes.message + '.'
                            : eRes.busy ? 'Your USDT is being reserved for another swap at this moment; try again.' : eRes.message))));
                        notifyChanged();
                        // who was told is recorded before the lock: a maker notice is accepted only from this comms id
                        (notice ? function (k) { noteTakeSent(sec.hash, notice.cid, k); } : function (k) { k(); })(function () {
                        if (late()) return closeUnsent(sec.hash, late(), function () { cb(nothingLocked(new Error(late()))); });
                        o.newContract(C.myMinimaPk, maker.eth, sec.hash, BigInt(timelock), token.address, sellRaw, reqRaw, !!otc, function (eNc, txhash) {
                            if (eNc && eNc.notSent) { eNc.nothingLocked = true; return closeUnsent(sec.hash, eNc.message, function () { cb(eNc); }); }
                            if (eNc) { eNc.lockMaybeSent = true; eNc.hash = sec.hash; return cb(eNc); }
                            DB.logEvent(sec.hash, DB.EV_STARTED, 'ETH:' + token.address, sellTokenAmount, txhash, function () { cb(null, sec.hash); });
                        }, notice ? late : null);
                        });
                    });
                    });
                });
                });
            });
        });
        });
        });
    }
    /** EO.reserveUsdt, waiting out the service's step: while it holds the wallet's USDT lease (a few RPC reads) the
     *  page tries again each second, up to RESERVE_BUSY_TRIES, so a sweep part is not refused for contention alone.
     *  A host with no timers (the MDS service) takes the busy answer as it is. */
    var RESERVE_BUSY_TRIES = 30;
    function reserveWaiting(o, swap, sellRaw, cb) {
        var n = 0;
        (function go() {
            EO.reserveUsdt(o, swap, sellRaw, function (e) {
                if (e && e.busy && ++n < RESERVE_BUSY_TRIES && typeof g.setTimeout === 'function') return g.setTimeout(go, 1000);
                cb(e);
            });
        })();
    }
    /** Re-review N2 (0.1.91): a buy whose USDT lock DEFINITELY never went out (its deadline passed, or the send was
     *  refused before anything left) is closed at once: never-locked evidence, then ERROR, so its row stops reserving
     *  USDT. An unknown outcome keeps its row open (it may be on chain). cb() always. */
    function closeUnsent(hash, why, cb) {
        DB.logEvent(hash, DB.EV_NEVER_LOCKED, 'ETH', '', 'not sent: ' + why, function () {
            DB.setSwapStatus(hash, DB.ST_ERROR, function () { notifyChanged(); cb(); });
        });
    }
    /** Tell the maker (take.send) before anything is recorded or locked. cb(err, toldAt). No notice (OTC) → cb(null, 0).
     *  notice.pin.sent = true once the notice MAY have gone out (its coin stays reserved). */
    function tellMaker(notice, hash, cb) {
        if (!notice) return cb(null, 0);
        if (notice.pin) notice.pin.sent = true;
        AX.take.send(notice.me, notice.cid, notice.myPub, hash, function (te) {
            if (!te) return cb(null, _now());
            if (notice.pin && te.notSent) notice.pin.sent = false;
            cb(nothingLocked(new Error(NOT_STARTED + (te.notSent ? 'The maker could not be told about this swap (' : 'The maker notice got no clear answer from your node (')
                + te.message + '), so no USDT was locked.')));
        }, notice.pin);
    }

    /** Non-blocking allowance gate (approveIfReady semantics) — the SINGLE shared copy lives in AX.ethops so the
     *  taker engine and the maker responder can't each fire a duplicate MAX approve from independent pending maps. */
    function ensureAllowance(o, token, needed, cb) { EO.ensureAllowance(o, token, needed, cb); }

    /**
     * startLeg — the single fund-safety chokepoint for BOTH the single-swap path and every sweep leg (mirrors
     * native MainActivity.startLeg). Re-checks the maker right before locking (a maker that switched currency /
     * withdrew publishes a no-liquidity tombstone; since 0.1.76 a maker whose order aged out; since 0.1.89 a maker whose
     * current level no longer covers this part's price and size), then dispatches by direction. A BUY tells the maker
     * FIRST and locks USDT only once that notice was accepted (0.1.89).
     * hooks = { makerLive(cb(live, why)), me:identity, myPublicId, onWithdrawn(), onNote(tag), coins (a sell part's
     * pinned coins), noticeCoin (a buy part's pinned MINIMA coin) }. makerLive answers from a book scanned NOW (the
     * page's book can be minutes old, and a sweep part can start minutes after its review); why = what the trader is
     * told when it is false (default: withdrawn). cb(err, hash).
     */
    function startLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        hooks = hooks || {};
        if (!hooks.makerLive) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
        hooks.makerLive(function (live, why) {
            if (live) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
            if (hooks.onWithdrawn) hooks.onWithdrawn();
            cb(nothingLocked(new Error(why || 'that market was just withdrawn — refreshing the book, try again in a moment')));
        });
    }
    function placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        if (sellMinima) return startSell(maker, minima, symbol, usdtAmt, false, cb, hooks.coins);
        var notice = { me: hooks.me, cid: maker.cid, myPub: hooks.myPublicId || (hooks.me && hooks.me.publicId()), pin: hooks.noticeCoin || null };
        startBuy(maker, symbol, usdtAmt, minima, false, function (e, hash) {
            if (e) return cb(e);
            cb(null, hash);
            if (hooks.onNote) hooks.onNote('buy-notified');
        }, notice);
    }

    /** Taker: remember which maker comms id I told about this lock — the only sender whose notice I accept
     *  (native SwapEngine.noteTakeSent, 0.1.84). Once per hash. cb(). */
    function noteTakeSent(hash, makerPublicId, cb) {
        cb = cb || function () {};
        if (!hash || !makerPublicId) return cb();
        DB.hasEvent(hash, DB.EV_TAKE_SENT, function (e, have) {
            if (e || have) return cb();
            DB.logEvent(hash, DB.EV_TAKE_SENT, '', '', String(makerPublicId), function () { cb(); });
        });
    }

    // ---- confirmMyLock: is MY first leg visible on-chain yet? (gates the next sweep leg / halts on a dropped leg) ----
    function normKey(pk) { return H.normKey(pk); }
    function isMyPublishKey(pk) { return C && C.myMinimaPk && normKey(pk) === normKey(C.myMinimaPk); }
    function sameHash(a, b) {
        if (!a || !b) return false;
        a = String(a).replace(/^0x/i, ''); b = String(b).replace(/^0x/i, '');
        return a !== '' && a.toLowerCase() === b.toLowerCase();
    }
    function confirmMyLock(hash, myLegIsMinima, cb) {
        if (myLegIsMinima) {
            H.scanByHash(hash, 1, HTLC_SCAN_DEPTH, function (e, arr) {
                if (e) return cb(false);
                for (var i = 0; i < arr.length; i++) {
                    var c = arr[i];
                    if (c && isMyPublishKey(H.stateAt(c, 0)) && sameHash(H.stateAt(c, 5), hash)) return cb(true);
                }
                cb(false);
            });
        } else {
            ops().getContract(EO.contractId(hash), function (e, c) { cb(!e && !!c && c.amount != null && c.amount > 0n); });
        }
    }

    // ---- SWEEPS (0.1.79, owner 30 Nov 2026: the parts "should be independent of each other. And settle in parallel";
    //      "best price first and then in parallel. Not the largest.") ----
    // Parts keep the planner's order (best price first) and are never re-ordered. One part failing, being refused or
    // waiting never stops or reports for another. The page drives both sweeps (app.js); they live here to be tested.
    var MAX_PIN_COINS = 50;   // as the responder's lockFromCoins burst (MAX_LOCK_COINS)
    function decCmp(a, b) { var d = D.sub(a, b); return d.charAt(0) === '-' ? -1 : (/[1-9]/.test(d) ? 1 : 0); }
    function decAdd(a, b) { return D.sub(a, D.sub('0', b)); }
    /** Pick whole coins for ONE part from pool = [{id, amt}] (amt a plain decimal): the smallest single coin that covers
     *  need, else largest-first until covered (fewest inputs, at most MAX_PIN_COINS). {ids, sum} or null. Pure. */
    function pickCoins(pool, need) {
        var best = null, i;
        for (i = 0; i < pool.length; i++) if (decCmp(pool[i].amt, need) >= 0 && (!best || decCmp(pool[i].amt, best.amt) < 0)) best = pool[i];
        if (best) return { ids: [best.id], sum: best.amt };
        var byDesc = pool.slice().sort(function (x, y) { return decCmp(y.amt, x.amt); }), ids = [], sum = '0';
        for (i = 0; i < byDesc.length && ids.length < MAX_PIN_COINS; i++) {
            ids.push(byDesc[i].id); sum = decAdd(sum, byDesc[i].amt);
            if (decCmp(sum, need) >= 0) return { ids: ids, sum: sum };
        }
        return null;
    }
    /** Assign DISJOINT whole-coin sets to parts, walking them in the order given (best price first): each part gets
     *  coins no earlier part took; a part that cannot be covered gets null and takes nothing, so it never holds up the
     *  parts after it. coins = node rows; reserved = {coinid: true} never assigned. Returns { picks: [{ids,sum}|null],
     *  left: [the unassigned figure each unfunded part saw] }. Pure. */
    function assignCoins(coins, needs, reserved) {
        var pool = [], picks = [], left = [], k;
        for (k = 0; k < (coins || []).length; k++) {
            var c = coins[k], id = c && c.coinid, amt = c ? H.coinAmount(c) : '';
            if (id && !(reserved && reserved[id]) && H.isDecimal(amt) && D.gt0(amt) && !pool.some(function (p) { return p.id === id; })) pool.push({ id: id, amt: String(amt) });
        }
        for (k = 0; k < needs.length; k++) {
            var pick = H.isDecimal(needs[k]) ? pickCoins(pool, needs[k]) : null;
            picks.push(pick); left.push(pool.reduce(function (t, p) { return decAdd(t, p.amt); }, '0'));
            if (pick) pool = pool.filter(function (p) { return pick.ids.indexOf(p.id) < 0; });
        }
        return { picks: picks, left: left };
    }

    // 0.1.81: a pin carries the time it was taken and is ignored once older than PIN_TTL_MS. A pin is released only when
    // the part's startLeg callback fires (or its sweep finishes), and stock mds.js never calls back on a 4xx/5xx reply
    // (it throws on status 0): one hung command left the coin reserved until the page reloaded, and every later sweep
    // said "cannot fund". Expiring a pin is safe because a coin a posted lock really spent is already excluded by the
    // checkmempool:true read (htlc.mySpendableCoins) and, once mined, is no longer listed at all.
    var PIN_TTL_MS = 15 * 60 * 1000;
    var pinned = {};   // coinid → the time (_now) it was pinned, by any sweep in this JS context (the page)
    /** The pins still in force ({coinid: true}); expired ones are dropped. */
    function livePins() {
        var live = {}, t = _now();
        for (var id in pinned) { if (t - pinned[id] < PIN_TTL_MS) live[id] = true; else delete pinned[id]; }
        return live;
    }

    // ---- 0.1.89 (owner, 7 Dec 2026): "every part of a sweep is an independent swap, started at once, best price first.
    //      No part waits on another part's confirmations, failures or refusals." Worse than serial is partial failure:
    //      done means every part locks in parallel and settles, or a part that cannot be done is refused BEFORE anything
    //      of it is locked. ----
    // Investigation 7 Dec 2026: a node spends only coins 3 blocks deep, so before this a sweep from ONE coin locked part
    // 1 on it and every later part waited for the change of the one before (about 3 minutes a hop; a 6-part sweep failed
    // its tail about half the time, each hop on a 5-minute budget that started at POST, not when the change was mined).
    // Now, when the spendable coins cannot fund every part, ONE self-send (htlc.sendPinned) splits them into one exact
    // coin per part, to the node's own address read for this sweep (the 0.1.80/0.1.81 rule); its inputs stay pinned. After
    // that single wait (mined, then 3 deep: SPLIT_SPEND_MS from the block it was MINED in) every part locks at once.
    var SPLIT_MINE_MS = 10 * 60 * 1000, SPLIT_SPEND_MS = 10 * 60 * 1000;

    /**
     * Fund needs[k] (best price first) with one DISJOINT set of whole spendable coins each. done(picks, why) exactly once:
     * picks[k] = {ids, sum} or null, why[k] = the reason for a null. progress(text, why?) while it waits; why (sparse) =
     * parts refused already (reported at once; done repeats them).
     *  1. The coins read (3 deep, nothing spent in the mempool, no live pin). Unreadable: read again every
     *     SENDABLE_POLL_MS for at most SENDABLE_WAIT_MS (one failed read proves nothing).
     *  2. Every part funded → done at once.
     *  3. Otherwise the wallet's total is walked best price first: a part it cannot cover after the parts before it is
     *     refused at once (nothing of it is locked, the rest go on). If the covered parts are still not all funded, one
     *     split makes one exact coin per covered part; a split that definitely posted nothing refuses them all.
     *  4. After the split: wait until it is MINED (at most SPLIT_MINE_MS), then at most SPLIT_SPEND_MS for its coins to be
     *     3 deep; done with whatever is funded then (any part still not funded says why).
     * held = the sweep's list of pins it releases when it finishes (the split's inputs join it).
     */
    function fundParts(tok, label, needs, change, held, progress, done) {
        var since = _now(), budget = SENDABLE_WAIT_MS, split = null, fin = false;
        // R1 (review of 0.1.89): set by the first look. A part refused then stays refused for good (refused[k] = why), and
        // every later read funds ONLY the accepted parts (cand): coins that arrive while the split is awaited must never
        // fund a part the trader was already told was NOT sent.
        var cand = null, refused = [];
        function nulls(why) { return needs.map(function (_, k) { return refused[k] || why; }); }
        function finish(picks, why) { if (fin) return; fin = true; done(picks, why); }
        function again(text) { progress(text); _later(read, SENDABLE_POLL_MS); }
        function poolOf(coins, reserved) {
            var pool = [];
            (coins || []).forEach(function (c) {
                var id = c && c.coinid, amt = c ? H.coinAmount(c) : '';
                if (id && !reserved[id] && H.isDecimal(amt) && D.gt0(amt) && !pool.some(function (q) { return q.id === id; })) pool.push({ id: id, amt: String(amt) });
            });
            return pool;
        }
        function read() {
            H.mySpendableCoins(tok, function (err, coins) {
                if (err || !Array.isArray(coins)) {
                    var why = 'your coins could not be read (' + (err ? err.message : 'no answer') + ')';
                    if (_now() - since >= budget) return finish(needs.map(function () { return null; }), nulls(why.replace('could not be read', 'could not be read for ' + (budget / 60000) + ' minutes')));
                    return again(why + ' — trying again');
                }
                var reserved = livePins();
                if (cand) {   // after the split: only the accepted parts, each refused one keeps its first answer
                    var b = assignCoins(coins, cand.map(function (k) { return needs[k]; }), reserved), got = needs.map(function () { return null; });
                    cand.forEach(function (k, j) { got[k] = b.picks[j]; });
                    if (b.picks.every(Boolean)) return finish(got, refused.slice());
                    if (_now() - since < budget) return again(split.minedAt ? 'the split coins are mined; waiting for 3 confirmations' : 'waiting for the split to be mined');
                    var whyNow = refused.slice();
                    cand.forEach(function (k, j) {
                        if (!b.picks[j]) whyNow[k] = 'the split coins had not become spendable ' + (split.minedAt ? 'within ' + (SPLIT_SPEND_MS / 60000) + ' minutes of being mined' : 'in time')
                            + ': have ' + b.left[j] + ' ' + label + ', need ' + needs[k] + ' ' + label;
                    });
                    return finish(got, whyNow);
                }
                var a = assignCoins(coins, needs, reserved);
                if (a.picks.every(Boolean)) return finish(a.picks, []);
                // the first look: what the wallet can cover, best price first; a part it cannot is refused now
                var pool = poolOf(coins, reserved), total = pool.reduce(function (t, q) { return decAdd(t, q.amt); }, '0');
                var cum = '0', ok = [], why = [];
                needs.forEach(function (need, k) {
                    if (H.isDecimal(need) && decCmp(total, decAdd(cum, need)) >= 0) { ok.push(k); cum = decAdd(cum, need); }
                    else why[k] = 'your wallet cannot fund it' + (cum === '0' ? '' : ' after the parts before it (they take ' + cum + ' ' + label + ')')
                        + ': have ' + D.sub(total, cum) + ' ' + label + ', need ' + need + ' ' + label;
                });
                var picks = needs.map(function () { return null; });
                if (!ok.length) return finish(picks, why);
                if (why.length) progress('reading your coins', why);   // refused at once: the rest never wait for them
                var ac = assignCoins(coins, ok.map(function (k) { return needs[k]; }), reserved);
                if (ac.picks.every(Boolean)) { ok.forEach(function (k, j) { picks[k] = ac.picks[j]; }); return finish(picks, why); }
                var inputs = pickCoins(pool, cum);
                if (!inputs) {
                    ok.forEach(function (k) { why[k] = 'your ' + label + ' is spread over more than ' + MAX_PIN_COINS + ' coins; merge them in your wallet and try again'; });
                    return finish(picks, why);
                }
                cand = ok; refused = why.slice();
                doSplit(inputs, ok, why, picks);
            });
        }
        function doSplit(inputs, cand, why, picks) {
            var at = _now();
            inputs.ids.forEach(function (id) { pinned[id] = at; held.push({ id: id, at: at }); });
            progress('splitting your ' + label + ' into one coin per part');
            H.sendPinned({ coinids: inputs.ids, total: inputs.sum, tokenId: tok, change: change,
                outputs: cand.map(function (k) { return { amount: needs[k], address: change }; }) }, function (err, txpowid) {
                var msg = err ? String(err.message) : '';
                if (err && (err.nothingBuilt || (err.step && msg.indexOf('POSTED:') !== 0))) {
                    inputs.ids.forEach(function (id) { if (pinned[id] === at) delete pinned[id]; });   // nothing went out
                    cand.forEach(function (k) { why[k] = 'your ' + label + ' could not be split into one coin per part (' + msg + '), so nothing was locked'; });
                    return finish(picks, why);
                }
                // posted (or MAY have been): its coins arrive once it is mined
                split = { txpowid: /^0x[0-9a-fA-F]{64}$/.test(String(txpowid || '')) ? txpowid : null, at: _now() };
                if (!split.txpowid) { since = split.at; budget = SPLIT_MINE_MS + SPLIT_SPEND_MS; return again('the split was posted (' + (msg || 'no txpow id') + '); waiting for its coins'); }
                mined();
            });
        }
        function mined() {
            H.confirmationDepth(split.txpowid, function (e, d) {
                if (!e && d >= 0) { split.minedAt = _now(); since = split.minedAt; budget = SPLIT_SPEND_MS; return read(); }   // the budget starts at MINED
                if (_now() - split.at >= SPLIT_MINE_MS) return finish(needs.map(function () { return null; }),
                    nulls('the split transaction ' + split.txpowid + ' was not mined within ' + (SPLIT_MINE_MS / 60000) + ' minutes, so nothing was locked (its coins stay in your wallet)'));
                progress('waiting for the split ' + split.txpowid + ' to be mined');
                _later(mined, SENDABLE_POLL_MS);
            });
        }
        read();
    }

    /** cb(k, why): how many parts (best price first) the ETH balance covers — every part's start gas plus a withdraw for
     *  every swap still open — read ONCE before any part locks (0.1.89; before, each part read the whole balance for
     *  itself, so all locked and the later withdraws failed). why = what the parts past k are told. Anything unreadable
     *  never blocks (k = n), as gasForStart: the per-part check stays the safety net. */
    function sweepGas(takerLocksOnEthereum, n, cb) {
        guarded(function (k) { C.rpc.getBalance(C.ethAddr, k); }, function (e, bal) {
            if (e || bal == null) return cb(n, null);
            guarded(function (k) { C.rpc.gasPrice(k); }, function (e2, gp) {
                if (e2) return cb(n, null);
                guarded(function (k) { C.rpc.baseFeePerGasOrZero(k); }, function (e3, bf) {
                    var price;
                    try { price = AX.ethtx.priced(gp, e3 ? 0n : bf); } catch (x) { return cb(n, null); }
                    if (!(price <= AX.ethtx.MAX_GAS_PRICE_WEI)) return cb(n, null);
                    DB.activeHashes(function (e4, open) {
                        if (e4 || !Array.isArray(open)) return cb(n, null);
                        var G = AX.ethhtlc.NET.gas, m = open.length;
                        var once = BigInt(takerLocksOnEthereum ? G.approve : 0), each = BigInt(takerLocksOnEthereum ? G.newContract : G.withdraw);
                        var need = function (k) { return price * (once + each * BigInt(k) + BigInt(G.withdraw) * BigInt(m)); };
                        var k = n;
                        while (k > 0 && bal < need(k)) k--;
                        if (k === n) return cb(n, null);
                        cb(k, NOT_STARTED + 'Ethereum gas: your ETH covers ' + k + ' of the ' + n + ' parts with the withdraws of your ' + m
                            + ' open swap' + (m === 1 ? '' : 's') + '; all ' + n + ' need about ' + D.formatUnits(need(n) - bal, 18)
                            + ' more ETH. Send ETH on Ethereum to ' + C.ethAddr);
                    });
                });
            });
        });
    }

    /**
     * SELL sweep. Each part is its own Minima transaction (one transaction's state is shared by all its outputs, so it
     * cannot carry several HTLCs), and two node-picked sends in parallel could choose the same coin (native M3). So:
     * one gas check for every part (sweepGas: parts past what the ETH covers are refused now); ONE fresh `getaddress`
     * read for the change (never the persisted swap identity; no address = no part sent); fundParts gives every part a
     * disjoint set of whole coins, splitting once when it must; then every funded part locks AT ONCE with exactly its
     * coins (startSell pin → htlc.lockFromCoins). Every per-part check (the maker's level, $1, gas, never-locked) runs
     * inside startLeg/startSell for that part alone, just before it locks. say(text) names every part each time.
     * Pins are module-wide: a second sweep never pins a coin this one holds. Coins of a part that went out (or may
     * have) and the split's inputs are released when THIS sweep finishes; a part that sent nothing frees its coins at
     * once. A part whose lock MAY have gone out says so, and that its card stays open; it never reads "did not lock".
     */
    function sweepSell(legs, hooksFor, say, ended) {
        var tok = TR.active().tokenId, label = TR.active().coinLabel, n = legs.length, held = [], finished = false;
        var parts = legs.map(function (leg, i) { return { i: i, leg: leg, need: H.maybeGrain(leg.minima, tok), st: 'pending', note: '' }; });
        function line(p) {
            var tag = 'part ' + (p.i + 1) + '/' + n + ' (' + p.need + ' ' + label + '): ';
            if (p.st === 'locked') return tag + 'locked';
            if (p.st === 'locking') return tag + 'locking…';
            if (p.st === 'preparing') return tag + 'getting its own coin ready — ' + p.note;
            if (p.st === 'unknown') return tag + 'MAY have locked (' + p.note + ') — its swap card stays open until the lock is found or refunded';
            if (p.st === 'failed') return tag + 'did not lock — ' + p.note;
            if (p.st === 'notsent') return tag + 'NOT sent — ' + p.note;
            return tag + 'queued';
        }
        function report() {
            var open = parts.some(function (p) { return p.st === 'pending' || p.st === 'preparing' || p.st === 'locking'; });
            if (!open) {
                if (finished) return;
                finished = true;
                held.forEach(function (h) { if (pinned[h.id] === h.at) delete pinned[h.id]; });
            }
            say((open ? 'Sweep in progress — ' : 'Sweep finished — ') + parts.map(line).join(' · '));
            if (!open && ended) ended(results(parts));
        }
        function lockPart(p, pick, change) {
            p.st = 'locking';
            // 0.1.82: a pin is released only by the part that took it (its timestamp). A hung part's late callback, after
            // its pin expired and another part re-pinned the coin, must not free the new holder's pin.
            var at = _now();
            pick.ids.forEach(function (id) { pinned[id] = at; });
            pick.change = change;
            var hooks = hooksFor(p.leg) || {};
            hooks.coins = pick;
            hooks.onNote = null;   // R8: the sweep's own line is the status; a single-swap message would hide the other parts
            AX.engine.startLeg(p.leg.maker, 'USDT', true, p.leg.minima, p.leg.usdt, hooks, function (err, hash) {
                if (pick.sent) held = held.concat(pick.ids.map(function (id) { return { id: id, at: at }; }));   // went out (or may have): held until this sweep finishes
                else pick.ids.forEach(function (id) { if (pinned[id] === at) delete pinned[id]; });   // nothing went out: free them now
                p.hash = err ? err.hash || '' : hash || '';
                if (err) { p.st = pick.sent ? 'unknown' : 'failed'; p.note = err.message; } else p.st = 'locked';
                report();
            });
        }
        if (!n) return;
        report();   // 0.1.81: a status line before the first read, so a read that never answers still leaves one
        sweepGas(false, n, function (k, gasWhy) {
            parts.slice(k).forEach(function (p) { p.st = 'notsent'; p.note = gasWhy; });
            var go = parts.slice(0, k);
            if (!go.length) return report();
            nodeAddress(function (mx, why) {
                if (!mx) {
                    go.forEach(function (p) { p.st = 'notsent'; p.note = 'the wallet\'s own address for the change could not be read (' + why + '), so nothing was locked'; });
                    return report();
                }
                go.forEach(function (p) { p.st = 'preparing'; p.note = 'reading your coins'; });
                fundParts(tok, label, go.map(function (p) { return p.need; }), mx, held, function (text, refusedNow) {
                    go.forEach(function (p, j) {
                        if (refusedNow && refusedNow[j]) { p.st = 'notsent'; p.note = refusedNow[j]; }
                        else if (p.st === 'preparing') p.note = text;
                    });
                    report();
                }, function (picks, whys) {
                    // every part that is funded locks now, in best-price order, in parallel
                    // R1: a part already reported NOT sent stays that way, whatever fundParts answers now
                    go.forEach(function (p, j) { if (!picks[j] && p.st !== 'notsent') { p.st = 'notsent'; p.note = whys[j]; } });
                    go.forEach(function (p, j) { if (picks[j] && p.st !== 'notsent') lockPart(p, picks[j], mx); });
                    report();
                });
            });
        });
    }

    /**
     * BUY sweep (0.1.89: in parallel, as the sells). Each part tells its maker FIRST from its own pinned MINIMA notice coin
     * and locks USDT only once that notice was accepted (startBuy). Before any part starts: one gas check for every part
     * (sweepGas), the USDT allowance for the whole sweep (an approval in flight is waited for, bounded: parts started
     * meanwhile would each be refused "approving"), a speck of MINIMA at all (minimaForNotice: confirming / faucet),
     * ONE fresh `getaddress` for the notice coins' change, then fundParts gives every part its own NOTICE_COIN coin
     * (splitting once when the wallet holds fewer coins than parts). Then every part starts at once; the Ethereum locks
     * are serialised by nonce in AX.ethtx (signing and broadcast only, never a receipt wait), the notices by the signing
     * gate. A part that cannot be told locks nothing, so the 0.1.80 "untold stops the rest" exception is gone: no part
     * ever stops another. say(text) names every part each time.
     */
    /** 0.1.93 (fourth review F4/F6): a finished sweep's parts, for a host that acts on each one (Dexicon's forwards):
     *  { i, outcome: 'locked' | 'unknown' (MAY have locked) | 'notsent', hash ('' when no swap was started), note }.
     *  Matched by hash, never by time: another page's sweep can run at the same moment. */
    function results(parts) {
        return parts.map(function (p) {
            return { i: p.i, outcome: p.st === 'locked' ? 'locked' : p.st === 'unknown' ? 'unknown' : 'notsent', hash: p.hash || '', note: p.st === 'locked' ? '' : p.note || '' };
        });
    }
    var NOTICE_COIN = '0.00001';   // MINIMA: each buy part's own notice coin (the notice costs AX.take.AMOUNT; the rest is change)
    function sweepBuy(legs, hooksFor, say, ended) {
        var n = legs.length, held = [], finished = false;
        var parts = legs.map(function (leg, i) { return { i: i, leg: leg, st: 'queued', note: '' }; });
        function line(p) {
            var tag = 'part ' + (p.i + 1) + '/' + n + ' (' + p.leg.usdt + ' USDT): ';
            return tag + ({ queued: 'queued', preparing: 'getting ready — ' + p.note, starting: 'telling the maker, then locking…',
                locked: 'locked, maker notified', notstarted: 'not started: ' + p.note,
                unknown: 'MAY have locked (' + p.note + ') — its swap card stays open until the lock is found or refunded' })[p.st];
        }
        function report() {
            var open = parts.some(function (p) { return p.st === 'queued' || p.st === 'preparing' || p.st === 'starting'; });
            if (!open) {
                if (finished) return;
                finished = true;
                held.forEach(function (h) { if (pinned[h.id] === h.at) delete pinned[h.id]; });
            }
            say((open ? 'Buy sweep in progress — ' : 'Buy sweep finished — ') + parts.map(line).join(' · '));
            if (!open && ended) ended(results(parts));
        }
        function refuse(list, why) { list.forEach(function (p) { p.st = 'notstarted'; p.note = why; }); report(); }
        function startPart(p, pick, change) {
            p.st = 'starting';
            var at = _now();
            pick.ids.forEach(function (id) { pinned[id] = at; });
            pick.change = change;
            var hooks = hooksFor(p.leg) || {};
            hooks.noticeCoin = pick;
            hooks.onNote = null;   // R8: the sweep's own line is the status; "✓ Buy started" would hide the other parts
            AX.engine.startLeg(p.leg.maker, 'USDT', false, p.leg.minima, p.leg.usdt, hooks, function (err, hash) {
                if (pick.sent) held = held.concat(pick.ids.map(function (id) { return { id: id, at: at }; }));   // its notice went out (or may have)
                else pick.ids.forEach(function (id) { if (pinned[id] === at) delete pinned[id]; });
                p.hash = err ? err.hash || '' : hash || '';
                if (!err) p.st = 'locked';
                else { p.st = err.lockMaybeSent ? 'unknown' : 'notstarted'; p.note = err.message; }
                report();
            });
        }
        /** The USDT allowance for the whole sweep, once; an approval in flight is waited for at most SENDABLE_WAIT_MS. */
        function allowance(go, next) {
            var total = 0n, until = _now() + SENDABLE_WAIT_MS, token = usdt();
            try { go.forEach(function (p) { total += D.parseUnits(p.leg.usdt, token.decimals); }); } catch (e) { return refuse(go, NOT_STARTED + 'A part\'s USDT amount is not valid.'); }
            (function check() {
                ensureAllowance(ops(), token.address, total, function (e, ok) {
                    if (e) return refuse(go, NOT_STARTED + 'Your USDT allowance could not be read (' + e.message + ').');
                    if (ok) return next();
                    if (_now() >= until) return refuse(go, NOT_STARTED + 'The USDT spend approval did not confirm within ' + (SENDABLE_WAIT_MS / 60000) + ' minutes; start the sweep again.');
                    go.forEach(function (p) { p.st = 'preparing'; p.note = 'approving the USDT spend for the whole sweep'; });
                    report();
                    _later(check, SENDABLE_POLL_MS);
                });
            })();
        }
        if (!n) return;
        report();
        sweepGas(true, n, function (k, gasWhy) {
            parts.slice(k).forEach(function (p) { p.st = 'notstarted'; p.note = gasWhy; });
            var go = parts.slice(0, k);
            if (!go.length) return report();
            allowance(go, function () {
                minimaForNotice(function (noMinima) {
                    if (noMinima) return refuse(go, noMinima);
                    nodeAddress(function (mx, why) {
                        if (!mx) return refuse(go, NOT_STARTED + 'The wallet\'s own address for the change of the notice coins could not be read (' + why + ').');
                        go.forEach(function (p) { p.st = 'preparing'; p.note = 'reading your MINIMA coins'; });
                        report();
                        fundParts('0x00', 'MINIMA', go.map(function () { return NOTICE_COIN; }), mx, held, function (text, refusedNow) {
                            go.forEach(function (p, j) {
                                if (refusedNow && refusedNow[j]) { p.st = 'notstarted'; p.note = NOT_STARTED + 'No MINIMA coin of its own for the maker notice: ' + refusedNow[j]; }
                                else if (p.st === 'preparing') p.note = 'a MINIMA coin of its own for the maker notice: ' + text;
                            });
                            report();
                        }, function (picks, whys) {
                            go.forEach(function (p, j) { if (!picks[j] && p.st !== 'notstarted') { p.st = 'notstarted'; p.note = NOT_STARTED + 'No MINIMA coin of its own for the maker notice: ' + whys[j]; } });
                            go.forEach(function (p, j) { if (picks[j] && p.st !== 'notstarted') startPart(p, picks[j], mx); });   // R1
                            report();
                        });
                    });
                });
            });
        });
    }

    /** Instigator: execute an AGREED OTC deal — lock leg 1 (otc=TRUE) in the direction the deal side implies.
     *  side SELL (LP sells mxUSDT → I BUY): lock USDT. side BUY (LP buys mxUSDT → I SELL): lock mxUSDT. cb(err, hash). */
    function executeOtc(deal, cb) {
        var lp = { mpk: deal.peerMinimaPk, eth: deal.peerEthAddr, cid: deal.peerCommsId };
        var usdt = D.mulFloor(deal.amount, deal.price, 6);   // USDT = amount × price, floored to the 6dp grain
        if (deal.side === 'SELL') startBuy(lp, 'USDT', usdt, deal.amount, true, cb);
        else startSell(lp, deal.amount, 'USDT', usdt, true, cb);
    }

    AX.engine = {
        configure: configure, ready: ready,
        startSell: startSell, startBuy: startBuy, startLeg: startLeg, executeOtc: executeOtc,
        confirmMyLock: confirmMyLock, ensureAllowance: ensureAllowance, noteTakeSent: noteTakeSent,
        sweepSell: sweepSell, sweepBuy: sweepBuy, fundParts: fundParts, sweepGas: sweepGas, assignCoins: assignCoins, pickCoins: pickCoins, sendableOf: sendableOf, sellFundsRefusal: sellFundsRefusal,
        SENDABLE_POLL_MS: SENDABLE_POLL_MS, SENDABLE_WAIT_MS: SENDABLE_WAIT_MS, SPLIT_MINE_MS: SPLIT_MINE_MS, SPLIT_SPEND_MS: SPLIT_SPEND_MS,
        NOTICE_COIN: NOTICE_COIN, NOTICE_TO_LOCK_MAX_MS: NOTICE_TO_LOCK_MAX_MS,
        _setLater: function (fn) { _later = fn || function (f, ms) { g.setTimeout(f, ms); }; },
        startGasLimit: startGasLimit, startGasShortfall: startGasShortfall, takeMinRefusal: takeMinRefusal,
        noticeFunds: noticeFunds, noticeWaitMessage: noticeWaitMessage, noticeFaucetMessage: noticeFaucetMessage,
        faucetError: faucetError, FAUCET_API: FAUCET_API, FAUCET_AGAIN_MS: FAUCET_AGAIN_MS,
        _resetFaucet: function () { faucetAskedAt = 0; faucetAskedFor = null; }, _resetPinned: function () { pinned = {}; },
        _setNow: function (fn) { _now = fn; EO._setNow(fn); }, _resetApprovals: function () { EO._resetApprovals(); },
        MAX_UINT: MAX_UINT, HTLC_SCAN_DEPTH: HTLC_SCAN_DEPTH
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
