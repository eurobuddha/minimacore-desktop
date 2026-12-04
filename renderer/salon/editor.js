"use strict";
window.SalonEditor = (() => {
  const esc = value => String(value ?? "").replace(/[&<>"']/g, ch => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[ch]);
  const tr = (key, args) => I18N.t(key, args);
  const label = key => esc(tr(key));
  const retained = new Map();
  const slots = {image:"+ Photo", video:"+ Video", audio:"+ Music"};
  const kinds = {image:"Photo", video:"Video", audio:"Music"};
  const marks = {image:"▣", video:"▶", audio:"♪"};
  const verifyHelp = "Handles are not unique — anyone can use @{handle}. To link your identity to your domain, host a file containing your token ID and paste its URL here. A badge appears after verification.";
  const showcaseHelp = "Add proof that you hold an NFT or token. Viewers check the proof using their own nodes. Results may be cached briefly; an old proof may need to be refreshed and published again.";
  function button(action, title, key = "", extra = "") {
    return '<button type="button" class="sl-ed-button" data-edit="'+esc(action)+'" data-key="'+esc(key)+'" '+extra+'>'+label(title)+'</button>';
  }
  function field(name, title, value, {rows = 0, hint = "", max = 0, required = false} = {}) {
    const attrs = ' name="'+name+'" placeholder="'+label(hint)+'"'+(max ? ' maxlength="'+max+'"' : "")+(required ? " required" : "");
    const input = rows ? '<textarea'+attrs+' rows="'+rows+'">'+esc(value)+'</textarea>' : '<input'+attrs+' value="'+esc(value)+'">';
    return '<label class="sl-ed-field"><span>'+label(title)+'</span>'+input+'</label>';
  }
  const card = (title, html) => '<section class="sl-ed-card"><h3>'+label(title)+'</h3>'+html+'</section>';

  function open(host, {api, account, newPost=false, onClose}) {
    let active = true, busy = false, dirty = false, message = "", me = account;
    const owner = JSON.stringify([me.wallet, me.identity?.tokenid]);
    const previous = retained.get(owner);
    let draft = structuredClone(account.profile);
    if (previous?.revision === me.revision) {
      draft = previous.draft;
      dirty = true;
    }
    retained.delete(owner);
    let hosts = [], modal = null, frame = 0;
    let opener = null, leaving = false;
    const status = text => {message = text; const target=host.querySelector(".sl-ed-status"); if(target)target.textContent=text;};
    function hostOptions() {
      const current = draft.hostId || me.hostId || "";
      const known = hosts.some(row => row.id === current);
      return (!known ? '<option value="'+esc(current)+'">'+esc(current)+'</option>' : "")+
        hosts.map(row => '<option value="'+esc(row.id)+'"'+(row.id===current ? ' selected' : '')+'>'+esc(row.label||row.type)+'</option>').join("");
    }
    function sectionRows(rows, section, editAction, removeAction) {
      return rows.map((item, i) => {
        const title = section === "links" ? item.label || item.url : section === "gallery" ? item.caption || tr("(untitled)") : item.name || item.tokenid;
        const mark = section==="gallery" ? '<span class="sl-ed-kind" aria-hidden="true">'+(marks[item.type] || "")+'</span>' : "";
        const type = section==="gallery" ? '<small>'+label(kinds[item.type] || "Photo")+'</small>' : "";
        const titleHtml = esc(title)+type;
        const name = editAction==="editLink" ? '<button type="button" class="sl-ed-row-title" data-edit="editLink" data-key="'+i+'">'+titleHtml+'</button>' : '<strong>'+titleHtml+'</strong>';
        return '<div class="sl-ed-row">'+mark+name+(editAction==="rename" ? button("rename","Rename",i) : "")+
          button(removeAction,"✕",i,'aria-label="'+esc(tr("Remove")+" "+title)+'"')+'</div>';
      }).join("");
    }
    function drawPreview() {
      frame = 0;
      const preview = host.querySelector("[data-salon-preview]");
      if(!active || !preview)return;
      preview.innerHTML = SalonView.preview(me,draft);
    }
    function queuePreview() {
      if(!frame)frame=requestAnimationFrame(drawPreview);
    }
    function draw() {
      if(!active)return;
      const person = field("name","Display name",draft.name,{max:128,required:true})+
        field("bio","Bio (one line)",draft.bio,{max:1024})+
        field("about","About (long-form)",draft.about,{rows:3,max:8192})+
        ["avatar","banner"].map(k=>'<div data-salon-drop="'+k+'">'+field(k,k==="avatar"?"Avatar URL":"Banner URL",draft[k],{hint:"https://…"})+
          button("upload",k==="avatar"?"Upload avatar":"Upload banner",k)+'</div>').join("");
      const tid=me.identity?.tokenid || "";
      const verification='<p>'+esc(tr(verifyHelp,{handle:draft.handle}))+'</p>'+
        '<div class="sl-ed-copy-label"><span>'+label("Your token id")+'</span><small>'+label("Tap to copy")+'</small></div>'+
        '<button type="button" class="sl-ed-copy" data-edit="copy">'+esc(tid)+'</button>'+
        field("webvalidate","Web-verification URL",draft.webvalidate,{hint:"https://eurobuddha.com/salon.txt"});
      const gallery='<div data-salon-drop="gallery">'+sectionRows(draft.gallery,"gallery","rename","ungallery")+
        '<div class="sl-ed-actions">'+Object.entries(slots).map(([k,title])=>button("upload",title,k)).join("")+'</div></div>';
      let posts="";
      if(draft.posts.length)posts='<details class="sl-ed-post-list"><summary>'+label("Posts")+' ('+draft.posts.length+')</summary>'+
        draft.posts.map((p,i)=>'<div class="sl-ed-row"><button class="sl-ed-row-title" type="button" data-edit="editPost" data-key="'+i+'">'+esc(p.text || tr(kinds[p.type] || "Post"))+'</button>'+
          button("unpost","✕",i,'aria-label="'+label("Remove")+'"')+'</div>').join("")+'</details>';
      const pending=["submitted","unknown"].includes(me.announcement?.stage);
      const actions='<p class="sl-ed-status sl-status" role="status">'+esc(message)+'</p>'+
        button(pending?"beacon":"publish",pending?"Check publication":"Save & publish","",'data-primary');
      const extra='<details class="sl-ed-extras"><summary>'+label("More options")+'</summary>'+
        '<label class="sl-ed-field"><span>'+label("Hosting destination")+'</span><select name="hostId">'+hostOptions()+'</select></label>'+
        button("save","Save draft")+'<details class="sl-ed-preview"><summary>'+label("Preview")+'</summary><div data-salon-preview inert></div></details></details>';
      const form='<form class="sl-ed-form" data-salon-edit>'+button("back","← My Salon")+
        card("You",person)+card("Verify (prove it's you)",verification)+
        card("Links",sectionRows(draft.links,"links","editLink","unlink")+button("link","+ Add link"))+
        card("Gallery — photos, video, music",gallery)+card("Posts",button("newPost","+ New post")+posts)+
        card("Showcase — proven holdings",'<p>'+label(showcaseHelp)+'</p>'+sectionRows(draft.nfts,"nfts","","unprove")+button("assets","+ Prove & add a holding"))+
        actions+extra+'</form>';
      const scrollTop=host.querySelector(".sl-content")?.scrollTop || 0;
      const wasOpen = Array.from(host.querySelectorAll(".sl-ed-form details[open]"),d=>d.className);
      host.innerHTML = SalonView.shell("Edit page","home",form,{running:true,unread:me.unread||0});
      host.querySelectorAll(".sl-ed-form details").forEach(d=>{d.open=wasOpen.includes(d.className);});
      drawPreview();
      host.querySelector(".sl-content").scrollTop=scrollTop;
    }

    function persistFields() {
      const form=host.querySelector("[data-salon-edit]");
      if(!form)return;
      for(const k of ["name","bio","about","avatar","banner","webvalidate"]){
        const value=form.elements.namedItem(k).value;
        if(draft[k]!==value){
          draft[k]=value;
          if(k==="avatar" || k==="banner")draft[k+"Src"]="";
          dirty=true;
        }
      }
      const selected=form.elements.namedItem("hostId").value;
      if(selected && selected!==(draft.hostId || me.hostId)){draft.hostId=selected;dirty=true;}
    }
    function remember() {
      if(dirty)retained.set(owner,{revision:me.revision,draft});
      else retained.delete(owner);
    }
    async function save() {
      const result=await api.salon("save",me.wallet,me.revision,draft);
      me=result; draft=structuredClone(result.profile); dirty=false;
      retained.delete(owner);
    }
    async function beforeNavigate() {
      if(busy)return false;
      persistFields();
      if(dirty){
        busy=true;
        lock(true);
        try{await save();}
        catch{remember();}
        finally{busy=false;lock(false);}
      }
      leaving=true;return true;
    }
    function lock(value) {
      const region=host.querySelector("[data-salon-edit]");
      if(region)region.inert=value;
      if(modal)modal.inert=value;
      region?.setAttribute("aria-busy",String(value));
    }
    function closeDialog() {
      if(!modal)return;
      modal.close();
      modal.remove();
      modal=null;
      opener?.focus({preventScroll:true});
    }
    function showDialog(title, html, submit, confirm, {cancel="Cancel", onCancel}={}) {
      closeDialog();
      modal = document.createElement("dialog");
      modal.className="sl-ed-dialog";
      modal.setAttribute("aria-labelledby","sl-ed-dialog-title");
      modal.innerHTML='<form><h2 id="sl-ed-dialog-title">'+label(title)+'</h2>'+html+
        '<p class="sl-ed-dialog-status" role="status"></p><div class="sl-ed-dialog-actions">'+(cancel?button("cancelDialog",cancel):"")+
        (submit?'<button type="submit" class="sl-ed-button">'+label(submit)+'</button>':"")+'</div></form>';
      host.append(modal);
      function dismiss(){if(busy)return;if(onCancel)onCancel();closeDialog();}
      modal.addEventListener("cancel",e=>{e.preventDefault();dismiss();});
      modal.querySelector('[data-edit=cancelDialog]')?.addEventListener("click",dismiss);
      modal.querySelector("form").onsubmit=e=>{e.preventDefault();e.stopPropagation();if(!busy)confirm(new FormData(e.currentTarget));};
      modal.showModal();
      (modal.querySelector("input,textarea")||modal.querySelector("button"))?.focus();
    }
    function finishDialog() {
      const source=opener?.dataset.edit, key=opener?.dataset.key;
      closeDialog(); dirty=true; draw();
      if(source)Array.from(host.querySelectorAll("[data-edit]")).find(b=>b.dataset.edit===source && b.dataset.key===key)?.focus({preventScroll:true});
    }
    function linkDialog(i) {
      const item=i===undefined ? {} : draft.links[i];
      showDialog(i===undefined?"Add link":"Edit link",field("linkLabel","Label",item.label,{hint:"My blog",max:256})+
        field("linkUrl","URL",item.url,{hint:"https://…",required:true}),i===undefined?"Add":"Save",form=>{
        const url=String(form.get("linkUrl")).trim();
        const row={label:String(form.get("linkLabel")).trim()||url,url};
        if(i===undefined)draft.links.push(row);else draft.links[i]=row;
        finishDialog();
      });
    }
    function galleryDialog(i, uploaded) {
      const item=uploaded || draft.gallery[i];
      const title=uploaded?({audio:"Track title",video:"Video title",image:"Photo caption"})[item.type]:"Title / caption";
      const apply=caption=>{if(uploaded)draft.gallery.push({...item,caption});else item.caption=caption;finishDialog();};
      showDialog(uploaded?"Add to gallery":"Rename",field("caption",title,item.caption,{max:1024,hint:uploaded && item.type==="audio"?"Song name — artist":""}),
        uploaded?"Add":"Save",f=>apply(String(f.get("caption")).trim()),uploaded?{cancel:"Skip title",onCancel:()=>apply("")}:{});
    }
    function postDialog(i) {
      const item=i===undefined?{}:draft.posts[i];
      let attachment=item.media?{url:item.media,type:item.type,src:item.src}:null;
      const attach='<details class="sl-ed-post-media"><summary>'+label("Attachment")+'</summary><div class="sl-ed-actions">'+
        [["image","Attach photo"],["video","Attach video"],["audio","Attach music"]].map(([k,v])=>button("attach",v,k)).join("")+
        '</div></details><small class="sl-ed-attachment"></small>';
      showDialog(i===undefined?"New post":"Edit post",field("newPost","Say something",item.text,{rows:3,max:8192})+attach,
        i===undefined?"Post":"Save",f=>{
          const text=String(f.get("newPost")).trim();
          if(!text && !attachment){modal.querySelector("textarea").focus();return;}
          const post={...item,ts:item.ts || Math.floor(Date.now()/1000),text};
          if(attachment)Object.assign(post,{type:attachment.type,media:attachment.url,src:attachment.src});
          if(i===undefined)draft.posts.push(post);else draft.posts[i]=post;
          finishDialog();
        });
      const dialog=modal;
      const update=()=>{dialog.querySelector(".sl-ed-attachment").textContent=attachment?.url || "";};
      update();
      dialog.addEventListener("click",async e=>{
        const btn=e.target.closest("[data-edit=attach]");
        if(!btn || busy)return;
        e.stopPropagation();busy=true;lock(true);
        try{const media=await api.salon("upload",me.wallet,me.revision,btn.dataset.key,draft.hostId||me.hostId);if(active && modal===dialog && media){attachment=media;update();}}
        catch(err){dialog.querySelector("[role=status]").textContent=errorText(err);}
        finally{busy=false;lock(false);btn.focus();}
      });
    }
    function errorText(err){return tr(typeof ipcError==="function"?ipcError(err):err.message);}
    async function act(op,k,dropped=false) {
      if(!active || busy)return;
      persistFields();
      const i=Number(k);
      if(op==="back"){if(await beforeNavigate() && active)onClose();return;}
      if(op==="link" || op==="editLink"){linkDialog(op==="link"?undefined:i);return;}
      if(op==="newPost" || op==="editPost"){postDialog(op==="newPost"?undefined:i);return;}
      if(op==="rename"){galleryDialog(i);return;}
      status("");busy=true;lock(true);
      let redraw=false,after;
      try{
        if(op==="copy"){await api.clip(me.identity.tokenid);status(tr("Copied"));}
        if(op==="unlink" || op==="ungallery" || op==="unpost"){
          draft[({unlink:"links",ungallery:"gallery",unpost:"posts"})[op]].splice(i,1);
          dirty=true;redraw=true;
        }
        if(op==="upload"){
          const destination=draft.hostId||me.hostId;
          const media=dropped ? await api.salonUploadDrop(me.wallet,me.revision,k,destination) : await api.salon("upload",me.wallet,me.revision,k,destination);
          if(!active || !media)return;
          if(k==="avatar" || k==="banner"){draft[k]=media.url;draft[k+"Src"]=media.src||"";dirty=true;redraw=true;}
          else after=()=>galleryDialog(undefined,media);
        }
        if(op==="assets"){
          const assets=await api.salon("assetList",me.wallet);
          if(assets.length)after=()=>showDialog("Prove a holding",assets.map(a=>button("prove",a.name,a.tokenid)).join(""),null);
          else status(tr("No tokens/NFTs in your wallet to prove."));
        }
        if(op==="prove" || op==="unprove"){
          const token=op==="prove"?k:draft.nfts[i]?.tokenid;
          if(dirty)await save();
          me=await api.salon(op,me.wallet,me.revision,token);draft=structuredClone(me.profile);
          closeDialog();redraw=true;
        }
        if(op==="beacon"){me=await api.salon("beaconStatus",me.wallet);status(tr(me.announcement?.stage==="confirmed"?"Published":"No matching receipt yet"));redraw=true;}
        if(op==="save" || op==="publish"){
          await save();
          if(op==="publish"){await api.salon("publish",me.wallet,me.revision);if(active)onClose();return;}
          status(tr("Draft saved"));redraw=true;
        }
      }catch(err){
        status(errorText(err));
        if(modal)modal.querySelector("[role=status]").textContent=message;
      }finally{
        busy=false;
        if(active){
          lock(false);
          if(redraw){
            draw();
            const target=Array.from(host.querySelectorAll("[data-edit]")).find(b=>b.dataset.edit===op && b.dataset.key===k);
            target?.focus({preventScroll:true});
          }
          if(after)after();
        }
      }
    }
    host.onclick=e=>{
      const b=e.target.closest("[data-edit]");
      if(!b || !host.contains(b) || ["cancelDialog","attach"].includes(b.dataset.edit))return;
      if(!modal)opener=b;
      act(b.dataset.edit,b.dataset.key||"");
    };
    host.ondragover=e=>{if(e.target.closest("[data-salon-drop]") && e.dataTransfer.types.includes("Files"))e.preventDefault();};
    host.ondrop=e=>{
      const target=e.target.closest("[data-salon-drop]");if(!target)return;
      e.preventDefault();
      if(e.dataTransfer.files.length!==1){status(tr("Choose one media file."));return;}
      const file=e.dataTransfer.files[0],slot=target.dataset.salonDrop;
      let kind=slot;
      if(slot==="gallery"){
        if(file.type.startsWith("video/") || /\.(mp4|webm)$/i.test(file.name))kind="video";
        else if(file.type.startsWith("audio/") || /\.(mp3|m4a|wav|ogg)$/i.test(file.name))kind="audio";
        else kind="image";
      }
      act("upload",kind,true);
    };
    host.oninput=e=>{if(e.target.closest("[data-salon-edit]") && !busy){persistFields();queuePreview();}};
    host.onchange=async e=>{
      if(!e.target.closest("[data-salon-edit]") || busy)return;
      persistFields();const k=e.target.name;if(!["avatar","banner"].includes(k))return;
      const url=draft[k];
      try{
        const src=await api.salon("previewImage",me.wallet,me.revision,url);
        if(active && draft[k]===url){draft[k+"Src"]=src;queuePreview();}
      }catch{}
    };
    function keyboard(e) {
      if(!active || busy || modal || e.defaultPrevented || e.isComposing || e.repeat || !(e.ctrlKey || e.metaKey) || e.altKey)return;
      const k=e.key.toLowerCase();
      if(k==="s" || k==="enter"){e.preventDefault();host.querySelector("[data-edit=beacon],[data-edit=publish]")?.click();}
      if(k==="n"){e.preventDefault();host.querySelector("[data-edit=newPost]")?.click();}
    }
    document.addEventListener("keydown",keyboard);
    host.onsubmit=e=>e.preventDefault();
    draw();
    if(newPost)host.querySelector("[data-edit=newPost]").click();
    api.slnHosts.list().then(rows=>{
      if(!active)return;
      hosts=rows;
      const select=host.querySelector("select[name=hostId]");if(select)select.innerHTML=hostOptions();
    }).catch(()=>{});
    return {beforeNavigate,close(){
      if(!active)return;
      if(!leaving)persistFields();
      remember();active=false;
      closeDialog();cancelAnimationFrame(frame);document.removeEventListener("keydown",keyboard);
      host.onclick=host.onsubmit=host.oninput=host.onchange=host.ondragover=host.ondrop=null;
    }};
  }
  return {open};
})();
