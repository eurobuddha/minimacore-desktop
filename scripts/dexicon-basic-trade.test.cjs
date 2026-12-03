"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
require("../renderer/i18n.js");
const C = require("../renderer/dexicon-core.js"), PP = require("../renderer/dexicon-pp.js");
const Basic = require("../renderer/dexicon-basic-trade.js");

const live = () => ({ running: true, status: { ready: true, epoch: 7 }, page: { ready: true, view: { ready: true } },
  funds: C.funds("100", "100", [], []), book: { fast: [] }, orders: [] });
const yes = () => true, ui = { active: yes, retry() {} };
const quote = (quoteId, totalIn = "8", totalOut = "200", effPrice = "0.04") => ({ ok: true, quoteId, totalIn, totalOut, effPrice, priceImpact: "0.17" });

test("Pools and price chips select MxUSD by ID and keep four significant figures without float rounding", () => {
  const fake = { tok: "0xDEADBEEF", name: "MxUSD", price: "1" }, actual = { tok: PP.MXUSD.toLowerCase(), name: "USDT", price: "0.012345" };
  assert.equal(Basic.canonicalPair([fake]), undefined);
  assert.equal(Basic.canonicalPair([fake, actual]), actual);
  assert.equal(Basic.priceChip("0.012345", 0), "0.01235");
  assert.equal(Basic.priceChip("0.012345", -3), "0.01197");
  assert.equal(Basic.priceChip("0.012345", 5), "0.01296");
  assert.equal(Basic.priceChip("99999.95", 0), "100000");
});

test("a known moved pool reroutes after a fresh scan and preserves the confirmed debit and side", async () => {
  const calls = [], state = live();
  const api = {
    async ppQuote(...args) { calls.push(["quote", ...args]); return quote(calls.length, "8", calls.length > 1 ? "180" : "200"); },
    async ppScan() { calls.push(["scan"]); },
    async ppSwap(id) { calls.push(["swap", id]); if (id === 1) throw Error("Error invoking remote method 'mcd:ppSwap': Error: an input coin was already spent (the pool moved) — nothing was posted"); return { txpowid: "0xAB" }; }
  };
  const ctx = { api, state: () => state, dialog: async (_, body) => { assert.match(body, /You pay 8 MxUSD/); assert.match(body, /Quoted pool price · 1 MINIMA ≈ 0\.04 MxUSD/); assert.match(body, /amount you receive may change/); return true; } };
  const result = await Basic.poolSwap(ctx, true, "8.01", ui, () => 0, async ms => { assert.equal(ms, 4000); });
  assert.equal(result.txpowid, "0xAB");
  assert.deepEqual(calls, [["quote", PP.MXUSD, false, "8.01"], ["swap", 1], ["scan"], ["quote", PP.MXUSD, false, "8"], ["swap", 4]]);
});

test("ambiguous, pending or rejected posts never initiate a second send, even if the node echoes a retryable reason", async () => {
  for (const message of ["Node rejected txnpost", "posted, outcome unknown: pending", "Swap timed out — check Activity and your balance before retrying.",
    "posted, outcome unknown: an input coin was already spent (the pool moved) — nothing was posted", "post rejected: already in another queued transaction"]) {
    let attempts = 0;
    const ctx = { state: live, dialog: yes, api: { ppQuote: async () => quote(1), ppSwap: async () => { attempts++; throw Error(message); } } };
    await assert.rejects(Basic.poolSwap(ctx, false, "8", ui), e => e.message === message);
    assert.equal(attempts, 1);
  }
});

test("confirmation, available funds, the five minute deadline, and leaving are checked before writes", async () => {
  let attempts = 0, now = 0;
  const ctx = { state: live, dialog: () => false, api: { ppQuote: async () => quote(1), ppSwap: async () => { attempts++; throw Error("This quote expired — re-enter the amount to get a fresh quote."); } } };
  await Basic.poolSwap(ctx, true, "8", ui);
  assert.equal(attempts, 0);
  ctx.dialog = yes; ctx.state = () => ({ funds: C.funds("100", "7", [], []) });
  await assert.rejects(Basic.poolSwap(ctx, true, "8", ui), /balance changed/);
  assert.equal(attempts, 0);
  ctx.state = live;
  await assert.rejects(Basic.poolSwap(ctx, false, "8", ui, () => now, async () => { now += 300000; }), /in time/);
  assert.equal(attempts, 1);
  let here = true; ctx.dialog = () => { here = false; return true; };
  await Basic.poolSwap(ctx, false, "8", { active: () => here });
  assert.equal(attempts, 1);
});

