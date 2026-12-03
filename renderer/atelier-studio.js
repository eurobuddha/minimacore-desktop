"use strict";
// Shared MDS compression and square cover ladders, from statenft-suite/minidapp/app.js.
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


/* Wallet icons are ALWAYS square — wallet tiles are square, and a portrait
 * plate dropped in raw letterboxes into an ugly sliver. Cover-crop center,
 * <=512px, WebP with JPEG fallback, within ICON_BUDGET. */
function squareIconFromImage(img) {
  var side0 = Math.min(img.width, img.height);
  var sx = (img.width - side0) / 2, sy = (img.height - side0) / 2;
  var dims = [512, 400, 320, 240, 180];
  var quals = [0.88, 0.78, 0.68, 0.6];
  for (var d = 0; d < dims.length; d++) {
    var side = Math.min(dims[d], side0) || dims[d];
    var cv = document.createElement("canvas");
    cv.width = side; cv.height = side;
    cv.getContext("2d").drawImage(img, sx, sy, side0, side0, 0, 0, side, side);
    for (var q = 0; q < quals.length; q++) {
      var url = cv.toDataURL("image/webp", quals[q]);
      if (url.indexOf("data:image/webp") !== 0) { url = cv.toDataURL("image/jpeg", quals[q]); }
      var b64 = url.split(",")[1];
      if (b64.length <= ICON_BUDGET) { return b64; }
    }
  }
  return "";
}

function compressIconFile(file, cb) {
  var reader = new FileReader();
  reader.onload = function () {
    var img = new Image();
    img.onload = function () { cb(squareIconFromImage(img)); };
    img.onerror = function () { cb(null); };
    img.src = reader.result;
  };
  reader.onerror=()=>cb(null);
  reader.readAsDataURL(file);
}

function squareIconFromB64(b64, cb) {
  var img = new Image();
  img.onload = function () { cb(squareIconFromImage(img)); };
  img.onerror = function () { cb(""); };
  img.src = b64src(b64);
}

function compressImage(file, budget, cb) {
  var reader = new FileReader();
  reader.onload = function () {
    var img = new Image();
    img.onload = function () {
      // WebP-first (falls back to JPEG when the browser can't encode it),
      // largest dim that fits the budget wins — matches the Android encoder.
      var dims = [1080, 900, 720, 560, 420, 300];
      var quals = [0.88, 0.78, 0.68, 0.6];
      function encodeAt(dim, q) {
        var cv = document.createElement("canvas");
        var scale = Math.min(1, dim / Math.max(img.width, img.height));
        cv.width = Math.max(1, Math.round(img.width * scale));
        cv.height = Math.max(1, Math.round(img.height * scale));
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        var url = cv.toDataURL("image/webp", q);
        if (url.indexOf("data:image/webp") !== 0) { url = cv.toDataURL("image/jpeg", q); }
        return url.split(",")[1];
      }
      for (var d = 0; d < dims.length; d++) {
        for (var i = 0; i < quals.length; i++) {
          var b64 = encodeAt(dims[d], quals[i]);
          if (b64.length <= budget) { cb(b64); return; }
        }
      }
      cb("");
    };
    img.onerror = function () { cb(null); };
    img.src = reader.result;
  };
  reader.onerror=()=>cb(null);
  reader.readAsDataURL(file);
}

/* Re-encode an already-picked raster b64 down to a (possibly newly smaller)
 * budget — the envelope can shrink after images were chosen, and the user's
 * rule is SHRINK, never fail. SVGs cannot be lossy-shrunk: returns null. */
