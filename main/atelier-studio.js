"use strict";
// Wallet journal, identity and final signing are provided by the existing NFTwallet engine.
const {randomUUID}=require("node:crypto");
const {slug,publicUrl,fillTemplate,ts36,rand4}=require("./hosting/pure"),{relative}=require("./hosting/policy");
const model=require("../renderer/atelier-studio-model");
const {lanes,empty}=model;
const COLLECTION="Collection";
const stable=p=>p && ["webdav","sftp","github"].includes(p.type);
const laneKey=kind=>{if(!lanes.includes(kind))throw Error("Unknown Studio lane.");return kind;};
const revision=()=>randomUUID();
function validateDraft(kind,data) {
  laneKey(kind);
  if(!data || data.kind!==kind || JSON.stringify(data).length>1100000)throw Error("Invalid Studio draft.");
  const out=empty(kind);
  for(const key of Object.keys(out)) {
    const value=data[key];if(value===undefined)continue;
    if(Array.isArray(out[key])) {
      if(!Array.isArray(value) || value.length>20)throw Error("Invalid Studio draft entries.");
    } else if(typeof value!==typeof out[key] || value===null)throw Error("Invalid Studio draft field.");
    out[key]=value;
    if (typeof value==="string" && value.length>(key==="icon"?20000:4096)) throw Error("Studio draft field is too large.");
  }
  const image=v=>!v || (typeof v==="string" && v.length<=20000 && /^[A-Za-z0-9+/]+={0,2}$/.test(v));
  if (!image(out.icon) || !out.images.every(image) || !["url","embed"].includes(out.mode) || !["","url","embed"].includes(out.nftSource))throw Error("Invalid Studio artwork draft.");
  const pair=(v,left)=>v && typeof v[left]==="string" && typeof v.value==="string" && v[left].length<=100 && v.value.length<=512;
  if(out.traits.length>12 || out.fields.length>10 || !out.traits.every(v=>pair(v,"trait_type")) || !out.fields.every(v=>pair(v,"key")))
    throw Error("Invalid Studio draft attributes.");
  if(Array.isArray(out.itemtraits) || Object.entries(out.itemtraits).some(([index,traits])=>!/^([1-9]|1[0-9]|20)$/.test(index) || !Array.isArray(traits) || traits.length>20 || !traits.every(v=>pair(v,"trait_type"))))
    throw Error("Invalid Studio edition traits.");
  return out;
}
function createStudio({jobs,hosting,review,active=()=>{},request=require("./netfetch").request}) {
  const busy=new Set();
  function read(id) {
    return jobs.withWallet(id,state=>({drafts:state.atelierDrafts||{},receipts:state.atelierReceipts||{},pending:state.payments.filter(p=>
      ["Token","NFT"].includes(p.kind)&&(["unknown","submitting","unconfirmed"].includes(p.status) || (p.status==="submitted"&&!/^0x[0-9a-f]{64}$/i.test(p.txpowid||"")))).map(p=>({id:p.id,kind:p.kind,name:p.name,status:p.status}))}));
  }
  function save(id,kind,expected,data) {
    laneKey(kind);const value=data===null?null:validateDraft(kind,data);
    return jobs.withWallet(id,(state,persist)=>{
      const drafts=state.atelierDrafts||={},current=drafts[kind];
      if((current?.revision||"")!==expected)throw Error("The draft changed. Reopen it to continue.");
      const row={revision:revision(),value};drafts[kind]=row;state.atelierDrafts=drafts;
      if(!value && state.atelierReceipts) {
        delete state.atelierReceipts[kind];
        for(const slot of Object.keys(state.atelierReceipts.assets||{}))if(slot.startsWith(kind+":"))delete state.atelierReceipts.assets[slot];
      }
      persist();return row.revision;
    });
  }
  async function upload(id,host,dir,files) {
    active();await jobs.assertIdentity(id);relative(dir);
    if(!Array.isArray(files) || files.length<2 || files.length>20)throw Error("Choose 2 to 20 plates in edition order.");
    const ext=/\/1(\.[a-z0-9]{1,12})$/i.exec(files[0]?.relPath)?.[1];
    if(!ext)throw Error("Choose one image format for this edition.");
    const url=await hosting.putSequence("atelier",host,dir,files);
    return jobs.withWallet(id,(state,persist)=>{
      const receipt={base:url,ext,size:files.length,hostId:host,at:Date.now()};
      (state.atelierReceipts||={}).Collection=receipt;persist();return receipt;
    });
  }
  async function uploadAsset(id,kind,slot,file) {
    active();await jobs.assertIdentity(id);laneKey(kind);
    if(!["iconUrl","external"].includes(slot) || (kind==="Token" && slot==="external") || !(file?.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length>60*1024*1024) throw Error("Invalid artwork upload.");
    const ext=/\.[a-z0-9]{1,12}$/i.exec(file.name)?.[0].toLowerCase();
    if(!ext)throw Error("Choose a file with an extension.");
    const p=hosting.list("atelier").find(h=>h.def);
    if(!p)throw Error("Add a hosting destination first.");
    const snapshot=await read(id),name=snapshot.drafts[kind]?.value?.name||"artwork";
    const rel=fillTemplate(p.pathTemplate,{collection:slug(name),name:slug(file.name.slice(0,-ext.length)),ts:ts36(),rand:rand4(),ext,idx:"1"});
    const url=await hosting.putFile("atelier",p.id,{relPath:relative(rel),bytes:file.bytes,mime:file.mime});
    return jobs.withWallet(id,(state,persist)=>{
      const receipts=(state.atelierReceipts||={});(receipts.assets||={})[kind+":"+slot]={url,type:p.type};persist();return url;
    });
  }
  function validationTarget(id) {
    const rows=hosting.list("atelier"),p=id?rows.find(h=>h.id===id):rows.find(h=>h.def);
    if(!stable(p))throw Error("Choose a stable hosting destination for automatic web validation.");
    return p;
  }
  async function validationUpload(bytes,rel,mime,ctx) {
    active();await jobs.assertIdentity(ctx.walletId);
    const p=validationTarget(ctx.hostId);
    relative(rel);
    const expected=publicUrl(p,rel,false);
    if(expected!==ctx.expectedUrl)throw Error("The validation destination changed.");
    try {return await hosting.putFile("atelier",p.id,{relPath:rel,bytes,mime});}
    catch(e) {
      const existing=await request("GET",expected,{maxBytes:bytes.length}).catch(()=>null);
      if(existing?.status===200 && bytes.equals(existing.body))return expected;
      throw e;
    }
  }
  async function mint(id,kind,draftRevision,options) {
    laneKey(kind);
    if(options?.kind!==kind || busy.has(id))throw Error("A mint is already under review or the selection changed.");
    busy.add(id);
    try {
      active();await jobs.assertIdentity(id);
      const snap=await read(id), draft=snap.drafts[kind];
      if(!draft || draft.revision!==draftRevision || !draft.value)throw Error("Save the current draft before minting.");
      // Text, supply, signing choices and destinations come from the saved version the user is reviewing.
      // The renderer supplies only locally resized image bytes, since its canvas performs compression.
      const o={...model.mintOptions(draft.value),studio:true},receipt=snap.receipts.Collection;
      if(!o.icon || !/^(https?|ipfs):/i.test(o.icon)) {
        if(typeof options.icon!=="string" || options.icon.length>20000 || (options.icon && !/^[A-Za-z0-9+/]+={0,2}$/.test(options.icon))) throw Error("Invalid prepared wallet icon.");
        o.icon=options.icon;
      }
      if(kind===COLLECTION && o.mode==="embed") {
        if(!Array.isArray(options.images) || options.images.length!==o.size || !options.images.every(v=>typeof v==="string" && v.length<=20000 && /^[A-Za-z0-9+/]+={0,2}$/.test(v))) throw Error("Invalid prepared edition artwork.");
        o.images=options.images.slice();
      }
      if(typeof o.name!=="string" || !o.name.trim() || o.name.length>(kind===COLLECTION?40:60))throw Error("Enter a valid artwork name.");
      const checks=[];
      let foreign=false;
      if(kind===COLLECTION) {
        if(o.description.length>200 || !Number.isInteger(o.size) || o.size<2 || o.size>20)throw Error("Check the collection description and edition count.");
        if(o.mode==="url") {
          if(!o.base.toLowerCase().startsWith("https://") || !/^\.[a-z0-9]{1,10}$/i.test(o.ext))throw Error("Hosted plates need an HTTPS base URL and a file extension.");
          foreign=!(receipt?.base===o.base && receipt?.size===o.size && receipt?.ext===o.ext);
          checks.push(o.base+"1"+o.ext,o.base+o.size+o.ext);
        }
        if(o.wvauto) {
          const p=validationTarget();
          o.wvrel="atelier/"+slug(o.name)+"-validate-"+Date.now().toString(36)+"-"+randomUUID().slice(0,8)+".txt";
          o.webvalidate=publicUrl(p,o.wvrel,false);o.wvhost=p.id;
        }
      } else if(kind==="NFT" && (!/^\d+$/.test(o.amount)||Number(o.amount)<1||Number(o.amount)>1000))throw Error("Choose 1 to 1000 NFT editions.");
      if(/^https?:/.test(o.icon||""))checks.push(o.icon);
      if(o.external)checks.push(o.external);
      const rows=hosting.list("atelier");
      const source=rows.find(p=>p.id===receipt?.hostId);
      for(const url of new Set(checks)) {
        // Turbo receipts bind a signed permanent item, whose gateway may take minutes to index it.
        if(source?.type==="arweave" && !foreign && kind===COLLECTION && o.mode==="url" && [o.base+"1"+o.ext,o.base+o.size+o.ext].includes(url))continue;
        if(Object.entries(snap.receipts.assets||{}).some(([slot,asset])=>slot.startsWith(kind+":") && asset.type==="arweave" && asset.url===url))continue;
        await hosting.verify(url,source?.type);
      }
      if(!await review({kind,walletId:id,metadataBytes:model.length(o),iconRemoved:!!draft.value.icon && !o.icon,name:o.name,amount:kind===COLLECTION?o.size:o.amount,base:o.base||"",foreign,webvalidate:o.webvalidate||"",decimals:o.decimals||0,mode:o.mode||"",ticker:o.ticker||"",external:o.external||""}))return {cancelled:true};
      active();await jobs.assertIdentity(id);
      if((await read(id)).drafts[kind]?.revision!==draftRevision)throw Error("The draft changed while the mint was being reviewed.");
      const result=await jobs.mint(id,o,active);
      // A confirmed submission clears only the exact draft the user reviewed.
      const cleared=await save(id,kind,draftRevision,null).catch(()=>null);
      return {...result,cleared};
    } finally {busy.delete(id);}
  }
  async function recover(id,row) {
    active();await jobs.assertIdentity(id);
    const {pending}=await read(id),entry=pending.find(p=>p.id===row);
    if(!entry)throw Error("This mint is no longer pending.");
    if(!await review({kind:"recovery",name:entry.name}))return {cancelled:true};
    return jobs.recover(id,row,"clearSingle");
  }
  return {read,save,upload,uploadAsset,mint,recover,validationUpload};
}
module.exports={createStudio,validateDraft};
