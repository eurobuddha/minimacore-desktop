"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),{createHash}=require("node:crypto");
const {ready}=require("../main/mailcrypto"),{manifest,createReader}=require("../main/salon/relay"),D=require("../main/salon/domain");
const {createProfiles}=require("../main/salon/profiles"),{clean}=require("../main/hosting/policy");
const ref=m=>"relay1:"+Buffer.from(JSON.stringify(m)).toString("base64url");
async function donor(input,mime) {
  // Standalone 0.11.44 RelayUploader.putFile uses SecretBox Easy, 256 KiB ciphertext chunks and URL-safe Base64 JSON.
  const s=await ready(),key=Buffer.alloc(32,7),nonce=Buffer.alloc(24,9),body=Buffer.from(input),cipher=Buffer.from(s.crypto_secretbox_easy(body,nonce,key)),chunks=[],objects=new Map();
  for(let n=0;n<cipher.length;n+=262144){
    const chunk=cipher.subarray(n,n+262144),digest=createHash("sha256").update(chunk).digest("hex");chunks.push(digest);objects.set(digest,chunk);
  }
  const m={v:1,relay:"https://relay.example",mime,size:body.length,key:key.toString("hex").toUpperCase(),nonce:nonce.toString("hex"),chunks};
  const calls=[];
  const request=async(method,url,opts)=>{calls.push([method,url,opts]);assert.equal(method,"GET");assert.ok(url.startsWith("https://relay.example/blob/"));assert.ok(!url.includes(m.key));return {status:200,body:objects.get(url.split("/").pop())};};
  return {m,ref:ref(m),request,calls};
}
test("reads the Android two-chunk reference, authenticates and caches the file for repeated range requests",async()=>{
  const audio=Buffer.alloc(300000,6);audio.write("ID3");const f=await donor(audio,"audio/mpeg");assert.equal(manifest(f.ref).chunks.length,2);
  const service=createProfiles({request:f.request}),displayed=service.display(D.projectProfile({gallery:[{type:"audio",url:f.ref,caption:"Track"}]})),src=displayed.gallery[0].src;
  assert.match(src,/^salonmedia:/);const out=await service.serve(new Request(src,{headers:{range:"bytes=260000-263099"}}));
  assert.equal(out.status,206);assert.equal(out.headers.get("Content-Type"),"audio/mpeg");assert.deepEqual(Buffer.from(await out.arrayBuffer()),audio.subarray(260000,263100));
  assert.equal(f.calls.length,2);await service.serve(new Request(src,{headers:{range:"bytes=1-9"}}));assert.equal(f.calls.length,2);
  assert.equal(f.calls[0][2].maxBytes,262144);service.clear();
});
test("legacy profile.json loads through discovery reader, emits inert phone media, and retains its own URL",async()=>{
  const f=await donor('{"v":1,"handle":"legacy","name":"Legacy Salon","gallery":[{"type":"image","url":"mx1:phone","caption":"Mobile"}]}',"application/json");
  const p=createProfiles({request:f.request});assert.equal((await p.get(f.ref)).name,"Legacy Salon");assert.equal((await p.get(f.ref)).gallery[0].url,"mx1:phone");
  assert.deepEqual(D.entries([{state:{0:"0x"+"1".repeat(64),1:D.hex(f.ref),2:D.hex("legacy")}}])[0].url,f.ref);
  assert.throws(()=>clean({type:"relay"}),/retired/);p.clear();
});
test("trusted network guard, caps, chunk hashes, and failed SecretBox authentication each stop a read",async()=>{
  const f=await donor("legacy message","text/plain");
  for(const patch of [{size:80*1024*1024},{chunks:["../unknown"]},{relay:"file:///tmp"},{relay:"https://a:b@host.example"},{key:[f.m.key]},{nonce:"0123"}]){
    await assert.rejects(createReader(f.request).read(ref({...f.m,...patch}),"profile"));assert.equal(f.calls.length,0);
  }
  await assert.rejects(createReader(async()=>{throw Error("Hosting address is not publicly reachable.");}).read(f.ref,"profile"),/not publicly/);
  await assert.rejects(createReader(async()=>({status:200,body:Buffer.alloc(f.m.size+16)})).read(f.ref,"profile"),/damaged/);
  await assert.rejects(createReader(f.request).read(ref({...f.m,key:"0".repeat(64)}),"profile"),/authenticated/);
});
