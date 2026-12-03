"use strict";
// Salon Secp256k1.java / BIP-340. Secret point multiplications use OpenSSL's secp256k1.
const {createECDH,createHash}=require("node:crypto");
const P=0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const number=b=>BigInt("0x"+b.toString("hex"));
const bytes=n=>Buffer.from(n.toString(16).padStart(64,"0"),"hex");
const mod=n=>(n%P+P)%P;
function pow(base,exponent) {
  let value=1n;
  while(exponent) {
    if(exponent&1n) value=value*base%P;
    base=base*base%P;exponent>>=1n;
  }
  return value;
}
function generated(scalar) {
  if(!scalar || scalar>=N) throw Error("Invalid Schnorr scalar.");
  const ec=createECDH("secp256k1");ec.setPrivateKey(bytes(scalar));
  const key=ec.getPublicKey(null,"uncompressed");return [number(key.subarray(1,33)),number(key.subarray(33))];
}
function tagged(tag,...parts) {
  const name=createHash("sha256").update("BIP0340/"+tag).digest();
  const h=createHash("sha256").update(name).update(name);for(const part of parts)h.update(part);return h.digest();
}
// Only public data enters the affine verification. A point at infinity is represented by null.
function add(a,b) {
  if(!a || !b) return a||b;
  const [x,y]=a,[u,v]=b;
  if(x===u && mod(y+v)===0n) return null;
  const slope=x===u ? 3n*x*x*pow(mod(2n*y),P-2n) : (v-y)*pow(mod(u-x),P-2n);
  const q=mod(slope*slope-x-u);
  return [q,mod(slope*(x-q)-y)];
}
function multiply(point,k) {
  let result=null;
  while(k) {
    if(k&1n) result=add(result,point);
    point=add(point,point);k>>=1n;
  }
  return result;
}
function verify(msg,pub,sig) {
  if(pub?.length!==32 || sig?.length!==64) return false;
  const x=number(pub),r=number(sig.subarray(0,32)),s=number(sig.subarray(32));
  if(x>=P || r>=P || s>=N) return false;
  const cube=mod(x*x*x+7n),root=pow(cube,(P+1n)/4n);
  if(mod(root*root)!==cube) return false;
  const e=number(tagged("challenge",bytes(r),pub,msg))%N;
  const R=add(s?generated(s):null,multiply([x,root&1n?P-root:root],(N-e)%N));
  return !!R && !(R[1]&1n) && R[0]===r;
}
function pubkey(secret) {return bytes(generated(number(secret))[0]);}
function sign(msg,secret,aux) {
  if(secret?.length!==32 || aux?.length!==32) throw Error("Invalid Schnorr inputs.");
  const scalar=number(secret),[x,y]=generated(scalar),pub=bytes(x),d=y&1n?N-scalar:scalar;
  const mask=tagged("aux",aux),t=bytes(d).map((v,i)=>v^mask[i]);
  const k0=number(tagged("nonce",t,pub,msg))%N,[rx,ry]=generated(k0),r=bytes(rx);
  const e=number(tagged("challenge",r,pub,msg))%N;
  const sig=Buffer.concat([r,bytes(((ry&1n?N-k0:k0)+e*d)%N)]);
  if(!verify(msg,pub,sig)) throw Error("Schnorr signature verification failed.");
  return sig;
}
module.exports={N,bytes,number,sign,verify,pubkey};
