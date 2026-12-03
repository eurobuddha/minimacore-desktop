"use strict";
window.SalonEditor = (() => {
  const esc=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const trText=k=>I18N.t(k);
  const button=(id,label,k="")=>'<button type="button" class="sl-btn" data-edit="'+esc(id)+'" data-key="'+esc(k)+'">'+esc(trText(label))+'</button>';
  const field=(name,label,value,area=false)=>'<label>'+esc(trText(label))+(area?'<textarea name="'+esc(name)+'">'+esc(value)+'</textarea>':'<input name="'+esc(name)+'" value="'+esc(value)+'">')+'</label>';
  function open(host,{api,account,newPost=false,onClose}) {
    let active=true,busy=false,error="",assets=null;
    let me=account,draft=structuredClone(me.profile),hosts=[];
    let postMedia=null;
    const collection=(title,rows,fn,action)=>'<fieldset><legend>'+esc(trText(title))+'</legend>'+rows.map((x,i)=>'<div class="sl-editor-row">'+fn(x,i)+button(action,"Remove",i)+'</div>').join("")+'</fieldset>';
    function drawPreview() {
      const target=host.querySelector("[data-salon-preview]");
      if(!target)return;
      const preview={...draft};
      if(draft.newPost || postMedia)preview.posts=[{text:draft.newPost||"",ts:Math.floor(Date.now()/1000),type:postMedia?.type,media:postMedia?.url,src:postMedia?.src},...draft.posts];
      target.innerHTML=SalonView.preview(me,preview);
    }
    function draw() {
      if(!active)return;
      host.innerHTML='<div class="sl-layout sl-edit"><nav class="sl-nav"><h1>'+esc(trText("Edit my page"))+'</h1>'+button("back","Back to my Salon")+'</nav><main class="sl-content"><form data-salon-edit>'+
        '<fieldset><legend>'+esc(trText("Profile"))+'</legend>'+field("name","Display name",draft.name)+field("bio","Bio",draft.bio)+field("about","About",draft.about,true)+
        ["avatar","banner"].map(k=>'<div class="sl-drop" data-salon-drop="'+k+'">'+field(k,k==="avatar"?"Avatar URL":"Banner URL",draft[k])+button("upload",k==="avatar"?"Upload avatar":"Upload banner",k)+'</div>').join("")+field("webvalidate","Web verification URL",draft.webvalidate)+'<label>'+esc(trText("Hosting destination"))+'<select name="hostId"><option value=""></option>'+hosts.map(h=>'<option value="'+esc(h.id)+'" '+(h.id===(draft.hostId||me.hostId)?"selected":"")+'>'+esc(h.label||h.type)+'</option>').join("")+'</select></label></fieldset>' +
        collection("Links",draft.links,(x,i)=>field("label"+i,"Label",x.label)+field("url"+i,"URL",x.url),"unlink")+button("link","Add link")+
        '<div class="sl-drop" data-salon-drop="gallery">'+collection("Gallery",draft.gallery,(x,i)=>field("caption"+i,"Caption",x.caption)+'<small>'+esc(x.url)+'</small>',"ungallery")+
        ["image","video","audio"].map(k=>button("upload",({image:"Add photo",video:"Add video",audio:"Add music"})[k],k)).join("")+'</div>'+
        collection("Posts",draft.posts,(x,i)=>field("post"+i,"Post",x.text,true),"unpost")+field("newPost","New post",draft.newPost||"",true)+
        (postMedia?'<small>'+esc(postMedia.url)+'</small>':"")+["image","video","audio"].map(k=>button("attach",({image:"Attach photo",video:"Attach video",audio:"Attach music"})[k],k)).join("")+button("post","Add post")+
        collection("Showcase",me.profile.nfts,x=>'<strong>'+esc(x.name)+'</strong><div>'+esc(x.tokenid)+'</div>',"unprove")+
        button("assets","Prove a holding")+(assets?assets.map(a=>'<div>'+button("prove",a.name,a.tokenid)+'<small>'+esc(a.tokenid)+'</small></div>').join(""):"")+
        '<div class="sl-actions">'+button("save","Save draft")+(me.announcement && ["submitted","unknown"].includes(me.announcement.stage)?button("beacon","Check publication"):button("publish","Save and publish"))+'</div></form><p class="sl-status" role="status">'+esc(error)+'</p></main><aside class="sl-edit-preview"><h2>'+esc(trText("Preview"))+'</h2><div data-salon-preview inert></div></aside></div>';
      drawPreview();
      if(busy)host.querySelectorAll("button,input,textarea,select").forEach(x=>x.disabled=true);
    }
    function capture() {
      const f=host.querySelector("form");if(!f)return;const input=new FormData(f);
      if(input.get("hostId"))draft.hostId=input.get("hostId");
      for(const k of ["name","bio","about","avatar","banner","webvalidate","newPost"])if(input.has(k))draft[k]=input.get(k);
      draft.links.forEach((row,i)=>{row.label=input.get("label"+i);row.url=input.get("url"+i);});
      draft.gallery.forEach((row,i)=>{row.caption=input.get("caption"+i);});
      draft.posts.forEach((row,i)=>{row.text=input.get("post"+i);});
    }
    function stagePost() {
      if(!draft.newPost && !postMedia)return;
      const record={ts:Math.floor(Date.now()/1000),text:draft.newPost || ""};
      if(postMedia)Object.assign(record,{type:postMedia.type,media:postMedia.url});draft.posts.unshift(record);draft.newPost="";postMedia=null;
    }
    const persist=async()=>{stagePost();me=await api.salon("save",me.wallet,me.revision,draft);draft=structuredClone(me.profile);};
    async function act(op,k,dropped=false) {
      if(!active || busy)return;
      capture();const i=Number(k);
      if(op==="back"){onClose();return;}
      error="";busy=true;draw();
      try{
        if(op==="link")draft.links.push({label:"",url:""});
        if(op==="unlink")draft.links.splice(i,1);
        if(op==="ungallery")draft.gallery.splice(i,1);
        if(op==="unpost")draft.posts.splice(i,1);
        if(op==="post")stagePost();
        if(op==="attach" || op==="upload"){
          const media=dropped?await api.salonUploadDrop(me.wallet,me.revision,k,draft.hostId || me.hostId):await api.salon("upload",me.wallet,me.revision,k,draft.hostId || me.hostId);
          if(media){if(op==="attach")postMedia=media;else if(k==="avatar" || k==="banner"){draft[k]=media.url;draft[k+"Src"]=media.src||"";}else draft.gallery.push({...media,caption:""});}
        }
        if(op==="assets")assets=await api.salon("assetList",me.wallet);
        if(op==="prove" || op==="unprove"){
          const token=op==="prove"?k:me.profile.nfts[i]?.tokenid;await persist();
          me=await api.salon(op,me.wallet,me.revision,token);draft=structuredClone(me.profile);assets=null;
        }
        if(op==="beacon"){me=await api.salon("beaconStatus",me.wallet);error=trText(me.announcement?.stage==="confirmed"?"Published":"No matching receipt yet");}
        if(op==="save" || op==="publish"){
          await persist();
          if(op==="publish"){await api.salon("publish",me.wallet,me.revision);onClose();return;}
          error=trText("Draft saved");
        }
      }catch(e){error=trText(typeof ipcError==="function"?ipcError(e):e.message);}finally{busy=false;draw();}
    };
    host.onclick=e=>{const b=e.target.closest("[data-edit]");if(b)act(b.dataset.edit,b.dataset.key);};
    host.ondragover=e=>{if(e.target.closest("[data-salon-drop]") && e.dataTransfer.types.includes("Files"))e.preventDefault();};
    host.ondrop=e=>{
      const target=e.target.closest("[data-salon-drop]");if(!target)return;e.preventDefault();
      const files=e.dataTransfer.files;
      if(files.length!==1){error=trText("Choose one media file.");draw();return;}
      const file=files[0],slot=target.dataset.salonDrop;
      let kind=slot;
      if(slot==="gallery"){
        if(file.type.startsWith("video/") || /\.(mp4|webm)$/i.test(file.name))kind="video";
        else if(file.type.startsWith("audio/") || /\.(mp3|m4a|wav|ogg)$/i.test(file.name))kind="audio";
        else kind="image";
      }
      act("upload",kind,true);
    };
    host.oninput=e=>{
      if(!e.target.closest("form") || busy)return;
      if(["avatar","banner"].includes(e.target.name))draft[e.target.name+"Src"]="";
      capture();drawPreview();
    };
    host.onchange=async e=>{
      const k=e.target.name;if(!["avatar","banner"].includes(k))return;
      const url=draft[k];try{const src=await api.salon("previewImage",me.wallet,me.revision,url);
        if(active && draft[k]===url){draft[k+"Src"]=src;drawPreview();}
      }catch{}
    };
    function keyboard(e) {
      if(!active || busy || e.isComposing || e.repeat || !(e.ctrlKey || e.metaKey) || e.altKey)return;
      if(["s","enter"].includes(e.key.toLowerCase())){e.preventDefault();host.querySelector("[data-edit=beacon],[data-edit=publish]")?.click();}
      if(e.key.toLowerCase()==="n"){e.preventDefault();host.querySelector("[name=newPost]")?.focus();}
    }
    document.addEventListener("keydown",keyboard);
    host.onsubmit=e=>e.preventDefault();draw();
    if(newPost)host.querySelector("[name=newPost]")?.focus();
    api.slnHosts.list().then(rows=>{if(active&&!busy){const name=document.activeElement?.name;capture();hosts=rows;draw();if(name)host.querySelector("form")?.elements.namedItem(name)?.focus();}}).catch(()=>{});
    return {close(){active=false;document.removeEventListener("keydown",keyboard);host.onclick=host.onsubmit=host.oninput=host.onchange=host.ondragover=host.ondrop=null;}};
  }
  return {open};
})();
