"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const ax = require("../renderer/dexicon-basic-ax.js");
const host = () => ({
  nodes: new Map(),
  contains: () => true,
  querySelector(key) { if (!this.nodes.has(key)) this.nodes.set(key, { innerHTML: "", value: "" }); return this.nodes.get(key); },
  part(k) { return this.querySelector('[data-baxnode="' + k + '"]').innerHTML; },
  press(bax) { return this.onclick({ target: { closest: () => ({ dataset: { bax } }) } }); },
  type(k, value) { this.oninput({ target: { value, dataset: { baxinput: k } } }); }
});
const wallet = currency => ({ currency, label: currency === "minima" ? "MINIMA" : "MxUSD", bals: { ethWei: "10000", buyFeeWei: "12", sellFeeWei: "10", minima: "20", usdt: "24" } });
const q = (sell, partial = false) => ({ sell, label: "MxUSD", quoteId: "frozen", plan: { partial, legs: [{ minima: "10", usdt: "10.25", maker: "maker" }] } });
const lp = { cid: "lp", mpk: "key", eth: "address", sell: 2, buy: 4 };
const deal = { ref: "d1", role: "LP", side: "BUY", peerCommsId: "peer", amount: "2", price: "1.1", currency: "minima", status: "PROPOSED", whoseTurn: "ME" };
function environment(opts = {}) {
  const h = host(), calls = [], board = { board: [lp], deals: [Object.assign({}, deal)] }, state = { ready: true, currency: opts.otc ? "minima" : "mxusdt" };
  const api = {
    axStatus: async () => state, axOtc: async () => structuredClone(board), axBook: async () => ({ currency: state.currency, bestBid: 1, bestAsk: 1.1 }),
    axWallet: async () => wallet(state.currency),
    axSwitchCurrency: async (...args) => { calls.push(["switch", ...args]); state.currency = args[0]; },
    axSwapPreview: async sell => q(sell), axQuote: async (...args) => { calls.push(["quote", ...args]); return q(args[0]); },
    axSwap: async id => { calls.push(["swap",id]); return { ok: 1, of: 1 }; },
    axOtcPropose: async (...args) => { calls.push(["offer",...args]); return {ok:true}; },
    axOtcDeal: async (...args) => { calls.push(["deal",...args]); return {ok:true}; }
  };
  const ctx = { api, money: fn => fn(), dialog: async (...args) => { calls.push(["dialog", ...args]); return true; }, activity() {}, addFunds() {} };
  return { h, api, ctx, calls, board, state, enter: () => ax.render(h, ctx, opts) };
}
test.afterEach(() => ax.leave());
test("home entry only reads, direction sizes USDT or MxUSD, only the reviewed frozen ID is sent", async () => {
  for (const buy of [true,false]) {
    const { h, calls, enter } = environment({ buy }); await enter(); assert.deepEqual(calls, []);
    h.type("pay", buy ? "10.25" : "10");
    await Promise.all([h.press("review"), h.press("review")]);
    assert.deepEqual(calls.map(x=>x[0]),["quote","dialog","swap"]);
    assert.equal(calls[0][1], !buy); assert.equal(calls[0][2], buy ? "10.25" : "10");
    assert.equal(calls[0][4], true); assert.equal(calls[2][1],"frozen");
    assert.match(calls[1][2], /Estimated Ethereum fee/); assert.match(h.part("notice"),/Activity/);
  }
});
test("budget cap, partial fill, gas shortfall and changed market each stop a swap", async () => {
  const { h, api, ctx, state, calls, enter } = environment({buy:true}); await enter();
  h.type("pay","10.249999"); await h.press("review"); assert.equal(calls.length,1);
  api.axQuote = async () => q(false,true);
  h.type("pay","12"); await h.press("review"); assert.match(h.part("action"), /Use 10.25 USDT/);
  await h.press("partial"); assert.equal(h.querySelector('[data-baxinput="pay"]').value,"10.25");
  api.axQuote = async () => q(false); api.axWallet = async () => {const w=wallet("mxusdt");w.bals.ethWei="0";return w;};
  await h.press("review"); assert.match(h.part("action"), /Add funds/);
  api.axWallet = async () => wallet("mxusdt"); ctx.dialog = async () => {state.currency="minima"; return true;};
  await h.press("review"); assert.equal(calls.some(x=>x[0]==="swap"),false);
});
test("altering the ticket or leaving during review cannot execute it", async () => {
  for (const action of ["leave","edit","cancel"]) {
    const {h,ctx,calls,enter} = environment({buy:true}); await enter();
    h.type("pay","12"); ctx.dialog = async () => { if(action==="leave") ax.leave(); else if(action==="edit") h.type("pay","10"); return action!=="cancel"; };
    await h.press("review"); assert.equal(calls.some(x=>x[0]==="swap"),false);
  }
});
test("an explicit switch requests an idle market and landing on the wrong book writes nothing",async()=>{
  const {h,calls,enter,state}=environment({otc:true}); state.currency="mxusdt";
  await enter(); assert.deepEqual(calls,[]); assert.match(h.part("body"),/Switch now/);
  await h.press("switch"); assert.deepEqual(calls,[["switch","minima",true]]);
});
test("private proposal and counter carry the approved side, amount, and price; declines never accept",async()=>{
  for(const action of ["lp-buy-0","lp-sell-0","deal-counter-0","deal-decline-0","deal-accept-0"]) {
    const {h,calls,enter}=environment({otc:true}); await enter();
    assert.match(h.part("body"),/Provider A/); await h.press(action);
    if(action.includes("lp-") || action.includes("counter")) { h.type("amount","2");h.type("price","1.1"); await h.press("offer");}
    const last=calls.at(-1);
    if(action.startsWith("lp-")) assert.deepEqual(last,["offer",{cid:lp.cid,mpk:lp.mpk,eth:lp.eth},action.includes("buy")?"SELL":"BUY","2","1.1"]);
    else if(action.includes("counter")) assert.deepEqual(last,["deal","d1","counter","2","1.1"]);
    else if(action.includes("accept")) assert.deepEqual(last,["deal","d1","accept","2","1.1","BUY"]);
    else assert.deepEqual(last,["deal","d1","reject"]);
  }
});
test("OTC rejects a stale quote, another currency, funding shortfalls and altered counterparty identity",async()=>{
  const {h,calls,board,ctx,enter}=environment({otc:true}); await enter();
  await h.press("lp-buy-0");h.type("amount","2");h.type("price","15");await h.press("offer");
  assert.match(h.part("notice"),/Not enough USDT/);
  h.type("price","1");board.board=[Object.assign({},lp,{eth:"changed"})];await h.press("offer");assert.match(h.part("notice"),/changed/);
  await h.press("cancel");ctx.dialog=async()=>{board.deals[0].price="2";return true;};
  await h.press("deal-accept-0");assert.equal(calls.length,0);
  board.deals[0].currency="mxusdt"; assert.equal(ax.canDeal(board.deals[0]),false);
});
