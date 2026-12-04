"use strict";
// The Android signed-envelope constants, MintEngine.imageBudget and MainActivity's icon ladder.
const AtelierStudioModel=(()=>{
  const COLLECTION="Collection";
  const lanes=["Collection","NFT","Token"],META_MAX=8367,SENDABLE_MAX=10567,ICON=6000;
  function message(key,params) {
    if(typeof I18N!=="undefined")return I18N.t(key,params);
    return key.replace(/\{(\w+)\}/g,(_,id)=>String(params[id]));
  }
  function empty(kind) {
    if(!lanes.includes(kind))throw Error("Unknown Studio lane.");
    return {kind,name:"",description:"",mode:"url",size:"12",base:"",ext:".jpg",icon:"",iconUrl:"",images:[],itemtraits:{},
      external:"",webvalidate:"",wvauto:false,nftSource:"",amount:kind==="Token"?"1000000":"1",decimals:"0",ticker:"",creator:"",pairName:"",pairValue:"",traits:[],fields:[]};
  }
  function mintOptions(d) {
    const o={kind:d.kind,name:d.name.trim(),description:d.description.trim(),icon:d.iconUrl.trim()||d.icon,external:d.external.trim(),webvalidate:d.webvalidate.trim()};
    if(d.kind==="NFT" && d.nftSource)o.icon=d.nftSource==="embed"?d.icon:d.iconUrl.trim();
    if(d.kind===COLLECTION) Object.assign(o,{mode:d.mode,size:Number(d.size),base:d.base.trim(),ext:d.ext.trim()||".jpg",images:Array.from({length:Math.min(20,Math.max(0,Number(d.size)||0))},(_,i)=>d.images[i]||""),itemtraits:Object.fromEntries(Object.entries(d.itemtraits).filter(([key])=>Number(key)<=Number(d.size))),wvauto:d.wvauto===true});
    else {
      Object.assign(o,{amount:d.amount.trim(),decimals:d.kind==="NFT"?0:Number(d.decimals)});
      if(d.kind==="NFT") Object.assign(o,{creator:d.creator.trim(),attributes:d.traits});
      else {
        if(d.fields.length>10)throw Error(message("A token can have up to 10 custom fields."));
        const extra={};
        for(const {key,value} of d.fields) {
          if(!/^[a-z][a-z0-9_]{0,31}$/i.test(key) || Object.hasOwn(extra,key) || ["name","url","description","ticker","webvalidate","external_url","owner","nft","icon","attributes","constructor","prototype"].includes(key.toLowerCase()))
            throw Error("Choose a unique custom field name.");
          extra[key]=value;
        }
        Object.assign(o,{ticker:d.ticker.trim(),extra});
      }
    }
    return o;
  }
  function metadata(o) {
    let m,icon=o.icon||"";
    if(o.kind===COLLECTION) {
      m={name:o.name||"Collection",description:o.description||"",mode:o.mode,size:o.size};
      if(o.mode==="url"){m.base=o.base;m.ext=o.ext;}
      if(icon)m.url=icon.startsWith("http")?icon:"<artimage>"+icon;
      if(o.external)m.external_url=o.external;
      if(Object.keys(o.itemtraits||{}).length)m.traits=o.itemtraits;
    } else {
      const art=icon && !/^(?:https?|ipfs):/.test(icon) ? "<artimage>"+icon+"</artimage>":icon;
      if(o.kind==="NFT") {
        m={name:o.name,description:o.description||"",url:art};
        if(o.creator)m.owner=o.creator;if(o.external)m.external_url=o.external;if(o.webvalidate)m.webvalidate=o.webvalidate;
        if(o.attributes?.length)m.attributes=o.attributes;m.nft="true";
      } else {
        m={name:o.name};if(o.description)m.description=o.description;if(o.ticker)m.ticker=o.ticker;
        if(art)m.url=art;if(o.webvalidate)m.webvalidate=o.webvalidate;if(o.external)m.external_url=o.external;Object.assign(m,o.extra);
      }
    }
    return m;
  }
  function length(o) {
    const json=JSON.stringify(metadata(o)).replaceAll("/","\\/").replace(/[\u007f-\u009f\u2000-\u20ff]/g,c=>"\\u"+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,"0"));
    return new TextEncoder().encode(json).length;
  }
  function room(o) {
    const n=length(o);return n>META_MAX ? -1:SENDABLE_MAX-n;
  }
  async function fit(opts,{shrink,square,mime}) {
    const o={...opts},notes=[];
    if(o.kind===COLLECTION) {
      o.images=[...o.images];
      if(o.mode==="embed" && !o.icon && o.images[0])o.icon=await square(o.images[0])||"";
      const need=o.mode==="embed" ? Math.max(0,...o.images.map(x=>Math.min((x||"").length,6500))) : 0;
      if(o.icon && !o.icon.startsWith("http") && (room(o)<need || o.icon.length>ICON)) {
        const allowance=Math.min(ICON,room({...o,icon:""})-need-64);
        const slim=allowance>=1200 ? await shrink(o.icon,allowance):"";
        o.icon=slim||"";if(room(o)<need)o.icon="";
        notes.push(o.icon?"slim":"drop");
      }
      const cap=room(o);
      if(cap<0)throw Error(message("The signed metadata uses {bytes} bytes. The limit is {limit}.",{bytes:length(o),limit:META_MAX}));
      if(o.mode==="embed") {
        for(let i=0;i<o.size;i++) {
          const image=o.images[i];
          if(!image)throw Error(message("Choose artwork for plate {n}.",{n:i+1}));
          if(image.length<=cap)continue;
          const sized=mime(image)==="image/svg+xml" ? null:await shrink(image,cap);
          if(!sized || sized.length>cap)throw Error(message("Plate {n} uses {bytes} bytes. The signed record leaves {room} bytes.",{n:i+1,bytes:image.length,room:cap}));
          o.images[i]=sized;
        }
      }
    } else {
      const max=o.kind==="NFT" && o.amount==="1"?SENDABLE_MAX:META_MAX;
      if(length(o)>max && o.icon && !/^(https?|ipfs):/.test(o.icon)) {
        const available=max-length({...o,icon:""})-24;
        const small=available>0 && mime(o.icon)!=="image/svg+xml" ? await shrink(o.icon,available):null;
        if(small)o.icon=small;
      }
      if(length(o)>max)throw Error(message("The signed artwork and metadata use {bytes} bytes. The limit is {limit}.",{bytes:length(o),limit:max}));
    }
    return {options:o,notes};
  }
  return {lanes,empty,mintOptions,metadata,length,room,fit,META_MAX,SENDABLE_MAX,ICON};
})();
if(typeof module!=="undefined" && module.exports)module.exports=AtelierStudioModel;
if(typeof window!=="undefined")window.AtelierStudioModel=AtelierStudioModel;
