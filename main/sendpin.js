/*
 * sendpin — dodge the shared-node beacon-dust signing NPE on a MINIMA `send`.
 *
 * On a node shared with other apps the wallet can hold ANYONE-CAN-SPEND sentinel/beacon dust — e.g. PandaPools
 * 1-nano coins at 0x50414E4441504F4F4C53 ("PANDAPOOLS") — that has NO private key. The node's `send` auto-selects
 * the SMALLEST coin first, grabs that dust, then tries to sign it → `KeyRow.getPrivateKey() null` NPE, and the send
 * fails (AtomiX order publish, minimaMail message/payment, …). `send` has no coin-exclude flag, but it DOES take a
 * `fromaddress:` that restricts funding to one address. So we pin the send to the SMALLEST wallet-SIGNABLE coin
 * that still covers the amount — beacon dust can never be selected, and we disturb the smallest coin possible
 * (never the reserve/main coin). checkaddress → {simple:true} is the reliable signable test (beacon addrs → {}).
 * Best-effort: if we can't find a covering signable coin we return the command unchanged.
 */
/** runner: async (cmd) => rpc response. command: a node command string. Returns the command, possibly with
 *  ` fromaddress:<addr>` appended — only for a MINIMA (0x00) `send` that doesn't already pin one. A MINIMA send is
 *  either an explicit `tokenid:0x00` OR one with NO tokenid at all (the node defaults to MINIMA). A non-0x00 token
 *  send is untouched (beacon dust is MINIMA-only). */
