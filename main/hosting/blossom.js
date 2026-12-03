"use strict";
// BlossomUploader.java.
const crypto=require("node:crypto"),{checkedUrl}=require("./policy"),{signedEvent}=require("./nostr");
const sha=bytes=>crypto.createHash("sha256").update(bytes).digest();
const suffix={"image/jpeg":".jpg","image/png":".png","image/webp":".webp","image/gif":".gif","image/svg+xml":".svg",
  "video/mp4":".mp4","audio/mpeg":".mp3","application/json":".json","text/html":".html","text/plain":".txt"};
function blossom(profile,request,readSeed,checkHost) {
  const base=profile.blossom.endpoint;
  async function putContent(entries,directory) {
    if(directory || entries.length!==1) throw Error("Blossom uploads individual Salon files.");
    const f=entries[0],hash=sha(f.bytes).toString("hex"),url=base+"/"+hash;
    const event=signedEvent(await readSeed?.(),hash,f.relPath.split("/").pop(),Math.floor(Date.now()/1000));
    const r=await request("PUT",base+"/upload",{headers:{Authorization:"Nostr "+Buffer.from(JSON.stringify(event)).toString("base64"),
      "X-SHA-256":hash,"Content-Type":f.mime},body:f.bytes,maxBytes:16384});
    if(r.status===409) {
      const existing=await request("HEAD",url,{});
      if(existing.status<200 || existing.status>=300) throw Error("Blossom could not confirm the existing blob.");
    } else {
      if(![200,201].includes(r.status)) throw Error("Blossom upload failed (HTTP "+r.status+").");
      let receipt;try{receipt=JSON.parse(r.body);}catch{}
      if(receipt?.sha256 && receipt.sha256.toLowerCase()!==hash) throw Error("Blossom returned a different content hash.");
      if(receipt?.url) {checkedUrl(receipt.url);await checkHost(receipt.url);return receipt.url;}
    }
    return url+(suffix[f.mime]||"");
  }
  return {contentAddressed:true,putContent};
}
module.exports={blossom};
