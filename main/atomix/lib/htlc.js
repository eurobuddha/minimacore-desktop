/**
 * htlc — the Minima-leg HTLC covenant constants + one-time setup + state helpers. Byte-identical to native
 * MinimaHtlc.java (a single changed script byte would change the address and break interop). Attaches to AX.htlc.
 * Requires AX.mds. The spends themselves (lock/claim/refund) are built in the engine (Phase 3/4).
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var M = AX.mds;

    // VERBATIM from native MinimaHtlc.HTLC_SCRIPT — do not reformat.
    var HTLC_SCRIPT =
        'LET version=1.2 LET owner=PREVSTATE(0) LET requestamount=PREVSTATE(1) LET requesttoken=PREVSTATE(2) ' +
        'LET timelock=PREVSTATE(3) LET counterparty=PREVSTATE(4) LET hash=PREVSTATE(5) LET ownerethkey=PREVSTATE(6) ' +
        'IF SIGNEDBY(owner) AND (@BLOCK GT timelock) THEN RETURN TRUE ENDIF LET secret=STATE(100) ' +
        'ASSERT SIGNEDBY(counterparty) AND (SHA2(secret) EQ hash) ASSERT STATE(101) EQ hash ' +
        'ASSERT STATE(102) EQ STRING(owner) ASSERT STATE(103) EQ STRING(counterparty) ' +
        'RETURN VERIFYOUT(@INPUT 0xFFEEDD9999 0.0001 @TOKENID TRUE)';

    var HTLC_ADDRESS = 'MxG080CRJB1D4NHGRYGNF7Q52FK7023UM3FUUPVD1W1WCQZSA8MDQ25982N842G';
    var HTLC_ADDRESS_HEX = '0x0CDCD61692F186EB0BBCFA289F438043F586FF7B3F6864193358E29166E8454A';   // the same address as the node reports it

    // SECURITY (review 7 Nov, HTLC v1.3 — mirror of APK 0.2.6/0.2.7): v1.2 plus ASSERT HEX(secret) EQ secret ASSERT
    // LEN(secret) EQ 32, before the secret is used. The HEX type check first: for a STRING, LEN counts characters while
    // SHA2 hashes UTF-8 bytes, so a 32-character, 48-byte string passed LEN alone (0.1.52); EQ across types throws. (The
    // refund branch above it is unchanged.) The maker's counter-leg of a USDT-paid take locks here, and
    // only for a taker whose handshake says htlc:'1.3'. Every scan, claim and refund covers BOTH addresses.
    // VERBATIM from native MinimaHtlc.HTLC_SCRIPT_V13 — do not reformat.
    var HTLC_SCRIPT_V13 =
        'LET version=1.3 LET owner=PREVSTATE(0) LET requestamount=PREVSTATE(1) LET requesttoken=PREVSTATE(2) ' +
        'LET timelock=PREVSTATE(3) LET counterparty=PREVSTATE(4) LET hash=PREVSTATE(5) LET ownerethkey=PREVSTATE(6) ' +
        'IF SIGNEDBY(owner) AND (@BLOCK GT timelock) THEN RETURN TRUE ENDIF LET secret=STATE(100) ' +
        'ASSERT HEX(secret) EQ secret ASSERT LEN(secret) EQ 32 ' +
        'ASSERT SIGNEDBY(counterparty) AND (SHA2(secret) EQ hash) ASSERT STATE(101) EQ hash ' +
        'ASSERT STATE(102) EQ STRING(owner) ASSERT STATE(103) EQ STRING(counterparty) ' +
        'RETURN VERIFYOUT(@INPUT 0xFFEEDD9999 0.0001 @TOKENID TRUE)';
    var HTLC_ADDRESS_V13 = 'MxG0832NN9BNMM4FG9JQWHANJ47R1Y723VK1KKA3R6WTT63Y6JSERYYEMT9PTA7';
    var HTLC_ADDRESS_V13_HEX = '0x62BDD2BBDAC47C133D4A2ABCC87D86A710FF40D28A1ECD2EF4C3A9A7C76EB575';
    /** Every covenant a swap lock can sit at (script, Mx address, 0x address). */
    var COVENANTS = [
        { script: HTLC_SCRIPT, mx: HTLC_ADDRESS, hex: HTLC_ADDRESS_HEX },
        { script: HTLC_SCRIPT_V13, mx: HTLC_ADDRESS_V13, hex: HTLC_ADDRESS_V13_HEX }
    ];
    var ADDRESSES = [HTLC_ADDRESS, HTLC_ADDRESS_V13];
    function isHtlcAddress(a) {
        var u = String(a || '').toUpperCase();
        for (var i = 0; i < COVENANTS.length; i++) if (u === COVENANTS[i].mx.toUpperCase() || u === COVENANTS[i].hex.toUpperCase()) return true;
        return false;
    }
    var NOTIFY = '0xFFEEDD9999';
    var NOTIFY_AMOUNT = '0.0001';
    var MINIMA_BLOCK_TIME = 50;                 // seconds
    var TIMELOCK_BLOCKS = 7200 / MINIMA_BLOCK_TIME;   // 144 — first Minima leg
    var CP_BLOCKS = 36;                         // second Minima leg (buy responder)
    var CP_BLOCKS_CHECK = 72;                   // responder half-window guard
    var TIMELOCK_SECS = 7200;                   // first ETH leg
    var CP_SECS = 1800;                         // second ETH leg
    // SECURITY (review 7 Nov): the initiator never reveals its secret into a counter-leg whose refund opens sooner
    var REVEAL_MIN_SECS = 600, REVEAL_MIN_BLOCKS = 12;
    // SECURITY (review 7 Nov, CRITICAL): v1.2 cannot require a 32-byte secret → makers decline ETH-first buys until HTLC v1.3
    var ETH_FIRST_PAUSED = true;
    var CP_SECS_CHECK = 3600;                   // responder half-window guard

    /** Register the covenant so its address resolves + reads coins, and pick/persist the swap identity key.
     *  setup(cb(err, {miniaddress, address, publickey})).
     *
     *  PERSISTED as of 0.1.19. It used to take a fresh `getaddress` every boot — but that is core
     *  Wallet.getDefaultAddress() → new Random().nextInt(numkeys), i.e. a RANDOM default key per call. So the
     *  published receiver key ROTATED on every service restart / page reload, and settle.js's claim discovery
     *  (isMyPublishKey on state[4]) then failed to recognise a counter-leg locked to the previous boot's key:
     *  swap stuck in CLAIMING, counterparty refunds at timeout and keeps the side we already paid. Native
     *  persists for exactly this reason ("the published maker key must stay constant").
     *
     *  Persisting reintroduces the orphan risk (a reseed makes the saved key unsignable), which is why the
     *  saved key is verified against the node's live key list here and the app HALTS on a mismatch
     *  (identitywatch) instead of silently re-picking. */
    function setup(cb) {
        ensureScript(function (err) {
            if (err) return cb(err);
            purgeStaleTxns();
            M.kvGet('swap_identity', '', function (raw) {
                var saved = null;
                try { saved = raw ? JSON.parse(raw) : null; } catch (e) { saved = null; }
                if (saved && saved.miniaddress && saved.publickey) {
                    // Adopt it either way — in-flight swaps must keep settling with the key they were made
                    // with — and let identitywatch halt new liabilities if the node does not own it.
                    loadKeys(function (e2, keys) {
                        if (!e2 && keys && keys.length && keys.indexOf(normKey(saved.publickey)) < 0)
                            MDS.log('[AtomiX] IDENTITY ORPHANED: node does not own saved swap key '
                                + saved.publickey + ' (' + keys.length + ' keys checked) — halting; reinstall required');
                        cb(null, saved);
                    });
                    return;
                }
                M.cmdR('getaddress', function (err2, a) {
                    if (err2) return cb(err2);
                    if (!a || !a.miniaddress) return cb(new Error('getaddress returned no address (node pending/locked?)'));
                    var info = { miniaddress: a.miniaddress, address: a.address, publickey: a.publickey };
                    M.kvSet('swap_identity', JSON.stringify(info), function () { cb(null, info); });
                });
            });
        });
    }

    /**
     * The covenant must be REGISTERED on the node — and not just once at boot. `txnbasics` looks each input's
     * script up in the wallet's script table and, when the row is missing, SILENTLY builds the witness without
     * the ScriptProof (core txnutils.setMMRandScripts, zExitOnFail=false); `txncheck` then reports
     * valid.scripts=false and the spend is never posted. Proven live 2026-09-15 on minimaCore Desktop: the node
     * lost its custom-script rows for 2h+, ~45 consecutive claims of a 5 mxUSDT counter-leg failed exactly so
     * (the Casino covenant alongside it: "signatures 1, mmrproofs 1, scripts 0"), and the counterparty refunded
     * at the timelock — 4.95 USDT lost. A node restart cured it only because every engine re-issues newscript
     * at boot. `newscript` is a non-atomic removeScript + addScript whose add can fail leaving NO row
     * (core newscript.java / Wallet.addScript), so: read the row by ADDRESS (the address is the script's hash, so
     * a row there IS the right script), re-register only when absent, and verify the address the node computed
     * — the Casino donor's verified-registration pattern. cb(err, registeredNow).
     */
    function ensureScript(cb) {
        var registered = false;
        AX.flow.each(COVENANTS, function (cv, i, next) {
            M.cmdR('scripts address:' + cv.mx, function (err, row) {
                if (!err && registeredAt(row, cv)) return next();   // a status:false / unknown address reads as absent
                registerOne(cv, function (e2) { if (e2) return cb(e2); registered = true; next(); });
            });
        }, function () { cb(null, registered); });
    }
    function registerScript(cb) {
        AX.flow.each(COVENANTS, function (cv, i, next) {
            registerOne(cv, function (e) { if (e) return cb(e); next(); });
        }, function () { cb(null); });
    }
    function registerOne(cv, cb) {
        M.cmdR('newscript trackall:false script:"' + cv.script + '"', function (err, resp) {
            if (err) return cb(err);
            if (!registeredAt(resp, cv)) return cb(new Error('covenant registration not confirmed by the node (newscript returned '
                + ((resp && (resp.miniaddress || resp.address)) || 'no address') + ', expected ' + cv.mx + ')'));
            cb(null);
        });
    }
    function registeredAt(row, cv) {
        if (!row) return false;
        cv = cv || COVENANTS[0];
        var mx = String(row.miniaddress || '').toUpperCase(), hex = String(row.address || '').toUpperCase();
        return mx === cv.mx.toUpperCase() || hex === cv.hex.toUpperCase();
    }
    /** Run one bounded coins query per HTLC address (each coinnotify-added first) and return all rows. A failed read
     *  of either address is an error, so a settlement scan never reads "none" from half a picture. */
    function acrossAddresses(build, cb) {
        var all = [], failed = null;
        AX.flow.each(ADDRESSES, function (a, i, next) {
            M.cmd('coinnotify action:add address:' + a, function () {
                M.cmdR(build(a), function (err, resp) {
                    if (err) { failed = err; return next(); }
                    // 0.1.78: a reply that is not a coin list is half a picture too, never "no coins"
                    if (!Array.isArray(resp)) { failed = new Error('coins: invalid reply from ' + a); return next(); }
                    for (var k = 0; k < resp.length; k++) all.push(resp[k]);
                    next();
                });
            });
        }, function () { cb(failed, failed ? [] : all); });
    }
    /** Run a build-and-post `attempt(done)` with the covenant verified first, and — if txncheck still says the
     *  witness carries no script for an input (err.code SCRIPT_MISSING: the row vanished between the read and
     *  txnbasics, or was never written) — re-register and rebuild ONCE, now, instead of surfacing the failure and
     *  waiting a retry window the counterparty's timelock may not allow. Nothing was posted on that path (the
     *  failure is txncheck's, before txnpost), so a rebuild is safe for the split-post lock as well. */
    function withScript(attempt, cb) {
        ensureScript(function (e) {
            if (e) return cb(e);
            attempt(function (err, res) {
                if (!err || err.code !== 'SCRIPT_MISSING') return cb(err, res);
                registerScript(function (e2) {
                    if (e2) { err.message += ' (re-registration failed: ' + e2.message + ')'; return cb(err); }
                    attempt(cb);
                });
            });
        });
    }
    /** Half-built `axswap_*` transactions a lost `txndelete` left in the node's workspace — a claim attempt whose
     *  RPC timed out mid-sequence (2026-09-15 left `axswap_1a0a6d682f2_15` behind). Nothing posted lives there (a
     *  posted transaction is in the mempool), so deleting is safe. Only ids older than an hour: the id embeds its
     *  creation time, and the other MDS context (the browser page also boots htlc) may be mid-sequence on a
     *  fresh one. Casino donor pattern (purgeStaleTxns). Best-effort, runs once per setup. */
    var STALE_TXN_MS = 60 * 60 * 1000;
    function purgeStaleTxns() {
        try {
            M.cmd('txnlist', function (r) {
                var arr = (r && r.status === true && Array.isArray(r.response)) ? r.response : [];
                for (var i = 0; i < arr.length; i++) {
                    var tid = (arr[i] && (arr[i].id || arr[i].txnid)) || '';
                    var m = /^axswap_([0-9a-f]+)_[0-9a-f]+$/.exec(String(tid));
                    if (!m) continue;
                    var made = parseInt(m[1], 16);
                    if (isFinite(made) && Date.now() - made > STALE_TXN_MS) M.cmd('txndelete id:' + tid, function () {});
                }
            });
        } catch (e) { /* housekeeping only — never let it fail a boot */ }
    }

    /** All 64 node default pubkeys (normalised UPPER, no 0x) for owner/refund matching. loadKeys(cb(err, [pk])). */
    function loadKeys(cb) {
        M.cmdR('keys action:list', function (err, r) {
            if (err) return cb(err);
            var keys = (r && r.keys) || r || [];
            var out = [];
            if (!Array.isArray(keys)) keys = [];                 // a string / odd reply is not a key list
            for (var i = 0; i < keys.length; i++) out.push(normKey(keys[i].publickey || keys[i]));
            // .total = the node's own key count; .complete = every key it says it has came back. IdentityWatch only
            // calls a key "not owned" from a COMPLETE list (a short reply once halted a healthy install)
            var total = r && r.total !== undefined && r.total !== null && isFinite(Number(r.total)) ? Number(r.total) : null;
            out.total = total;
            out.complete = out.length > 0 && (total === null || out.length >= total) &&
                out.every(function (k) { return /^[0-9A-F]+$/.test(k) && k.length >= 32; });
            cb(null, out);
        });
    }

    /** Node stores state hex UPPER-CASE and matches `state:` case-sensitively — normalise every filter/compare. */
    function normKey(v) { return String(v).replace(/^0x/i, '').toUpperCase(); }

    // ---- MA-19: command-injection guards (mirror of native MinimaHtlc.isHex/isDecimal, 2026-08) ----
    // Minima node commands are flat, space-separated key:value strings handed verbatim to the node, so a space
    // (or any non-hex byte) in a peer- or on-chain-sourced value would inject an extra command parameter into a
    // fund-moving command. Reject non-hex/non-decimal at every interpolation point. Real pubkeys, hashlocks,
    // coinids, token ids and ETH keys are ALWAYS hex, so these only ever reject malformed/hostile input.
    /** True iff v is a non-empty hex string (optional 0x prefix). */
    function isHex(v) {
        if (v == null) return false;
        var s = String(v);   // 0.1.61: never trimmed — the UNtrimmed value is what goes into the command
        if (s.indexOf('0x') === 0 || s.indexOf('0X') === 0) s = s.substring(2);
        return s.length > 0 && /^[0-9a-fA-F]+$/.test(s);
    }
    /** reqToken is a hex ETH token address OR the currency-agnostic literal 'minima' (the mxUSDT counter-leg
     *  marker — see responder.js). Both are OUR OWN values, never peer input; whitelist 'minima' so the guard
     *  does not reject every mxUSDT counter-leg lock (the native 0.1.35 regression this mirror must not repeat). */
    function isHexOrMinima(v) { return isHex(v) || (v != null && String(v).toLowerCase() === 'minima'); }
    /** True iff v is a plain non-negative decimal amount (no space/letter that could inject a parameter). */
    function isDecimal(v) { return v != null && /^[0-9]+(\.[0-9]+)?$/.test(String(v)); }

    /** Read a coin state value by port, handling both {"port":val} simplestate and [{port,data}] shapes.
     *  SECURITY (review 7 Nov, mirror of APK 0.2.8): fund-deciding scans ask for the ARRAY and this returns the FIRST
     *  entry for a port, the one KISS reads. A transaction can carry a port twice (proven on a -test chain) and
     *  simplestate's object keeps the LAST, so a lock could show this app one timelock/key while enforcing another. */
    function stateAt(coin, port) {
        var st = coin && coin.state;
        if (!st) return null;
        if (Array.isArray(st)) {
            for (var i = 0; i < st.length; i++) if (Number(st[i].port) === Number(port)) return st[i].data;
            return null;
        }
        var v = st[String(port)];
        return (v == null || v === '') ? null : v;
    }

    /** SECURITY (review 7 Nov, mirror of APK 0.2.9): can the HTLC script run on this lock at all? Its prelude reads ports
     *  0-6 and evaluates IF SIGNEDBY(owner) AND (@BLOCK GT timelock) on every path; KISS does not short-circuit AND,
     *  aborts on an absent port and throws on a non-HEX key or non-NUMBER timelock. Such a lock can be neither claimed
     *  nor refunded, so answering it with USDT loses the USDT. KISS types values from their text, as checked here. */
    function lockSpendable(coin) {
        for (var p = 0; p <= 6; p++) { var v = stateAt(coin, p); if (v == null || String(v) === '') return false; }
        return /^0x[0-9A-Fa-f]+$/.test(String(stateAt(coin, 0))) && /^[0-9]+$/.test(String(stateAt(coin, 3)))
            && /^0x[0-9A-Fa-f]+$/.test(String(stateAt(coin, 4))) && /^0x[0-9A-Fa-f]{64}$/.test(String(stateAt(coin, 5)));
    }

    // ---- Minima-leg operations (port of MinimaHtlc.java) ----

    /** Fresh 32-byte secret + its SHA2 (SHA256) hashlock, the same way the bridge does. cb(err, {secret, hash}). */
    function generateSecret(cb) {
        M.cmdR('random type:sha2', function (err, resp) {
            if (err) return cb(err);
            if (!resp) return cb(new Error('random returned nothing'));
            var secret = resp.random || '', hash = resp.hashed || '';
            if (!secret || !hash) return cb(new Error('random missing secret/hash'));
            cb(null, { secret: secret, hash: hash });
        });
    }

    /** FUND-SAFETY: verify a candidate preimage hashes (SHA2/SHA256 — the exact derivation generateSecret used, via
     *  the node's `hash type:sha2`) to `hash`. The NOTIFY sink is anyone-can-write and DB.insertSecret is
     *  first-write-wins, so a harvested preimage MUST be verified before it is pinned — otherwise a forged notify
     *  coin (or a fabricated ETH-contract tuple) poisons the secret store and permanently blocks the maker's claim.
     *  cb(err, boolean). */
    function verifyPreimage(secret, hash, cb) {
        if (!isHex(secret) || !isHex(hash)) return cb(null, false);
        M.cmdR('hash type:sha2 data:' + secret, function (err, resp) {
            if (err || !resp || !resp.hash) return cb(null, false);
            cb(null, normKey(resp.hash) === normKey(hash));
        });
    }

    /** Current chain tip block number. cb(err, block:int). */
    function currentBlock(cb) {
        M.cmdR('block', function (err, resp) { cb(err, err ? 0 : (resp ? Number(resp.block || 0) : 0)); });
    }

    /** Quantize a Minima-leg (mxUSDT) lock amount DOWN to the 6dp trade grain — the 1:1 grain vs the 6dp ERC20
     *  USDT counter-leg. Last-line guard that a >6dp amount can never reach the node as a sub-grain send. */
    function grain(amt) { try { return AX.dec.grain6(amt); } catch (e) { return amt; } }
    /** Grain only when the locked token is mxUSDT (the 6dp ERC20 pair); native MINIMA (0x00, 44dp) is left as-is. */
    function maybeGrain(amt, tokenId) {
        var usdt = AX.trading && AX.trading.USDT_TOKENID;
        return (usdt && String(tokenId).toLowerCase() === String(usdt).toLowerCase()) ? grain(amt) : amt;
    }

    /** The traded VALUE of a coin: mxUSDT is a coloured token whose `amount` is ~1e-37 underlying — the real value
     *  is `tokenamount`; native 0x00 has no `tokenamount` so `amount` IS the value. ALWAYS read through here. */
    function coinAmount(coin) {
        if (!coin) return '0';
        var ta = coin.tokenamount;
        if (ta != null && ta !== '') return String(ta);
        var a = coin.amount;
        return (a == null || a === '') ? '0' : String(a);
    }

    /**
     * LOCK: send a single coin to the HTLC with the 7 PREVSTATE fields (state 0-7). p = {amount, requestAmount,
     * reqToken, receiverPubkey, ownerEthKey, hashlock, timelockBlock, otc('TRUE'|'FALSE'), myPubkey, tokenId}.
     * Funds from ANY of my 64 default addresses (refund owner pinned via state[0]); grains when tokenId is mxUSDT.
     * cb(err, txpowid). NOTE: like native, a returned txpowid is the mempool id — NOT the eventual on-chain id.
     */
    /**
     * Port 253 of every new lock: the RECEIVER's simple address, RETURN SIGNEDBY(<port 4 key>) — mirror of native
     * MinimaHtlc 0.2.32. No contract reads it (v1.2/v1.3 read ports 0-6, and 100-103 at claim), so the HTLC address is
     * unchanged. A node keeps a coin and notices its spend when a state value equals an address it tracks, so the
     * receiver's node holds the lock as it is mined and sees the claim or refund (no phantom balance after a hand
     * import). The CLEAN address: nodes track a cleaned script (hex uppercased) and a counter-leg key read off the
     * Ethereum contract is lowercase. Never changes CP_BLOCKS / CP_SECS_CHECK.
     */
    var RECEIVER_ADDRESS_PORT = 253;
    /** cb(address | null), exactly once; null = the node cannot say, and the lock goes out in today's format. */
    function receiverAddress(pk, cb) {
        var done = false;
        M.cmdR('runscript script:"RETURN SIGNEDBY(' + pk + ')"', function (err, resp) {
            if (done) return; done = true;
            var a = (!err && resp && resp.clean && resp.clean.address) || '';
            cb(/^0x[0-9a-fA-F]{64}$/.test(a) ? a : null);
        });
    }

    /**
     * The node's own words when a `send` DEFINITELY posted nothing, else null (0.1.78). Strict: only the reply send.java
     * itself returns BEFORE it signs anything — {status:false, message:"Insufficient funds.. you only have X require:Y"}
     * or "Token script is not simple" — and nothing else. An exception reply (`error`: it can come from the 120 s mine,
     * after signing), a pending/approval reply (pending, pendinguid), a reply with any `response` (it may carry a
     * txpow), a reply that is not an object, and a lost reply are all UNKNOWN: the recorded row stays open.
     */
    function sendRefusal(raw) {
        if (!raw || typeof raw !== 'object' || raw.status !== false || raw.pending === true || raw.pendinguid != null || raw.response != null) return null;
        var m = typeof raw.message === 'string' ? raw.message.trim() : '';
        return m || null;
    }
    /** cb(err, txpowid, refusal): refusal = the node's own words when it DEFINITELY refused the send (sendRefusal);
     *  null whenever the outcome is unknown, and for the guards below (they are not the node's verdict). */
    function lock(p, cb) {
        // MA-19: reject non-hex/non-decimal before building the send (receiverPubkey comes from a peer order).
        if (!isHex(p.receiverPubkey)) return cb(new Error('lock: non-hex counterparty key'));
        if (!isHex(p.hashlock))       return cb(new Error('lock: non-hex hashlock'));
        if (!isHex(p.ownerEthKey))    return cb(new Error('lock: non-hex owner ETH key'));
        if (!isHexOrMinima(p.reqToken)) return cb(new Error('lock: bad request token'));
        if (!isDecimal(p.requestAmount)) return cb(new Error('lock: non-decimal request amount'));
        var amount = maybeGrain(p.amount, p.tokenId);
        if (!isDecimal(amount))       return cb(new Error('lock: non-decimal amount'));
        receiverAddress(p.receiverPubkey, function (receiverAddr) {
            var state = {
                '0': p.myPubkey, '1': p.requestAmount, '2': '[' + p.reqToken + ']', '3': p.timelockBlock,
                '4': p.receiverPubkey, '5': p.hashlock, '6': p.ownerEthKey, '7': p.otc
            };
            if (receiverAddr) state[String(RECEIVER_ADDRESS_PORT)] = receiverAddr;
            var send = 'send amount:' + amount + ' mine:true address:' + HTLC_ADDRESS +
                ' state:' + JSON.stringify(state) + ' tokenid:' + p.tokenId;
            M.cmdR(send, function (err, resp, raw) {
                if (err) return cb(err, '', sendRefusal(raw));
                cb(null, resp ? (resp.txpowid || '') : '', null);
            });
        });
    }

    /** Run a list of node commands in sequence; cb(err, lastResponse). A failing step short-circuits (the caller
     *  must txndelete on error — claim/refund do). Uses cmdR so status:false surfaces as a real error. */
    function runSeq(cmds, cb) {
        var last = null;
        AX.flow.each(cmds, function (c, i, next) {
            M.cmdR(c, function (e, resp, raw) {
                last = resp;
                var err = e || (c.indexOf('txncheck ') === 0 ? checkFailure(resp) : null);
                // The failing step + the node's verdict travel WITH the error: the caller txndeletes the
                // half-built transaction, so this is the only record of why it was refused.
                if (err && !err.step) { err.step = c.split(' ')[0]; if (raw !== undefined) err.reply = raw; }
                next(err);
            });
        }, function (err) { cb(err, last); });
    }
    /** Node-side transaction id. The counter is NOT decoration: Date.now() alone is millisecond-granular,
     *  so two settlement actions starting in the same millisecond produced the SAME id — their
     *  txninput/txnstate/txnsign commands then interleaved into ONE merged transaction which got posted.
     *  A corrupt spend, and a signature over content neither caller intended. Native uses nanoTime; this is
     *  the JS equivalent (same fix as pandapools/service.js). */
    var txnSeq = 0;
    function txnId() { return 'axswap_' + Math.floor(Date.now()).toString(16) + '_' + (++txnSeq).toString(16); }
    function deleteTxn(id) { M.cmd('txndelete id:' + id, function () {}); }

    /**
     * CLAIM: I am the receiver (state[4]) of a Minima HTLC coin — spend it revealing the secret. The notify coin
     * (0.0001 → NOTIFY) MUST be output 0 (the script's VERIFYOUT(@INPUT NOTIFY …)); ports 100-103 carry
     * secret/hash/[owner]/[receiver]; sign with the coin's receiver key (one of my 64 defaults). cb(err, txpowid).
     */
    function claim(coin, hash, secret, myAddress, cb) {
        var coinid = coin && coin.coinid;
        if (!coinid) return cb(new Error('claim: coin has no coinid'));   // never build a spend with an empty input
        var tokenid = coin.tokenid || '0x00';
        var amount = coinAmount(coin), owner = stateAt(coin, 0), receiver = stateAt(coin, 4);
        // MA-19: coinid/tokenid/owner/receiver come from a coin at the anyone-can-write shared HTLC address, and
        // secret is harvested from the anyone-can-write NOTIFY sink — reject non-hex/non-decimal before any command.
        if (!isHex(coinid) || !isHex(tokenid)) return cb(new Error('claim: non-hex coin id/token'));
        if (!isHex(owner) || !isHex(receiver)) return cb(new Error('claim: non-hex coin state key'));
        if (!isHex(secret) || !isHex(hash))    return cb(new Error('claim: non-hex secret/hash'));
        if (!isDecimal(amount))                return cb(new Error('claim: non-decimal coin amount'));
        var change = AX.dec.sub(amount, NOTIFY_AMOUNT);
        withScript(function (done) {
            var id = txnId();
            var seq = [
                'txncreate id:' + id,
                'txninput id:' + id + ' coinid:' + coinid,
                'txnoutput id:' + id + ' tokenid:' + tokenid + ' amount:' + NOTIFY_AMOUNT + ' address:' + NOTIFY
            ];
            // storestate:false (APK 0.1.97): only output 0, the notify, must keep state (VERIFYOUT ... TRUE); the coin paid to me
            // is a plain wallet coin, or stateless-only wallets (PandaPools, PandaDEX) cannot spend what the swap delivered
            if (AX.dec.gt0(change)) seq.push('txnoutput id:' + id + ' tokenid:' + tokenid + ' amount:' + change + ' address:' + myAddress + ' storestate:false');
            seq.push('txnstate id:' + id + ' port:100 value:' + secret);
            seq.push('txnstate id:' + id + ' port:101 value:' + hash);
            seq.push('txnstate id:' + id + ' port:102 value:[' + owner + ']');
            seq.push('txnstate id:' + id + ' port:103 value:[' + receiver + ']');
            seq.push('txnsign id:' + id + ' publickey:' + receiver);
            seq.push('txnbasics id:' + id, 'txncheck id:' + id);
            seq.push('txnpost id:' + id + ' mine:true txndelete:true');
            runSeq(seq, function (err, last) { if (err) { deleteTxn(id); return done(err); } done(null, txpowOf(last)); });
        }, cb);
    }

    var MX_ADDRESS = /^Mx[0-9A-Z]{20,80}$/;
    /** cb(address|null, why): a fresh `getaddress` read on the command channel every send and lock uses — a default
     *  key of the node's wallet RIGHT NOW, in the Mx form `txnoutput address:` and the faucet both take. null (with
     *  the reason) when it cannot be read or the reply is not a plain Mx address. Exactly once; a cmdR that THROWS
     *  reports an error, a throw from inside cb is not swallowed. (0.1.81: moved here from engine.js.) */
    function nodeAddress(cb) {
        var called = false;
        function done(e, a) {
            if (called) return; called = true;
            var mx = !e && a && typeof a.miniaddress === 'string' ? a.miniaddress : '';
            if (MX_ADDRESS.test(mx)) return cb(mx, null);
            cb(null, e ? e.message : 'the reply carried no Mx address');
        }
        try { M.cmdR('getaddress', done); } catch (e) { if (called) throw e; done(e); }
    }

    /**
     * LOCK from MULTIPLE pinned coins (combined) — the responder counter-leg for a deal larger than any single
     * coin, and every sell-sweep part. One txninput per coinid, one HTLC output (grained amount), change → an address
     * of the node's wallet RIGHT NOW. The broadcast (txnpost) is SPLIT from the build so a build failure PROVABLY
     * didn't broadcast (retryable) while a txnpost failure MAY have landed with a lost response → tagged "POSTED:" so
     * the caller must NOT retry (no on-chain hash-uniqueness on the MxUSD leg → a retry would double-lock).
     * p = { coinids, totalSelected, amount, requestAmount, reqToken, receiverPubkey, ownerEthKey, hashlock, timelockBlock,
     * otc, myPubkey, tokenId, nodeChange? }. cb(err, txpowid).
     * 0.1.81 CHANGE: never a caller's persisted address (the swap identity is adopted even when the node no longer owns
     * its key, and coin selection is largest-first, so a small take sent almost a whole coin to an unowned address).
     * When there is change it goes to p.nodeChange — an address the caller read from the node for THIS operation
     * (nodeAddress), re-validated here — else to a fresh nodeAddress read. Any other field (myAddress) is ignored.
     * Every error raised before txncreate carries err.nothingBuilt = true (no command of the transaction was sent):
     * the guards, the change-address read, the covenant check. A build step failure carries err.step; txnpost "POSTED:".
     */
    function lockFromCoins(p, cb0) {
        var building = false;
        function cb(err, res) { if (err && !building) err.nothingBuilt = true; cb0(err, res); }
        if (!p.coinids || !p.coinids.length) return cb(new Error('no coins to lock'));
        // MA-19: receiverPubkey can come from an on-chain event / peer order; reqToken is 'minima' on the mxUSDT
        // counter-leg (whitelisted); each coinid pins an input. Reject non-hex/non-decimal before any txn command.
        if (!isHex(p.receiverPubkey)) return cb(new Error('lock: non-hex counterparty key'));
        if (!isHex(p.hashlock))       return cb(new Error('lock: non-hex hashlock'));
        if (!isHex(p.ownerEthKey))    return cb(new Error('lock: non-hex owner ETH key'));
        if (!isHexOrMinima(p.reqToken)) return cb(new Error('lock: bad request token'));
        if (!isDecimal(p.requestAmount)) return cb(new Error('lock: non-decimal request amount'));
        for (var ci = 0; ci < p.coinids.length; ci++) if (!isHex(p.coinids[ci])) return cb(new Error('lock: non-hex coinid'));
        var amount = maybeGrain(p.amount, p.tokenId), change = AX.dec.sub(p.totalSelected, amount);
        if (!isDecimal(amount)) return cb(new Error('lock: non-decimal amount'));
        var hasChange = AX.dec.gt0(change);
        if (hasChange && !isDecimal(change)) return cb(new Error('lock: non-decimal change'));
        if (hasChange && p.nodeChange != null && !MX_ADDRESS.test(String(p.nodeChange))) return cb(new Error('lock: the change address is not a plain Mx address, so nothing was built'));
        (!hasChange || p.nodeChange != null ? function (k) { k(p.nodeChange || null, null); } : nodeAddress)(function (changeAddr, why) {
        if (hasChange && !changeAddr) return cb(new Error('lock: the wallet\'s own address for the change could not be read (' + why + '), so nothing was built'));
        receiverAddress(p.receiverPubkey, function (receiverAddr) {
        withScript(function (done) {
            building = true;   // the next command is txncreate: from here an error is a build step's (err.step) or POSTED:
            var id = txnId(), seq = ['txncreate id:' + id];
            for (var i = 0; i < p.coinids.length; i++) seq.push('txninput id:' + id + ' coinid:' + p.coinids[i]);
            seq.push('txnstate id:' + id + ' port:0 value:' + p.myPubkey);
            seq.push('txnstate id:' + id + ' port:1 value:' + p.requestAmount);
            seq.push('txnstate id:' + id + ' port:2 value:[' + p.reqToken + ']');
            seq.push('txnstate id:' + id + ' port:3 value:' + p.timelockBlock);
            seq.push('txnstate id:' + id + ' port:4 value:' + p.receiverPubkey);
            seq.push('txnstate id:' + id + ' port:5 value:' + p.hashlock);
            seq.push('txnstate id:' + id + ' port:6 value:' + p.ownerEthKey);
            seq.push('txnstate id:' + id + ' port:7 value:' + p.otc);
            if (receiverAddr) seq.push('txnstate id:' + id + ' port:' + RECEIVER_ADDRESS_PORT + ' value:' + receiverAddr);
            seq.push('txnoutput id:' + id + ' amount:' + amount + ' address:' + (p.htlc13 ? HTLC_ADDRESS_V13 : HTLC_ADDRESS) + ' tokenid:' + p.tokenId + ' storestate:true');
            if (hasChange) seq.push('txnoutput id:' + id + ' amount:' + change + ' address:' + changeAddr + ' tokenid:' + p.tokenId + ' storestate:false');
            seq.push('txnsign id:' + id + ' publickey:auto');
            seq.push('txnbasics id:' + id, 'txncheck id:' + id);
            runSeq(seq, function (err) {
                if (err) { deleteTxn(id); return done(err); }
                M.cmdR('txnpost id:' + id + ' mine:true txndelete:true', function (pe, resp, raw) {
                    // 0.1.89: for a sweep part (p.pendingIsUnknown) a post the node only queued for approval is unknown, never success
                    if (!pe && p.pendingIsUnknown) pe = notAccepted(resp, raw);   // R7: and no valid full txpow id is unknown too
                    if (pe) { deleteTxn(id); return done(new Error('POSTED:' + pe.message)); }   // may have broadcast → NEVER retry
                    done(null, txpowOf(resp));
                });
            });
        }, cb);
        });
        });
    }

    /**
     * 0.1.89 (sweeps): a plain wallet send from EXACTLY these whole coins — the sell sweep's coin split (one exact coin
     * per part, to the node's own address) and a buy part's take notice (its own MINIMA coin). Nothing else may spend
     * them meanwhile because the sweep pins them, and the node picks nothing.
     * p = { coinids, total, tokenId, outputs: [{ amount, address, storestate }], state: { port: value } | null, change }.
     * change = an Mx address the caller read from the node for THIS sweep (nodeAddress), required when there is change.
     * cb(err, txpowid). Outcome classes, as lockFromCoins: err.nothingBuilt = no command of the transaction was sent;
     * err.step = a build step failed (runSeq already stopped, the half-built transaction is deleted): definitely not
     * posted; "POSTED:" = the post MAY have gone out. A txnpost answered pending:true (a vault-locked node queued it for
     * approval) is "POSTED:" too — an unknown outcome, never success (mdsw.cmdR alone would call it accepted).
     */
    function sendPinned(p, cb0) {
        var building = false;
        function cb(err, res) { if (err && !building) err.nothingBuilt = true; cb0(err, res); }
        if (!p || !p.coinids || !p.coinids.length) return cb(new Error('no coins to send from'));
        if (!isHex(p.tokenId)) return cb(new Error('send: invalid token'));
        for (var ci = 0; ci < p.coinids.length; ci++) if (!isHex(p.coinids[ci])) return cb(new Error('send: non-hex coinid'));
        if (!isDecimal(p.total) || !p.outputs || !p.outputs.length) return cb(new Error('send: nothing to send'));
        var out = '0', k;
        for (k = 0; k < p.outputs.length; k++) {
            var o = p.outputs[k];
            if (!isDecimal(o.amount) || !AX.dec.gt0(o.amount)) return cb(new Error('send: non-decimal amount'));
            // an Mx address (the node's own) or a 0x sentinel (the TAKE channel's address is hex: trading.js takeAddr)
            if (!MX_ADDRESS.test(String(o.address || '')) && !/^0x[0-9A-Fa-f]{2,128}$/.test(String(o.address || ''))) return cb(new Error('send: the address is not a plain Mx or 0x address'));
            out = AX.dec.sub(out, AX.dec.sub('0', o.amount));
        }
        var change = AX.dec.sub(p.total, out);
        if (change.charAt(0) === '-') return cb(new Error('send: the coins hold ' + p.total + ', the outputs need ' + out));
        var hasChange = AX.dec.gt0(change);
        if (hasChange && !MX_ADDRESS.test(String(p.change || ''))) return cb(new Error('send: the wallet\'s own address for the change is missing, so nothing was built'));
        for (var port in (p.state || {})) if (!/^[0-9]{1,3}$/.test(port) || !isHex(p.state[port])) return cb(new Error('send: invalid state'));
        building = true;
        var id = txnId(), seq = ['txncreate id:' + id];
        for (k = 0; k < p.coinids.length; k++) seq.push('txninput id:' + id + ' coinid:' + p.coinids[k]);
        for (port in (p.state || {})) seq.push('txnstate id:' + id + ' port:' + port + ' value:' + p.state[port]);
        p.outputs.forEach(function (o) {
            seq.push('txnoutput id:' + id + ' amount:' + o.amount + ' address:' + o.address + ' tokenid:' + p.tokenId + ' storestate:' + (o.storestate ? 'true' : 'false'));
        });
        if (hasChange) seq.push('txnoutput id:' + id + ' amount:' + change + ' address:' + p.change + ' tokenid:' + p.tokenId + ' storestate:false');
        seq.push('txnsign id:' + id + ' publickey:auto');
        seq.push('txnbasics id:' + id, 'txncheck id:' + id);
        runSeq(seq, function (err) {
            if (err) { deleteTxn(id); return cb(err); }
            M.cmdR('txnpost id:' + id + ' mine:true txndelete:true', function (pe, resp, raw) {
                if (!pe) pe = notAccepted(resp, raw);   // R7: accepted = status:true, not pending, a valid full txpow id
                if (pe) { deleteTxn(id); return cb(new Error('POSTED:' + pe.message)); }
                cb(null, txpowOf(resp));
            });
        });
    }

    // Native 0.1.46–0.1.52: fresh balance preflight, strict validation and compact bounded wallet reads.
    function tokenBalance(tokenId, cb) {
        if (!isHex(tokenId)) return cb(new Error('balance: invalid token'));
        M.cmdR('balance tokenid:' + tokenId, function (err, response, raw) {
            if (err) return cb(err);
            if (!raw || raw.status !== true) return cb(new Error('balance: no successful node reply'));
            var b = response;
            if (Array.isArray(b)) {
                if (!b.length) return cb(null, { coins: 0, sendable: '0', confirmed: '0', unconfirmed: '0' });
                if (b.length !== 1) return cb(new Error('balance: unexpected token rows'));
                b = b[0];
            }
            var count = b && b.coins;
            if (!b || !/^[0-9]+(?:\.0+)?$/.test(String(count)) || Number(count) > 2147483647
                    || !isDecimal(b.sendable) || !isDecimal(b.confirmed) || !isDecimal(b.unconfirmed)
                    || (b.tokenid && String(b.tokenid).toLowerCase() !== String(tokenId).toLowerCase()))
                return cb(new Error('balance: invalid token summary'));
            cb(null, { coins: Number(count), sendable: String(b.sendable), confirmed: String(b.confirmed), unconfirmed: String(b.unconfirmed) });
        });
    }
    function guardedCoins(tokenId, command, cb) {
        tokenBalance(tokenId, function (err, b) {
            if (err) return cb(err);
            var cap = String(tokenId).toLowerCase() === '0x00' ? 200 : 53;
            if (b.coins > cap) return cb(new Error('TOO_MANY_COINS: ' + b.coins + ' coins; safe read limit ' + cap
                + '. Consolidate a small batch in your node wallet, wait for confirmation, then retry.'), null, b);
            if (!b.coins) return cb(null, []);
            M.cmdR(command, function (e, rows) {
                if (e) return cb(e);
                if (!Array.isArray(rows)) return cb(new Error('coins: invalid reply'));
                cb(null, rows);
            });
        });
    }
    function myFreeCoins(tokenId, cb) {
        guardedCoins(tokenId, 'coins relevant:true sendable:true tokenid:' + tokenId + ' coinage:1 checkmempool:true', cb);
    }
    /** 0.1.79: the coins a lock may pin RIGHT NOW — mine, simple-address, at least 3 blocks deep (the node spends nothing
     *  younger, GlobalParams.MINIMA_CONFIRM_DEPTH) and not already spent by a transaction in the mempool. */
    function mySpendableCoins(tokenId, cb) {
        guardedCoins(tokenId, 'coins relevant:true sendable:true tokenid:' + tokenId + ' coinage:3 checkmempool:true', cb);
    }
    function myRelevantCoins(tokenId, cb) {
        guardedCoins(tokenId, 'coins relevant:true tokenid:' + tokenId + ' simplestate:true', cb);
    }
    function flag(o, key) { var v = o && o[key]; return v === true || v === 1 || (typeof v === 'string' && /^(true|1)$/i.test(v.trim())); }
    // PandaPools TxPost.checkFailure, also used by native MinimaHtlc. Proofs are built once, never auto-posted twice.
    function checkFailure(r) {
        var v = r && r.valid, err = null;
        if (!flag(v, 'mmrproofs')) err = new Error('Input spent or invalid proof. Nothing was posted.');
        else if (!flag(r, 'validamounts')) err = new Error('Amounts do not balance. Nothing was posted.');
        else if (!flag(v, 'scripts')) {
            // txncheck counts the witness's scripts and the inputs separately. Fewer scripts than inputs means
            // txnbasics found no script row for an input's address and left the ScriptProof out — the contract
            // was never RUN, and only re-registering the covenant can fix it (see ensureScript). A genuine
            // contract FALSE carries a script per address. (Several inputs at ONE wallet address share a proof,
            // so a real rejection of such a lock reads as missing once; the single rebuild then reports it.)
            var ins = Number(r && r.inputs), scr = Number(r && r.scripts);
            if (isFinite(ins) && isFinite(scr) && scr < ins) {
                err = new Error('script proof missing — the node has no script row for the covenant address. Nothing was posted.');
                err.code = 'SCRIPT_MISSING';
            } else err = new Error('Contract rejected the transaction. Nothing was posted.');
        }
        else if (!flag(v, 'basic') || !flag(r, 'allsignaturesvalid') || !flag(r, 'validtransaction'))
            err = new Error('Transaction/signature validation failed. Nothing was posted.');
        if (err) err.detail = { valid: v, inputs: r && r.inputs, scripts: r && r.scripts, validamounts: r && r.validamounts,
            allsignaturesvalid: r && r.allsignaturesvalid, validtransaction: r && r.validtransaction };
        return err;
    }
    function confirmationDepth(txpowid, cb) {
        if (!/^0x[0-9a-f]{64}$/i.test(String(txpowid))) return cb(new Error('Invalid TxPoW identifier'));
        M.cmdR('txpow onchain:' + txpowid, function (e, r, raw) {
            if (e) return cb(e);
            var d = r && r.confirmations;
            cb(null, raw && raw.status === true && flag(r, 'found') && /^[0-9]+$/.test(String(d))
                && Number(d) <= 2147483647 ? Number(d) : -1);
        });
    }

    // (splitCoins removed — native dropped ladder coin pre-splitting: the responder locks by COMBINING coins
    //  (lockFromCoins multi-input), so ladder readiness is a publish-time BACKING CLAMP (maker.clampAsks), not
    //  a background split. See PARITY.md "ladder backing clamp".)

    /** ALL open HTLC coins of the ACTIVE token (the network-wide market feed — native scanAllHtlcCoins).
     *  Bounded depth: the HTLC address is a shared, potentially heavy sink. cb(err, arr). */
    function scanAllHtlcCoins(coinageMin, depth, cb) {
        var tok = AX.trading.active().tokenId;
        acrossAddresses(function (a) {
            return 'coins coinage:' + coinageMin + ' tokenid:' + tok + ' depth:' + depth + ' address:' + a;
        }, cb);
    }

    /** REFUND: owner (state[0]) reclaims the whole coin after the timelock; sign with the owner key. cb(err, txpowid). */
    function refund(coin, myAddress, cb) {
        var coinid = coin && coin.coinid;
        if (!coinid) return cb(new Error('refund: coin has no coinid'));
        var tokenid = coin.tokenid || '0x00';
        var amount = coinAmount(coin), owner = stateAt(coin, 0);
        // MA-19: coinid/tokenid/owner/amount come from a coin at the anyone-can-write shared HTLC address.
        if (!isHex(coinid) || !isHex(tokenid)) return cb(new Error('refund: non-hex coin id/token'));
        if (!isHex(owner))     return cb(new Error('refund: non-hex owner key'));
        if (!isDecimal(amount)) return cb(new Error('refund: non-decimal coin amount'));
        withScript(function (done) {
            var id = txnId();
            var seq = [
                'txncreate id:' + id,
                'txninput id:' + id + ' coinid:' + coinid,
                'txnoutput id:' + id + ' tokenid:' + tokenid + ' amount:' + amount + ' address:' + myAddress + ' storestate:false',   // a plain wallet coin back
                'txnsign id:' + id + ' publickey:' + owner,
                'txnbasics id:' + id, 'txncheck id:' + id,
                'txnpost id:' + id + ' mine:true txndelete:true'
            ];
            runSeq(seq, function (err, last) { if (err) { deleteTxn(id); return done(err); } done(null, txpowOf(last)); });
        }, cb);
    }
    function txpowOf(resp) { return resp ? (resp.txpowid || '') : ''; }
    /** R7 (review of 0.1.89): a post or send counts as ACCEPTED only on an explicit status:true that is not pending:true
     *  and carries a valid full TxPoW id (0x + 64 hex). null = accepted; otherwise the error saying why its outcome is
     *  UNKNOWN (never "nothing went out": a success-shaped reply may still have broadcast). */
    var TXPOW_ID = /^0x[0-9A-Fa-f]{64}$/;
    function notAccepted(resp, raw) {
        if (raw && raw.pending === true) return new Error('the node queued it for approval (pending) — its outcome is unknown');
        if (!raw || raw.status !== true) return new Error('the node gave no clear success — its outcome is unknown');
        if (!TXPOW_ID.test(String(txpowOf(resp)))) return new Error('the node answered without a valid txpow id (' + JSON.stringify(txpowOf(resp)) + ') — its outcome is unknown');
        return null;
    }

    // ---- settlement scans (coinnotify-add a shared address FIRST, then a bounded state-filtered read) ----

    function scanState(value, coinageMin, depth, cb, megammr) {
        if (!isHex(value)) return cb(new Error('scan: non-hex state value'));   // MA-19: value is interpolated into the coins command
        // SETTLEMENT scan: NO tokenid filter — the state: value (a unique hashlock or my pubkey) already scopes the
        // reply, and dropping the token filter lets a claim/refund find an in-flight coin in EITHER currency.
        acrossAddresses(function (a) {
            return 'coins coinage:' + coinageMin + ' state:' + normKey(value) +
                ' address:' + a + ' depth:' + depth + (megammr ? ' megammr:true' : '');
        }, cb);
    }
    /** Open HTLC coins for one hashlock (state[5]). */
    function scanByHash(hash, coinageMin, depth, cb) { scanState(hash, coinageMin, depth, cb); }
    /** As scanByHash, but also asks the node to fall through into the MegaMMR once the TxPoW tree runs out.
     *  `coins` downgrades this itself (coins.java: checkmegammr = GeneralParams.IS_MEGAMMR), so a node not run
     *  with -megammr silently ignores it. On a MegaMMR node a coin I locked stays findable at ANY age — the only
     *  way to refund a lock older than the ~1024-block tree. Used by the expired-refund sweep. */
    function scanByHashDeep(hash, coinageMin, depth, cb) { scanState(hash, coinageMin, depth, cb, true); }
    /** Open HTLC coins carrying MY key — owner state[0] (coins I locked) or receiver state[4] (locked to me). */
    function scanByKey(myPubkey, coinageMin, depth, cb) { scanState(myPubkey, coinageMin, depth, cb); }

    /** Find the revealed-secret notify coin for ONE hashlock (a claim writes the hash to state[101]). The notify
     *  address is a SHARED global sink, so we coinnotify-add it then filter by state:<hash> (else a busy mainnet
     *  could return a multi-MB reply). cb(err, arr). */
    function scanNotifySecret(hash, depth, cb) {
        M.cmd('coinnotify action:add address:' + NOTIFY, function () {
            M.cmdR('coins depth:' + depth + ' state:' + normKey(hash) + ' address:' + NOTIFY,
                function (err, resp) { cb(err, (!err && Array.isArray(resp)) ? resp : []); });
        });
    }

    AX.htlc = {
        SCRIPT: HTLC_SCRIPT, ADDRESS: HTLC_ADDRESS, SCRIPT_V13: HTLC_SCRIPT_V13, ADDRESS_V13: HTLC_ADDRESS_V13,
        ADDRESS_V13_HEX: HTLC_ADDRESS_V13_HEX, ADDRESSES: ADDRESSES, isHtlcAddress: isHtlcAddress, NOTIFY: NOTIFY, NOTIFY_AMOUNT: NOTIFY_AMOUNT,
        MINIMA_BLOCK_TIME: MINIMA_BLOCK_TIME, TIMELOCK_BLOCKS: TIMELOCK_BLOCKS, CP_BLOCKS: CP_BLOCKS,
        CP_BLOCKS_CHECK: CP_BLOCKS_CHECK, TIMELOCK_SECS: TIMELOCK_SECS, CP_SECS: CP_SECS, CP_SECS_CHECK: CP_SECS_CHECK, REVEAL_MIN_SECS: REVEAL_MIN_SECS, REVEAL_MIN_BLOCKS: REVEAL_MIN_BLOCKS, ETH_FIRST_PAUSED: ETH_FIRST_PAUSED,
        setup: setup, ensureScript: ensureScript, purgeStaleTxns: purgeStaleTxns, ADDRESS_HEX: HTLC_ADDRESS_HEX,
        loadKeys: loadKeys, normKey: normKey, stateAt: stateAt, lockSpendable: lockSpendable,
        isHex: isHex, isHexOrMinima: isHexOrMinima, isDecimal: isDecimal,
        generateSecret: generateSecret, verifyPreimage: verifyPreimage, currentBlock: currentBlock, grain: grain, maybeGrain: maybeGrain,
        tokenBalance: tokenBalance, myRelevantCoins: myRelevantCoins, confirmationDepth: confirmationDepth,
        coinAmount: coinAmount, lock: lock, sendRefusal: sendRefusal, lockFromCoins: lockFromCoins, sendPinned: sendPinned, nodeAddress: nodeAddress, MX_ADDRESS: MX_ADDRESS, myFreeCoins: myFreeCoins, mySpendableCoins: mySpendableCoins,
        claim: claim, refund: refund, scanByHash: scanByHash, scanByHashDeep: scanByHashDeep,
        scanByKey: scanByKey, scanNotifySecret: scanNotifySecret,
        scanAllHtlcCoins: scanAllHtlcCoins,
        notAccepted: notAccepted, TXPOW_ID: TXPOW_ID,
        _txnId: txnId          // exported for the uniqueness test only
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
