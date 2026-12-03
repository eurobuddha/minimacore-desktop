"use strict";
const fs=require("node:fs/promises"),path=require("node:path"),{randomUUID}=require("node:crypto"),D=require("./domain"),C=require("../mailcrypto");
function validate(raw) {
  if(!D.plain(raw) || raw.salonBackup!==1)throw Error("Invalid Salon backup version.");
  if(raw.msgseed!==undefined && (typeof raw.msgseed!=="string" || !/^(?:[a-f0-9]{64})?$/i.test(raw.msgseed)))throw Error("Invalid messaging key.");
  if(raw.me!==undefined){
    if(!D.plain(raw.me))throw Error("Invalid Salon account.");
    for(const k of ["handle","tokenid","profileUrl","msgpk","name","bio","about","avatar","banner","webvalidate","tipaddr"])if(raw.me[k]!==undefined && typeof raw.me[k]!=="string")throw Error("Invalid account fields.");
    for(const k of ["links","gallery","posts","nfts","follows"])if(raw.me[k]!==undefined && (!Array.isArray(raw.me[k]) || !raw.me[k].every(D.plain)))throw Error("Invalid account entries.");
    if(raw.me.msgpk && !C.isValidPublicId(raw.me.msgpk))throw Error("Invalid messaging public key.");
  }
  if(raw.hosting!==undefined){
    if(!Array.isArray(raw.hosting)||raw.hosting.length>100)throw Error("Invalid hosting backup.");
    const used=new Set();
    for(const h of raw.hosting){
      if(!D.plain(h) || typeof h.id!=="string" || !h.id || h.id.length>160 || used.has(h.id) || typeof h.type!=="string" || !D.plain(h[h.type]))throw Error("Invalid hosting destinations.");
      used.add(h.id);
    }
  }
  return raw;
}
async function readFile(file,limit){
  const fd=await fs.open(file,"r");try{
    const st=await fd.stat();if(!st.isFile() || st.size<1 || st.size>limit)throw Error("The selected backup file is too large or empty.");
    const bytes=Buffer.alloc(st.size);let at=0;while(at<bytes.length){const {bytesRead}=await fd.read(bytes,at,bytes.length-at,at);if(!bytesRead)throw Error("The backup changed.");at+=bytesRead;}
    return bytes.toString("utf8");
  }finally{await fd.close();}
}
async function writeFile(file,contents){
  const tmp=path.join(path.dirname(file),".salon-"+randomUUID()+".tmp");
  try{const fd=await fs.open(tmp,"wx",0o600);try{await fd.writeFile(contents);await fd.sync();}finally{await fd.close();}
    await fs.rename(tmp,file);
  }finally{await fs.unlink(tmp).catch(e=>{if(e.code!=="ENOENT")throw e;});}
}
function createBackup(core,{chooseBackup,confirm}){
  const {store,withWrite,same,keys,hosting,profiles,cmd,persist,summary}=core;
  const select=async(w,direction,kind,detail)=>{
    if(!await confirm(direction==="export"?"Save an unencrypted Salon backup?":"Restore this Salon backup?",detail))return null;
    await same(w);return chooseBackup(direction,kind);
  };
  async function exportBackup(w,kind) {
    if(!["account","key"].includes(kind))throw Error("Invalid backup type.");
    return withWrite(async(key,a)=>{
      const file=await select(key,"export",kind,kind==="key"?"The file contains the private messaging key. Anyone with it can read incoming messages.":"The file contains hosting logins and the private Salon messaging key in plaintext.");
      if(!file)return false;await same(key);
      if(kind==="key"){await keys(key,a);await writeFile(file,store.readSeed(a).toString("hex")+"\n");return true;}
      const me={...D.projectProfile(a.profile),profileUrl:a.url || "",follows:a.follows,hostId:a.hostId||""};const body={salonBackup:1,created:Math.floor(Date.now()/1000),me,hosting:hosting.exportSalonHosts()};
      if(a.msgseed)body.msgseed=store.readSeed(a).toString("hex");
      validate(body);await writeFile(file,JSON.stringify(body,null,2)+"\n");return true;
    },w);
  }
  async function importBackup(w,kind){
    if(!["account","key"].includes(kind))throw Error("Invalid backup type.");
    return withWrite(async(key,a)=>{
      const file=await select(key,"import",kind,"Restore the selected file into this wallet’s Salon.");if(!file)return false;
      const text=await readFile(file,kind==="key"?512:4_000_000),b=validate(kind==="key"?{salonBackup:1,msgseed:text.trim()}:JSON.parse(text));
      if(kind==="key" && !b.msgseed)throw Error("The messaging key is empty.");
      let candidate=null;
      if(b.msgseed){
        const seed=Buffer.from(b.msgseed,"hex"),k=await C.deriveIdentityDomain("0x"+b.msgseed,"salon-box-v1","salon-sign-v1");
        if(b.me?.msgpk && b.me.msgpk.toLowerCase()!==k.publicId.toLowerCase())throw Error("The messaging key does not match the backup.");
        if(a.profile.msgpk && a.profile.msgpk.toLowerCase()!==k.publicId.toLowerCase() || (a.msgseed && !store.readSeed(a).equals(seed)))
          throw Error("This Salon already has a different messaging key. Its inbox was preserved.");
        candidate={seed,pk:k.publicId};
      }
      // Validate all destination rows and encrypt all credentials before changing either store.
      const importHosts=b.hosting?.length?await hosting.prepareSalonRestore(b.hosting):null;
      await same(key);
      if(candidate){store.setSeed(a,candidate.seed);a.profile.msgpk=candidate.pk;}
      if(b.me && !a.identity && !a.claim){
        const clean=D.projectProfile(b.me);for(const k of ["name","bio","about","avatar","banner","webvalidate","links","gallery","posts","nfts"])if(!a.profile[k] || Array.isArray(a.profile[k])&&!a.profile[k].length)a.profile[k]=clean[k];
        if(!a.hostId && typeof b.me.hostId==="string" && (b.hosting||[]).some(h=>h.id===b.me.hostId))a.hostId=b.me.hostId;
        if(!a.follows.length)a.follows=(b.me.follows||[]).filter(f=>D.TOKEN(f.tokenid)&&D.HANDLE.test(f.handle)&&D.remoteUrl(f.url)).slice(0,500);
      }
      const previous=store.load(key);
      try{store.save(key,a);importHosts?.commit();}catch(e){store.save(key,previous);throw e;}
      return true;
    },w);
  }
  async function restoreHosted(w){
    return withWrite(async(key,a)=>{
      if(!a.identity || !a.url)throw Error("No adopted Salon profile.");
      if(!D.identities(await cmd("balance")).some(x=>x.tokenid.toLowerCase()===a.identity.tokenid.toLowerCase()))throw Error("The Salon identity is no longer held.");
      const p=await profiles.get(a.url,true);
      if(p.handle!==a.identity.handle || (p.tokenid && p.tokenid.toLowerCase()!==a.identity.tokenid.toLowerCase()))throw Error("Hosted profile identity mismatch.");
      if(!await confirm("Restore the hosted page?","This replaces the current draft’s public content."))return false;
      for(const k of ["name","bio","about","avatar","banner","webvalidate","links","gallery","posts","nfts"])a.profile[k]=p[k];
      await persist(key,a);return summary(key,a);
    },w);
  }
  return {exportBackup,importBackup,restoreHosted};
}
module.exports={createBackup,validate};