test("an out-of-bounds quote cannot spend more than the amount entered or the fixed confirmed debit", async () => {
  const ctx = { state: live, dialog: yes, api: { ppQuote: async () => quote(1, "9"), ppSwap: () => assert.fail("out-of-bounds spend") } };
  await assert.rejects(Basic.poolSwap(ctx, true, "8", ui), /quote or available balance changed/);
});

const order = (side, price, minima, ours = false) => ({ side, price, minima, ours });
function exchange(state, confirm = yes) {
  const calls = [];
  return { calls, ctx: { state: () => state, dialog: confirm,
    api: { dxCommand: async args => { calls.push(args); } }, drive: async (act, args) => { calls.push([act, args]); return {}; } } };
}
test("Exchange partially takes only others' orders inside the reviewed buy limit and never rests a remainder", async () => {
  const s = live();
  s.book.fast = [order("sell", "0.05", "40", true), order("sell", "0.1", "7"), order("sell", "0.15", "2"), order("sell", "0.21", "90")];
  const model = Basic.ticket(s, true, "30", "0.2", "0.18");
  assert.equal(model.quantity, "9");
  assert.equal(model.expected.worst, "0.15");
  assert.match(model.note, /remainder/);
  const { ctx, calls } = exchange(s, (_, body) => { assert.match(body, /Buy 9 MINIMA/); return true; });
  await Basic.exchangeOrder(ctx, true, "30", "0.2", "0.18", yes);
  assert.deepEqual(calls, [{ op: "reviewed", buy: true, price: "0.2", amount: "9" },
    ["place", { layer: "fast", buy: true, price: "0.2", amount: "9", expect: "take", take: "9", worst: "0.15" }]]);
});

test("Exchange guards both sides, minimum and precision, balance, exchange readiness and typed limits", async () => {
  const s = live(), sell = (...args) => Basic.ticket(s, false, ...args);
  assert.match(sell("0.009", "1").note, /smallest order/);
  assert.match(sell("1.123456789", "1").note, /8 decimals/);
  assert.equal(sell("101", "1").action, "fund");
  assert.equal(Basic.ticket(s, true, "20", "10").action, "atomix");
  assert.match(sell("5", "1.251", "1").note, /far/);
  assert.match(Basic.ticket(s, true, "5", "0.79", "1").note, /far/);
  s.book.fast = [order("buy", "0.9", "4"), order("buy", "1.1", "2")];
  assert.equal(sell("4", "1", "1").quantity, "2");
  const { ctx, calls } = exchange(s, () => false);
  await Basic.exchangeOrder(ctx, false, "2", "1", "", yes);
  assert.deepEqual(calls, []);
  s.blocker = { text: "No relay" }; assert.equal(sell("1", "1").note, "No relay");
  delete s.blocker; s.page.view.ready = false; assert.equal(sell("1", "1").ok, undefined);
});

test("an exchange book move cannot silently change a reviewed take into a rest, rest into take or change the worst price", async () => {
  for (const [a, b] of [[[], [order("sell", "0.8", "5")]], [[order("sell", "0.8", "5")], []],
    [[order("sell", "0.8", "5")], [order("sell", "0.9", "5")]]]) {
    const s = live(); s.book.fast = a;
    const { ctx, calls } = exchange(s, () => { s.book.fast = b; return true; });
    await assert.rejects(Basic.exchangeOrder(ctx, true, "5", "1", "1", yes), /book moved/);
    assert.deepEqual(calls, []);
  }
});

test("a resting order signs only the reviewed FAST placement; a refusal is surfaced", async () => {
  const s = live();
  s.book.fast = [order("buy", "0.9", "5", true)];
  const { ctx, calls } = exchange(s);
  await Basic.exchangeOrder(ctx, false, "2.1", "0.9", "", yes);
  assert.deepEqual(calls[1], ["place", { layer: "fast", buy: false, price: "0.9", amount: "2.1", expect: "rest" }]);
  ctx.drive = async () => ({ error: "The book moved. Nothing was signed." });
  await assert.rejects(Basic.exchangeOrder(ctx, false, "2.1", "0.9", "", yes), /Nothing was signed/);
});

