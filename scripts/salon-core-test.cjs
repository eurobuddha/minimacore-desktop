"use strict";
const assert=require("node:assert/strict"),test=require("node:test"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createSalon,page}=require("../main/salon"),D=require("../main/salon/domain"),{createProfiles}=require("../main/salon/profiles"),{createStore}=require("../main/salon/store");
const {markup}=require("../renderer/salon/view");
const key="0x"+"1".repeat(64),token="0x"+"2".repeat(64),addr="0x"+"3".repeat(64),url="https://salon.example/art/profile.json";
const form={handle:"art",name:"Artist",bio:"Painter",hostId:"host"};
const coin=(id=token,h="art",u=url)=>({tokenid:id,token:{salon:"1",handle:h,url:u},confirmed:"1.00000000"});
const sq=(o=false)=>({state:o?{"0":token,"1":D.hex(url),"2":D.hex("art")}:[{port:1,data:D.hex(url)},{port:0,data:token},{port:2,data:D.hex("art")}]});
const vault={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>"gnome_libsecret",encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"salon-fixture-"));t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const state={wallet:key,balance:[],square:[],mint:undefined,beacon:undefined,calls:[],files:new Map(),profile:{handle:"art",name:"Original",bio:"Art"}};
  const ok=response=>({status:true,response});
  const run=async(c,w,beforeSubmit)=>{if(beforeSubmit)await beforeSubmit();state.calls.push(c);if(c==="block")return ok({block:"100"});if(c==="balance")return ok(state.balance);if(c==="getaddress")return ok({address:addr});
    if(c.startsWith("coins address:"))return ok(state.square);if(c.startsWith("tokencreate "))return state.mint;if(c.startsWith("send "))return state.beacon;
    if(c.startsWith("tokens "))return ok([]);throw Error("Unexpected fixture command "+c);};
  const hosting={list:()=>[{id:"host",type:"webdav",def:true,webdav:{urlPrefix:"https://salon.example"}}],verify:async()=>true,
    async putFile(app,id,x){assert.equal(app,"salon");assert.equal(id,"host");if(state.files.has(x.relPath))throw Error("Already exists");state.files.set(x.relPath,Buffer.from(x.bytes));},
    async putSalonDocument(id,name,b){state.files.set("art/"+name,Buffer.from(b));}};
  const restart=(overrides={})=>createSalon({confirm:async()=>state.consent!==false,dir,safeStorage:vault,platform:"linux",readWallet:async()=>state.wallet,hosting,run,
    request:async(verb,uri)=>({status:200,body:state.files.get(new URL(uri).pathname.slice(1))||Buffer.from(JSON.stringify(state.profile))}),...overrides});
  return {restart,state,hosting,dir,count:prefix=>state.calls.filter(c=>c.startsWith(prefix)).length};
}
test("unknown mint survives restart, unrelated holdings cannot adopt it, and matching identity announces once",async t=>{
  const {restart,state,count}=fixture(t);let api=restart();
  const s=await api.claim(key,form);assert.equal(s.claim.stage,"submitted");assert.equal(count("tokencreate "),1);
  assert.equal(Object.keys(s).includes("msgseed"),false);assert.deepEqual(await api.readSalonOwner(),{handle:"art",hostId:"host",url});
  api=restart();state.balance=[coin("0x"+"4".repeat(64),"other")];assert.equal((await api.status()).identity,null);
  await assert.rejects(api.claim(key,form),/pending/);assert.equal(count("tokencreate "),1);
  state.balance=[coin()];const adopted=await api.status();assert.equal(adopted.identity.tokenid,token);assert.equal(adopted.announcement.stage,"unknown");
  await restart().publish(key,adopted.revision);await restart().tick();assert.equal(count("send "),1);
  state.square=[sq()];assert.equal((await api.beaconStatus(key)).announcement.stage,"confirmed");
});
test("a definitive rejection permits an explicit retry and a malformed balance cannot start a mint",async t=>{
  const {restart,state,count}=fixture(t);const api=restart();state.balance={};await assert.rejects(api.claim(key,form),/identities/);assert.equal(count("tokencreate "),0);
  state.balance=[];state.mint={status:false};await assert.rejects(api.claim(key,form),/rejected/);assert.equal(count("tokencreate "),1);
  state.mint={status:true};await restart().claim(key,form);assert.equal(count("tokencreate "),2);
});
test("adoption hydrates only the selected, held token and keeps the hosted page from supplying local messaging credentials",async t=>{
  const {restart,state}=fixture(t),api=restart();const pk="0x"+"ab".repeat(64);state.profile.msgpk=pk;state.balance=[coin(),coin("0x"+"d".repeat(64),"second")];
  assert.equal((await api.status()).candidates.length,2);const a=await api.choose(key,token);assert.equal(a.profile.name,"Original");assert.equal(a.profile.msgpk,"");
  assert.equal((await api.status()).identity.tokenid,token);assert.equal((await api.status()).candidates.length,0);
  state.wallet="0x"+"a".repeat(64);await assert.rejects(api.publish(key,a.revision),/wallet changed/);
});
test("object and array square states agree, malformed entries do not reach the discovery list",()=>{
  assert.deepEqual(D.entries([sq()]),D.entries([sq(true)]));assert.deepEqual(D.entries([sq(),sq(true)]).length,1);
  assert.deepEqual(D.entries([{state:{0:token,1:"not encoded",2:D.hex("art")}}]),[]);
});
test("profile readers enforce byte cap, object shape, shared in-flight reads, and guarded redirect failures",async()=>{
  for(const body of [Buffer.alloc(2_000_000),Buffer.from("[]")]){
    const p=createProfiles({request:async()=>({status:200,body})});await assert.rejects(p.get(url));
  }
  let calls=0;const p=createProfiles({request:async(verb,href,opts)=>{calls++;assert.equal(opts.redirects,3);throw Error("Rejected redirect address");}});
  await Promise.all([assert.rejects(p.get(url)),assert.rejects(p.get(url))]);assert.equal(calls,1);
  const bytes=Buffer.from('{"handle":"art","name":"A"}');const read=createProfiles({request:async()=>({status:200,body:bytes})});
  assert.equal((await read.get(url)).name,"A");assert.equal((await read.serve({url:"salonmedia://profile/unknown",method:"GET"})).status,404);
});
test("profile names are escaped, public page is pinned and the safe store rejects basic_text",t=>{
  const me={wallet:key,follows:[],profile:D.projectProfile({handle:"art",name:'<img alt="name">'}),identity:{tokenid:token,handle:"art"},url};
  const html=markup({account:me,screen:"home"});assert.ok(html.includes("&lt;img alt=&quot;name&quot;&gt;"));assert.ok(!html.includes('<img alt="name">'));
  assert.ok(!page("uk").toString().includes("__SALON_LANGUAGE__"));assert.notDeepEqual(page("zh"),page("en"));
  const {dir}=fixture(t),store=createStore(dir,{...vault,getSelectedStorageBackend:()=>"basic_text"},"linux");assert.throws(()=>store.ensureSeed(key,store.load(key)),/keyring/);
});

