"use strict";
// ImageTools.java and SvgSanitizer.java from the standalone Android Atelier APK.
const AtelierStudioImages=(()=>{
const ICON_BUDGET=6000;
function b64src(b64) {
  try {
    var head = atob(String(b64).slice(0, 24));
    if (head.slice(0, 4) === "RIFF" && head.slice(8, 12) === "WEBP") { return "data:image/webp;base64," + b64; }
    if (head.charCodeAt(0) === 0xFF && head.charCodeAt(1) === 0xD8) { return "data:image/jpeg;base64," + b64; }
    if (head.charCodeAt(0) === 0x89 && head.slice(1, 4) === "PNG") { return "data:image/png;base64," + b64; }
    var t = head.replace(/^\s+/, "").toLowerCase();
    if (t.indexOf("<svg") === 0 || t.indexOf("<?xml") === 0) { return "data:image/svg+xml;base64," + b64; }
  } catch (e) {}
  return "data:image/jpeg;base64," + b64;
}


  // Direct adaptation of ImageTools.compressBitmap and compressIconBitmap.
  function encode(img,budget,icon=false) {
    const dims=icon?[512,400,320,240,180,140,120]:[1080,900,720,560,420,300,240,180,140];
    const qualities=icon?[88,80,72,64,56,48]:[88,78,68,60,50,42];
    const short=Math.min(img.width,img.height);
    const width=icon?short:img.width,height=icon?short:img.height;
    const x=(img.width-width)/2,y=(img.height-height)/2;
    const canvas=document.createElement("canvas"),g=canvas.getContext("2d");
    function attempt(dim,steps){
      const scale=Math.min(1,dim/Math.max(width,height));
      canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
      g.drawImage(img,x,y,width,height,0,0,canvas.width,canvas.height);
      for(const q of steps){
        let out=canvas.toDataURL("image/webp",q/100);
        if(!out.startsWith("data:image/webp;"))out=canvas.toDataURL("image/jpeg",q/100);
        const data=out.split(",")[1];if(data && data.length<=budget)return data;
      }
      return "";
    }
    for(const dimension of dims){const data=attempt(dimension,qualities);if(data)return data;}
    for(let dimension=128;dimension>=16;dimension/=2){const data=attempt(dimension,[40]);if(data)return data;}
    return "";
  }
  async function decoded(url){const img=new Image();img.src=url;await img.decode();return img;}
  function b64Mime(value) {return b64src(value).slice(5).split(";")[0];}
  async function shrink(value,limit) {
    if(!value || value.length<=limit)return value;
    if(b64Mime(value)==="image/svg+xml")return null;
    return encode(await decoded(b64src(value)),limit)||null;
  }
  async function square(value){return encode(await decoded(b64src(value)),ICON_BUDGET,true);}
  async function picked(file,icon=false,budget=16000) {
    if(!file || file.size>24*1024*1024)throw Error("Choose an image smaller than 24 MB.");
    if(file.type==="image/svg+xml" || /\.svg$/i.test(file.name)) {
      if(file.size>300000)throw Error("The SVG file is too large.");
      const text=await file.text();
      if(/<!DOCTYPE|<!ENTITY/i.test(text))throw Error("Choose a drawing without document declarations.");
      const doc=new DOMParser().parseFromString(text,"image/svg+xml"),svg=doc.documentElement;
      if(svg.localName!=="svg" || svg.namespaceURI!=="http://www.w3.org/2000/svg")throw Error("Invalid SVG drawing.");
      // SvgSanitizer.java: preserve local paints and remove active content and external references.
      for(const node of [...doc.getElementsByTagName("*")]) {
        if(["script","foreignobject","style","animate","animatemotion","animatetransform","set"].includes(node.localName.toLowerCase())) {node.remove();continue;}
        for(const attr of [...node.attributes]) {
          if(/^on/i.test(attr.name) || attr.localName==="style" || (attr.localName==="href" && !attr.value.startsWith("#")) || /url\(\s*["']?(?!#)[^)]/i.test(attr.value) && !/^url\(#[\w.-]+\)$/.test(attr.value)) node.removeAttributeNode(attr);
        }
      }
      const data=new TextEncoder().encode(new XMLSerializer().serializeToString(svg));
      const encoded=btoa(Array.from(data,b=>String.fromCharCode(b)).join(""));
      if(encoded.length>(icon?ICON_BUDGET:budget))throw Error("The SVG drawing exceeds the plate room.");
      return encoded;
    }
    const src=URL.createObjectURL(file);let result;
    try{result=encode(await decoded(src),icon?ICON_BUDGET:budget,icon);}finally{URL.revokeObjectURL(src);}
    if(!result)throw Error("The image could not be fitted into the artwork budget.");
    return result;
  }
  return {src:b64src,mime:b64Mime,shrink,square,picked};
})();

const AtelierStudio=(()=>{
  const model=window.AtelierStudioModel,images=AtelierStudioImages;

  const node=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
  let current=null;
  async function close() {
    if(!current)return;
    const c=current;current=null;c.closed=true;c.art?.close();c.hosts?.close();
    c.view.removeEventListener("keydown",c.keys);window.removeEventListener("pagehide",c.pagehide);
    await c.flush();
  }
  const COLLECTION="Collection";
  async function open(host,options) {
    await close();
    const api=window.mcd.atelierStudio,hosts=window.mcd.atlHosts;
    const mount=node("section");mount.className="atelier-studio";host.replaceChildren(mount);
    let view=mount;
    const c={view:mount,kind:null,rows:{},pending:[],receipts:{},changed:new Set(),serial:Promise.resolve(),closed:false,working:false};
    current=c;
    const msg=node("output");msg.setAttribute("aria-live","polite");c.msg=msg;
    c.flush=()=>{
      const run=async()=>{
        while(c.changed.size){
          const kind=c.changed.values().next().value;c.changed.delete(kind);
          const row=c.rows[kind],value=structuredClone(row.value);
          try{row.revision=await api.save(options.walletId,kind,row.revision,value);}
          catch(error){msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(error):error.message);c.changed.add(kind);throw error;}
        }
      };
      c.serial=c.serial.catch(()=>{}).then(run);return c.serial;
    };
    function changed(kind=c.kind) {c.changed.add(kind);c.flush().catch(()=>{});}
    function btn(key,fn) {
      const b=node("button",I18N.t(key));b.type="button";b.onclick=async()=>{
        if(c.working || c.closed)return;
        c.working=true;b.disabled=true;
        try{await fn();}catch(e){msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(e):e.message);}finally{c.working=false;b.disabled=false;}
      };return b;
    }
    function row(kind) {
      c.rows[kind] ||= {revision:"",value:null};
      const r=c.rows[kind];if(!r.value)r.value=model.empty(kind);return r;
    }
    function field(box,key,id,data,{type="text",choices,min,max,onChange,hint=""}={}) {
      const l=node("label");l.className="as-field";l.append(node("span",I18N.t(key)));let input;
      if(choices){input=node("select");for(const [value,label] of choices){const o=node("option",I18N.t(label));o.value=value;input.append(o);}input.value=data[id];}
      else if(type==="textarea"){input=node("textarea");input.value=data[id];}
      else{input=node("input");input.type=type;if(type==="checkbox")input.checked=data[id];else input.value=data[id];}
      if(min!==undefined)input.min=min;if(max!==undefined){if(type==="number")input.max=max;else input.maxLength=max;}
      if(hint)input.placeholder=I18N.t(hint);input.name=id;input.oninput=()=>{data[id]=type==="checkbox"?input.checked:input.value;changed();if(onChange)onChange();else budget();};
      l.append(input);box.append(l);return input;
    }
    const section=(box,text)=>{const h=node("h3",I18N.t(text));h.className="as-kicker";box.append(h);return h;};
    function note(box,text){const p=node("p",I18N.t(text));p.className="as-note";box.append(p);return p;}
    function head(title,back) {
      view=window.AtelierGallery.frame(mount,{title:I18N.t(title),active:back?null:"studio",back,
        onGallery:async()=>{await close();(options.onGallery||options.onClose)?.();},
        onStudio:async()=>{await c.flush();shelf();},onManage:async()=>{await close();options.onManage?.();}});
      view.classList.add("as-body");view.append(msg);msg.textContent="";
    }
    function shelf() {
      c.kind=null;head("Studio");
      const cards=[
        ["StateNFT Collection","2–20 editions sharing one tokenid. Sealed per-coin identities, resumable mint engine, locked contract.","Engine",()=>editor("Collection")],
        ["Single NFT","A classic Minima NFT — 1/1 or small edition. Renders in every wallet.","",()=>editor("NFT")],
        ["Custom Token","A fungible token — name, ticker, supply, decimals, icon.","",()=>editor("Token")],
        ["Generative Collection","18 on-chain SVG style packs — Mandala to Panda Punks. Deterministic from a seed, rarity sliders, traits auto-filled.","artBox",()=>art("generative")],
        ["FILTR — image editor","Crop, rotate, erase; 15 filter effects, presets, comic bubbles and text. Save, or send straight into a mint.","filtr",()=>art("filtr")]
      ];
      for(const [index,[title,description,badge,action]] of cards.entries()){
        const card=btn(title,action);card.className="as-launch";card.replaceChildren();
        const no=node("small","№ "+(index+1)),row=node("span"),name=node("strong",I18N.t(title));
        no.className="as-lot";row.className="as-card-title";row.append(name);
        if(badge){const stamp=node("span",I18N.t(badge));stamp.className="as-stamp";row.append(stamp);}
        card.append(no,row);note(card,description);view.append(card);
      }
      const drafts=model.lanes.filter(kind=>{
        const d=c.rows[kind]?.value;
        return d && (d.name.trim() || d.icon || d.images.some(Boolean) || d.traits.length || d.fields.length);
      });
      if(drafts.length)section(view,"Drafts on the bench");
      for(const kind of drafts){
        const entry=node("article"),info=node("div"),d=c.rows[kind].value;entry.className="as-draft-row";
        info.append(node("small",I18N.t("{kind} draft",{kind:I18N.t(kind)})),node("strong",d.name.trim()||I18N.t("Untitled")));
        const remove=btn("×",async()=>{
          if(!window.confirm(I18N.t("Discard this draft?")))return;
          await c.flush();c.rows[kind].revision=await api.save(options.walletId,kind,c.rows[kind].revision,null);c.rows[kind].value=null;shelf();
        });remove.setAttribute("aria-label",I18N.t("Discard draft"));
        entry.append(info,btn("Resume",()=>editor(kind)),remove);view.append(entry);
      }
      for(const p of c.pending){
        const entry=node("article");entry.className="as-draft-row";entry.append(node("strong",p.name),btn("Review pending mint",async()=>{await api.recover(options.walletId,p.id);await refresh();}));view.append(entry);
      }
    }
    async function refresh() {
      const [s,destinations]=await Promise.all([api.read(options.walletId),hosts.list()]);if(c.closed)return;
      c.rows=s.drafts;c.pending=s.pending;c.receipts=s.receipts;c.destination=destinations.find(r=>r.def);shelf();
    }
    function art(lane) {
      if(!window.AtelierArt)throw Error("The art room is unavailable.");
      const finish=()=>{c.art?.close();c.art=null;};
      let content;
      function roomFrame(mode){
        if(mode==="filtr"){
          const body=node("div");body.className="as-filtr-frame";mount.replaceChildren(body);
          const back=btn("‹",()=>{finish();shelf();});back.setAttribute("aria-label",I18N.t("Back"));body.append(back);
          content=node("div");body.append(content);
        }else{
          head("Generative",()=>{finish();shelf();});view.classList.add("as-art-main");content=node("div");view.append(content);
        }
      }
      roomFrame(lane);
      c.art=window.AtelierArt.open(content,{lane,onLane:mode=>{
        if(mode!=="photo" && mode!=="generative")return;
        if(!mount.querySelector(".as-filtr-frame"))return;
        // Moving a live iframe destroys its isolated realm. Keep it mounted; add only the native bar.
        const wrapper=content.parentElement;wrapper.classList.add("as-filtr-photo");wrapper.firstElementChild.setAttribute("aria-label",I18N.t("Back"));
        const title=node("strong",I18N.t("Generative"));title.className="as-photo-title";wrapper.insertBefore(title,content);
      },walletId:options.walletId,onClose:()=>{finish();shelf();},
        onNft:img=>{finish();const d=row("NFT").value;d.icon=img;d.nftSource="embed";d.iconUrl="";changed("NFT");editor("NFT");},
        onCollection:v=>{finish();const d=row("Collection").value;Object.assign(d,{mode:"embed",size:String(v.images.length),images:v.images.slice(),itemtraits:v.traits,icon:v.icon||"",iconUrl:""});changed("Collection");editor("Collection");}});
    }
    let meter=null;
    function budget(){
      if(!meter||!c.kind)return;
      try{const o=model.mintOptions(row(c.kind).value);
        if(c.record){
          const meta=model.metadata({...o,name:o.name||I18N.t(c.kind==="NFT"?"Untitled":"Unnamed")});
          if(typeof meta.url==="string" && meta.url.startsWith("<artimage>"))meta.url="<artimage>"+o.icon.length+" chars";
          c.record.textContent=JSON.stringify(meta,null,2);
        }
        if(c.previewName){c.previewName.textContent=o.name||I18N.t("Untitled");c.previewEdition.textContent="ed. "+(o.amount||"1")+(o.creator?" · "+o.creator:"")+(o.attributes?.length?" · "+I18N.t("{n} traits",{n:o.attributes.length}):"");}
        meter.textContent=I18N.t("Metadata {n} B · image room {room} B",{n:model.length(o),room:o.kind===COLLECTION?Math.max(0,model.room(o)):Math.max(0,(o.kind==="NFT"&&o.amount==="1"?model.SENDABLE_MAX:model.META_MAX)-model.length({...o,icon:""}))});}
      catch(e){meter.textContent=e.message;}
    }
    async function plateRoom(data,index) {
      const single=index===null,original=single?data.icon:data.images[index];
      mount.replaceChildren();view=node("section");view.className="as-plate-room";mount.append(view);
      const bar=node("div");bar.className="as-plate-bar";bar.append(btn("Cancel",()=>editor(c.kind)),node("strong",I18N.t("The plate room")));view.append(bar,msg);
      const preview=node("div"),canvas=node("canvas"),image=new Image();
      preview.className="atelier-edit-preview";preview.append(canvas);view.append(preview);
      image.src=images.src(original);await image.decode();
      if(c.closed || !preview.isConnected)return;
      const s=AtelierPlate.settings(), controls=node("div");controls.className="atelier-plate-controls";view.append(controls);
      let box,pending=false;
      const paint=()=>{pending=false;if(canvas.isConnected)box=AtelierPlate.paint(canvas,image,s,480);};
      const queue=()=>{if(!pending){pending=true;requestAnimationFrame(paint);}};
      function recenter(){s.x=0;s.y=0;s.zoom=1;zoom.value="1";queue();}
      function strip(entries,selected,change) {
        const r=node("div");r.className="as-plate-strip";controls.append(r);
        for(const [value,text] of entries){
          const b=btn(text,()=>{for(const chip of r.querySelectorAll("[aria-pressed]"))chip.setAttribute("aria-pressed","false");b.setAttribute("aria-pressed","true");change(value);});
          b.setAttribute("aria-pressed",String(value===selected));r.append(b);
        }
        return r;
      }
      function slider(box,label,key,min,max,step) {
        const l=node("label",I18N.t(label)),input=node("input");input.type="range";input.setAttribute("aria-label",I18N.t(label));
        Object.assign(input,{min,max,step,value:s[key]});input.oninput=()=>{s[key]=Number(input.value);queue();};
        l.append(input);box.append(l);return input;
      }
      const crop=strip([[1,"1 : 1"],[.8,"4 : 5"],[0,"Free"]],1,value=>{s.aspect=value;recenter();});
      crop.append(btn("⟳ 90°",()=>{s.rotation=(s.rotation+90)%360;recenter();}));
      strip(["None","Noir","Vivid","Warm","Fade"].map(v=>[v,v]),"None",v=>{s.look=v;queue();});
      for(const [label,key,min,max] of [["Bright","brightness",-1,1],["Contrast","contrast",.5,1.5],["Colour","saturation",0,2]])
        slider(controls,label,key,min,max,.01);
      const more=node("details");more.append(node("summary",I18N.t("More options")));controls.append(more);
      const zoom=slider(more,"Zoom","zoom",1,8,.05);
      for(const [text,key] of [["Flip H","flipX"],["Flip V","flipY"]]){
        const flip=btn(text,()=>{s[key]=!s[key];flip.setAttribute("aria-pressed",String(s[key]));queue();});flip.setAttribute("aria-pressed","false");more.append(flip);
      }
      let drag=null;
      const clamp=v=>Math.max(-1,Math.min(1,v));
      canvas.tabIndex=0;canvas.setAttribute("aria-label",I18N.t("Pan crop"));
      canvas.onpointerdown=e=>{drag={x:e.clientX,y:e.clientY,id:e.pointerId};canvas.setPointerCapture(e.pointerId);};
      canvas.onpointermove=e=>{
        if(!drag || drag.id!==e.pointerId || !box)return;
        if(box.travelX)s.x=clamp(s.x-2*(e.clientX-drag.x)*box.w/(canvas.clientWidth*box.travelX));
        if(box.travelY)s.y=clamp(s.y-2*(e.clientY-drag.y)*box.h/(canvas.clientHeight*box.travelY));
        drag.x=e.clientX;drag.y=e.clientY;queue();
      };
      canvas.onlostpointercapture=()=>{drag=null;};
      canvas.onkeydown=e=>{
        const delta={ArrowLeft:[-.1,0],ArrowRight:[.1,0],ArrowUp:[0,-.1],ArrowDown:[0,.1]}[e.key];
        if(delta){e.preventDefault();s.x=clamp(s.x+delta[0]);s.y=clamp(s.y+delta[1]);queue();}
      };
      canvas.onwheel=e=>{e.preventDefault();s.zoom=Math.max(1,Math.min(8,s.zoom*(e.deltaY<0?1.1:1/1.1)));zoom.value=String(s.zoom);queue();};
      paint();
      bar.append(btn("Seal crop",async()=>{
        const output=node("canvas");AtelierPlate.paint(output,image,s,1440);
        const encoded=await images.shrink(output.toDataURL("image/jpeg",.95).split(",")[1],single?9000:16000);
        if(!encoded)throw Error("Could not fit the edited plate.");
        if(c.closed || !preview.isConnected)return;
        if(single)data.icon=encoded;else data.images[index]=encoded;
        changed();editor(c.kind);
      }));
    }
    function pick(parent,label,handler,accept="image/*",multiple=false){
      const l=node("label",I18N.t(label)),input=node("input");input.type="file";input.setAttribute("aria-label",I18N.t(label));input.accept=accept;input.multiple=multiple;
      async function apply(files){if(!files?.length || c.working || c.closed)return;c.working=true;try{await handler(Array.from(files));}catch(e){msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(e):e.message);}finally{c.working=false;input.value="";}}
      input.onchange=()=>apply(input.files);l.ondragover=e=>e.preventDefault();l.ondrop=e=>{e.preventDefault();apply(e.dataTransfer.files);};
      l.className="atelier-file-pick";l.append(input);parent.append(l);return l;
    }
    function pairs(parent,d,key) {
      const isTrait=key==="traits",items=d[key],leftKey=isTrait?"trait_type":"key",cap=isTrait?12:10;
      const group=node("section");group.className="as-pairs";parent.append(group);
      function draw(){
        group.replaceChildren();
        const heading=section(group,isTrait?"Traits":"Custom record fields");heading.append(node("small",String(items.length)));
        for(const [i,item] of items.entries()){
          const r=node("div");r.className="as-pair";
          const remove=btn("×",()=>{items.splice(i,1);changed();draw();budget();});remove.setAttribute("aria-label",I18N.t("Remove"));
          r.append(node("small",item[leftKey]),node("strong",item.value),remove);group.append(r);
        }
        const row=node("div");row.className="as-new-pair";
        for(const [id,hint] of [["pairName",isTrait?"Trait — e.g. District":"Field — e.g. website"],["pairValue",isTrait?"Value — e.g. Rive Gauche":"Value"]]){
          const input=node("input");input.placeholder=I18N.t(hint);input.setAttribute("aria-label",input.placeholder);input.value=d[id]||"";
          input.maxLength=id==="pairName"?100:512;input.oninput=()=>{d[id]=input.value;changed();};row.append(input);
        }
        const add=btn("+",()=>{
          const name=(d.pairName||"").trim(),value=(d.pairValue||"").trim();
          if(!name||!value)throw Error(isTrait?"Both trait and value needed":"Both field and value needed");
          if(items.length>=cap)throw Error(isTrait?"12 traits maximum":"10 custom fields maximum");
          if(!isTrait)model.mintOptions({...d,fields:[...items,{key:name,value}]});
          items.push({[leftKey]:name,value});d.pairName="";d.pairValue="";changed();draw();budget();
        });
        add.setAttribute("aria-label",I18N.t(isTrait?"Add trait":"Add field"));row.append(add);group.append(row);
      }draw();
    }
    async function upload(files,d) {
      const n=Number(d.size);if(files.length!==n || n<2 || n>20)throw Error("Choose one file per plate in edition order.");
      if(files.reduce((sum,f)=>sum+f.size,0)>60*1024*1024)throw Error("The upload batch is too large.");
      const profiles=await hosts.list(),p=profiles.find(r=>r.def);if(!p)throw Error("Add a hosting destination first.");
      const ext=/\.[a-z0-9]{1,10}$/i.exec(files[0].name)?.[0].toLowerCase();
      if(!ext || files.some(f=>!f.name.toLowerCase().endsWith(ext)||!f.type.startsWith("image/")))throw Error("All plates need the same image format.");
      const slug=String(d.name||"x").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").slice(0,40).replace(/^-|-$/g,"")||"x";
      const tokens={collection:slug,name:slug,ts:Math.floor(Date.now()/1000).toString(36),rand:crypto.randomUUID().slice(0,4),ext};
      const dir=(p.dirTemplate||"atelier/{collection}-{ts}").replace(/\{(collection|name|ts|rand|ext)\}/g,(_,k)=>tokens[k]);
      const entries=await Promise.all(files.map(async (f,i)=>({relPath:dir+"/"+(i+1)+ext,bytes:new Uint8Array(await f.arrayBuffer()),mime:f.type})));
      const receipt=await api.upload(options.walletId,p.id,dir,entries);c.receipts.Collection=receipt;d.base=receipt.base;d.ext=receipt.ext;changed();editor("Collection");
    }
    function proofSheet(d,box) {
      const count=Math.min(20,Math.max(2,Number(d.size)||12));
      const reset=()=>editor(COLLECTION);
      box.append(btn("Update image slots",reset));
      pick(box,"Choose images",async files=>{
        const batch=files.slice(0,count);
        const values=[];
        for(const file of batch)values.push(await images.picked(file));
        values.forEach((value,i)=>{d.images[i]=value;delete d.itemtraits[i+1];});
        changed();reset();
      },"image/*",true).classList.add("as-primary");
      if(d.images.some(Boolean))box.append(btn("Reset all plates",()=>{
        if(!window.confirm(I18N.t("Clear every chosen image? The collection details stay — you just pick fresh images.")))return;
        d.images=[];d.itemtraits={};changed();reset();
      }));
      const title=section(box,"Proof sheet — what gets sealed · tap a plate to edit, replace or clear");title.classList.add("as-lot");
      const grid=node("div");grid.className="atelier-proof-sheet";box.append(grid);
      for(let i=0;i<count;i++){
        const image=d.images[i];
        const replace=async files=>{d.images[i]=await images.picked(files[0]);delete d.itemtraits[i+1];changed();reset();};
        const cell=node("div");cell.className="as-slot";grid.append(cell);
        if(image){
          cell.classList.add("as-filled");
          const art=node("img");art.src=images.src(image);art.alt="";cell.append(art);
          const choose=btn("Plate {n}",()=>{
            const dlg=node("dialog");dlg.className="as-slot-dialog";view.append(dlg);
            const exit=()=>{dlg.close();dlg.remove();choose.focus();};
            dlg.append(node("strong",I18N.t("Plate {n}",{n:i+1})));
            if(images.mime(image)!=="image/svg+xml")dlg.append(btn("Edit",()=>{exit();return plateRoom(d,i);}));
            pick(dlg,"Replace",async files=>{exit();await replace(files);});
            dlg.append(btn("Clear",()=>{exit();d.images[i]="";delete d.itemtraits[i+1];changed();reset();}),btn("Cancel",exit));
            dlg.addEventListener("close",()=>dlg.remove(),{once:true});dlg.showModal();
          });
          choose.textContent="";choose.setAttribute("aria-label",I18N.t("Plate {n}",{n:i+1}));cell.append(choose);
        }else{
          const art=node("img");art.src=AtelierGallery.identicon("slot"+i);art.alt="";cell.append(art);pick(cell,"Choose image",replace);
        }
        const stamp=node("span",String(i+1).padStart(2,"0")+(image?" ⟳":" +"));stamp.className="as-slot-number";cell.append(stamp);
      }
    }
    function choices(box,title,entries,value,change) {
      section(box,title);const modes=node("div");modes.className="as-choices";box.append(modes);
      for(const [id,label] of entries){const b=btn(label,()=>change(id));b.setAttribute("aria-pressed",String(id===value));modes.append(b);}
    }
    function embeddedIcon(box,d,caption) {
      const line=node("div");line.className="as-icon-row";box.append(line);
      if(d.icon){const img=node("img");img.src=images.src(d.icon);img.alt="";line.append(img);}
      pick(line,d.icon?"Replace icon image":"Upload icon image",async files=>{d.icon=await images.picked(files[0],true);changed();editor(c.kind);});
      if(d.icon){const del=btn("×",()=>{d.icon="";changed();editor(c.kind);});del.setAttribute("aria-label",I18N.t("Clear artwork"));line.append(del);}
      note(box,caption);
    }
    function uploadControl(box,key,handler,accept="image/*",multiple=false) {
      if(c.destination){const upload=pick(box,key,handler,accept,multiple);upload.classList.add("as-host-upload");return;}
      const setup=btn("Set up hosting in Manage → Hosting",async()=>{
        const kind=c.kind;await c.flush();
        c.hosts=window.AtelierHosts.open(mount,{app:"atelier",walletId:options.walletId,onManage:async()=>{await close();options.onManage?.();},onClose:async()=>{
          c.hosts?.close();c.hosts=null;const dest=await hosts.list();if(c.closed)return;c.destination=dest.find(x=>x.def);editor(kind);
        }});
      });setup.className="as-host-upload";box.append(setup);
    }
    function hosted(box,d,slot,title,accept) {
      uploadControl(box,title,async([file])=>{
        if(file.size>60*1024*1024)throw Error("The upload exceeds 60 MB.");
        const kind=c.kind;changed();await c.flush();
        const bytes=new Uint8Array(await file.arrayBuffer());
        d[slot]=await api.uploadAsset(options.walletId,kind,slot,{name:file.name,mime:file.type||"application/octet-stream",bytes});
        changed(kind);if(!c.closed)editor(kind);
      },accept);
    }
    function collection(box,d) {
      field(box,"Name","name",d,{max:40,hint:"Trois Jours à Paris"});
      field(box,"Description","description",d,{max:200,hint:"Optional, 0–200 characters"});
      field(box,"Editions (2–20)","size",d,{min:2,max:20,type:"number",hint:"12"});
      choices(box,"Image source",[["url","Hosted URLs"],["embed","Embed on-chain"]],d.mode,mode=>{d.mode=mode;changed();editor(COLLECTION);});
      if(d.mode==="embed")proofSheet(d,box);
      else{
        field(box,"Base URL","base",d,{hint:"https://…/collection/"});
        field(box,"Extension","ext",d,{hint:".jpg"});
        const receipt=c.receipts.Collection;
        if(receipt && d.base!==receipt.base){
          box.append(btn("Restore uploaded base URL",()=>{Object.assign(d,{base:receipt.base,ext:receipt.ext,size:String(receipt.size)});changed();editor(COLLECTION);}));
          note(box,I18N.t("Uploaded plates live at: {url}",{url:receipt.base+"1"+receipt.ext}));
        }
        uploadControl(box,"Upload plates to hosting → auto-fill base URL",files=>upload(files,d),"image/*",true);
      }
      field(box,"Icon URL (optional)","iconUrl",d,{hint:"https://…/icon.png — wallets show this"});
      hosted(box,d,"iconUrl","Upload an icon photo to hosting");
      embeddedIcon(box,d,"Or embed a wallet icon (first plate is used if neither is set)");
      field(box,"External URL (optional)","external",d,{hint:"https://…"});
      hosted(box,d,"external","Upload full-res photo to hosting","*/*");
      field(box,"Web validate URL (optional)","webvalidate",d,{hint:"https://…/validate"});
      note(box,"The validation doc must contain the tokenid, which only exists after minting — so a missing doc never blocks the mint; it just isn't validated until the doc is live.");
      if(c.destination && ["sftp","webdav","github"].includes(c.destination.type)){
        const toggle=field(box,"Auto-create the validation doc on my hosting after mint (writes the tokenid for you — overrides the URL above)","wvauto",d,{type:"checkbox",
          onChange:()=>{if(d.wvauto){d.webvalidate="";changed();}editor(COLLECTION);}});
        toggle.parentElement.classList.add("as-check");
      }
    }
    function token(box,d) {
      field(box,"Name","name",d,{max:40,hint:"EuroBuddha Coin"});
      field(box,"Ticker","ticker",d,{max:24,hint:"EUROB"});
      field(box,"Total supply","amount",d,{max:20,hint:"1000000"});
      field(box,"Decimals (0–16)","decimals",d,{type:"number",min:0,max:16,hint:"0"});
      field(box,"Description (optional)","description",d,{max:1000});
      field(box,"Icon URL (optional)","iconUrl",d,{hint:"https://…/icon.png"});
      hosted(box,d,"iconUrl","Upload an icon photo to hosting");
      embeddedIcon(box,d,"Wallet icon — hosted URL above beats an upload");
      pairs(box,d,"fields");
      section(box,"The record");
      c.record=node("pre");c.record.className="as-record";box.append(c.record);
      const warn=node("aside");warn.className="as-warn";warn.append(node("strong",I18N.t("Supply is permanent")));
      note(warn,"Total supply and decimals cannot be changed after minting.");box.append(warn);
    }
    function nft(box,d) {
      const mode=d.nftSource || (d.iconUrl?"url":"embed");
      choices(box,"Artwork",[["embed","Embed image"],["url","Hosted URL"]],mode,k=>{d.nftSource=k;changed();editor("NFT");});
      if(mode==="embed"){
        const plate=pick(box,"Choose artwork",async files=>{d.icon=await images.picked(files[0],false,9000);d.nftSource="embed";changed();editor("NFT");});
        plate.classList.add("as-nft-plate");plate.firstChild.remove();
        const art=node("img");art.src=d.icon?images.src(d.icon):AtelierGallery.identicon("nftdraft");art.alt="";plate.prepend(art);
        note(box,d.icon?"Tap to replace. This exact image is sealed on-chain.":"Tap the plate to choose an image.");
        if(d.icon && images.mime(d.icon)==="image/svg+xml")note(box,"Vector plate — sealed as SVG, razor-sharp at every size.");
        else if(d.icon)box.append(btn("Open the plate room — crop · rotate · tone",()=>plateRoom(d,null)));
      }else{
        field(box,"Image URL","iconUrl",d,{hint:"https://… or ipfs://…"});
        hosted(box,d,"iconUrl","Upload artwork to hosting");
      }
      field(box,"Title","name",d,{max:60,hint:"Nocturne 04"});
      field(box,"Description","description",d,{max:1000,hint:"Optional"});
      field(box,"Artist / owner","creator",d,{max:128,hint:"Your name in the record"});
      field(box,"Editions","amount",d,{max:20,hint:"1"});
      field(box,"External URL (optional)","external",d,{hint:"https://…"});
      hosted(box,d,"external","Upload full-res photo to hosting","*/*");
      field(box,"Web validate URL (optional)","webvalidate",d,{hint:"https://…/validate"});
      const sig=node("span",I18N.t("Signed as creator ✓ — always"));sig.className="as-signed";box.append(sig);
      pairs(box,d,"traits");section(box,"Before the seal");
      const summary=node("div");summary.className="as-before-seal";
      const image=node("img");image.alt="";image.src=mode==="embed"&&d.icon?images.src(d.icon):AtelierGallery.identicon("nftdraft");
      if(mode==="url"&&d.iconUrl)window.mcd.tokenIcon(d.iconUrl).then(src=>{if(image.isConnected && /^data:image\//.test(src||""))image.src=src;}).catch(()=>{});
      const lines=node("div");c.previewName=node("strong");c.previewEdition=node("small");lines.append(c.previewName,c.previewEdition);
      summary.append(image,lines,node("b","NFT"));box.append(summary);
      c.record=node("pre");c.record.className="as-record";box.append(c.record);
    }
    function editor(kind) {
      if(c.closed)return;
      c.kind=kind;const d=row(kind).value;
      head(({Collection:"New Collection",NFT:"New NFT",Token:"New Token"})[kind],async()=>{await c.flush();shelf();});
      const form=node("div");form.className="as-form";view.append(form);
      meter=null;c.record=c.previewName=c.previewEdition=null;
      if(kind===COLLECTION)collection(form,d);else if(kind==="NFT")nft(form,d);else token(form,d);
      const mint=btn(({Collection:"Mint collection",NFT:"Seal this NFT",Token:"Mint token"})[kind],async()=>{
        changed();await c.flush();
        const {options:fit,notes}=await model.fit(model.mintOptions(d),images);
        const r=await api.mint(options.walletId,kind,c.rows[kind].revision,fit);
        if(r?.cancelled){msg.textContent=I18N.t("Cancelled");return;}
        await refresh();msg.textContent=r.job?I18N.t("Mint job {n} queued",{n:r.job}):I18N.t("Mint submitted");
        if(notes.length)msg.textContent+=" · "+I18N.t(notes.includes("drop")?"Icon removed to fit":"Icon resized to fit");
      });
      mint.className="as-primary";mint.dataset.reviewMint="true";form.append(mint);
      if(kind===COLLECTION)note(form,"The engine runs create → gather → split → stamp while the app is open, and resumes if interrupted.");
      const extra=node("details");extra.className="as-extra";extra.append(node("summary",I18N.t("More options")));
      if(kind==="Token"){field(extra,"External URL","external",d,{hint:"https://…"});field(extra,"Web-validation URL","webvalidate",d,{hint:"https://…/validate"});}
      if(kind===COLLECTION && d.mode==="url"){
        const previews=node("div");previews.className="as-hosted-preview";
        extra.append(btn("Preview plates",async()=>{
          previews.replaceChildren();
          if(!d.base.toLowerCase().startsWith("https://"))throw Error("Enter an HTTPS base URL.");
          const urls=Array.from({length:Math.min(20,Math.max(0,Number(d.size)||0))},(_,i)=>d.base+(i+1)+d.ext);
          for(const [i,url] of urls.entries()){
            if(c.closed || !previews.isConnected)break;
            const item=node("figure"),caption=node("figcaption",I18N.t("Plate {n}",{n:i+1}));item.append(caption);previews.append(item);
            const src=await window.mcd.tokenIcon(url);
            if(src?.startsWith("data:image/")){const image=node("img");image.src=src;image.alt="";item.prepend(image);}
          }
        }),previews);
      }
      extra.append(btn("Save draft",async()=>{changed();await c.flush();msg.textContent=I18N.t("Draft saved");}));
      meter=node("output");extra.append(meter);form.append(extra);budget();
    }
    c.keys=e=>{
      if (!(e.metaKey||e.ctrlKey) || e.repeat || document.querySelector("dialog[open],#confirmOv")) return;
      if (e.key.toLowerCase()==="s" && c.kind) {
        e.preventDefault();changed();c.flush().catch(error=>{msg.textContent=error.message;});
      }
      if (e.key==="Enter") {
        const review=view.querySelector("[data-review-mint]");
        if(review && !review.disabled){e.preventDefault();review.click();}
      }
    };
    c.pagehide=()=>c.flush().catch(()=>{});mount.addEventListener("keydown",c.keys);window.addEventListener("pagehide",c.pagehide);
    try{await refresh();if(!c.closed && model.lanes.includes(options.lane))editor(options.lane);}
    catch(e){view.replaceChildren(node("p",e.message),btn("Back",options.onClose));}
  }
  return {open,close};
})();
window.AtelierStudio=AtelierStudio;
