/* Real Basic renderer and host entry points over fixture IPC. No browser, wallet, or network. */
"use strict";
const test = require("node:test"), assert = require("node:assert/strict"), vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
const plain = require("./i18n-plain.cjs").globals();
const C = require("../renderer/dexicon-core.js"), J = require("../renderer/dexicon-basic-journey.js"), B = require("../renderer/dexicon-basic.js");
const read = rel => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));
global.DexCore = C;
const machine = vm.runInNewContext(read("renderer/dexicon/lib/activity.js") + "; AX.activity", { AX: {} });
const empty = { exchange:{status:true,rows:[]}, ax:{used:false} };

test("first use reads actual stored orders, activity and swaps, retaining Advanced for unreadable records", () => {
  for (const sql of [empty.exchange,{rows:[{K:"myorders",V:"[]"},{k:"activity",v:"[]"}]}]) assert.equal(B.firstMode(sql,empty.ax),"basic");
  for (const sql of [null,{status:false,rows:[]},{rows:[{K:"myorders",V:"["}]},{rows:[{K:"activity",V:"{}"}]},{rows:[{K:"activity",V:"[{}]"}]}]) assert.equal(B.firstMode(sql,empty.ax),"advanced");
  assert.equal(B.firstMode(empty.exchange,{used:true}),"advanced");
  assert.equal(B.firstMode(empty.exchange,null),"advanced");
});

test("exchange outcomes use the engine stage machine, preserve uncertain failures and exact fill percentages", () => {
  const j = (stage,reason="",block=0) => J.exchange({id:"hash",ts:100000,stage,reason,side:"buy",amount:"500",mxusd:"20.5",block},10,machine);
  assert.equal(j("SENT").at,1); assert.equal(j("COSIGNED").at,2);
  assert.equal(j("REFUSED").end,"calm"); assert.equal(j("FAILED","not sent: paused").end,"calm");
  for(const stage of ["LOST","DROPPED","FAILED"]) assert.equal(j(stage,"relay timeout").endTitle,"Outcome not confirmed");
  assert.equal(j("POSTED","",8).end,""); assert.equal(j("POSTED","",7).endTitle,"Bought 500 MINIMA");
  assert.equal(J.order({orderId:"x",side:"buy",price:"0.04",amount:"500",remaining:"400",created:11}).line,"20% filled");
});

test("pool confirmations 0 through 3, proven failure and unknown posts stay distinct", () => {
  const s={type:"SWAP",summary:"Bought 100 MINIMA for 10 MxUSD",ts:11};
  for(let n=0;n<=3;n++) {
    const j=J.pool({...s,verifiedDepth:n}); assert.match(j.now+j.endBody,new RegExp(n+" of 3 confirmations"));
    assert.equal(j.end,n===3?"done":"");
  }
  assert.equal(J.pool({...s,failed:true}).end,"calm");
  assert.equal(J.pool({...s,outcome:"unknown",failed:true}).end,"attention");
  assert.equal(J.pool({...s,outcome:"unknown",verifiedDepth:3}).end,"done");
});

test("cross-chain deadlines, refund and never-locked evidence, both OTC roles and unknown token identity",()=>{
  const s={hash:"secret",status:"STARTED",role:"INITIATOR",sellamount:"20.81",selltoken:"USDT",buyamount:"20.8",buytoken:"mxusdt",created:10,vis:{blocks:true,cur:100,respondBy:110,refundAt:120}};
  const now=1700000000000;
  const j=J.atomix(s,now); assert.equal(j.title,"Swapping USDT to MxUSD"); assert.match(j.expect,/They have until \d\d:\d\d/);
  assert.equal(J.atomix({...s,vis:{...s.vis,cur:0}},now).expect,"Usually 2–5 minutes");
  assert.equal(J.atomix({...s,status:"ERROR",neverLocked:"proof"},now).end,"calm"); assert.equal(J.atomix({...s,status:"ERROR"},now).end,"attention");
  assert.equal(J.atomix({...s,status:"REFUNDED"},now).endTitle,"Nothing was lost"); assert.equal(J.atomix({...s,status:"COMPLETE"},now).buyWithProceeds,true);
  const id="0x7d397451234567"; assert.equal(J.coin(id),id);
  const d={ref:"ref",role:"INSTIGATOR",status:"COUNTERED",whoseTurn:"ME",amount:"1000",currency:"minima",price:"0.04",side:"SELL"};
  assert.equal(J.otc(d).title,"Buy 1000 MINIMA at 0.04 USDT"); assert.ok(J.otc(d).yourMove);
  assert.equal(J.otc({...d,role:"LP"}).title,"Sell 1000 MINIMA at 0.04 USDT"); assert.equal(J.otc({...d,status:"REJECTED"}).endTitle,"Declined");
  const rows=J.all({axActivity:{swaps:[s,{...s,role:"RESPONDER"}],deals:[]},hidden:new Set(["secret"])},now);
  assert.equal(rows.length,0);
});

