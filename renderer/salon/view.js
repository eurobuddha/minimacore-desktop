/* The Salon lives in miniMall. Display data comes from the main process; media has an opaque, scoped URL. */
(function(root,factory){const out=factory();if(typeof module==="object" && module.exports)module.exports=out;else root.SalonView=out;})(this,function(){
  "use strict";
  const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const tKey=k=>typeof I18N==="object"?I18N.t(k):k;
  const button=(action,title,attr="",accent=false)=>'<button type="button" data-sl="'+esc(action)+'" '+attr+' class="sl-btn'+(accent?' sl-primary':'')+'">'+esc(tKey(title))+'</button>';
  const key=k=>'data-key="'+esc(k)+'"';
  const textField=(name,title,value="",attrs="")=>'<label>'+esc(tKey(title))+'<input name="'+esc(name)+'" value="'+esc(value)+'" '+attrs+'></label>';
  const thumb=(src,cls,alt="")=>typeof src==="string" && /^salonmedia:\/\/profile\/[a-f\d]{64}$/.test(src)?'<img class="'+cls+'" src="'+esc(src)+'" alt="'+esc(alt)+'" loading="lazy">':"";
  const galleryItem=x=>!x.src && /^(?:mx1|relay1):/i.test(x.url||x.media||"")?'<span>'+esc(tKey("Open on a phone"))+'</span>':x.type==="image" && x.src ? '<button type="button" class="sl-photo" data-sl="zoom" '+key(x.src)+'>'+thumb(x.src,"sl-art",x.caption)+'</button>' : x.type==="audio" && x.src?button("play","Play audio",key(x.src)): x.src && ["video"].includes(x.type)?'<'+x.type+' controls preload="none" src="'+esc(x.src)+'"></'+x.type+'>':"";
  const links=p=>p.links.map(l=>button("link",l.label || l.url,key(l.url))).join("");
  const phone=ref=>/^(?:mx1|relay1):/i.test(ref||"")?'<small>'+esc(tKey("Open on a phone"))+'</small>':"";
  const copy=(v,title)=>v?'<div class="sl-meta"><span>'+esc(tKey(title))+'</span><button data-copy="'+esc(v)+'">'+esc(v)+'</button></div>':"";
  function collection(p,section) {
    if(section==="links" && p.links.length)return '<section><h3>'+esc(tKey("Links"))+'</h3><div class="sl-actions">'+links(p)+'</div></section>';
    if(section==="gallery" && p.gallery.length)return '<section><h3>'+esc(tKey("Gallery"))+'</h3><div class="sl-grid">'+p.gallery.map(x=>'<figure>'+galleryItem(x)+'<figcaption>'+esc(x.caption)+'</figcaption></figure>').join("")+'</div></section>';
    if(section==="posts" && p.posts.length)return '<section><h3>'+esc(tKey("Posts"))+'</h3>'+p.posts.slice().sort((a,b)=>b.ts-a.ts).map(x=>'<article class="sl-post"><time>'+esc(new Date(x.ts*1000).toLocaleDateString())+'</time><p>'+esc(x.text)+'</p>'+galleryItem({src:x.src,type:x.type,media:x.media})+'</article>').join("")+'</section>';
    if(section==="nfts" && p.nfts.length)return '<section><h3>'+esc(tKey("Holdings"))+'</h3><div class="sl-grid">'+p.nfts.map((x,i)=>'<article>'+thumb(x.src,"sl-art",x.name)+'<strong>'+esc(x.name)+'</strong>'+copy(x.tokenid,"Token ID")+(x.editions||[]).map(ed=>'<figure>'+galleryItem({type:"image",src:ed.src,url:ed.url,caption:ed.caption})+'<figcaption>'+esc(ed.caption)+'</figcaption></figure>').join("")+button("holding","Verify holding",key(i))+'</article>').join("")+'</div></section>';
    return "";
  }
  function publicationAction(s,me){
    const stage=s.publishing?"publishing":me.publication || me.announcement?.stage || "draft";
    if(stage==="publishing")return button("busy","Publishing…","disabled",true);
    if(stage==="submitted" || stage==="unknown")return '<span role="status">'+esc(tKey(stage==="submitted"?"Confirming publication…":"Publication outcome unknown"))+'</span>'+button("beacon","Check publication","",true);
    if(stage==="published")return '<span role="status">'+esc(tKey("Published"))+'</span>'+button("view","View published page",key(me.identity.tokenid),true);
    return (stage==="rejected"?'<span role="status">'+esc(tKey("Publication rejected"))+'</span>':"")+button("publish",stage==="rejected"?"Retry publication":"Save and publish","",true);
  }
  const quickHosts=()=>'<div class="sl-actions">'+button("quickKeets","Host on this device · 24 MB")+button("quickBlossom","Use Blossom")+'</div>';
  function profilePage(s,p,link,mine,preview=false) {
    const me=s.account, followed=me.follows.some(x=>x.tokenid.toLowerCase()===link.tokenid?.toLowerCase());
    const actions=mine?(typeof SalonEditor==="object"?button("edit","Edit my page"):"")+publicationAction(s,me)
      :button("follow",followed?"Unfollow":"Follow","",true)+(typeof SalonMoney==="object"?button("tip","Tip")+button("message","Message"):"");
    const stats=[["Posts",p.posts.length],["Gallery",p.gallery.length],["Holdings",p.nfts.length]];
    if(mine)stats.push(["Following",me.follows.length]);
    return '<div class="sl-profile">'+(thumb(p.bannerSrc,"sl-banner") || phone(p.banner))+'<div class="sl-profile-grid"><div class="sl-identity">'+
      '<header class="sl-profile-head">'+(thumb(p.avatarSrc,"sl-avatar") || phone(p.avatar))+'<div><p>@'+esc(p.handle || link.handle)+'</p><h2>'+esc(p.name || link.handle)+'</h2><p>'+esc(p.bio)+'</p></div></header>'+
      (!mine && link.verified?'<small>'+esc(tKey("Verified identity"))+'</small>':"")+
      '<dl class="sl-stats">'+stats.map(([k,n])=>'<div><dt>'+esc(tKey(k))+'</dt><dd>'+n+'</dd></div>').join("")+'</dl>'+
      (preview?'':'<div class="sl-actions">'+actions+(link.url?button("open","Open in browser")+button("share","Share my page"):"")+'</div>')+
      (p.about?'<section><h3>'+esc(tKey("About"))+'</h3><p>'+esc(p.about)+'</p></section>':'')+collection(p,"links")+
      (preview?"":copy(link.tokenid,"Token ID")+copy(link.url,"Profile URL"))+'</div><div class="sl-works">'+
      ["gallery","posts","nfts"].map(k=>collection(p,k)).join("")+'</div></div></div>';
  }
  function aside(s) {
    const a=s.account;
    if(!a || !["discover","feed"].includes(s.screen))return "";
    return '<aside class="sl-aside"><h3>'+esc(tKey("Following"))+' · '+a.follows.length+'</h3><div class="sl-actions">'+
      a.follows.map(x=>button("view","@"+x.handle,key(x.tokenid))).join("")+'</div></aside>';
  }
  function claimForm(s) {
    const a=s.account;
    if(a.candidates.length)return '<h2>'+esc(tKey("Choose your Salon"))+'</h2>'+a.candidates.map(c=>button("choose","@"+c.handle,key(c.tokenid))+copy(c.tokenid,"Token ID")).join("");
    if(a.claim?.stage==="submitted")return '<h2>'+esc(tKey("Confirming your identity"))+'</h2><p>'+esc(tKey("The identity mint was submitted. The Salon is watching your balance."))+'</p>'+button("home","Check status");
    return '<h2>'+esc(tKey("Claim your Salon"))+'</h2><p>'+esc(tKey("Your public page is linked to a transferable identity token on Minima."))+'</p><form data-form="claim">'+
      textField("handle","Handle",s.claimDraft?.handle || a.claim?.handle || "",'maxlength="40" required')+textField("name","Display name",s.claimDraft?.name || a.profile.name,'maxlength="128" required')+textField("bio","Bio",s.claimDraft?.bio || a.profile.bio,'maxlength="1024"')+
      '<label>'+esc(tKey("Hosting destination"))+'<select name="hostId" required>'+s.hosts.map(p=>'<option value="'+esc(p.id)+'" '+(p.def?"selected":"")+'>'+esc(p.label || p.type)+'</option>').join("")+'</select></label>'+
      button("hosts","Hosting destinations")+quickHosts()+'<button class="sl-btn sl-primary" '+(!s.hosts.length?"disabled":"")+'>'+esc(tKey("Claim identity"))+'</button></form>';
  }
  function discover(s) {
    const following=new Set(s.account.follows.map(x=>x.tokenid.toLowerCase()));
    return '<h2>'+esc(tKey("Discover"))+'</h2><div class="sl-search"><label>'+esc(tKey("Filter"))+
      '<input type="search" data-salon-filter value="'+esc(s.filter || "")+'"></label>'+button("refresh","Refresh")+'</div><div class="sl-grid">'+
      (s.discovery?.rows||[]).map(r=>'<button class="sl-card" data-sl="view" '+key(r.tokenid)+'>'+
        thumb(r.profile?.avatarSrc,"sl-avatar")+'<strong>'+esc(r.profile?.name||r.handle)+'</strong><span>@'+esc(r.handle)+'</span><p>'+esc(r.profile?.bio || "")+'</p>'+
        '<small>'+esc(tKey(r.verified?"Verified identity":"Unverified pointer"))+'</small>'+
        (following.has(r.tokenid.toLowerCase())?'<small class="sl-following">'+esc(tKey("Following"))+'</small>':'')+'</button>').join("")+'</div>'+
      (!s.loading && !s.discovery?.rows.length && s.discovery?.next==null?'<p>'+esc(tKey("No Salons found on the square."))+'</p>':"")+
      (s.discovery?.next!=null?button("more","Load more"):"");
  }
  function feed(s){return '<h2>'+esc(tKey("Feed"))+'</h2>'+button("refresh","Refresh")+(s.feed?.rows||[]).map(p=>'<article class="sl-post">'+button("view","@"+p.author.handle,key(p.author.tokenid))+thumb(p.avatarSrc,"sl-avatar")+'<time>'+esc(new Date(p.ts*1000).toLocaleDateString())+'</time><p>'+esc(p.text)+'</p>'+galleryItem({src:p.src,type:p.type,media:p.media})+'</article>').join("")+
    (!s.feed?.rows.length&&!s.loading?'<p>'+esc(tKey("No posts yet from anyone you follow."))+'</p>'+button("discover","Go to Discover"):"")+(s.feed?.unavailable?'<p>'+esc(tKey("Unavailable profiles"))+' · '+s.feed.unavailable+'</p>':"");}
  const providers={webdav:["endpoint","urlPrefix","user","password"],github:["owner","repo","branch","token"],sftp:["host","port","remoteRoot","urlPrefix","user","password"],kubo:["apiUrl","gateway","user","password"],pinata:["gateway","jwt"],blossom:["server"],keets:[]};
  function hosts(s) {
    const type=s.hostType || "webdav";
    return '<h2>'+esc(tKey("Hosting destinations"))+'</h2>'+s.hosts.map(p=>'<div class="sl-row"><b>'+esc(p.label || p.type)+'</b><span>'+esc(p.type)+'</span>'+button("default",p.def?"Default":"Set default",key(p.id))+'</div>').join("")+
    '<form data-form="host"><label>'+esc(tKey("Provider"))+'<select name="type">'+Object.keys(providers).map(t=>'<option '+(type===t?"selected":"")+'>'+esc(t)+'</option>').join("")+'</select></label>'+textField("label","Name")+
      providers[type].map(f=>textField(f,f,"",["password","jwt","token"].includes(f)?'type="password" autocomplete="new-password"':'autocomplete="off"')).join("")+'<button class="sl-btn sl-primary">'+esc(tKey("Save destination"))+'</button></form>';
  }
  function body(s) {
    if(!s.account)return '<h2>'+esc(tKey("The Salon"))+'</h2><p>'+esc(tKey("Start the node to open The Salon."))+'</p>';
    if(s.screen==="home")return s.account.identity?profilePage(s,s.account.profile,{...s.account.identity,url:s.account.url},true):claimForm(s);
    if(s.screen==="discover")return discover(s);if(s.screen==="feed")return feed(s);if(s.screen==="hosts")return hosts(s);
    if(s.screen==="view") {
      if(s.view)return profilePage(s,s.view.profile,s.view,false);
      if(s.loading)return "";
      const target=s.discovery?.rows.find(x=>x.tokenid===s.token) || s.account.follows.find(x=>x.tokenid===s.token);
      return (target?'<h2>@'+esc(target.handle)+'</h2>':"")+button("refresh","Try again")+
        (target && /^https?:\/\//i.test(target.url)?button("offlineOpen","Open in browser",key(target.url)):"");
    }
    if(s.screen==="settings")return '<h2>'+esc(tKey("Settings"))+'</h2>'+button("hosts","Hosting destinations")+quickHosts()+(typeof SalonMoney==="object"?button("moneySettings","Identity, messages and backups"):"")+'<label><input type="checkbox" data-keepalive '+(s.account.keepAlive?"checked":"")+'>'+esc(tKey("Keep Salon pointers visible on the square"))+'</label>';
    return "";
  }
  function markup(s) {return '<div class="sl-layout sl-'+esc(s.screen)+'"><nav class="sl-nav"><img src="icons/salon.svg" alt=""><h1>'+esc(tKey("The Salon"))+'</h1>'+[["feed","Feed"],["discover","Discover"],["home","My Salon"],["messages","Messages"],["settings","Settings"]].filter(([k])=>k!=="messages" || typeof SalonMoney==="object").map(([k,v])=>button(k,k==="messages" && s.account?.unread>0?tKey(v)+" ("+s.account.unread+")":v,s.screen===k?'aria-current="page"':"")).join("")+(s.account?.identity && ["discover","feed","home"].includes(s.screen)?button("newPost","New post"):"")+'</nav><main class="sl-content" aria-busy="'+!!s.loading+'">'+body(s)+'<p class="sl-status" role="status">'+esc(s.message || (s.loading?tKey("Loading…"):""))+'</p></main>'+aside(s)+'</div>';}
  let active=null;
  function leave(){if(active){active.child?.close();active.unsubscribe?.();active.player?.querySelector("audio")?.pause();active.player?.remove();document.removeEventListener("keydown",active.keys);active.modal?.remove();clearInterval(active.timer);active.host.onclick=active.host.onsubmit=active.host.onchange=active.host.oninput=null;}active=null;}
  function render(host,api,running) {
    if(active?.host===host){if(active.running!==running){leave();}else return;}
    leave();const s=active={host,api,running,screen:"home",hosts:[],seq:0,busy:false,loading:true};
    function filterCards() {
      const query=(s.filter||"").trim().toLocaleLowerCase();
      for(const card of host.querySelectorAll(".sl-card[data-sl=view]"))card.hidden=!!query && !card.textContent.toLocaleLowerCase().includes(query);
    }
    const draw=()=>{if(active===s){host.innerHTML=markup(s);filterCards();}};
    function presence() {
      if (!s.account?.wallet || document.hidden || !document.hasFocus() || (s.lastPresence && Date.now()-s.lastPresence<30_000)) return;
      s.lastPresence=Date.now();
      api.salon("presence",s.account.wallet).catch(()=>{});
    }
    s.unsubscribe=api.onSalonInbox?.(async()=>{
      if(s.child || active!==s || !s.account)return;
      const account=s.account;try{const count=await api.salon("unreadCount");if(active!==s || s.account!==account)return;account.unread=count;
        const nav=host.querySelector('[data-sl="messages"]');if(nav)nav.textContent=tKey("Messages")+(count?" ("+count+")":"");
      }catch{}
    });
    async function load(screen=s.screen,force=false,token=s.token) {
      if(!running){s.loading=false;draw();return;}
      const seq=++s.seq;
      if(screen!=="view" || !s.view || s.view.tokenid!==token || force)s.view=null;
      s.screen=screen;s.token=token;s.loading=true;s.message="";draw();
      try{
        const [account,dest]=await Promise.all([api.salon("status"),api.slnHosts.list()]);if(seq!==s.seq||active!==s)return;
        if(s.account && s.account.wallet!==account.wallet){s.player?.querySelector("audio")?.pause();s.player?.remove();s.player=null;s.filter="";}
        s.account=account;presence();s.hosts=dest;let content;
        if(screen==="discover")content=await api.salon("discover",account.wallet,0,force);
        if(screen==="view")content=await api.salon("view",account.wallet,token,force);
        if(screen==="feed")content=await api.salon("feed",account.wallet);
        if(seq!==s.seq||active!==s)return;
        if(screen==="discover")s.discovery=content;if(screen==="view" && content?.tokenid===token)s.view=content;if(screen==="feed")s.feed=content;
      }catch(e){if(seq===s.seq)s.message=tKey(typeof ipcError==="function"?ipcError(e):e.message);}
      finally{if(seq===s.seq){s.loading=false;draw();}}
    }
    async function action(fn) {
      if(s.busy)return;s.busy=true;
      try{await fn();}catch(e){s.message=tKey(typeof ipcError==="function"?ipcError(e):e.message);draw();}finally{s.busy=false;}
    }
    function returnToSalon(screen) {
      s.child?.close();s.child=null;
      host.onclick=handleClick;host.onsubmit=submit;host.onchange=change;host.oninput=filter;
      load(screen).then(()=>{const heading=host.querySelector("main h2");if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}});
    }
    function openEditor(newPost) {
      if(s.busy || s.loading || !s.account?.identity || typeof SalonEditor!=="object")return;
      s.child=SalonEditor.open(host,{api,account:s.account,newPost,onClose:()=>returnToSalon("home")});
    }
    const handleClick=e=>{
      const b=e.target.closest("[data-sl]");if(!b || !host.contains(b))return;
      const k=b.dataset.sl,v=b.dataset.key,a=s.account;
      if(["tip","message","messages","moneySettings"].includes(k) && a && typeof SalonMoney==="object"){
        s.child=SalonMoney.open(host,{api,account:a,token:s.token,screen:k==="moneySettings"?"settings":k,onClose:()=>returnToSalon("home")});return;
      }
      if(k==="edit" || k==="newPost"){openEditor(k==="newPost");return;}
      if(k==="hosts" && a && typeof AtelierHosts==="object"){
        s.child=AtelierHosts.open(host,{walletId:a.wallet,app:"salon",onClose:()=>returnToSalon("settings")});return;
      }
      if(["home","discover","feed","settings","hosts"].includes(k))return load(k);
      if(k==="refresh")return load(s.screen,true);if(k==="view")return load("view",false,v);
      if(k==="zoom" || k==="play"){
        if(!/^salonmedia:\/\/profile\/[a-f0-9]{64}$/.test(v))return;
        if(k==="play"){
          s.player?.querySelector("audio")?.pause();s.player?.remove();const bar=document.createElement("div");bar.className="sl-player";const audio=document.createElement("audio");audio.controls=true;audio.src=v;
          const stop=document.createElement("button");stop.textContent=tKey("Stop");stop.onclick=()=>{audio.pause();bar.remove();s.player=null;};const title=document.createElement("span");title.textContent=b.closest("figure")?.querySelector("figcaption")?.textContent || tKey("Play audio");bar.append(title,audio,stop);host.after(bar);s.player=bar;audio.play().catch(()=>{});return;
        }
        s.modal?.remove();const dlg=document.createElement("dialog");dlg.className="sl-media-dialog";
        const images=Array.from(host.querySelectorAll("[data-sl=zoom]"),item=>item.dataset.key),img=document.createElement("img");
        const viewport=document.createElement("div"),controls=document.createElement("div");
        viewport.className="sl-media-viewport";controls.className="sl-actions";viewport.append(img);
        let i=images.indexOf(v),scale=1;
        function paint(){img.src=images[i];img.style.width=(scale*100)+"%";img.style.maxHeight=scale===1?"70vh":"none";}
        function move(direction){i=(i+direction+images.length)%images.length;scale=1;paint();}
        const nav=(label,fn)=>{const item=document.createElement("button");item.className="sl-btn";item.textContent=tKey(label);item.onclick=fn;return item;};
        const zoom=delta=>{scale=Math.max(1,Math.min(4,scale+delta));paint();};
        controls.append(nav("Previous",()=>move(-1)),nav("Next",()=>move(1)),nav("Zoom out",()=>zoom(-.5)),nav("Zoom in",()=>zoom(.5)),nav("Close",()=>dlg.close()));
        dlg.onkeydown=event=>{if(event.key==="ArrowLeft" || event.key==="ArrowRight"){event.preventDefault();move(event.key==="ArrowLeft"?-1:1);}};
        dlg.append(viewport,controls);dlg.onclose=()=>{dlg.remove();if(b.isConnected)b.focus();};host.after(dlg);s.modal=dlg;paint();dlg.showModal();return;
      }
      if(!a)return;
      return action(async()=>{
        if(k==="holding") {
          const token=s.screen==="view"?s.view.tokenid:a.identity?.tokenid;
          const result=await api.salon("holding",a.wallet,token,Number(v),true);s.message=tKey(result.reason);draw();
        }
        if(k==="more"){const r=await api.salon("discover",a.wallet,s.discovery.next);s.discovery={rows:[...s.discovery.rows,...r.rows],next:r.next};draw();}
        if(k==="choose"){await api.salon("choose",a.wallet,v);await load("home");}
        if(k==="default"){await api.slnHosts.setDefault(v);await load("hosts");}
        if(k==="beacon"){await api.salon("beaconStatus",a.wallet);await load("home");}
        if(k==="publish"){s.publishing=true;draw();try{await api.salon("publish",a.wallet,a.revision);}finally{s.publishing=false;draw();}await load("home");}
        if(k==="quickKeets" || k==="quickBlossom"){
          const form=host.querySelector('form[data-form="claim"]');if(form)s.claimDraft=Object.fromEntries(new FormData(form));
          const saved=await api.salon("quickHost",a.wallet,k==="quickKeets"?"keets":"blossom");
          if(!saved.cancelled){await load(s.screen);s.message=tKey(k==="quickKeets"?"Keets is ready":"Blossom is ready");draw();}
        }
        if(k==="follow"){await api.salon("follow",a.wallet,s.token,!a.follows.some(f=>f.tokenid.toLowerCase()===s.token.toLowerCase()));await load("view");}
        if(k==="share"){const url=s.screen==="view" && s.view?.tokenid===s.token?s.view.url:s.screen==="home"?a.url:"";if(!url)return;await api.clip(url);s.message=tKey("Copied");draw();}
        if(k==="open" || k==="link" || k==="offlineOpen"){await api.salon("open",a.wallet,k==="link" || k==="offlineOpen"?v:s.screen==="view"?s.view.url:a.url);}
      });
    };
    const submit=e=>{e.preventDefault();const type=e.target.dataset.form, f=Object.fromEntries(new FormData(e.target));
      return action(async()=>{
        if(type==="host"){const {type:provider,label,...values}=f;await api.slnHosts.save({type:provider,label,[provider]:values});await load("hosts");}
        if(type==="claim"){await api.salon("claim",s.account.wallet,f);await load("home");}
      });};
    const change=e=>{if(e.target.name==="type" && s.screen==="hosts"){s.hostType=e.target.value;draw();}
      if(e.target.hasAttribute("data-keepalive"))action(async()=>{await api.salon("keepAlive",s.account.wallet,e.target.checked);await load("settings");});};
    const filter=e=>{if(e.target.matches("[data-salon-filter]")){s.filter=e.target.value;filterCards();}};
    host.onclick=handleClick;host.onsubmit=submit;host.onchange=change;host.oninput=filter;
    s.keys=e=>{
      if(s.child || s.modal?.open || !(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing || e.repeat || !running)return;
      const key=e.key.toLowerCase();
      if(key==="f"){e.preventDefault();if(s.screen==="discover")host.querySelector("[data-salon-filter]")?.focus();else load("discover").then(()=>host.querySelector("[data-salon-filter]")?.focus());}
      if(key==="n" && !s.busy && s.account?.identity){e.preventDefault();openEditor(true);}
      if((key==="s" || key==="enter") && !s.busy && s.screen==="home"){const action=host.querySelector("[data-sl=beacon],[data-sl=publish]");if(action){e.preventDefault();action.click();}}
    };
    document.addEventListener("keydown",s.keys);
    s.timer=setInterval(()=>{presence();if(!s.child&&!s.busy&&!s.loading&&s.screen==="home"&&(s.account?.claim?.stage==="submitted" || ["submitted","unknown"].includes(s.account?.announcement?.stage))) {
      if(s.account.claim)load("home");else action(async()=>{await api.salon("beaconStatus",s.account.wallet);await load("home");});
    }},10000);
    load("home");
  }
  return {render,leave,markup,preview:(account,profile)=>profilePage({account},profile,{...account.identity,url:account.url},true,true)};
});
