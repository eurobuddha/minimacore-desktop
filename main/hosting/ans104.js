"use strict";
// Ans104.java, backed by Node/OpenSSL. Split header/payload so a plate is not copied a second time.
const {createHash,createPrivateKey,constants,sign,generateKeyPair}=require("node:crypto");
const {promisify}=require("node:util");
const sum=(algorithm,...parts)=>{const h=createHash(algorithm);for(const part of parts)h.update(part);return h.digest();};
function wallet(json) {
  try {
    const jwk=JSON.parse(json);
    if (jwk.kty!=="RSA" || !jwk.d) throw Error();
    const key=createPrivateKey({key:jwk,format:"jwk"});
    if (key.asymmetricKeyDetails?.modulusLength!==4096) throw Error();
    const owner=Buffer.from(key.export({format:"jwk"}).n,"base64url");
    return {key,owner,address:sum("sha256",owner).toString("base64url")};
  } catch {throw Error("Enter a valid RSA-4096 Arweave wallet JWK.");}
}
async function generateWallet() {
  const {privateKey}=await promisify(generateKeyPair)("rsa",{modulusLength:4096});
  return JSON.stringify(privateKey.export({format:"jwk"}));
}
function avroTags(tags) {
  if (!tags.length) return Buffer.alloc(0);
  function length(n) {
    const out=[];let v=n*2;
    while(v>=128) {out.push((v%128)+128);v=Math.floor(v/128);}
    return Buffer.from([...out,v]);
  }
  const out=[length(tags.length)];
  for (const {name,value} of tags) for (const field of [name,value]) {
    const bytes=Buffer.from(field);out.push(length(bytes.length),bytes);
  }
  return Buffer.concat([...out,Buffer.of(0)]);
}
function deepHash(owner,tagsAvro,data) {
  const parts=[Buffer.from("dataitem"),Buffer.from("1"),Buffer.from("1"),owner,Buffer.alloc(0),Buffer.alloc(0),tagsAvro,data];
  let acc=sum("sha384","list"+parts.length);
  for(const part of parts) acc=sum("sha384",acc,sum("sha384",sum("sha384","blob"+part.length),sum("sha384",part)));
  return acc;
}
function signItem(w,data,tags) {
  const avro=avroTags(tags),hash=deepHash(w.owner,avro,data);
  const signature=sign("sha256",hash,{key:w.key,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32});
  const lengths=Buffer.alloc(18);lengths.writeBigUInt64LE(BigInt(tags.length),2);lengths.writeBigUInt64LE(BigInt(avro.length),10);
  return {body:[Buffer.concat([Buffer.of(1,0),signature,w.owner,lengths,avro]),data],id:sum("sha256",signature).toString("base64url")};
}
module.exports={wallet,generateWallet,avroTags,deepHash,signItem};
