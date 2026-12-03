"use strict";
const http=require("node:http"),https=require("node:https"),{Readable}=require("node:stream");
const {vetHost,connectPin,READ_TIMEOUT_MS}=require("../netfetch");
const {mime,limits}=require("./editor");
async function openHttp(value,signal) {
  let url=new URL(value);
  for(let i=0;i<=3;i++) {
    if(!["https:","http:"].includes(url.protocol) || url.username || url.password || url.hash)throw Error("Invalid media URL.");
    const pin=await vetHost(url.hostname);if(!pin || signal?.aborted)throw Error("Media unavailable.");
    const res=await new Promise((resolve,reject)=>{
      const lib=url.protocol==="https:"?https:http;
      const req=lib.get(url,{lookup:connectPin(pin),agent:false,signal,headers:{Accept:"audio/*, video/*","User-Agent":"Pandamonium-Desktop"}},resolve);
      req.setTimeout(READ_TIMEOUT_MS,()=>req.destroy(Error("Media request timed out.")));req.on("error",reject);
    });
    if(res.statusCode===200)return res;
    const next=res.headers.location;res.destroy();
    if(!next || res.statusCode<300 || res.statusCode>=400)break;
    url=new URL(next,url);
  }
  throw Error("Media unavailable.");
}
function rangeFor(header,length) {
  if(!header || length==null)return [0,length==null?Infinity:length-1,200];
  const match=/^bytes=(\d*)-(\d*)$/.exec(header);
  if(!match || (!match[1] && !match[2]))return null;
  const start=match[1]?Number(match[1]):Math.max(0,length-Number(match[2])),end=match[1] && match[2]?Math.min(length-1,Number(match[2])):length-1;
  return Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&start<=end&&start<length?[start,end,206]:null;
}
let live=0;
async function serve(value,kind,req,open=openHttp) {
  if(!["audio","video"].includes(kind) || live>=4)return new Response(null,{status:429});
  live++;const ac=new AbortController(),stop=()=>ac.abort();req.signal?.addEventListener("abort",stop,{once:true});
  const timer=setTimeout(stop,120000);timer.unref?.();let source,released=false;
  function release(){if(released)return;released=true;live--;clearTimeout(timer);req.signal?.removeEventListener("abort",stop);source?.destroy();}
  try{
    source=await open(value,ac.signal);ac.signal.addEventListener("abort",release,{once:true});
    const h=source.headers["content-length"],length=h===undefined?null:Number(h);
    if(length!==null && (!Number.isSafeInteger(length)||length<1||length>limits[kind]))throw Error();
    const range=rangeFor(req.headers?.get("Range"),length);
    if(!range){release();return new Response(null,{status:416,headers:{"Content-Range":"bytes */"+length}});}
    const [first,last,status]=range,iter=source[Symbol.asyncIterator](),prefix=[];
    let n=0;
    while(n<16){
      const next=await iter.next();if(next.done)break;
      const b=Buffer.from(next.value);n+=b.length;prefix.push(b);if(n>limits[kind])throw Error();
    }
    const beginning=Buffer.concat(prefix),type=mime(beginning,kind);
    if(!type.startsWith(kind+"/"))throw Error();
    async function* body(){
      let offset=0,chunk=beginning;
      try{for(;;){
        const nextOffset=offset+chunk.length;
        if(nextOffset>limits[kind] || (length!==null && nextOffset>length))throw Error("Media exceeds its declared length.");
        if(nextOffset>first && offset<=last)yield chunk.subarray(Math.max(0,first-offset),Math.min(chunk.length,last-offset+1));
        offset=nextOffset;if(offset>last)break;const next=await iter.next();if(next.done){if(length!==null && offset<length)throw Error("Media was truncated.");break;}chunk=Buffer.from(next.value);
      }}finally{release();}
    }
    const headers={"Content-Type":type,"X-Content-Type-Options":"nosniff","Cache-Control":"private, max-age=90"};
    if(length!==null){headers["Accept-Ranges"]="bytes";headers["Content-Length"]=String(last-first+1);}
    if(status===206)headers["Content-Range"]="bytes "+first+"-"+last+"/"+length;
    return new Response(Readable.toWeb(Readable.from(body())),{status,headers});
  }catch{release();return new Response(null,{status:404});}
}
module.exports={serve,rangeFor};
