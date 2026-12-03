"use strict";
// NostrKeys.java and NostrEvent.java. JSON.stringify uses the same unescaped slash as NIP-01.
const crypto=require("node:crypto"),schnorr=require("./secp256k1");
const sha=bytes=>crypto.createHash("sha256").update(bytes).digest();
function secretKey(seed) {
  if(!Buffer.isBuffer(seed) || seed.length!==32) throw Error("Set up your Salon messaging identity before uploading to Blossom.");
  for(const domain of ["salon-nostr-v1","salon-nostr-v1#2"]) {
    const d=schnorr.number(Buffer.from(crypto.hkdfSync("sha256",seed,Buffer.alloc(32),domain,32)))%schnorr.N;
    if(d) return schnorr.bytes(d);
  }
  throw Error("Invalid Salon identity.");
}
function canonical(pubkey,created,kind,tags,content) {return JSON.stringify([0,pubkey,created,kind,tags,content]);}
function signedEvent(seed,hash,base,now) {
  const sk=secretKey(seed),pubkey=schnorr.pubkey(sk).toString("hex"),created_at=now-60,kind=24242;
  const tags=[["t","upload"],["x",hash],["expiration",String(now+600)]],content="Upload "+base;
  const id=sha(Buffer.from(canonical(pubkey,created_at,kind,tags,content)));
  return {id:id.toString("hex"),pubkey,created_at,kind,tags,content,sig:schnorr.sign(id,sk,crypto.randomBytes(32)).toString("hex")};
}
// NIP-19 npub encoding from NostrKeys.java.
function npub(publicKey) {
  if (publicKey.length!==32) throw Error("Expected a 32-byte Nostr public key.");
  const alphabet="qpzry9x8gf2tvdw0s3jn54khce6mua7l",gen=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];
  const data=[];let acc=0,bits=0;
  for(const byte of publicKey) {
    acc=(acc<<8)|byte;bits+=8;
    while(bits>=5) {bits-=5;data.push((acc>>bits)&31);}
  }
  if(bits) data.push((acc<<(5-bits))&31);
  const hrp=Array.from("npub",c=>c.charCodeAt(0));
  let checksum=1;
  for(const v of [...hrp.map(c=>c>>5),0,...hrp.map(c=>c&31),...data,0,0,0,0,0,0]) {
    const top=checksum>>>25;checksum=((checksum&0x1ffffff)<<5)^v;
    for(let i=0;i<5;i++) if(top&(1<<i)) checksum^=gen[i];
  }
  checksum^=1;
  for(let i=0;i<6;i++)data.push((checksum>>>(5*(5-i)))&31);
  return "npub1"+data.map(v=>alphabet[v]).join("");
}
function publicIdentity(seed) {
  const pk=schnorr.pubkey(secretKey(seed));return {hex:pk.toString("hex"),npub:npub(pk)};
}
module.exports={secretKey,signedEvent,canonical,publicIdentity,npub};
