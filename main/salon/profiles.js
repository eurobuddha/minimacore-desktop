"use strict";
const { createHash }=require("node:crypto");
const { remoteUrl,httpUrl,plain,projectProfile }=require("./domain");
const MAX_PROFILE=1_000_000, TTL=90_000, MAX_CACHE=2*1024*1024;
function createProfiles({request,fetchKeets,now=Date.now}) {
  const cache=new Map(), reading=new Map(), media=new Map();
  let weight=0,epoch=0;
  async function get(url,force=false) {
    const generation=epoch, known=cache.get(url);
    if (!force && known && now()-known.at<TTL) {cache.delete(url);cache.set(url,known);return known.profile;}
    if (reading.has(url)) return reading.get(url);
    const read=(async()=>{
      if (!remoteUrl(url)) throw Error("The hosted profile is unavailable.");
      let bytes;
      if (url.startsWith("keets://")) bytes=await fetchKeets(url);
      else {const r=await request("GET",httpUrl(url),{redirects:3,maxBytes:MAX_PROFILE,headers:{Accept:"application/json"}});if(r.status!==200) throw Error("The hosted profile is unavailable.");bytes=r.body;}
      if (!(bytes instanceof Uint8Array) || bytes.length>MAX_PROFILE) throw Error("The hosted profile exceeds the size limit.");
      const obj=JSON.parse(Buffer.from(bytes).toString("utf8"));
      if (!plain(obj)) throw Error("The hosted profile is unavailable.");
      const profile=projectProfile(obj);
      if(generation!==epoch)throw Error("The node wallet changed.");
      if (known && cache.delete(url)) weight-=known.size;
      if (bytes.length<=512*1024) {
        while(cache.size && (cache.size>=32 || weight+bytes.length>MAX_CACHE)) {
          const [key,entry]=cache.entries().next().value;weight-=entry.size;cache.delete(key);
        }
        cache.set(url,{at:now(),size:bytes.length,profile});weight+=bytes.length;
      }
      return profile;
    })();
    reading.set(url,read);
    try {return await read;} finally {if(reading.get(url)===read)reading.delete(url);}
  }
  function mediaSrc(url,type) {
    if (!remoteUrl(url) || !["image","audio","video"].includes(type)) return "";
    const key=createHash("sha256").update(type+"\n"+url).digest("hex");
    media.delete(key);media.set(key,{url,type});
    if (media.size>2048) media.delete(media.keys().next().value);
    return "salonmedia://profile/"+key;
  }
  function display(profile) {
    const p=structuredClone(profile);
    p.avatarSrc=mediaSrc(p.avatar,"image");p.bannerSrc=mediaSrc(p.banner,"image");
    for(const item of p.gallery) item.src=mediaSrc(item.url,item.type);
    for(const post of p.posts) if(post.media) post.src=mediaSrc(post.media,post.type);
    for(const nft of p.nfts) {nft.src=mediaSrc(nft.image,"image");for(const e of nft.editions || []) e.src=mediaSrc(e.url,"image");}
    return p;
  }
  async function serve(requested) {
    const url=new URL(requested.url), entry=media.get(url.pathname.slice(1));
    if (requested.method!=="GET" || url.host!=="profile" || !entry) return new Response(null,{status:404});
    try {
      let bytes,type;
      if (entry.url.startsWith("keets://")) bytes=await fetchKeets(entry.url);
      else {
        const r=await request("GET",httpUrl(entry.url),{maxBytes:8*1024*1024,redirects:3});
        if (r.status!==200) throw Error(); bytes=r.body;
      }
      const b=Buffer.from(bytes);
      if (b.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"))) type="image/png";
      else if (b[0]===255 && b[1]===216 && b[2]===255) type="image/jpeg";
      else if (/^GIF8[79]a/.test(b.toString("ascii",0,6))) type="image/gif";
      else if (b.toString("ascii",0,4)==="RIFF" && b.toString("ascii",8,12)==="WEBP") type="image/webp";
      else if (b.toString("ascii",4,8)==="ftyp") type=entry.type==="audio"?"audio/mp4":"video/mp4";
      else if (b.toString("ascii",0,4)==="OggS") type="audio/ogg";
      else if (b.toString("ascii",0,3)==="ID3" || (b[0]===255 && (b[1]&224)===224)) type="audio/mpeg";
      else if (b.subarray(0,4).equals(Buffer.from("1a45dfa3","hex"))) type="video/webm";
      if (!type || !type.startsWith(entry.type+"/")) throw Error();
      return new Response(b,{headers:{"Content-Type":type,"X-Content-Type-Options":"nosniff","Cache-Control":"private, max-age=90"}});
    } catch {return new Response(null,{status:404});}
  }
  function hasLink(url) {
    for(const [key,entry] of cache) if(key===url || entry.profile.links.some(x=>x.url===url)) return true;
    return false;
  }
  return {get,display,serve,hasLink,clear(){epoch++;reading.clear();cache.clear();media.clear();weight=0;}};
}
module.exports={createProfiles};
