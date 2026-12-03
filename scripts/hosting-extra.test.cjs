"use strict";
const {test,after}=require("node:test"),assert=require("node:assert/strict"),crypto=require("node:crypto");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),net=require("node:net");
const ans=require("../main/hosting/ans104"),schnorr=require("../main/hosting/secp256k1"),{signedEvent,canonical,npub}=require("../main/hosting/nostr");
const {parse,usage,keets,connectSalon}=require("../main/hosting/keets"),{mediaClient}=require("../main/chatfiles");
const {createHosting}=require("../main/hosting"),fixture=require("./fixtures/hosting/ans104.json");
const hex=s=>Buffer.from(s,"hex"),digest=b=>crypto.createHash("sha256").update(b).digest(),reply=(status,obj)=>({status,body:Buffer.from(JSON.stringify(obj||{}))});
const root=fs.mkdtempSync(path.join(os.tmpdir(),"salon-atelier-offline-")),connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=()=>{throw Error("Unexpected network access");};
after(()=>{net.Socket.prototype.connect=connect;fs.rmSync(root,{force:true,recursive:true});});
const keyring={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from("fake:"+s),decryptString:b=>b.toString().slice(5)};
const make=(name,opts)=>createHosting({file:path.join(root,name),platform:"darwin",safeStorage:keyring,checkHost:async()=>{},...opts});