test("a rejected announcement can be explicitly retried and a confirmed pointer prevents a third send", async t=>{
  const {restart,state,count}=fixture(t),api=restart();state.mint={status:true};await api.claim(key,form);state.balance=[coin()];state.beacon={status:false};
  const failed=await api.status();assert.equal(failed.announcement.stage,"rejected");assert.equal(count("send "),1);
  state.beacon={status:true};const retry=await api.publish(key,failed.revision);assert.equal(retry.announcement.stage,"submitted");assert.equal(count("send "),2);
  state.square=[sq(true)];assert.equal((await api.beaconStatus(key)).announcement.stage,"confirmed");assert.equal(count("send "),2);
});
test("keep-alive attempts survive restarts and cannot submit another wallet’s pointer without a signed match",async t=>{
  const {restart,state,count}=fixture(t),api=restart();state.balance=[coin()];await api.status();await api.keepAlive(key,true);await api.tick();await restart().tick();
  assert.equal(count("send "),1);state.square=[sq()];await restart().tick();state.balance=[];state.square=[];await restart().tick();assert.equal(count("send "),1);
});

test("Discover ranks the complete square before showing unverified pointers, with bounded cooperative checks and stable continuation",async t=>{
  const {restart,state,dir}=fixture(t), id=i=>"0x"+i.toString(16).padStart(64,"0");
  const links=Array.from({length:130},(_,i)=>({tokenid:id(i+100),handle:"a"+i,url:"https://salon.example/p"+i}));
  const own=links[15],store=createStore(dir,vault,"linux"),account=store.load(key);
  Object.assign(account,{identity:own,url:own.url});store.save(key,account);
  const signed=new Set([53,96,99,128]), signedIds=new Set([...signed].map(i=>links[i].tokenid));
  const byToken=new Map(links.map((link,i)=>[link.tokenid,{link,i}]));
  let definitions=0,active=0,maxActive=0,fetches=0,scans=0,clock=100000;
  const ok=response=>({status:true,response});
  const run=async command=>{
    if(command.startsWith("coins ")){
      scans++;return ok([...links,own].map(l=>({state:{0:l.tokenid,1:D.hex(l.url),2:D.hex(l.handle)}})));
    }
    if(command.startsWith("tokens ")){
      const {link,i}=byToken.get(command.split(":")[1]);definitions++;maxActive=Math.max(maxActive,++active);
      await new Promise(r=>setImmediate(r));active--;
      if(!signedIds.has(link.tokenid) && ![7,8,9].includes(i))return ok({});
      return ok({tokenid:i===7?key:link.tokenid,coinid:link.tokenid,name:{...link,salon:1,signedby:key,signature:"0x1234"}});
    }
    if(command.startsWith("verify ")){
      if(command.includes("data:"+links[8].tokenid))return {status:true,pending:true,response:"Signature valid"};
      if(command.includes("data:"+links[9].tokenid))return ok({});
      return ok("Signature valid");
    }
    throw Error("Unexpected command "+command);
  };
  const api=restart({now:()=>clock,run,request:async()=>{fetches++;return {status:200,body:Buffer.from("{}")};}});
  const first=await Promise.all([api.discover(key),api.discover(key)]);
  assert.deepEqual(first[0],first[1]);assert.deepEqual(first[0].rows.map(r=>r.tokenid),[own.tokenid]);
  assert.equal(scans,1);assert.equal(definitions,48);assert.ok(maxActive<=4);assert.equal(fetches,1);
  // Reading the next page later must not append results from a different square snapshot.
  clock+=200000;
  const rows=[...first[0].rows];let next=first[0].next;
  while(next){
    const before=definitions;
    const [page,replay]=await Promise.all([api.discover(key,next),api.discover(key,next)]);
    assert.deepEqual(page,replay);assert.ok(definitions-before<=48);assert.ok(page.rows.length<=24);
    rows.push(...page.rows);next=page.next;
  }
  assert.equal(scans,1);assert.equal(definitions,links.length);
  assert.deepEqual(rows.map(r=>r.tokenid),[own,...links.filter(l=>signedIds.has(l.tokenid)),...links.filter(l=>l!==own&&!signedIds.has(l.tokenid))].map(l=>l.tokenid));
  assert.deepEqual(rows.filter(r=>r.verified).map(r=>r.tokenid),[...signedIds]);
  await api.discover(key,0,true);
  await assert.rejects(api.discover(key,first[0].next),/Refresh Discover/);
  state.wallet=addr;await assert.rejects(api.discover(key,first[0].next),/wallet changed/);
});

