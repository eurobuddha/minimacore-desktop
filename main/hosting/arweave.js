"use strict";
// ArweaveUploader.java and MainActivity.confirmArweaveSpend.
const {wallet,signItem}=require("./ans104");
const FREE=100*1024;
async function estimate(total,request) {
  async function get(route) {
    const r=await request("GET","https://payment.ardrive.io/v1/"+route,{maxBytes:8192});
    if (r.status!==200) throw Error();
    return JSON.parse(r.body);
  }
  try {
    const {winc}=await get("price/bytes/"+total);
    if (!/^\d{1,30}$/.test(winc)) return "";
    const rate=await get("rates");
    const usd=Number(winc)*Number(rate.fiat?.usd)/Number(rate.winc);
    return Number.isFinite(usd)&&usd>0 ? "$"+usd.toFixed(2)+" ("+winc+" credits)" : winc+" credits";
  } catch {return "";}
}
function arweave(profile,request,confirmSpend) {
  const cfg=profile.arweave,w=wallet(cfg.jwk),url=cfg.gateway+"/";
  async function upload(bytes,mime) {
    const item=signItem(w,bytes,[{name:"Content-Type",value:mime},{name:"App-Name",value:"Atelier"}]);
    const r=await request("POST",cfg.endpoint+"/v1/tx",{headers:{"Content-Type":"application/octet-stream"},body:item.body,maxBytes:16384});
    if(r.status===402) throw Error("Insufficient Turbo balance for "+bytes.length+" bytes. Fund "+w.address+" at https://turbo.ar.io.");
    if(r.status<200 || r.status>=300) throw Error("Turbo upload failed (HTTP "+r.status+").");
    let receipt;try{receipt=JSON.parse(r.body);}catch{}
    if (receipt?.id && receipt.id!==item.id) throw Error("Turbo returned a different signed data item ID.");
    return item.id;
  }
  async function putContent(entries,directory) {
    const total=entries.reduce((n,f)=>n+f.bytes.length,0);
    const firstName=entries[0].relPath.split("/").pop();
    const manifest=paths=>Buffer.from(JSON.stringify({manifest:"arweave/paths",version:"0.1.0",index:{path:firstName},paths}));
    // Thousands of very small plates can create a chargeable manifest even when the plates are free.
    const predicted=directory ? Object.fromEntries(entries.map(f=>[f.relPath.split("/").pop(),{id:"x".repeat(43)}])) : null;
    const manifestSize=predicted ? manifest(predicted).length : 0;
    const estimateBytes=manifestSize>FREE ? total+manifestSize : total;
    if(estimateBytes>FREE && !await confirmSpend?.({total:estimateBytes,count:entries.length+(manifestSize>FREE?1:0),estimate:await estimate(estimateBytes,request),address:w.address}))
      throw Error("Arweave upload cancelled.");
    const paths={}; let completed=0;
    try {
      for(const file of entries) {
        const id=await upload(file.bytes,file.mime);completed++;
        if(!directory) return url+id;
        paths[file.relPath.split("/").pop()]={id};
      }
      return url+await upload(manifest(paths),"application/x.arweave-manifest+json")+"/";
    } catch(e) {
      if (!completed) throw e;
      throw Error("Turbo confirmed "+completed+" plate uploads before this failure. "+e.message);
    }
  }
  return {contentAddressed:true,putContent};
}
module.exports={arweave};
