"use strict";
const D=require("./domain");
const HEX_BYTES=/^0x(?:[a-f0-9]{2})+$/i;
const bytes=x=>typeof x==="string" && x.length<=1_048_576 && HEX_BYTES.test(x);
const eq=(a,b)=>typeof a==="string" && typeof b==="string" && a.toLowerCase()===b.toLowerCase();
const first=x=>Array.isArray(x)?(x.length===1?x[0]:null):x;
function simpleScript(script,key) {
  if(typeof script!=="string" || script.length>256 || !D.TOKEN(key))return false;
  const m=/^RETURN +SIGNEDBY *\( *(0x[0-9a-f]+) *\)$/i.exec(script.trim());
  return m && eq(m[1],key);
}
function matches(coin,tokenid) {
  return coin && eq(coin.tokenid,tokenid) && D.TOKEN(coin.coinid) && D.TOKEN(coin.address) && coin.spent===false &&
    typeof coin.amount==="string" && coin.amount.length<=100 && /^[0-9]+(?:\.[0-9]+)?$/.test(coin.amount) && /[1-9]/.test(coin.amount);
}
function checked(item,identity) {
  if(!D.TOKEN(identity) || !item || !D.TOKEN(item.tokenid) || !D.TOKEN(item.coinid) || !D.TOKEN(item.publickey) ||
    !bytes(item.coinproof) || !bytes(item.sig) || !simpleScript(item.script,item.publickey))throw Error("The holding proof is incomplete.");
}
async function verify(cmd,item,identity) {
  checked(item,identity);
  const checkedCoin=await cmd("coincheck data:"+item.coinproof), c=checkedCoin?.coin;
  if(!matches(c,item.tokenid) || !eq(c.coinid,item.coinid)) return {verified:false,reason:"Coin is no longer held."};
  if(checkedCoin.valid!==true)return {verified:false,reason:"The coin proof is out of date."};
  const script=await cmd('runscript script:"RETURN SIGNEDBY('+item.publickey+')"');
  if(script?.parseok!==true || !eq(script.clean?.address,c.address) || !simpleScript(script.clean?.script,item.publickey))return {verified:false,reason:"The script does not match the coin."};
  const signature=await cmd("verify data:"+D.hex(identity)+" publickey:"+item.publickey+" signature:"+item.sig);
  return signature==="Signature valid"?{verified:true,reason:"Verified holding"}:{verified:false,reason:"The signature does not match this Salon."};
}
async function generate(cmd,tokenid,identity) {
  if(!D.TOKEN(tokenid) || !D.TOKEN(identity))throw Error("Invalid token ID.");
  const coins=await cmd("coins relevant:true sendable:true tokenid:"+tokenid), c=coins?.find(x=>matches(x,tokenid));
  if(!c)throw Error("You do not hold a spendable coin of this asset.");
  const proof=await cmd("coinexport coinid:"+c.coinid);
  if(!bytes(proof?.data))throw Error("The node could not export the coin proof.");
  const s=first(await cmd("scripts address:"+c.address));
  if(!s || s.simple!==true || !eq(s.address,c.address) || !simpleScript(s.script,s.publickey))throw Error("A simple wallet address is required for this proof.");
  const sig=await cmd("sign publickey:"+s.publickey+" data:"+D.hex(identity));
  if(!bytes(sig))throw Error("The node could not sign the holding proof.");
  return {tokenid,coinid:c.coinid,coinproof:proof.data,script:s.script,publickey:s.publickey,sig};
}
function metadata(value){const env=D.meta(value);return D.meta(env?.name)||env||{};}
function assets(balance) {
  if(!Array.isArray(balance))throw Error("The wallet balance is unavailable.");
  return balance.filter(x=>D.TOKEN(x.tokenid)&&Number(x.confirmed)>0).map(x=>{
    const m=metadata(x.token);return {tokenid:x.tokenid,name:D.text(m.name,128)||x.tokenid,image:D.remoteUrl(m.url||m.icon||m.image) || D.inlineArtwork(m.url||m.icon||m.image)};
  });
}
function editions(token,coins) {
  const m=metadata(token?.name), result=[],seen=new Set();
  if(!Array.isArray(coins))return result;
  const hasBase=D.remoteUrl(m.base) && (!m.ext || /^\.[a-z0-9]{1,8}$/i.test(m.ext));
  for(const c of coins){
    if(!matches(c,token?.tokenid))continue;
    const idx=D.state(c,0).replace(/^"(.*)"$/,"$1"),raw=D.state(c,1).replace(/^"(.*)"$/,"$1");
    const numbered=/^\d{1,24}$/.test(idx);
    const embed=raw.startsWith("[") && raw.endsWith("]")?D.inlineArtwork(raw.slice(1,-1)):"";
    const hosted=hasBase && numbered?m.base+idx+(m.ext||".png"):"";
    const url=embed || (hosted.length<1024 && D.remoteUrl(hosted));
    if(!url || seen.has(url))continue;
    seen.add(url);result.push({url,caption:numbered?"Edition #"+idx:"Edition"});
  }
  return result.sort(D.editionOrder).slice(0,120);
}
module.exports={verify,generate,checked,matches,assets,editions};
