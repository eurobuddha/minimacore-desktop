"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createStudio}=require("../main/atelier-studio"),M=require("../renderer/atelier-studio-model");
const host={id:"hp_1",type:"webdav",def:true,webdav:{urlPrefix:"https://gallery.example.test"}};
const wallet="0x"+"a".repeat(64),images={square:async()=>"x".repeat(5500),mime:v=>v.startsWith("svg")?"image/svg+xml":"image/jpeg",shrink:async(v,n)=>v.slice(0,n)};
function fixture(){
  const state={payments:[]},reviews=[],verified=[],posted=[],uploads=[];
  let activeWallet=wallet,frozen=false,missing="",accept=true;
  const jobs={async assertIdentity(id){if(activeWallet!==id)throw Error("Wallet changed");},async withWallet(id,fn){await jobs.assertIdentity(id);return fn(state,()=>{},id);},
    async mint(id,o){await jobs.assertIdentity(id);posted.push(o);return {job:1};},async recover(){return true;}};
  const service=()=>createStudio({jobs,hosting:{list:()=>[host],verify:async u=>{verified.push(u);if(u===missing)throw Error("HTTP 404");},
    putSequence:async()=>"https://gallery.example.test/work/",putFile:async(_app,id,e)=>{uploads.push([id,e.relPath,e.bytes.toString()]);return "https://gallery.example.test/"+e.relPath;}},
    review:async r=>{reviews.push(r);return accept;},active:()=>{if(frozen)throw Error("Frozen");}});
  return {svc:service(),service,state,reviews,verified,posted,uploads,freeze:()=>{frozen=true;},switch:()=>{activeWallet="other";},missing:u=>{missing=u;},cancel:()=>{accept=false;}};
}
function draft(){return {...M.empty("Collection"),name:"Café",description:"Collection",size:"2",base:"https://example.test/gallery/",ext:".jpg"};}
test("wallet drafts survive reopening, compare revisions, and default drafts never pick up another wallet",async()=>{
  const f=fixture(),d=draft(),rev=await f.svc.save(wallet,"Collection","",d);
  assert.deepEqual((await f.service().read(wallet)).drafts.Collection,{revision:rev,value:d});
  await assert.rejects(f.svc.save(wallet,"Collection","",d),/draft changed/);
  const clear=await f.svc.save(wallet,"Collection",rev,null);
  await assert.rejects(f.svc.save(wallet,"Collection",rev,d),/draft changed/);
  assert.deepEqual((await f.svc.read(wallet)).drafts.Collection,{revision:clear,value:null});
  f.switch();await assert.rejects(f.svc.read(wallet),/Wallet changed/);
});
test("APK studio defaults and NFT source choices survive draft storage, including old drafts",async()=>{
  assert.equal(M.empty("Collection").size,"12");
  assert.equal(M.empty("Token").amount,"1000000");
  const f=fixture(),d={...M.empty("NFT"),name:"Edition",icon:"aGVsbG8=",iconUrl:"https://gallery.example.test/art.jpg"};
  delete d.nftSource;
  let rev=await f.svc.save(wallet,"NFT","",d);
  assert.equal(M.mintOptions((await f.svc.read(wallet)).drafts.NFT.value).icon,d.iconUrl);
  for(const source of ["embed","url"]){
    rev=await f.svc.save(wallet,"NFT",rev,{...d,nftSource:source});
    const restored=(await f.svc.read(wallet)).drafts.NFT.value;
    assert.equal(restored.icon,d.icon);assert.equal(restored.iconUrl,d.iconUrl);
    assert.equal(M.mintOptions(restored).icon,source==="embed"?d.icon:d.iconUrl);
  }
  assert.throws(()=>f.svc.save(wallet,"NFT",rev,{...d,nftSource:"unknown"}),/Invalid Studio/);
});
test("signed envelope gives plates room by resizing then dropping icons, preserves vectors, and counts wire bytes",async()=>{
  const base={...M.mintOptions({...draft(),mode:"embed",images:["a".repeat(8000),"b".repeat(4000)],icon:"i".repeat(6000)}),name:"🌱/版"};
  const n=M.length({...base,icon:""});assert.ok(n>JSON.stringify(M.metadata({...base,icon:""})).length);
  const good=await M.fit({...base,icon:"small"},images);assert.deepEqual(good.notes,[]);
  const slim=await M.fit(base,images);assert.deepEqual(slim.notes,["slim"]);assert.ok(M.room(slim.options)>=6500);
  const drop=await M.fit(base,{...images,shrink:async(v,n)=>v.startsWith("i")?null:v.slice(0,n)});assert.deepEqual(drop.notes,["drop"]);assert.equal(drop.options.icon,"");
  await assert.rejects(M.fit({...base,images:["svg"+"x".repeat(15000),"b"]},images),/15003 bytes.*\d+ bytes/);
  assert.equal(M.SENDABLE_MAX,19500-533-8400);assert.equal(M.META_MAX,17300-533-8400);
});
test("verification blocks a missing final plate before review, foreign bases require consent, and cancellation and freeze never enqueue",async()=>{
  const f=fixture(),d=draft(),o=M.mintOptions(d),rev=await f.svc.save(wallet,"Collection","",d);
  f.missing(d.base+"2.jpg");await assert.rejects(f.svc.mint(wallet,"Collection",rev,o),/404/);
  assert.deepEqual(f.verified,[d.base+"1.jpg",d.base+"2.jpg"]);assert.equal(f.reviews.length,0);assert.equal(f.posted.length,0);
  f.missing("");f.cancel();assert.ok((await f.svc.mint(wallet,"Collection",rev,o)).cancelled);assert.ok(f.reviews[0].foreign);assert.equal(f.posted.length,0);
  f.freeze();await assert.rejects(f.svc.mint(wallet,"Collection",rev,o),/Frozen/);
});
test("own plate receipts restore base/extension/count, validation waits for tokenid and writes to the original host",async()=>{
  const f=fixture(),d=draft(),entries=[1,2].map(n=>({relPath:"work/"+n+".jpg",bytes:Buffer.from("plate"),mime:"image/jpeg"}));
  const receipt=await f.svc.upload(wallet,host.id,"work",entries);
  d.base=receipt.base;d.wvauto=true;d.webvalidate="https://manual.example.test/absent";
  const rev=await f.svc.save(wallet,"Collection","",d),r=await f.svc.mint(wallet,"Collection",rev,M.mintOptions(d));
  assert.equal(r.job,1);assert.equal(f.reviews[0].foreign,false);assert.equal(f.verified.length,2);
  assert.equal(f.uploads.length,0);const minted=f.posted[0];
  assert.equal(minted.wvhost,host.id);assert.equal(minted.webvalidate,"https://gallery.example.test/"+minted.wvrel);
  const ctx={walletId:wallet,hostId:host.id,expectedUrl:minted.webvalidate};
  await f.svc.validationUpload(Buffer.from("token"),minted.wvrel,"text/plain",ctx);assert.deepEqual(f.uploads,[[host.id,minted.wvrel,"token"]]);
  await assert.rejects(f.svc.validationUpload(Buffer.from("token"),minted.wvrel,"text/plain",{...ctx,expectedUrl:"https://different.example.test"}),/changed/);
});
test("an old submitted single without a verified txpow stays on the Studio recovery shelf",async()=>{
  const f=fixture();f.state.payments.push({id:"old-mint",kind:"NFT",name:"Edition",status:"submitted"});
  assert.deepEqual((await f.svc.read(wallet)).pending,[{id:"old-mint",kind:"NFT",name:"Edition",status:"submitted"}]);
});
test("two simultaneous reviews share a wallet lock, and a changed draft remains available without sending",async()=>{
  const state={payments:[]},d=draft(),sends=[];
  let started,finish;const waiting=new Promise(r=>started=r),release=new Promise(r=>finish=r);
  const studio=createStudio({jobs:{assertIdentity:async()=>{},withWallet:async(_id,fn)=>fn(state,()=>{}),mint:async(...args)=>{sends.push(args);}},
    hosting:{list:()=>[],verify:async()=>{}},review:async()=>{started();return release;}});
  const revision=await studio.save(wallet,"Collection","",d);
  const original=studio.mint(wallet,"Collection",revision,M.mintOptions(d));await waiting;
  await assert.rejects(studio.mint(wallet,"Collection",revision,M.mintOptions(d)),/already under review/);
  await studio.save(wallet,"Collection",revision,{...d,name:"New draft"});finish(true);
  await assert.rejects(original,/draft changed/);assert.equal(sends.length,0);assert.equal(state.atelierDrafts.Collection.value.name,"New draft");
});
test("mint review and its signed submission use the saved draft's supply and metadata, including after image preparation",async()=>{
  const f=fixture(),d={...M.empty("Token"),name:"Paper",amount:"12",ticker:"ART"},rev=await f.svc.save(wallet,"Token","",d);
  const prepared={...M.mintOptions(d),amount:"92",burn:"5",name:"Changed",extra:{foo:"wrong"}};
  await f.svc.mint(wallet,"Token",rev,prepared);
  assert.equal(f.reviews[0].walletId,wallet);assert.equal(f.reviews[0].amount,"12");assert.equal(f.reviews[0].name,"Paper");
  assert.equal(f.posted[0].amount,"12");assert.equal(f.posted[0].burn,undefined);assert.deepEqual(f.posted[0].extra,{});
});