function shell(history=Promise.resolve(empty),saved=null,enabled=true) {
  const nodes={}, hooks={}, calls=[], prefs=new Map(), picks=[]; let historyReply=history;
  if(saved) prefs.set("dexicon_design_view",saved);
  function element(id) {
    return nodes[id] ||= { id, dataset:{},style:{},attrs:{}, children:[],innerHTML:"",classList:{toggle(){}},querySelectorAll:()=>[],
      setAttribute(k,v){this.attrs[k]=v;}, addEventListener(){}, appendChild(n){this.children.push(n);}, querySelector(){return null;} };
  }
  const modes=[{dataset:{design:"basic"}},{dataset:{design:"advanced"}}].map(b=>Object.assign(b,{setAttribute(k,v){this[k]=v;}}));
  element("dxModes").querySelectorAll=()=>modes;
  const document={getElementById:element,querySelectorAll:()=>[],querySelector:()=>null,activeElement:null};
  const api={dxBasicHistory:()=>historyReply,dxStatus:async()=>({epoch:1,ready:true,started:true,block:10,relays:["test"]}), onDexicon(){},
    axWallet:async()=>({bals:{eth:"0.012345",usdt:"28.979"}}), axBasicActivity:async()=>({swaps:[],deals:[]}),
    ppActivity:async()=>[{type:"SWAP",ts:100,verifiedDepth:1,summary:"Bought 1 MINIMA for 2 MxUSD"}],
    dxBook:async()=>({fast:[]}), dxMine:async()=>({orders:[],pending:[]}),dxCommand:async()=>({status:true,rows:[]}), cmd:async()=>({status:true,response:[{tokenid:"0x00",sendable:"13.689"}]})};
  const win={...plain, AX:{activity:machine}, DexCore:C, document, mcd:api, mcdPreview:true,
    localStorage:{getItem:k=>prefs.get(k),setItem:(k,v)=>prefs.set(k,v)}, setInterval:h=>{hooks.timer=h;}, addEventListener:(k,h)=>{hooks[k]=h;},
    DexAx:{pill:()=>({}),tick(){},render:(tab)=>calls.push(["advanced",tab]),shared(){}}, DexPools:{shared(){},tick(){}},
    DexBasicAx:{render:(_h,_c,opts)=>calls.push(["atomix",opts]),refresh(){},leave(){}},
    DexBasicTrade:{render:(tab,_h,_c,opts)=>calls.push([tab,opts]),refresh(){},leave(){}} };
  win.window=win;
  for(const name of ["dexicon-basic-journey","dexicon-basic","dexicon-ui"]) vm.runInNewContext(read("renderer/"+name+".js"),win);
  const ui=vm.runInNewContext("DexUI",win), body=element("dxBasicBody");
  const click=(elementId,data)=>element(elementId).onclick({target:{closest:()=>({dataset:data})}});
  ui.init({basicEnabled:enabled,pick:async()=>picks.shift(),receive:v=>calls.push(["receive",v]),go:v=>{ui.paint(v);ui.render();},leave:()=>calls.push(["leave"])});
  const show=()=>{element("shell").dataset.mode="dex";ui.node({state:"running"});ui.paint("atomix");ui.render();};
  return {ui,prefs,show,calls,body,click,picks,element,hooks,history:r=>{historyReply=Promise.resolve(r);}};
}
test("Pandamonium Home navigates goal, venue, receive, Activity detail and back through the real shell",async()=>{
  const h=shell(); await flush(); h.show(); await flush(); await flush();
  assert.equal(h.prefs.get("dexicon_design_view"),"basic");
  assert.match(h.body.innerHTML,/What would you like to do/); assert.match(h.body.innerHTML,/13\.68/); assert.match(h.body.innerHTML,/0\.0123/);
  assert.match(h.element("dxNav").innerHTML,/data-dxtab="activity"/); assert.equal(h.ui.where().shown,false);
  const home=()=>h.click("dxNav",{dxtab:"home"}), act=tag=>h.click("dxBasicBody",{basic:tag});
  h.picks.push(1,0); await act("minima"); assert.equal(h.calls.at(-1)[0],"pools"); assert.equal(h.calls.at(-1)[1].buy,false);
  home(); h.picks.push(0,1); await act("minima"); assert.equal(h.calls.at(-1)[0],"exchange"); assert.equal(h.calls.at(-1)[1].buy,true);
  home(); h.picks.push(1); await act("otc"); assert.equal(h.calls.at(-1)[1].otc,true); assert.equal(h.calls.at(-1)[1].buy,false);
  home(); h.picks.push(1); await act("funds"); assert.deepEqual(h.calls.at(-1),["receive",true]);
  await h.click("dxBasicBody",{key:"p:100"}); assert.match(h.body.innerHTML,/Confirming on Minima/); assert.match(h.body.innerHTML,/1 of 3 confirmations/);
  h.hooks.keydown({key:"Escape",preventDefault(){}}); assert.match(h.body.innerHTML,/IN PROGRESS/);
  h.hooks.keydown({key:"Escape",preventDefault(){}}); assert.match(h.body.innerHTML,/What would you like to do/);
  h.click("dxModes",{design:"advanced"}); assert.equal(h.ui.where().shown,true); assert.equal(h.body.hidden,true); assert.equal(h.prefs.get("dexicon_design_view"),"advanced");
  h.click("dxModes",{design:"basic"}); assert.match(h.body.innerHTML,/What would you like to do/);
});
test("manual choice wins over a delayed first-use read; other Desktop flavours retain their existing rooms",async()=>{
  let resolve; const h=shell(new Promise(r=>resolve=r)); h.show();
  h.click("dxModes",{design:"advanced"}); resolve(empty); await flush(); assert.equal(h.prefs.get("dexicon_design_view"),"advanced");
  const core=shell(Promise.resolve(empty),"basic",false); core.show(); await flush();
  assert.equal(core.ui.where().shown,true); assert.ok(!core.element("dxModes").onclick);
});
test("an existing empty store that is still opening selects Basic when it becomes readable",async()=>{
  const h=shell(Promise.resolve({exchange:{opening:true},ax:{used:null}}));
  h.show(); await flush();
  assert.equal(h.prefs.has("dexicon_design_view"),false); assert.ok(h.ui.where().shown);
  h.history(empty); h.hooks.timer(); await flush(); await flush();
  assert.equal(h.prefs.get("dexicon_design_view"),"basic"); assert.match(h.body.innerHTML,/What would you like to do/);
});
test("Basic snapshot returns only visible recent ends and every live row, without reading past swap event logs",async()=>{
  const src=read("main/atomix.js"), body=src.slice(src.indexOf("async function basicActivity(hidden)"),src.indexOf("async function projectSwaps"));
  const ev=[],queries=[],completed=Array.from({length:80},(_,i)=>"old"+i);
  const sqlShim={sql(q){queries.push(q);
    if(q.startsWith("SELECT ref")) return {status:true,rows:q.includes("NOT (")?[{REF:"open"}]:[{REF:"done"}]};
    if(q.includes("OFFSET")) return {status:true,rows:completed.slice(+q.split("OFFSET ")[1],+q.split("OFFSET ")[1]+32).map(HASH=>({HASH}))};
    return {status:true,rows:[{HASH:"live"}]};
  }};
  const ax={swapdb:{getSwap:(h,cb)=>cb(null,{hash:h,status:h==="live"?"STARTED":"COMPLETE"}),getEvents:(h,cb)=>{ev.push(h);cb(null,[]);}},otc:{getDeal:(ref,cb)=>cb(null,{ref})}};
  const run=vm.runInNewContext(body+";basicActivity",{AX:()=>ax,sqlShim,jclone:x=>x,lastTip:10,projectRow:(_a,s)=>s,p:f=>new Promise((res,rej)=>f((e,v)=>e?rej(e):res(v)))});
  const snapshot=await run(completed.slice(0,35)); assert.equal(snapshot.swaps.length,13); assert.equal(snapshot.swaps[1].hash,"old35"); assert.equal(snapshot.swaps[12].hash,"old46");
  assert.deepEqual(ev,["live"]); assert.ok(queries.every(q=>!q.includes("old"))); assert.equal(snapshot.deals.length,2);
});
