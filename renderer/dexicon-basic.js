/* The five screens of standalone Dexicon 0.3.92 BasicView. Venue actions stay in the existing Desktop hosts. */
const DexBasic = (() => {
  "use strict";
  const tabs = ["home", "atomix", "pools", "exchange", "activity"];
  const labels = {home:"Home", atomix:"AtomiX", pools:"Pools", exchange:"Exchange", activity:"Activity"};
  const icons = {home:"home", atomix:"swap", pools:"pools", exchange:"trade", activity:"activity"};
  const key = "dexicon_design_view";
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function preference() {
    try { const saved = localStorage.getItem(key); return ["basic","advanced"].includes(saved) ? saved : ""; } catch (e) { return "advanced"; }
  }
  function save(mode) { try { localStorage.setItem(key, mode); } catch (e) {} }
  // A corrupt or missing read stays Advanced. Only a successful read of all three stores establishes a new trader.
  function firstMode(sql, ax) {
    if (!sql || sql.status === false || !Array.isArray(sql.rows) || !ax || typeof ax.used !== "boolean") return "advanced";
    if (ax.used) return "advanced";
    for (const row of sql.rows) {
      if (!["myorders","activity"].includes(row.K || row.k)) continue;
      let rows;
      try { rows = JSON.parse(row.V == null ? row.v : row.V); } catch (e) { return "advanced"; }
      if (!Array.isArray(rows) || rows.length) return "advanced";
    }
    return "basic";
  }
  const btn = (act,title,sub="",badge="",tag="") => '<button class="dxb-row" data-basic="'+esc(act)+'">'+(badge ? '<span class="dxb-badge">'+esc(badge)+'</span>' : '')+'<span><strong>'+esc(title)+(tag ? ' <em>'+esc(tag)+'</em>' : '')+'</strong>'+(sub ? '<small>'+esc(sub)+'</small>' : '')+'</span><span aria-hidden="true">›</span></button>';
  const heading = label => '<h2>'+esc(I18N.t(label))+'</h2>';
  const section = label => '<h3>'+esc(I18N.t(label))+'</h3>';
  const button = (act,label) => '<button class="dx-btn" data-basic="'+esc(act)+'">'+esc(I18N.t(label))+'</button>';
  function amount(raw, digits) {
    const d = DexCore.dec(raw == null ? "" : String(raw));
    return d ? DexCore.str(DexCore.down(d,digits)) : "—";
  }
  function balance(asset,raw,digits) { return '<div><strong>'+esc(amount(raw,digits))+'</strong><span>'+asset+'</span></div>'; }
  function bar(j) {
    if (!j.steps.length) return "";
    return '<span class="dxb-bar" aria-hidden="true">'+j.steps.map((x,i)=>'<i class="'+(i<j.at ? "done" : i===j.at&&!j.end ? "current" : "")+'"></i>').join("")+'</span>';
  }
  function card(j) {
    const title = j.end ? j.endTitle : j.title;
    return '<button class="dxb-card dxb-journey" data-key="'+esc(j.key)+'"><span class="dxb-between"><strong>'+esc(j.venue+"  "+title)+'</strong><span>'+esc(j.end ? (j.end==="done"?"✓":j.end==="attention"?"!":"·") : j.steps.length ? I18N.t("{n} of {total}", {n:Math.min(j.at+1,j.steps.length),total:j.steps.length}) : "")+'</span></span>'
      +(j.line?'<small>'+esc(j.line)+'</small>':"")+(!j.end ? bar(j)+'<b>'+esc(j.now)+'</b><small>'+esc(j.expect)+'</small>':'<small>'+esc(new Date(j.ts).toLocaleString())+'</small>')+'</button>';
  }
  function home(s,rows) {
    const live = rows.find(j=>!j.end && !j.key.startsWith("o:")), eth = s.wallet && s.wallet.bals || {};
    const strip = live ? '<button class="dxb-live" data-key="'+esc(live.key)+'"><strong>'+esc(live.title)+'</strong><small>'+esc([live.now,live.expect].filter(Boolean).join(" · "))+'</small>'+bar(live)+'</button>' : "";
    return strip+heading("What would you like to do?")+'<div class="dxb-card">'+btn("dollar",I18N.t("Swap MxUSD with USDT"),I18N.t("USDT → MxUSD, or MxUSD → USDT"),"$")+btn("minima",I18N.t("Buy or sell MINIMA for MxUSD"),I18N.t("Today's price or your own"),"M")+btn("otc",I18N.t("Buy or sell MINIMA with USDT"),I18N.t("Private deal (OTC) on AtomiX"),"₮")+'</div>'
      +section("OR GO STRAIGHT TO")+'<div class="dxb-card">'+btn("atomix","AtomiX",I18N.t("USDT ⇄ MxUSD · direct deals"),"①")+btn("pools",I18N.t("Pools"),I18N.t("MxUSD → MINIMA at today's price"),"②",I18N.t("EASIEST"))+btn("exchange",I18N.t("Exchange"),I18N.t("MINIMA at your own price"),"③")+'</div>'
      +'<div class="dxb-card dxb-have"><div class="dxb-between">'+section("YOU HAVE")+button("funds","+ Add funds")+'</div><div class="dxb-balances">'+balance("MINIMA",s.balances && s.balances.minima,2)+balance("MxUSD",s.balances && s.balances.mxusd,2)+balance("USDT",eth.ethErr?null:eth.usdt,2)+balance("ETH",eth.ethErr?null:eth.eth,4)+'</div></div>';
  }
  function detail(j) {
    const outcome = j.end ? '<div class="dxb-outcome" data-end="'+esc(j.end)+'"><strong>'+esc(j.endTitle)+'</strong><p>'+esc(j.endBody)+'</p></div>' : "";
    const steps = '<ol class="dxb-steps">'+j.steps.map((label,i)=>'<li class="'+(i<j.at?"done":i===j.at&&!j.end?"current":"")+'"><strong>'+esc(label)+'</strong>'+(i===j.at&&!j.end?'<small>'+esc(j.now+" "+j.expect)+'</small>':"")+'</li>').join("")+'</ol>';
    const safety = !j.end && j.safety ? '<aside class="dxb-safe"><strong>'+esc(I18N.t("If something goes wrong"))+'</strong><p>'+esc(j.safety)+'</p></aside>' : "";
    return button("list","‹ Activity")+ '<h2>'+esc(j.title)+'</h2><p>'+esc(j.venue+"  "+j.line)+'</p>'+outcome+steps
      +(!j.end&&!j.steps.length?'<p>'+esc(j.now+" "+j.expect)+'</p>':"")+safety+(j.yourMove?button("answer","Answer the offer"):"")+(j.buyWithProceeds?button("proceeds","Buy MINIMA with it"):"")+button("advanced","See full details in Advanced ›");
  }
  function activity(rows,open,loaded) {
    const current = rows.find(j=>j.key===open);
    if (current) return detail(current);
    const live = rows.filter(j=>!j.end), ended = rows.filter(j=>j.end);
    return heading("Activity")+(rows.length ? (live.length?section("IN PROGRESS")+live.map(card).join(""):"")+(ended.length?section("EARLIER")+ended.slice(0,12).map(card).join(""):"")
      : '<p>'+esc(I18N.t(loaded ? "Nothing yet. Your swaps, orders and deals show here, with where each one is and what to expect." : "Your trading activity is not available yet."))+'</p>')+button("advanced","See everything in Advanced ›");
  }
  let tab="home", active=false, generation=0, open=null, signature="", options={}, ctx, host;
  function leave() {
    generation++;
    if (active && tab==="atomix") DexBasicAx.leave?.();
    if (active && (tab==="pools" || tab==="exchange")) DexBasicTrade.leave?.();
    if (host) { host.onclick=null; host.oninput=null; host.onchange=null; host.innerHTML=""; }
    active=false; signature="";
  }
  function mount(body, context) {
    if (active) return;
    ctx=context; host=body; active=true; signature=""; host.dataset.basicTab=tab;
    if (tab==="atomix") DexBasicAx.render(host,ctx,options);
    else if (tab==="pools" || tab==="exchange") DexBasicTrade.render(tab,host,ctx,options);
    else { host.onclick=click; refresh(); }
  }
  function refresh() {
    if (!active) return;
    if (tab==="atomix") return DexBasicAx.refresh(host,ctx);
    if (tab==="pools" || tab==="exchange") return DexBasicTrade.refresh(tab,host,ctx);
    const state=ctx.state(), rows=DexBasicJourney.all(state,Date.now());
    if (open && !rows.some(j=>j.key===open) && state.activityLoaded) open=null;
    const html='<div class="dxb-page">'+(tab==="home" ? home(state,rows) : activity(rows,open,state.activityLoaded))+'</div>';
    if (html!==signature) { signature=html; host.innerHTML=html; }
  }
  function select(next, opts={}) {
    if (!tabs.includes(next)) return;
    leave(); tab=next; options=opts || {}; open=tab==="activity" ? options.key || null : null;
  }
  async function addFunds() {
    const g=generation, choice=await ctx.pick(I18N.t("Add funds"),[I18N.t("MINIMA or MxUSD"),I18N.t("USDT or ETH")]);
    if (active && g===generation && choice!=null) await ctx.receive(choice===1);
  }
  async function click(e) {
    const b=e.target.closest("button"); if (!b) return;
    if (b.dataset.key) return ctx.activity(b.dataset.key);
    const act=b.dataset.basic, g=generation;
    if (tabs.includes(act)) return ctx.go(act);
    if (act==="dollar") return ctx.go("atomix",{buy:true});
    if (act==="list") return ctx.activity();
    if (act==="advanced") return ctx.advanced("exchange","activity");
    if (act==="answer") return ctx.go("atomix",{otc:true});
    if (act==="proceeds") return ctx.go("pools",{buy:true});
    if (act==="funds") return addFunds();
    if (act!=="minima" && act!=="otc") return;
    const side=await ctx.pick(I18N.t("Buy or sell MINIMA?"),[I18N.t("Buy MINIMA"),I18N.t("Sell MINIMA")]);
    if (side==null || !active || g!==generation) return;
    if (act==="otc") return ctx.go("atomix",{buy:side===0,otc:true});
    const price=await ctx.pick(I18N.t("At what price?"),[I18N.t("Today's price · ② Pools"),I18N.t("My own price · ③ Exchange")]);
    if (price!=null && active && g===generation) ctx.go(price===0?"pools":"exchange",{buy:side===0});
  }
  function back() {
    if (open && tab==="activity") { ctx.activity(); return true; }
    if (tab!=="home") { ctx.go("home"); return true; }
    return false;
  }
  return { tabs,labels,icons,preference,save,firstMode,select,mount,leave,refresh,back,addFunds,tab:()=>tab };
})();
if (typeof module !== "undefined" && module.exports) module.exports = DexBasic;
