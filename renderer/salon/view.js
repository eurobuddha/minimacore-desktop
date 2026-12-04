/* The Salon lives in miniMall. Display data comes from the main process; media has an opaque, scoped URL. */
(function(root,factory){const out=factory();if(typeof module==="object" && module.exports)module.exports=out;else root.SalonView=out;})(this,function(){
  "use strict";
  const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const tKey=k=>typeof I18N==="object"?I18N.t(k):k;
  const button=(action,title,attr="",accent=false)=>'<button type="button" data-sl="'+esc(action)+'" '+attr+' class="sl-btn'+(accent?' sl-primary':'')+'">'+esc(tKey(title))+'</button>';
  const key=k=>'data-key="'+esc(k)+'"';
  const textField=(name,title,value="",attrs="")=>'<label>'+esc(tKey(title))+'<input name="'+esc(name)+'" value="'+esc(value)+'" '+attrs+'></label>';
  const scopedImage=src=>typeof src==="string" && /^salonmedia:\/\/profile\/[a-f\d]{64}$/.test(src);
  const thumb=(src,cls,alt="")=>scopedImage(src)?'<img class="'+cls+'" src="'+esc(src)+'" alt="'+esc(alt)+'" loading="lazy">':"";
  const galleryItem=x=>!x.src && /^(?:mx1|relay1):/i.test(x.url||x.media||"")?'<span>'+esc(tKey("Open on a phone"))+'</span>':x.type==="image" && x.src ? '<button type="button" class="sl-photo" data-sl="zoom" '+key(x.src)+'>'+thumb(x.src,"sl-art",x.caption)+'</button>' : x.type==="audio" && x.src?button("play","Play audio",key(x.src)): x.src && ["video"].includes(x.type)?'<'+x.type+' controls preload="none" src="'+esc(x.src)+'"></'+x.type+'>':"";
  const phone=ref=>/^(?:mx1|relay1):/i.test(ref||"")?'<small>'+esc(tKey("Open on a phone"))+'</small>':"";
  const copy=(v,title)=>v?'<div class="sl-meta"><span>'+esc(tKey(title))+'</span><button data-copy="'+esc(v)+'">'+esc(v)+'</button></div>':"";
  function panel(title,content,count) {
    return '<section class="sl-profile-card"><header class="sl-section-title"><h3>'+esc(tKey(title))+'</h3>'+
      (count==null?"":'<span>'+esc(count)+'</span>')+'</header>'+content+'</section>';
  }
  function relativeTime(value) {
    const ts=Number(value);
    if(!Number.isFinite(ts) || ts<=0)return "";
    const date=new Date(ts<1e12?ts*1000:ts);
    if(!Number.isFinite(date.getTime()))return "";
    const seconds=Math.max(0,Math.floor((Date.now()-date)/1000));
    for(const [divisor,limit,unit] of [[1,60,"second"],[60,3600,"minute"],[3600,86400,"hour"],[86400,604800,"day"],[604800,3024000,"week"]]){
      if(seconds<limit)return new Intl.RelativeTimeFormat(documentLanguage(),{numeric:"auto",style:"short"}).format(seconds<60?0:-Math.floor(seconds/divisor),unit);
    }
    return date.toLocaleDateString(documentLanguage(),{day:"numeric",month:"short"});
  }
  function documentLanguage(){return typeof document==="object" && document.documentElement.lang || undefined;}
  function photo(item) {
    return '<figure>'+galleryItem(item)+(item.caption?'<figcaption>'+esc(item.caption)+'</figcaption>':"")+'</figure>';
  }
  function gallery(items) {
    const groups=[];
    for(const [type,title] of [["image","Photos"],["video","Video"],["audio","Music"]]){
      const entries=items.filter(item=>item.type===type);
      if(!entries.length)continue;
      let content;
      if(type==="audio")content='<div class="sl-track-list">'+entries.map((track,i)=>{
        const name=track.caption || tKey("Untitled track");
        return track.src?'<button type="button" class="sl-track" data-sl="play" '+key(track.src)+' data-title="'+esc(name)+'"><span>'+String(i+1)+'</span><strong>'+esc(name)+'</strong><b aria-hidden="true">▶</b></button>':'<div class="sl-track">'+esc(name)+phone(track.url)+'</div>';
      }).join("")+'</div>';
      else content='<div class="'+(type==="image"?"sl-photo-grid":"sl-video-reel")+'" data-carousel>'+entries.map(photo).join("")+'</div>';
      groups.push('<h4>'+esc(tKey(title))+' · '+entries.length+'</h4>'+content);
    }
    return panel("Gallery",'<div class="sl-gallery-window">'+groups.join("")+'</div>');
  }
  function editionGrid(editions) {
    return '<h4>'+esc(tKey("Editions"))+' · '+editions.length+'</h4><div class="sl-photo-grid sl-editions" data-carousel>'+
      editions.map(e=>photo({...e,type:"image"})).join("")+'</div>';
  }
  function holdings(items,preview,own) {
    const rows=items.map((item,index)=>{
      const editions=item.editions || [], icon=item.src || editions.find(e=>e.src)?.src;
      const title=item.name || item.tokenid;
      const image=thumb(icon,"sl-holding-icon");
      const art=scopedImage(icon)?'<div class="sl-holding-art" data-carousel>'+galleryItem({type:"image",src:icon,caption:title})+'</div>':"";
      const gallery=editions.length?editionGrid(editions):"";
      const plates=preview?gallery:'<div data-holding-editions'+(editions.length?' data-published-editions':own?' data-held-editions="'+index+'"':'')+'>'+gallery+'</div>';
      return '<details class="sl-holding" data-coin-id="'+esc(item.coinid)+'" name="salon-profile-holdings"><summary><span class="sl-holding-thumbnail">'+image+'</span><span><strong>'+esc(title)+'</strong>'+
        (preview?'':'<small data-proof-status="'+index+'">'+esc(tKey("Verifying on your node…"))+'</small>')+
        '</span></summary><div class="sl-holding-body">'+art+copy(item.tokenid,"Token ID")+copy(item.coinid,"Coin ID")+
        (preview?'':button("holding","Verify again",key(index)))+plates+'</div></details>';
    }).join("");
    return panel("Holdings",'<div class="sl-holdings-list">'+rows+'</div>',items.length);
  }
  function collection(p,section,preview=false,own=false) {
    if(section==="links" && p.links.length)return panel("Links",p.links.map(l=>'<div class="sl-profile-link"><span>'+esc(l.label||l.url)+'</span><button type="button" data-sl="link" '+key(l.url)+'>'+esc(l.url)+'</button></div>').join(""));
    if(section==="gallery" && p.gallery.length)return gallery(p.gallery);
    if(section==="nfts" && p.nfts.length)return holdings(p.nfts,preview,own);
    if(section==="posts" && p.posts.length){
      const rows=p.posts.slice().reverse().map(post=>'<article class="sl-profile-post"><time>'+esc(relativeTime(post.ts))+'</time>'+
        (post.text?'<p>'+esc(post.text)+'</p>':"")+(post.media?'<div data-carousel>'+galleryItem({type:post.type,src:post.src,media:post.media})+'</div>':"")+'</article>').join("");
      return panel("Posts",'<div class="'+(p.posts.length>4?"sl-posts-window":"sl-profile-posts")+'">'+rows+'</div>',p.posts.length);
    }
    return "";
  }
  function publicationAction(s,me){
    const stage=s.publishing?"publishing":me.publication || me.announcement?.stage || "draft";
    if(stage==="publishing")return button("busy","Publishing…","disabled",true);
    if(stage==="submitted" || stage==="unknown")return '<span role="status">'+esc(tKey(stage==="submitted"?"Confirming publication…":"Publication outcome unknown"))+'</span>'+button("beacon","Check publication","",true);
    if(stage==="published")return '<span role="status">'+esc(tKey("Published"))+'</span>'+button("view","View published page",key(me.identity.tokenid),true);
    return (stage==="rejected"?'<span role="status">'+esc(tKey("Publication rejected"))+'</span>':"")+button("publish",stage==="rejected"?"Retry publication":"Save and publish","",true);
  }

  function profilePage(s,p,link,mine,preview=false) {
    const me=s.account, handle=p.handle || link.handle || "", name=p.name || handle;
    const followed=me.follows.some(x=>x.tokenid.toLowerCase()===link.tokenid?.toLowerCase());
    const stats=[["Posts",p.posts.length],[p.nfts.length===1?"Holding":"Holdings",p.nfts.length],["Media",p.gallery.length]];
    if(mine)stats.push(["Following",me.follows.length]);
    const avatar=thumb(p.avatarSrc,"sl-avatar",name) || '<span class="sl-avatar sl-initial" aria-hidden="true">'+esc(Array.from(handle)[0]?.toUpperCase() || "·")+'</span>';
    const updated=relativeTime(p.updated);
    const identity='<header class="sl-profile-card sl-profile-head">'+(thumb(p.bannerSrc,"sl-banner") || phone(p.banner))+
      '<div class="sl-profile-byline">'+avatar+'<div><h2>'+esc(name)+'</h2><button type="button" data-copy="@'+esc(handle)+'">@'+esc(handle)+'</button></div></div>'+
      (p.bio?'<p>'+esc(p.bio)+'</p>':"")+phone(p.avatar)+'<div class="sl-profile-stats">'+stats.filter(([,n])=>n>0).map(([label,n])=>'<span><b>'+n+'</b>'+esc(tKey(label))+'</span>').join("")+'</div>'+
      (updated?'<small class="sl-freshness">'+esc(tKey("Updated"))+' · '+esc(updated)+'</small>':"")+
      (!mine && link.verified?'<small class="sl-profile-verified">'+esc(tKey("Verified identity"))+'</small>':"")+'</header>';
    const row=buttons=>buttons?'<div class="sl-profile-actions">'+buttons+'</div>':"";
    const browse=link.url?row(button("share","Share my page")+(/^https?:\/\//i.test(link.url)?button("open","Open in browser"):"")):"";
    const owner=mine && !preview?row((typeof SalonEditor==="object"?button("edit","Edit my page","",true):"")+publicationAction(s,me))+browse:"";
    const peer=!mine && !preview?row(button("discover","← Discover")+button("follow",followed?"Unfollow":"Follow","",!followed))+
      (typeof SalonMoney==="object" && p.tipaddr?row((p.msgpk?button("message","Message","",true):"")+button("tip","Tip")):""):"";
    const metadata=preview?"":panel(mine?"Your page":"Profile",copy(link.tokenid,"Token ID")+copy(link.url,"Profile URL"));
    const empty=mine && !preview && !p.about && !p.bio && ![p.gallery,p.links,p.nfts,p.posts].some(items=>items.length) ?
      '<div class="sl-profile-card sl-empty-profile"><p>'+esc(tKey("Your page is empty. Add a bio, photos, video, music and posts — then publish to share it."))+'</p>'+button("edit","Edit my page","",true)+'</div>':"";
    return '<div class="sl-profile">'+peer+identity+owner+(p.about?panel("About",'<p>'+esc(p.about)+'</p>'):"")+
      ["links","gallery","posts","nfts"].map(k=>collection(p,k,preview,mine)).join("")+empty+metadata+(!mine && !preview?browse:"")+'</div>';
  }
  const label = value => esc(tKey(value));
  const card = (title, content) => '<section class="sl-paper-card">'+(title?'<h3 class="sl-lot">'+label(title)+'</h3>':'')+content+'</section>';
  const note = value => '<p class="sl-note">'+label(value)+'</p>';
  const pair = (title,value) => '<div class="sl-pair"><span>'+label(title)+'</span><strong>'+esc(value)+'</strong></div>';
  const tabs = [["feed","Feed"],["discover","Discover"],["home","Salon"],["messages","Messages"],["settings","Settings"]];
  function shell(title, selected, content, {running=false,unread=0,loading=false}={}) {
    const nav=tabs.map(([id,name])=>'<button type="button" data-salon-tab="'+id+'" data-sl="'+id+'"'+(id===selected?' aria-current="page"':'')+'>'+label(name)+
      (id==="messages" && unread>0?'<span class="sl-unread">'+(unread>9?'9+':Number(unread))+'</span>':'')+'</button>').join("");
    return '<div class="sl-layout sl-native"><header class="sl-mast"><h1>'+label(title)+'</h1><span class="sl-version">№ 0.11.49</span><span class="sl-connection">'+label(running?'connected':'no node')+'</span></header>'+
      '<main class="sl-content" aria-busy="'+loading+'">'+content+'</main><nav class="sl-nav" aria-label="'+label("The Salon")+'">'+nav+'</nav></div>';
  }
  function claimForm(s) {
    const a=s.account, dest=s.hosts.find(x=>x.def)||s.hosts[0];
    if(a.candidates.length)return card("Choose your Salon",a.candidates.map(c=>button("choose","@"+c.handle,key(c.tokenid))+copy(c.tokenid,"Token ID")).join(""));
    if(a.claim?.stage==="submitted")return card("Confirming your identity",note("The identity mint was submitted. The Salon is watching your balance.")+button("home","Check status"));
    const field=(name,title,value,hint,attrs)=>textField(name,title,value,'placeholder="'+label(hint)+'" '+attrs);
    return card("№ 1 · Open your Salon",note("Your identity becomes a signed token you own forever. Your page is a file you host and edit any time. First set hosting, then claim your handle."))+
      card("Hosting",pair("Destination",dest?(dest.name||dest.label||dest.type)+" · "+dest.type:tKey("none set — required"))+button("hosts",dest?"Manage hosting":"Set up hosting","",!dest)+
        (dest?"":note("No server? Publish to Blossom — free public file hosting on the nostr network, zero setup.")+button("quickBlossom","Publish with no server (Blossom)")))+
      card("Claim your handle",'<form data-form="claim"><input type="hidden" name="hostId" value="'+esc(dest?.id||"")+'">'+
        field("handle","Handle",s.claimDraft?.handle ?? a.claim?.handle ?? "", "e.g. eurobuddha",'maxlength="40" required')+
        field("name","Display name",s.claimDraft?.name ?? a.profile.name,"Euro Buddha",'maxlength="128" required')+
        field("bio","Bio",s.claimDraft?.bio ?? a.profile.bio,"one line about you",'maxlength="1024"')+
        '<button class="sl-btn sl-primary sl-claim">'+label("Claim my Salon")+'</button></form>');
  }
  function avatar(src,handle) {
    return thumb(src,"sl-person-avatar",handle) || '<span class="sl-person-avatar sl-letter" aria-hidden="true">'+esc(Array.from((handle||"·").trim())[0]?.toUpperCase()||"·")+'</span>';
  }
  function discover(s) {
    const following=new Set(s.account.follows.map(x=>x.tokenid.toLowerCase()));
    return card("",note("Everyone on the Salon — read straight off the chain’s town square (0x53414C4F4E). No server, no directory company."))+
      button("refresh","↻ Refresh the square")+
      '<label class="sl-search"'+(s.findOpen?'':' hidden')+'>'+label("Filter")+'<input type="search" data-salon-filter value="'+esc(s.filter||"")+'"></label>'+
      (s.discovery?.rows||[]).map(r=>'<button type="button" class="sl-card sl-paper-card sl-person" data-sl="view" '+key(r.tokenid)+'>'+
        avatar(r.profile?.avatarSrc,r.handle)+'<span class="sl-person-text"><strong>'+esc(r.profile?.name||r.handle)+'</strong><span class="sl-handle">@'+esc(r.handle)+'</span>'+
        (r.profile?.bio?'<span class="sl-note">'+esc(r.profile.bio)+'</span>':'')+'</span>'+
        (following.has(r.tokenid.toLowerCase())?'<small class="sl-stamp">'+label("following")+'</small>':'')+'</button>').join("")+
      (!s.loading && !s.discovery?.rows.length && s.discovery?.next==null?note("The square is empty — be the first. Publish your Salon from My Salon."):"")+
      (s.discovery?.next!=null?button("more","Load more"):"");
  }
  function feed(s) {
    if(!s.account.identity)return claimForm(s);
    if(!s.account.follows.length)return card("",note("Your feed is quiet. Find people in Discover and follow them — their posts land here.")+button("discover","Go to Discover","",true));
    const posts=s.feed?.rows||[];
    return posts.map(p=>card("",'<header class="sl-feed-head">'+avatar(p.avatarSrc,p.author.handle)+button("view","@"+p.author.handle,key(p.author.tokenid))+
      '<time>'+esc(relativeTime(p.ts))+'</time></header><p>'+esc(p.text)+'</p>'+galleryItem({src:p.src,type:p.type,media:p.media}))).join("")+
      (!posts.length&&!s.loading?(s.feed?.unavailable?card("",note("Unavailable profiles")+" ("+Number(s.feed.unavailable)+")"+button("refresh","Try again","",true)):note("No posts yet from anyone you follow.")):"");
  }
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
    if(s.screen==="settings"){
      const a=s.account, dest=s.hosts.find(p=>p.def), me=a.profile;
      const backupButton=(op,kind,title,primary=false)=>button(op,title,key(kind),primary);
      return card("Minima Core",pair("Node",tKey(s.running?"connected":"no node")))+
        card("Hosting",note("Your page + all media upload to your OWN storage — SFTP straight to your server, or WebDAV / IPFS / GitHub.")+
          pair("Default",dest?(dest.name||dest.label||dest.type)+" · "+dest.type:tKey("none yet"))+button("hosts","Manage destinations","",true))+
        card("Backup & restore",note("Save your messaging key + hosting logins to one file. After a reinstall, Restore brings them back — then your page content restores from hosting. Keep the file safe: it holds your credentials in the clear.")+
          backupButton("exportBackup","account","Back up to file",true)+backupButton("importBackup","account","Restore from file"))+
        (a.identity?card("Identity",copy("@"+me.handle,"Handle")+copy(a.identity.tokenid,"Token")+
          copy(me.tipaddr,"Tip address")+(me.tipaddr?button("tipQR","Show tip-address QR"):"")+
          (s.publishing || ["submitted","unknown"].includes(a.announcement?.stage)?publicationAction(s,a):button("republish","Re-publish to the Salon"))+
          note("Re-post your beacon every few hours while the desktop node is running so people can find you in Discover.")+
          button("keepalive",a.keepAlive?"Background publish: ON":"Background publish: OFF",'aria-pressed="'+!!a.keepAlive+'"')+
          button("restoreHosted","Restore page from hosting")+backupButton("exportBackup","key","Back up messaging key")+
          backupButton("importBackup","key","Restore messaging key")+button("burnSpare","Burn spare identity token")):"")+
        card("Colophon",pair("App",tKey("The Salon"))+pair("Version","0.11.49 (1149)"))+
        button("moneySettings","Identity, messages and backups");
    }
    return "";
  }
  function markup(s) {
    const titles={home:s.account?.identity?"My Salon":"The Salon",view:"Salon",discover:"Discover",feed:"Feed",settings:"Settings",hosts:"Hosting"};
    const message=s.message || (s.loading?tKey(s.screen==="discover"?"Reading the square…":"Loading…"):"");
    return shell(titles[s.screen],s.screen==="view"?"discover":s.screen==="hosts"?"settings":s.screen,body(s)+'<div class="sl-status" role="status">'+esc(message)+'</div>',{running:s.running,unread:s.account?.unread,loading:s.loading});
  }
  let active=null;
  function leave(){if(active){active.host.removeEventListener("click",active.tabClick,true);active.host.removeEventListener("toggle",active.holdingOpened,true);active.holdingObserver?.disconnect();active.child?.close();active.unsubscribe?.();active.player?.querySelector("audio")?.pause();active.player?.remove();document.removeEventListener("keydown",active.keys);active.modal?.remove();clearInterval(active.timer);active.host.onclick=active.host.onsubmit=active.host.onchange=active.host.oninput=null;}active=null;}
  function render(host,api,running) {
    if(active?.host===host){if(active.running!==running){leave();}else return;}
    leave();const s=active={host,api,running,screen:"home",hosts:[],seq:0,busy:false,loading:true};
    function filterCards() {
      const query=(s.filter||"").trim().toLocaleLowerCase();
      for(const card of host.querySelectorAll(".sl-card[data-sl=view]"))card.hidden=!!query && !card.textContent.toLocaleLowerCase().includes(query);
    }
    // Published plates keep their order and their controls. A legacy owner scan may
    // add the other editions around the single plate recovered from a coin proof.
    function fillHoldingArtwork(details,artwork,proof=false) {
      if(!details?.isConnected || !artwork)return;
      const editions=(artwork.editions||[]).filter(plate=>scopedImage(plate.src));
      const src=scopedImage(artwork.src)?artwork.src:editions[0]?.src;
      const thumbnail=details.querySelector(".sl-holding-thumbnail");
      if(src && (!thumbnail.querySelector("img") || (proof && thumbnail.dataset.fallback))){
        const title=details.querySelector("summary strong").textContent;
        const image=thumbnail.querySelector("img");
        if(image)image.src=src;
        else thumbnail.innerHTML=thumb(src,"sl-holding-icon");
        if(proof)delete thumbnail.dataset.fallback;
        else thumbnail.dataset.fallback="true";
        const body=details.querySelector(".sl-holding-body"),hero=body.querySelector(".sl-holding-art [data-sl=zoom]");
        if(hero){hero.dataset.key=src;hero.querySelector("img").src=src;}
        else body.insertAdjacentHTML("afterbegin",'<div class="sl-holding-art" data-carousel>'+galleryItem({type:"image",src,caption:title})+'</div>');
      }
      if(!editions.length)return;
      const slot=details.querySelector("[data-holding-editions]");
      const grid=slot.querySelector(".sl-editions");
      if(!grid){slot.innerHTML=editionGrid(editions);return;}
      const tileKey=(caption,src)=>caption || src;
      const byEdition=new Map(Array.from(grid.children,tile=>[
        tileKey(tile.querySelector("figcaption")?.textContent,tile.querySelector("img")?.getAttribute("src")),tile
      ]));
      // Both sources return collection order. Insert additions before the next
      // known edition without detaching an existing focused tile.
      let next=null;
      for(let index=editions.length-1;index>=0;index--){
        const plate=editions[index],key=tileKey(plate.caption,plate.src);
        let tile=byEdition.get(key);
        if(tile){
          if(!tile.querySelector("img")){
            tile.insertAdjacentHTML("afterbegin",galleryItem({...plate,type:"image"}));
            tile.querySelector(":scope > span")?.remove();
          }
        }else{
          if(slot.hasAttribute("data-published-editions"))continue;
          const markup=photo({...plate,type:"image"});
          if(next){next.insertAdjacentHTML("beforebegin",markup);tile=next.previousElementSibling;}
          else{grid.insertAdjacentHTML("beforeend",markup);tile=grid.lastElementChild;}
          byEdition.set(key,tile);
        }
        next=tile;
      }
      slot.querySelector("h4").textContent=tKey("Editions")+" · "+grid.children.length;
    }
    function showHoldingArtwork(details,artwork,proof=false){
      if(!artwork || !details.isConnected)return;
      const scroll=details.closest(".sl-content");
      const viewport=scroll.getBoundingClientRect(),focused=document.activeElement;
      const visible=node=>node && details.contains(node) && node.getBoundingClientRect().bottom>viewport.top && node.getBoundingClientRect().top<viewport.bottom;
      const topNode=document.elementFromPoint(viewport.left+Math.min(viewport.width/2,60),Math.max(viewport.top+1,1));
      const anchor=visible(focused)?focused:visible(topNode)?topNode:null;
      const top=anchor?.getBoundingClientRect().top;
      fillHoldingArtwork(details,artwork,proof);
      if(anchor?.isConnected)scroll.scrollTop+=anchor.getBoundingClientRect().top-top;
    }
    const proofRequests=new WeakMap();
    async function checkHolding(badge,force) {
      if(!badge?.isConnected || active!==s || !s.account || (!force && proofRequests.has(badge)))return;
      const published=s.screen==="view",tid=published?s.view?.tokenid:s.account.identity?.tokenid;
      if(!tid)return;
      const details=badge.closest("details"),request={};
      proofRequests.set(badge,request);
      const current=()=>active===s && badge.isConnected && proofRequests.get(badge)===request;
      try {
        const result=await api.salon("holding",s.account.wallet,tid,Number(badge.dataset.proofStatus),force,published,details.dataset.coinId);
        if(!current())return;
        badge.textContent=tKey(result.reason);badge.dataset.verified=String(result.verified);
        showHoldingArtwork(details,result.artwork,true);
      }catch(e){if(current())badge.textContent=tKey(typeof ipcError==="function"?ipcError(e):e.message);}
    }
    s.holdingOpened=async event=>{
      const details=event.target;
      if(s.child || !details.matches?.("details.sl-holding[open]") || s.screen!=="home")return;
      const slot=details.querySelector("[data-held-editions]");
      if(!slot || slot.dataset.loaded || !s.account?.identity)return;
      slot.dataset.loaded="pending";
      try{
        const editions=await api.salon("heldEditions",s.account.wallet,s.account.identity.tokenid,Number(slot.dataset.heldEditions),details.dataset.coinId);
        if(!slot.isConnected || active!==s)return;
        showHoldingArtwork(details,{editions});
        slot.dataset.loaded="true";
      }catch(e){delete slot.dataset.loaded;if(slot.isConnected && !slot.querySelector(".sl-editions"))slot.textContent=tKey(typeof ipcError==="function"?ipcError(e):e.message);}
    };
    host.addEventListener("toggle",s.holdingOpened,true);
    function observeHoldings() {
      s.holdingObserver?.disconnect();
      const badges=host.querySelectorAll("[data-proof-status]");
      if(!badges.length || !running || typeof IntersectionObserver!=="function")return;
      const observer=new IntersectionObserver(entries=>{
        for(const entry of entries)if(entry.isIntersecting){
          observer.unobserve(entry.target);
          s.holdingQueue=(s.holdingQueue || Promise.resolve()).then(()=>checkHolding(entry.target,false));
        }
      });
      s.holdingObserver=observer;
      for(const badge of badges)observer.observe(badge);
    }
    const draw=()=>{if(active===s && !s.child){host.innerHTML=markup(s);filterCards();observeHoldings();}};
    function presence() {
      if (!s.account?.wallet || document.hidden || !document.hasFocus() || (s.lastPresence && Date.now()-s.lastPresence<30_000)) return;
      s.lastPresence=Date.now();
      api.salon("presence",s.account.wallet).catch(()=>{});
    }
    s.unsubscribe=api.onSalonInbox?.(async()=>{
      if(s.child || active!==s || !s.account)return;
      const account=s.account;try{const count=await api.salon("unreadCount");if(active!==s || s.child || s.account!==account)return;account.unread=count;
        const nav=host.querySelector('[data-sl="messages"]');if(nav){nav.textContent=tKey("Messages");if(count){const badge=document.createElement("span");badge.className="sl-unread";badge.textContent=count>9?"9+":String(count);nav.append(badge);}}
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
    function returnToSalon(screen,focusAction) {
      s.child?.close();s.child=null;
      host.onclick=handleClick;host.onsubmit=submit;host.onchange=change;host.oninput=filter;
      if(screen)load(screen).then(()=>{
        if(s.child || active!==s || s.screen!==screen)return;
        const target=host.querySelector('[data-sl="'+focusAction+'"]') || host.querySelector("h1");
        if(target){if(target.tagName==="H1")target.tabIndex=-1;target.focus({preventScroll:true});}
      });
    }
    function openEditor(newPost) {
      if(s.busy || s.loading || !s.account?.identity || typeof SalonEditor!=="object")return;
      s.child=SalonEditor.open(host,{api,account:s.account,newPost,onClose:()=>returnToSalon("home","edit")});
    }
    const handleClick=e=>{
      const b=e.target.closest("[data-sl]");if(!b || !host.contains(b))return;
      const k=b.dataset.sl,v=b.dataset.key,a=s.account;
      if(["tip","message","messages","moneySettings"].includes(k) && a && typeof SalonMoney==="object"){
        s.child=SalonMoney.open(host,{api,account:a,token:s.token,screen:k==="moneySettings"?"settings":k,onClose:()=>{if(k==="tip"){returnToSalon();if(b.isConnected)b.focus({preventScroll:true});}else returnToSalon(k==="moneySettings"?"settings":k==="message"?s.screen:"home",k);}});return;
      }
      if(k==="edit" || k==="newPost"){openEditor(k==="newPost");return;}
      if(k==="hosts" && a && typeof AtelierHosts==="object"){
        s.child=AtelierHosts.open(host,{walletId:a.wallet,app:"salon",keetsUsage:a.keetsUsage,running:s.running,unread:a.unread||0,onClose:()=>returnToSalon("settings","hosts")});return;
      }
      if(["home","discover","feed","settings","hosts"].includes(k))return load(k);
      if(k==="refresh")return load(s.screen,true);if(k==="view")return load("view",false,v);
      if(k==="zoom" || k==="play"){
        if(!/^salonmedia:\/\/profile\/[a-f0-9]{64}$/.test(v))return;
        if(k==="play"){
          s.player?.querySelector("audio")?.pause();s.player?.remove();const bar=document.createElement("div");bar.className="sl-player";const audio=document.createElement("audio");audio.controls=true;audio.src=v;
          const stop=document.createElement("button");stop.textContent=tKey("Stop");stop.onclick=()=>{audio.pause();bar.remove();s.player=null;};const title=document.createElement("span");title.textContent=b.dataset.title || b.closest("figure")?.querySelector("figcaption")?.textContent || tKey("Play audio");bar.append(title,audio,stop);host.after(bar);s.player=bar;audio.play().catch(()=>{});return;
        }
        s.modal?.remove();const dlg=document.createElement("dialog");dlg.className="sl-media-dialog";
        const buttons=b.closest("[data-carousel]")?.querySelectorAll("[data-sl=zoom]") || [b], images=Array.from(buttons),img=document.createElement("img");
        const viewport=document.createElement("div"),controls=document.createElement("div");
        viewport.className="sl-media-viewport";controls.className="sl-actions";viewport.append(img);
        const caption=document.createElement("p"),counter=document.createElement("span");
        caption.className="sl-media-caption";counter.className="sl-media-count";
        let i=images.indexOf(b),scale=1;
        function paint(){const item=images[i];img.src=item.dataset.key;img.alt=item.querySelector("img")?.alt || "";caption.textContent=img.alt;counter.textContent=(i+1)+" / "+images.length;img.style.width=(scale*100)+"%";img.style.maxHeight=scale===1?"100%":"none";prev.disabled=i===0;next.disabled=i===images.length-1;}
        function move(direction){i=Math.max(0,Math.min(images.length-1,i+direction));scale=1;paint();}
        const nav=(label,fn)=>{const item=document.createElement("button");item.className="sl-btn";item.textContent=tKey(label);item.onclick=fn;return item;};
        const zoom=delta=>{scale=Math.max(1,Math.min(4,scale+delta));paint();};
        const prev=nav("Previous",()=>move(-1)),next=nav("Next",()=>move(1));
        controls.append(prev,next,nav("Zoom out",()=>zoom(-.5)),nav("Zoom in",()=>zoom(.5)),nav("Close",()=>dlg.close()));
        let swipe=null;
        viewport.onpointerdown=e=>{if(e.isPrimary && scale===1){swipe={id:e.pointerId,x:e.clientX,y:e.clientY};viewport.setPointerCapture(e.pointerId);}};
        viewport.onpointercancel=()=>{swipe=null;};
        viewport.onpointerup=e=>{
          if(!swipe || e.pointerId!==swipe.id)return;
          const dx=e.clientX-swipe.x,dy=e.clientY-swipe.y;swipe=null;
          if(Math.abs(dx)>48 && Math.abs(dx)>1.5*Math.abs(dy))move(dx<0?1:-1);
        };
        dlg.onkeydown=event=>{if(event.key==="ArrowLeft" || event.key==="ArrowRight"){event.preventDefault();move(event.key==="ArrowLeft"?-1:1);}};
        dlg.append(counter,viewport,caption,controls);dlg.onclose=()=>{dlg.remove();if(b.isConnected)b.focus();};host.after(dlg);s.modal=dlg;paint();dlg.showModal();return;
      }
      if(!a)return;
      return action(async()=>{
        if(k==="holding") {
          await checkHolding(b.closest("details")?.querySelector("[data-proof-status]"),true);
        }
        if(k==="exportBackup" || k==="importBackup"){if(await api.salon(k,a.wallet,v)){await load("settings");s.message=tKey(k==="exportBackup"?"Backup saved":"Backup restored");draw();}}
        if(k==="restoreHosted"){if(await api.salon("restoreHosted",a.wallet))await load("home");}
        if(k==="burnSpare"){await api.salon("burn",a.wallet);await load("settings");}
        if(k==="tipQR" && a.profile.tipaddr && typeof qrcode==="function"){
          const qr=qrcode(0,"M");qr.addData(a.profile.tipaddr);qr.make();
          const dlg=document.createElement("dialog");dlg.className="sl-qr-dialog";
          dlg.innerHTML=qr.createImgTag(4,8);
          const close=document.createElement("button");close.textContent=tKey("Close");close.onclick=()=>dlg.close();dlg.append(close);
          dlg.onclose=()=>{dlg.remove();b.focus();};host.append(dlg);s.modal=dlg;dlg.showModal();
        }
        if(k==="more"){const r=await api.salon("discover",a.wallet,s.discovery.next);s.discovery={rows:[...s.discovery.rows,...r.rows],next:r.next};draw();}
        if(k==="choose"){await api.salon("choose",a.wallet,v);await load("home");}
        if(k==="default"){await api.slnHosts.setDefault(v);await load("hosts");}
        if(k==="keepalive"){await api.salon("keepAlive",a.wallet,!a.keepAlive);await load("settings");}
        if(k==="beacon"){await api.salon("beaconStatus",a.wallet);await load(s.screen);}
        if(k==="publish" || k==="republish"){
          const screen=s.screen;
          s.publishing=true;draw();
          try{await api.salon("publish",a.wallet,a.revision);}
          finally{
            s.publishing=false;
            // A failed transfer can still checkpoint a newer account revision.
            if(active===s && s.screen===screen && !s.child)await load(screen);
          }
        }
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
    const change=e=>{if(e.target.name==="type" && s.screen==="hosts"){s.hostType=e.target.value;draw();}};
    const filter=e=>{if(e.target.matches("[data-salon-filter]")){s.filter=e.target.value;filterCards();}};
    s.tabClick=async e=>{
      const tab=e.target.closest("[data-salon-tab]");
      if(!tab || !host.contains(tab) || !s.child)return;
      e.preventDefault();e.stopImmediatePropagation();
      const child=s.child;
      if(child.beforeNavigate && !await child.beforeNavigate())return;
      if(active!==s || child!==s.child)return;
      child.close();s.child=null;
      host.onclick=handleClick;host.onsubmit=submit;host.onchange=change;host.oninput=filter;
      if(tab.dataset.salonTab==="messages"){s.child=SalonMoney.open(host,{api,account:s.account,screen:"messages",onClose:()=>returnToSalon("home")});}else load(tab.dataset.salonTab);
    };
    host.addEventListener("click",s.tabClick,true);
    host.onclick=handleClick;host.onsubmit=submit;host.onchange=change;host.oninput=filter;
    s.keys=e=>{
      if(s.child || s.modal?.open || !(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing || e.repeat || !running)return;
      const key=e.key.toLowerCase();
      if(key==="f"){e.preventDefault();s.findOpen=true;if(s.screen==="discover"){host.querySelector(".sl-search").hidden=false;host.querySelector("[data-salon-filter]")?.focus();}else load("discover").then(()=>host.querySelector("[data-salon-filter]")?.focus());}
      if(key==="n" && !s.busy && s.account?.identity){e.preventDefault();openEditor(true);}
      if((key==="s" || key==="enter") && !s.busy && s.screen==="home"){const action=host.querySelector("[data-sl=beacon],[data-sl=publish]");if(action){e.preventDefault();action.click();}}
    };
    document.addEventListener("keydown",s.keys);
    s.timer=setInterval(()=>{presence();if(!s.child&&!s.busy&&!s.loading&&s.screen==="home"&&(s.account?.claim?.stage==="submitted" || ["submitted","unknown"].includes(s.account?.announcement?.stage))) {
      if(s.account.claim)load("home");else action(async()=>{await api.salon("beaconStatus",s.account.wallet);await load("home");});
    }},10000);
    load("home");
  }
  return {render,leave,markup,shell,preview:(account,profile)=>profilePage({account},profile,{...account.identity,url:account.url},true,true)};
});
