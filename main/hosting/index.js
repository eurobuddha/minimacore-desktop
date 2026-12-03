"use strict";
const {randomUUID}=require("node:crypto");
const {createStore}=require("./store");
const {backend,fileEntry,LIMIT}=require("./http");
const {clean,relative,publicHost}=require("./policy");
const {verifyUrl}=require("./verify");
const netfetch=require("../netfetch");

function createHosting({file,safeStorage,platform,request=netfetch.request,checkHost=publicHost,sleep}) {
  const store=createStore(file,safeStorage,platform);
  const pending=new Set();
  async function save(app,profile) {
    profile=structuredClone(profile);
    const normalized=clean(profile), cfg=normalized[normalized.type];
    const endpoints=["endpoint","urlPrefix","apiUrl","pagesPrefix","gateway"].map(k=>cfg[k]).filter(Boolean);
    await Promise.all([...new Set(endpoints)].map(url=>checkHost(url)));
    return store.save(app,profile);
  }
  // A profile is resolved once for a batch. A second call cannot race the preflight for that destination.
  async function writing(app,id,run) {
    const p=store.resolve(app,id);
    if (pending.has(p.id)) throw Error("An upload is already running for this destination.");
    pending.add(p.id);
    try { return await run(backend(p,request),p); } finally { pending.delete(p.id); }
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
  async function test(app,id) {
    const entry={relPath:"_test/probe-"+randomUUID()+".txt",bytes:Buffer.from("Pandamonium hosting test\n"),mime:"text/plain"};
    return writing(app,id,async (transport,p)=>{
      const url=await uploadSingle(transport,entry);
      try { await verifyUrl(url,p.type,request,sleep); return {url,uploaded:true,verified:true}; }
      catch { return {url,uploaded:true,verified:false}; }
    });
  }
  return {list:store.list,save,remove:store.remove,setDefault:store.setDefault,putFile,putSequence,test,
    verify:(url,type)=>verifyUrl(url,type,request,sleep)};
}
module.exports={createHosting};