// Like the existing Dexicon UI harness, run renderer event handlers on ordinary objects in Node.
function hostForVenue() {
  const els = new Map();
  const element = (ds = {}) => ({ dataset: ds, value: "", disabled: false, textContent: "", innerHTML: "",
    setAttribute(k,v) { this[k] = v; }, appendChild(child) { this.child = child; }, closest() { return this; } });
  const host = {
    ownerDocument: { createElement: () => element() }, contains: () => true,
    set innerHTML(html) {
      els.clear();
      for (const match of html.matchAll(/data-(action|bt)="([^"]+)"/g)) {
        els.set('[data-' + match[1] + '="' + match[2] + '"]', element({ [match[1]]: match[2] }));
      }
    },
    querySelector: name => els.get(name),
    field: name => host.querySelector('[data-bt="' + name + '"]'),
    type(name,value) { const el = host.field(name); el.value = value; host.oninput({target:el}); },
    click(action, data = {}) { host.onclick({target:element(Object.assign({action},data))}); }
  };
  return host;
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("Pools form ignores late quotes for an older input, uses canonical id, and a direction switch resets the ticket", async () => {
  const host = hostForVenue(), quotes = [];
  const ctx = { state: live, api: { ppStatus: async () => ({ready:true}), ppAggregate: async () => [{tok: PP.MXUSD,price:"0.003129876789012345678901234567890123456789"}], ppScan: async () => {},
    ppQuote: (...args) => new Promise(resolve => quotes.push({args,resolve})) } };
  await Basic.render("pools",host,ctx,{buy:true});
  assert.equal(host.field("rate").textContent,"Pool price · 1 MINIMA ≈ 0.003129 MxUSD");
  host.type("amount","23"); host.type("amount","8");
  assert.equal(host.field("rate").textContent,"");
  assert.deepEqual(quotes.map(x=>x.args), [[PP.MXUSD,false,"23"],[PP.MXUSD,false,"8"]]);
  quotes[1].resolve(quote(2,"8","200","0.03999999999999999999999999999999999999999")); await tick();
  assert.equal(host.field("out").textContent,"200");
  assert.equal(host.field("rate").textContent,"Quoted pool price · 1 MINIMA ≈ 0.03999 MxUSD");
  quotes[0].resolve(quote(1,"23","599")); await tick();
  assert.equal(host.field("out").textContent,"200");
  assert.equal(host.field("rate").textContent,"Quoted pool price · 1 MINIMA ≈ 0.03999 MxUSD");
  assert.equal(host.field("submit").disabled,false);
  host.click("sell");
  assert.equal(host.field("amount").value,"");
  assert.equal(host.field("submit").disabled,true);
  host.click("max");
  assert.deepEqual(quotes[2].args,[PP.MXUSD,true,"100"]);
  quotes[2].resolve(quote(3,"100","0.00987654","0.0000987654")); await tick();
  assert.equal(host.field("rate").textContent,"Quoted pool price · 1 MINIMA ≈ 0.00009876 MxUSD");
  host.type("amount","22"); quotes[3].resolve({ok:false}); await tick();
  assert.equal(host.field("rate").textContent,"");
  Basic.leave();
});

test("Exchange open orders list and cancel button use the same live order id after review", async () => {
  const host=hostForVenue(), s=live(), dialogs=[], actions=[];
  let answer=false;
  s.orders=[{status:"cancelled",price:"1",remaining:"9",orderId:"old"}, {status:"live",price:"2",amount:"6",remaining:"5",side:"sell",orderId:"mine"}];
  const ctx={state:()=>s, api:{ppStatus:async()=>({ready:true}),ppScan:async()=>{},ppAggregate:async()=>[{tok:PP.MXUSD,price:"0.5"}]},
    money:fn=>fn(), dialog:(...args)=>{dialogs.push(args);return answer;},drive:async(act,args)=>{actions.push([act,args]);return {};} };
  await Basic.render("exchange",host,ctx);
  assert.equal(host.field("price").value,"0.5");
  assert.match(host.field("orders").innerHTML,/1 MINIMA filled/);
  assert.doesNotMatch(host.field("orders").innerHTML,/9 MINIMA/);
  host.click("cancel",{order:"0"}); await tick();
  assert.match(dialogs[0][1],/5 MINIMA at 2 MxUSD/); assert.deepEqual(actions,[]);
  answer=true; host.click("cancel",{order:"0"}); await tick();
  assert.deepEqual(actions,[["cancelFast",{orderId:"mine"}]]);
  host.click("price",{step:"-5"}); assert.equal(host.field("price").value,"0.475");
  host.type("price",""); await Basic.refresh("exchange",host,ctx);
  assert.equal(host.field("price").value,"");
  Basic.leave();
});
