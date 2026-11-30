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
                        if (eLock && !refusal) return cb(eLock);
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
    function startBuy(maker, symbol, sellTokenAmount, buyMinima, otc, cb) {
        if (!ready()) return cb(new Error('Not ready'));
        var halt = haltRefusal();
        if (halt) return cb(new Error(halt));
        var small = takeMinRefusal(sellTokenAmount);
        if (small) return cb(new Error(small));
        var token = usdt();
        var reqMinima = D.grain6(buyMinima);                   // M1: quantize the request to the 6dp fillable grain
        var sellRaw = D.parseUnits(sellTokenAmount, token.decimals);   // USDT at 6dp
        var reqRaw = D.parseUnits(reqMinima, 18);              // requestAmount carried at 18dp (interop constant)
        var actLabel = TR.active().coinLabel;
        var o = ops();
        gasForStart(true, function (noGas) {
        if (noGas) return cb(new Error(noGas));
        minimaForNotice(function (noMinima) {
        if (noMinima) return cb(new Error(noMinima));
        ensureAllowance(o, token.address, sellRaw, function (eAllow, ok) {
            if (eAllow) return cb(eAllow);
            if (!ok) return cb(new Error(APPROVING));
            H.generateSecret(function (e, sec) {
                if (e) return cb(e);
                ethChainNow(function (now) {
                    var timelock = now + Number(H.TIMELOCK_SECS);
                    var swap = baseSwap(sec.hash, 'INITIATOR', 'ERC20_TO_MINIMA', symbol, sellTokenAmount, actLabel, reqMinima, maker.mpk, timelock, false, EO.contractId(sec.hash));
                    recordStart(sec.hash, sec.secret, reqMinima, 'minima', swap, function (eRec) {
                        if (eRec) return cb(eRec);
                        notifyChanged();
                        o.newContract(C.myMinimaPk, maker.eth, sec.hash, BigInt(timelock), token.address, sellRaw, reqRaw, !!otc, function (eNc, txhash) {
                            if (eNc) return cb(eNc);
                            DB.logEvent(sec.hash, DB.EV_STARTED, 'ETH:' + token.address, sellTokenAmount, txhash, function () { cb(null, sec.hash); });
                        });
                    });
                });
            });
        });
        });
        });
    }

    /** Non-blocking allowance gate (approveIfReady semantics) — the SINGLE shared copy lives in AX.ethops so the
     *  taker engine and the maker responder can't each fire a duplicate MAX approve from independent pending maps. */
    function ensureAllowance(o, token, needed, cb) { EO.ensureAllowance(o, token, needed, cb); }

    /**
     * startLeg — the single fund-safety chokepoint for BOTH the single-swap path and every sweep leg (mirrors
     * native MainActivity.startLeg). Re-checks the maker is still live right before locking (a maker that switched
     * currency / withdrew publishes a no-liquidity tombstone → makerLive false; locking against it would strand the
     * leg to the ~2h refund; since 0.1.76 so does a maker whose order aged out: it stopped re-publishing), then
     * dispatches by direction. For BUYs it seals our hashlock to the maker after the USDT locks.
     * hooks = { makerLive(cb(live)), me:identity, myPublicId, onWithdrawn(), onNote(tag) }. makerLive answers from a
     * book scanned NOW (the page's book can be minutes old, and a sweep part can start minutes after its review).
     * cb(err, hash).
     */
    function startLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        hooks = hooks || {};
        if (!hooks.makerLive) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
        hooks.makerLive(function (live) {
            if (live) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
            if (hooks.onWithdrawn) hooks.onWithdrawn();
            cb(new Error('that market was just withdrawn — refreshing the book, try again in a moment'));
        });
    }
    function placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        if (sellMinima) {
            startSell(maker, minima, symbol, usdtAmt, false, cb, hooks.coins);
        } else {
            startBuy(maker, symbol, usdtAmt, minima, false, function (e, hash) {
                if (e) return cb(e);
                cb(null, hash);                               // leg placed — report before the (async) handshake
                if (!hooks.me || !maker.cid) { if (hooks.onNote) hooks.onNote('buy-started-no-contact'); return; }
                var myPub = hooks.myPublicId || hooks.me.publicId();   // keep the sealed "from" consistent with the sender
                // Record WHO was told first: a maker notice is accepted only from this comms id (settle.onMakerNotice).
                noteTakeSent(hash, maker.cid, function () {
                    AX.take.send(hooks.me, maker.cid, myPub, hash, function (te) {
                        if (hooks.onNote) hooks.onNote(te ? ('buy-notify-failed:' + te.message) : 'buy-notified');
                    });
                });
            });
        }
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

    /**
     * SELL sweep. Each part is its own Minima transaction (one transaction's state is shared by all its outputs, so it
     * cannot carry several HTLCs), and two node-picked sends in parallel could choose the same coin (native M3). So the
     * funding is planned up front from the wallet's spendable coins (htlc.mySpendableCoins: 3 deep, not spent in the
     * mempool), assignCoins gives every part it can a disjoint set of whole coins, and every funded part is locked AT ONCE
     * with exactly those coins (startSell pin → htlc.lockFromCoins). A part that cannot be funded WAITS — re-planned every
     * SENDABLE_POLL_MS from the coins then spendable (the change of a locked part becomes spendable 3 blocks after it) — for
     * at most SENDABLE_WAIT_MS, and only while some part of this sweep has locked or is locking (otherwise nothing it could
     * wait for is coming); then it is reported NOT sent with have/need. Coins of a part that may have gone out stay
     * reserved; a part that sent nothing releases its coins at once. Every per-part check (stale maker, $1, gas,
     * never-locked) runs inside startLeg/startSell for that part alone. say(text) names every part each time.
     * 0.1.80 (review of 0.1.79):
     *  • the change of every part goes to ONE fresh `getaddress` read at the start of the sweep (nodeAddress), never to
     *    the persisted swap identity; a sweep that cannot read it sends no part.
     *  • the reservation is module-wide (pinned): a second sweep started meanwhile never pins a coin this one holds.
     *    Coins of a part that went out (or may have) are released when THIS sweep finishes: by then the coins read
     *    (checkmempool:true) no longer lists a coin a posted lock spent, so only a coin nothing spent becomes usable again.
     *  • whenever a part locks or may have gone out, every part still waiting gets a fresh SENDABLE_WAIT_MS: each hop of
     *    change needs 3 blocks plus mining, so a third part on one coin could never lock inside one 5-minute budget.
     *    Bounded: a part locks once, so the budget restarts at most once per part that locks.
     *  • a part whose lock MAY have gone out says so, and that its card stays open; it never reads "did not lock".
     */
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
    function sweepSell(legs, hooksFor, say) {
        var tok = TR.active().tokenId, label = TR.active().coinLabel, n = legs.length, held = [], change = null, polling = false, finished = false;
        var parts = legs.map(function (leg, i) { return { i: i, leg: leg, need: H.maybeGrain(leg.minima, tok), st: 'pending', note: '', waited: false, since: 0 }; });
        function line(p) {
            var tag = 'part ' + (p.i + 1) + '/' + n + ' (' + p.need + ' ' + label + '): ';
            if (p.st === 'locked') return tag + 'locked' + (p.waited ? ' after waiting for change' : '');
            if (p.st === 'locking') return tag + 'locking…';
            if (p.st === 'waiting') return tag + 'waiting for change — ' + p.note;
            if (p.st === 'unknown') return tag + 'MAY have locked (' + p.note + ') — its swap card stays open until the lock is found or refunded';
            if (p.st === 'failed') return tag + 'did not lock — ' + p.note;
            if (p.st === 'notsent') return tag + 'NOT sent — ' + p.note;
            return tag + 'queued';
        }
        function report() {
            var open = parts.some(function (p) { return p.st === 'pending' || p.st === 'waiting' || p.st === 'locking'; });
            if (!open) {
                if (finished) return;
                finished = true;
                held.forEach(function (h) { if (pinned[h.id] === h.at) delete pinned[h.id]; });
            }
            say((open ? 'Sweep in progress — ' : 'Sweep finished — ') + parts.map(line).join(' · '));
        }
        function haveNeed(have, p) { return 'have ' + (have == null ? 'an unreadable balance' : have + ' ' + label) + ', need ' + p.need + ' ' + label; }
        function lockPart(p, pick) {
            p.st = 'locking';
            // 0.1.82: a pin is released only by the part that took it (its timestamp). A hung part's late callback, after
            // its pin expired and another part re-pinned the coin, must not free the new holder's pin.
            var at = _now();
            pick.ids.forEach(function (id) { pinned[id] = at; });
            pick.change = change;
            var hooks = hooksFor(p.leg) || {};
            hooks.coins = pick;
            AX.engine.startLeg(p.leg.maker, 'USDT', true, p.leg.minima, p.leg.usdt, hooks, function (err) {
                p.sent = !!pick.sent;
                if (p.sent) {
                    held = held.concat(pick.ids.map(function (id) { return { id: id, at: at }; }));   // went out (or may have): held until this sweep finishes
                    parts.forEach(function (q) { if (q.st === 'waiting') q.since = _now(); });   // its change may come: a fresh budget
                } else pick.ids.forEach(function (id) { if (pinned[id] === at) delete pinned[id]; });   // nothing went out: free them now
                if (err) { p.st = p.sent ? 'unknown' : 'failed'; p.note = err.message; } else p.st = 'locked';
                report();
            });
        }
        function plan() {
            var todo = parts.filter(function (p) { return p.st === 'pending' || p.st === 'waiting'; });
            if (!todo.length) return;
            H.mySpendableCoins(tok, function (err, coins) {
                var a = err || !Array.isArray(coins) ? null : assignCoins(coins, todo.map(function (p) { return p.need; }), livePins());
                var unfunded = [];
                // every part that can be funded is locked now, in best-price order, in parallel
                todo.forEach(function (p, k) {
                    var pick = a && a.picks[k];
                    if (!pick) return unfunded.push({ p: p, have: a ? a.left[k] : null });
                    if (p.st === 'waiting') p.waited = true;
                    lockPart(p, pick);
                });
                // the rest wait only while something of this sweep is locked or locking (its change may come)
                var something = parts.some(function (p) { return p.st === 'locked' || p.st === 'locking' || p.st === 'unknown'; });
                unfunded.forEach(function (u) {
                    var p = u.p, why = a ? haveNeed(u.have, p) : 'your coins could not be read (' + (err ? err.message : 'no answer') + ')';
                    if (p.st === 'pending') p.since = _now();
                    // readable and short with nothing of this sweep in flight: nothing it could wait for is coming.
                    // An unreadable wallet is waited out (bounded) instead: one failed read proves nothing.
                    if (a && !something) { p.st = 'notsent'; p.note = 'your wallet cannot fund it: ' + why; return; }
                    if (_now() - p.since >= SENDABLE_WAIT_MS) {
                        p.st = 'notsent';
                        p.note = (a ? 'the change from the other parts had not become spendable within ' : 'your coins could not be read for ')
                            + (SENDABLE_WAIT_MS / 60000) + ' minutes: ' + why;
                        return;
                    }
                    p.st = 'waiting'; p.note = why;
                });
                report();
                if (!polling && parts.some(function (p) { return p.st === 'waiting'; })) { polling = true; _later(function () { polling = false; plan(); }, SENDABLE_POLL_MS); }
            });
        }
        if (!n) return;
        report();   // 0.1.81: a status line before the address read, so a read that never answers still leaves one
        nodeAddress(function (mx, why) {
            if (mx) { change = mx; return plan(); }
            parts.forEach(function (p) { p.st = 'notsent'; p.note = 'the wallet\'s own address for the change could not be read (' + why + '), so nothing was locked'; });
            report();
        });
    }

    /**
     * BUY sweep — best price first and STILL ONE AT A TIME (0.1.74's order kept on purpose). Each part's maker notice is a
     * node-picked `send` of MINIMA (take.send) issued only after its USDT is locked, and gasForStart reads the whole ETH
     * balance for each part: started together, two notices can pick the same MINIMA coin (the second is refused after its
     * USDT is locked: the 0.1.73 bug) and every part passes the gas check against the same balance. Pinning notice coins
     * and budgeting gas across parts would rebuild the notice and start paths, so they stay sequential (the Ethereum locks
     * themselves are already safely serialised by nonce in AX.ethtx). What changed: parts are INDEPENDENT — a part that
     * is refused or fails is recorded with its own words and the next part goes on; a part refused only because its
     * notice MINIMA is still confirming, or its USDT approval is still pending (nothing locked either way), waits and is
     * retried every SENDABLE_POLL_MS for at most SENDABLE_WAIT_MS. say(text) names every part each time.
     * ONE DELIBERATE EXCEPTION to "one part never stops the others" (0.1.80, fund protection): a part that LOCKED but
     * whose maker could not be told (untold) stops the sweep. The reason a notice fails is almost always common to every
     * part (a locked node wallet, a `send` the node refuses, a maker with no contact id), and the per-part MINIMA gate
     * only reads a balance, so each remaining part would lock USDT no maker hears about and sit for the 2-hour refund —
     * the harm 0.1.73/0.1.74 removed. The remaining parts are reported "not started" with the reason, nothing locked.
     * A part merely REFUSED before locking anything (gas, MINIMA confirming, $1, stale maker) still never stops the rest.
     */
    function sweepBuy(legs, hooksFor, say) {
        var n = legs.length;
        var parts = legs.map(function (leg, i) { return { i: i, leg: leg, st: 'queued', note: '' }; });
        function line(p) {
            var tag = 'part ' + (p.i + 1) + '/' + n + ' (' + p.leg.usdt + ' USDT): ';
            return tag + ({ queued: 'queued', starting: 'starting…', waiting: 'waiting — ' + p.note, locked: 'locked, maker notified',
                untold: 'locked, but its maker could not be told (' + p.note + ') — it refunds by itself after its timelock',
                notstarted: 'not started: ' + p.note,
                failed: 'did not lock — ' + p.note })[p.st];
        }
        function report(done) { say((done ? 'Buy sweep finished — ' : 'Buy sweep in progress — ') + parts.map(line).join(' · ')); }
        (function next(i) {
            if (i >= n) return report(true);
            var p = parts[i], until = 0;
            (function attempt() {
                var moved = false, hooks = hooksFor(p.leg) || {};
                p.st = 'starting'; report(false);
                hooks.onNote = function (tag) {
                    if (moved) return; moved = true;
                    if (tag === 'buy-notified') { p.st = 'locked'; return next(i + 1); }
                    p.st = 'untold';
                    p.note = tag && tag.indexOf('buy-notify-failed:') === 0 ? tag.substring(18)
                        : tag === 'buy-started-no-contact' ? 'no contact id for that maker' : 'no reason given';
                    for (var j = i + 1; j < n; j++) {
                        parts[j].st = 'notstarted';
                        parts[j].note = 'the maker of part ' + (i + 1) + ' could not be told (' + p.note + '), so no further USDT was locked';
                    }
                    report(true);
                };
                AX.engine.startLeg(p.leg.maker, 'USDT', false, p.leg.minima, p.leg.usdt, hooks, function (err) {
                    if (!err || moved) return;
                    var retry = err.message === noticeWaitMessage() || err.message === APPROVING;
                    if (retry && !until) until = _now() + SENDABLE_WAIT_MS;
                    if (retry && _now() < until) { p.st = 'waiting'; p.note = err.message; report(false); return _later(attempt, SENDABLE_POLL_MS); }
                    moved = true; p.st = 'failed'; p.note = err.message; next(i + 1);
                });
            })();
        })(0);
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
        sweepSell: sweepSell, sweepBuy: sweepBuy, assignCoins: assignCoins, pickCoins: pickCoins, sendableOf: sendableOf, sellFundsRefusal: sellFundsRefusal,
        SENDABLE_POLL_MS: SENDABLE_POLL_MS, SENDABLE_WAIT_MS: SENDABLE_WAIT_MS,
        _setLater: function (fn) { _later = fn || function (f, ms) { g.setTimeout(f, ms); }; },
        startGasLimit: startGasLimit, startGasShortfall: startGasShortfall, takeMinRefusal: takeMinRefusal,
        noticeFunds: noticeFunds, noticeWaitMessage: noticeWaitMessage, noticeFaucetMessage: noticeFaucetMessage,
        faucetError: faucetError, FAUCET_API: FAUCET_API, FAUCET_AGAIN_MS: FAUCET_AGAIN_MS,
        _resetFaucet: function () { faucetAskedAt = 0; faucetAskedFor = null; }, _resetPinned: function () { pinned = {}; },
        _setNow: function (fn) { _now = fn; EO._setNow(fn); }, _resetApprovals: function () { EO._resetApprovals(); },
        MAX_UINT: MAX_UINT, HTLC_SCAN_DEPTH: HTLC_SCAN_DEPTH
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
