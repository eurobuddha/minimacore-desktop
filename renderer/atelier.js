"use strict";

const AtelierGallery = (() => {
  let sequence = 0, snapshot = null, coins = [], filter = "all", search = "", selected = null, plate = null;
  let survey = null, request = 0, section = "gallery", child = null, mintState = null;
  let dropStatus=null, lotPage=0, logLines=[], draftFlush=Promise.resolve(), entered=false, scanBusy=false, lastView="";
  const watchers = new Set();
  function leave() {
    sequence++; request++;
    for (const timer of watchers) clearTimeout(timer);
    watchers.clear(); entered=false;scanBusy=false;lastView="";mintState=null; logLines=[];
    child?.close?.();
    if (section === "studio") draftFlush=Promise.resolve(window.AtelierStudio?.close?.()).catch(e=>toast(ipcError(e),"err"));
    child = null; section = "gallery"; snapshot = null; selected = null; plate = null; survey = null;
  }
  const root = () => document.getElementById("atelierBody");
  function element(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function button(label, action, cls) {
    const control = element("button", cls, label);
    control.type = "button";
    control.addEventListener("click", action);
    return control;
  }
  function frame(host,{title,active=null,back:goBack,wordmark=false,onGallery=back,onStudio=()=>openStudio(),onManage=showManage}) {
    host.replaceChildren();
    const header=element("header","at-bar");
    if(goBack){
      const b=button("‹",goBack,"atelier-back at-back");b.setAttribute("aria-label",t("Back"));header.append(b);
    }
    header.append(element("h1",wordmark?"at-wordmark":"",wordmark?"Atelier":title),element("span","at-version","№ 0.7.19"));
    const dot=button("▪",onManage,"at-dot");dot.classList.toggle("at-connected",!!snapshot?.walletId);
    dot.setAttribute("aria-label",t("Manage"));header.append(dot);
    const main=element("main","at-content");
    host.append(header,main);
    if(active){
      const nav=element("nav","at-nav");
      for(const [key,label,action] of [["gallery","Gallery",onGallery],["studio","Studio",onStudio],["manage","Manage",onManage]]){
        const b=button(t(label),action);if(key===String(active).toLowerCase())b.setAttribute("aria-current","page");nav.append(b);
      }
      host.append(nav);
    }
    return main;
  }
  function pane(label) {
    const panel=element("section","at-card atelier-settings");
    if(label)panel.append(element("h2","at-lot",t(label)));
    return panel;
  }
  function sectionHead(label,count="") {
    const h=element("div","at-section-head");
    h.append(element("h2","at-kicker",t(label)),element("span","at-mono",count));
    return h;
  }
  const countRow=(label,value)=>{
    const r=element("div","at-kv");r.append(element("span","at-kicker",t(label)),element("span","at-mono",value));return r;
  };
  function shortId(id){return id?.length>23?id.slice(0,12)+"…"+id.slice(-8):id || t("Token pending");}
  function status(row){
    const active=!!row.phase && !["DONE","BURIED","DAMAGED"].includes(row.phase);
    const state=active?phaseLabel(row.phase):row.phase==="BURIED"?t("Buried"):row.size>0 && row.stamped>=row.size?t("Sealed"):t("Open");
    return element("span","at-pill "+(active?"at-live":row.size>0 && row.stamped>=row.size?"at-sealed":""),state);
  }
  function showManage(){request++;child?.close?.();child=null;section="manage";selected=null;draw();}
  function launch(){
    const host=root();host.replaceChildren();
    const page=element("main","at-content at-launch");
    page.append(element("h1","","Atelier"),element("p","at-lot",t("The Minima NFT studio")+" · № 0.7.19"),
      element("p","at-intro",t("Collections with sealed on-chain identities. Single NFTs. Custom tokens. Every mint a numbered lot.")));
    const node=pane();node.append(element("h2","at-kicker",t("Minima Core")),element("strong","",t("Not paired yet")),
      element("p","at-note",t("Start your node in Pandamonium Desktop, then return here.")),
      button(t("Open Minima Core"),()=>selectTab("node"),"at-action at-primary"),
      button(t("Enter the studio"),()=>{entered=true;back();},"at-action"));
    page.append(node);host.append(page);
  }
  const identicons=new Map();
  function identicon(seed="") {
    const hex=String(seed??"").replace(/^0x/i,"").toLowerCase().padEnd(32,"0").slice(0,32);
    if(identicons.has(hex))return identicons.get(hex);
    let hash=0;for(let i=0;i<4;i++)hash=(hash*31+hex.charCodeAt(i))|0;
    const canvas=document.createElement("canvas");canvas.width=canvas.height=48;
    const g=canvas.getContext("2d");g.fillStyle=(hash&2)?"#e8e8e4":"#fff";g.fillRect(0,0,48,48);g.fillStyle=(hash&1)?"#c1121f":"#111";
    for(let row=0;row<5;row++)for(let col=0;col<3;col++){
      const digit=parseInt(hex[(row*3+col+8)%32],16);
      if(!Number.isNaN(digit) && !(digit&1))continue;
      g.fillRect(4+8*col,4+8*row,8,8);if(col!==2)g.fillRect(4+8*(4-col),4+8*row,8,8);
    }
    const uri=canvas.toDataURL("image/png");if(identicons.size>=256)identicons.delete(identicons.keys().next().value);identicons.set(hex,uri);return uri;
  }
  function identifier(label, value) {
    const box = element("div", "atelier-id");
    if (value) {
      const copy = element("button", "atelier-copy", value);
      copy.dataset.copy = value;
      box.append(element("dt", "", label), copy);
    }
    return box;
  }
  function artwork(asset, seed, coin) {
    const frame = element("div", "atelier-art");
    frame.innerHTML = coin ? nftPicture(coin) : shopArtImg(TOK.resolveIcon(asset || ""), seed, "atelier-cover");
    const img=frame.querySelector("img"),key=coin?.tokenid||seed;
    if(img && (img.src===TOK.identiconDataUri(key) || img.dataset.editionImage)){
      const placeholder=identicon(key);img.src=placeholder;img.dataset.placeholder=placeholder;
    }
    return frame;
  }
  const phaseLabels = {
  "CREATE": "Creating",
  "MOVE": "Moving",
  "SPLIT": "Splitting",
  "STAMP": "Numbering editions",
  "DONE": "Finished",
  "FAILED": "Failed",
  "STOPPED": "Paused",
  "NEEDIMAGES": "Awaiting artwork",
  "DAMAGED": "Damaged",
  "BURY": "Burial in progress",
  "BURIED": "Buried"
};
  function phaseLabel(value) {return t(phaseLabels[value] || value);}
  function back() { section = "gallery"; request++; selected = null; plate = null; survey = null; draw(); }
  async function inspect(row) {
    const ticket = ++request, wallet = snapshot.walletId;
    selected = row; plate = null; survey = null; dropStatus=null;lotPage=0;draw();
    if (!row.id || !row.tokenid) return;
    const live = () => request === ticket && activeView === "atelier" && section === "gallery" && snapshot?.walletId === wallet && selected?.id === row.id;
    try {
      if (row.mine && row.phase === "DONE") {
        await api.atelierRecover(wallet,row.id,"checkDone");
        if (!live()) return;
        await open();
      }
      if (!live()) return;
      const [result,drop]=await Promise.all([api.atelierSurvey(wallet,row.tokenid),api.nftAirdropStatus?.(wallet,row.tokenid).catch(()=>null)]);
      if (live()) { survey = result; dropStatus=drop;draw(); }
    } catch (e) { if (live()) { survey = {coins:[],partial:true}; draw(); toast(ipcError(e),"err"); } }
  }
  function card(row,body) {
    const c=element("button","atelier-card");c.type="button";
    const lowest=coins.filter(coin=>coin.tokenid===row.tokenid && coin.edition).sort((a,b)=>Number(a.edition)-Number(b.edition))[0];
    const image=artwork(row.icon,row.tokenid || String(row.id),lowest);
    if(row.webvalidate && row.tokenid){
      const marker=element("span","atelier-verification");marker.innerHTML=tokIconHtml(row.tokenid,{name:{webvalidate:row.webvalidate}},false);image.append(marker);
    }
    const text=element("div","at-card-body");c.append(image,text);
    if(row.kind==="Token"){
      const line=element("div","atelier-token");
      text.append(element("strong","",[row.name,row.ticker?.toUpperCase()].filter(Boolean).join(" · ")),
        element("small","at-note",t("Supply")+" "+(row.total??"?")+" · "+shortId(row.tokenid)));
      const copy=button(t("ID"),()=>{},"at-hash");copy.dataset.copy=row.tokenid;copy.title=row.tokenid;
      c.onclick=()=>inspect(row);line.append(c,copy);body.append(line);return;
    }
    if(row.kind==="NFT"){
      text.append(element("strong","",row.name),element("small","at-note","ed. "+(row.total || 1)+" · "+shortId(row.tokenid)));
      c.onclick=()=>{const owned=coins.filter(coin=>coin.tokenid===row.tokenid);viewer(row,owned,0);};
    }else{
      text.append(element("span","at-lot",row.size?t("Lot")+" 001 — "+String(row.size).padStart(3,"0"):t("Lot")+" —"));
      const title=element("div","at-card-title");title.append(element("strong","",row.name),status(row));text.append(title);
      text.append(element("small","at-note",shortId(row.tokenid)+" · "+t("Sealed")+" "+(row.stamped||0)+"/"+(row.size||0)+" · "+t("Owned")+" "+coins.filter(coin=>coin.tokenid===row.tokenid).length));
      const meter=element("progress");meter.max=Math.max(1,row.size||0);meter.value=row.stamped||0;meter.setAttribute("aria-label",t("Sealed"));text.append(meter);
      c.onclick=()=>inspect(row);
    }
    body.append(c);
  }
  function drawList(host) {
    const nav=element("div","atelier-filters");
    for(const [kind,title] of [["all","All"],["coll","Collections"],["nft","NFTs"],["tok","Tokens"],["mine","Mine"]]){
      const b=button(t(title),()=>{filter=kind;draw();});b.setAttribute("aria-pressed",String(filter===kind));nav.append(b);
    }
    host.append(nav);
    const input=element("input","atelier-search");input.type="search";input.placeholder=t("Search");input.value=search;input.hidden=!search;
    input.setAttribute("aria-label",t("Search"));host.append(input);
    const sections=element("div","atelier-sections");host.append(sections);
    function results(){
      sections.replaceChildren();let visible=0;
      for(const [name,title,rows] of [["coll","Collections",snapshot.collections],["nft","Single NFTs",snapshot.holdings.filter(x=>x.kind==="NFT")],["tok","Tokens",snapshot.holdings.filter(x=>x.kind==="Token")]]){
        if(filter!=="all" && filter!==name && !(filter==="mine" && name==="coll"))continue;
        const matches=rows.filter(x=>(filter!=="mine"||x.mine) && (x.name+" "+(x.tokenid||"")).toLowerCase().includes(search.toLowerCase()));
        if(!matches.length)continue;
        visible+=matches.length;
        const group=element("section"),grid=element("div","atelier-grid at-"+({coll:"collections",nft:"nfts",tok:"tokens"}[name]));
        group.append(sectionHead(title,String(matches.length)),grid);matches.forEach(row=>card(row,grid));sections.append(group);
      }
      if(!visible){
        const empty=pane("Empty catalogue");empty.append(element("h2","at-display",t(search?"No matching items.":"No lots yet")),
          element("p","at-note",t("Create your first piece in the Studio, or adopt existing StateNFT collections from your wallet.")),
          button(t("Open the studio"),()=>openStudio(),"at-primary at-action"),button(t("Scan wallet"),scanWallet,"at-action"));sections.append(empty);
      }
      loadEditionImages(sections);
    }
    input.oninput=()=>{search=input.value;results();};results();
  }
  function watchDeparture(wallet, token, coin) {
    let remaining=20;
    const poll=()=>{
      const timer=setTimeout(async()=>{
        watchers.delete(timer);
        if (activeView!=="atelier" || snapshot?.walletId!==wallet) return;
        let gone=false;
        try { gone=await api.atelierDeparture(wallet,token,coin); } catch {}
        if (activeView!=="atelier" || snapshot?.walletId!==wallet) return;
        if (gone) {toast(t("Coin has left the wallet."));await open();return;}
        if (--remaining>0) poll();
        else toast(t("Check History and your balance before trying this payment again."));
      },20000);
      watchers.add(timer);
    };
    poll();
  }
  async function transfer(row, form) {
    const to = form.elements.recipient.value.trim();
    if (!to || !await showConfirm(t("NFT transfer"), [TOK.tokenName(row.token,row.tokenid),row.amount,row.tokenid,row.coinid,to].join("\n"), t("Transfer"), true) || !form.isConnected) return;
    const submit = form.querySelector("button"); submit.disabled = true;
    try {
      const wallet=snapshot.walletId;
      const result = await api.atelierTransfer(row.coinid,to,wallet);
      if (snapshot?.walletId === wallet) watchDeparture(wallet,row.tokenid,row.coinid);
      toast(result?.unknown ? t("Check History and your balance before trying this payment again.") : t("Transfer submitted. Check History for confirmation."));
      await open();
    } catch (e) { toast(ipcError(e),"err"); }
    finally { if (form.isConnected) submit.disabled = false; }
  }
  async function exportArt(image, name, action) {
    try {
      await image.decode();
      if (!image.isConnected || image.dataset.editionImage && image.src === image.dataset.placeholder) throw Error(t("Could not read the artwork."));
      const width=image.naturalWidth, height=image.naturalHeight;
      if (!width || !height) throw Error(t("Could not read the artwork."));
      const ratio = Math.min(1,4096/Math.max(width,height));
      const canvas=document.createElement("canvas");
      canvas.width=Math.max(1,Math.round(width*ratio));canvas.height=Math.max(1,Math.round(height*ratio));
      canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);
      const file=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
      if (!file || file.size > 32 * 1024 * 1024) throw Error(t("Could not read the artwork."));
      if (image.isConnected) await api.atelierArtwork(action,name,new Uint8Array(await file.arrayBuffer()));
    } catch(e) {toast(ipcError(e),"err");}
  }
  function viewer(row,lots,index) {
    const dialog=element("dialog","atelier-viewer");dialog.setAttribute("aria-label",row.name);
    let showSheet=true, showChrome=true;
    function paint() {
      const coin=lots.at(index),idx=coin?.edition||index+1,size=Math.max(Number(row.size)||0,lots.length,1);
      const picture=artwork(row.icon,row.tokenid||String(row.id),coin), info=element("section","atelier-inspector");
      const top=element("div","at-view-bar"),backButton=button("‹",()=>dialog.close(),"at-view-back");
      backButton.setAttribute("aria-label",t("Close"));
      const toggle=button(t("Lot")+" ⓘ",()=>{showSheet=!showSheet;info.hidden=!showSheet;toggle.setAttribute("aria-expanded",String(showSheet));});
      toggle.setAttribute("aria-expanded",String(showSheet));
      top.append(backButton,element("strong","",t("Lot")+" "+String(idx).padStart(3,"0")+" / "+String(size).padStart(3,"0")),toggle);
      const grip=element("div","at-grip");
      info.append(grip,element("p","at-lot",t("Lot")+" "+String(idx).padStart(3,"0")+" / "+String(size).padStart(3,"0")),
        element("h2","at-display",row.name));
      if(row.description)info.append(element("p","at-view-desc",row.description));
      const traits=row.itemtraits?.[coin?.edition]||row.attributes;
      if(Array.isArray(traits) && traits.length){
        const traitGrid=element("div","at-traits");for(const trait of traits)if(typeof trait?.trait_type==="string" && ["number","string"].includes(typeof trait.value)){
          traitGrid.append(countRow(trait.trait_type,String(trait.value)));
        }
        info.append(traitGrid);
      }
      for(const [field,label] of [["externalurl","External URL"],["webvalidate","Web validation URL"],["base","Base URL"],["icon","Icon"]]){
        const value=row[field];if(typeof value!=="string" || !/^(?:https?|ar|ipfs):\/\//i.test(value))continue;
        const line=countRow(label,"");line.lastChild.replaceWith(button(value,async()=>{try{await api.atelierLink(snapshot.walletId,row.tokenid,field);}catch(e){toast(ipcError(e),"err");}},"at-link"));info.append(line);
      }
      if(row.webvalidate && row.tokenid){
        const badge=element("span");badge.innerHTML=tokIconHtml(row.tokenid,{name:{name:row.name,webvalidate:row.webvalidate}},false);info.append(badge);
      }
      info.append(sectionHead("Details"));for(const [name,val] of [["Mode",row.mode==="url"?t("URL-hosted"):t("Embedded")],["Editions",size],["File type",row.mode==="url"&&row.ext]])if(val)info.append(countRow(name,val));
      for(const state of coin?.state||[]){
        const val=String(state.data);info.append(countRow(t("State")+" "+state.port,Number(state.port)===1 && /^\[.{24}/.test(val)?t("Embedded image")+" ("+val.length+")":val));
      }
      for(const [name,val] of [["Address",coin?.address],["Creator key",row.creatorpk],["Creator address",row.creatoraddr],["Token ID",row.tokenid],["Coin ID",coin?.coinid]])if(val)info.append(identifier(t(name),val));
      if(row.id || coin?.collection)info.append(countRow("Contract",t(row.webvalidate?"Locked + web validate":"Locked edition")));
      const acts=element("div","at-actions");
      if(canTransfer(coin))acts.append(button(t("Transfer"),()=>{
        plate=coin;selected=row;section="transfer";dialog.close();draw();root().querySelector(".atelier-transfer [name=recipient]")?.focus();
      },"at-action at-primary"));
      const img=picture.querySelector("img");
      if(img)acts.append(button(t("Save"),()=>exportArt(img,row.name,"save"),"at-action"),button(t("Copy artwork"),()=>exportArt(img,row.name,"copy"),"at-action"));
      info.append(acts);
      const step=d=>{const n=index+d;if(n<0 || n>=lots.length)return;index=n;paint();};
      const arrows=element("div","at-view-arrows");
      for(const [d,glyph,name] of [[-1,"‹","Previous"],[1,"›","Next"]]){
        const b=button(glyph,()=>step(d));b.setAttribute("aria-label",t(name));b.disabled=index+d<0||index+d>=lots.length;arrows.append(b);
      }
      let press=null,zoomed=false;
      picture.onpointerdown=e=>{if(e.isPrimary){press={id:e.pointerId,x:e.clientX,y:e.clientY};picture.setPointerCapture(e.pointerId);}};
      picture.onpointercancel=()=>{press=null;};
      picture.onpointerup=e=>{
        if(!press || e.pointerId!==press.id)return;const dx=e.clientX-press.x,dy=e.clientY-press.y;press=null;
        if(!zoomed && Math.abs(dx)>48 && Math.abs(dx)>1.5*Math.abs(dy)){step(dx<0?1:-1);return;}
        if(Math.abs(dx)+Math.abs(dy)<10){showChrome=!showChrome;top.hidden=!showChrome;arrows.hidden=!showChrome;info.hidden=!showChrome||!showSheet;}
      };
      picture.ondblclick=()=>{zoomed=!zoomed;picture.classList.toggle("at-zoomed",zoomed);};
      dialog.onkeydown=e=>{if(e.key==="ArrowLeft"||e.key==="ArrowRight"){e.preventDefault();step(e.key==="ArrowLeft"?-1:1);}};
      top.hidden=!showChrome;arrows.hidden=!showChrome;info.hidden=!showChrome||!showSheet;
      dialog.replaceChildren(picture,top,arrows,info);loadEditionImages(dialog);
    }
    dialog.onclose=()=>dialog.remove();root().append(dialog);paint();dialog.showModal();
  }
  function canTransfer(coin) {
    return coin?.coinid && coins.some(owned=>owned.coinid.toLowerCase()===coin.coinid.toLowerCase()) &&
      !coin.pending && coin.age>=3 && (!coin.collection || coin.edition);
  }
  function detail(host) {
    const row=selected, owned=coins.filter(c=>c.tokenid===row.tokenid);
    const ownedIds=new Set(owned.map(c=>c.coinid.toLowerCase()));
    const metadataToken={name:{name:row.name,mode:row.mode,base:row.base,ext:row.ext,url:row.icon}};
    const surveyed=(survey?.coins||[]).filter(c=>!ownedIds.has(c.coinid.toLowerCase())).map(c=>({...c,token:metadataToken}));
    const known=owned.concat(surveyed).sort((a,b)=>Number(a.edition||Infinity)-Number(b.edition||Infinity));
    const byIndex=new Map();
    for(const coin of known)if(coin.edition && !byIndex.has(String(coin.edition)))byIndex.set(String(coin.edition),coin);
    // StateNft.items presents every numbered plate, including plates the current node has not seen.
    // Read the metadata range lazily so a large circulating supply cannot allocate a huge grid.
    const lots=row.id && Number.isSafeInteger(row.size) && row.size>0 ? {
      length:row.size,at:i=>byIndex.get(String(i+1)) || {edition:String(i+1),tokenid:row.tokenid,collection:true,token:metadataToken}
    }:known;
    const hero=button(t("View artwork"),()=>viewer(row,lots,0),"atelier-hero");
    hero.setAttribute("aria-label",t("View artwork"));hero.replaceChildren(artwork(row.icon,row.tokenid||String(row.id),lots.at(0)));host.append(hero);
    const range=(row.size?t("Lot")+" 001 — "+String(row.size).padStart(3,"0")+" · ":"")+t(row.mode==="url"?"Hosted editions":"Embedded editions");
    host.append(element("p","at-lot",range));
    const facts=pane(),head=element("div","at-card-title"),tok=element("button","at-hash",shortId(row.tokenid));
    if(row.tokenid)tok.dataset.copy=row.tokenid;head.append(tok,status(row));facts.append(head,
      countRow("Editions",row.size||0),countRow("Sealed",(row.stamped||0)+" / "+(row.size||0)),countRow("In custody",owned.length));
    if(row.error)facts.append(element("p","at-error",row.error));
    if(survey?.partial)facts.append(element("p","at-note",t("Some editions could not be checked.")));
    host.append(facts);
    const mint=mintState?.collections.find(c=>c.id===row.id);
    if(mint && !["DONE","BURIED"].includes(mint.phase)){
      const recovery=element("div","atelier-recovery");recovery.innerHTML=nftMintActivityRow(mint,mintState.payments);
      wireNftActivity(recovery,snapshot.walletId,api.atelierRecover,open);host.append(recovery);
    }
    const actions=element("div","at-actions");actions.append(button(t("Refresh"),()=>inspect(row),"at-action"));
    if(row.id && owned.length)actions.append(button(t("Bury"),()=>{section="bury";draw();},"at-action"));
    if(owned.length)actions.append(button(t("List in my shop"),openAtelierShop,"at-action"));host.append(actions);
    const deliverable=owned.filter(c=>c.edition && !c.pending);
    if(window.AtelierDispatch && row.id && row.tokenid && snapshot.walletId && (deliverable.length || dropStatus)){
      const dispatchText=(key,...args)=>window.AtelierDispatchMessages.get(window.I18N?.lang() || "en",key,args);
      const btn=dropStatus?t("Airdrop"):dispatchText("gallery_send_lots",deliverable.length);
      host.append(button(btn,()=>{
        section="dispatch";root().replaceChildren();
        child=window.AtelierDispatch.open(root(),{wallet:snapshot.walletId,token:row.tokenid,name:row.name,items:deliverable,onClose:()=>{section="gallery";inspect(row);}});
      },"at-action"));
    }
    host.append(sectionHead("The lots — tap to view",lots.length));
    const grid=element("div","atelier-lots"),perPage=60;
    lotPage=Math.min(lotPage,Math.max(0,Math.ceil(lots.length/perPage)-1));
    for(let i=lotPage*perPage;i<Math.min(lots.length,(lotPage+1)*perPage);i++){
      const coin=lots.at(i);
      const b=button("",()=>{plate=coin;viewer(row,lots,i);},"at-lot-tile");
      const isOwned=!!coin.coinid && ownedIds.has(coin.coinid.toLowerCase());b.classList.toggle("at-owned",isOwned);
      const idx=String(coin.edition || i+1).padStart(2,"0");
      b.setAttribute("aria-label",t("Lot")+" "+idx);b.append(artwork(row.icon,row.tokenid,coin),element("span","at-lot-tag",idx));grid.append(b);
    }
    if(lots.length>perPage){
      const pager=element("div","at-actions");
      for(const [direction,caption] of [[-1,"Previous"],[1,"Next"]]){
        const b=button(t(caption),()=>{lotPage+=direction;draw();root().querySelector(".atelier-lots")?.scrollIntoView({block:"start"});},"at-action");
        b.disabled=lotPage+direction<0 || (lotPage+direction)*perPage>=lots.length;pager.append(b);
      }
      host.append(pager);
    }
    if(lots.length)host.append(grid);else host.append(element("p","at-note",t("No item coins visible on this node yet.")));
    loadEditionImages(host);
  }
  function drawTransfer(host) {
    const coin=coins.find(c=>c.coinid===plate?.coinid);
    if(!canTransfer(coin)){host.append(element("p","at-note",t("This lot is unavailable for transfer.")));return;}
    const picture=artwork(selected.icon,selected.tokenid,coin);picture.classList.add("at-transfer-art");host.append(picture);
    const facts=pane("Deed of transfer");
    facts.append(element("p","at-note",t("Every state port is replayed verbatim — the sealed identity survives the move.")),
      countRow("Identity",coin.edition?"port 0 = "+coin.edition:"—"),countRow("Image",t(selected.mode==="url"?"Hosted":"Embedded")));host.append(facts);
    const form=element("form","atelier-transfer"),label=element("label","at-kicker",t("Recipient address")),recipient=element("input");
    recipient.name="recipient";recipient.required=true;recipient.placeholder="Mx… or 0x…";label.append(recipient);
    const go=element("button","at-action at-primary",t("Transfer this lot"));form.append(label,go);host.append(form);
    form.onsubmit=e=>{e.preventDefault();transfer(coin,form);};loadEditionImages(host);
  }
  function drawBury(host) {
    const row=selected,owned=coins.filter(c=>c.tokenid===row.tokenid),wallet=snapshot.walletId;
    host.append(element("p","at-lot",t("Final lot — irreversible")),element("h2","at-display",row.name));
    const facts=pane();facts.append(countRow("Owned coins",owned.length),countRow("Contract","RETURN FALSE"));host.append(facts);
    const warn=pane("Burial is permanent");warn.append(element("p","at-note",t("Only coins in your custody are buried. Collectors' holdings are untouched.")));host.append(warn);
    const form=element("form","atelier-transfer"),label=element("label","at-kicker",t("Collection name")),input=element("input");input.placeholder=row.name;input.required=true;label.append(input);
    const submit=element("button","at-action at-primary",t("Bury permanently"));submit.disabled=true;
    input.oninput=()=>{submit.disabled=input.value!==row.name || !owned.length;};form.append(label,submit);host.append(form);
    form.onsubmit=async e=>{
      e.preventDefault();if(input.value!==row.name || !owned.length || !await showConfirm(t("Bury permanently"),[row.name,row.tokenid,...owned.map(c=>c.coinid)].join("\n"),t("Bury permanently"),true) || !form.isConnected)return;
      submit.disabled=true;
      try{await api.atelierBury(wallet,row.tokenid,owned.map(c=>c.coinid));section="gallery";await open();}
      catch(err){toast(ipcError(err),"err");}finally{if(form.isConnected)submit.disabled=input.value!==row.name;}
    };
  }
  function draw() {
    if(activeView!=="atelier" || !snapshot)return;
    const titles={manage:"Manage",scan:"Scan wallet",log:"Engine log",bury:"The Graveyard",transfer:"Lot "+String(plate?.edition || 1).padStart(3,"0")};
    const toDetail=()=>{section="gallery";draw();};
    const scroll=root().querySelector(".at-content")?.scrollTop || 0;
    const viewKey=section+"|"+(selected?.id||selected?.tokenid||"")+"|"+filter;
    const goBack=section==="scan" || section==="log"?showManage:section==="bury" || section==="transfer"?toDetail:selected?back:null;
    const body=frame(root(),{title:titles[section]?t(titles[section]):selected?.name||"Atelier",active:["gallery","manage"].includes(section)?section:null,back:goBack,wordmark:!selected && section==="gallery"});
    if(snapshot.unavailable)body.append(element("p","at-note",t("Some tokens could not be checked.")));
    if(section==="manage")manage(body);
    else if(section==="transfer")drawTransfer(body);
    else if(section==="bury")drawBury(body);
    else if(section==="scan"){
      const rows=snapshot.collections.filter(r=>(snapshot.scanned||[]).includes(r.tokenid?.toLowerCase()));
      const info=pane("Survey in progress");info.append(element("p","at-note",scanBusy?t("Reading tokens, matching the StateNFT contract fingerprint…"):String(rows.length)+" "+t("collections in the catalogue")));
      if(scanBusy){const p=element("progress");p.setAttribute("aria-label",t("Scanning…"));info.append(p);}
      body.append(info,sectionHead("Collections found",scanBusy?"":rows.length));
      for(const row of rows)body.append(button(row.name,()=>{section="gallery";inspect(row);},"at-action"));
      if(!scanBusy)body.append(button(t("Done"),back,"at-action at-primary"));
    }else if(section==="log"){
      const text=logLines.join("\n"),actions=element("div","at-actions"),copyLog=button(t("Copy"),()=>copy(text),"at-action"),clear=button(t("Clear"),()=>showLog(true),"at-action");
      copyLog.disabled=clear.disabled=!text;actions.append(copyLog,clear);body.append(actions,element("pre","atelier-log",text||t("No entries yet.")));
    }else if(selected)detail(body);else drawList(body);
    if(lastView===viewKey)body.scrollTop=scroll;lastView=viewKey;
  }
  async function showLog(clear) {
    const wallet=snapshot.walletId, ticket=++request;
    section="log";
    const current=()=>activeView==="atelier" && request===ticket && section==="log" && snapshot?.walletId===wallet;
    try {
      const lines=await api.atelierEngineLog(wallet,clear);
      if (current()) {logLines=lines;draw();}
    } catch(e) {
      if (current()) {section="manage";draw();toast(ipcError(e),"err");}
    }
  }
  async function openStudio(lane) {
    if(!snapshot?.walletId){toast(t("Start your node first."));return;}
    section="studio";
    const wallet=snapshot.walletId, ticket=++request;
    await draftFlush;
    if (activeView!=="atelier" || section!=="studio" || request!==ticket || snapshot?.walletId!==wallet) return;
    root().replaceChildren();
    try { await window.AtelierStudio.open(root(),{walletId:wallet,lane,onClose:()=>{section="gallery";open();},onGallery:()=>{section="gallery";open();},onManage:()=>{section="manage";open();}}); }
    catch(e) { if (activeView==="atelier" && request===ticket) {section="gallery";draw();toast(ipcError(e),"err");} }
  }
  function scanWallet() {
    request++;section="scan";selected=null;plate=null;
    scanBusy=true;draw();
    return open();
  }
  function manage(host) {
    const w=snapshot.walletId, node=pane("Node");
    node.append(element("strong","",t(w?"Minima Core connected":"Not paired")),countRow("Last response",t(w?"Received":"None yet")),
      button(t("Engine log"),()=>showLog(false),"at-action"),button(t("Reconnect"),open,"at-action"),button(t("Open Minima Core"),()=>selectTab("node"),"at-action"));
    const engine=pane("Mint engine"),active=(mintState?.collections || []).filter(x=>!["DONE","BURIED"].includes(x.phase));
    engine.append(element("p","at-note",t("Keep Pandamonium Desktop and your node running while the engine seals editions.")));
    for(const c of active)engine.append(button(c.name+" · "+phaseLabel(c.phase),()=>{const row=snapshot.collections.find(r=>r.id===c.id);if(row){section="gallery";inspect(row);}},"at-action"));
    const wallet=pane("Wallet");wallet.append(element("p","at-note",t("Adopt StateNFT collections already in this wallet — including mints from other devices or the CLI.")),
      button(t("Scan wallet"),scanWallet,"at-action at-primary"));
    const hosting=pane("Hosting"),def=countRow("Default",t("None yet"));
    hosting.append(element("p","at-note",t("Upload chosen photos to your own storage and auto-fill the mint's hosted URLs — SFTP, WebDAV, IPFS or GitHub.")),def);
    if(window.AtelierHosts){
      hosting.append(button(t("Manage destinations"),()=>{
        if(!w){toast(t("Start your node first."));return;}
        section="hosting";child=window.AtelierHosts.open(root(),{app:"atelier",walletId:w,onClose:()=>{section="manage";draw();}});
      },"at-action at-primary"));
      window.mcd?.atlHosts?.list?.().then(rows=>{const d=rows.find(r=>r.def);if(d && def.isConnected)def.lastChild.textContent=d.label+" · "+d.type;}).catch(()=>{});
    }
    const app=pane("Colophon");app.append(countRow("App","Atelier — StateNFT Studio"),countRow("Version","0.7.19"));
    host.append(node,engine,wallet,hosting,app);
  }
  async function open() {
    if (["dispatch","studio","hosting"].includes(section)) return;
    const epoch = ++sequence;
    if(typeof running!=="undefined" && !running){
      snapshot={walletId:null,collections:[],holdings:[],scanned:[]};coins=[];mintState=null;selected=null;scanBusy=false;
      if(entered)draw();else launch();
      return;
    }
    try {
      const next = await api.atelierGallery(section === "scan");
      const [pieces,journal] = await Promise.all([api.nftList(),api.atelierStatus()]);
      if (epoch !== sequence || activeView !== "atelier") return;
      if (journal?.id !== next.walletId || pieces.some(c => c.wallet !== next.walletId)) throw Error(t("The node wallet changed. Review the action again."));
      if (snapshot?.walletId !== next.walletId) { selected = null; plate = null; logLines=[]; if(section==="log")section="manage"; }
      const editing = snapshot?.walletId === next.walletId && (
        root().querySelector("dialog[open]") || root().querySelector(".atelier-transfer input:focus,.atelier-search:focus"));
      snapshot = next; coins = pieces; mintState = journal;scanBusy=false;entered=true;
      if (selected) selected = next.collections.concat(next.holdings).find(r => selected.id ? selected.id === r.id : selected.tokenid === r.tokenid);

      if (!editing) draw();
    } catch (e) {
      if (epoch !== sequence || activeView !== "atelier") return;
      scanBusy=false;const host=frame(root(),{title:t("Atelier"),wordmark:true});host.append(element("p","at-note",ipcError(e)),button(t("Retry"),open,"at-action"));
    }
  }
  document.addEventListener("keydown",event=>{
    if (activeView!=="atelier" || section!=="gallery" || document.querySelector("dialog[open]")) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==="n" && window.AtelierStudio && snapshot) {
      event.preventDefault();openStudio("Collection");return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==="f") {
      event.preventDefault();back();const q=root().querySelector(".atelier-search");if(q){q.hidden=false;q.focus();}return;
    }
    if (event.target.closest("input,select,textarea,[contenteditable=true]")) return;
    if (selected && event.key==="Escape") {event.preventDefault();back();return;}
    if (selected && ["ArrowLeft","ArrowRight"].includes(event.key)) {
      const buttons=[...root().querySelectorAll(".atelier-lots button")];
      const index=buttons.indexOf(document.activeElement);
      const next=buttons[index+(event.key==="ArrowRight"?1:-1)];
      if(next){event.preventDefault();next.focus();}
    }
  });
  return {open,leave,frame,identicon};
})();
window.AtelierGallery=AtelierGallery;
