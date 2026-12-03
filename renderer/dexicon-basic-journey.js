/* Dexicon 0.3.92 BasicJourney.java, expressed over the existing Desktop engines' read models.
 * Keys identify a card internally. Display strings use only the amounts, coin labels and progress. */
const DexBasicJourney = (() => {
  "use strict";
  const MX = "0x7d39745fbd29049be29850b55a18bf550e4d442f930f86266e34193d89042a90";
  function coin(token) {
    const name = String(token || ""), lower = name.toLowerCase();
    if (lower === MX || lower === "mxusdt" || lower === "mxusd") return "MxUSD";
    if (lower === "0x00" || lower === "minima") return "MINIMA";
    if (lower === "usdt") return "USDT";
    return name || I18N.t("tokens");
  }
  function journey(key, venue, ts, title, line, steps) {
    return { key, venue, ts: Number(ts) || 0, title, line, steps, at: 0, now: "", expect: "", safety: "", end: "", endTitle: "", endBody: "" };
  }
  function ending(j, end, at, title, body) {
    return Object.assign(j, { end, at, endTitle: title, endBody: body });
  }
  function clock(v, target, now) {
    if (!(target > 0) || (v.blocks && !(v.cur > 0))) return "";
    const date = new Date(v.blocks ? now + (target - v.cur) * 50000 : target * 1000);
    return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  }
  function atomix(s, now) {
    const sell = coin(s.selltoken), buy = coin(s.buytoken), sold = s.sellamount + " " + sell, bought = s.buyamount + " " + buy;
    const where = buy === "USDT" ? I18N.t("your Ethereum wallet") : I18N.t("your wallet");
    const title = [buy, sell].includes("MxUSD") && [buy, sell].includes("USDT") ? I18N.t("Swapping {sell} to {buy}", {sell, buy})
      : sell === "USDT" ? I18N.t("Buying {buy} with USDT", {buy}) : buy === "USDT" ? I18N.t("Selling {sell} for USDT", {sell}) : I18N.t("Swapping {sell} for {buy}", {sell, buy});
    const j = journey("x:" + s.hash, "①", s.created, title, sold + " → " + (s.status === "COMPLETE" ? bought : I18N.t("about {amount}", {amount:bought})),
      [I18N.t("Your {sold} is locked", {sold}), I18N.t("Waiting for the provider to lock your {bought}", {bought}), I18N.t("Collecting your {buy}", {buy}), I18N.t("Done: {buy} in {where}", {buy, where})]);
    if (s.neverLocked != null) return ending(j, "calm", 0, I18N.t("Didn't go through"), I18N.t("Nothing of your {sold} was sent. Try again whenever you like.", {sold}));
    if (s.status === "REFUNDED") return ending(j, "calm", 1, I18N.t("Nothing was lost"), I18N.t("Your {sold} came back. Try again whenever you like.", {sold}));
    if (s.status === "COMPLETE") { j.buyWithProceeds = sell === "USDT" && buy === "MxUSD"; return ending(j, "done", 4, I18N.t("{bought} arrived", {bought}), I18N.t("It's in {where} now.", {where})); }
    if (s.status === "ERROR") return ending(j, "attention", 1, I18N.t("This swap stopped"), I18N.t("It needs a look. See what happened in Advanced."));
    if (s.status === "LOCKED" || s.status === "CLAIMING") return Object.assign(j, { at: 2, now: I18N.t("Collecting it for you now."), expect: I18N.t("About 2 minutes"), safety: I18N.t("Keep the node running so the swap can finish.") });
    const v = s.vis || {}, by = clock(v, v.respondBy, now), back = clock(v, v.refundAt, now);
    j.at = 1; j.now = I18N.t("Waiting for the provider to lock."); j.expect = I18N.t("Usually 2–5 minutes");
    if (by) j.expect += " " + I18N.t("They have until {time}.", {time:by});
    j.safety = I18N.t("If the provider doesn't lock in time, your {sold} comes back by itself.", {sold});
    if (back) j.safety += " " + I18N.t("Refund from {time}.", {time:back});
    if (by && v.cur >= v.respondBy) {
      j.now = I18N.t("The provider didn't lock in time.");
      j.expect = back ? I18N.t("Your {sold} comes back by itself from {time}.", {sold, time:back}) : I18N.t("Your {sold} comes back by itself.", {sold});
    }
    if (back && v.refundOpen) { j.now = I18N.t("Your {sold} is on its way back.", {sold}); j.expect = I18N.t("Usually a few minutes"); }
    return j;
  }
  function exchange(a, tip, machine) {
    const buy = a.side === "buy", amount = a.amount || a.minima || "", mx = a.mxusd || "";
    const j = journey("e:" + a.id, "③", a.ts, I18N.t(buy ? "Buying {amount} MINIMA" : "Selling {amount} MINIMA", {amount}), mx ? I18N.t("For {mx} MxUSD", {mx}) : "",
      [I18N.t("Your trade is sent"), I18N.t("The other side signs"), I18N.t("Settled on Minima")]);
    if (machine.failedTerminal(a)) {
      if (a.stage === machine.REFUSED || (a.stage === machine.FAILED && /^(not sent|build failed|take failed)/.test(a.reason || "")))
        return ending(j, "calm", 1, I18N.t("Didn't go through"), I18N.t("Nothing was traded. Your coins are still yours."));
      return ending(j, "attention", 1, I18N.t("Outcome not confirmed"), I18N.t("It may still go through. Check your balances before trying again, or see the details in Advanced."));
    }
    if (machine.confirmed(a, tip)) return ending(j, "done", 3, I18N.t(buy ? "Bought {amount} MINIMA" : "Sold {amount} MINIMA", {amount}), mx ? I18N.t(buy ? "Paid {mx} MxUSD." : "Got {mx} MxUSD.", {mx}) : "");
    j.at = machine.depth(a, tip) >= 0 || [machine.COSIGNED, machine.POSTED].includes(a.stage) ? 2 : a.stage === machine.SENT ? 1 : 0;
    j.now = I18N.t(["Preparing your trade.", "Waiting for the other side to sign.", "Waiting for the next Minima block."][j.at]);
    j.expect = I18N.t(["A few seconds", "Usually under a minute", "About 1 minute"][j.at]);
    j.safety = I18N.t("If the other side doesn't sign, nothing is traded and your coins stay yours.");
    return j;
  }
  function order(o) {
    const buy = o.side === "buy", amount = String(o.amount || ""), price = String(o.price || "");
    const a = DexCore.dec(amount), r = DexCore.dec(o.remaining);
    const pct = a && r && a.v > 0n ? DexCore.str(DexCore.div(DexCore.mul(DexCore.sub(a,r), DexCore.dec("100")), a, 0)) : "0";
    const j = journey("o:" + o.orderId, "③", Number(o.created) * 1000, I18N.t(buy ? "Buy order · {amount} MINIMA at {price}" : "Sell order · {amount} MINIMA at {price}", {amount, price}),
      Number(pct) > 0 ? I18N.t("{pct}% filled", {pct}) : I18N.t("Waiting for a match"), []);
    j.now = I18N.t(buy ? "Waiting for someone to sell at {price} or less." : "Waiting for someone to buy at {price} or more.", {price});
    j.expect = I18N.t("When matched"); j.safety = I18N.t("You can cancel any time from ③ Exchange."); return j;
  }
  function pool(a) {
    const m = /^(Bought|Sold) (\S+ MINIMA) for (.+)$/.exec(a.summary || "");
    const buy = m && m[1] === "Bought", paid = m && (buy ? m[3] : m[2]), got = m && (buy ? m[2] : m[3]);
    const j = journey("p:" + (a.txpowid || a.ts), "②", a.ts, m ? I18N.t(buy ? "Buying {amount}" : "Selling {amount}", {amount:m[2]}) : I18N.t("Pool swap"), m ? paid + " → " + got : String(a.summary || ""), [I18N.t("Your swap is sent"), I18N.t("Confirming on Minima"), I18N.t("Settled")]);
    const depth = a.confirmed ? 3 : Math.min(3, Math.max(0, Number(a.verifiedDepth) || 0));
    const confirms = I18N.t("{n} of 3 confirmations", {n:depth});
    if (a.outcome === "unknown" && depth < 3) return ending(j, "attention", 1, I18N.t("Outcome not confirmed"), I18N.t("Your node didn't confirm this swap. Check your balances before trying again, or see the details in Advanced."));
    if (a.failed) return ending(j, "calm", 1, I18N.t("Didn't go through"), I18N.t("The swap didn't go through. Nothing was spent."));
    if (depth >= 3) return ending(j, "done", 3, m ? I18N.t(buy ? "Bought {amount}" : "Sold {amount}", {amount:m[2]}) : I18N.t("Swap done"), (m ? I18N.t(buy ? "Paid {amount}." : "Got {amount}.", {amount:buy ? paid : got}) + " " : "") + confirms + ".");
    j.at = depth ? 2 : 1; j.now = confirms + "." + (depth ? "" : " " + I18N.t("Waiting for the first block."));
    j.expect = depth ? I18N.t(depth === 2 ? "About 1 more block" : "About 2 more blocks") : I18N.t("About 1 minute");
    j.safety = I18N.t("You get exactly the amount shown, or the swap doesn't happen and nothing is spent."); return j;
  }
  function otc(d) {
    const buy = (d.side === "SELL") === (d.role === "INSTIGATOR"), asset = coin(d.currency), amount = d.amount, price = d.price;
    const j = journey("d:" + d.ref, "①", d.updated || d.created, I18N.t(buy ? "Buy {amount} {asset} at {price} USDT" : "Sell {amount} {asset} at {price} USDT", {amount, asset, price}), I18N.t("Private deal"), [I18N.t("Offer agreed"), I18N.t("Settling as a swap"), I18N.t("Done")]);
    if (["PROPOSED","COUNTERED"].includes(d.status)) {
      j.yourMove = d.whoseTurn === "ME"; j.otcCurrency = d.currency;
      j.now = I18N.t(j.yourMove ? "Your move: accept, counter or decline." : "Waiting for the provider's answer.");
      j.expect = I18N.t(j.yourMove ? "Open ① AtomiX › Private deals" : "Usually within a few minutes"); j.safety = I18N.t("Nothing moves until you both agree.");
    } else if (["AGREED","EXECUTING"].includes(d.status)) {
      j.at = 1; j.now = I18N.t("Agreed. It's settling as a swap now."); j.expect = I18N.t("Usually 5–15 minutes"); j.safety = I18N.t("If the other side doesn't lock, your funds come back by themselves.");
    } else if (d.status === "COMPLETE") return ending(j, "done", 3, I18N.t(buy ? "Bought {amount}" : "Sold {amount}", {amount:amount + " " + asset}), I18N.t("Private deal at {price} USDT each.", {price}));
    else if (["REJECTED","EXPIRED"].includes(d.status)) return ending(j, "calm", 0, I18N.t(d.status === "REJECTED" ? "Declined" : "Expired"), I18N.t("Nothing was traded."));
    else return ending(j, "attention", 0, I18N.t("Outcome not confirmed"), I18N.t("It needs a look. See what happened in Advanced."));
    return j;
  }
  function all(s, now) {
    const out = [], ax = s.axActivity || {}, hidden = s.hidden || new Set();
    for (const row of ax.swaps || []) if (row.role === "INITIATOR" && !hidden.has(row.hash)) out.push(atomix(row, now));
    for (const row of ax.deals || []) out.push(otc(row));
    for (const row of s.activities || []) if (!/^(wal_|recv_)/.test(row.id) && s.machine) out.push(exchange(row, s.tip, s.machine));
    for (const row of s.orders || []) if (row.status === "live") out.push(order(row));
    for (const row of s.poolRows || []) if (row.type === "SWAP") out.push(pool(row));
    return out.sort((a,b) => b.ts - a.ts);
  }
  return { all, atomix, otc, pool, exchange, order, coin };
})();
if (typeof module !== "undefined" && module.exports) module.exports = DexBasicJourney;
