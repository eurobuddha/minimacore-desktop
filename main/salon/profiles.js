"use strict";
const { createHash }=require("node:crypto");
const { remoteUrl,httpUrl,plain,projectProfile,inlineArtwork,editionOrder }=require("./domain");
const { SVG_PREFIX, svgResponse }=require("./artwork");
const MAX_PROFILE=1_000_000, TTL=90_000, MAX_CACHE=2*1024*1024;
function createProfiles({request,fetchKeets,now=Date.now}) {
  const relay=require("./relay").createReader(request);
  const cache=new Map(), reading=new Map(), media=new Map();
  let weight=0,mediaWeight=0,epoch=0;
  async function get(url,force=false) {
    const generation=epoch, known=cache.get(url);
    if (!force && known && now()-known.at<TTL) {cache.delete(url);cache.set(url,known);return known.profile;}
    if (reading.has(url)) return reading.get(url);
    const read=(async()=>{
      if (!remoteUrl(url)) throw Error("The hosted profile is unavailable.");
      let bytes;
      if (url.startsWith("keets://")) bytes=await fetchKeets(url);
      else if(url.startsWith("relay1:")) bytes=await relay.read(url,"profile");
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
    if (!["image","audio","video"].includes(type))return "";
    const embedded=type==="image" && inlineArtwork(url);
    if (!embedded && !remoteUrl(url))return "";
    if(embedded)url=embedded;
    const key=createHash("sha256").update(type+"\n"+url).digest("hex");
    mediaWeight-=media.get(key)?.weight || 0;
    const cost=embedded?url.length:0;
    media.delete(key);media.set(key,{url,type,weight:cost});mediaWeight+=cost;
    while(media.size>2048 || mediaWeight>2*MAX_CACHE){
      const oldest=media.keys().next().value;mediaWeight-=media.get(oldest).weight;media.delete(oldest);
    }
    return "salonmedia://profile/"+key;
  }
  function display(profile) {
    const p=structuredClone(profile);
    p.avatarSrc=mediaSrc(p.avatar,"image");p.bannerSrc=mediaSrc(p.banner,"image");
    for(const item of p.gallery) item.src=mediaSrc(item.url,item.type);
    for(const post of p.posts) if(post.media) post.src=mediaSrc(post.media,post.type);
    for(const nft of p.nfts) {nft.src=mediaSrc(nft.image,"image");if(nft.editions)nft.editions.sort(editionOrder);for(const e of nft.editions || []) e.src=mediaSrc(e.url,"image");}
    return p;
  }
  async function serve(requested) {
    const url=new URL(requested.url), entry=media.get(url.pathname.slice(1));
    if (requested.method!=="GET" || url.host!=="profile" || !entry) return new Response(null,{status:404});
    try {
      if(entry.type!=="image" && !entry.url.startsWith("keets://") && !entry.url.startsWith("relay1:")) return require("./stream").serve(httpUrl(entry.url),entry.type,requested);
      let bytes,type;
      if(entry.weight)bytes=Buffer.from(entry.url.slice(entry.url.indexOf(",")+1),"base64");
      else if (entry.url.startsWith("keets://")) bytes=await fetchKeets(entry.url);
      else if(entry.url.startsWith("relay1:"))bytes=await relay.read(entry.url,entry.type);
      else {
        const r=await request("GET",httpUrl(entry.url),{maxBytes:8*1024*1024,redirects:3});
        if (r.status!==200) throw Error(); bytes=r.body;
      }
      const b=Buffer.from(bytes);
      type=require("./editor").mime(b,entry.type);
      if(!type && entry.type==="image" && (!entry.weight || entry.url.startsWith(SVG_PREFIX))) {
        const vector=svgResponse(b);
        if(vector)return vector;
      }
      if (!type || !type.startsWith(entry.type+"/")) throw Error();
      if(entry.type!=="image"){
        const range=require("./stream").rangeFor(requested.headers?.get("Range"),b.length);
        if(!range)return new Response(null,{status:416,headers:{"Content-Range":"bytes */"+b.length}});
        const [first,last,status]=range,headers={"Content-Type":type,"Accept-Ranges":"bytes","Content-Length":String(last-first+1),"X-Content-Type-Options":"nosniff"};
        if(status===206)headers["Content-Range"]="bytes "+first+"-"+last+"/"+b.length;
        return new Response(b.subarray(first,last+1),{status,headers});
      }
      return new Response(b,{headers:{"Content-Type":type,"X-Content-Type-Options":"nosniff","Cache-Control":"private, max-age=90"}});
    } catch {return new Response(null,{status:404});}
  }
  function hasLink(url) {
    for(const [key,entry] of cache) if(key===url || entry.profile.links.some(x=>x.url===url)) return true;
    return false;
  }
  return {get,display,mediaSrc,serve,hasLink,clear(){epoch++;relay.clear();reading.clear();cache.clear();media.clear();weight=0;mediaWeight=0;}};
}
module.exports={createProfiles};
