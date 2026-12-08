/**
 * ethops — the Ethereum leg operations, a faithful port of native EthHtlc.java: approve → newContract (lock) →
 * withdraw (reveal preimage) → refund (after timelock), plus the read-only allowance / canCollect / getContract
 * views. Wires the calldata (AX.ethhtlc) to the transport (AX.ethrpc / AX.ethtx). getContract reads current state
 * via eth_call (NOT eth_getLogs) so it works on free/keyless RPCs, and because contractId = sha256(hashlock) is
 * deterministic we can find a leg, read withdrawn/refunded, and harvest the revealed preimage without scanning
 * logs. All methods are async — cb(err[, value]). Attaches to AX.ethops.
 * Requires AX.ethhtlc, AX.ethrpc, AX.ethtx.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var EH = AX.ethhtlc, ETX = AX.ethtx;
    /** Decode an eth_call uint256 return, tolerant of a malformed/hostile body — a bad read yields 0n (a short
     *  allowance re-approves, a 0 balance blocks a publish) rather than throwing uncaught inside an MDS callback. */
    function safeBig(ret) { try { return AX.ethrpc.hexToBig(ret); } catch (e) { return 0n; } }

    /** make(rpc, privHex, address) → an operations object bound to my ETH wallet + a chosen RPC. */
    function make(rpc, privHex, address) {
        var NET = EH.NET;

        /** due (0.1.97): a withdraw or refund — a deadline — is never refused by the ETH kept for open swaps (ethtx). */
        function tx(call, cb, authorize, due) {
            ETX.send(rpc, privHex, address, NET.chainId, call.to, call.data, 0n, BigInt(call.gas), cb, authorize, null, due);
        }

        return {
            /** ERC20 approve(htlc, amountRaw) so the vault can pull the tokens. cb(err, txHash). */
            approve: function (token, amountRaw, cb) {
                var call = EH.approve(NET.htlc, amountRaw);   // data: approve(spender=htlc, amount); send to the token
                tx({ to: token, data: call.data, gas: call.gas }, cb);
            },
            /** allowance(owner=me, htlc) — cb(err, BigInt). Guarded decode: a malformed RPC return → clean 0n, never a throw. */
            allowance: function (token, cb) {
                var call = EH.allowance(address);
                rpc.ethCall(token, call.data, function (e, ret) { cb(e, e ? 0n : safeBig(ret)); });
            },
            /** ERC20 balanceOf(me) — cb(err, BigInt raw). Read-only (eth_call); used for the wallet USDT balance. */
            balanceOf: function (token, cb) {
                var data = AX.abi.encodeCall('balanceOf(address)', [{ t: 'address', v: address }]);
                rpc.ethCall(token, data, function (e, ret) { cb(e, e ? 0n : safeBig(ret)); });
            },
            /** Lock ERC20 into the HTLC. amounts are BigInt (raw units). cb(err, txHash). authorize (optional): asked in the
             *  Ethereum queue right before signing and broadcasting (ethtx.send); a reason = definite not-sent (R2). */
            newContract: function (senderMinima, receiverEth, hashlock, timelockUnix, token, amountRaw, requestAmountRaw, otc, cb, authorize) {
                tx(EH.newContract(senderMinima, receiverEth, hashlock, timelockUnix, token, amountRaw, requestAmountRaw, otc), cb, authorize);
            },
            withdraw: function (contractId, preimage, cb) { tx(EH.withdraw(contractId, preimage), cb, null, true); },
            refund: function (contractId, cb) { tx(EH.refund(contractId), cb, null, true); },
            /** Is this leg still collectable (not withdrawn/refunded)? cb(err, bool). */
            canCollect: function (contractId, cb) {
                var call = EH.canCollectCall(contractId);
                rpc.ethCall(NET.htlc, call.data, function (e, ret) {
                    if (e) return cb(e);
                    if (!/^0x0{63}[01]$/i.test(String(ret))) return cb(new Error('Invalid canCollect reply'));
                    cb(null, EH.decodeBool(ret));
                });
            },
            /** Full contract state by id (eth_call getContract). cb(err, Contract|null); null = no such contract. */
            getContract: function (contractId, cb) { this.getContractOn(null, contractId, cb); },
            /** SECURITY (review 7 Nov): the same read on ONE named endpoint (null = the normal failover chain), so a
             *  reveal or a new liability can be cross-checked against a second, independent node. */
            getContractOn: function (endpoint, contractId, cb) {
                var call = EH.getContractCall(contractId);
                readContract(contractId, endpoint
                    ? function (k) { rpc.callOn(endpoint, 'eth_call', [{ to: NET.htlc, data: call.data }, 'latest'], k); }
                    : function (k) { rpc.ethCall(NET.htlc, call.data, k); }, cb);
            },
            /** R5 (review of 0.1.89): the same reads at ONE block (tag = '0x…' block number), so a balance and the contracts
             *  it must be reconciled with describe the same chain state. cb(err, BigInt) / cb(err, Contract|null). */
            blockNumber: function (cb) { rpc.blockNumber(cb); },
            balanceOfAt: function (token, tag, cb) {
                var data = AX.abi.encodeCall('balanceOf(address)', [{ t: 'address', v: address }]);
                rpc.call('eth_call', [{ to: token, data: data }, tag], function (e, ret) {
                    if (e) return cb(e);
                    if (!/^0x[0-9a-fA-F]{1,64}$/.test(String(ret))) return cb(new Error('Malformed balanceOf reply'));
                    cb(null, safeBig(ret));
                });
            },
            getContractAt: function (contractId, tag, cb) {
                var call = EH.getContractCall(contractId);
                readContract(contractId, function (k) { rpc.call('eth_call', [{ to: NET.htlc, data: call.data }, tag], k); }, cb);
            }
        };
        /** getContract reply → Contract | null (no such contract); a malformed reply is an error, never "no contract". */
        function readContract(contractId, read, cb) {
            read(function (e, ret) {
                if (e) return cb(e);
                if (!/^0x[0-9a-f]{768}$/i.test(String(ret))) return cb(new Error('Incomplete or malformed getContract reply'));
                for (var i = 0, indexes = [8, 9, 11]; i < indexes.length; i++) {
                    var word = ret.slice(2 + indexes[i] * 64, 2 + (indexes[i] + 1) * 64);
                    if (!/^0{63}[01]$/.test(word)) return cb(new Error('Invalid contract boolean reply'));
                }
                var contract = EH.decodeGetContract(contractId, ret);
                if (!contract && !/^0{64}$/.test(ret.slice(2, 66))) return cb(new Error('Invalid contract state reply'));
                cb(null, contract);
            });
        }
    }

    // ---- shared non-blocking allowance gate (F4 zero-first), single copy for engine + responder so the two
    // callers can't each fire a duplicate MAX approve from independent pending maps. cb(err, ready). ready=false →
    // an approve was submitted (or is pending its TTL); the caller asks the user / next poll to retry. A non-zero
    // residual is zeroed first (Tether reverts non-zero→non-zero), then the next attempt fires the MAX approve.
    var MAX_UINT = (1n << 256n) - 1n, APPROVE_TTL_MS = 5 * 60 * 1000;
    var approvePending = {};
    var _now = function () { return Date.now(); };
    function ensureAllowance(o, token, needed, cb) {
        o.allowance(token, function (e, cur) {
            if (e) return cb(e);
            if (cur >= needed) { delete approvePending[token]; delete approvePending[token + '|0']; return cb(null, true); }
            var now = _now();
            if (cur > 0n) {                                   // F4 zero-first (own TTL key)
                var z = approvePending[token + '|0'];
                if (z == null || now - z > APPROVE_TTL_MS) { approvePending[token + '|0'] = now; return o.approve(token, 0n, function () { cb(null, false); }); }
                return cb(null, false);
            }
            var sent = approvePending[token];
            if (sent == null || now - sent > APPROVE_TTL_MS) { approvePending[token] = now; return o.approve(token, MAX_UINT, function () { cb(null, false); }); }
            cb(null, false);
        });
    }

    // ---- re-review R4/R6/N1/N3 (0.1.91): ONE check-and-reserve for EVERY lock of my USDT, taker buy or maker counter-leg ----
    // The reservation is the durable swap row of the lock, written BEFORE its newContract (record-before-broadcast). A row
    // of my Ethereum leg (myLegIsMinima false), still open (STARTED / LOCKED / CLAIMING), whose contract is NOT in the
    // snapshot block B is USDT that may still leave the wallet, so it is counted against the balance read at that same B.
    // It stops counting only on chain evidence or a definite not-sent: its contract is in B (the balance at B shows the
    // debit), or the row was dropped / closed after nothing went out, or proved never to land. Never by age, and a restart
    // loses nothing. The check and the row write are one step, serialised in this context (a queue) and across the page
    // and the service (the DB lease, mdsw row 2). The row is only ever inserted (never written over), and only while the
    // step still holds both, so a step given up as hung, or a stale callback, can neither write from an old check nor
    // replace or delete another attempt's row. The row is read back: no row of this attempt = nothing reserved = no lock.
    var OPEN_ETH = { STARTED: true, LOCKED: true, CLAIMING: true };
    var USDT_GATE_MAX_MS = 2 * 60 * 1000, usdtQ = [], usdtHeld = null, lastGen = 0;
    function normH(h) { return String(h || '').replace(/^0x/i, '').toLowerCase(); }
    /** cb(null) when my USDT at block B covers needRaw beside every commitment not in B (rows other than skipHash);
     *  otherwise why not (a string). */
    function usdtCovers(o, needRaw, skipHash, cb) {
        var D = AX.dec, DB = AX.swapdb, dec = EH.NET.usdtDecimals, f = function (v) { return D.formatUnits(v, dec); };
        o.blockNumber(function (eB, b) {
            if (eB || typeof b !== 'bigint' || b <= 0n) return cb('USDT balance could not be read (no block number' + (eB ? ': ' + eB.message : '') + ')');
            var tag = '0x' + b.toString(16);
            o.balanceOfAt(EH.NET.usdt, tag, function (e, bal) {
                if (e || typeof bal !== 'bigint') return cb('USDT balance could not be read' + (e ? ' (' + e.message + ')' : ''));
                DB.allSwaps(function (e2, rows) {
                    if (e2 || !Array.isArray(rows)) return cb('USDT commitments could not be read' + (e2 ? ' (' + e2.message + ')' : ''));
                    var me = normH(skipHash), out = 0n;
                    var open = rows.filter(function (r) { return r && !r.myLegIsMinima && OPEN_ETH[r.status] && normH(r.hash) !== me; });
                    AX.flow.each(open, function (r, i, nx) {
                        var raw;
                        try { raw = D.parseUnits(String(r.sellAmount), dec); } catch (x) { return nx(); }   // not a USDT amount: not a USDT lock
                        o.getContractAt(r.contractId || EH.contractId(r.hash), tag, function (e3, gc) {
                            if (e3 || !gc) out += raw;   // not in B, or unreadable: still committed (never over-commit)
                            nx();
                        });
                    }, function () {
                        if (bal - out >= needRaw) return cb(null);
                        cb('USDT is short at block ' + b.toString() + ': ' + f(bal) + ' USDT' + (out > 0n ? ' minus ' + f(out) + ' committed to locks not in that block' : '')
                            + ', and this lock needs ' + f(needRaw) + ' USDT');
                    });
                });
            });
        });
    }
    /** One step at a time in this context. A step whose callbacks never come back (stock mds.js never answers a 4xx/5xx)
     *  is given up after USDT_GATE_MAX_MS: by a timer where the context has one (0.1.92, third review T4: the page's
     *  queued buys waited for ever), else when the next step queues (the service has no timers). A step given up
     *  answers its caller at once (slot.giveUp, exactly once) and never writes (slot.dead). */
    function usdtSerial(fn) {
        if (usdtHeld && _now() - usdtHeld.at > USDT_GATE_MAX_MS) giveUp(usdtHeld);
        usdtQ.push(fn); usdtNext();
    }
    function usdtNext() {
        if (usdtHeld || !usdtQ.length) return;
        var fn = usdtQ.shift(), h = usdtHeld = { at: _now(), dead: false, giveUp: null };
        h.release = function () { if (usdtHeld === h) { usdtHeld = null; usdtNext(); } };
        if (typeof g.setTimeout === 'function') g.setTimeout(function () { if (usdtHeld === h) giveUp(h); }, USDT_GATE_MAX_MS + 1000);
        fn(h);
    }
    function giveUp(h) { h.dead = true; if (h.giveUp) h.giveUp(); h.release(); }
    function gateErr(m, k) { var e = new Error(m); if (k) e[k] = true; return e; }
    /**
     * Reserve needRaw of my USDT for the lock that `row` records (its swap row: hash, sellAmount, status STARTED or
     * LOCKED, myLegIsMinima false). On success the row is in the database as THIS attempt's (row.created = its
     * generation) and the lock may be broadcast. cb(err):
     *   err.short  — my USDT does not cover it (the message says by how much); nothing written
     *   err.busy   — the other context holds the lease (the page's taker or the service's maker); nothing written
     *   otherwise  — the reservation could not be written as this attempt's (a DB failure, a row for this hash exists,
     *                the step was given up as hung or lost its lease); nothing reserved, so nothing may be sent
     */
    function reserveUsdt(o, row, needRaw, cb) {
        var M = AX.mds, DB = AX.swapdb;
        cb = AX.flow.once(cb);
        usdtSerial(function (slot) {
            // F2 (0.1.93): a reservation written but never confirmed to its caller (given up while its write, read-back,
            // clean-up or lease release hung) is cleaned up later by id, never left reserving USDT
            slot.giveUp = function () {
                if (slot.row && !slot.ok) orphan(slot.row);
                cb(gateErr('the USDT check took over ' + USDT_GATE_MAX_MS / 1000 + ' s and was given up; nothing was sent'));
            };
            // a step given up as hung never releases the lease: by then the next step of this context holds it
            var done = function (e) { if (slot.dead) return slot.release(), cb(e); M.usdtLockRelease(function () { slot.release(); cb(e); }); };
            sweepOrphans(function () {
            M.usdtLockAcquire(USDT_GATE_MAX_MS, function (won) {
                if (!won) return slot.release(), cb(gateErr('another AtomiX window is reserving USDT at this moment', 'busy'));
                usdtCovers(o, needRaw, row.hash, function (short) {
                    if (short) { var se = gateErr(short, 'short'); return done(se); }
                    if (slot.dead) return done(gateErr('the USDT check took over ' + USDT_GATE_MAX_MS / 1000 + ' s and was given up; nothing was reserved'));
                    row.created = lastGen = Math.max(_now(), lastGen + 1);   // ordering only (settle / lastTry read it)
                    // T2 (0.1.92): ownership is this unique id, never the timestamp (two contexts can mint one `created`)
                    // ponytail: Math.random ids, unique not secret (~100 bits); a CSPRNG id only if one is ever needed
                    row.resId = _now().toString(36) + '.' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
                    slot.row = { hash: row.hash, resId: row.resId };
                    DB.insertSwapIfAbsent(row, M.usdtLockHeldSql(), function (eW, mine) {
                        // N1: no durable row of THIS attempt → no lock. T3 (0.1.92): the write may have committed even
                        // when its read-back failed, and a step given up has a stale check: either way the row of THIS
                        // reservation (and only it: the unique id) is removed before the caller hears "nothing sent".
                        var why = eW ? eW.message : !mine ? 'a row for this hashlock exists, or the reserve step lost its lease'
                            : slot.dead ? 'the USDT check took over ' + USDT_GATE_MAX_MS / 1000 + ' s and was given up' : '';
                        if (!why) {
                            // F2: reserved. The caller hears it now; the lease is released after, so a release that hangs
                            // can no longer turn a made reservation into "nothing sent" with its row left behind
                            slot.ok = true; cb(null);
                            return M.usdtLockRelease(function () { slot.release(); });
                        }
                        cleanup(slot.row, function (eD) {
                            done(gateErr('the USDT reservation was not made (' + why + ')' + (eD ? '; its row could not be removed yet (' + eD.message + '), it is removed on the next reserve step' : '') + '; nothing was sent'));
                        });
                    });
                });
            });
            });
        });
    }
    /** F2: rows of reservations that were never confirmed, still to delete (by their unique id). Retried at the start of
     *  every reserve step of this context until the delete succeeds. ponytail: in memory; after a restart such a row is
     *  closed by settle's never-locked rule instead (it over-reserves meanwhile, never over-commits). */
    var orphans = [];
    function orphan(r) { if (!orphans.some(function (x) { return x.resId === r.resId; })) orphans.push(r); }
    /** 0.1.94 (fifth review, Later): an entry leaves the list only once its delete has succeeded, so a delete that
     *  hangs (and its step is given up) leaves it there for the next step. */
    function cleanup(r, cb) {
        orphan(r);
        AX.swapdb.deleteSwapIf(r.hash, r.resId, function (eD) {
            if (!eD) orphans = orphans.filter(function (x) { return x.resId !== r.resId; });
            cb(eD || null);
        });
    }
    function sweepOrphans(cb) { AX.flow.each(orphans.slice(), function (r, i, next) { cleanup(r, function () { next(); }); }, function () { cb(); }); }

    AX.ethops = { make: make, contractId: EH.contractId, NET: EH.NET,
        ensureAllowance: ensureAllowance, MAX_UINT: MAX_UINT, reserveUsdt: reserveUsdt, USDT_GATE_MAX_MS: USDT_GATE_MAX_MS,
        _setNow: function (fn) { _now = fn; }, _resetApprovals: function () { approvePending = {}; },
        _resetUsdtGate: function () { usdtQ = []; usdtHeld = null; orphans = []; } };
})(typeof globalThis !== 'undefined' ? globalThis : this);
