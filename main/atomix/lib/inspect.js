/**
 * inspect — the "Swap status" live report, a faithful port of native SwapEngine.inspect/reportInspection.
 * buildReport is PURE (all chain reads happen in the caller) so the plain-language lines are unit-testable;
 * statusDetail/statusLabel are the Activity-card copy (native MainActivity). Requires AX.htlc (coinAmount/
 * stateAt), AX.dec. Attaches to AX.inspect.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var H = AX.htlc, D = AX.dec;

    /** Plain-language description of where a swap is, so "waiting" isn't ambiguous (native statusDetail). */
    function statusDetail(s) {
        var initiator = s.role === 'INITIATOR';
        switch (s.status) {
            case 'STARTED': return 'Locked your ' + s.sellamount + ' ' + tok(s.selltoken) + ' — waiting for the counterparty to lock their side.';
            case 'LOCKED': return initiator ? 'Counterparty locked — claiming your funds next.'
                : 'You locked your side — waiting for the counterparty to reveal the secret.';
            case 'CLAIMING': return s.lastFail
                ? 'Claim FAILING — ' + s.lastFail + ' Retrying automatically.'   // the newest *_FAILED event's reason, if the host projects it
                : 'Counterparty locked — claiming your ' + s.buyamount + ' ' + tok(s.buytoken) + ' now.';
            case 'COMPLETE': return 'Done — received ' + s.buyamount + ' ' + tok(s.buytoken) + '.';
            case 'REFUNDED': return 'Timed out — your ' + s.sellamount + ' ' + tok(s.selltoken) + ' was refunded.';
            case 'ERROR': return s.neverLocked != null ? neverLockedText(s.neverLocked)   // 0.1.78: nothing to refund, say why
                : 'Failed — ' + (s.lastFail || 'see the Check report.');   // a leg lost; the SWAP_LOST / *_FAILED note says how
            default: return '';
        }
    }
    function tok(t) { return (typeof t === 'string' && t && AX.trading) ? AX.trading.labelForToken(t) : t; }
    /** The evidence note of a lock that never landed (ETH_NEVER_LOCKED, either chain), or null. events = [{event, note}]. */
    function neverLockedNote(events) {
        for (var i = 0; i < (events || []).length; i++) if (events[i] && events[i].event === 'ETH_NEVER_LOCKED') return String(events[i].note || '');
        return null;
    }
    function neverLockedText(note) {
        return 'Never locked — nothing was locked, so there is nothing to refund.' + (note ? ' Why: ' + note + (/[.!?]$/.test(note) ? '' : '.') : '');
    }

    /**
     * Compose the report lines. facts = {
     *   swap: {status, role, direction, sellAmount, sellToken, buyAmount, buyToken, myTimelock, contractId},
     *   block: int|-1, secretKnown: bool,
     *   myMin: coin|null, cpMin: coin|null,                    // my locked coin / coin locked to me (hash-matched)
     *   gc: Contract|null, gcChecked: bool,                    // ETH getContract result (when relevant)
     *   myEthStillLocked: bool|null,                           // canCollect(my contractId), BUY direction
     *   events: [{note}], usdtDecimals: fn(tokenAddr)→dp
     * } → [lines]. Strings are native-verbatim (mxUSDT literals follow the swap's own labels).
     */
    /** The recorded-transaction line, printed on EVERY report — above all when there is nothing to print. The
     *  swap row and secret are saved BEFORE the lock is broadcast so a lost reply cannot strand a claimable leg;
     *  the cost is that a row also exists when the broadcast never happened, and only a successful post writes
     *  an event carrying a txpow id. So "no recorded transaction" is the evidence, not the lack of it. The old
     *  report said "check the recorded transaction" and then printed nothing (native parity: atomix 0.1.61). */
    function recordedTxnSummary(count) {
        if (count > 0) return '• Recorded transactions: ' + count + ' (listed above).';
        return '• Recorded transactions: NONE. This row was saved before its broadcast and no transaction id was '
            + 'ever returned — so the leg was almost certainly never posted to the chain. Nothing is locked and '
            + 'nothing needs refunding; the row is closed as never locked about an hour after its refund block.';
    }

    function buildReport(f) {
        var s = {}, L = [], k;
        for (k in f.swap) s[k] = f.swap[k];
        s.sellToken = tok(s.sellToken); s.buyToken = tok(s.buyToken);   // rows on disk may say the legacy "mxUSDT"
        var sell = !!s.myLegIsMinima;
        L.push((sell ? 'Sell ' : 'Buy ') + s.sellAmount + ' ' + s.sellToken + ' → ' + s.buyAmount + ' ' + s.buyToken
            + '  ·  ' + String(s.status).toLowerCase());

        // ---- my leg ----
        var never = neverLockedNote(f.events);
        if (never != null) L.push('• Your ' + s.sellAmount + ' ' + s.sellToken + ': NEVER LOCKED — ' + neverLockedText(never));
        else if (s.myLegIsMinima) {
            if (f.minimaError) { L.push('• Your Minima leg: UNKNOWN — ' + f.minimaError); }
            else if (f.myMin) {
                var tl = Number(H.stateAt(f.myMin, 3)) || 0;
                L.push('• Your ' + s.sellAmount + ' ' + s.sellToken + ': LOCKED — refundable at block ' + tl
                    + (f.block > 0 ? ' (~' + Math.max(0, Math.round((tl - f.block) * 50 / 60)) + ' min)' : ''));
            } else {
                // Never render an empty bounded scan as a verdict. The lookup reaches a fixed number of
                // blocks back, so a lock that is simply OLD returns nothing while sitting perfectly unspent
                // on chain — live 2026-10-01, a 1,304-block-old lock whose owner was told it was spent.
                // Say which case it is and what happens next. (native 0.1.68)
                L.push('• Your ' + s.sellToken + ': not returned by the 1024-block lookup. This does NOT mean '
                    + 'it was spent — the lookup only reaches 1024 blocks back, so a lock older than that '
                    + 'returns nothing whether or not it is still there.'
                    + (f.recordedLockCoin
                        ? ' The coin was recorded while it was in range, so the refund is built from that record and does not need the scan.'
                        : ' No coin was recorded for this swap, so it needs manual recovery — the coin id can be read from an archive node.'));
            }
        } else {
            L.push('• Your ' + s.sellAmount + ' ' + s.sellToken + ': ' + (f.myEthStillLocked == null ? 'UNKNOWN — Ethereum check unavailable' : f.myEthStillLocked ? 'LOCKED on Ethereum' : 'claimed or refunded'));
        }

        // ---- counterparty leg ----
        // myLegIsMinima, not direction: for a RESPONDER row the old `sell` key printed my own ETH lock as the
        // counterparty leg ("withdrawn (complete)" on a stuck swap). Native parity: atomix 0.1.17.
        if (s.myLegIsMinima) {
            if (f.ethError) { L.push('• Counterparty Ethereum leg: UNKNOWN — ' + f.ethError); }
            else if (!f.gc) {
                L.push('• Counterparty ' + s.buyToken + ' leg: NOT FOUND yet — the maker hasn’t locked it.');
            } else {
                var open = !f.gc.withdrawn && !f.gc.refunded, claimable = open && f.secretKnown;
                L.push('• Counterparty ' + s.buyToken + ' leg: FOUND ' + f.gcAmountHuman + ' ' + s.buyToken
                    + (open ? (claimable ? ' — secret known; awaiting claim confirmation' : ' — locked; waiting for the secret') : (f.gc.withdrawn ? ' — withdrawn' : ' — refunded')));
                if (f.gc.refunded) L.push(f.myMin ? 'The counterparty refunded. Your visible Minima lock is refundable after block ' + s.myTimelock + '.' : 'The counterparty refunded. No Minima lock was found to refund; verify the recorded submission.');
            }
        } else {
            if (f.minimaError) { L.push('• Counterparty Minima leg: UNKNOWN — ' + f.minimaError); }
            else if (f.cpMin) {
                L.push('• Counterparty ' + s.buyToken + ' leg: FOUND ' + H.coinAmount(f.cpMin) + ' ' + s.buyToken + ' — '
                    + (f.secretKnown ? 'secret known; awaiting claim confirmation' : 'waiting for the secret'));
            } else {
                L.push('• Counterparty ' + s.buyToken + ' leg: NOT FOUND — not locked yet, <2 confirmations old, or already spent.');
            }
        }

        L.push('• Scan: last 1024 blocks, minimum 2 confirmations; node block ' + f.block + '.');
        if (s.hash) L.push('• Hashlock: ' + s.hash);
        L.push('• Secret: ' + (f.secretKnown ? 'known (you can claim)' : 'not revealed yet'));
        var recorded = 0;
        for (var i = 0; i < (f.events || []).length; i++) {
            var n = String(f.events[i].note || '').toLowerCase();
            if (/^0x[0-9a-f]{64}$/i.test(n)) { L.push('• Recorded transaction: ' + f.events[i].note); recorded++; }
            if (n.indexOf('mismatch') >= 0 || n.indexOf('invalid') >= 0 || n.indexOf('incorrect') >= 0
                || n.indexOf('too close') >= 0 || n.indexOf('fail') >= 0 || f.events[i].event === 'SWAP_LOST') L.push('⚠ ' + f.events[i].note);
        }
        L.push(recordedTxnSummary(recorded));
        if (s.status !== 'COMPLETE' && s.status !== 'REFUNDED')
            L.push('(swaps take a few minutes — ~50s polls + 2 confirmations per step)');
        return L;
    }

    AX.inspect = { buildReport: buildReport, statusDetail: statusDetail, neverLockedNote: neverLockedNote, neverLockedText: neverLockedText };
})(typeof globalThis !== 'undefined' ? globalThis : this);
