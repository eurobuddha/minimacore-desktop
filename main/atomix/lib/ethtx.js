/**
 * ethtx — signs + broadcasts a legacy (EIP-155) Ethereum tx via ethrpc, a faithful port of native EthTx.java.
 *
 * Per-address nonce serializer (F1): a market sweep fires several ETH locks back-to-back and the poll loop can
 * issue a claim/withdraw concurrently; the RPC "pending" count lags a just-broadcast tx, so two sends would read
 * the SAME nonce and one is silently dropped. Native holds a per-address lock across read→sign→broadcast→commit;
 * here — callbacks, no threads — we get the same atomicity with a per-address JOB QUEUE (one send in flight per
 * address). We hand out strictly-increasing nonces and SELF-HEAL a dropped own-tx by falling back to "pending"
 * once it has sat stuck-behind us for STALE_MS. A false heal is fund-safe: it's an RBF of an in-flight nonce — if
 * the original is fine it wins and the heal-send is rejected ("nonce too low"), so send() errors and nothing is
 * committed. F5: floor the gasPrice at base fee +12.5% + a 0.2 gwei tip so a stale value can't sit below a risen base fee and hang (0.1.40: was 2× base — over-reserved ~4× and starved new wallets).
 * Cross-instance (UI vs service) handoff still relies on a fresh "pending" at cold start.
 * Requires AX.ethrpc, AX.eth (signLegacyTx), AX.flow. Attaches to AX.ethtx.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};

    var FALLBACK_GAS_PRICE = 1000000000n;   // 1 gwei (only used when eth_gasPrice returns ≤0)
    var PRIORITY_TIP_WEI = 200000000n;      // 0.2 gwei tip on the base-fee floor
    var STALE_MS = 120000;
    // Hard fee ceiling, checked AFTER the headroom and the base-fee floor, BEFORE signing: eth_gasPrice and the base fee
    // come from an RPC endpoint, and an absurd quote (hostile or broken) would otherwise be signed as is: gasLimit x
    // gasPrice can be the whole ETH balance. 8000 gwei sits just above the highest price the desktop host itself can
    // produce (its ETH_MAX_GAS_PRICE anchor cap of 5000 gwei x High tier 170% / 1.2 x 9/8 = 7968.749999999 gwei) and
    // ~5x the native app's 1500 gwei cap, so no real fee spike blocks a claim or refund near its deadline; above it the
    // send is refused with ETH_FEE_REFUSED (nothing signed, nonce untouched) and the caller's retry/notice path shows it.
    var MAX_GAS_PRICE_WEI = 8000000000000n;   // 8000 gwei

    // address → { st:{next,syncAtMs,unk,tried}, q:[jobs], busy:bool }. next=-1 means cold (read "pending"). unk (0.1.84)
    // = { nonce, raw, at, to, data, value } — the newest attempt whose broadcast outcome is UNKNOWN, its signed bytes kept
    // to re-broadcast. tried (0.1.85) = every unknown-outcome attempt of the last STALE_MS: { hash, to, data, value, at }.
    var ADDR = {};
    var _now = function () { return Date.now(); };   // seam for tests

    // Cross-instance broadcast lock (wired at boot via useLock). Unwired → no lock (per-instance queue + F1 only).
    var _acquire = null, _release = null;
    function useLock(acquireFn, releaseFn) { _acquire = acquireFn; _release = releaseFn; }
    function acquire(cb) { if (_acquire) _acquire(cb); else cb(true); }
    function release(cb) { if (_release) _release(cb); else cb(); }
    // 0.1.95 (sixth review, limit a): an attempt's nonce and signed bytes are written to the store BEFORE its broadcast
    // (ax_kv ethtx_unk_<chainId>_<address>_<nonce>) and reloaded when an address is first used, so after a restart an
    // attempt whose outcome is unknown is still st.unk: its bytes go out again first and nothing else is signed at its
    // nonce. The row goes when the outcome is clear (sent, or refused everywhere) or the chain settles the nonce.
    // Unwired (tests, pre-boot) → memory only, as before.
    var _store = null;
    function useStore(M) { _store = M || null; }
    function unkPrefix(chainId, address) { return 'ethtx_unk_' + chainId + '_' + String(address).toLowerCase() + '_'; }
    function keep(address, a, cb) {
        if (!_store) return cb(null);
        // 0.1.96: raw/gp are the ORIGINAL bytes for good; bump is the newest fee-bumped copy of the same call at the same nonce
        var v = JSON.stringify({ nonce: a.nonce, raw: a.raw, at: a.at, to: a.to, data: a.data, value: String(a.value), gp: String(a.gp), gasLimit: String(a.gasLimit), chainId: a.chainId,
            bump: a.bump ? { raw: a.bump.raw, gp: String(a.bump.gp) } : null, due: !!a.due });
        _store.kvSet(unkPrefix(a.chainId, address) + a.nonce, v, function (e) { cb(e || null); });
    }
    function forget(address, a) { if (_store && a) _store.kvDel(unkPrefix(a.chainId, address) + a.nonce, function () { }); }
    /** Once per address: the newest stored attempt becomes st.unk (older rows are dropped: in memory a newer unknown
     *  attempt replaces an older one the same way). cb(err) when the store could not be read: nothing is signed. */
    function loadUnk(st, job, cb) {
        if (!_store || st.loaded) return cb(null);
        var pre = unkPrefix(job.chainId, job.address);
        _store.sql("SELECT k, v FROM ax_kv WHERE k LIKE '" + pre.split("'").join("''") + "%'", function (r) {
            if (!r || !r.status) return cb(new Error('ETH_STORE: the record of earlier Ethereum attempts could not be read (' + ((r && r.error) || 'no answer') + '). Nothing was signed.'));
            var rows = r.rows || [], best = null, all = [], i, a, k;
            for (i = 0; i < rows.length; i++) {
                k = rows[i].K !== undefined ? rows[i].K : rows[i].k;
                if (String(k).indexOf(pre) !== 0) continue;
                try {
                    a = JSON.parse(rows[i].V !== undefined ? rows[i].V : rows[i].v);
                    a = { nonce: Number(a.nonce), raw: String(a.raw), at: Number(a.at), to: a.to, data: a.data, value: BigInt(a.value), gp: BigInt(a.gp), gasLimit: BigInt(a.gasLimit), chainId: a.chainId,
                        bump: a.bump && a.bump.raw ? { raw: String(a.bump.raw), gp: BigInt(a.bump.gp) } : null, due: !!a.due };
                } catch (x) { continue; }
                all.push(a); if (!best || a.nonce > best.nonce) best = a;
            }
            for (i = 0; i < all.length; i++) if (all[i] !== best) forget(job.address, all[i]);
            if (best && !st.unk) { st.unk = best; flown(st, best.nonce, (best.bump ? best.bump.gp : best.gp) * best.gasLimit + best.value); }
            st.loaded = true;
            cb(null);
        });
    }
    function busyErr() { var e = new Error('ETH_BUSY: another instance is broadcasting — retry'); e.busy = true; e.notSent = true; return e; }

    // 0.1.97 (buy-side maker gas): the ETH every open swap's withdraw or refund may still need is KEPT. A send without a
    // deadline (a counter-leg lock, a taker start, an approval, a forward, a manual send, the fee bump of one of those) is
    // refused before signing when it would leave less than that; a withdraw or refund (due) is never refused by it.
    // Counted live from the swap records at every check (so it survives a restart): withdraw/refund gas x the open swaps
    // of every source, at this send's own signing price. Sources: this context's swapdb (built in) plus any a host adds
    // with useReserve(name, fn(cb(err, n))) — DexiconPro links its second market, Dexicon its fixed share for AtomiX.
    var _owed = {};
    function useReserve(name, fn) { if (typeof fn === 'function') _owed[name] = fn; else delete _owed[name]; }
    function gasEach() { var G = AX.ethhtlc && AX.ethhtlc.NET && AX.ethhtlc.NET.gas; return BigInt(G ? Math.max(G.withdraw, G.refund) : 160000); }
    /** This context's own swaps: one withdraw or refund for every swap not COMPLETE / REFUNDED / ERROR (engine.sweepGas). */
    function owedHere(cb) {
        if (!AX.swapdb || typeof AX.swapdb.activeHashes !== 'function' || (AX.swapdb.hasStore && !AX.swapdb.hasStore())) return cb(null, 0);   // no swap store here: no swaps
        AX.swapdb.activeHashes(function (e, open) { cb(e || (Array.isArray(open) ? null : new Error('no swap list')), e ? 0 : (open || []).length); });
    }
    function owedAll(cb) {
        var fns = [owedHere], n = 0, k;
        for (k in _owed) fns.push(_owed[k]);
        (function next(i) {
            if (i >= fns.length) return cb(null, n);
            var called = false;
            try { fns[i](function (e, m) { if (called) return; called = true; if (e) return cb(e); n += Math.max(0, Number(m) || 0); next(i + 1); }); }
            catch (x) { if (!called) { called = true; cb(x); } }
        })(0);
    }
    /** Our own transactions sent (or maybe sent) but not mined: a node counts their cost against the balance (overdraft).
     *  ponytail: in memory plus the stored unknown attempts; a send that went out cleanly just before a restart is not
     *  counted until it mines (minutes). Persist the clean ones too if that window ever matters. */
    function flown(st, nonce, cost) {
        for (var i = 0; i < st.flight.length; i++) if (st.flight[i].nonce === nonce) { if (cost > st.flight[i].cost) st.flight[i].cost = cost; return; }
        st.flight.push({ nonce: nonce, cost: cost });
    }
    function eth(wei) { return AX.dec ? AX.dec.formatUnits(wei < 0n ? 0n : wei, 18) + ' ETH' : String(wei) + ' wei'; }
    function reserveErr(msg) { var e = new Error('ETH_RESERVE: ' + msg); e.notSent = true; e.reserve = true; return e; }
    /** cb(err, r): r = { balance, inFlight, keep, n, free } at gas price gp, for `address` (st = its slot state).
     *  free = balance - inFlight - keep. Any read that fails is an error: a spend without a deadline then waits. */
    function standing(st, rpc, address, gp, extraN, cb) {
        if (!rpc || typeof rpc.getBalance !== 'function') return cb(reserveErr('the ETH balance cannot be read on this connection, so nothing that could use the gas kept for open withdraws and refunds is sent. Nothing was signed.'));
        owedAll(function (eO, n) {
            if (eO) return cb(reserveErr('the open swaps could not be counted (' + (eO.message || eO) + '), so the ETH they may need is unknown. Nothing was signed.'));
            rpc.getBalance(address, function (eB, bal) {
                if (eB || bal == null) return cb(reserveErr('the ETH balance could not be read (' + ((eB && eB.message) || 'no answer') + '). Nothing was signed.'));
                mined(rpc, address, function (m) {
                    if (m !== null) st.flight = st.flight.filter(function (f) { return f.nonce >= m; });
                    var inFlight = st.flight.reduce(function (t, f) { return t + f.cost; }, 0n), keep = gp * gasEach() * BigInt(n + (extraN || 0));
                    var b = BigInt(bal);
                    cb(null, { balance: b, inFlight: inFlight, keep: keep, n: n + (extraN || 0), free: b - inFlight - keep });
                });
            });
        });
    }
    /** cb(err|null): may a spend of ownWei (no deadline) go out without touching the kept ETH? */
    function affordWith(st, rpc, address, gp, ownWei, extraN, cb) {
        standing(st, rpc, address, gp, extraN, function (e, r) {
            if (e) return cb(e);
            if (r.free >= ownWei) return cb(null, r);
            var e2 = reserveErr('not sent: it costs up to ' + eth(ownWei) + ', and this wallet keeps ' + eth(r.keep) + ' for the withdraws and refunds its '
                + r.n + ' open swap' + (r.n === 1 ? '' : 's') + ' may still need (balance ' + eth(r.balance) + (r.inFlight > 0n ? ', ' + eth(r.inFlight) + ' of it in transactions not yet mined' : '')
                + '). Send at least ' + eth(ownWei - r.free) + ' more on Ethereum to ' + address + ' first. Nothing was signed.');
            e2.shortWei = ownWei - r.free; e2.address = address;
            cb(e2, r);
        });
    }

    // 0.1.83 (live 30 Nov 2026: a maker's USDT counter-leg failed, its row stayed LOCKED and was never retried): every
    // send error says whether the tx PROVABLY went nowhere. err.notSent = true: it failed before eth_sendRawTransaction,
    // or EVERY endpoint answered the broadcast with one of these refusals (a refused tx is in no pool). Anything else (a
    // lost or non-JSON answer, "already known", an ambiguous error) MAY have been broadcast: err.nonce and err.txHash name
    // the attempt, and its signed bytes are kept and re-broadcast before the next send (0.1.84, see doSend).
    // 0.1.84 (review of 0.1.83, B1): a JSON-RPC refusal that proves the endpoint did not take the tx is "not accepted",
    // not "unknown": rate limiting (429 / Too Many Requests), nonce too high, a fee over the node's cap, gas limits,
    // a malformed tx, a method the endpoint does not serve. "nonce too high" in particular was self-reinforcing: a gap
    // made every later send "unknown", which skipped yet another nonce.
    // 0.1.85 (third review of 0.1.84): an unknown attempt is never re-broadcast once STALE_MS old, and a RETRY of the
    // same call (same to / data / value) after an unknown outcome is answered with that attempt's tx hash whenever it is
    // (or, re-broadcast, now is) on the network, instead of being signed again: a wallet transfer has no hashlock to
    // make a second copy revert (see gate()).
    var REFUSED = new RegExp(['nonce too low', 'nonce too high', 'replacement transaction underpriced', 'insufficient funds', 'overdraft',
        'intrinsic gas too low', 'gas limit', 'transaction underpriced', 'less than block base fee', 'fee too low', 'invalid sender',
        'tx fee \\(.*\\) exceeds', 'exceeds the configured cap', 'rate.?limit', 'too many requests', '\\b429\\b', 'malformed', 'rlp',
        'could not decode', 'invalid transaction', 'method not found', 'method [^,;]*(?:does not exist|not (?:allowed|supported|available))',
        'unsupported method'].join('|'), 'i');   // 0.1.85: "not allowed / supported / available" only of a METHOD
    var FUNDS = /insufficient funds|overdraft/i;   // 0.1.97: a refusal for lack of ETH (said loudly by settle for a withdraw or refund)
    var SLOT_TAKEN = /nonce too low|replacement transaction underpriced/i, KNOWN = /already.?known|known transaction|already imported/i;
    function notSent(e) { e.notSent = true; return e; }
    /** R2 (review of 0.1.89): authorize() is asked when the job leaves the queue, right before signing and right before
     *  the broadcast; a reason (string) means this send is no longer wanted (a taker's notice-to-lock deadline passed
     *  while it waited) → a definite not-sent error, nothing signed or broadcast. null = go on. */
    function refused(job) {
        var why = null;
        try { why = job.authorize ? job.authorize() : null; } catch (e) { why = 'the send could not be authorized (' + e.message + ')'; }
        if (!why) return null;
        var e = new Error(String(why)); e.notSent = true; e.expired = true; return e;
    }
    /** The mined transaction count of address (eth_getTransactionCount "latest"): cb(number) or cb(null) when unknown. */
    function mined(rpc, address, cb) {
        if (typeof rpc.getMinedCount !== 'function') return cb(null);
        rpc.getMinedCount(address, function (e, n) { cb(e || n == null ? null : Number(n)); });
    }
    function refusedByAll(e) {
        var r = e && e.rejectedByAll;
        if (!r || !r.length) return false;
        for (var i = 0; i < r.length; i++) if (!REFUSED.test(r[i]) || KNOWN.test(r[i])) return false;
        return true;
    }
    function txHashOf(raw) { try { return '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(raw))); } catch (e) { return ''; } }
    /** 0.1.85 (third review of 0.1.84): the same INTENT = the same call: recipient, calldata and value. A wallet transfer
     *  retried after an unknown outcome is the same intent; signing it again is a second payment (an HTLC call is safe,
     *  the vault reverts a duplicate hashlock, but a plain transfer is not). */
    function sameIntent(a, job) {
        return String(a.to).toLowerCase() === String(job.to).toLowerCase()
            && String(a.data || '0x').toLowerCase() === String(job.data || '0x').toLowerCase() && a.value === job.value;
    }
    /** Is tx `hash` on the network (in a pool or mined)? eth_getTransactionByHash on EVERY endpoint until one has it.
     *  cb(true) found; cb(false) at least one endpoint answered and none has it; cb(null) no endpoint answered. */
    function lookup(rpc, hash, cb) {
        var eps = (rpc && rpc.endpoints) || [], i = 0, answered = false;
        if (typeof rpc.callOn !== 'function' || !eps.length) return cb(null);
        (function next() {
            if (i >= eps.length) return cb(answered ? false : null);
            rpc.callOn(eps[i++], 'eth_getTransactionByHash', [hash], function (e, r) {
                if (!e && r && typeof r === 'object' && String(r.hash || '').toLowerCase() === hash.toLowerCase()) return cb(true);
                if (!e && r === null) answered = true;
                next();
            });
        })();
    }

    function slot(address) {
        return ADDR[address] || (ADDR[address] = { st: { next: -1, syncAtMs: 0, unk: null, tried: [], loaded: false, flight: [] }, q: [], busy: false });
    }
    /** Forget all cached nonce state — call on a chain/endpoint switch so we cold-start from the new node. */
    function resetAll() { ADDR = {}; }

    /**
     * send(rpc, privHex, address, chainId, to, data, value, gasLimit, cb(err, txHash)). value/gasLimit are
     * BigInt (value may be null → 0). Serialised per address: concurrent calls queue and run one at a time.
     * before (0.1.95, optional): before(info, go) runs once the tx is signed and stored and BEFORE its broadcast, with
     * info = { hash, nonce } (full tx hash); go(err) — an err means it is not broadcast (a definite not-sent). A caller
     * that must name the tx even if its own later write fails (Dexicon's forwards) records it here.
     * due (0.1.97): true for a withdraw or refund (a deadline): never refused by the ETH kept for open swaps. Anything
     * else is refused before signing (ETH_RESERVE, notSent) when it would leave less than that.
     */
    function send(rpc, privHex, address, chainId, to, data, value, gasLimit, cb, authorize, before, due) {
        var s = slot(address);
        s.q.push({ rpc: rpc, privHex: privHex, address: address, chainId: chainId, to: to, data: data,
            value: value == null ? 0n : value, gasLimit: gasLimit, cb: AX.flow.once(cb), authorize: authorize || null, before: before || null, due: !!due });
        pump(s);
    }

    function pump(s) {
        if (s.busy) return;
        var job = s.q.shift();
        if (!job) return;
        s.busy = true;
        // once(): a double-fired RPC callback inside doSend must NOT release the queue twice (which would let two
        // jobs run concurrently and read the same nonce) — the exact collision the serializer exists to prevent.
        doSend(s.st, job, AX.flow.once(function (err, hash) {
            s.busy = false;
            job.cb(err, hash);
            pump(s);                 // drain the next queued send for this address
        }));
    }

    function doSend(st, job, done) {
        var rpc = job.rpc, alloc, newNext, newSync, no0 = refused(job);
        if (no0) return done(no0);   // R2: it waited in the queue past its deadline
        loadUnk(st, job, function (eL) { if (eL) return done(notSent(eL)); go(); });
        function go() { rpc.getTransactionCount(job.address, function (e1, pendingBig) {
            if (e1) return done(notSent(e1));
            var pending = Number(pendingBig), now = _now();
            if (st.next < 0 || pending >= st.next) {          // cold | in-sync | external tx advanced us
                alloc = pending; newNext = pending + 1; newSync = now;
            } else if (now - st.syncAtMs >= STALE_MS) {       // stuck behind too long → our tx dropped → HEAL
                alloc = pending; newNext = pending + 1; newSync = now;
            } else {                                          // pending just lagging our broadcast → keep counting
                alloc = st.next; newNext = st.next + 1; newSync = st.syncAtMs;
            }
            var u = st.unk, stuck = null;
            if (!u) return gate();
            // 0.1.94 (fifth review): an attempt whose outcome is unknown stays unknown until the CHAIN settles its nonce:
            // the mined count past it, or every endpoint answering "nonce too low". A pending count, its age or its
            // deadline never settle it, and no OTHER call is ever signed at its nonce (0.1.92-0.1.93 replaced an expired
            // one with another send or a self-transfer, and 0.1.85-0.1.91 re-used it after STALE_MS: both removed).
            mined(rpc, job.address, function (m) {
                if (m !== null && m > u.nonce) { forget(job.address, u); st.unk = u = null; return gate(); }
                // 0.1.84 (B1): it may be a GAP: everything signed above it would queue behind it and never mine (the time-
                // critical withdraw that reveals a secret, a refund, a counter-leg), so it goes out again FIRST. 0.1.94: if
                // today's price is above what it paid (0.1.85 F2: hours later at its old price it cannot mine), the SAME
                // call is signed again at its nonce at max(today, its price + 12.5%): whichever of the two mines, the call
                // runs once. Above the fee ceiling, or without a quote, its bytes go out as they are. Its deadline is not
                // asked: it may already be in a pool, so this creates no outcome that was not already possible (the swap
                // stays "MAY have locked" and is refunded if unmatched).
                rpc.gasPrice(function (eq, gq) {
                    rpc.baseFeePerGasOrZero(function (_eb, bf) {
                        // 0.1.96 (verify of the sixth review, X1): the ORIGINAL bytes are kept for good beside the newest
                        // fee-bumped copy (u.bump), in memory and in the stored row, and never overwritten
                        var top = u.bump ? u.bump.gp : u.gp, want = eq ? 0n : priced(gq, bf), gp = (top * 1125n + 999n) / 1000n, nb = null;
                        if (want > top) {
                            if (want > gp) gp = want;
                            if (gp <= MAX_GAS_PRICE_WEI) {
                                try { nb = { raw: AX.eth.signLegacyTx({ nonce: u.nonce, gasPriceWei: gp, gasLimit: u.gasLimit, to: u.to, value: u.value, data: u.data }, job.privHex, u.chainId), gp: gp }; }
                                catch (e) { nb = null; }
                            }
                        }
                        if (!nb) return fire(u.bump);
                        // 0.1.98 (verify of 0.1.97, M-1): a withdraw or refund WAITING behind it may spend the kept ETH (and
                        // needs no balance read) to unblock itself: it would otherwise be signed behind bytes that cannot mine
                        if (u.due || job.due) return bumpIt(nb);
                        // 0.1.97: a speed-up of a send with no deadline spends more: only from ETH not kept for open swaps
                        affordWith(st, rpc, job.address, nb.gp, (nb.gp - u.gp) * u.gasLimit, 0, function (eA) { if (eA) return fire(u.bump); bumpIt(nb); });
                    });
                });
                function bumpIt(nb) {
                    // written before it goes out (same row: same nonce, the original kept); not writable → it does not go out
                    var u2 = {}; for (var k in u) u2[k] = u[k];
                    u2.bump = nb;
                    keep(job.address, u2, function (eK) {
                        if (eK) return fire(u.bump);
                        u.bump = nb;
                        var hb = txHashOf(nb.raw);
                        if (hb) st.tried.push({ hash: hb, to: u.to, data: u.data, value: u.value, at: u.at });   // a retry looks this copy up too
                        fire(nb);
                    });
                }
            });
            /** The fee-bumped copy first (if any); whenever it is not clearly accepted (refused, silent, timed out, unknown),
             *  the ORIGINAL bytes go out too: the same call at the same nonce, so only one of them can ever mine. The
             *  speed-up never leaves the address worse off than sending the original alone. */
            function fire(b) {
                if (!b) return rpc.sendRawTransaction(u.raw, function (eR, hR) { answered(u.raw, eR, hR); });
                rpc.sendRawTransaction(b.raw, function (eB, hB) {
                    if (took(eB, hB)) { flown(st, u.nonce, b.gp * u.gasLimit + u.value); return answered(b.raw, eB, hB); }
                    if (eB && refusedByAll(eB) && eB.rejectedByAll.some(function (m2) { return FUNDS.test(m2); })) stuck = b;   // 0.1.98
                    if (eB && refusedByAll(eB) && !eB.rejectedByAll.some(function (m2) { return SLOT_TAKEN.test(m2); }) && u.bump === b) {
                        u.bump = null; keep(job.address, u, function () { });   // refused everywhere (e.g. funds): only the original stays
                    }
                    rpc.sendRawTransaction(u.raw, function (eR, hR) { answered(u.raw, eR, hR); });
                });
            }
            function took(eR, hR) { return (!eR && hR && String(hR).indexOf('0x') === 0) || !!(eR && KNOWN.test(String(eR.message))); }
            function answered(raw, eR, hR) {
                var definite = eR && refusedByAll(eR) && !eR.rejectedByAll.some(function (m2) { return KNOWN.test(m2); });
                var inPool = took(eR, hR);   // any endpoint has it
                // 0.1.85: a retry of the SAME call is that very tx, now in a pool: answer its hash, sign nothing
                if (inPool && !sameIntent(u, job) && job.due && stuck) return stuckFor(stuck);
                if (inPool) return sameIntent(u, job) ? done(null, txHashOf(raw)) : above();
                if (definite && eR.rejectedByAll.every(function (m2) { return /nonce too low/i.test(m2); })) { forget(job.address, u); st.unk = null; return above(); }
                // underpriced: a version of it priced higher sits in a pool → sign above it
                if (definite && eR.rejectedByAll.some(function (m2) { return SLOT_TAKEN.test(m2); })) return sameIntent(u, job) ? done(null, txHashOf(u.bump ? u.bump.raw : u.raw)) : above();
                var ge = new Error('ETH_GAP: an earlier Ethereum transaction (nonce ' + u.nonce + ', tx ' + txHashOf(u.raw)
                    + ') may not have reached the network and was re-sent without a clear answer (' + (eR ? eR.message : 'no tx hash') + '). '
                    + 'Nothing new was signed, so nothing can queue behind it; a later attempt signs once the network has that nonce.');
                ge.notSent = true; ge.gap = true;
                done(ge);
            }
            /** 0.1.98 (verify of 0.1.97): the earlier send went out again at its old price only, because its speed-up was
             *  refused for funds. A withdraw or refund signed above it would wait behind bytes that cannot mine at today's
             *  price and still count as sent, so it is NOT signed: a funds refusal (notSent, funds, the full address and the
             *  ETH missing) that settle says out loud (ETH_SHORT, repeated) and retries; with the ETH there, the speed-up goes. */
            function stuckFor(b) {
                var cost = (b.gp - u.gp) * u.gasLimit + b.gp * job.gasLimit + job.value;   // the speed-up's extra + this deadline at that price
                var e5 = new Error('ETH_STUCK: not sent: the earlier Ethereum transaction (nonce ' + u.nonce + ', tx ' + txHashOf(u.raw)
                    + ') is priced under today\'s fee and this wallet lacks the ETH to speed it up, so this deadline would wait behind it. Send ETH on Ethereum to '
                    + job.address + '. Nothing new was signed.');
                e5.notSent = true; e5.funds = true; e5.address = job.address; e5.costWei = cost;
                standing(st, rpc, job.address, b.gp, 0, function (eS, r) {
                    e5.shortWei = !eS && cost + r.inFlight - r.balance > 0n ? cost + r.inFlight - r.balance : cost;
                    done(e5);
                });
            }
            /** The re-broadcast attempt is in a pool (or its slot is spent): this send signs strictly above it. */
            function above() {
                if (alloc <= u.nonce) { alloc = u.nonce + 1; newNext = alloc + 1; }
                gate();
            }
        }); }
        /** 0.1.85: before signing, an unknown-outcome attempt of the SAME call in the last STALE_MS is looked up on the
         *  endpoints: on the network → that is this send, answer its hash and sign nothing (a node may have taken it and
         *  only the answer was lost; the chain is then past its nonce and the re-broadcast above never ran); not there →
         *  sign; no endpoint answered → sign nothing (ETH_GAP; a later attempt signs once that one is STALE_MS old). Not a
         *  promise of one payment for ever: after STALE_MS a retry is signed again, which is why the page asks for a second
         *  press before it re-sends a transfer whose outcome was unknown (0.1.88, app.js doSend). */
        function gate() {
            var now = _now(), ts = [], silent = null;
            st.tried = st.tried.filter(function (x) { return now - x.at < STALE_MS; });
            // 0.1.96: every copy of the same call (the original and its fee-bumped copies), newest first
            for (var i = st.tried.length - 1; i >= 0; i--) if (sameIntent(st.tried[i], job)) ts.push(st.tried[i]);
            (function each(j) {
                if (j >= ts.length) return silent ? gap(silent) : price();
                lookup(rpc, ts[j].hash, function (found) {
                    if (found === true) return done(null, ts[j].hash);
                    if (found === null && !silent) silent = ts[j];
                    each(j + 1);
                });
            })(0);
            function gap(t) {
                var le = new Error('ETH_GAP: an earlier attempt of this same transaction (tx ' + t.hash + ') got no clear answer, and no '
                    + 'Ethereum endpoint could say whether it is on the network. Nothing new was signed; '
                    + 'a later attempt signs once the earlier one is resolved or ' + Math.round(STALE_MS / 1000) + ' s old.');
                le.notSent = true; le.gap = true;
                done(le);
            }
        }
        function price() {
            rpc.gasPrice(function (e2, gp0) {
                if (e2) return done(notSent(e2));
                rpc.baseFeePerGasOrZero(function (_e3, baseFee) {
                    var gp = priced(gp0, baseFee);
                    if (gp <= MAX_GAS_PRICE_WEI) return sign(gp);
                    // One endpoint's word is not enough to refuse a claim/refund near its deadline, nor to sign an
                    // absurd fee: ask two OTHER endpoints of the fallback list and take the median of the three.
                    requote(rpc, gp, function (median, quotes) {
                        if (median !== null && median <= MAX_GAS_PRICE_WEI) return sign(median);
                        var fe = new Error('ETH_FEE_REFUSED: the Ethereum RPC quoted a gas price of ' + gp.toString() + ' wei'
                            + (quotes ? ' (median with two other endpoints ' + median.toString() + ' wei; quotes ' + quotes + ')' : ' and no two other endpoints answered a re-quote')
                            + ', above the ' + MAX_GAS_PRICE_WEI.toString() + ' wei (8000 gwei) safety ceiling. Nothing was signed or sent. '
                            + 'No real network prices this high: check or change the ETH RPC endpoint.');
                        fe.feeRefused = true; fe.notSent = true;
                        done(fe);
                    });
                });
            });
            /** Never hand nonce n out again (it is taken, or may hold a tx of ours). 0.1.84: the heal clock is NOT restarted
             *  (it was set to now on every failure, so repeated failures postponed the STALE_MS heal for ever): it keeps the
             *  value this send's allocation computed (now only when it allocated from an in-sync or healed "pending"). */
            function skip(n) { if (st.next < n + 1) st.next = n + 1; st.syncAtMs = newSync; }
            function sign(gp) {
                if (job.due) return signNow(gp);
                // 0.1.97: no deadline → only from ETH not kept for the open swaps' withdraws and refunds
                affordWith(st, rpc, job.address, gp, job.gasLimit * gp + job.value, 0, function (eA) { if (eA) return done(eA); signNow(gp); });
            }
            function signNow(gp) {
                var raw, no1 = refused(job);
                if (no1) return done(no1);   // R2: nothing signed; the slot alloc stays free (st.next is untouched)
                try {
                    raw = AX.eth.signLegacyTx(
                        { nonce: alloc, gasPriceWei: gp, gasLimit: job.gasLimit, to: job.to, value: job.value, data: job.data },
                        job.privHex, job.chainId);
                } catch (e) { return done(notSent(e)); }
                var att = { nonce: alloc, raw: raw, at: _now(), to: job.to, data: job.data, value: job.value, gp: gp, gasLimit: job.gasLimit, chainId: job.chainId, due: job.due };
                keep(job.address, att, function (eK) {
                    if (eK) return done(notSent(new Error('ETH_STORE: this attempt could not be recorded before its broadcast (' + (eK.message || eK) + '). Nothing was sent.')));
                    if (!job.before) return broadcast(raw, gp, att);
                    job.before({ hash: txHashOf(raw), nonce: alloc }, AX.flow.once(function (eB) {
                        if (!eB) return broadcast(raw, gp, att);
                        forget(job.address, att);
                        done(notSent(new Error('the send was not recorded before its broadcast (' + (eB.message || eB) + '). Nothing was sent.')));
                    }));
                });
            }
            function broadcast(raw, gp, att) {
                // Cross-instance lock (if wired): serialise the actual broadcast with the OTHER instance so the
                // UI + service never clash a nonce on the shared wallet. On contention → a BUSY error (the caller
                // retries next cycle, no worse than F1). The lock is released regardless of the broadcast outcome.
                acquire(function (won) {
                    if (!won) return done(busyErr());
                    var no2 = refused(job);   // R2: the last moment before the bytes leave; signed but never broadcast
                    if (no2) return release(function () { forget(job.address, att); done(no2); });
                    rpc.sendRawTransaction(raw, function (e4, txHash) {
                        release(function () {
                            // re-review R2: the deadline passed between endpoint attempts. Every attempt made so far was
                            // refused (or none was made) → nothing went out: a definite, expired not-sent. Otherwise an
                            // earlier attempt's answer was lost → it MAY be out, the unknown path below.
                            if (e4 && e4.stopped && e4.rejectedByAll && (!e4.rejectedByAll.length || refusedByAll(e4))) {
                                var xe = notSent(new Error(e4.stopped)); xe.expired = true;
                                forget(job.address, att);
                                return done(xe);
                            }
                            if (e4 && refusedByAll(e4)) {
                                // refused everywhere: nothing went out. A taken slot (another instance's tx, or a lagging
                                // "pending" read) is skipped from now on instead of being refused again until the heal.
                                if (e4.rejectedByAll.some(function (m) { return SLOT_TAKEN.test(m); })) skip(alloc);
                                forget(job.address, att);
                                if (!e4.rejectedByAll.some(function (m) { return FUNDS.test(m); })) return done(notSent(e4));
                                // 0.1.97: refused for funds: say how much ETH it lacks, and where to send it (full address)
                                var cost = gp * job.gasLimit + job.value;
                                e4.funds = true; e4.address = job.address; e4.costWei = cost;
                                return standing(st, rpc, job.address, gp, 0, function (eS, r) {
                                    if (!eS) e4.shortWei = cost + r.inFlight - r.balance > 0n ? cost + r.inFlight - r.balance : cost;
                                    done(notSent(e4));
                                });
                            }
                            if (e4 || !txHash || String(txHash).indexOf('0x') !== 0) {   // MAY have gone out
                                var eu = e4 || new Error('no clear answer: ' + txHash);
                                skip(alloc); eu.nonce = alloc; eu.txHash = txHashOf(raw);
                                // keep the bytes: the next send re-broadcasts them first (an older unknown below this one was
                                // accepted on its own re-broadcast, or this send would not have been signed); and remember the
                                // call, so a retry of it is answered with this tx instead of a second one (0.1.85)
                                if (st.unk && st.unk.nonce !== alloc) forget(job.address, st.unk);   // a newer unknown replaces it
                                st.unk = att;   // already in the store
                                flown(st, alloc, gp * job.gasLimit + job.value);
                                if (eu.txHash) st.tried.push({ hash: eu.txHash, to: job.to, data: job.data, value: job.value, at: st.unk.at });
                                return done(eu);
                            }
                            st.next = newNext; st.syncAtMs = newSync;    // commit ONLY after a successful broadcast
                            flown(st, alloc, gp * job.gasLimit + job.value);
                            forget(job.address, att);
                            done(null, txHash);
                        });
                    }, job.authorize ? function () { var no = refused(job); return no ? no.message : null; } : null);
                });
            }
        }
    }

    /** The price a send signs: +12.5% headroom on the quote, floored at base fee +12.5% + tip (F5). 0.1.40: was 2× base
     *  — the old floor with a fixed 500k gas limit forced a near-empty node-derived wallet to pre-hold ~0.0005 ETH for a
     *  ~0.00005 ETH op, so new users' swaps silently mutual-refunded. */
    function priced(gp, baseFee) {
        if (!(gp > 0n)) gp = FALLBACK_GAS_PRICE;
        gp = (gp * 9n) / 8n;
        if (baseFee > 0n) { var floor = (baseFee * 9n) / 8n + PRIORITY_TIP_WEI; if (gp < floor) gp = floor; }
        return gp;
    }
    /** Re-quote an over-ceiling price on two OTHER endpoints of the existing fallback list (in list order, skipping the
     *  one that quoted; the list itself is shared with three other copies and never changed here), each priced exactly
     *  as doSend prices. cb(median of the three as BigInt, 'a, b, c' wei) — or cb(null) when fewer than two answered. */
    function requote(rpc, first, cb) {
        if (!rpc || typeof rpc.callOn !== 'function' || !AX.ethrpc) return cb(null, '');
        var eps = AX.ethrpc.FALLBACKS.filter(function (u) { return u !== rpc.url; }), got = [first], i = 0;
        (function next() {
            if (got.length === 3) {
                var sorted = got.slice().sort(function (a, b) { return a < b ? -1 : a > b ? 1 : 0; });
                return cb(sorted[1], got.join(', '));
            }
            if (i >= eps.length) return cb(null, '');
            var ep = eps[i++];
            rpc.callOn(ep, 'eth_gasPrice', [], function (e, r) {
                var q; try { q = e || r == null || r === '' ? null : AX.ethrpc.hexToBig(r); } catch (x) { q = null; }
                if (q === null) return next();
                rpc.callOn(ep, 'eth_getBlockByNumber', ['latest', false], function (e2, blk) {
                    var bf = 0n;
                    try { if (!e2 && blk && typeof blk === 'object' && blk.baseFeePerGas) bf = AX.ethrpc.hexToBig(blk.baseFeePerGas); } catch (x2) { bf = 0n; }
                    got.push(priced(q, bf)); next();
                });
            });
        })();
    }

    /** 0.1.97: the ETH an address keeps for its open swaps, at today's signing price. cb(err, { balance, inFlight, keep,
     *  n, free, price }); extraN = withdraws/refunds of swaps not yet recorded (a maker deciding on a buy). For the
     *  maker's accept gate and a host's Max. */
    function reserve(rpc, address, extraN, cb) {
        if (!rpc || typeof rpc.gasPrice !== 'function' || typeof rpc.baseFeePerGasOrZero !== 'function') return cb(reserveErr('the gas price cannot be read on this connection.'));
        rpc.gasPrice(function (e, gq) {
            if (e) return cb(reserveErr('the gas price could not be read (' + e.message + ').'));
            rpc.baseFeePerGasOrZero(function (_e, bf) {
                var gp = priced(gq, _e ? 0n : bf);
                standing(slot(address).st, rpc, address, gp, extraN, function (e2, r) { if (r) r.price = gp; cb(e2, r); });
            });
        });
    }
    AX.ethtx = { send: send, priced: priced, resetAll: resetAll, useLock: useLock, useStore: useStore, useReserve: useReserve, reserve: reserve, owedHere: owedHere,
        FUNDS: FUNDS, ethText: eth, _storeOf: function () { return _store; }, _setNow: function (fn) { _now = fn; }, STALE_MS: STALE_MS, MAX_GAS_PRICE_WEI: MAX_GAS_PRICE_WEI };
})(typeof globalThis !== 'undefined' ? globalThis : this);
