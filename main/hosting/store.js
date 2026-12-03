"use strict";
const fs=require("node:fs"), path=require("node:path"), {randomUUID}=require("node:crypto");
const {appName,clean,SECRET,credentialSite,supported}=require("./policy");

function createStore(file,safeStorage,platform=process.platform) {
  function secure() {
    if (!safeStorage?.isEncryptionAvailable() || (platform==="linux" && safeStorage.getSelectedStorageBackend()==="basic_text"))
      throw Error("Unlock the system keyring to use saved hosting credentials.");
    return safeStorage;
  }
  function seal(value) {
    if (typeof value!=="string" || value.length>65536) throw Error("Invalid hosting credential.");
    try { return secure().encryptString(value).toString("base64"); }
    catch { throw Error("The hosting credential could not be encrypted. Unlock the system keyring."); }
  }
  function open(cipher) {
    try { return secure().decryptString(Buffer.from(cipher,"base64")); }
    catch { throw Error("The saved hosting credential could not be read. Unlock the system keyring."); }
  }
  function load() {
    let raw;
    try { raw=fs.readFileSync(file,"utf8"); }
    catch(e) { if (e.code==="ENOENT") return {v:1,profiles:[],defaults:{}}; throw Error("The hosting store could not be read."); }
    try {
      const db=JSON.parse(raw), seen=new Set();
      if (db.v!==1 || !Array.isArray(db.profiles) || !db.defaults || typeof db.defaults!=="object") throw Error();
      for (const row of db.profiles) {
        if (!row || typeof row.id!=="string" || !row.id || seen.has(row.id) || !Object.hasOwn(SECRET,row.type) || !row[row.type] || !row.secrets) throw Error();
        if (typeof row.revision!=="string" || !row.revision || typeof row.secrets!=="object" || Array.isArray(row.secrets)) throw Error();
        for (const [key,cipher] of Object.entries(row.secrets)) {
          if (!SECRET[row.type].includes(key) || typeof cipher!=="string" || !cipher || !/^[A-Za-z0-9+/]+={0,2}$/.test(cipher)) throw Error();
        }
        if (SECRET[row.type].some(key=>Object.hasOwn(row[row.type],key))) throw Error();
        clean(row); seen.add(row.id);
      }
      return db;
    } catch { throw Error("The hosting store is unreadable. Existing destinations were preserved."); }
  }
  function write(db) {
    const dir=path.dirname(file);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const tmp=file+"."+randomUUID()+".tmp";
    try {
      const fd=fs.openSync(tmp,"wx",0o600);
      try { fs.writeFileSync(fd,JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp,file);
      if (process.platform !== "win32") {
        const parent=fs.openSync(dir,"r");
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
    } catch(e) { try { fs.unlinkSync(tmp); } catch {} throw Error("Hosting destinations could not be saved."); }
  }
  function row(db,id) {
    const current=db.profiles.find(p=>p.id===id);
    if (!current) throw Error("The hosting destination no longer exists.");
    return current;
  }
  function eligible(db,app) {return db.profiles.filter(p=>supported(app,p.type));}
  function currentDefault(db,app) {const rows=eligible(db,app);return rows.find(p=>p.id===db.defaults[app])?.id || rows[0]?.id;}
  function access(app,type) {if (!supported(app,type)) throw Error("This hosting provider is unavailable for this app.");}
  function masked(db,p,app) {
    const copy=clean(p);
    if (p.type==="sftp" && p.sftp.hostKeyFp) copy.sftp.hostKeyFp=p.sftp.hostKeyFp;
    return Object.assign(copy,{id:p.id,def:currentDefault(db,app)===p.id,revision:p.revision,
      savedSecrets:SECRET[p.type].filter(k=>Boolean(p.secrets[k]))});
  }
  function list(app) { appName(app); const db=load(); return eligible(db,app).map(p=>masked(db,p,app)); }
  function save(app,input) {
    appName(app);
    const next=clean(input), db=load(), old=input.id ? row(db,input.id) : null;
    access(app,next.type);
    if (old) access(app,old.type);
    if (old && input.revision!==old.revision) throw Error("The destination changed. Reopen it before saving.");
    const keep=old && credentialSite(old)===credentialSite(next), previous=old?.secrets || {};
    const changes=input[next.type] || {}, secrets={};
    for(const k of SECRET[next.type]) {
      if (next.type==="sftp" && k!==(next.sftp.auth==="key" ? "privateKey" : "password")) continue;
      if (Object.hasOwn(changes,k)) { if (changes[k]!=="") secrets[k]=seal(changes[k]); }
      else if (keep && previous[k]) secrets[k]=previous[k];
      else if (old?.type===next.type && previous[k]) throw Error("Enter the credential again for the new destination.");
    }
    if (old?.type==="sftp" && next.type==="sftp" && old.sftp.host===next.sftp.host && old.sftp.port===next.sftp.port && old.sftp.hostKeyFp)
      next.sftp.hostKeyFp=old.sftp.hostKeyFp;
    if (next.type==="arweave") {
      const jwk=changes.jwk;
      if (jwk) next.arweave.address=require("./ans104").wallet(jwk).address;
      else if (old?.arweave?.address && secrets.jwk) next.arweave.address=old.arweave.address;
      else delete next.arweave.address;
    }
    let created=Date.now();
    if (!old) while (db.profiles.some(p=>p.id==="hp_"+created)) created++;
    next.id=old?.id || "hp_"+created; next.revision=randomUUID(); next.secrets=secrets;
    if (old) db.profiles[db.profiles.indexOf(old)]=next; else db.profiles.push(next);
    if (input.def===true || db.profiles.length===1) db.defaults[app]=next.id;
    write(db); return masked(db,next,app);
  }
  function resolve(app,id) {
    appName(app); const db=load(), p=row(db,id || currentDefault(db,app));
    access(app,p.type);
    const result=Object.assign(clean(p),{id:p.id,revision:p.revision});
    if (p.type==="sftp" && p.sftp.hostKeyFp) result.sftp.hostKeyFp=p.sftp.hostKeyFp;
    for (const k of SECRET[p.type]) if (p.secrets[k]) result[p.type][k]=open(p.secrets[k]);
    return result;
  }
  function setDefault(app,id) { appName(app); const db=load(); access(app,row(db,id).type); db.defaults[app]=id; write(db); return list(app); }
  function remove(app,id,revision) {
    appName(app); const db=load(), p=row(db,id);
    access(app,p.type);
    if (revision!==p.revision) throw Error("The destination changed. Reopen it before deleting.");
    db.profiles.splice(db.profiles.indexOf(p),1);
    for (const kind of ["atelier","salon"]) if (db.defaults[kind]===id) delete db.defaults[kind];
    write(db); return list(app);
  }
  function pinHostKey(app,id,revision,fingerprint) {
    appName(app); const db=load(), p=row(db,id);
    if (p.type!=="sftp" || p.revision!==revision || p.sftp.hostKeyFp || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint))
      throw Error("The SFTP destination changed. Verify the current host before trusting a key.");
    p.sftp.hostKeyFp=fingerprint; p.revision=randomUUID(); write(db);
  }
  function exportSalonHosts() {
    return list("salon").filter(p=>p.type!=="arweave").map(p=>{
      const full=resolve("salon",p.id);delete full.revision;full.def=p.def;return full;
    });
  }
  function prepareSalonRows(input) {
    const before=load(),next=structuredClone(before);
    for(const row of input){
      if(row.type==="arweave")throw Error("This destination is for Atelier.");
      const id=row.id,old=next.profiles.find(p=>p.id===id),p=clean(row);
      if(old){
        const saved=resolve("salon",id);
        if(saved.type!==p.type || JSON.stringify(clean(saved))!==JSON.stringify(p) || SECRET[p.type].some(k=>row[p.type][k] && saved[p.type][k]!==row[p.type][k]))throw Error("A different destination with this ID already exists.");
        continue;
      }
      p.id=id;p.revision=randomUUID();p.secrets={};
      for(const k of SECRET[p.type])if(row[p.type][k])p.secrets[k]=seal(row[p.type][k]);
      next.profiles.push(p);
      if(!next.defaults.salon && row.def)next.defaults.salon=id;
    }
    return {commit(){
      if(JSON.stringify(load())!==JSON.stringify(before))throw Error("Hosting destinations changed. Please restore again.");
      write(next);
    }};
  }
  return {list,save,remove,setDefault,resolve,pinHostKey,exportSalonHosts,prepareSalonRows};
}
module.exports={createStore};
