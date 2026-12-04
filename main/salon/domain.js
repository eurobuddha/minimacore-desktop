"use strict";
const { TextDecoder } = require("node:util");
const { slug } = require("../hosting/pure");
const { isValidPublicId } = require("../mailcrypto");
const { looksLikeMinimaAddress } = require("../webwallet")._validators;

const SQUARE = "0x53414C4F4E";
const DUST = "0.0000000001";
const ID = /^0x[0-9a-f]{64}$/i, TOKEN = v => typeof v === "string" && ID.test(v) && !/^0x0+$/i.test(v);
const HANDLE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const plain = x => !!x && typeof x === "object" && !Array.isArray(x);
const text = (s, max) => typeof s === "string" && s.length <= max ? s : "";
const meta = x => { try { return plain(x) ? x : typeof x === "string" ? JSON.parse(x) : null; } catch { return null; } };
const hex = s => "0x" + Buffer.from(s, "utf8").toString("hex").toUpperCase();
const unhex = v => {
  if (typeof v !== "string" || !/^0x(?:[0-9a-f]{2}){1,4096}$/i.test(v)) return "";
  try { return new TextDecoder("utf-8", {fatal:true}).decode(Buffer.from(v.slice(2), "hex")); } catch { return ""; }
};
function remoteUrl(v) {
  if(typeof v==="string" && v.startsWith("relay1:"))return require("./relay").isRef(v)?v:"";
  if (typeof v !== "string" || !v || v.length > 4096 || /[\s\\\x00-\x1f]/.test(v)) return "";
  try {
    const u = new URL(v);
    if (["http:","https:"].includes(u.protocol) && !u.username && !u.password) return v;
    if (["keets:","ipfs:","ar:"].includes(u.protocol) && u.hostname && !u.username && !u.password) return v;
  } catch {}
  return "";
}
function webLink(value) {
  if (typeof value!=="string") return "";
  const text=value.trim();
  if (/^https?:\/\//i.test(text)) return remoteUrl(text);
  // MainActivity.openUrl uses http for bare domains. Other schemes and local addresses stay unavailable.
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?(?::[0-9]+)?(?:[/?#].*)?$/i.test(text)) return "";
  const url=remoteUrl("http://"+text);
  if (!url || /(?:\.local|\.localhost|\.internal|\.home\.arpa)$/.test(new URL(url).hostname)) return "";
  return url;
}
function httpUrl(v) {
  if (!remoteUrl(v)) throw Error("This Salon address is not publicly reachable.");
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith("ipfs://")) return "https://ipfs.io/ipfs/" + v.slice(7);
  if (v.startsWith("ar://")) return "https://arweave.net/" + v.slice(5);
  throw Error("This Salon address needs its own transport.");
}
function state(coin, port) {
  const st = coin?.state;
  const value = Array.isArray(st) ? st.find(x => Number(x.port) === port)?.data : st?.[String(port)];
  return typeof value === "string" ? value : "";
}
function entries(coins) {
  if (!Array.isArray(coins)) throw Error("The Salon square could not be read.");
  const found = new Map();
  for (const c of coins) {
    const tokenid = state(c,0), url = remoteUrl(unhex(state(c,1))), handle = unhex(state(c,2));
    if (!TOKEN(tokenid) || !url || !HANDLE.test(handle) || found.has(tokenid.toLowerCase())) continue;
    found.set(tokenid.toLowerCase(), {tokenid,url,handle});
  }
  return [...found.values()];
}
function identities(rows) {
  if (!Array.isArray(rows)) throw Error("The wallet’s Salon identities could not be read.");
  const out = [];
  for (const r of rows) {
    if (!plain(r) || !(r.tokenid === "0x00" || TOKEN(r.tokenid)) || !(typeof r.token === "string" || plain(r.token)))
      throw Error("The wallet’s Salon identities could not be read.");
    const m = meta(r.token);
    if (!m || String(m.salon) !== "1") continue;
    if (!TOKEN(r.tokenid) || !HANDLE.test(m.handle) || !remoteUrl(m.url)) throw Error("The Salon identity metadata is incomplete.");
    if (r.confirmed == null || !Number.isFinite(Number(r.confirmed))) throw Error("The wallet’s confirmed token balance is unavailable.");
    if (Number(r.confirmed) < 1) continue;
    out.push({tokenid:r.tokenid,handle:m.handle,url:m.url,name:text(m.name,128),bio:text(m.bio,1024)});
  }
  return out;
}
const fields = {name:128,bio:1024,about:8192};
function mediaUrl(v) {
  return remoteUrl(v) || (typeof v==="string" && v.length<=4096 && /^(?:mx1|relay1):[^\s\x00-\x1f]+$/i.test(v) ? v : "");
}
function inlineArtwork(value) {
  if(typeof value!=="string" || value.length>1_000_000)return "";
  const {shop}=require("../../renderer/apps-act");
  const raster=shop.imageIn(value);
  if(raster)return raster;
  try {
    const {data}=require("../../renderer/tokenicons").resolveIcon(value);
    if(!data)return "";
    if(data.startsWith("data:image/jpeg;base64,"))return shop.imageIn(data.slice(23));
    const {SVG_PREFIX,svgSize}=require("./artwork");
    if(!data.startsWith(SVG_PREFIX))return "";
    const encoded=data.slice(SVG_PREFIX.length);
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))return "";
    const bytes=Buffer.from(encoded,"base64");
    return svgSize(bytes)?SVG_PREFIX+bytes.toString("base64"):"";
  } catch {return "";}
}
function editionOrder(left,right) {
  const index=entry=>/^Edition #(\d{1,24})$/i.exec(entry.caption)?.[1];
  const a=index(left),b=index(right);
  if(!a || !b)return a?-1:b?1:0;
  const x=BigInt(a),y=BigInt(b);
  return x<y?-1:x>y?1:0;
}
function projectProfile(source) {
  if (!plain(source)) throw Error("The hosted profile is unavailable.");
  const profile = {v:"1",handle:HANDLE.test(source.handle || "") ? source.handle : "",name:text(source.name,128),bio:text(source.bio,1024),about:text(source.about,8192),
    avatar:mediaUrl(source.avatar),banner:mediaUrl(source.banner),tokenid:TOKEN(source.tokenid) ? source.tokenid : "",webvalidate:remoteUrl(source.webvalidate),
    tipaddr:looksLikeMinimaAddress(source.tipaddr) ? source.tipaddr : "",msgpk:isValidPublicId(source.msgpk) ? source.msgpk : ""};
  if (typeof source.mxaddr === "string" && source.mxaddr.length <= 16384) profile.mxaddr=source.mxaddr;
  profile.updated = String(source.updated || "");
  profile.links=(Array.isArray(source.links)?source.links:[]).slice(0,300).filter(plain).map(x=>({label:text(x.label,256),url:webLink(x.url)})).filter(x=>x.url);
  profile.gallery=(Array.isArray(source.gallery)?source.gallery:[]).slice(0,500).filter(plain).map(x=>({type:x.type,url:mediaUrl(x.url),caption:text(x.caption,1024)})).filter(x=>x.url && ["image","video","audio"].includes(x.type));
  profile.posts=(Array.isArray(source.posts)?source.posts:[]).slice(0,1000).filter(plain).map(x=>{
    const row={ts:Number.isSafeInteger(Number(x.ts)) ? Number(x.ts) : 0,text:text(x.text,8192)};
    if (mediaUrl(x.media) && ["audio","video","image"].includes(x.type)) Object.assign(row,{media:x.media,type:x.type});
    return row;
  });
  profile.nfts=(Array.isArray(source.nfts)?source.nfts:[]).slice(0,300).filter(plain).filter(x=>TOKEN(x.tokenid) && TOKEN(x.coinid)).map(x=>{
    const row={}; for (const k of ["tokenid","coinid","coinproof","script","publickey","sig","name","image"]) row[k]=text(x[k],(k==="sig" || k==="coinproof")?1048576:16384);
    row.image=inlineArtwork(x.image) || row.image;
    if (Array.isArray(x.editions)) row.editions=x.editions.slice(0,120).filter(plain).flatMap(e=>{
      const url=inlineArtwork(e.url) || (typeof e.url==="string" && e.url.length<1024 && mediaUrl(e.url));
      return url?[{url,caption:text(e.caption,256)}]:[];
    });
    return row;
  });
  return profile;
}
function claimFields(input) {
  if (!plain(input) || !String(input.handle || "").trim()) throw Error("Enter a handle for your Salon.");
  const handle=slug(input.handle);
  if (!HANDLE.test(handle)) throw Error("Choose a handle of up to 40 characters.");
  const name=text(input.name,128), bio=text(input.bio,1024);
  if (!name || /[{}\[\]\\;\x00-\x1f]/.test(name+bio)) throw Error("Enter a display name and plain-text bio.");
  return {handle,name,bio};
}
function announceCommand(link) {
  if (!TOKEN(link.tokenid) || !HANDLE.test(link.handle) || !remoteUrl(link.url)) throw Error("The Salon pointer is invalid.");
  return "send address:"+SQUARE+" amount:"+DUST+" state:"+JSON.stringify({0:link.tokenid,1:hex(link.url),2:hex(link.handle)});
}
function createCommand(claim, signer) {
  if (!TOKEN(signer) || !remoteUrl(claim.url) || /[{}\[\]\\;\x00-\x1f]/.test(claim.url)) throw Error("The identity signer or profile URL is unavailable.");
  const v=claimFields(claim);
  const cmd="tokencreate name:"+JSON.stringify({salon:"1",handle:v.handle,name:v.name,url:claim.url,bio:v.bio})+" amount:1 decimals:0 signtoken:"+signer;
  const cv=require("../cmdverb");
  const parsed=cv.read(cmd), names=cv.paramNames(cmd);
  if (parsed.error || parsed.verb!=="tokencreate" || names.join(",")!=="name,amount,decimals,signtoken") throw Error("The identity metadata cannot be used in a node command.");
  return cmd;
}
module.exports={SQUARE,DUST,ID,TOKEN,HANDLE,plain,text,meta,hex,unhex,webLink,remoteUrl,mediaUrl,httpUrl,state,entries,identities,projectProfile,claimFields,announceCommand,createCommand,fields,inlineArtwork,editionOrder};