function reshrinkB64(b64, budget, cb) {
  if (!b64) { cb(""); return; }
  if (b64.length <= budget) { cb(b64); return; }
  if (b64Mime(b64) === "image/svg+xml") { cb(null); return; }
  var img = new Image();
  img.onload = function () {
    /* the ladder must reach the floor — a high stop meant "cannot be shrunk"
     * refusals for budgets a smaller rung fits easily (raster always fits) */
    var dims = [1080, 900, 720, 560, 420, 300, 240, 180, 140];
    var quals = [0.85, 0.75, 0.65, 0.55, 0.45, 0.38];
    for (var d = 0; d < dims.length; d++) {
      var s = Math.min(1, dims[d] / Math.max(img.width, img.height));
      for (var q = 0; q < quals.length; q++) {
        var cv = document.createElement("canvas");
        cv.width = Math.max(1, Math.round(img.width * s));
        cv.height = Math.max(1, Math.round(img.height * s));
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        var out = cv.toDataURL("image/jpeg", quals[q]).split(",")[1];
        if (out.length <= budget) { cb(out); return; }
      }
    }
    /* last resort: halve dimensions at floor quality until it fits —
     * "raster always fits" is a law; every slim target relies on it */
    for (var dd = 128; dd >= 16; dd = Math.floor(dd / 2)) {
      var s2 = Math.min(1, dd / Math.max(img.width, img.height));
      var cv2 = document.createElement("canvas");
      cv2.width = Math.max(1, Math.round(img.width * s2));
      cv2.height = Math.max(1, Math.round(img.height * s2));
      cv2.getContext("2d").drawImage(img, 0, 0, cv2.width, cv2.height);
      var out2 = cv2.toDataURL("image/jpeg", 0.35).split(",")[1];
      if (out2.length <= budget) { cb(out2); return; }
    }
    cb(null);
  };
  img.onerror = function () { cb(null); };
  img.src = b64src(b64);
}


  function b64Mime(value) {return b64src(value).slice(5).split(";")[0];}
  const shrink=(value,limit)=>new Promise(resolve=>reshrinkB64(value,limit,resolve));
  const square=value=>new Promise(resolve=>squareIconFromB64(value,resolve));
  async function picked(file,icon=false) {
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
      if(data.length>20000)throw Error("The SVG drawing exceeds the plate room.");
      return btoa(Array.from(data,b=>String.fromCharCode(b)).join(""));
    }
    const result=await new Promise(resolve=>(icon?compressIconFile:compressImage)(file,...(icon?[]:[16000]),resolve));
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
    const view=node("section");view.className="atelier-studio";host.replaceChildren(view);
    const c={view,kind:null,rows:{},pending:[],receipts:{},changed:new Set(),serial:Promise.resolve(),closed:false,working:false};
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
    function field(box,key,id,data,{type="text",choices,min,max,onChange}={}) {
      const l=node("label",I18N.t(key));let input;
      if(choices){input=node("select");for(const [value,label] of choices){const o=node("option",I18N.t(label));o.value=value;input.append(o);}input.value=data[id];}
      else if(type==="textarea"){input=node("textarea");input.value=data[id];}
      else{input=node("input");input.type=type;if(type==="checkbox")input.checked=data[id];else input.value=data[id];}
      if(min!==undefined)input.min=min;if(max!==undefined){if(type==="number")input.max=max;else input.maxLength=max;}
      input.name=id;input.oninput=()=>{data[id]=type==="checkbox"?input.checked:input.value;changed();if(onChange)onChange();else budget();};
      l.append(input);box.append(l);return input;
    }
    const kindLabel=k=>k==="NFT"?"Single NFT":k==="Token"?"Custom token":"Collection";
    function head(title,back) {
      view.replaceChildren();const h=node("header");h.append(node("h2",I18N.t(title)),btn("Back",back));view.append(h,msg);msg.textContent="";
    }
    function shelf() {
      c.kind=null;head("Studio",async()=>{await close();options.onClose?.();});
      const grid=node("div");grid.className="atelier-studio-shelf";view.append(grid);
      for(const k of model.lanes){
        const card=node("article");card.append(btn(kindLabel(k),()=>editor(k)));
        const d=c.rows[k]?.value;if(d){card.append(node("p",d.name||I18N.t("Draft")),btn("Discard draft",async()=>{
          if(!window.confirm(I18N.t("Discard this draft?")))return;await c.flush();c.rows[k].revision=await api.save(options.walletId,k,c.rows[k].revision,null);c.rows[k].value=null;shelf();
        }));}
        grid.append(card);
      }
      for(const [key,lane] of [["Generative","generative"],["Photo Cartoon","photo"],["FILTR","filtr"]])grid.append(btn(key,()=>art(lane)));
      grid.append(btn("Hosting destinations",()=>{c.hosts=window.AtelierHosts.open(view,{app:"atelier",walletId:options.walletId,onClose:()=>{c.hosts.close();c.hosts=null;shelf();}});}));
      for(const p of c.pending){
        const entry=node("article");entry.append(node("strong",p.name),btn("Review pending mint",async()=>{await api.recover(options.walletId,p.id);await refresh();}));view.append(entry);
      }
    }
    async function refresh() {
      const s=await api.read(options.walletId);if(c.closed)return;
      c.rows=s.drafts;c.pending=s.pending;c.receipts=s.receipts;shelf();
    }
    function art(lane) {
      if(!window.AtelierArt)throw Error("The art room is unavailable.");
      const finish=()=>{c.art?.close();c.art=null;};
      c.art=window.AtelierArt.open(view,{lane,walletId:options.walletId,onClose:()=>{finish();shelf();},
        onNft:img=>{finish();const d=row("NFT").value;d.icon=img;d.iconUrl="";changed("NFT");editor("NFT");},
        onCollection:v=>{finish();const d=row("Collection").value;Object.assign(d,{mode:"embed",size:String(v.images.length),images:v.images.slice(),itemtraits:v.traits,icon:v.icon||"",iconUrl:""});changed("Collection");editor("Collection");}});
    }
    let meter=null,tiles=null;
    function budget(){
      if(!meter||!c.kind)return;
      try{const o=model.mintOptions(row(c.kind).value);meter.textContent=I18N.t("Metadata {n} B · image room {room} B",{n:model.length(o),room:o.kind===COLLECTION?Math.max(0,model.room(o)):Math.max(0,(o.kind==="NFT"&&o.amount==="1"?model.SENDABLE_MAX:model.META_MAX)-model.length({...o,icon:""}))});}
      catch(e){meter.textContent=e.message;}
    }
    async function plateRoom(data,index) {
      const single=index===null,original=single?data.icon:data.images[index];
      head("Plate room",()=>editor(c.kind));
      const preview=node("div"),canvas=node("canvas"),image=new Image();
      preview.className="atelier-edit-preview";preview.append(canvas);view.append(preview);
      image.src=images.src(original);await image.decode();
      if(c.closed || !preview.isConnected)return;
      const s=AtelierPlate.settings(), controls=node("div");controls.className="atelier-plate-controls";view.append(controls);
      let box,pending=false;
      const paint=()=>{pending=false;if(canvas.isConnected)box=AtelierPlate.paint(canvas,image,s,480);};
      const queue=()=>{if(!pending){pending=true;requestAnimationFrame(paint);}};
      function recenter(){s.x=0;s.y=0;s.zoom=1;zoom.value="1";queue();}
      function select(label,entries,change) {
        const l=node("label",I18N.t(label)),input=node("select");
        for(const [value,text] of entries){const opt=node("option",I18N.t(text));opt.value=value;input.append(opt);}
        input.onchange=()=>change(input.value);l.append(input);controls.append(l);
      }
      function slider(label,key,min,max,step) {
        const l=node("label",I18N.t(label)),input=node("input");input.type="range";
        Object.assign(input,{min,max,step,value:s[key]});input.oninput=()=>{s[key]=Number(input.value);queue();};
        l.append(input);controls.append(l);return input;
      }
      select("Crop",[[1,"1 : 1"],[.8,"4 : 5"],[0,"Free"]],value=>{s.aspect=Number(value);recenter();});
      select("Look",["None","Noir","Vivid","Warm","Fade"].map(v=>[v,v]),value=>{s.look=value;queue();});
      const zoom=slider("Zoom","zoom",1,8,.05);
      for(const [label,key,min,max] of [["Brightness","brightness",-1,1],["Contrast","contrast",.5,1.5],["Colour","saturation",0,2]])
        slider(label,key,min,max,.01);
      const orient=node("div");orient.className="atelier-plate-actions";controls.append(orient);
      orient.append(btn("Rotate 90 degrees",()=>{s.rotation=(s.rotation+90)%360;recenter();}));
      for(const [label,key] of [["Flip H","flipX"],["Flip V","flipY"]]) {
        const flip=btn(label,()=>{s[key]=!s[key];flip.setAttribute("aria-pressed",String(s[key]));queue();});
        flip.setAttribute("aria-pressed","false");orient.append(flip);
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
      view.append(btn("Apply",async()=>{
        const output=node("canvas");AtelierPlate.paint(output,image,s,1440);
        const encoded=await images.shrink(output.toDataURL("image/jpeg",.95).split(",")[1],16000);
        if(!encoded)throw Error("Could not fit the edited plate.");
        if(c.closed || !preview.isConnected)return;
        if(single)data.icon=encoded;else data.images[index]=encoded;
        changed();editor(c.kind);
      }));
    }
    function pick(parent,label,handler,accept="image/*",multiple=false){
      const l=node("label",I18N.t(label)),input=node("input");input.type="file";input.accept=accept;input.multiple=multiple;
      async function apply(files){if(!files?.length || c.working || c.closed)return;c.working=true;try{await handler(Array.from(files));}catch(e){msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(e):e.message);}finally{c.working=false;input.value="";}}
      input.onchange=()=>apply(input.files);l.ondragover=e=>e.preventDefault();l.ondrop=e=>{e.preventDefault();apply(e.dataTransfer.files);};
      l.className="atelier-file-pick";l.append(input);parent.append(l);
    }
    function pairs(parent,d,key) {
      const traits=key==="traits",items=d[key],box=node("fieldset");box.append(node("legend",I18N.t(traits?"Traits":"Custom fields")));
      function redraw(){while(box.children.length>1)box.lastChild.remove();
        for(const [idx,v] of items.entries()){
          const r=node("div");for(const k of [traits?"trait_type":"key","value"]) {const field=node("input");field.setAttribute("aria-label",I18N.t(k==="value"?"Value":"Name"));field.value=v[k];field.oninput=()=>{v[k]=field.value;changed();budget();};r.append(field);}
          r.append(btn("Remove",()=>{items.splice(idx,1);changed();redraw();}));box.append(r);
        }
        if(items.length<(traits?12:10))box.append(btn(traits?"Add trait":"Add field",()=>{items.push(traits?{trait_type:"",value:""}:{key:"",value:""});changed();redraw();}));
      }redraw();parent.append(box);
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
      const n=Math.min(20,Math.max(2,Number(d.size)||2));tiles=node("div");tiles.className="atelier-proof-sheet";box.append(tiles);
      for(let i=0;i<n;i++){
        const tile=node("article"),v=d.images[i];tile.append(node("strong",I18N.t("Plate {n}",{n:i+1})));
        if(v){const img=node("img");img.src=images.src(v);img.alt=I18N.t("Plate {n}",{n:i+1});tile.append(img);
          if(images.mime(v)!=="image/svg+xml")tile.append(btn("Edit",()=>plateRoom(d,i)));
          tile.append(btn("Clear",()=>{d.images[i]="";delete d.itemtraits[i+1];changed();editor("Collection");}));
        }
        pick(tile,v?"Replace":"Choose image",async files=>{d.images[i]=await images.picked(files[0]);delete d.itemtraits[i+1];changed();editor("Collection");});
        tiles.append(tile);
      }
    }
    function editor(kind) {
      if(c.closed)return;c.kind=kind;const d=row(kind).value;head(kindLabel(kind),async()=>{await c.flush();shelf();});meter=null;
      const layout=node("div"),fields=node("div"),canvas=node("div"),record=node("aside");layout.className="atelier-studio-layout";fields.className="atelier-studio-fields";canvas.className="atelier-studio-proof";record.className="atelier-studio-record";layout.append(fields,canvas,record);view.append(layout);
      field(fields,"Name","name",d,{max:kind===COLLECTION?40:60});field(fields,"Description","description",d,{type:"textarea",max:kind===COLLECTION?200:1000});
      if(kind===COLLECTION) {
        field(fields,"Image mode","mode",d,{choices:[["url","Hosted URLs"],["embed","Embed on-chain"]],onChange:()=>editor(kind)});
        const count=field(fields,"Editions","size",d,{type:"number",min:2,max:20});count.onchange=()=>editor(kind);
        if(d.mode==="url") {
          field(fields,"Base URL","base",d);field(fields,"Extension","ext",d);
          pick(canvas,"Upload plates in edition order",files=>upload(files,d),"image/*",true);
          if(c.receipts.Collection)canvas.append(btn("Restore uploaded base URL",()=>{const r=c.receipts.Collection;Object.assign(d,{base:r.base,ext:r.ext,size:String(r.size)});changed();editor(kind);}));
          const indices=node("div");indices.className="atelier-proof-sheet";canvas.append(indices);
          canvas.append(btn("Preview plates",async()=>{
            if(!d.base.toLowerCase().startsWith("https://"))throw Error("Enter an HTTPS base URL.");
            for(const [i,cell] of Array.from(indices.children).entries()){
              if(c.closed || !cell.isConnected)break;
              const src=await window.mcd.tokenIcon(d.base+(i+1)+d.ext);
              if(src && src.startsWith("data:image/")){const img=node("img");img.src=src;img.alt=I18N.t("Plate {n}",{n:i+1});cell.querySelector("img")?.remove();cell.append(img);}
            }
          }));
          for(let i=0;i<Math.min(20,Number(d.size));i++){const cell=node("article");cell.append(node("strong",I18N.t("Plate {n}",{n:i+1})),node("code",(d.base||"…/")+(i+1)+(d.ext||".jpg")));indices.append(cell);}
        }else proofSheet(d,canvas);
        field(fields,"Automatic web validation","wvauto",d,{type:"checkbox"});
      } else {
        field(fields,kind==="NFT"?"Editions":"Supply","amount",d,{max:20});
        if(kind==="Token"){field(fields,"Decimals","decimals",d,{type:"number",min:0,max:16});field(fields,"Ticker","ticker",d,{max:24});pairs(fields,d,"fields");}
        else {field(fields,"Artist / owner","creator",d,{max:128});pairs(fields,d,"traits");}
      }
      field(fields,kind==="NFT"?"Artwork URL":"Icon URL","iconUrl",d);field(fields,"External URL","external",d);field(fields,"Web-validation URL","webvalidate",d);
      for(const [slot,key] of [["iconUrl",kind==="NFT"?"Host artwork":"Host icon"],...(kind==="Token"?[]:[["external","Host full-resolution artwork"]])]){
        pick(fields,key,async([file])=>{
          if(file.size>60*1024*1024)throw Error("The upload exceeds 60 MB.");
          changed();await c.flush();
          const bytes=new Uint8Array(await file.arrayBuffer());
          d[slot]=await api.uploadAsset(options.walletId,kind,slot,{name:file.name,mime:file.type||"application/octet-stream",bytes});
          changed();editor(kind);
        },slot==="iconUrl"?"image/*":"*/*");
      }
      const media=kind===COLLECTION?record:canvas;
      if(d.icon){const cover=node("img");cover.className="atelier-studio-cover";cover.src=images.src(d.icon);cover.alt=I18N.t("Artwork");media.append(cover);
        if(kind==="NFT"&&images.mime(d.icon)!=="image/svg+xml")media.append(btn("Plate room",()=>plateRoom(d,null)));
        media.append(btn("Clear artwork",()=>{d.icon="";changed();editor(kind);}));
      }
      pick(media,kind==="NFT"?"Choose artwork":"Choose icon",async files=>{d.icon=await images.picked(files[0],kind!=="NFT");d.iconUrl="";changed();editor(kind);});
      record.append(node("h3",I18N.t("Signed record")));meter=node("output");record.append(meter);budget();
      record.append(btn("Save draft",async()=>{changed();await c.flush();msg.textContent=I18N.t("Draft saved");}),btn("Review mint",async()=>{
        changed();await c.flush();
        const {options:fit,notes}=await model.fit(model.mintOptions(d),images);
        const r=await api.mint(options.walletId,kind,c.rows[kind].revision,fit);
        if(r?.cancelled){msg.textContent=I18N.t("Cancelled");return;}
        await refresh();msg.textContent=r.job?I18N.t("Mint job {n} queued",{n:r.job}):I18N.t("Mint submitted");
        if(notes.length)msg.textContent+=" · "+I18N.t(notes.includes("drop")?"Icon removed to fit":"Icon resized to fit");
      }));
      record.lastElementChild.dataset.reviewMint="true";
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
    c.pagehide=()=>c.flush().catch(()=>{});view.addEventListener("keydown",c.keys);window.addEventListener("pagehide",c.pagehide);
    try{await refresh();if(!c.closed && model.lanes.includes(options.lane))editor(options.lane);}
    catch(e){view.replaceChildren(node("p",e.message),btn("Back",options.onClose));}
  }
  return {open,close};
})();
window.AtelierStudio=AtelierStudio;
