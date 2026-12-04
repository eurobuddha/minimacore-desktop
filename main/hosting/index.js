"use strict";
const {randomUUID}=require("node:crypto");
const {createStore}=require("./store");
const {backend,fileEntry,LIMIT}=require("./http");
const {clean,relative,publicHost,supported}=require("./policy");
const {publicUrl}=require("./pure");
const {verifyUrl}=require("./verify");
const netfetch=require("../netfetch");
const {keets,connectSalon}=require("./keets");
const {blossom}=require("./blossom");
const {arweave}=require("./arweave");
const {generateWallet}=require("./ans104");
const {openSftp,FirstContact}=require("./sftp");

function createHosting({file,safeStorage,platform,request=netfetch.request,checkHost=publicHost,sleep,sftpOptions,confirmHostKey,readSalonOwner,readSalonSeed,confirmSpend,nodeCmd,readyKeets,chooseWalletBackup,guardFor=()=>()=>{}}) {
  const store=createStore(file,safeStorage,platform);
  const pending=new Set();
  const ready=readyKeets || (()=>connectSalon(nodeCmd));
  function begin(app) {
    const check=guardFor(app);
    check();
    return check;
  }
  async function save(app,profile) {
    const check=begin(app);
    profile=structuredClone(profile);
    await validateDestination(app,profile,true);
    check();
    return store.save(app,profile);
  }
  async function validateDestination(app,profile,canGenerate) {
    const normalized=clean(profile), cfg=normalized[normalized.type];
    if (!supported(app,normalized.type)) throw Error("This hosting provider is unavailable for this app.");
    if (canGenerate && normalized.type==="arweave" && profile.arweave?.generateWallet===true) {
      if(profile.arweave.jwk || (profile.id && store.resolve(app,profile.id).arweave?.jwk)) throw Error("This destination already has a wallet.");
      profile.arweave.jwk=await generateWallet();
    }
    const endpoints=["endpoint","urlPrefix","apiUrl","pagesPrefix","gateway"].map(k=>cfg[k]).filter(Boolean);
    if (normalized.type==="sftp" && !await (sftpOptions?.vetHost || netfetch.vetHost)(cfg.host)) throw Error("The SFTP host is not publicly reachable.");
    await Promise.all([...new Set(endpoints)].map(url=>checkHost(url)));
  }
  async function prepareSalonRestore(rows) {
    const check=begin("salon");
    for(const row of rows)await validateDestination("salon",row,false);
    check();
    const prepared=store.prepareSalonRows(rows);
    return {...prepared,commit(){check();return prepared.commit();}};
  }
  // A profile is resolved once for a batch. A second call cannot race the preflight for that destination.
  async function writing(app,id,run,authorize) {
    const check=begin(app);
    const guardedRequest=(method,url,options={})=>{
      check();
      return request(method,url,{...options,beforeConnect:check});
    };
    let p=store.resolve(app,id), transport;
    if (pending.has(p.id)) throw Error("An upload is already running for this destination.");
    pending.add(p.id);
    try {
      if (authorize) await authorize(p);
      if (p.type==="sftp") {
        try { transport=await openSftp(p,{...sftpOptions,check}); }
        catch (e) {
          if (!(e instanceof FirstContact)) throw e;
          check();
          const approved=await confirmHostKey?.({host:p.sftp.host,port:p.sftp.port,fingerprint:e.fingerprint});
          if (!approved) throw Error("The SFTP server host key was not trusted.");
          if (authorize) await authorize(p);
          check();
          store.pinHostKey(app,p.id,p.revision,e.fingerprint);
          p=store.resolve(app,p.id);
          transport=await openSftp(p,{...sftpOptions,check});
        }
      } else if (p.type==="arweave") transport=arweave(p,guardedRequest,details=>{check();return confirmSpend?.(details);});
      else if (p.type==="blossom") transport=blossom(p,guardedRequest,readSalonSeed,checkHost);
      else if (p.type==="keets") transport=keets(ready,check);
      else transport=backend(p,guardedRequest);
      const owner=authorize ? await authorize(p) : undefined;
      check();
      return await run(transport,p,owner);
    } finally { try {transport?.close?.();} finally {pending.delete(p.id);} }
  }
  async function uploadSingle(transport,entry,authorize) {
    if (transport.contentAddressed) return transport.putContent([entry],false);
    if (await transport.exists(entry.relPath)) throw Error("Remote file already exists. Nothing was uploaded.");
    if(authorize)await authorize();
    return transport.putFile(entry);
  }
  async function putFile(app,id,entry,authorize) {
    const checked=fileEntry(entry);
    return writing(app,id,(t,p)=>{
      if (p.type==="keets" && checked.relPath.endsWith("/profile.json")) throw Error("Publish this profile from My Salon.");
      return uploadSingle(t,checked,authorize?()=>authorize(p):undefined);
    },authorize);
  }
  async function putSequence(app,id,dirRel,entries) {
    relative(dirRel);
    if (!Array.isArray(entries) || !entries.length || entries.length>10000) throw Error("Select the plate files in edition order.");
    const files=entries.map(fileEntry);
    const ext=/\/1(\.[A-Za-z0-9]{1,12})$/.exec(files[0].relPath)?.[1];
    if (!ext || files.some((f,i)=>f.relPath!==dirRel+"/"+(i+1)+ext)) throw Error("Each plate must use its unpadded edition number and the same extension.");
    if (files.reduce((n,f)=>n+f.bytes.length,0)>LIMIT) throw Error("The upload batch is too large.");
    return writing(app,id,async (transport,p)=>{
      if(p.type==="keets") throw Error("Keets is for individual Salon files.");
      if (transport.contentAddressed) return transport.putContent(files,true);
      // No file is created until all targets have been checked. Each write also refuses an existing file.
      for (const f of files) if (await transport.exists(f.relPath)) throw Error("A remote plate already exists. Nothing was uploaded.");
      let last="",completed=0;
      for (const f of files) {
        try { last=await transport.putFile(f); completed++; }
        catch(e) { throw Error("Confirmed uploads: "+completed+" of "+files.length+". Check the destination before retrying. "+e.message); }
      }
      return last.slice(0,last.lastIndexOf("/")+1);
    });
  }
  // Only Salon's main-process publication job may use this. Derive the writable paths from the
  // identity read from the app's own store; neither the path nor the owner comes from IPC.
  async function putSalonDocument(id,name,bytes) {
    if (!["index.html","profile.json"].includes(name)) throw Error("Unknown Salon document.");
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength>1000000) throw Error("Invalid Salon document size.");
    async function owningHandle(p) {
      const owner=await readSalonOwner?.();
      if (!owner || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(owner.handle) || owner.hostId!==p.id || !["sftp","github","webdav"].includes(p.type))
        throw Error("This destination does not own a stable Salon page.");
      if (owner.url!==publicUrl(p,owner.handle+"/profile.json",false)) throw Error("The destination no longer matches this Salon identity.");
      return owner.handle;
    }
    return writing("salon",id,(transport,_profile,handle)=>transport.putDocument(
      fileEntry({relPath:handle+"/"+name,bytes,mime:name==="profile.json"?"application/json":"text/html"})
    ),owningHandle);
  }
  async function publishSalonProfile(id,handle,bytes) {
    const entry=fileEntry({relPath:handle+"/profile.json",mime:"application/json",bytes});
    if (entry.bytes.length>1000000) throw Error("The Salon document exceeds 1 MB.");
    async function owner(p) {
      const row=await readSalonOwner?.();
      if (!row || row.hostId!==p.id || row.handle!==handle || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(handle) ||
          !["keets","blossom","kubo","pinata"].includes(p.type)) throw Error("This host is unavailable for this Salon identity.");
    }
    return writing("salon",id,t=>uploadSingle(t,entry),owner);
  }
  async function backupWallet(app,id) {
    const check=begin(app);
    if (app!=="atelier") throw Error("Arweave wallets belong to Atelier.");
    const p=store.resolve(app,id);
    if(p.type!=="arweave" || !p.arweave.jwk) throw Error("There is no Arweave wallet to back up.");
    const address=require("./ans104").wallet(p.arweave.jwk).address;
    const chosen=await chooseWalletBackup?.(address);
    if(!chosen) return {saved:false};
    check();
    const fs=require("node:fs/promises");
    let fd;
    try {
      fd=await fs.open(chosen,"wx",0o600);
      check(); await fd.writeFile(p.arweave.jwk);await fd.sync();return {saved:true};
    } catch(e) {
      if(fd) await fs.unlink(chosen).catch(()=>{});
      throw Error(e.code==="EEXIST" ? "Choose a new filename for the wallet backup." : "The wallet backup could not be written.");
    } finally {if(fd)await fd.close();}
  }
  async function test(app,id) {
    const entry={relPath:"_test/probe-"+randomUUID()+".txt",bytes:Buffer.from("Pandamonium hosting test\n"),mime:"text/plain"};
    return writing(app,id,async (transport,p)=>{
      if (p.type==="keets") {await transport.ready();return {ready:true,uploaded:false,verified:true};}
      const url=await uploadSingle(transport,entry);
      if (p.type==="arweave") return {url,uploaded:true,verified:false,receipt:true};
      try { await verifyUrl(url,p.type,request,sleep); return {url,uploaded:true,verified:true}; }
      catch { return {url,uploaded:true,verified:false}; }
    });
  }
  return {exportSalonHosts:()=>{begin("salon");return store.exportSalonHosts();},prepareSalonRestore,nostrIdentity:async()=>require("./nostr").publicIdentity(await readSalonSeed?.()),backupWallet,publishSalonProfile,fetchSalonKeets:ref=>keets(ready,begin("salon")).fetch(ref),putSalonDocument,
    list(app) {begin(app);return store.list(app);},save,
    remove(app,id,revision) {begin(app);return store.remove(app,id,revision);},
    setDefault(app,id) {begin(app);return store.setDefault(app,id);},putFile,putSequence,test,
    verify:(url,type,expected)=>verifyUrl(url,type,request,sleep,expected)};
}
module.exports={createHosting};
