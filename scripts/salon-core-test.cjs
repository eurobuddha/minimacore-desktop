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
    if(c.startsWith("coincheck ") && state.exported)return ok({valid:false,coin:state.exported});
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
test("an adopted Salon binds its default destination before replacing the public profile",async t=>{
  const {restart,state,hosting,count}=fixture(t);
  const assets=Array.from({length:7},(_,i)=>({
    name:"Collection "+(i+1),tokenid:"0x"+String(i+1).repeat(64),coinid:"0x"+String(i+2).repeat(64)
  }));
  state.profile.nfts=assets;
  state.balance=[coin()];
  state.square=[sq()];
  let api=restart(),failOnce=true;
  const put=hosting.putSalonDocument;
  let serveStale=true;
  hosting.verify=(href,type,expected)=>require("../main/hosting/verify").verifyUrl(href,type,async()=>{
    const body=serveStale?Buffer.from(JSON.stringify({...state.profile,nfts:assets.slice(0,5)})):state.files.get("art/profile.json");
    return {status:200,body};
  },undefined,expected);
  hosting.putSalonDocument=async(id,name,bytes)=>{
    assert.deepEqual(await api.readSalonOwner(),{handle:"art",hostId:id,url});
    if(name==="profile.json" && failOnce){failOnce=false;throw Error("Interrupted upload");}
    await put(id,name,bytes);
  };
  const adopted=await api.status();
  assert.equal(adopted.hostId,"");
  await assert.rejects(api.publish(key,adopted.revision),/Interrupted upload/);
  assert.equal(count("send "),0);
  api=restart();
  const retry=await api.status();
  assert.equal(retry.hostId,"host");
  state.files.set("art/profile.json",Buffer.from(JSON.stringify({...state.profile,nfts:assets.slice(0,5)})));
  const listed=hosting.list()[0];
  hosting.list=()=>[{...listed,id:"different",def:true},{...listed,def:false}];
  await assert.rejects(api.publish(key,retry.revision),/public URL is not serving/);
  assert.equal((await api.status()).publication,"draft");
  serveStale=false;
  const published=await api.publish(key,(await api.status()).revision);
  assert.equal(published.publication,"published");
  assert.deepEqual(JSON.parse(state.files.get("art/profile.json")).nfts.map(x=>x.name),assets.map(x=>x.name));
  assert.equal(count("tokencreate "),0);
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

test("Publish refreshes its revision after an upload failure and keeps the actionable error visible",async t=>{
  const {render,leave}=require("../renderer/salon/view");
  const host={innerHTML:"",querySelectorAll:()=>[],contains:()=>true,addEventListener(){},removeEventListener(){}};
  const account={wallet:key,revision:5,identity:{tokenid:token,handle:"art"},url,profile:D.projectProfile({handle:"art",name:"Artist"}),follows:[]};
  const args=[];
  const api={slnHosts:{list:async()=>[]},salon:async(method,w,revision)=>{
    if(method==="status")return structuredClone(account);
    assert.equal(method,"publish");assert.equal(w,key);args.push(revision);
    if(revision!==account.revision)throw Error("The profile changed. Review it again.");
    account.revision++;
    if(args.length===1)throw Error("Upload could not be verified.");
    account.publication="published";
  }};
  const doc=global.document;
  global.document={hidden:true,addEventListener(){},removeEventListener(){}};
  t.after(()=>{leave();if(doc)global.document=doc;else delete global.document;});
  render(host,api,true);await new Promise(resolve=>setImmediate(resolve));
  const event={target:{closest:()=>({dataset:{sl:"publish"}})}};
  await host.onclick(event);
  assert.match(host.innerHTML,/Upload could not be verified\./);
  await host.onclick(event);
  assert.deepEqual(args,[5,6]);assert.match(host.innerHTML,/>Published</);
});

test("moving an adopted Salon resumes the same create-only bytes across restart, clock and language changes",async t=>{
  const {restart,state,hosting,count}=fixture(t);
  const oldUrl="https://previous.example/art/profile.json";
  state.balance=[coin(token,"art",oldUrl)];state.square=[sq()];
  let time=100_000,lang="en",visible=false;
  const prefs={now:()=>time,language:()=>lang};
  hosting.verify=async(href,type,bytes)=>{
    assert.equal(href,url);assert.equal(type,"webdav");
    if(!visible)throw Error("Public copy is stale");
    assert.deepEqual(bytes,state.files.get("art/profile.json"));
  };
  hosting.putSalonDocument=async()=>assert.fail("Unchanged bytes must never require a replacement");
  let api=restart(prefs);
  await assert.rejects(api.publish(key,(await api.status()).revision),/stale/);
  const original=Buffer.from(state.files.get("art/profile.json"));
  assert.equal(JSON.parse(original).updated,"100");
  assert.equal((await api.status()).url,oldUrl);assert.equal(count("send "),0);
  visible=true;time+=9000;lang="uk";api=restart(prefs);
  const result=await api.publish(key,(await api.status()).revision);
  assert.equal(result.publication,"published");assert.equal(result.url,url);
  assert.deepEqual(state.files.get("art/index.html"),page("en"));
  assert.deepEqual(state.files.get("art/profile.json"),original);
  assert.deepEqual(result.profile.updated,"100");
});

test("a moved Salon publishes edits only after verifying its original upload, and recovers a stale edited response",async t=>{
  const {restart,state,hosting,count}=fixture(t);
  const oldUrl="https://previous.example/art/profile.json";
  state.balance=[coin(token,"art",oldUrl)];
  let time=100_000,checks=0,updates=0,api;
  const prefs={now:()=>time};
  hosting.verify=async(href,type,bytes)=>{
    checks++;
    assert.equal(href,url);assert.deepEqual(bytes,state.files.get("art/profile.json"));
    if(checks===1 || checks===3)throw Error("Public copy is stale");
  };
  const put=hosting.putSalonDocument;
  hosting.putSalonDocument=async(id,name,bytes)=>{
    updates++;assert.equal(name,"profile.json");
    assert.deepEqual(await api.readSalonOwner(),{handle:"art",hostId:id,url});
    await put(id,name,bytes);
  };
  api=restart(prefs);
  await assert.rejects(api.publish(key,(await api.status()).revision),/stale/);
  time+=10_000;
  const me=await api.status();
  const edited=await api.save(key,me.revision,{...me.profile,bio:"Edited after the failed upload"});
  await assert.rejects(api.publish(key,edited.revision),/stale/);
  const publicBytes=Buffer.from(state.files.get("art/profile.json"));
  assert.equal(JSON.parse(publicBytes).bio,"Edited after the failed upload");
  assert.equal(count("send "),0);assert.equal(updates,1);
  assert.equal((await api.status()).url,oldUrl);
  assert.equal((await api.readSalonOwner()).url,oldUrl);
  api=restart(prefs);time+=10_000;state.beacon={status:true};
  const result=await api.publish(key,(await api.status()).revision);
  assert.equal(result.url,url);assert.equal(count("send "),1);assert.equal(updates,1);
  assert.deepEqual(state.files.get("art/profile.json"),publicBytes);
  assert.equal(result.profile.updated,JSON.parse(publicBytes).updated);
});

test("a relocation cannot reuse evidence from another destination, route, public URL or wallet, or overwrite different public bytes",async t=>{
  const {restart,state,hosting,count}=fixture(t);
  const oldUrl="https://previous.example/art/profile.json",otherKey="0x"+"8".repeat(64);
  state.balance=[coin(token,"art",oldUrl)];
  const originalHost=hosting.list()[0];
  let host=originalHost,time=100_000,api;
  hosting.list=()=>[host];
  let error=true;
  hosting.verify=async()=>{if(error)throw Error("Public copy is stale");};
  hosting.putSalonDocument=async()=>assert.fail("Unverified bytes must never be replaced");
  const prefs={now:()=>time};
  api=restart(prefs);
  await assert.rejects(api.publish(key,(await api.status()).revision),/stale/);
  const original=Buffer.from(state.files.get("art/profile.json"));
  const originalCreate=hosting.putFile;
  hosting.putFile=async(app,id,entry)=>originalCreate(app,"host",entry);
  error=false;time+=60_000;
  for(const target of [{...originalHost,id:"second"},{...originalHost,webdav:{...originalHost.webdav,endpoint:"https://different.example/dav"}},{...originalHost,webdav:{urlPrefix:"https://another.example"}}]){
    host=target;
    const a=await api.status();
    if(a.hostId!==host.id)await api.save(key,a.revision,{...a.profile,hostId:host.id});
    await assert.rejects(api.publish(key,(await api.status()).revision),/Already exists/);
    assert.equal((await api.status()).url,oldUrl);assert.equal(count("send "),0);
    assert.deepEqual(state.files.get("art/profile.json"),original);
  }
  host=originalHost;state.wallet=otherKey;
  await assert.rejects(api.publish(otherKey,(await api.status()).revision),/Already exists/);
  assert.equal(count("send "),0);
  state.wallet=key;
  const foreign=Buffer.from('{"handle":"art","name":"Foreign"}');
  state.files.set("art/profile.json",foreign);
  await assert.rejects(api.publish(key,(await api.status()).revision),/Already exists/);
  assert.deepEqual(state.files.get("art/profile.json"),foreign);assert.equal(count("send "),0);
});

test("an interrupted pre-upgrade upload can resume only when its complete saved profile matches",async t=>{
  const {restart,state,hosting,count,dir}=fixture(t);
  const oldUrl="https://old.example/art/profile.json";
  state.balance=[coin(token,"art",oldUrl)];state.square=[sq()];
  let time=20_000,fail=true;
  const prefs={now:()=>time},store=createStore(dir,vault,"linux");
  hosting.verify=async(href,type,expected)=>{
    if(fail)throw Error("Interrupted");
    assert.deepEqual(expected,state.files.get("art/profile.json"));
  };
  hosting.putSalonDocument=async()=>assert.fail("A matching legacy upload needs no replacement");
  let api=restart(prefs);
  await assert.rejects(api.publish(key,(await api.status()).revision),/Interrupted/);
  const legacy=store.load(key);
  // State as saved by the old version: hostId, local keys, receiving address and attempted profile.
  delete legacy.pendingMoves;store.save(key,legacy);
  const original=Buffer.from(state.files.get("art/profile.json"));
  time+=30_000;fail=false;api=restart(prefs);
  const result=await api.publish(key,(await api.status()).revision);
  assert.equal(result.publication,"published");assert.equal(result.profile.updated,"20");
  assert.deepEqual(state.files.get("art/profile.json"),original);assert.equal(count("send "),0);
});

test("Discover recovers artwork from the published proof and the next owner publication repairs it",async t=>{
  const {restart,state,count}=fixture(t);
  const asset="0x"+"4".repeat(64),coinid="0x"+"5".repeat(64),pk="0x"+"6".repeat(64);
  const jpeg="/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
  const proven={name:"Cover",tokenid:asset,coinid,coinproof:"0xaabb",sig:"0xab",script:"RETURN SIGNEDBY("+pk+")",publickey:pk,image:"",editions:[]};
  state.profile.nfts=[proven];
  state.exported={coinid,tokenid:asset,token:{tokenid:asset,name:{url:"<artimage>"+jpeg+"</artimage>"}},address:addr,spent:false,amount:"1",state:{}};
  state.balance=[coin()];state.square=[sq()];
  const api=restart(),me=await api.status();
  const remote=await api.view(key,token);
  assert.equal(remote.profile.nfts[0].src,"");
  const result=await api.holding(key,token,0,false,true,coinid);
  assert.equal(result.verified,false);
  const image=await api.serveMedia(new Request(result.artwork.src));
  assert.equal(image.status,200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()),Buffer.from(jpeg,"base64"));
  await assert.rejects(api.holding(key,token,0,false,true,asset),/profile changed/);
  await api.publish(key,me.revision);
  const saved=JSON.parse(state.files.get("art/profile.json")).nfts[0];
  assert.equal(saved.image,"data:image/jpeg;base64,"+jpeg);
  assert.equal(saved.coinproof,proven.coinproof);
  assert.equal(count("sign "),0);
});
