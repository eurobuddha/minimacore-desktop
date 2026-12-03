"use strict";
// KeetsHostUploader.java, KeetsRef.java and KeetsLink.java.
const {createHash}=require("node:crypto");
const {mediaClientLocal}=require("../chatfiles");
const MAX=24*1024*1024, JSON_LIMIT=1024*1024, IMAGE=8*1024*1024;
const ext={"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif","video/mp4":"mp4","audio/mpeg":"mp3"};
const hash=b=>createHash("sha256").update(b).digest("hex");
function parse(ref) {
  if(typeof ref!=="string" || ref.length>512) throw Error("Invalid Salon Keets link.");
  const prefix="^keets://([0-9a-f]{64})/salon/([a-z0-9-]{1,40})/";
  if(new RegExp(prefix+"profile\\.json$").test(ref)) return {profile:true,size:JSON_LIMIT};
  const m=new RegExp(prefix+"media/([1-9][0-9]{0,7})-([0-9a-f]{64})\\.(jpg|png|webp|gif|mp4|mp3)\\?hash=([0-9a-f]{64})$").exec(ref);
  if(!m || m[4]!==m[6]) throw Error("Invalid Salon Keets link.");
  const size=Number(m[3]);if(size>MAX || (!["mp4","mp3"].includes(m[5]) && size>IMAGE)) throw Error("The hosted media exceeds its size limit.");
  return {profile:false,size,hash:m[4]};
}
function usage(bytes) {
  if(bytes.length>JSON_LIMIT) throw Error("Profile text exceeds 1 MB.");
  let profile;try {profile=JSON.parse(bytes.toString("utf8"));} catch {throw Error("Invalid Salon profile.");}
  if(!profile || typeof profile!=="object" || Array.isArray(profile)) throw Error("Invalid Salon profile.");
  const refs=new Set();
  function collect(value,depth) {
    if(depth>32) throw Error("Profile is too deeply nested.");
    if(value && typeof value==="object") for(const v of Object.values(value)) collect(v,depth+1);
    else if(typeof value==="string" && value.startsWith("keets:")) refs.add(value);
  }
  collect(profile,0);let total=bytes.length;
  for(const ref of refs) {const item=parse(ref);if(!item.profile)total+=item.size;}
  if(total>MAX) throw Error("Your hosted profile can use up to 24 MB, including its media.");
  return total;
}
async function connectSalon(nodeCmd,local=mediaClientLocal) {
  const info=await nodeCmd("keets action:info");
  const drive=String(info?.salondrive||"").replace(/^0x/,"");
  if(info?.boundedMedia!==true || !/^[0-9a-f]{64}$/.test(drive)) throw Error("Update your Keets node to use Salon hosting.");
  const media=local(Number(info.apiport),(await nodeCmd("status")).data);
  const check=await media.salonInfo();
  if(check?.boundedMedia!==true || String(check.salondrive).replace(/^0x/,"")!==drive) throw Error("The Keets node changed. Try again.");
  return {drive,media};
}
function keets(ready,check=()=>{}) {
  async function fetch(ref) {
    const item=parse(ref),{media}=await ready();
    check();
    const data=await media.salonFetch(ref,item.size);
    if(!data.length || data.length>item.size || (!item.profile && (data.length!==item.size || hash(data)!==item.hash)))
      throw Error("The hosted file failed its integrity check.");
    return data;
  }
  async function putFile(entry) {
    const {relPath,bytes,mime}=entry,m=/^([a-z0-9-]{1,40})\/(profile\.json|media\/[A-Za-z0-9._-]+)$/.exec(relPath);
    if(!m) throw Error("Device hosting accepts only public Salon profiles and media.");
    const profile=m[2]==="profile.json",sum=hash(bytes);
    if(profile) usage(bytes);
    if(!profile && !Object.hasOwn(ext,mime)) throw Error("Choose a photo, MP4 video or MP3 audio file.");
    const path="/salon/"+m[1]+"/"+(profile?"profile.json":"media/"+bytes.length+"-"+sum+"."+ext[mime]);
    const {drive,media}=await ready(),url="keets://"+drive+path,pinned=url+"?hash="+sum;
    const expected=profile?url:pinned;parse(expected);
    check();
    const receipt=await media.salonPut(path,bytes);
    if(receipt.url!==pinned || Number(receipt.size)!==bytes.length) throw Error("Keets did not confirm the published file.");
    check();
    if(hash(await media.salonFetch(pinned,bytes.length))!==sum) throw Error("Published file verification failed.");
    return expected;
  }
  return {fetch,ready,exists:async()=>false,putFile,contentAddressed:false};
}
module.exports={keets,connectSalon,parse,usage,MAX,JSON_LIMIT};
