"use strict";
window.SalonEditor = (() => {
  const esc=x=>String(x??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const trText=k=>I18N.t(k);
  const button=(id,label,k="")=>'<button type="button" class="sl-btn" data-edit="'+esc(id)+'" data-key="'+esc(k)+'">'+esc(trText(label))+'</button>';
  const field=(name,label,value,area=false)=>'<label>'+esc(trText(label))+(area?'<textarea name="'+esc(name)+'">'+esc(value)+'</textarea>':'<input name="'+esc(name)+'" value="'+esc(value)+'">')+'</label>';
  function open(host,{api,account,onClose}) {
    let active=true,busy=false,error="",assets=null;
    let me=account,draft=structuredClone(me.profile),hosts=[];
    let postMedia=null;
    const collection=(title,rows,fn,action)=>'<fieldset><legend>'+esc(trText(title))+'</legend>'+rows.map((x,i)=>'<div class="sl-editor-row">'+fn(x,i)+button(action,"Remove",i)+'</div>').join("")+'</fieldset>';
    function draw() {
      if(!active)return;
      host.innerHTML='<div class="sl-layout"><nav class="sl-nav"><h1>'+esc(trText("Edit my page"))+'</h1>'+button("back","Back to my Salon")+'</nav><main class="sl-content"><form data-salon-edit>'+
        '<fieldset><legend>'+esc(trText("Profile"))+'</legend>'+field("name","Display name",draft.name)+field("bio","Bio",draft.bio)+field("about","About",draft.about,true)+
        ["avatar","banner"].map(k=>field(k,k==="avatar"?"Avatar URL":"Banner URL",draft[k])+button("upload",k==="avatar"?"Upload avatar":"Upload banner",k)).join("")+field("webvalidate","Web verification URL",draft.webvalidate)+'<label>'+esc(trText("Hosting destination"))+'<select name="hostId"><option value=""></option>'+hosts.map(h=>'<option value="'+esc(h.id)+'" '+(h.id===(draft.hostId||me.hostId)?"selected":"")+'>'+esc(h.label||h.type)+'</option>').join("")+'</select></label></fieldset>' +
        collection("Links",draft.links,(x,i)=>field("label"+i,"Label",x.label)+field("url"+i,"URL",x.url),"unlink")+button("link","Add link")+
        collection("Gallery",draft.gallery,(x,i)=>field("caption"+i,"Caption",x.caption)+'<small>'+esc(x.url)+'</small>',"ungallery")+
        ["image","video","audio"].map(k=>button("upload",({image:"Add photo",video:"Add video",audio:"Add music"})[k],k)).join("")+
        collection("Posts",draft.posts,(x,i)=>field("post"+i,"Post",x.text,true),"unpost")+field("newPost","New post",draft.newPost||"",true)+
        (postMedia?'<small>'+esc(postMedia.url)+'</small>':"")+["image","video","audio"].map(k=>button("attach",({image:"Attach photo",video:"Attach video",audio:"Attach music"})[k],k)).join("")+button("post","Add post")+
        collection("Showcase",me.profile.nfts,x=>'<strong>'+esc(x.name)+'</strong><div>'+esc(x.tokenid)+'</div>',"unprove")+
        button("assets","Prove a holding")+(assets?assets.map(a=>'<div>'+button("prove",a.name,a.tokenid)+'<small>'+esc(a.tokenid)+'</small></div>').join(""):"")+
        '<div class="sl-actions">'+button("save","Save draft")+(me.announcement && ["submitted","unknown"].includes(me.announcement.stage)?button("beacon","Check publication"):button("publish","Save and publish"))+'</div></form><p class="sl-status" role="status">'+esc(error)+'</p></main></div>';
      if(busy)host.querySelectorAll("button,input,textarea").forEach(x=>x.disabled=true);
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
    host.onclick=async event=>{
      const b=event.target.closest("[data-edit]");if(!b || !active || busy)return;
      capture();const op=b.dataset.edit,k=b.dataset.key,i=Number(k);
      if(op==="back"){onClose();return;}
      error="";busy=true;draw();
      try{
        if(op==="link")draft.links.push({label:"",url:""});
        if(op==="unlink")draft.links.splice(i,1);
        if(op==="ungallery")draft.gallery.splice(i,1);
        if(op==="unpost")draft.posts.splice(i,1);
        if(op==="post")stagePost();
        if(op==="attach" || op==="upload"){
          const media=await api.salon("upload",me.wallet,me.revision,k,draft.hostId || me.hostId);
          if(media){if(op==="attach")postMedia=media;else if(k==="avatar" || k==="banner")draft[k]=media.url;else draft.gallery.push({...media,caption:""});}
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
    host.onsubmit=e=>e.preventDefault();draw();
    api.slnHosts.list().then(rows=>{if(active&&!busy){capture();hosts=rows;draw();}}).catch(()=>{});
    return {close(){active=false;host.onclick=host.onsubmit=null;}};
  }
  return {open};
})();
