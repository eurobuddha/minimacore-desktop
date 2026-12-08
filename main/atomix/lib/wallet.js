/**
 * wallet — the Wallet tab's ETH-side operations: address helpers, the gas-reserve math, and plain-ETH /
 * ERC20-USDT sends. Manual send is an MDS-ONLY feature (user-decided divergence: the native wallet is
 * receive-only — see PARITY.md). Sends ride the SAME AX.ethtx per-address nonce serializer + cross-instance
 * ax_ethlock as the swap engine, so a user send can never nonce-clash a settlement broadcast.
 * Requires AX.ethtx, AX.abi, AX.dec, AX.ethops (NET). Attaches to AX.wallet.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var ETX = AX.ethtx, ABI = AX.abi, D = AX.dec, EO = AX.ethops;

    var GAS_ETH = 21000n;      // fixed intrinsic gas of a plain value transfer
    var GAS_ERC20 = 100000n;   // same safety limit native uses for its ERC20 approve; unused gas refunds

    function isEthAddr(a) { return /^0x[0-9a-fA-F]{40}$/.test(String(a == null ? '' : a).trim()); }
    function validDec(s) { return /^[0-9]+(\.[0-9]+)?$/.test(String(s == null ? '' : s).trim()); }

    /** The wei this wallet must RESERVE for one send's gas, mirroring the serializer's +12.5% headroom (0.1.40:
     *  was +20%; F5's base-fee floor can raise the actual price further — the review shows "≈"). gasPriceWei: BigInt. */
    function gasReserveWei(gasPriceWei, gasLimit) { return gasLimit * ((gasPriceWei * 9n) / 8n); }
    /** Max spendable ETH after reserving gas for the send itself. Returns wei BigInt ≥ 0. */
    function maxEthSendWei(balanceWei, gasPriceWei) {
        var m = balanceWei - gasReserveWei(gasPriceWei, GAS_ETH);
        return m > 0n ? m : 0n;
    }

    /**
     * Validate a send BEFORE building it. kind 'eth'|'usdt'; amounts are decimal strings; balances are RAW
     * BigInt (wei / 6dp units) — display strings are rounded and MUST NOT be used for fund checks.
     * Returns { ok } or { ok:false, err:'plain-words reason' }.
     */
    function checkSend(kind, to, amountStr, ethWei, usdtRaw, gasPriceWei) {
        if (!isEthAddr(to)) return { ok: false, err: 'Enter a valid Ethereum address (0x + 40 hex characters).' };
        if (!validDec(amountStr)) return { ok: false, err: 'Enter a plain decimal amount.' };
        if (kind === 'eth') {
            var wei = D.parseUnits(amountStr, 18);
            if (wei <= 0n) return { ok: false, err: 'Enter an amount above zero.' };
            if (wei + gasReserveWei(gasPriceWei, GAS_ETH) > ethWei)
                return { ok: false, err: 'Not enough ETH for that amount plus network gas — try Max.' };
            return { ok: true };
        }
        var raw = D.parseUnits(amountStr, EO.NET.usdtDecimals);
        if (raw <= 0n) return { ok: false, err: 'Enter an amount above zero.' };
        if (raw > usdtRaw) return { ok: false, err: 'That is more USDT than this wallet holds.' };
        if (gasReserveWei(gasPriceWei, GAS_ERC20) > ethWei)
            return { ok: false, err: 'Sending USDT needs a little ETH for gas — fund the wallet with ETH first.' };
        return { ok: true };
    }

    function notSent(msg) { var e = new Error(msg); e.notSent = true; return e; }
    /** Broadcast a plain ETH transfer. cb(err, txHash). */
    function sendEth(rpc, privHex, from, to, amountStr, cb) {
        var wei;
        try { wei = D.parseUnits(amountStr, 18); } catch (e) { return cb(notSent('bad amount')); }
        ETX.send(rpc, privHex, from, EO.NET.chainId, String(to).trim(), '0x', wei, GAS_ETH, cb);
    }
    /** Broadcast an ERC20 USDT transfer(to, amount). cb(err, txHash). */
    /** before (0.1.95, optional): see ethtx.send — told { hash, nonce } after signing, before the broadcast. */
    function sendUsdt(rpc, privHex, from, to, amountStr, cb, before) {
        var raw, data;
        try {
            raw = D.parseUnits(amountStr, EO.NET.usdtDecimals);
            data = ABI.encodeCall('transfer(address,uint256)', [{ t: 'address', v: String(to).trim() }, { t: 'uint256', v: raw }]);
        } catch (e) { return cb(notSent('bad amount/address')); }
        ETX.send(rpc, privHex, from, EO.NET.chainId, EO.NET.usdt, data, 0n, GAS_ERC20, cb, null, before);
    }
    /** 0.1.85 (third review of 0.1.84): the words for a failed send. err.notSent = provably nothing went out. Anything
     *  else got no clear answer and MAY have gone out: never "failed", and the full tx hash, so it can be looked up.
     *  Sending the same transfer again within ETX.STALE_MS is answered with that tx when it is on the network; not after
     *  that, so the page (app.js doSend, 0.1.88) asks for a second press before it re-sends a transfer whose outcome was
     *  unknown. */
    function sendErrorText(err) {
        // 0.1.87 (review of 0.1.86): an ETH_GAP is notSent only in the sense that nothing NEW was signed. An earlier
        // attempt of the same transfer may be sitting in a node's pool at that moment; saying "nothing went out" there
        // led straight to a second press after 120 s and two transfers.
        if (err && err.gap) return 'Nothing new was sent, but an earlier attempt of a transfer MAY have gone out. Look it up on a block explorer before sending again. (' + err.message + ')';
        if (err && err.notSent) return 'Not sent, nothing went out: ' + err.message;
        return 'The transfer MAY have gone out: the network gave no clear answer. Look up tx ' + ((err && err.txHash) || '(hash unavailable)')
            + (err && err.nonce != null ? ' (nonce ' + err.nonce + ')' : '') + ' on a block explorer before sending again. (' + (err ? err.message : '') + ')';
    }

    AX.wallet = {
        GAS_ETH: GAS_ETH, GAS_ERC20: GAS_ERC20,
        isEthAddr: isEthAddr, validDec: validDec,
        gasReserveWei: gasReserveWei, maxEthSendWei: maxEthSendWei, checkSend: checkSend,
        sendEth: sendEth, sendUsdt: sendUsdt, sendErrorText: sendErrorText
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
