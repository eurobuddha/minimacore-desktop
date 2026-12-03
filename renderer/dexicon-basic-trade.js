/* BasicPools.java and BasicExchange.java from Dexicon 0.3.92, on the Desktop engines. */
(function (root, factory) {
  const common = typeof module === "object" && module.exports;
  const venue = factory(common ? require("./dexicon-core.js") : root.DexCore,
    common ? require("./dexicon-pp.js") : root.DexPools);
  if (common) module.exports = venue;
  else root.DexBasicTrade = venue;
})(this, function (C, PP) {
  "use strict";
  const positive = (s) => { const n = C.dec(s); return n && n.v > 0n ? n : null; };
  const normal = (s) => String(s).trim().replace(/^\.(\d+)/, "0.$1");
  const poolAmount = (s, buy) => {
    const d = positive(normal(s));
    return d && d.s <= (buy ? 8 : 16) ? C.str(d) : null;
  };
  const canonicalPair = (rows) => (rows || []).find(row => PP.isMxusd(row.tok));
  const free = (state, buy) => state.funds && state.funds.known ? C.freeFor(state.funds, buy) : null;
  const errorText = e => C.refusal(String(e && e.message || e));
  const payCoin = buy => buy ? "MxUSD" : "MINIMA";
  const receiveCoin = buy => buy ? "MINIMA" : "MxUSD";

  // Compare only specific errors issued before this swap's broadcast; a node-supplied suffix
  // on an unknown post may contain the same words and must never authorize another send.
  function safeRetry(e) {
    const message = String(e && e.message || e).replace(/^Error invoking remote method 'mcd:ppSwap': (?:Error: )?/, "");
    return ["an input coin was already spent (the pool moved) — nothing was posted",
      "An input is already submitted, or input reservation storage is unavailable. Wait for confirmation and refresh.",
      "This quote expired — re-enter the amount to get a fresh quote."].includes(message);
  }

  function poolPrice(value) {
    const rate = C.poolRate(value);
    if (!rate || rate.v === 0n) return "";
    const unit = 10n ** BigInt(Math.max(0, rate.v.toString().length - 4));
    return C.str({ v: rate.v / unit * unit, s: rate.s });
  }

  function quotedPrice(q) {
    return I18N.t("Quoted pool price · 1 MINIMA ≈ {price} MxUSD", { price: poolPrice(q.effPrice) });
  }

  // The confirmed input and direction never change. The signed quote id is used exactly once.
  async function poolSwap(ctx, buy, amount, ui, clock = Date.now, delay = ms => new Promise(r => setTimeout(r, ms))) {
    const api = ctx.api, asset = payCoin(buy), direction = !buy;
    const quote = input => api.ppQuote(PP.MXUSD, direction, input);
    const enough = input => { const available = free(ctx.state(), buy); return available && C.cmp(input, available) <= 0; };
    const check = (q, cap) => q && q.ok && q.quoteId && positive(q.totalIn) && positive(q.totalOut)
      && C.cmp(C.dec(q.totalIn), cap) <= 0;
    const input = positive(amount);
    if (!input || !ui.active()) return;
    let q = await quote(amount);
    if (!check(q, input) || !enough(C.dec(q.totalIn))) throw Error(I18N.t("The quote or available balance changed. Review the swap again."));
    const fixed = C.str(C.dec(q.totalIn)), limit = C.dec(fixed);
    if (!ui.active() || !await ctx.dialog(buy ? I18N.t("Buy MINIMA") : I18N.t("Sell MINIMA"),
      I18N.t("You pay {pay}. You get about {get}. Price impact {impact}%. Settlement takes about a minute.", {
        pay: fixed + " " + asset, get: q.totalOut + " " + receiveCoin(buy), impact: q.priceImpact
      }) + "\n" + quotedPrice(q) + "\n\n" + I18N.t("If the pool moves, Dexicon will re-price this amount at the best available pool price for up to five minutes. The amount you receive may change."), I18N.t("Swap"))) return;
    const deadline = clock() + 300000;
    let lastFailure;
    while (ui.active() && clock() < deadline) {
      if (check(q, limit) && C.cmp(C.dec(q.totalIn), limit) === 0) {
        if (!enough(limit)) throw Error(I18N.t("The available balance changed. Review the swap again."));
        try {
          const result = await api.ppSwap(q.quoteId);
          if (!result || !result.txpowid) throw Error(I18N.t("Check Activity before trying again."));
          return result;
        } catch (e) {
          if (!safeRetry(e)) throw e;
          lastFailure = e;
        }
      }
      ui.retry();
      await delay(4000);
      if (!ui.active() || clock() >= deadline) break;
      await api.ppScan();
      if (!ui.active() || clock() >= deadline) break;
      q = await quote(fixed);
    }
    if (ui.active()) throw Error(I18N.t("The pool price could not be matched in time. Nothing was posted.") + (lastFailure ? " " + errorText(lastFailure) : ""));
  }

  // Round to four significant figures just like BasicExchange.fmtPrice, without passing prices through Number.
  function priceChip(market, step) {
    if (!positive(market)) return "";
    const n = C.mul(C.dec(market), C.dec(String(100 + step)));
    const extra = Math.max(0, n.v.toString().length - 4), unit = 10n ** BigInt(extra);
    return C.str({ v: ((n.v + unit / 2n) / unit) * unit, s: n.s + 2 });
  }

  function ticket(state, buy, amount, price, market) {
    if (!state.running || !state.status || !state.status.ready || !state.page || !state.page.ready || !state.page.view || !state.page.view.ready)
      return { note: I18N.t("Waiting for the node and the FAST order book.") };
    if (state.blocker) return { note: String(state.blocker.text) };
    if (state.page.trading) return { note: I18N.t("A trade is already in progress.") };
    if (!state.book || !state.funds || !state.funds.known) return { note: I18N.t("Waiting for your available balance and order book.") };
    const a = normal(amount), p = normal(price);
    if (!a || !p) return {};
    const plan = C.plan(state.book, buy, p, a, state.funds);
    if (!plan.ok) return { note: plan.why || I18N.t("Enter a valid price and amount.") };
    if (C.cmp(plan.amount, C.dec("0.01")) < 0) return { note: I18N.t("The smallest order is 0.01 MINIMA.") };
    if (plan.short.v) return { note: I18N.t("Not enough {asset}.", { asset: payCoin(buy) }), action: buy ? "atomix" : "fund" };
    if (plan.stuck) return { note: I18N.t("Nothing can be taken in this amount") };
    const quantity = plan.fast ? plan.take : plan.amount;
    // Each FAST leg can round a payment separately. Show an actual bound on the reviewed legs.
    const atLimit = C.mul(quantity, plan.price);
    const total = buy ? C.up(atLimit, 8) : C.down(atLimit, 8);
    const bound = plan.fast && (buy ? C.cmp(plan.pay, total) > 0 : C.cmp(plan.get, total) < 0)
      ? (buy ? plan.pay : plan.get) : total;
    const far = positive(market) && (buy ? C.cmp(plan.price, C.mul(C.dec(market), C.dec("0.8"))) < 0
      : C.cmp(plan.price, C.mul(C.dec(market), C.dec("1.25"))) > 0);
    let note = plan.fast ? C.cmp(quantity, plan.amount) < 0
      ? I18N.t("Only {amount} MINIMA can fill now. The remainder will not be placed.", { amount: C.str(quantity) })
      : I18N.t("Fills right away at your price or better.") : I18N.t("Waits for a match. You can cancel your order at any time.");
    if (!plan.fast && far) note += " " + I18N.t("This price is far from today’s market, so your order may wait a long time.");
    return { ok: true, buy, price: C.str(plan.price), quantity: C.str(quantity), bound: C.str(bound), fast: plan.fast,
      expected: C.expectOf(plan), note };
  }

  async function exchangeOrder(ctx, buy, amount, price, market, active) {
    const reviewed = ticket(ctx.state(), buy, amount, price, market);
    if (!reviewed.ok || !active()) return;
    const title = reviewed.fast ? buy ? I18N.t("Buy MINIMA now") : I18N.t("Sell MINIMA now") : buy ? I18N.t("Place buy order") : I18N.t("Place sell order");
    const limits = buy ? I18N.t("Buy {quantity} MINIMA at {price} MxUSD or less. Pay at most {bound} MxUSD.", reviewed)
      : I18N.t("Sell {quantity} MINIMA at {price} MxUSD or more. Receive at least {bound} MxUSD.", reviewed);
    const timing = reviewed.fast ? I18N.t("The other side signs before the trade settles. An unanswered take may still fill.")
      : I18N.t("Coins stay in your wallet until matched. Keep Dexicon running to sign the match. Cancel any time.");
    if (!await ctx.dialog(title, limits + "\n\n" + timing, reviewed.fast ? I18N.t("Confirm") : I18N.t("Place order")) || !active()) return;
    // Repeat planning on the reviewed quantity. The frame also checks take/rest, exact quantity and
    // worst price immediately before placement; a book move cannot turn a take into a standing order.
    const now = ticket(ctx.state(), buy, reviewed.quantity, reviewed.price, market);
    if (!now.ok || now.fast !== reviewed.fast || now.quantity !== reviewed.quantity ||
        now.expected.worst !== reviewed.expected.worst ||
        (buy ? C.cmp(C.dec(now.bound), C.dec(reviewed.bound)) > 0 : C.cmp(C.dec(now.bound), C.dec(reviewed.bound)) < 0))
      throw Error(I18N.t("The book moved. Review again"));
    const args = { buy, price: reviewed.price, amount: reviewed.quantity };
    await ctx.api.dxCommand(Object.assign({ op: "reviewed" }, args));
    if (!active()) return;
    const reply = await ctx.drive("place", Object.assign({ layer: "fast" }, args, reviewed.expected));
    if (!reply || reply.error || reply.asked) throw Error(reply && reply.error || I18N.t("Check Activity before trying again."));
    return reviewed;
  }

  let view = null;
  const forms = {
    pools: { buy: true, amount: "" },
    exchange: { buy: true, amount: "", price: "", seeded: false }
  };
  const field = (v, key) => v.host.querySelector('[data-bt="' + key + '"]');
  const isHere = v => view === v;
  function setSide(form, buy) {
    if (buy !== form.buy) Object.assign(form, { buy, amount: "", price: "", seeded: false });
  }
  function skeleton(pool) {
    return `<section class="bt-page">
      <header class="bt-head"><span aria-hidden="true">${pool ? "②" : "③"}</span><div><h2>${pool ? I18N.th("Pools") : I18N.th("Exchange")}</h2>
        <p>${pool ? I18N.th("Swap MxUSD for MINIMA at today’s price") : I18N.th("Buy or sell MINIMA at your own price")}</p></div></header>
      <div class="bt-side" role="group" aria-label="${I18N.th("Side")}"><button data-action="buy">${I18N.th("Buy MINIMA")}</button><button data-action="sell">${I18N.th("Sell MINIMA")}</button></div>
      <div class="bt-card">
        <label><span>${pool ? I18N.th("You pay") : I18N.th("How much MINIMA")}</span><span class="bt-leg">
          <input data-bt="amount" maxlength="44" autocomplete="off" inputmode="decimal" placeholder="0"><b data-bt="pay"></b></span></label>
        ${pool ? '<button class="bt-available" data-bt="available" data-action="max"></button>' : '<div class="bt-available" data-bt="available"></div>'}
        <hr>
        ${pool ? `<div class="bt-caption">${I18N.th("You get about")}</div><div class="bt-leg"><output data-bt="out">0</output><b data-bt="receive"></b></div><p data-bt="rate"></p>`
          : `<label><span>${I18N.th("Your price · MxUSD per MINIMA")}</span><input data-bt="price" maxlength="44" autocomplete="off" inputmode="decimal" placeholder="0"></label>
              <div class="bt-chips" data-bt="chips"></div><hr><strong data-bt="total"></strong>`}
      </div>
      ${pool ? `<p class="bt-explain">${I18N.th("If the pool moves, Dexicon will re-price this amount at the best available pool price for up to five minutes. The amount you receive may change.")}</p>` : ""}
      <div class="bt-note" data-bt="note" role="status"></div>
      <button class="bt-next" data-action="submit" data-bt="submit" disabled></button>
      <div data-bt="orders"></div></section>`;
  }

  function paint(v) {
    if (!isHere(v)) return;
    const { ctx, form, pool } = v, { buy } = form;
    const s = ctx.state(), available = free(s, buy), asset = payCoin(buy), busy = C.gate.on || !!v.progress;
    for (const side of ["buy", "sell"]) {
      const button = v.host.querySelector('[data-action="' + side + '"]');
      button.setAttribute("aria-pressed", String((side === "buy") === buy));
      button.disabled = busy;
    }
    for (const name of pool ? ["amount"] : ["amount", "price"]) {
      const input = field(v, name);
      if (input.value !== form[name]) input.value = form[name];
      input.disabled = busy;
    }
    field(v, "pay").textContent = pool ? asset : "MINIMA";
    field(v, "available").textContent = available && s.running ? (pool ? I18N.t("Available {amount} {asset} · use all", { amount: C.str(available), asset })
      : I18N.t("Available {amount} {asset}", { amount: C.str(available), asset })) : "";
    let note = "", action = "", ok = false, label;
    if (pool) {
      const q = v.quote;
      field(v, "available").disabled = busy || !available;
      field(v, "receive").textContent = receiveCoin(buy);
      field(v, "rate").textContent = q && q.ok ? quotedPrice(q)
        : !form.amount && v.market ? I18N.t("Pool price · 1 MINIMA ≈ {price} MxUSD", { price: poolPrice(v.market) }) : "";
      field(v, "out").textContent = q && q.ok ? q.totalOut : form.amount ? "—" : "0";
      label = buy ? I18N.t("Buy MINIMA") : I18N.t("Sell MINIMA");
      if (!s.running || !v.up) note = I18N.t("Waiting for the node and pools.");
      else if (!v.pair) { note = I18N.t("No MxUSD pools are available. You can set your own price on Exchange."); action = "exchange"; }
      else if (form.amount && !poolAmount(form.amount, buy)) note = I18N.t("Enter a valid amount.");
      else if (form.amount && q && !q.ok) { note = I18N.t("The pools cannot fill this amount. Try a smaller amount or set a price on Exchange."); action = "exchange"; }
      else if (q && q.ok && positive(q.totalIn) && positive(q.totalOut)) {
        if (!available) note = I18N.t("Waiting for your available balance and order book.");
        else if (C.cmp(C.dec(q.totalIn), available) > 0) { note = I18N.t("Not enough {asset}.", { asset }); action = buy ? "atomix" : "fund"; }
        else {
          ok = true;
          label = buy ? I18N.t("Buy {amount} MINIMA", { amount: q.totalOut }) : I18N.t("Sell {amount} MINIMA", { amount: q.totalIn });
          note = I18N.t("Price impact {impact}% · Pool fee 0.5% included.", { impact: q.priceImpact });
          if (C.dec(q.priceImpact) && C.cmp(C.dec(q.priceImpact), C.dec("3")) > 0) { note += " " + I18N.t("For a large trade, setting your own price may get you more."); action = "exchange"; }
        }
      }
    } else {
      const model = ticket(s, buy, form.amount, form.price, v.market);
      ok = model.ok; note = model.note; action = model.action;
      label = model.fast ? buy ? I18N.t("Buy {amount} MINIMA now", { amount: model.quantity }) : I18N.t("Sell {amount} MINIMA now", { amount: model.quantity })
        : buy ? I18N.t("Place buy order") : I18N.t("Place sell order");
      field(v, "total").textContent = buy ? I18N.t("You pay up to {amt} MxUSD", { amt: model.bound || "0" }) : I18N.t("You get at least {amt} MxUSD", { amt: model.bound || "0" });
      const chipKey = [v.market, buy, busy].join("|");
      if (v.chips !== chipKey) {
        v.chips = chipKey;
        field(v, "chips").innerHTML = v.market ? [0, 1, 3, 5].map(n => {
          const step = buy ? -n : n;
          return `<button data-action="price" data-step="${step}" ${busy ? "disabled" : ""}>${n ? (buy ? "−" : "+") + n + "%" : I18N.th("Market")}</button>`;
        }).join("") : "";
      }
      const live = (s.orders || []).filter(o => o.status === "live" && typeof o.orderId === "string" && positive(o.price) && positive(o.remaining));
      const orderKey = JSON.stringify([live.map(o => [o.orderId, o.side, o.remaining, o.amount, o.price]), busy]);
      if (v.orderKey !== orderKey) {
        v.orderKey = orderKey;
        field(v, "orders").innerHTML = live.length ? `<h3>${I18N.th("Your orders")}</h3>` + live.map((o, i) => {
          const p = { amount: o.remaining, price: o.price };
          const original = positive(o.amount), remaining = positive(o.remaining);
          const filled = original && C.cmp(original, remaining) > 0 ? C.str(C.sub(original, remaining)) : "";
          return `<div class="bt-order"><div><strong>${o.side === "sell" ? I18N.th("Sell {amount} MINIMA at {price}", p) : I18N.th("Buy {amount} MINIMA at {price}", p)}</strong>
            <small>${filled ? I18N.th("{amount} MINIMA filled", { amount: filled }) : I18N.th("Waiting for a match")}</small></div>
            <button data-action="cancel" data-order="${i}" ${busy ? "disabled" : ""}>${I18N.th("Cancel")}</button></div>`;
        }).join("") : "";
        v.orders = live;
      }
    }
    if (v.notice || v.progress) { note = v.progress || v.notice; action = v.progress ? "" : v.noticeAction; }
    if (!pool && v.placed && s.page && s.page.notice && s.page.notice !== v.placed.notice) {
      note = s.page.notice;
      action = "activity";
    }
    const noteEl = field(v, "note");
    noteEl.hidden = !note;
    noteEl.textContent = note || "";
    if (action) {
      const button = v.host.ownerDocument.createElement("button");
      button.dataset.action = action;
      button.disabled = busy;
      button.textContent = action === "exchange" ? I18N.t("Open Exchange") : action === "atomix" ? I18N.t("Swap MxUSD with USDT") : action === "activity" ? I18N.t("Activity") : I18N.t("Add funds");
      noteEl.appendChild(button);
    }
    field(v, "submit").disabled = !ok || busy;
    field(v, "submit").textContent = v.progress || label;
  }

  async function preview(v) {
    const seq = ++v.sequence;
    const { buy, amount } = v.form;
    v.quote = null;
    paint(v);
    const a = poolAmount(amount, buy);
    if (!a || !v.up || !v.pair || !isHere(v)) return;
    const q = await v.ctx.api.ppQuote(PP.MXUSD, !buy, a).catch(() => ({ ok: false }));
    if (seq === v.sequence && isHere(v)) { v.quote = q; paint(v); }
  }

  async function refresh(tab, host, ctx) {
    const v = view;
    if (!v || v.tab !== tab || v.host !== host) return;
    paint(v);
    if (v.loading || Date.now() - v.checked < 5000 || v.progress) return;
    v.loading = true; v.checked = Date.now();
    try {
      const state = ctx.state();
      const status = state.running && await ctx.api.ppStatus();
      if (!isHere(v)) return;
      v.up = !!(status && status.ready && !status.paused);
      if (v.up && Date.now() - v.scanned >= 15000) {
        v.scanned = Date.now();
        await ctx.api.ppScan();
      }
      const rows = v.up && await ctx.api.ppAggregate();
      if (!isHere(v)) return;
      v.pair = canonicalPair(rows);
      v.market = v.pair && (v.pool ? poolPrice(v.pair.price) : positive(v.pair.price)) ? v.pair.price : "";
      if (!v.pool && v.market && !v.form.seeded) {
        v.form.seeded = true;
        if (!v.form.price) v.form.price = priceChip(v.market, 0);
      }
    } catch (e) { v.up = false; v.pair = null; v.market = ""; }
    finally { v.loading = false; }
    if (isHere(v) && !v.progress) { if (v.pool) await preview(v); else paint(v); }
  }

  async function submit(v) {
    const { buy, amount, price } = v.form, { ctx } = v;
    const epoch = ctx.state().status && ctx.state().status.epoch;
    const active = () => isHere(v) && ctx.state().running && (ctx.state().status && ctx.state().status.epoch) === epoch;
    v.notice = ""; v.progress = I18N.t("Reviewing…"); paint(v);
    try {
      const result = v.pool ? await poolSwap(ctx, buy, poolAmount(amount, buy), {
        active, retry: () => { v.progress = I18N.t("Pool price moved · re-pricing…"); paint(v); }
      }) : await exchangeOrder(ctx, buy, amount, price, v.market, active);
      if (result) {
        if (v.form.buy === buy && v.form.amount === amount) v.form.amount = "";
        v.quote = null; v.sequence++;
        if (isHere(v) && (v.pool || result.fast)) ctx.activity();
        else { v.notice = I18N.t("Order submitted. Watch Your orders for its status."); v.placed = { notice: (ctx.state().page || {}).notice }; }
      }
    } catch (e) {
      v.notice = errorText(e); v.noticeAction = "activity";
    } finally { v.progress = ""; paint(v); }
  }

  async function cancel(v, order) {
    if (!order || !isHere(v)) return;
    const ok = await v.ctx.dialog(I18N.t("Cancel this order?"), I18N.t("Cancel the order for {amount} MINIMA at {price} MxUSD? Any unfilled balance stays in your wallet.", { amount: order.remaining, price: order.price }), I18N.t("Cancel the order"));
    if (!ok || !isHere(v) || !(v.ctx.state().orders || []).some(o => o.status === "live" && o.orderId === order.orderId)) return;
    const reply = await v.ctx.drive("cancelFast", { orderId: order.orderId });
    if (reply && reply.error) throw Error(reply.error);
    v.notice = I18N.t("Cancellation requested."); v.noticeAction = "";
  }

  function render(tab, host, ctx, options = {}) {
    if (tab !== "pools" && tab !== "exchange") return;
    leave();
    const form = forms[tab];
    if (typeof options.buy === "boolean") setSide(form, options.buy);
    const v = { tab, host, ctx, form, pool: tab === "pools", sequence: 0, scanned: 0, checked: 0 };
    view = v;
    host.innerHTML = skeleton(v.pool);
    host.oninput = e => {
      const name = e.target.dataset.bt;
      if (name !== "amount" && name !== "price") return;
      form[name] = e.target.value;
      if (name === "price") form.seeded = true;
      v.notice = ""; v.noticeAction = ""; v.placed = null;
      if (v.pool) preview(v); else paint(v);
    };
    host.onclick = e => {
      const b = e.target.closest("button[data-action]"); if (!b || b.disabled || !host.contains(b)) return;
      const action = b.dataset.action;
      if (action === "submit" || action === "cancel") {
        ctx.money(async () => {
          try { if (action === "submit") await submit(v); else await cancel(v, v.orders[Number(b.dataset.order)]); }
          catch (e) { v.notice = errorText(e); v.noticeAction = "activity"; }
        }).finally(() => paint(v));
        return;
      }
      if (action === "exchange" || action === "atomix") return ctx.go(action, { buy: action === "atomix" || form.buy });
      if (action === "fund") return ctx.addFunds();
      if (action === "activity") return ctx.activity();
      v.notice = ""; v.noticeAction = ""; v.placed = null;
      if (action === "buy" || action === "sell") {
        setSide(form, action === "buy");
        if (!v.pool && !form.seeded && v.market) { form.price = priceChip(v.market, 0); form.seeded = true; }
      } else if (action === "max") {
        const a = free(ctx.state(), form.buy); if (a) form.amount = C.str(a);
      } else if (action === "price") { form.price = priceChip(v.market, Number(b.dataset.step)); form.seeded = true; }
      if (v.pool) preview(v); else paint(v);
    };
    return refresh(tab, host, ctx);
  }
  function leave() {
    if (view) { view.host.onclick = null; view.host.oninput = null; view = null; }
  }
  return { render, refresh, leave, safeRetry, canonicalPair, poolSwap, exchangeOrder, ticket, priceChip };
});
