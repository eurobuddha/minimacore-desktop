"use strict";
const assert=require("node:assert/strict"),test=require("node:test"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {createSalon}=require("../main/salon"),D=require("../main/salon/domain"),C=require("../main/mailcrypto");
const {MXUSD,MINIMA,tipCommand,dmCommand}=require("../main/salon/money"),{validate}=require("../main/salon/backup"),{createDispatch}=require("../main/salon/dispatch");
const vector=require("./fixtures/salon-android-seal.json");
const own="0x"+"1".repeat(64),token="0x"+"2".repeat(64),peerToken="0x"+"3".repeat(64),receive="0x"+"a".repeat(64),foreign="0x"+"b".repeat(64);
const uri="https://salon.example/self/profile.json",peerUrl="https://salon.example/peer/profile.json";
const held=(id,h,u)=>({tokenid:id,token:{salon:"1",handle:h,url:u},confirmed:"1"});
const vault={isEncryptionAvailable:()=>true,decryptString:b=>b.toString(),encryptString:t=>Buffer.from(t),getSelectedStorageBackend:()=>"keyring"};
const derive=seed=>C.deriveIdentityDomain("0x"+seed,"salon-box-v1","salon-sign-v1");
async function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"salon-money-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const k=await derive("22".repeat(32)),peer=k.publicId.toLowerCase();
  const state={time:1_720_000_000_000,height:12,wallet:own,balance:[held(token,"self",uri)],walletCoins:[],peerCoins:[],writes:[],confirms:[],notice:[],badges:[],hosts:[],next:undefined,available:"100",file:path.join(dir,"backup"),consent:true};
  const peerData={handle:"peer",tokenid:peerToken,tipaddr:foreign,msgpk:peer};
  const run=async(c,w)=>{
    const ok=response=>({status:true,response});
    if(c==="balance")return ok(state.balance);if(c.startsWith("balance tokenid:"))return ok([{tokenid:c.slice(16),sendable:state.available}]);
    if(c.startsWith("checkaddress address:"))return ok({});if(c==="block")return ok({block:String(state.height)});
    if(c.startsWith("coins address:"))return ok(c.includes("address:"+foreign)?state.peerCoins:state.walletCoins);
    if(c.startsWith("send ")){assert.equal(w,own);state.writes.push(c);return state.next;}
    throw Error("Unexpected fixture command "+c);
  };
  const restart=()=>createSalon({dir,safeStorage:vault,platform:"linux",readWallet:async()=>state.wallet,run,now:()=>state.time,
    request:async()=>({status:200,body:Buffer.from(JSON.stringify(peerData))}),
    hosting:{exportSalonHosts:()=>state.hosts,prepareSalonRestore:async hosts=>({commit:()=>{state.hosts=hosts;}})},
    confirm:async(title,detail)=>{state.confirms.push({title,detail});if(state.atConfirm)state.atConfirm();return state.consent;},
    notify:(...v)=>state.notice.push(v),inboxChanged:n=>state.badges.push(n),chooseBackup:async()=>state.file});
  const api=restart(),a=api.internal.store.load(own);a.identity={tokenid:token,handle:"self",url:uri};
  a.profile={handle:"self",tokenid:token,tipaddr:receive,name:"Self"};a.tipAddress=receive;a.url=uri;
  a.follows=[{tokenid:peerToken,handle:"peer",url:peerUrl}];api.internal.store.setSeed(a,Buffer.from(vector.recipient,"hex"));api.internal.store.save(own,a);
  return {state,api,restart,peer,peerKeys:k,peerData,dir};
}
test("tip recipient and decimal validation precede dispatch; MxUSD rechecks sendable and confirms full address",async t=>{
  const {state,api}=await fixture(t);
  assert.throws(()=>tipCommand("invalid address","1",MXUSD,"art",""));assert.throws(()=>tipCommand(receive,"1e0",MXUSD,"art",""));
  assert.equal((await api.tipPreview(own,peerToken)).label,"MxUSD");
  state.atConfirm=()=>{state.available="0";};await assert.rejects(api.sendTip(own,peerToken,MXUSD,"4","study"),/changed/);assert.equal(state.writes.length,0);
  assert.ok(state.confirms[0].detail.includes(foreign));assert.ok(state.confirms[0].detail.includes(MXUSD));
});
test("ambiguous tips cannot repeat after restart and only their own matching complete receipt confirms them",async t=>{
  const {state,api,restart}=await fixture(t);const r=await api.sendTip(own,peerToken,MINIMA,"4","hello");assert.equal(r.status,"unknown");
  await assert.rejects(restart().sendTip(own,peerToken,MINIMA,"4.0","hello"),/already/);const row=(await api.inbox(own)).tips[0];
  state.peerCoins=[{coinid:token,tokenid:MINIMA,amount:"4",state:{3:D.hex("different")}}];assert.equal((await api.checkTip(own,row.id)).confirmed,false);
  state.peerCoins[0].state[3]=D.hex(row.id);assert.equal((await api.checkTip(own,row.id)).confirmed,true);assert.equal(state.writes.length,1);
});
test("wallet change during coin selection and native cancellation stop the command before submission",async t=>{
  const {state,api}=await fixture(t);state.consent=false;await assert.rejects(api.sendTip(own,peerToken,MINIMA,"2",""),/Cancelled/);assert.equal(state.writes.length,0);
  let wallet=own,posted=false;const dispatch=createDispatch({guard(){},readWallet:async()=>wallet,call:()=>{posted=true;},pin:async(_,command)=>{wallet=token;return {command};}});
  await assert.rejects(dispatch("send amount:1 address:"+receive,own),/wallet changed/);assert.equal(posted,false);
});
test("on-chain message is interoperable, journaled before posting and cannot retry until scan, height and time agree",async t=>{
  const {state,api,restart,peer,peerKeys}=await fixture(t);assert.equal((await api.peerContact(own,peerToken)).peer,peer);assert.equal(await api.dm(own,peer,{body:"A note"}),"unknown");
  const row=(await api.inbox(own,peer)).rows[0],stored=api.internal.store.load(own).messages[0];assert.equal(row.seal,undefined);
  const wire=JSON.parse(Buffer.from((await C.open(peerKeys,stored.seal)).plaintext));assert.equal(wire.id,row.id);assert.equal(wire.body,"A note");
  await assert.rejects(restart().retryDm(own,row.id),/three/);assert.equal(state.writes.length,1);
  state.height+=3;state.time+=180000;state.peerCoins=[{coinid:token,address:foreign,state:{"99":"0x"+stored.seal}}];
  assert.equal(await restart().retryDm(own,row.id),"confirmed");assert.equal(state.writes.length,1);
  assert.throws(()=>dmCommand(foreign,"ab".repeat(40_000)),/65,536/);
});
test("native libsodium vector from the Android envelope opens, is authenticated, deduplicated, and only the second scan notifies",async t=>{
  const {api,state}=await fixture(t),identity=await derive(vector.recipient),msg=await C.open(identity,vector.sealed);assert.equal(msg.valid,true);assert.equal(msg.fromPublicId,vector.publicId);
  await api.scan(own);
  state.walletCoins=[{coinid:token,address:receive,state:[{port:99,data:"0x"+vector.sealed}]},
    {coinid:peerToken,address:receive,amount:"0.001",tokenid:MINIMA,state:{1:D.hex("@peer")}}];
  const result=await api.scan(own);assert.equal(result.rows[0].body,vector.message.body);assert.equal(result.contacts[0].peer,vector.publicId);assert.equal(state.notice.length,2);
  await api.scan(own);assert.equal(state.notice.length,2);
});
test("native backup and restore keep keys out of the renderer, reject a different live inbox and validate all hosts before saving",async t=>{
  const {api,state}=await fixture(t);assert.equal(await api.exportBackup(own,"account"),true);const b=JSON.parse(fs.readFileSync(state.file));
  assert.equal(b.salonBackup,1);assert.equal(b.msgseed,vector.recipient);assert.equal(fs.statSync(state.file).mode&0o777,0o600);
  const a=api.internal.store.load(own);assert.equal((await api.status()).msgseed,undefined);b.msgseed="12".repeat(32);fs.writeFileSync(state.file,JSON.stringify(b));
  await assert.rejects(api.importBackup(own,"account"),/different messaging key/);assert.equal(api.internal.store.load(own).msgseed,a.msgseed);
  assert.throws(()=>validate({salonBackup:1,hosting:[{id:"x",type:"a",a:{}},{id:"x",type:"a",a:{}}]}),/destinations/);
  b.msgseed=vector.recipient;fs.writeFileSync(state.file,JSON.stringify(b));assert.equal(await api.importBackup(own,"account"),true);
});
test("burn confirms all spare token IDs, excludes active identity, and never resends an unknown burn",async t=>{
  const {api,state,restart}=await fixture(t);state.balance.push(held(peerToken,"second",peerUrl));
  assert.equal((await api.burn(own)).sent,0);assert.equal(state.writes.length,1);assert.match(state.writes[0],new RegExp("tokenid:"+peerToken));assert.ok(state.confirms[0].detail.includes(peerToken));assert.ok(!state.confirms[0].detail.includes(token+"\n"));
  await restart().burn(own);assert.equal(state.writes.length,1);
});
test("hosted adoption cannot replace an existing local key; phone-only media survive projection and remain inert",async t=>{
  const {api,state,peerData}=await fixture(t);const a=api.internal.store.load(own);delete a.identity;delete a.claim;a.profile={};await api.internal.keys(own,a);const pk=a.profile.msgpk;api.internal.store.save(own,a);
  peerData.handle="self";peerData.tokenid=token;const adopted=await api.status();assert.equal(adopted.profile.msgpk,pk);assert.notEqual(adopted.profile.msgpk,peerData.msgpk);
  const phone="mx1:gallery/12",relay="relay1:object/34",v=D.projectProfile({avatar:phone,banner:relay,posts:[{text:"p",ts:12,media:phone,type:"image"}],gallery:[{url:relay,type:"image"}],nfts:[{tokenid:peerToken,coinid:token,editions:[{url:phone,caption:"One"}]}]});
  const display=api.internal.profiles.display(v);assert.equal(display.avatarSrc,"");assert.equal(display.gallery[0].src,"");assert.equal(display.nfts[0].editions[0].src,"");assert.equal(D.projectProfile(display).posts[0].media,phone);
  assert.equal(D.projectProfile(display).nfts[0].editions[0].url,phone);
});
test("hosting backup restores a batch only after validation and preserves OS-encrypted credentials",async t=>{
  const {createHosting}=require("../main/hosting"),dir=fs.mkdtempSync(path.join(os.tmpdir(),"salon-host-backup-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=key=>createHosting({file:path.join(dir,key),safeStorage:vault,platform:"linux",checkHost:async()=>true});
  const source=store("a"),target=store("b"),p=await source.save("salon",{name:"Fixture",type:"webdav",webdav:{endpoint:"https://upload.example",urlPrefix:"https://media.example",user:"person",password:"synthetic-example"}});
  const exported=source.exportSalonHosts();assert.equal(exported[0].webdav.password,"synthetic-example");assert.equal(source.list("salon")[0].webdav.password,undefined);
  const batch=await target.prepareSalonRestore(exported);assert.equal(target.list("salon").length,0);batch.commit();assert.equal(target.list("salon")[0].id,p.id);assert.equal(target.exportSalonHosts()[0].webdav.password,"synthetic-example");
  assert.ok(!fs.readFileSync(path.join(dir,"b"),"utf8").includes("synthetic-example"));
  const pending=await target.prepareSalonRestore(exported);await target.save("salon",{name:"Second",type:"webdav",webdav:{endpoint:"https://two.example",urlPrefix:"https://two.example",user:"other"}});assert.throws(()=>pending.commit(),/changed/);
  await assert.rejects(target.prepareSalonRestore([{...exported[0],webdav:{endpoint:"bad",urlPrefix:"https://media.example"}}]));
  assert.equal(target.list("salon").length,2);
});

test("pending approvals and success without a receipt remain protected against duplicate tips, including casing changes",async t=>{
  for(const result of [{pending:true,status:false},{status:true,response:{}}]){
    const {api,state,restart,peerData}=await fixture(t);state.next=result;
    await api.sendTip(own,peerToken,MXUSD,"1.00","study");peerData.tipaddr="0x"+foreign.slice(2).toUpperCase();
    await assert.rejects(restart().sendTip(own,peerToken.toUpperCase().replace("0X","0x"),MXUSD.toLowerCase(),"1","study"),/already/);
    assert.equal(state.writes.length,1);
  }
});

test("a 44-place native balance funds a normal tip, while a one-unit shortfall cannot round up",async t=>{
  const {state,api}=await fixture(t);
  state.available="10."+"0".repeat(43)+"1";
  assert.equal((await api.tipPreview(own,peerToken,MINIMA)).sendable,state.available);
  assert.throws(()=>tipCommand(foreign,"0."+"0".repeat(20)+"1",MINIMA,"self",""));
  await api.sendTip(own,peerToken,MINIMA,"1","normal");assert.equal(state.writes.length,1);
  state.available="0."+"9".repeat(44);
  await assert.rejects(api.sendTip(own,peerToken,MINIMA,"1","short"),/Insufficient/);assert.equal(state.writes.length,1);
  state.walletCoins=[{coinid:token,address:receive,amount:"0."+"0".repeat(43)+"1",tokenid:MINIMA,state:{1:D.hex("@peer")}}];
  assert.ok((await api.scan(own)).tips.some(row=>row.incoming && row.amount===state.walletCoins[0].amount));
});

test("unread counts are durable and peer-specific, duplicate scans leave the badge unchanged and opening the inbox alone preserves it",async t=>{
  const {api,state,restart}=await fixture(t);await api.scan(own);state.walletCoins=[{coinid:token,address:receive,state:{99:"0x"+vector.sealed}}];
  await api.scan(own);assert.equal(await api.unreadCount(),1);const contact=(await api.inbox(own)).contacts[0];assert.equal(contact.unread,1);assert.deepEqual(state.badges,[1]);
  assert.equal(await restart().unreadCount(),1);await api.scan(own);assert.deepEqual(state.badges,[1]);assert.equal((await api.inbox(own,contact.peer)).rows.length,1);
  const rev=(await api.status()).revision;await api.readThread(own,contact.peer);assert.equal(await restart().unreadCount(),0);assert.deepEqual(state.badges,[1,0]);assert.equal((await api.status()).revision,rev);
});

test("Salon photo links round-trip through the Android-compatible sealed envelope, including incoming mesh photos",async t=>{
  const {api,state,peer,peerKeys}=await fixture(t);
  const photo="https://media.example/photo.jpg";
  await api.peerContact(own,peerToken);
  await api.dm(own,peer,{body:"",media:photo,mime:"image/jpeg"});
  const saved=api.internal.store.load(own).messages[0];
  const opened=await C.open(peerKeys,saved.seal);assert.equal(opened.valid,true);
  const sent=JSON.parse(Buffer.from(opened.plaintext));assert.equal(sent.media,photo);assert.equal(sent.mime,"image/jpeg");
  await api.scan(own);
  const self=await derive(vector.recipient);
  const received={v:1,id:"android-photo",ts:1700000000,from:"peer",addr:foreign,body:"",media:"mx1:fixture-photo",mime:"image/jpeg"};
  const sealed=await C.seal(peerKeys,self.publicId,Buffer.from(JSON.stringify(received)));
  state.walletCoins=[{coinid:token,address:receive,state:{99:"0x"+sealed}}];await api.scan(own);
  const rows=(await api.inbox(own,peer)).rows;
  assert.match(rows[0].src,/^salonmedia:\/\/profile\//);
  assert.equal(rows[1].media,received.media);assert.equal(rows[1].src,"");
});
