"use strict";
const assert = require("node:assert/strict"), test = require("node:test");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {createSalon} = require("../main/salon");
const {createStore} = require("../main/salon/store");
const D = require("../main/salon/domain");
const M = 60_000;
const id = n => "0x"+n.toString(16).padStart(64,"0");
const wallet = id(1), token = id(2), input = id(3), txpowid = id(4);
const link = n => ({tokenid:id(n),handle:"artist-"+n,url:"https://art.example/"+n});
const square = l => ({state:[{port:0,data:l.tokenid},{port:1,data:D.hex(l.url)},{port:2,data:D.hex(l.handle)}]});
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"salon-renewal-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=createStore(dir), a=store.load(wallet);
  Object.assign(a,{identity:link(2),url:link(2).url});store.save(wallet,a);
  const s={time:100*M,tip:4000,wallet,fresh:[],others:[],calls:[],sends:[],onchain:{found:false},free:true,dispatchMode:"normal"};
  const ok=response=>({status:true,response});
  const reply=(l=link(2))=>ok({txpowid,body:{txn:{inputs:[{coinid:input}],outputs:[{address:D.SQUARE,tokenid:"0x00",amount:D.DUST,storestate:true}],...square(l)}}});
  async function run(c) {
    s.calls.push(c);
    if(c==="block")return ok({block:s.tip});
    if(c==="balance")return ok([{tokenid:token,token:{salon:"1",handle:link(2).handle,url:link(2).url},confirmed:"1"}]);
    if(c.startsWith("coins address:"))return ok((c.endsWith(":1000")?s.fresh:s.others).map(square));
    if(c.startsWith("txpow onchain:"))return ok(s.onchain);
    if(c.startsWith("coins relevant:true checkmempool:"))return ok(s.free?[{coinid:input,spent:false}]:[]);
    if(c.startsWith("tokens tokenid:")){const l=s.others.find(x=>x.tokenid===c.split(":")[1]);return ok({tokenid:l?.tokenid,name:{...l,salon:1,signedby:id(8),signature:"0xa1"},coinid:id(9)});}
    if(c.startsWith("verify "))return ok("Signature valid");
    throw Error("Unexpected fixture read: "+c);
  }
  async function dispatch(command,w,beforeSubmit) {
    if(s.dispatchMode==="change"){s.wallet=id(100);throw Error("Wallet switched during selection");}
    if(s.dispatchMode==="before")throw Error("Stopped before dispatch");
    await beforeSubmit();s.sends.push(command);
    if(s.dispatchMode==="lost")throw Error("Reply lost");
    if(s.dispatchMode==="reject")return {status:false,error:"Node rejected"};
    const tid=JSON.parse(command.slice(command.indexOf("state:")+6))["0"];
    return reply([link(2),...s.others].find(x=>x.tokenid===tid));
  }
  const restart=()=>createSalon({dir,now:()=>s.time,readWallet:async()=>s.wallet,run:(c,w,beforeSubmit)=>beforeSubmit?dispatch(c,w,beforeSubmit):run(c),hosting:{},request:async()=>{throw Error("unexpected network");}});
  const pass=async(open=true)=>{const api=restart();if(open)await api.presence(wallet);await api.tick();};
  const advance=(minutes,blocks=20)=>{s.time+=minutes*M;s.tip+=blocks;};
  return {s,store,pass,advance,restart};
}

test("new and missing preferences renew by default; explicit OFF and the profile edit revision survive restart",async t=>{
  const {store,pass,s,restart}=fixture(t);
  const data=store.load(wallet),rev=data.revision;delete data.keepAlive;store.checkpoint(wallet,data);
  await pass();assert.equal(s.sends.length,1);assert.equal(store.load(wallet).revision,rev);
  assert.equal(store.load(wallet).renewals[token].txpowid,txpowid);
  await restart().keepAlive(wallet,false);s.time+=24*60*M;await pass();
  assert.equal(s.sends.length,1);assert.equal(store.load(wallet).keepAlive,false);
});

test("only a persisted pre-dispatch stage permits a fresh attempt after interruption; unknown and legacy are held",async t=>{
  const {s,store,advance,pass}=fixture(t);
  s.dispatchMode="before";await pass();assert.equal(store.load(wallet).renewals[token].stage,"prepared");
  s.dispatchMode="lost";advance(20);await pass();assert.equal(s.sends.length,1);assert.equal(store.load(wallet).renewals[token].stage,"posting");
  advance(24*60);await pass();assert.equal(s.sends.length,1);
  const a=store.load(wallet);a.renewals[token]={at:s.time-48*60*M,url:a.url};store.checkpoint(wallet,a);advance(21);await pass();assert.equal(s.sends.length,1);
});