test("Plate room uses source-space crop coordinates at each aspect, zoom and quarter turn",()=>{
  const plate=require("../renderer/atelier-plate"),s=plate.settings();
  let box=plate.crop(400,200,s);assert.deepEqual([box.left,box.top,box.w,box.h],[100,0,200,200]);
  s.aspect=.8;s.x=1;box=plate.crop(400,200,s);assert.deepEqual([box.left,box.w,box.h],[240,160,200]);
  s.aspect=0;s.rotation=90;s.zoom=2;s.x=-1;s.y=1;box=plate.crop(400,200,s);
  assert.deepEqual([box.rw,box.rh,box.left,box.top,box.w,box.h],[200,400,0,200,100,200]);
});

test("Plate room applies the Android looks and tone matrix to the same pixels as its preview",()=>{
  const plate=require("../renderer/atelier-plate");
  const change=(look,extra={})=>{const data=new Uint8ClampedArray([100,150,200,255]);plate.tone(data,{...plate.settings(),look,...extra});return [...data];};
  assert.deepEqual(change("None"),[100,150,200,255]);
  assert.deepEqual(change("Noir"),[143,143,143,255]);
  assert.deepEqual(change("Warm"),[112,154,182,255]);
  assert.deepEqual(change("Fade"),[117,162,207,255]);
  assert.deepEqual(change("None",{saturation:0,brightness:1}),[255,255,255,255]);
});
test("custom tokens accept ten fields, reject eleven, and preserve twelve NFT traits",async()=>{
  const f=fixture(),token=M.empty("Token");token.name="Gallery";
  token.fields=Array.from({length:10},(_,i)=>({key:"field"+i,value:"x"}));
  assert.equal(Object.keys(M.mintOptions(token).extra).length,10);
  const rev=await f.svc.save(wallet,"Token","",token);token.fields.push({key:"eleven",value:"x"});
  assert.throws(()=>M.mintOptions(token),/10 custom fields/);
  assert.throws(()=>f.svc.save(wallet,"Token",rev,token),/Invalid Studio draft attributes/);
  const nft=M.empty("NFT");nft.traits=Array.from({length:12},(_,i)=>({trait_type:"kind"+i,value:"y"}));
  assert.equal(M.mintOptions(nft).attributes.length,12);await f.svc.save(wallet,"NFT","",nft);
});