test("all five arbundles goldens match ANS-104 byte layout, Avro tags, deep hash, signatures and address",()=>{
  const w=ans.wallet(JSON.stringify(fixture.jwk));assert.equal(w.address,fixture.address);
  for(const f of fixture.cases) {
    const data=Buffer.from(f.data_b64,"base64"),tags=ans.avroTags(f.tags),hash=ans.deepHash(w.owner,tags,data);
    assert.equal(tags.toString("base64"),f.tagsAvro_b64);assert.equal(hash.toString("hex"),f.deepHash_hex);
    const reference=Buffer.from(f.nodeSignedItem_b64,"base64"),item=ans.signItem(w,data,f.tags),mine=Buffer.concat(item.body);
    assert.deepEqual(mine.subarray(514),reference.subarray(514));assert.deepEqual(mine.subarray(0,2),reference.subarray(0,2));
    for(const [raw,id] of [[reference,f.nodeSignedId],[mine,item.id]]) {
      const signature=raw.subarray(2,514);assert.equal(digest(signature).toString("base64url"),id);
      assert.ok(crypto.verify("sha256",hash,{key:crypto.createPublicKey(w.key),padding:crypto.constants.RSA_PKCS1_PSS_PADDING,saltLength:32},signature));
    }
  }
});
test("all Android official BIP340 vectors and a known NIP-01 canonical event",()=>{
  const vectors=fs.readFileSync(path.join(__dirname,"fixtures/hosting/bip340.csv"),"utf8").trim().split("\n");
  assert.ok(vectors.length>=15);
  for(const line of vectors) {
    const [id,sk,pk,aux,msg,sig,valid]=line.split(",");
    assert.equal(schnorr.verify(hex(msg),hex(pk),hex(sig)),valid==="TRUE",id);
    if(sk) {assert.deepEqual(schnorr.pubkey(hex(sk)),hex(pk));assert.deepEqual(schnorr.sign(hex(msg),hex(sk),hex(aux)),hex(sig));}
  }
  const pk="3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
  assert.equal(npub(hex(pk)),"npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6");
  assert.equal(digest(Buffer.from(canonical(pk,1700000000,24242,[["t","upload"],["x","aa"],["expiration","1700000600"]],"Upload a/b.jpg"))).toString("hex"),"f4ee0a6dd522a15953804f7358837d7c9738fa6a6c56cd9c62902879f556707a");
  const e=signedEvent(Buffer.alloc(32,1),"abc","a/b.jpg",1700000060);
  const encoded=JSON.stringify([0,e.pubkey,1700000000,24242,[["t","upload"],["x","abc"],["expiration","1700000660"]],"Upload a/b.jpg"]);
  assert.equal(e.id,digest(Buffer.from(encoded)).toString("hex"));assert.ok(schnorr.verify(hex(e.id),hex(e.pubkey),hex(e.sig)));
  assert.equal(e.id,signedEvent(Buffer.alloc(32,1),"abc","a/b.jpg",1700000060).id);
});
test("Arweave wallet is masked, app-specific and reusable; cost confirmation precedes every paid batch and one manifest follows its ordered plates",async()=>{
  const events=[],uploads=[];let consent=false;
  const backup=path.join(root,"wallet-backup.json");
  const svc=make("ar",{chooseWalletBackup:()=>backup,confirmSpend:o=>{events.push(o);return consent;},request:async(m,u,o)=>{
    if (m==="GET") return reply(200,u.endsWith("rates")?{winc:"1000",fiat:{usd:1}}:{winc:"400"});
    assert.equal(m,"POST");uploads.push(o.body);return reply(201);
  }});
  const a=await svc.save("atelier",{type:"arweave",arweave:{jwk:JSON.stringify(fixture.jwk)}});
  assert.deepEqual(await svc.backupWallet("atelier",a.id),{saved:true});
  assert.deepEqual(JSON.parse(fs.readFileSync(backup,"utf8")),fixture.jwk);
  assert.equal(fs.statSync(backup).mode&0o777,0o600);
  await assert.rejects(svc.backupWallet("atelier",a.id),/new filename/);
  assert.equal(a.arweave.address,fixture.address);assert.deepEqual(a.savedSecrets,["jwk"]);
  assert.equal(svc.list("salon").length,0);assert.throws(()=>svc.setDefault("salon",a.id));
  const files=[1,2].map(n=>({relPath:"art/"+n+".png",mime:"image/png",bytes:Buffer.alloc(60000,n)}));
  await assert.rejects(svc.putSequence("atelier",a.id,"art",files),/cancelled/);
  assert.equal(events[0].total,120000);assert.equal(events[0].estimate,"$0.40 (400 credits)");assert.equal(uploads.length,0);
  const tiny=Array.from({length:2000},(_,i)=>({relPath:"tiny/"+(i+1)+".png",mime:"image/png",bytes:Buffer.from("x")}));
  await assert.rejects(svc.putSequence("atelier",a.id,"tiny",tiny),/cancelled/);
  assert.equal(events.at(-1).count,2001);assert.ok(events.at(-1).total>100*1024);assert.equal(uploads.length,0);
  consent=true;assert.match(await svc.putSequence("atelier",a.id,"art",files),/^https:\/\/arweave.net\/[A-Za-z0-9_-]{43}\/$/);
  assert.equal(uploads.length,3);
  const manifest=JSON.parse(uploads[2][1]);assert.deepEqual(Object.keys(manifest.paths),["1.png","2.png"]);assert.equal(manifest.index.path,"1.png");
  assert.equal(manifest.paths["1.png"].id,digest(uploads[0][0].subarray(2,514)).toString("base64url"));
  await assert.rejects(svc.save("salon",{type:"relay"}),/retired/);
});
test("Blossom validates receipt and confirms a conflicting hash by a credential-free HEAD",async()=>{
  let state=404,bad=false,owner;const calls=[],seed=Buffer.alloc(32,8);
  const svc=make("bl",{readSalonSeed:()=>seed,readSalonOwner:()=>owner,request:async(m,u,o)=>{
    calls.push([m,u,o]);if(m==="HEAD")return reply(state);
    const e=JSON.parse(Buffer.from(o.headers.Authorization.slice(6),"base64"));
    assert.ok(schnorr.verify(hex(e.id),hex(e.pubkey),hex(e.sig)));assert.equal(e.tags[1][1],digest(o.body).toString("hex"));
    return bad?reply(201,{sha256:"wrong"}):reply(409);
  }});
  const a=await svc.save("salon",{type:"blossom"});assert.equal(svc.list("atelier").length,0);
  const f={relPath:"owner/media/x.jpg",bytes:Buffer.from("photo"),mime:"image/jpeg"};
  await assert.rejects(svc.putFile("salon",a.id,f),/confirm/);assert.equal(calls[1][2].headers,undefined);
  state=200;assert.match(await svc.putFile("salon",a.id,f),/\.jpg$/);
  owner={hostId:a.id,handle:"owner"};assert.match(await svc.publishSalonProfile(a.id,"owner",Buffer.from("{}")),/\.json$/);
  bad=true;await assert.rejects(svc.putFile("salon",a.id,f),/different content hash/);
});
test("Keets checks its own drive, authenticates local media requests, verifies read-back and enforces mobile JSON/media budgets",async()=>{
  const drive="a".repeat(64),token="c".repeat(64),calls=[];let uploaded,wrong=false;
  const local=(_port,_dir)=>mediaClient(12345,token,async r=>{
    assert.equal(r.headers["x-keets-token"],token);calls.push(r);
    if(r.path==="/info") return reply(200,{boundedMedia:true,salondrive:"0x"+drive});
    if(r.method==="POST") {
      uploaded=r.body;const pinned="keets://"+drive+r.path.slice(6)+"?hash="+digest(uploaded).toString("hex");
      return reply(200,{url:pinned,size:uploaded.length});
    }
    return {status:200,body:wrong?Buffer.from("wrong"):uploaded};
  });
  const ready=()=>connectSalon(async cmd=>cmd==="status"?{data:"/fixture"}:{boundedMedia:true,salondrive:drive,apiport:12345},local);
  const device=keets(ready),bytes=Buffer.from("photo");
  await assert.rejects(device.putFile({relPath:"../media/x.jpg",bytes,mime:"image/jpeg"}));assert.equal(calls.length,0);
  const ref=await device.putFile({relPath:"owner/media/x.jpg",bytes,mime:"image/jpeg"});
  assert.equal(parse(ref).size,5);assert.deepEqual(await device.fetch(ref),bytes);
  assert.equal(usage(Buffer.from(JSON.stringify({a:ref,b:ref}))),Buffer.byteLength(JSON.stringify({a:ref,b:ref}))+5);
  const owner={handle:"owner"};const svc=make("keets",{readyKeets:ready,readSalonOwner:()=>owner});
  const profile=await svc.save("salon",{type:"keets"});owner.hostId=profile.id;
  const status=await svc.test("salon",profile.id);assert.ok(status.ready && !status.uploaded);
  assert.equal(await svc.publishSalonProfile(profile.id,"owner",Buffer.from('{"v":1}')),"keets://"+drive+"/salon/owner/profile.json");
  await assert.rejects(svc.putFile("salon",profile.id,{relPath:"owner/profile.json",bytes:Buffer.from("{}")}),/My Salon/);
  wrong=true;await assert.rejects(device.putFile({relPath:"owner/media/x.jpg",bytes,mime:"image/jpeg"}),/verification failed/);
  const h="b".repeat(64),big=n=>"keets://"+drive+"/salon/owner/media/"+n+"-"+h+".mp4?hash="+h;
  assert.throws(()=>usage(Buffer.from(JSON.stringify({a:big(15*1024*1024),b:big(10*1024*1024)}))),/24 MB/);
});

test("freezing during native Arweave consent stops payment and private wallet backup",async()=>{
  let held=false,posts=0;
  const dest=path.join(root,"must-not-be-written.json");
  const svc=make("ar-hold",{guardFor:()=>()=>{if(held)throw Error("wallet held");},
    confirmSpend:()=>{held=true;return true;},chooseWalletBackup:()=>{held=true;return dest;},
    request:async(method)=>{if(method==="POST")posts++;return reply(200);}});
  const p=await svc.save("atelier",{type:"arweave",arweave:{jwk:JSON.stringify(fixture.jwk)}});
  await assert.rejects(svc.putFile("atelier",p.id,{relPath:"a/photo.jpg",mime:"image/jpeg",bytes:Buffer.alloc(110000)}),/held/);
  assert.equal(posts,0);
  held=false;await assert.rejects(svc.backupWallet("atelier",p.id),/held/);assert.ok(!fs.existsSync(dest));
});
