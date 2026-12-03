// BasicAtomix.java, using the Desktop engine's frozen quote and existing OTC actions.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./dexicon-ax.js"), require("./i18n.js"));
  else root.DexBasicAx = factory(root.DexAx, root.I18N);
})(this, function (ax, I18N) {
  "use strict";
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const positive = v => /^\d{1,30}(?:\.\d{1,6})?$/.test(String(v)) && Number(v) > 0;
  const decimal = v => /^\d{1,30}(?:\.\d{1,30})?$/.test(String(v));
  const units = (v, dp) => { const [a, b = ""] = String(v).split("."); return BigInt(a + b.padEnd(dp, "0").slice(0, dp)); };
  const format = (n, dp) => { const s = String(n).padStart(dp + 1, "0"); return (s.slice(0, -dp) + "." + s.slice(-dp)).replace(/0+$/, "").replace(/\.$/, ""); };
  const amountText = v => ax.cut(v, 6);
  const wanted = s => s.otc ? "minima" : "mxusdt";
  const funds = (w, buy, amount, price, parts) => {
    const b = w && w.bals, coin = w && ax.ccyName(w.label);
    if (!b || b.ethErr || !/^\d+$/.test(b.ethWei) || !/^\d+$/.test(b[buy ? "buyFeeWei" : "sellFeeWei"]))
      return { err: I18N.t("Cannot read the Ethereum balance or network fee.") };
    const fee = BigInt(b[buy ? "buyFeeWei" : "sellFeeWei"]) * BigInt(parts);
    if (BigInt(b.ethWei) < fee) return { err: I18N.t("Add ETH for the Ethereum network fee."), add: true };
    if (buy && (!decimal(b.usdt) || !decimal(amount) || !decimal(price))) return { err: I18N.t("Cannot read the USDT amount.") };
    if (!buy && (b.minimaErr || !decimal(b.minima) || !decimal(amount))) return { err: I18N.t("Cannot read your {coin} balance.", { coin }) };
    const insufficient = buy ? units(amount, 30) * units(price, 30) > units(b.usdt, 30) * 10n ** 30n : units(amount, 30) > units(b.minima, 30);
    return insufficient ? { err: I18N.t("Not enough {coin}.", { coin: buy ? "USDT" : coin }), add: true } : { fee: format(fee, 18) };
  };
  function quoteInfo(q, w, sell, input) {
    if (!q || q.err) return { err: q && q.err ? I18N.t(ax.mx(q.err)) : I18N.t("Checking the quote…"), add: !!(q && q.meta && decimal(q.meta.avail) && positive(input) && units(input, 6) > units(q.meta.avail, 6)) };
    if (ax.ccyName(q.label) !== "MxUSD" || !w || w.currency !== "mxusdt" || q.sell !== sell) return { err: I18N.t("The market changed. Check the quote again.") };
    const legs = q.single ? [q.single] : q.plan && q.plan.legs;
    if (!legs || !legs.length || !positive(input) || legs.some(l => !positive(l.minima) || !positive(l.usdt))) return { err: I18N.t("Check the amount and try again.") };
    const got = format(legs.reduce((sum, l) => sum + units(sell ? l.usdt : l.minima, 6), 0n), 6);
    const pay = format(legs.reduce((sum, l) => sum + units(sell ? l.minima : l.usdt, 6), 0n), 6);
    if (units(pay, 6) > units(input, 6)) return { err: I18N.t("The quote exceeds your amount.") };
    return Object.assign({ got, pay, parts: legs.length, partial: !!(q.plan && q.plan.partial) }, funds(w, !sell, pay, "1", legs.length));
  }
  const canDeal = d => !!d && d.currency === "minima" && ax.dealCanAct(d) && ["INSTIGATOR", "LP"].includes(d.role) && ["BUY", "SELL"].includes(d.side);
  const buying = (role, side) => (role === "INSTIGATOR") === (side === "SELL");
  const sameDeal = (a, b) => a && b && ["ref", "role", "currency", "peerCommsId", "status", "whoseTurn", "amount", "price", "side", "hash"].every(k => a[k] === b[k]);
  const sortedProviders = board => (board || []).filter(p => p.cid && (Number(p.buy) > 0 || Number(p.sell) > 0)).slice().sort((a, b) => a.cid < b.cid ? -1 : a.cid > b.cid ? 1 : 0);
  const liveProvider = (board, p) => { const row = ax.lpPick(board, p.cid, p.sell, p.buy); return row && row.mpk === p.mpk && row.eth === p.eth ? row : null; };
  let current, lastSell = false;
  const active = s => current === s;
  const btn = (act, label, primary, disabled) => '<button type="button" class="dx-btn' + (primary ? ' dx-btn--go' : '') + '" data-bax="' + esc(act) + '"' + (disabled ? ' disabled' : '') + '>' + esc(label) + '</button>';
  const label = text => '<span class="bax-label">' + esc(text) + '</span>';
  const group = inner => '<div class="bax-group">' + inner + '</div>';
  const field = (title, id, value) => '<label>' + label(title) + '<input class="dx-in" data-baxinput="' + id + '" inputmode="decimal" autocomplete="off" value="' + esc(value) + '"></label>';
  const node = (s, key) => s.host.querySelector('[data-baxnode="' + key + '"]');
  const target = (s, key, html) => { const el = node(s, key); if (el && el.innerHTML !== html) el.innerHTML = html; };
  const place = key => '<div data-baxnode="' + key + '"></div>';
  function paint(s) {
    if (!active(s)) return;
    const st = s.st;
    const screen = !st ? "loading" : !st.ready || st.halt ? "offline" : st.currency !== wanted(s) ? "market" : s.otc ? s.form ? "form" : "deals" : "swap";
    const sig = [screen, s.otc, s.sell, s.formId, I18N.lang()].join("/");
    if (s.sig !== sig) {
      s.sig = sig;
      let body;
      if (screen === "swap") {
        body = group(btn("buy", "USDT → MxUSD", !s.sell) + btn("sell", "MxUSD → USDT", s.sell))
          + '<div class="dx-card bax-ticket">' + field(I18N.t("You pay") + " · " + (s.sell ? "MxUSD" : "USDT"), "pay", s.amount)
          + place("available") + '<hr>' + label(I18N.t("You get about")) + '<strong data-baxnode="estimate"></strong>' + place("rate") + '</div>' + place("explain") + place("action");
      } else if (screen === "form") {
        const f = s.form;
        body = '<div class="dx-card bax-ticket"><h3>' + esc(f.title) + '</h3>' + field(I18N.t("Amount") + (f.lp ? " · " + I18N.t("Up to {cap} MINIMA", { cap: f.cap }) : " · MINIMA"), "amount", f.amount)
          + field(I18N.t("Price (USDT per MINIMA)"), "price", f.price) + (f.market > 0 ? group([0, 1, 3].map(n => btn("rate-" + n, n ? (f.buy ? "−" : "+") + n + "%" : I18N.t("Market") + " " + ax.fmtPx(f.market))).join("")) : "")
          + place("total") + group(btn("cancel", I18N.t("Cancel")) + btn("offer", I18N.t(f.deal ? "Send counter" : "Send offer"), true)) + '</div>';
      } else body = place("body");
      s.host.innerHTML = '<section class="bax"><h2>AtomiX</h2>' + group(btn("swap-tab", I18N.t("Swap USDT ⇄ MxUSD"), !s.otc) + btn("otc-tab", I18N.t("Private deals"), s.otc)) + body + '<div role="status" data-baxnode="notice"></div></section>';
    }
    if (screen === "swap") paintSwap(s);
    if (screen === "deals") paintDeals(s);
    if (screen === "form") {
      const f = s.form;
      const total = decimal(f.amount) && decimal(f.price) ? format(units(f.amount, 30) * units(f.price, 30), 60) : "";
      target(s, "total", esc(total ? I18N.t(f.buy ? "You pay {value} USDT." : "You get {value} USDT.", { value: total }) : "") + " " + esc(I18N.t("Nothing moves until both sides agree.")));
    }
    if (screen === "loading") target(s, "body", esc(I18N.t("Connecting…")));
    if (screen === "offline") target(s, "body", esc(st.halt ? ax.mx(st.halt.summary) : ax.mx(st.error || I18N.t("Waiting for your node…"))) + group(btn("advanced", I18N.t("Open Advanced"))));
    if (screen === "market") target(s, "body", esc(I18N.t("This view uses AtomiX’s {coin} market.", { coin: s.otc ? "MINIMA" : "MxUSD" })) + group(btn("switch", I18N.t("Switch now"), true, s.pending) + btn("advanced", I18N.t("Open Advanced"))));
    target(s, "notice", esc(s.note || "") + (s.track ? group(btn("activity", I18N.t("Activity"))) : ""));
  }
  function paintSwap(s) {
    const pay = s.sell ? "MxUSD" : "USDT", get = s.sell ? "USDT" : "MxUSD", b = s.wallet && s.wallet.bals;
    const available = b && (s.sell ? b.minimaErr ? null : b.minima : b.usdt);
    target(s, "available", btn("all", I18N.t("Available {value} {coin}", { value: decimal(available) ? amountText(available) : "—", coin: pay }), false, !decimal(available)));
    const best = s.book && (s.sell ? s.book.bestBid : s.book.bestAsk);
    target(s, "rate", best > 0 ? esc("1 " + pay + " ≈ " + ax.fmtPx(s.sell ? best : 1 / best) + " " + get) : "");
    target(s, "explain", esc(I18N.t("Usually 5–15 minutes. If the provider never locks, your {coin} is refunded after the timelock.", { coin: pay })));
    const q = quoteInfo(s.preview, s.wallet, s.sell, s.amount);
    target(s, "estimate", esc((s.amount ? q.got || "—" : "0") + " " + get));
    let hint = !s.amount ? s.book && !(best > 0) ? I18N.t("No providers online right now.") : "" : q.err || (q.partial ? I18N.t("Only {value} {coin} can be swapped now.", { value: q.pay, coin: pay }) : I18N.t("Estimated Ethereum fee · {fee} ETH", { fee: q.fee }));
    target(s, "action", '<div role="status">' + esc(hint) + '</div>' + (q.add ? btn("fund", I18N.t("Add funds")) : "")
      + (q.partial && !q.err ? btn("partial", I18N.t("Use {value} {coin}", { value: q.pay, coin: pay }), true, s.pending) : btn("review", I18N.t("Review swap"), true, !s.amount || !!q.err || s.pending)));
  }
  function paintDeals(s) {
    if (!s.board) { target(s, "body", esc(I18N.t("Checking providers…"))); return; }
    const ps = sortedProviders(s.board.board);
    let html = '<p>' + esc(I18N.t("Buy or sell MINIMA for USDT at a price you agree with a provider.")) + '</p><h3>' + esc(I18N.t("Providers online")) + '</h3>';
    if (!ps.length) html += '<p>' + esc(I18N.t("No providers online right now.")) + '</p>';
    for (const [i, p] of ps.entries()) {
      const name = I18N.t("Provider {name}", { name: i < 26 ? String.fromCharCode(65 + i) : i + 1 });
      const actions = [];
      if (Number(p.sell) > 0) actions.push(btn("lp-buy-" + i, I18N.t("Buy up to {value} MINIMA", { value: amountText(p.sell) }), true, s.pending));
      if (Number(p.buy) > 0) actions.push(btn("lp-sell-" + i, I18N.t("Sell up to {value} MINIMA", { value: amountText(p.buy) }), false, s.pending));
      html += '<div class="dx-card bax-provider"><b>' + esc(name) + '</b>' + group(actions.join("")) + '</div>';
    }
    const ds = s.board.deals || [];
    if (ds.length) html += '<h3>' + esc(I18N.t("My deals")) + '</h3>';
    for (const [i,d] of ds.entries()) {
      const coin = ax.ccyName(d.currency || "…");
      html += '<div class="dx-card bax-provider"><b>' + esc(I18N.t(buying(d.role, d.side) ? "Buy" : "Sell") + " " + d.amount + " " + coin + " @ " + d.price + " USDT") + '</b><p>' + esc(ax.dealStatus(d)) + '</p>';
      if (canDeal(d)) html += group(["accept","counter","decline"].map((k,j) => btn("deal-" + k + "-" + i, I18N.t(["Accept","Counter","Decline"][j]), !j, s.pending)).join(""));
      else if (ax.dealCanAct(d)) html += btn("advanced", I18N.t("Open Advanced"));
      html += '</div>';
    }
    target(s, "body", html);
  }
  function leave() { if (current) { clearTimeout(current.timer); current.host.onclick = current.host.oninput = null; } current = null; }
  const nodeState = s => s.ctx.state ? s.ctx.state() : { running: true };
  const stopped = () => I18N.t("The node is stopped, so nothing here can trade. Start it and Dexicon comes back by itself.");
  async function refresh(host) {
    const s = current;
    if (!s || s.host !== host || s.loading || s.pending) return;
    s.loading = true;
    try {
      const state = nodeState(s);
      if (!state.running) { s.st = { ready: false, error: stopped() }; s.wallet = s.preview = s.board = null; return; }
      const api = s.ctx.api, st = await api.axStatus();
      if (!active(s)) return;
      s.st = st;
      s.epoch = state.status && state.status.epoch;
      if (st.ready && !st.halt && st.currency === wanted(s)) {
        const [w, b, o] = await Promise.all([api.axWallet(true), api.axBook(), s.otc ? api.axOtc() : null]);
        if (!active(s) || s.pending) return;
        if (w.currency !== wanted(s) || b.currency !== wanted(s)) throw Error(I18N.t("The market changed. Check the quote again."));
        s.wallet = w; s.book = b; s.board = o;
        if (s.amount && !s.otc && !s.quoting && !s.timer) queueQuote(s, true);
      } else { s.wallet = s.book = s.board = s.preview = null; }
    } catch(e) { if (active(s)) { s.note = I18N.t(ax.mx(e.message).replace(/^.*?Error: /, "")); s.wallet = s.preview = s.board = null; } }
    finally { s.loading = false; paint(s); }
  }
  function queueQuote(s, keepPreview) {
    clearTimeout(s.timer);
    const seq = ++s.seq, amount = s.amount;
    s.quoting = false;
    if (!keepPreview) s.preview = null;
    if (!positive(amount)) {
      if (amount) s.preview = { err: I18N.t("Enter a positive amount with up to six decimal places.") };
      s.timer = null; return;
    }
    s.timer = setTimeout(async () => {
      s.timer = null; s.quoting = true;
      try { const q = await s.ctx.api.axSwapPreview(s.sell, amount, s.sell ? 0 : ax.slippage(), true); if (active(s) && s.seq === seq) s.preview = q; }
      catch(e) { if (active(s) && s.seq === seq) s.preview = { err: e.message }; }
      finally { if (s.seq === seq) s.quoting = false; paint(s); }
    }, 250);
  }
  const ui = s => ({ say: msg => { s.note = msg; }, confirm: (...args) => s.ctx.dialog(...args) });
  async function checkMarket(s) {
    const state = nodeState(s);
    if (!state.running) throw Error(stopped());
    const st = await s.ctx.api.axStatus();
    if (!active(s) || !st.ready || st.halt || st.currency !== wanted(s) || !s.st ||
        st.eth !== s.st.eth || st.minimaPk !== s.st.minimaPk || (state.status && state.status.epoch) !== s.epoch) throw Error(I18N.t("The market changed. Check the quote again."));
  }
  function setAmount(s, v) {
    s.amount = v; s.note = ""; s.track = false;
    const input = s.host.querySelector('[data-baxinput="pay"]');
    if (input && input.value !== v) input.value = v;
    queueQuote(s); paint(s);
  }
  async function review(s) {
    const api = s.ctx.api, sell = s.sell, amount = s.amount;
    if (!positive(amount)) return;
    await checkMarket(s);
    const [q, w] = await Promise.all([api.axQuote(sell, amount, sell ? 0 : ax.slippage(), true), api.axWallet(true)]);
    if (!active(s) || s.amount !== amount) return;
    const info = quoteInfo(q, w, sell, amount);
    s.preview = q; s.wallet = w;
    if (info.err || info.partial || !q.quoteId) return;
    const pay = sell ? "MxUSD" : "USDT", get = sell ? "USDT" : "MxUSD";
    const terms = [I18N.t("You pay") + "   " + info.pay + " " + pay, I18N.t("You get about") + "   " + info.got + " " + get,
      I18N.t("Estimated Ethereum fee · {fee} ETH", { fee: info.fee }), I18N.t("Providers online") + "   " + new Set((q.single ? [q.single] : q.plan.legs).map(l => l.maker)).size,
      "", I18N.t("Usually 5–15 minutes. If the provider never locks, your {coin} is refunded after the timelock.", { coin: pay })].join("\n");
    if (!await s.ctx.dialog(I18N.t("Review swap"), terms, I18N.t("Start swap")) || !active(s) || s.amount !== amount) return;
    await checkMarket(s);
    const last = quoteInfo(q, await api.axWallet(true), sell, amount);
    if (!active(s) || s.amount !== amount) return;
    if (last.err) throw Error(last.err);
    if (units(last.fee, 18) > units(info.fee, 18)) throw Error(I18N.t("The network fee changed. Review the swap again."));
    await checkMarket(s);
    if (s.amount !== amount) return;
    s.track = true;
    const result = await api.axSwap(q.quoteId).catch(e => ({ err: e.message })), feedback = ax.takeResult(result);
    s.note = feedback.text; s.amount = ""; s.preview = null; s.sig = null;
  }
  function openTerms(s, lp, deal, buy, index) {
    const market = s.book && (buy ? s.book.bestAsk : s.book.bestBid);
    s.formId++;
    s.form = { lp, deal, buy, cap: lp && (buy ? lp.sell : lp.buy), market, amount: deal ? deal.amount : "", price: deal ? deal.price : market > 0 ? ax.fmtPx(market) : "",
      title: deal ? I18N.t("Counter-offer") : I18N.t(buy ? "Buy MINIMA" : "Sell MINIMA") + " · " + I18N.t("Provider {name}", { name: index < 26 ? String.fromCharCode(65 + index) : index + 1 }) };
    s.note = ""; paint(s);
  }
  async function freshDeal(s, deal) {
    const board = await s.ctx.api.axOtc();
    const d = board.deals.find(d => d.ref === deal.ref);
    if (!canDeal(d) || !sameDeal(d, deal)) throw Error(I18N.t("The deal changed. Check the terms again."));
    return d;
  }
  async function sendTerms(s, f) {
    const amount = f.amount.trim(), price = f.price.trim(), cap = f.cap, side = f.deal ? f.deal.side : f.buy ? "SELL" : "BUY";
    const bad = ax.termsProblem(amount, price, cap);
    if (bad || !decimal(amount) || !decimal(price) || (cap != null && decimal(cap) && units(amount,30) > units(cap,30))) throw Error(bad || I18N.t("Check the amount and try again."));
    await checkMarket(s);
    const w = await s.ctx.api.axWallet(true), funding = funds(w, f.buy, amount, price, 1);
    if (w.currency !== "minima" || funding.err) throw Error(funding.err || I18N.t("The market changed. Check the quote again."));
    const api = s.ctx.api;
    const d = f.deal && await freshDeal(s, f.deal);
    const lp = f.lp && liveProvider((await api.axOtc()).board, f.lp);
    if (f.lp && !lp) throw Error(I18N.t("The provider changed the offer. Check it again."));
    await checkMarket(s);
    if (s.form !== f || f.amount.trim() !== amount || f.price.trim() !== price) return;
    const result = d ? await ax.Act.otcDeal(api, ui(s), d.ref, "counter", amount, price) : await ax.Act.otcPropose(api, ui(s), lp, side, amount, price);
    if (result && !result.err) { s.form = null; s.track = true; }
  }
  async function respond(s, deal, action) {
    if (!canDeal(deal)) return;
    const api = s.ctx.api;
    const confirm = async (...args) => {
      if (!await s.ctx.dialog(...args)) return false;
      await checkMarket(s);
      await freshDeal(s, deal);
      if (action === "accept") {
        const w = await api.axWallet(true), funding = funds(w, buying(deal.role, deal.side), deal.amount, deal.price, 1);
        if (w.currency !== "minima" || funding.err) throw Error(funding.err || I18N.t("The market changed. Check the quote again."));
      }
      await checkMarket(s);
      return true;
    };
    if (action === "decline" && !await confirm(I18N.t("Decline"), I18N.t("Decline this private deal?"), I18N.t("Decline"))) return;
    await checkMarket(s);
    const result = await ax.Act.otcDeal(api, { say: ui(s).say, confirm }, deal.ref, action === "decline" ? "reject" : "accept", null, null, Object.assign({ ccy: "MINIMA" }, deal));
    if (result && !result.err) s.track = true;
  }
  async function money(s, fn) {
    if (s.pending) return;
    s.pending = true; s.note = ""; paint(s);
    try { await s.ctx.money(fn); }
    catch(e) { if (active(s)) s.note = I18N.t(ax.mx(e.message).replace(/^.*?Error: /, "")); }
    finally { s.pending = false; if (active(s)) { paint(s); refresh(s.host); } }
  }
  function click(s, act) {
    if (!active(s) || s.pending) return;
    if (act === "swap-tab" || act === "otc-tab") {
      if (s.otc !== (act === "otc-tab")) render(s.host, s.ctx, { otc: act === "otc-tab", buy: !s.sell });
    } else if (act === "buy" || act === "sell") {
      if (s.sell !== (act === "sell")) { s.sell = lastSell = act === "sell"; setAmount(s, ""); }
    } else if (act === "all") {
      const b = s.wallet && s.wallet.bals, value = b && (s.sell ? b.minima : b.usdt);
      if (decimal(value)) setAmount(s, amountText(value));
    } else if (act === "partial") {
      const q = quoteInfo(s.preview, s.wallet, s.sell, s.amount);
      if (q.partial && !q.err) setAmount(s, q.pay);
    } else if (act === "fund") s.ctx.addFunds();
    else if (act === "advanced") s.ctx.advanced("atomix", s.otc ? "otc" : "swap");
    else if (act === "activity") s.ctx.activity();
    else if (act === "switch") return money(s, async () => {
      if (active(s) && nodeState(s).running) await s.ctx.api.axSwitchCurrency(wanted(s), true);
    });
    else if (act === "review") return money(s, () => review(s));
    else if (act.startsWith("lp-")) {
      const [,side,i] = act.split("-"), p = sortedProviders(s.board.board)[i];
      if (p) openTerms(s, p, null, side === "buy", Number(i));
    } else if (act.startsWith("deal-")) {
      const [,a,i] = act.split("-"), d = s.board.deals[i];
      if (!canDeal(d)) return;
      if (a === "counter") openTerms(s, null, d, buying(d.role, d.side));
      else return money(s, () => respond(s, d, a));
    } else if (act === "cancel") { s.form = null; s.note = ""; paint(s); }
    else if (act === "offer" && s.form) return money(s, () => sendTerms(s, s.form));
    else if (act.startsWith("rate-") && s.form) {
      const f = s.form, n = Number(act.slice(5)) * (f.buy ? -1 : 1);
      f.price = ax.fmtPx(f.market * (100 + n) / 100);
      s.host.querySelector('[data-baxinput="price"]').value = f.price; paint(s);
    }
  }
  function render(host, ctx, opts = {}) {
    leave();
    const s = current = { host, ctx, otc: !!opts.otc, sell: opts.buy == null ? lastSell : !opts.buy, formId: 0, amount: "", seq: 0 };
    lastSell = s.sell;
    host.onclick = e => { const b = e.target.closest("[data-bax]"); if (b && host.contains(b) && !b.disabled) return click(s, b.dataset.bax); };
    host.oninput = e => {
      const k = e.target.dataset.baxinput;
      if (k === "pay") setAmount(s, e.target.value);
      else if (s.form && (k === "amount" || k === "price")) { s.form[k] = e.target.value; paint(s); }
    };
    paint(s); return refresh(host);
  }
  return { render, refresh, leave, quoteInfo, funds, sameDeal, canDeal, sortedProviders, liveProvider };
});