test("rejected, confirmed, reorged/mempool-held and provably expired receipts take distinct recovery paths",async t=>{
  const {s,store,advance,pass}=fixture(t);
  s.dispatchMode="reject";await pass();assert.equal(store.load(wallet).renewals[token],undefined);
  s.dispatchMode="normal";advance(4);await pass();assert.equal(s.sends.length,2);
  advance(19);await pass();assert.equal(s.sends.length,2);
  s.free=false;advance(4);await pass();assert.equal(s.sends.length,2);
  s.onchain={found:true,blockid:id(8),block:s.tip-5,tip:s.tip,confirmations:5};s.free=true;advance(4);await pass();assert.equal(s.sends.length,2);
  s.onchain={found:false};advance(4);await pass();assert.equal(s.sends.length,3);
  s.fresh=[link(2)];advance(4);await pass();assert.equal(s.sends.length,3);assert.equal(store.load(wallet).renewals[token],undefined);
  s.fresh=[];advance(4);await pass();assert.equal(s.sends.length,4);
});

test("if a confirmed beacon faded while Desktop was closed, its old receipt can be renewed",async t=>{
  const {s,advance,pass}=fixture(t);await pass(false);advance(4*60,1001);
  s.onchain={found:true,blockid:id(8),block:4000,tip:5001,confirmations:1001};s.free=false;
  await pass(false);assert.equal(s.sends.length,2);
});

test("an interrupted wallet switch during selection cannot submit from either wallet",async t=>{
  const {s,store,advance,pass,restart}=fixture(t);s.dispatchMode="change";
  await assert.rejects(pass(),/wallet changed/);assert.equal(s.sends.length,0);
  assert.equal(store.load(wallet).renewals[token].stage,"prepared");assert.equal(store.load(s.wallet).renewals,undefined);
  await restart().tick();assert.equal(s.sends.length,0);
  s.wallet=wallet;s.dispatchMode="normal";advance(5);await pass();assert.equal(s.sends.length,1);
});

test("foreground opening throttle, 20 minute foreground and 4 hour background passes share one wallet clock",async t=>{
  const {s,advance,restart,pass}=fixture(t);s.fresh=[link(2)];
  const scans=()=>s.calls.filter(c=>c.endsWith("depth:1000")).length;
  const api=restart();await api.presence(wallet);await api.tick();assert.equal(scans(),1);
  for(let i=0;i<19;i++){advance(1);await api.presence(wallet);await api.tick();}
  assert.equal(scans(),1);advance(1);await api.presence(wallet);await api.tick();assert.equal(scans(),2);
  advance(3);await pass();assert.equal(scans(),2);
  advance(1);await pass();assert.equal(scans(),3);
  advance(239);await pass(false);assert.equal(scans(),3);
  advance(1);await pass(false);assert.equal(scans(),4);
});

test("foreground caps six verified pointers, background caps three, own and current followed pointers come first",async t=>{
  const {s,store,advance,pass}=fixture(t);
  s.others=Array.from({length:9},(_,i)=>link(10+i));
  const a=store.load(wallet);a.follows=[{...link(17),url:"https://old.example/profile"}];store.checkpoint(wallet,a);
  await pass(false);assert.equal(s.sends.length,3);
  const parse=c=>JSON.parse(c.slice(c.indexOf("state:")+6));
  assert.equal(parse(s.sends[0])["0"],token);assert.deepEqual(parse(s.sends[1]),{"0":id(17),"1":D.hex(link(17).url),"2":D.hex(link(17).handle)});
  s.fresh=[link(2),link(17),...s.others.filter(l=>l.tokenid===parse(s.sends[2])["0"])];advance(4);
  await pass();assert.equal(s.sends.length,9);
});

test("a fresh pointer at an old host does not suppress renewal of the owner's current address",async t=>{
  const {s,store,pass}=fixture(t);s.fresh=[{...link(2),url:"https://old.example/2"}];
  await pass();assert.equal(s.sends.length,1);assert.equal(store.load(wallet).renewals[token].url,link(2).url);
});
