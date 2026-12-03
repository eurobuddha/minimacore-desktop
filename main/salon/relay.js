"use strict";
// Read the Android RelayUploader v1 public content manifest. The public reference contains its decryption key.
const {createHash}=require("node:crypto");
const {checkedUrl}=require("../hosting/policy");
const {ready}=require("../mailcrypto");
const CHUNK=256*1024,MAX_CHUNKS=512,MAX_REF=65536;
const limits={profile:1_000_000,image:8*1024*1024,audio:25*1024*1024,video:60*1024*1024};
function manifest(ref,max=limits.video) {
  if(typeof ref!=="string" || ref.length>MAX_REF || !ref.startsWith("relay1:"))throw Error("Invalid legacy relay reference.");
  const text=ref.slice(7);
  if(!/^[A-Za-z0-9_-]+={0,2}$/.test(text))throw Error("Invalid legacy relay manifest.");
  const decoded=Buffer.from(text,"base64url");
  if(decoded.toString("base64url")!==text.replace(/=+$/,""))throw Error("Invalid legacy relay encoding.");
  let m;
  try{m=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(decoded));}catch{throw Error("Invalid legacy relay manifest.");}
  if(!m || m.v!==1 || typeof m.relay!=="string" || !Number.isSafeInteger(m.size) || m.size<1 || m.size>max ||
    typeof m.key!=="string" || typeof m.nonce!=="string" || !/^[a-f\d]{64}$/i.test(m.key) || !/^[a-f\d]{48}$/i.test(m.nonce) || typeof m.mime!=="string" ||
    m.mime.length>127 || !Array.isArray(m.chunks) || !m.chunks.length || m.chunks.length>MAX_CHUNKS ||
    m.chunks.length!==Math.ceil((m.size+16)/CHUNK) || !m.chunks.every(cid=>typeof cid==="string" && /^[a-f\d]{64}$/i.test(cid)))
    throw Error("The legacy relay manifest is incomplete or too large.");
  const url=checkedUrl(m.relay);
  if(url.search)throw Error("Invalid legacy relay origin.");
  return {base:url.href.replace(/\/+$/,""),key:Buffer.from(m.key,"hex"),nonce:Buffer.from(m.nonce,"hex"),size:m.size,chunks:m.chunks};
}
function isRef(value){try{manifest(value);return true;}catch{return false;}}
function createReader(request) {
  let inflight=null,cached=null,epoch=0,timer=null;
  async function fetchBytes(ref,kind,start) {
    if(!Object.hasOwn(limits,kind))throw Error("Unknown relay content type.");
    const m=manifest(ref,limits[kind]),total=m.size+16;
    const cipher=Buffer.allocUnsafe(total);let pos=0;
    for(const cid of m.chunks){
      if(start!==epoch)throw Error("The node wallet changed.");
      const limit=Math.min(CHUNK,total-pos);
      // netfetch pins and re-vets the public address for each hop. It receives no authentication or decryption key.
      const r=await request("GET",m.base+"/blob/"+cid.toLowerCase(),{redirects:3,maxBytes:limit,headers:{Accept:"application/octet-stream"}});
      if(r?.status!==200 || !(r.body instanceof Uint8Array) || r.body.byteLength!==limit ||
        createHash("sha256").update(r.body).digest("hex")!==cid.toLowerCase())throw Error("The legacy relay chunk is missing or damaged.");
      cipher.set(r.body,pos);pos+=limit;
    }
    const sodium=await ready();let plain;
    try{plain=sodium.crypto_secretbox_open_easy(cipher,m.nonce,m.key);}catch{throw Error("The legacy relay content could not be authenticated.");}
    if(!plain || plain.byteLength!==m.size)throw Error("Invalid legacy relay content.");
    return Buffer.from(plain.buffer,plain.byteOffset,plain.byteLength);
  }
  async function read(ref,kind) {
    if(!Object.hasOwn(limits,kind))throw Error("Unknown relay content type.");
    if(cached?.ref===ref){if(cached.bytes.length>limits[kind])throw Error("The legacy relay content is too large.");return cached.bytes;}
    if(inflight){
      if(inflight.ref===ref && inflight.kind===kind)return inflight.promise;
      const previous=epoch;await inflight.promise.catch(()=>{});if(previous!==epoch)throw Error("The node wallet changed.");return read(ref,kind);
    }
    const start=epoch;
    const promise=fetchBytes(ref,kind,start).then(bytes=>{
      if(start!==epoch)throw Error("The node wallet changed.");
      clearTimeout(timer);cached={ref,bytes};timer=setTimeout(()=>{cached=null;},30000);timer.unref?.();return bytes;
    });
    inflight={ref,kind,promise};
    try{return await promise;}finally{if(inflight?.promise===promise)inflight=null;}
  }
  function clear(){epoch++;cached=null;clearTimeout(timer);}
  return {read,clear};
}
module.exports={manifest,isRef,createReader,limits};
