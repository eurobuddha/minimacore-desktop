/**
 * take — the buy-MxUSD handshake channel, a port of native SwapTake.java. When a taker buys MxUSD it generates the
 * hashlock, tells the maker FIRST (0.1.89; before that it locked USDT first), then locks USDT; the notice seals {to, from, hash} to the maker's comms identity and posts it as a
 * 1-nano coin (state[99]) to the currency's TAKE sentinel. The maker scans that address, opens the sealed message,
 * and uses the hashlock to find the USDT lock by deterministic contractId = sha256(hash) via getContract — no
 * eth_getLogs, so it works on free RPCs. The hashlock is NOT secret (already on-chain); the preimage is never sent.
 * This delivery is ESSENTIAL, not cosmetic: without the hashlock the maker cannot locate the taker's lock.
 * Requires AX.identity, AX.trading, AX.mds, AX.hex. Attaches to AX.take.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var ID = AX.identity, TR = AX.trading, M = AX.mds, H = AX.hex;

    /** The active currency's TAKE sentinel — distinct from the order-book + OTC channels. */
    function address() { return TR.active().takeAddr; }
    var HTLC = '1.3';
    /** What every message on this channel costs, in MINIMA, paid from the wallet the engine's commands reach. */
    var AMOUNT = '0.000000001';

    /** Taker → maker: seal the hashlock to the maker's publicId and post it to the take channel. cb(err, txpowid).
     *  0.1.89 (owner, 7 Dec 2026: the notice goes BEFORE the USDT lock): the taker locks only once this send was
     *  ACCEPTED, so its outcome is strict. err.notSent = true when nothing definitely went out (the node refused before
     *  signing, a guard, a failed build step); any other err is UNKNOWN — a pending:true (approval) reply included.
     *  R7 (review of 0.1.89): accepted = an explicit status:true, not pending, carrying a valid full TxPoW id
     *  (htlc.notAccepted); a success-shaped reply without one is UNKNOWN and locks nothing. cb(null, txpowid) only then.
     *  pin = { ids, sum, change } (a sweep part): sent from exactly that MINIMA coin (htlc.sendPinned) so parallel parts
     *  never pick the same coin; without a pin the node picks (`send`). */
    function send(me, makerPublicId, myPublicId, hash, cb, pin) {
        // htlc:'1.3' (review 7 Nov): this taker finds and claims a counter-leg at the HTLC v1.3 address too
        var blob = sealed(me, makerPublicId, { to: makerPublicId, from: myPublicId, hash: hash, htlc: HTLC });
        if (blob instanceof Error) { blob.message = 'take send: ' + blob.message; blob.notSent = true; return cb(blob); }
        if (pin) {
            return AX.htlc.sendPinned({ coinids: pin.ids, total: pin.sum, tokenId: '0x00', change: pin.change, state: { '99': '0x' + blob },
                outputs: [{ amount: AMOUNT, address: address(), storestate: true }] }, function (err, txpowid) {
                if (!err) return cb(null, txpowid);   // sendPinned answers success only with a valid full txpow id (R7)
                var e = new Error('take send: ' + err.message);
                e.notSent = !!(err.nothingBuilt || (err.step && String(err.message).indexOf('POSTED:') !== 0));
                cb(e);
            });
        }
        M.cmdR(sendCmd(blob), function (err, resp, raw) {
            var unk = err ? null : AX.htlc.notAccepted(resp, raw);
            if (!err && !unk) return cb(null, resp.txpowid);
            var e = new Error('take send: ' + (err ? err.message : unk.message));
            e.notSent = !!(err && AX.htlc.sendRefusal(raw));
            cb(e);
        });
    }

    /** Maker → taker on the same channel (native SwapTake.notice, 0.1.84): why a buy was not locked
     *  (state = retrying | declined). The taker accepts it only from the maker it notified, for its own swap; it
     *  never moves funds. cb(err). */
    function notice(me, takerPublicId, myPublicId, hash, state, reason, cb) {
        post(me, takerPublicId, { to: takerPublicId, from: myPublicId, hash: hash, notice: state, reason: cleanReason(reason) }, 'notice send: ', cb);
    }

    function post(me, toPublicId, obj, what, cb) {
        var blob = sealed(me, toPublicId, obj);
        if (blob instanceof Error) return cb(new Error(what + blob.message));
        M.cmdR(sendCmd(blob), function (err) { cb(err); });
    }
    function sealed(me, toPublicId, obj) {
        try { return ID.seal(me, toPublicId, H.utf8(JSON.stringify(obj))); } catch (e) { return e; }
    }
    function sendCmd(blob) { return 'send amount:' + AMOUNT + ' address:' + address() + ' tokenid:0x00 state:' + JSON.stringify({ '99': '0x' + blob }); }

    /** A notice reason as shown to a user: control chars → space, trimmed, at most 240 chars (native cleanReason). */
    function cleanReason(r) {
        var t = String(r == null ? '' : r).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
        return t.length > 240 ? t.substring(0, 240) : t;
    }

    AX.take = { address: address, send: send, notice: notice, cleanReason: cleanReason, HTLC: HTLC, AMOUNT: AMOUNT };
})(typeof globalThis !== 'undefined' ? globalThis : this);