const V = require("./cmdverb");
async function pinMinimaSend(runner, command, opts) {
  const c = String(command);
  // A chain (cmd1; cmd2) is never pinned (0.18.154): the pin is appended to the END of the text, so in a chain it landed
  // on the LAST command, a stray parameter there, while the send itself went out unpinned. The node splits on every ";".
  if (c.includes(";")) return c;
  // The verb and the parameters are read as the node reads them (main/cmdverb.js, 0.18.175): `"send" …`, a leading
  // control character or `fromaddress : 0x…` used to slip past /^send\s/ and /\bfromaddress:/.
  if (!V.is(c, "send")) return c;
  // A parameter is read as the node reads it (0.18.187, 0.18.189): a top-level `name:` only (not inside a state's JSON,
  // not glued inside a quoted value), and the LAST one when a name repeats (mcd:cmd refuses a send that repeats one).
  const last = (name) => V.paramValue(c, name);   // the node's own reading (main/cmdverb.js read, 0.18.219)
  if (last("fromaddress") != null) return c;
  // minCoinage: only consider coins at least N blocks deep. AtomiX's order-book publish needs this — a
  // publish's own CHANGE output is a brand-new coin that immediately becomes the smallest one, and pinning
  // to a coin the node will not spend yet makes the send unfundable, so every publish poisoned the next.
  // Other callers leave it unset; `sendable:true` alone already excludes what they care about.
  const minCoinage = (opts && Number(opts.minCoinage) > 0) ? Math.floor(Number(opts.minCoinage)) : 0;
  // exclude: addresses (any case) the caller has already tried and the node refused. Lets a caller rotate to
  // the next candidate instead of re-pinning the same one — the AtomiX publish retry uses this.
  const exclude = new Set([...((opts && opts.exclude) || [])].map(a => String(a).toLowerCase()));
  const tok = last("tokenid");
  if (tok != null && tok.toLowerCase() !== "0x00") return c;   // an explicit non-MINIMA token (or one that cannot be read) → not beacon-polluted
  // A send this pin cannot read whole is left as written (0.18.197): an amount that is not a plain number, or a multi: send
  // (several outputs), would be pinned against the wrong figure.
  if (last("multi") != null) return c;
  const am = last("amount");
  if (am == null || !/^\d+(\.\d+)?$/.test(am)) return c;
  const need = am;
  // Minima amounts carry up to 44 decimals, well past a double's ~15–17 significant digits, so "does this
  // coin cover the amount" is decided on the DECIMAL STRINGS. Comparing as floats made a coin fractionally
  // short read as covering; pinning to it then makes the send unfundable — the very failure this file exists
  // to prevent — because fromaddress: restricts the input set to that one address.
  const cmpDec = (a, b) => {
    const norm = (v) => { const [i, f = ""] = String(v).split("."); return [i.replace(/^0+(?=\d)/, ""), f.replace(/0+$/, "")]; };
    const [ai, af] = norm(a), [bi, bf] = norm(b);
    if (ai.length !== bi.length) return ai.length < bi.length ? -1 : 1;
    if (ai !== bi) return ai < bi ? -1 : 1;
    const n = Math.max(af.length, bf.length), ap = af.padEnd(n, "0"), bp = bf.padEnd(n, "0");
    return ap === bp ? 0 : (ap < bp ? -1 : 1);
  };
  try {
    // Ask for exactly the coins `send` will ACCEPT, or the pin is a trap. In the node (coins.java:194)
    // checkmempool defaults to FALSE, so `coins` still lists a coin already committed to an unconfirmed
    // transaction; `send` (send.java:317-333, and again inside selectCoins) excludes those unconditionally —
    // the same two checks: being mined (TxPoWMiner.mMiningCoins) or in the RAM mempool. Without this flag the
    // pin handed `fromaddress:` a coin `send` refused, every input at that address was skipped, and the send
    // died with "Insufficient funds.. you only have 0". Proved on-chain: two coins each spent by two txpows.
    // `sendable:true` is unrelated to this — it is Wallet.isAddressSimple (my own non-contract address).
    // Both lists are RAM-only and do not self-heal promptly (checkForCoinID ignores isOnMainChain; the mining
    // list leaks on a timeout), which is why only a node restart used to clear it.
    const coinsR = await runner("coins relevant:true sendable:true checkmempool:true tokenid:0x00"
      + (minCoinage ? " coinage:" + minCoinage : ""));
    const all = ((coinsR && coinsR.response) || [])
      .filter(x => cmpDec(x.amount, "0") > 0 && String(x.address || "").length >= 42)
      .filter(x => !exclude.has(String(x.address || "").toLowerCase()));
    // One checkaddress per ADDRESS, not per coin: several coins share an address, and each probe is a round
    // trip with a 30s ceiling, so the old per-coin loop could re-ask the same question many times over.
    const signable = new Map();
    const isSignable = async (addr) => {
      if (signable.has(addr)) return signable.get(addr);
      let ok = false;
      try { const chk = await runner("checkaddress address:" + addr); ok = !!(chk && chk.response && chk.response.simple); } catch (e) { ok = false; }
      signable.set(addr, ok);
      return ok;
    };
    // (1) Prefer a SINGLE coin that covers the amount on its own — minimal disturbance, smallest first.
    const single = all.filter(x => cmpDec(x.amount, need) >= 0).sort((a, b) => cmpDec(a.amount, b.amount));
    for (const x of single) {
      const addr = String(x.address);
      if (await isSignable(addr)) return c + " fromaddress:" + addr;   // short/beacon addrs → {} (no .simple)
    }
    // (2) No single coin covers → pin the SIGNABLE address whose coins TOTAL covers the amount (the node then combines
    //     the coins AT that address). This lets fragmented own-funds be spent instead of falling back to the raw send,
    //     which would auto-select beacon/covenant dust and hit the KeyRow.getPrivateKey() NPE ("Send failed").
    // Summing across coins at one address: BigInt over a fixed 44-decimal scale, so no float rounding creeps
    // into the "does this address cover it" decision either.
    const SCALE = 44;
    const toUnits = (v) => { const [i, f = ""] = String(v).split("."); return BigInt((i || "0") + f.padEnd(SCALE, "0").slice(0, SCALE)); };
    const byAddr = new Map();
    for (const x of all) { const a = String(x.address); byAddr.set(a, (byAddr.get(a) || 0n) + toUnits(x.amount)); }
    const needUnits = toUnits(need);
    const covering = [...byAddr.entries()].map(([a, total]) => ({ a, total })).filter(o => o.total >= needUnits)
      .sort((x, y) => (x.total < y.total ? -1 : x.total > y.total ? 1 : 0));   // smallest covering address total first
    for (const o of covering) {
      if (await isSignable(o.a)) return c + " fromaddress:" + o.a;
    }
  } catch (e) { /* best-effort: fall through to the unmodified send */ }
  return c;
}

/** pinMinimaSend, saying what happened (0.18.360, the answer Pandamonium Desktop's pinSend gives): { command, pinned, failed }.
 *  failed: the coin read threw, so the send goes as written; neither pinned nor failed: the node answered and has no coin
 *  this pin may take (none old enough, or every one held by a send in flight). Mail waits for one (main/mail.js sendBlob). */
async function pinSend(runner, command, opts) {
  const out = { command: String(command), pinned: false };
  // A coin read the node refused (status:false) or answered with no list, and an address check with no answer, are not
  // "no coin" (0.18.364): `failed`, so the send goes as written, as before. The pin itself is unchanged.
  const watched = (cmd) => Promise.resolve().then(() => runner(cmd)).then((r) => {
    if (/^coins /.test(cmd) && (!r || r.status === false || !Array.isArray(r.response))) out.failed = out.failed || "the coin read was refused: " + String((r && r.error) || "no list");
    return r;
  }, (e) => { out.failed = out.failed || (/^coins /.test(cmd) ? "" : "an address could not be checked: ") + ((e && e.message) || String(e)); throw e; });
  out.command = await pinMinimaSend(watched, command, opts);
  out.pinned = out.command !== String(command);
  return out;
}

module.exports = { pinMinimaSend, pinSend };