test("an all-unverified Discover window exposes a continuation until classification finishes",async t=>{
  const {restart}=fixture(t);
  const links=Array.from({length:52},(_,i)=>({state:{0:"0x"+i.toString(16).padStart(64,"0"),1:D.hex(url),2:D.hex("artist")}}));
  const api=restart({run:async c=>({status:true,response:c.startsWith("coins ")?links:{}})});
  const initial=await api.discover(key);assert.deepEqual(initial.rows,[]);assert.ok(initial.next);
  const second=await api.discover(key,initial.next);assert.equal(second.rows.length,24);assert.ok(second.rows.every(r=>!r.verified));
  assert.deepEqual(await api.discover(key,initial.next),second);
});

test("each publication stage exposes a read-only receipt check and unchanged published content has its own label",async t=>{
  const {restart,state,count}=fixture(t),api=restart();state.mint={status:true};await api.claim(key,form);state.balance=[coin()];state.beacon={status:false};
  const rejected=await api.status();assert.equal(rejected.publication,"rejected");const writes=count("send ");
  await api.beaconStatus(key);assert.equal(count("send "),writes);
  state.beacon={status:true};const submitted=await api.publish(key,(await api.status()).revision);assert.equal(submitted.publication,"submitted");
  await api.beaconStatus(key);assert.equal(count("send "),writes+1);
  state.square=[sq()];const published=await api.beaconStatus(key);assert.equal(published.publication,"published");assert.equal(count("send "),writes+1);
  const edited=await api.save(key,published.revision,{...published.profile,bio:"Changed",name:"Artist"});assert.equal(edited.publication,"draft");
});
test("Keets quick setup requires consent and a readiness check; repeated Blossom setup reuses the endpoint without testing or sending",async t=>{
  const {restart,state,hosting,count}=fixture(t),rows=[];let reads=0,save=0;
  hosting.list=()=>rows;hosting.save=async(_,p)=>{save++;const row={...p,id:p.type+"-id"};rows.push(row);return row;};
  hosting.setDefault=(_,id)=>{for(const row of rows)row.def=row.id===id;};hosting.test=async()=>{reads++;return {ready:true,verified:true,uploaded:false};};
  const api=restart();state.consent=false;assert.equal((await api.quickHost(key,"keets")).cancelled,true);assert.equal(rows.length,0);
  const b=await api.quickHost(key,"blossom");assert.equal(b.id,"blossom-id");assert.equal(rows[0].blossom.endpoint,"https://blossom.primal.net");assert.equal(reads,0);
  await api.quickHost(key,"blossom");assert.equal(save,1);state.consent=true;await api.quickHost(key,"keets");assert.equal(save,2);assert.equal(reads,1);
  assert.equal((await api.status()).hostId,"keets-id");assert.equal(count("send "),0);
});
