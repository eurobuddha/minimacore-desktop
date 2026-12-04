"use strict";
const {randomUUID,createHash}=require("node:crypto"),{open}=require("node:fs/promises");
const D=require("./domain"),proof=require("./holdings");
const {isValidPublicId}=require("../mailcrypto"),{addr}=require("./money");
const MB=1024*1024,limits={avatar:8*MB,banner:8*MB,image:8*MB,video:60*MB,audio:25*MB};
function draftChanges(input) {
  if(!D.plain(input))throw Error("Invalid profile edit.");
  const checked={};
  for(const [key,limit] of Object.entries(D.fields)){
    if(typeof input[key]!=="string" || input[key].length>limit || (key==="name" && !input[key].trim()))throw Error("Check the profile text and its length.");
    checked[key]=input[key];
  }
  for(const key of ["avatar","banner","webvalidate"]) {
    if(input[key] && !(key==="webvalidate"?D.remoteUrl(input[key]):D.mediaUrl(input[key])))throw Error("Check the profile URL.");checked[key]=input[key]||"";
  }
  for(const [key,cap] of [["links",300],["gallery",500],["posts",1000]]) {
    const items=input[key];
    if(!Array.isArray(items) || items.length>cap)throw Error("This section has too many entries.");
    for(const x of items){
      if(!D.plain(x))throw Error("Invalid profile entry.");
      if(key==="links" && (typeof x.label!=="string" || x.label.length>256 || !D.webLink(x.url)))throw Error("Check the link and label.");
      if(key==="gallery" && (!(["image","audio","video"].includes(x.type)) || !D.mediaUrl(x.url) || typeof x.caption!=="string" || x.caption.length>1024))throw Error("Check the gallery entry.");
      if(key==="posts" && (!(Number.isSafeInteger(x.ts)&&x.ts>0&&x.ts<100000000000) || typeof x.text!=="string" || x.text.length>8192 || (!x.text && !x.media) || (x.media && (!D.mediaUrl(x.media) || !["image","video","audio"].includes(x.type)))))throw Error("Check the post and attachment.");
    }
    checked[key]=D.projectProfile({[key]:items})[key];
  }
  return checked;
}
function mime(bytes,kind) {
  const b=Buffer.from(bytes),s=(a,z)=>b.toString("ascii",a,z);
  if(b[0]===255 && b[1]===216 && b[2]===255)return "image/jpeg";
  if(b.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")))return "image/png";
  if(/^GIF8[79]a/.test(s(0,6)))return "image/gif";
  if(s(0,4)==="RIFF"&&s(8,12)==="WEBP")return "image/webp";
  if(s(0,4)==="RIFF"&&s(8,12)==="WAVE")return "audio/wav";
  if(s(0,4)==="OggS")return "audio/ogg";
  if(s(0,3)==="ID3" || (b[0]===255 && (b[1]&224)===224))return "audio/mpeg";
  if(s(4,8)==="ftyp")return kind==="audio"?"audio/mp4":"video/mp4";
  if(b.subarray(0,4).toString("hex")==="1a45dfa3")return "video/webm";
  return "";
}
function createEditor(core,{pickFile,resizeJpeg,confirm}) {
  const {withWrite,persist,cmd,same,hosting,store,summary,profiles,linkFor}=core;
  const cache=new Map();
  async function owner(w,a,rev) {
    if(!a.identity || (rev!==undefined && a.revision!==rev))throw Error("The profile changed. Reopen the editor.");
    const all=D.identities(await cmd("balance"));
    if(!all.some(x=>x.tokenid.toLowerCase()===a.identity.tokenid.toLowerCase()))throw Error("The identity token is no longer in this wallet.");
    await same(w);
  }
  const save=(w,rev,changes)=>withWrite(async(key,a)=>{
    const clean=draftChanges(changes);await owner(key,a,rev);const p={...a.profile,...clean};
    if(Buffer.byteLength(JSON.stringify(p))>1_000_000)throw Error("The profile exceeds one megabyte.");
    if(changes.hostId!==undefined && changes.hostId!==a.hostId) {
      if(!hosting.list("salon").some(host=>host.id===changes.hostId))throw Error("Choose a saved hosting destination.");
      a.hostId=changes.hostId;
    }
    a.profile=p;await persist(key,a);return summary(key,a);
  },w);
  const assetList=async w=>{await same(w);const rows=proof.assets(await cmd("balance"));await same(w);return rows;};
  const prove=(w,rev,token)=>withWrite(async(key,a)=>{
    if(!D.TOKEN(token))throw Error("Invalid token ID.");await owner(key,a,rev);
    const asset=(await assetList(key)).find(x=>x.tokenid.toLowerCase()===token.toLowerCase());if(!asset)throw Error("The asset is no longer in this wallet.");
    const checkedRun=async c=>{await same(key);return cmd(c);};
    const item=await proof.generate(checkedRun,token,a.identity.tokenid);
    Object.assign(item,asset);const tok=await checkedRun("tokens tokenid:"+token);
    item.editions=proof.editions(tok,await checkedRun("coins relevant:true tokenid:"+token));
    const list=(a.profile.nfts || []).slice();
    const index=list.findIndex(n=>n.tokenid.toLowerCase()===token.toLowerCase());
    if(index<0)list.push(item);else list[index]=item;
    if(list.length>300 || Buffer.byteLength(JSON.stringify({...a.profile,nfts:list}))>1_000_000)throw Error("This holding proof exceeds the profile size limit.");
    a.profile.nfts=list;await persist(key,a);return summary(key,a);
  },w);
  const unprove=(w,rev,token)=>withWrite(async(key,a)=>{await owner(key,a,rev);a.profile.nfts=(a.profile.nfts||[]).filter(x=>x.tokenid!==token);await persist(key,a);return summary(key,a);},w);
  async function holding(w,tid,index,force,published=false,expectedCoin) {
    if(!D.TOKEN(tid) || !Number.isInteger(index) || index<0 || index>=300)throw Error("Invalid holding.");
    await same(w);
    const a=store.load(w), own=!published && a.identity?.tokenid?.toLowerCase()===tid.toLowerCase();
    const p=own?a.profile:await profiles.get(linkFor(a,tid).url),item=p.nfts?.[index];
    proof.checked(item,tid);
    if(expectedCoin!==undefined && item.coinid.toLowerCase()!==String(expectedCoin).toLowerCase())throw Error("The profile changed. Reopen The Salon.");
    const id=createHash("sha256").update(JSON.stringify([w,tid,own,item])).digest("hex");
    let result=force?null:cache.get(id);
    if(!result) {
      const checkedRun=async command=>{await same(w);return cmd(command);};
      let artwork,verdict;
      const recover=coin=>{artwork=proof.artworkFromCoin(item,coin);};
      const held=own && (await checkedRun("coins relevant:true sendable:true tokenid:"+item.tokenid)).filter(c=>proof.matches(c,item.tokenid));
      if(held?.length) {
        verdict={verified:true,reason:"Verified in this wallet"};
        const exact=held.find(c=>c.coinid.toLowerCase()===item.coinid.toLowerCase());
        if(exact)recover(exact);
        else if(!item.image || !item.editions?.length) {
          // Ownership is current even if the historical edition can no longer be decoded.
          const checked=await checkedRun("coincheck data:"+item.coinproof).catch(()=>null);
          if(checked?.coin)recover(checked.coin);
        }
      } else verdict=await proof.verify(checkedRun,item,tid,recover);
      result={verdict,artwork};
      await same(w);
      if(cache.size>=32)cache.delete(cache.keys().next().value);
      cache.set(id,result);
    }
    await same(w);
    const {verdict,artwork}=result;
    if(!artwork || (!artwork.image && !artwork.editions.length))return verdict;
    return {...verdict,artwork:{
      src:profiles.mediaSrc(artwork.image,"image"),
      editions:artwork.editions.map(e=>({caption:e.caption,src:profiles.mediaSrc(e.url,"image")}))
    }};
  }
  async function heldEditions(w,tid,index,expectedCoin) {
    await same(w);
    const account=store.load(w);
    if(!D.TOKEN(tid) || tid!==account.identity?.tokenid || !Number.isInteger(index) || index<0 || index>=300)return [];
    const item=account.profile.nfts?.[index];
    if(expectedCoin!==undefined && item?.coinid?.toLowerCase()!==String(expectedCoin).toLowerCase())return [];
    const token=item?.tokenid;
    if(!D.TOKEN(token))return [];
    const definition=await cmd("tokens tokenid:"+token);
    await same(w);
    const coins=await cmd("coins relevant:true tokenid:"+token);
    await same(w);
    return proof.editions(definition,coins).map(e=>({caption:e.caption,src:profiles.mediaSrc(e.url,"image")}));
  }
  const uploadFile=(w,rev,kind,hostId,select,chatIdentity,peer)=>withWrite(async(key,a)=>{
    const chat=chatIdentity!==undefined;
    if(chat && (!D.TOKEN(w) || !D.TOKEN(chatIdentity) || a.identity?.tokenid!==chatIdentity))throw Error("The node wallet changed. Reopen The Salon.");
    if(!Object.hasOwn(limits,kind))throw Error("Invalid media type.");await owner(key,a,rev);
    const destinations=hosting.list("salon");
    const host=chat?destinations.find(p=>p.def):destinations.find(p=>p.id===(hostId||a.hostId));
    if(chat && (!host || host.type==="keets"))throw Error("Choose a private-photo host or connect Maxima. Public device hosting is not used for private photos.");
    if(!host)throw Error("Choose a hosting destination first.");
    if(chat && (!isValidPublicId(peer) || !addr(a.contacts?.[peer]?.address)))throw Error("The Salon contact address is unavailable.");
    const file=await select(kind);if(!file)return null;await same(key);
    const limit=Math.min(limits[kind],host.type==="keets"?24*MB:Infinity),fd=await open(file,"r");
    let b;
    try{const stat=await fd.stat();if(!stat.isFile() || stat.size<1 || stat.size>limit)throw Error("This media file exceeds the size limit.");
      b=Buffer.alloc(stat.size);let n=0;while(n<b.length){const {bytesRead}=await fd.read(b,n,b.length-n,n);if(!bytesRead)throw Error("The media file changed.");n+=bytesRead;}
      if((await fd.stat()).size!==stat.size)throw Error("The media file changed.");
    }finally{await fd.close();}
    const family=["avatar","banner","image"].includes(kind)?"image":kind;
    let type=mime(b,kind);if(!type.startsWith(family+"/"))throw Error("This file does not match the selected media type.");
    if(family==="image"){b=resizeJpeg(b,kind==="avatar"?640:1400);if(!b?.length || b.length>limits.image)throw Error("The resized image exceeds its size limit.");type="image/jpeg";}
    const ext=({"audio/mpeg":"mp3","audio/mp4":"m4a","image/jpeg":"jpg"})[type] || type.split("/")[1];
    const name=kind+"-"+Date.now().toString(36)+"-"+randomUUID().slice(0,8)+"."+ext;await same(key);
    if(chat){
      if(!await confirm("Upload this chat photo to your hosting destination?","Anyone with the photo URL can download the image from {host}. Only the message carrying the link is encrypted.",{host:host.label||host.type}))return null;
      await same(key);
      await owner(key,a,rev);
      const current=hosting.list("salon").find(p=>p.def);
      if(current?.id!==host.id || current.revision!==host.revision || current.type==="keets")throw Error("The hosting destination changed. Review it again.");
    }
    const url=await hosting.putFile("salon",host.id,{relPath:a.profile.handle+"/media/"+name,bytes:b,mime:type},chat?async p=>{
      await same(key);
      if(p.id!==host.id || p.type!==host.type || !hosting.list("salon").some(row=>row.def && row.id===p.id && row.revision===p.revision))throw Error("The hosting destination changed. Review it again.");
    }:undefined);
    await same(key);if(!D.remoteUrl(url))throw Error("The host returned an invalid media URL.");return {url,type:family,...(profiles?.mediaSrc?{src:profiles.mediaSrc(url,family)}:{})};
  },w);
  async function previewImage(w,rev,url) {
    await same(w);const account=store.load(w);if(!account.identity || account.revision!==rev)return "";
    return D.mediaUrl(url)?profiles.mediaSrc(url,"image"):"";
  }
  return {save,assetList,prove,unprove,holding,heldEditions,previewImage,
    uploadChatPhoto:(w,identity,peer)=>uploadFile(w,undefined,"image",null,pickFile,identity||null,peer),
    upload:(w,rev,kind,hostId)=>uploadFile(w,rev,kind,hostId,pickFile),
    uploadDropped:(w,rev,kind,hostId,file)=>uploadFile(w,rev,kind,hostId,()=>file)
  };
}
module.exports={createEditor,draftChanges,mime,limits};
