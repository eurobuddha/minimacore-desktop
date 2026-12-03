"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),{Readable}=require("node:stream"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const H=require("../main/salon/holdings"),{draftChanges,createEditor,mime}=require("../main/salon/editor"),D=require("../main/salon/domain"),stream=require("../main/salon/stream");
const id=n=>"0x"+n.repeat(64),token=id("1"),coin=id("2"),addr=id("3"),key=id("4"),salon=id("5");
const item={tokenid:token,coinid:coin,coinproof:"0xaabb",sig:"0x1122",publickey:key,script:"RETURN SIGNEDBY("+key+")"};
const chainCoin={tokenid:token,coinid:coin,address:addr,amount:"0.001",spent:false,state:{"0":"3"}};
test("malformed exported fields are refused before a node command is constructed",async()=>{
  const calls=[];for(const extra of [{sig:"not hex"},{coinproof:"0x12g0"},{script:item.script+";"},{publickey:key+" "}])
    await assert.rejects(H.verify(async c=>calls.push(c),{...item,...extra},salon),/incomplete/);
  assert.deepEqual(calls,[]);
});
test("verification authenticates coin, wallet script and Salon-bound signature in order",async()=>{
  const calls=[],cmd=async c=>{calls.push(c);if(c.startsWith("coincheck"))return {coin:chainCoin,valid:true};if(c.startsWith("runscript"))return {parseok:true,clean:{address:addr,script:item.script}};return "Signature valid";};
  assert.equal((await H.verify(cmd,item,salon)).verified,true);assert.deepEqual(calls.map(c=>c.split(" ")[0]),["coincheck","runscript","verify"]);assert.ok(calls[2].includes(D.hex(salon)));
  assert.equal((await H.verify(async()=>({coin:{...chainCoin,spent:true},valid:true}),item,salon)).verified,false);
  assert.equal((await H.verify(async()=>({coin:chainCoin,valid:false}),item,salon)).verified,false);
});
test("held asset proof uses only the selected current coin and the owning wallet’s simple script",async()=>{
  const calls=[];const cmd=async c=>{calls.push(c);if(c.startsWith("coins "))return [chainCoin];if(c.startsWith("coinexport"))return {data:item.coinproof};if(c.startsWith("scripts"))return {address:addr,publickey:key,simple:true,script:item.script};return item.sig;};
  assert.deepEqual(await H.generate(cmd,token,salon),item);assert.deepEqual(calls.map(c=>c.split(" ")[0]),["coins","coinexport","scripts","sign"]);
});
test("edition captures preserve index, cap at 120, exclude data and URLs at or above 1024 characters",()=>{
  const tok={tokenid:token,name:{base:"https://gallery.example/plates/",ext:".png"}};
  const editions=H.editions(tok,Array.from({length:200},(_,i)=>({...chainCoin,state:{0:String(i+1)}})));
  assert.equal(editions.length,120);assert.equal(editions[0].url,tok.name.base+"1.png");assert.equal(editions[119].caption,"Edition #120");
  assert.deepEqual(H.editions({...tok,name:{base:"data:image/svg+xml,bytes"}},[chainCoin]),[]);
  assert.deepEqual(H.editions({...tok,name:{base:"https://gallery.example/"+"a".repeat(1024)}},[chainCoin]),[]);
});
test("editor validates all rows and keeps key, identity and proofs outside the editable projection",()=>{
  const p={...D.projectProfile({handle:"art",name:"Artist"}),msgseed:"unexpected",nfts:[{}]};const clean=draftChanges(p);
  assert.equal(clean.name,"Artist");for(const k of ["msgseed","msgpk","handle","tokenid","nfts"])assert.equal(Object.hasOwn(clean,k),false);
  assert.throws(()=>draftChanges({...p,links:[{url:"",label:"A"}]}));assert.throws(()=>draftChanges({...p,posts:[{ts:1,text:"x".repeat(8193)}]}));
});
test("bounded streaming authenticates media type and returns the requested byte interval without downloading the complete stream",async()=>{
  const data=Buffer.concat([Buffer.from("ID3"),Buffer.alloc(4096,0x55)]),open=async()=>{const src=Readable.from([data.subarray(0,100),data.subarray(100,200),data.subarray(200)]);src.headers={"content-length":String(data.length)};return src;};
  const req=new Request("https://local.example/media",{headers:{range:"bytes=12-20"}});
  const r=await stream.serve("https://host.example/music","audio",req,open);assert.equal(r.status,206);assert.equal(r.headers.get("Content-Range"),"bytes 12-20/"+data.length);assert.deepEqual(Buffer.from(await r.arrayBuffer()),data.subarray(12,21));
  assert.equal((await stream.serve("https://host.example/music","video",req,open)).status,404);assert.equal(stream.rangeFor("bytes=9000-",4099),null);
});
test("file dialog media upload uses owned profile path, enforces selected type, and passes avatar resize ceiling",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"sln-media-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const f=path.join(dir,"sample");fs.writeFileSync(f,Buffer.from("89504e470d0a1a0a","hex"));
  let uploaded=null,limit=0;const a={profile:{handle:"art"},identity:{tokenid:salon},revision:3,hostId:"host"};
  const service=createEditor({withWrite:cb=>cb(key,a),cmd:async()=>[{tokenid:salon,confirmed:"1",token:{salon:"1",handle:"art",url:"https://host.example/art/profile.json"}}],same:async()=>{},
    hosting:{list:()=>[{id:"host",type:"webdav"}],putFile:async(scope,host,entry)=>{uploaded=entry;return "https://host.example/"+entry.relPath;}}},{pickFile:async()=>f,resizeJpeg:(b,edge)=>{limit=edge;return Buffer.from("ffd8ff","hex");}});
  const r=await service.upload(key,3,"avatar","host");assert.equal(r.type,"image");assert.equal(limit,640);assert.match(uploaded.relPath,/^art\/media\/avatar-.*\.jpg$/);assert.equal(mime(uploaded.bytes,"image"),"image/jpeg");
  const dropped=await service.uploadDropped(key,3,"banner","host",f);assert.equal(dropped.type,"image");assert.equal(limit,1400);
  await assert.rejects(service.uploadDropped(key,2,"banner","host",f),/changed/);
  await assert.rejects(service.uploadDropped(key,3,"audio","host",f),/match/);
  await assert.rejects(service.upload(key,2,"avatar","host"),/changed/);await assert.rejects(service.upload(key,3,"video","host"),/match/);
});

test("bare public-domain profile links use the phone's http default and round-trip through preview",()=>{
  const D=require("../main/salon/domain");
  assert.equal(D.webLink("art.example/path"),"http://art.example/path");
  assert.equal(D.projectProfile({links:[{label:"Site",url:"art.example/path"}]}).links[0].url,"http://art.example/path");
  assert.equal(D.webLink("https://art.example/path"),"https://art.example/path");
  for(const value of ["localhost:9001","192.168.0.1","file:///tmp/photo","site.local/profile"])assert.equal(D.webLink(value),"");
});
