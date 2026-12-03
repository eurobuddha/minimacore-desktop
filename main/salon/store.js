"use strict";
const fs=require("node:fs"), path=require("node:path"), {randomUUID,randomBytes}=require("node:crypto");
const { ID,plain }=require("./domain");
function createStore(dir,safeStorage,platform=process.platform) {
  const file=key=>{ if (!ID.test(key)) throw Error("The node wallet identity is unavailable."); return path.join(dir,key.toLowerCase()+".json"); };
  function load(key) {
    let src;
    try { src=fs.readFileSync(file(key),"utf8"); } catch(e) {
      if (e.code==="ENOENT") return {v:1,profile:{},follows:[],announcements:{},keepAlive:true,revision:0};
      throw Error("The Salon store is unavailable.");
    }
    const a=JSON.parse(src);
    if (a.v!==1 || !plain(a.profile) || !Array.isArray(a.follows) || !plain(a.announcements)) throw Error("The Salon store could not be read.");
    if (!Object.hasOwn(a,"keepAlive")) a.keepAlive=true;
    return a;
  }
  function checkpoint(key,a) {
    const target=file(key), tmp=target+"."+randomUUID()+".tmp";
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    try {
      const fd=fs.openSync(tmp,"wx",0o600);
      try {fs.writeFileSync(fd,JSON.stringify(a));fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
      fs.renameSync(tmp,target);
      if (platform!=="win32") {const d=fs.openSync(dir,"r");try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}
    } finally {try {fs.unlinkSync(tmp);} catch(e) {if(e.code!=="ENOENT") throw e;}}
  }
  function save(key,a) {
    a.revision=(a.revision||0)+1;
    checkpoint(key,a);
  }
  function vault() {
    if (!safeStorage?.isEncryptionAvailable() || (platform==="linux" && safeStorage.getSelectedStorageBackend()==="basic_text")) throw Error("Unlock the system keyring to use Salon messaging.");
    return safeStorage;
  }
  function readSeed(a) {
    if (!a.msgseed) throw Error("No Salon messaging key has been created.");
    const value=vault().decryptString(Buffer.from(a.msgseed,"base64"));
    if (!/^[a-f\d]{64}$/i.test(value)) throw Error("The Salon messaging key could not be read.");
    return Buffer.from(value,"hex");
  }
  function setSeed(a,seed) {
    if (!Buffer.isBuffer(seed) || seed.length!==32) throw Error("Invalid Salon messaging key.");
    a.msgseed=vault().encryptString(seed.toString("hex")).toString("base64");
  }
  function ensureSeed(key,a) {
    if (!a.msgseed) { if (a.profile.msgpk) throw Error("Restore your original Salon messaging key before publishing.");
      setSeed(a,randomBytes(32)); save(key,a);
    }
    return readSeed(a);
  }
  return {load,save,checkpoint,readSeed,setSeed,ensureSeed};
}
module.exports={createStore};
