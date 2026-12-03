"use strict";
const {randomUUID}=require("node:crypto");
const {createStore}=require("./store");
const {backend,fileEntry,LIMIT}=require("./http");
const {clean,relative,publicHost}=require("./policy");
const {publicUrl}=require("./pure");
const {verifyUrl}=require("./verify");
const netfetch=require("../netfetch");
const {openSftp,FirstContact}=require("./sftp");

function createHosting({file,safeStorage,platform,request=netfetch.request,checkHost=publicHost,sleep,sftpOptions,confirmHostKey,readSalonOwner}) {
  const store=createStore(file,safeStorage,platform);
  const pending=new Set();
  async function save(app,profile) {
    profile=structuredClone(profile);
    await validateDestination(profile);
    return store.save(app,profile);
  }
  async function validateDestination(profile) {
    const normalized=clean(profile), cfg=normalized[normalized.type];
    const endpoints=["endpoint","urlPrefix","apiUrl","pagesPrefix","gateway"].map(k=>cfg[k]).filter(Boolean);
    if (normalized.type==="sftp" && !await (sftpOptions?.vetHost || netfetch.vetHost)(cfg.host)) throw Error("The SFTP host is not publicly reachable.");
    await Promise.all([...new Set(endpoints)].map(url=>checkHost(url)));
  }
  async function prepareSalonRestore(rows) {
    for(const row of rows)await validateDestination(row);
    return store.prepareSalonRows(rows);
  }
  // A profile is resolved once for a batch. A second call cannot race the preflight for that destination.
  async function writing(app,id,run,authorize) {
    let p=store.resolve(app,id), transport;
    if (pending.has(p.id)) throw Error("An upload is already running for this destination.");
    pending.add(p.id);
    try {
      if (authorize) await authorize(p);
      if (p.type==="sftp") {
        try { transport=await openSftp(p,sftpOptions); }
        catch (e) {
          if (!(e instanceof FirstContact)) throw e;
          const approved=await confirmHostKey?.({host:p.sftp.host,port:p.sftp.port,fingerprint:e.fingerprint});
          if (!approved) throw Error("The SFTP server host key was not trusted.");
          if (authorize) await authorize(p);
          store.pinHostKey(app,p.id,p.revision,e.fingerprint);
          p=store.resolve(app,p.id);
          transport=await openSftp(p,sftpOptions);
        }
      } else transport=backend(p,request);
      return await run(transport,p,authorize ? await authorize(p) : undefined);
    } finally { try {transport?.close?.();} finally {pending.delete(p.id);} }
  }
  async function uploadSingle(transport,entry) {
    if (transport.contentAddressed) return transport.putContent([entry],false);
    if (await transport.exists(entry.relPath)) throw Error("Remote file already exists. Nothing was uploaded.");
    return transport.putFile(entry);
  }
  async function putFile(app,id,entry) {
    const checked=fileEntry(entry);
    return writing(app,id,t=>uploadSingle(t,checked));
  }
  async function putSequence(app,id,dirRel,entries) {
    relative(dirRel);
    if (!Array.isArray(entries) || !entries.length || entries.length>10000) throw Error("Select the plate files in edition order.");
    const files=entries.map(fileEntry);
    const ext=/\/1(\.[A-Za-z0-9]{1,12})$/.exec(files[0].relPath)?.[1];
    if (!ext || files.some((f,i)=>f.relPath!==dirRel+"/"+(i+1)+ext)) throw Error("Each plate must use its unpadded edition number and the same extension.");
    if (files.reduce((n,f)=>n+f.bytes.length,0)>LIMIT) throw Error("The upload batch is too large.");
    return writing(app,id,async transport=>{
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
  async function test(app,id) {
    const entry={relPath:"_test/probe-"+randomUUID()+".txt",bytes:Buffer.from("Pandamonium hosting test\n"),mime:"text/plain"};
    return writing(app,id,async (transport,p)=>{
      const url=await uploadSingle(transport,entry);
      try { await verifyUrl(url,p.type,request,sleep); return {url,uploaded:true,verified:true}; }
      catch { return {url,uploaded:true,verified:false}; }
    });
  }
  return {exportSalonHosts:store.exportSalonHosts,prepareSalonRestore,putSalonDocument,list:store.list,save,remove:store.remove,setDefault:store.setDefault,putFile,putSequence,test,
    verify:(url,type)=>verifyUrl(url,type,request,sleep)};
}
module.exports={createHosting};
