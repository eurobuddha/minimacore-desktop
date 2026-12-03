"use strict";

const AtelierGallery = (() => {
  let sequence = 0, snapshot = null, coins = [], filter = "All", search = "", selected = null, plate = null;
  let survey = null, request = 0, page = 0, section = "gallery", child = null, mintState = null;
  let logLines=[], draftFlush=Promise.resolve();
  const watchers = new Set();
  function leave() {
    sequence++; request++;
    for (const timer of watchers) clearTimeout(timer);
    watchers.clear(); mintState=null; logLines=[];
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
    selected = row; plate = null; survey = null; page = 0; draw();
    if (!row.id || !row.tokenid) return;
    const live = () => request === ticket && activeView === "atelier" && section === "gallery" && snapshot?.walletId === wallet && selected?.id === row.id;
    try {
      if (row.mine && row.phase === "DONE") {
        await api.atelierRecover(wallet,row.id,"checkDone");
        if (!live()) return;
        await open();
      }
      if (!live()) return;
      const result = await api.atelierSurvey(wallet,row.tokenid);
      if (live()) { survey = result; draw(); }
    } catch (e) { if (live()) { survey = {coins:[],partial:true}; draw(); toast(ipcError(e),"err"); } }
  }
  function card(row, body) {
    const cover = element("button", "atelier-card");
    const piece = coins.find(c => c.tokenid === row.tokenid && c.edition);
    cover.append(artwork(row.icon, row.tokenid || String(row.id), piece), element("strong","",row.name));
    if (row.phase && !["DONE","BURIED","DAMAGED"].includes(row.phase) && row.size > 0) {
      const progress = element("progress"); progress.max=row.size; progress.value=row.stamped || 0; progress.setAttribute("aria-label",t("Mint"));cover.append(progress);
    }
    const caption = row.phase ? phaseLabel(row.phase) + " · " + String(row.size || 0) : [row.ticker,row.balance].filter(Boolean).join(" · ");
    cover.append(element("span", "atelier-caption", caption));
    if (row.tokenid && row.webvalidate) {
      const validation=element("span","atelier-verification");
      validation.innerHTML=tokIconHtml(row.tokenid,{name:{webvalidate:row.webvalidate}},false);
      cover.append(validation);
    }
    cover.onclick = () => inspect(row);
    if (row.kind === "Token") {
      cover.classList.add("atelier-token-row");
      const line=element("div","atelier-token");
      line.append(cover,identifier(t("Token ID"),row.tokenid));
      body.append(line);
    } else body.append(cover);
  }
  function drawList(host) {
    const nav = element("div","atelier-filters");
    for (const kind of ["All","Collections","NFTs","Tokens","Mine"]) {
      const b = button(t(kind), () => { filter = kind; draw(); });
      b.setAttribute("aria-pressed", String(filter === kind));
      nav.append(b);
    }
    const input = element("input","atelier-search");
    input.type = "search"; input.setAttribute("aria-label", t("Search")); input.placeholder = t("Search"); input.value = search;
    nav.append(input,button(t("Scan wallet"),scanWallet)); host.append(nav);
    const sections = element("div","atelier-sections"); host.append(sections);
    function results() {
      sections.replaceChildren();
      const matches = row => (row.name + " " + (row.tokenid || "")).toLowerCase().includes(search.toLowerCase());
      const groups = [
        ["Collections",snapshot.collections],
        ["NFTs",snapshot.holdings.filter(r => r.kind === "NFT")],
        ["Tokens",snapshot.holdings.filter(r => r.kind === "Token")]
      ];
      let visible = 0;
      for (const [name, rows] of groups) {
        if (filter !== "All" && filter !== name && filter !== "Mine") continue;
        const found = rows.filter(matches).filter(r => filter !== "Mine" || r.mine);
        if (!found.length) continue;
        visible += found.length;
        const group = element("section"), grid = element("div","atelier-grid");
        if (name === "Tokens") grid.classList.add("atelier-token-list");
        group.append(element("h2","",t(name) + " · " + String(found.length)),grid);
        for (const row of found) card(row,grid);
        sections.append(group);
      }
      if (!visible) sections.append(element("p","atelier-empty",t("No matching items.")));
      loadEditionImages(sections);
    }
    input.oninput = () => { search = input.value; results(); };
    results();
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
      if (!image.isConnected || image.dataset.editionImage && image.src === TOK.identiconDataUri(selected?.tokenid || "")) throw Error(t("Could not read the artwork."));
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
    const dialog=element("dialog","atelier-viewer");
    const close=()=>dialog.close();
    function paint() {
      const coin=lots[index];
      const picture=artwork(row.icon,row.tokenid || String(row.id),coin);
      const info=element("section","atelier-inspector");
      info.append(element("h2","",row.name),button(t("Close"),close));
      if (lots.length>1) {
        const nav=element("div","atelier-lots");
        const previous=button(t("Previous"),()=>{index--;paint();}),next=button(t("Next"),()=>{index++;paint();});
        previous.disabled=index<=0;next.disabled=index>=lots.length-1;
        nav.append(previous,element("span","","#"+(coin?.edition || index+1)),next);info.append(nav);
      }
      if (row.description) info.append(element("p","",row.description));
      const traits=row.itemtraits?.[coin?.edition] || row.attributes;
      if (Array.isArray(traits)) for (const trait of traits) {
        if (typeof trait?.trait_type==="string" && ["number","string"].includes(typeof trait.value)) info.append(identifier(trait.trait_type,String(trait.value)));
      }
      for (const [label,value] of [["Token ID",row.tokenid],["Coin ID",coin?.coinid],["Address",coin?.address],["Creator key",row.creatorpk],["Creator address",row.creatoraddr],
          ["Mode",row.mode==="url"?t("URL-hosted"):row.mode?t("Embedded"):""],["Editions",row.size],["File type",row.mode==="url" && row.ext],
          ["Contract",row.id || coin?.collection ? t(row.webvalidate?"Locked + web validate":"Locked edition"):""]]) {
        if(value) info.append(identifier(t(label),String(value)));
      }
      for (const port of coin?.state || []) info.append(identifier(t("State")+" "+port.port,String(port.data)));
      for (const [field,label] of [["externalurl","External URL"],["webvalidate","Web validation URL"],["base","Base URL"],["icon","Icon"]]) {
        const value=row[field];
        if (typeof value!=="string" || !/^(?:https?|ar|ipfs):\/\//i.test(value)) continue;
        const box=identifier(t(label),value);
        box.append(button(t("Open"),async()=>{try{await api.atelierLink(snapshot.walletId,row.tokenid,field);}catch(e){toast(ipcError(e),"err");}}));
        info.append(box);
      }
      if (row.webvalidate && row.tokenid) {
        const badge=element("span");badge.innerHTML=tokIconHtml(row.tokenid,{name:{name:row.name,webvalidate:row.webvalidate}},false);info.append(badge);
      }
      if (canTransfer(coin)) info.append(button(t("Transfer"),()=>{
        plate=coin;close();draw();root().querySelector(".atelier-transfer [name=recipient]")?.focus();
      }));
      const img=picture.querySelector("img");
      if(img) info.append(button(t("Save artwork"),()=>exportArt(img,row.name,"save")),button(t("Copy artwork"),()=>exportArt(img,row.name,"copy")));
      dialog.replaceChildren(picture,info);
      loadEditionImages(dialog);
    }
    dialog.onkeydown=event=>{
      if (event.key==="ArrowLeft" && index>0) {event.preventDefault(); index--;paint();}
      if (event.key==="ArrowRight" && index<lots.length-1) {event.preventDefault(); index++;paint();}
    };
    dialog.onclose=()=>{dialog.remove();};
    root().append(dialog);paint();dialog.showModal();
  }
  function canTransfer(coin) {
    return coin && coins.some(owned=>owned.coinid.toLowerCase()===coin.coinid.toLowerCase()) &&
      !coin.pending && coin.age>=3 && (!coin.collection || coin.edition);
  }
  function detail(host) {
    const row = selected, owned = coins.filter(c => c.tokenid === row.tokenid);
    const ownedIds = new Set(owned.map(c => c.coinid.toLowerCase()));
    const metadataToken = {name:{name:row.name,mode:row.mode,base:row.base,ext:row.ext,url:row.icon}};
    const seen = (survey?.coins || []).filter(c => !ownedIds.has(c.coinid.toLowerCase()));
    const lots = owned.concat(seen.map(c => ({...c,token:metadataToken})))
      .sort((a,b) => Number(a.edition || Infinity) - Number(b.edition || Infinity));
    const current = lots.find(c => c.coinid === plate?.coinid) || lots[0];
    host.append(button(t("Gallery"), back, "atelier-back"),button(t("Refresh"),()=>inspect(row),"atelier-back"));
    const split = element("div","atelier-split"), wall = element("section","atelier-wall"), inspector = element("section","atelier-inspector");
    const hero=button(t("View artwork"),()=>viewer(row,lots,Math.max(0,lots.indexOf(current))),"atelier-hero");
    hero.setAttribute("aria-label",t("View artwork")); hero.replaceChildren(artwork(row.icon,row.tokenid || String(row.id),current));
    wall.append(hero);
    const image = wall.querySelector("img");
    if (image) {
      const actions=element("div","atelier-filters");
      for (const [op,label] of [["save","Save artwork"],["copy","Copy artwork"]]) {
        actions.append(button(t(label),()=>exportArt(image,row.name+(current?.edition?"-"+current.edition:""),op)));
      }
      wall.append(actions);
    }
    if (lots.length) {
      const grid = element("div","atelier-lots");
      for (const coin of lots.slice(page * 24, (page + 1) * 24)) {
        const b = button(coin.edition ? "#" + coin.edition : t("Details"),()=>{plate=coin;draw();});
        b.prepend(artwork(row.icon,row.tokenid,coin));
        if (ownedIds.has(coin.coinid.toLowerCase())) b.append(element("small","",t("Mine")));
        b.setAttribute("aria-pressed",String(current === coin)); grid.append(b);
      }
      wall.append(grid);
      if (page > 0) wall.append(button(t("Previous"),()=>{page--;draw();}));
      if ((page + 1) * 24 < lots.length) wall.append(button(t("Next"),()=>{page++;draw();}));
    }
    if (survey?.partial) wall.append(element("p","",t("Some editions could not be checked.")));
    inspector.append(element("h2","",row.name));
    if (row.id) {
      const summary=[t("Editions")+" · "+row.size,t("Mine")+" · "+owned.length,t(row.mode==="url"?"URL-hosted":"Embedded")];
      if(current?.edition)summary.unshift(t("Lot")+" "+String(current.edition).padStart(3,"0"));
      inspector.append(element("p","atelier-caption",summary.join(" / ")));
    }
    if (row.description) inspector.append(element("p","",row.description));
    if (row.phase) {
      const rail = element("ol","atelier-rail");
      for (const phase of ["CREATE","MOVE","SPLIT","STAMP","DONE"]) {
        const step=element("li","",phaseLabel(phase));
        if (phase === row.phase) step.setAttribute("aria-current","step");
        rail.append(step);
      }
      inspector.append(rail,element("p","atelier-phase",phaseLabel(row.phase)));
    }
    if (row.tokenid && row.webvalidate) {
      const validation=element("span");validation.innerHTML=tokIconHtml(row.tokenid,{name:{name:row.name,webvalidate:row.webvalidate}},false);inspector.append(validation);
    }
    const metadata=element("dl");
    for(const [k,v] of [["Token ID",row.tokenid],["Creator key",row.creatorpk],["Creator address",row.creatoraddr],
      ["Coin ID",current?.coinid],["Address",current?.address],["Base URL",row.base],["Web validation URL",row.webvalidate],["External URL",row.externalurl]]) {
      if (v) metadata.append(identifier(t(k),v));
    }
    inspector.append(metadata);
    if (row.tokenid && owned.length) inspector.append(button(t("List in my shop"),openAtelierShop));
    const mint=mintState?.collections.find(c=>c.id===row.id);
    if (mint && !["DONE","BURIED"].includes(mint.phase)) {
      const recovery=element("div","atelier-recovery");
      recovery.innerHTML=nftMintActivityRow(mint,mintState.payments);
      wireNftActivity(recovery,snapshot.walletId,api.atelierRecover,open);
      inspector.append(recovery);
    }
    if (window.AtelierDispatch && row.id && row.tokenid && snapshot.walletId) {
      inspector.append(button(t("Airdrop"),()=> {
        section = "dispatch";
        root().replaceChildren();
        child = window.AtelierDispatch.open(root(),{wallet:snapshot.walletId,token:row.tokenid,items:owned,onClose:()=>{section="gallery";open();}});
      }));
    }
    if (row.id && owned.length) {
      const form=element("form","atelier-transfer"), input=element("input");
      input.setAttribute("aria-label",t("Collection name")); input.placeholder=t("Collection name");
      const submit=element("button","",t("Bury permanently"));submit.disabled=true;
      input.oninput=()=>{submit.disabled=input.value !== row.name;};
      form.append(input,submit);inspector.append(form);
      form.onsubmit=async event=>{
        event.preventDefault();
        if (input.value !== row.name || !await showConfirm(t("Bury permanently"),[row.name,row.tokenid,...owned.map(c=>c.coinid)].join("\n"),t("Bury permanently"),true) || !form.isConnected) return;
        submit.disabled=true;
        try {await api.atelierBury(snapshot.walletId,row.tokenid,owned.map(c=>c.coinid)); await open();}
        catch(e){toast(ipcError(e),"err");}
        finally {if(form.isConnected) submit.disabled=input.value !== row.name;}
      };
    }
    if (current) {
      for (const port of current.state || []) inspector.append(identifier(t("State") + " " + port.port, String(port.data)));
    }
    if (row.error) inspector.append(element("p","",row.error));
    if (canTransfer(current)) {
      const form = element("form","atelier-transfer"), recipient = element("input");
      recipient.name="recipient"; recipient.required=true; recipient.placeholder=t("Recipient address"); recipient.setAttribute("aria-label",recipient.placeholder);
      form.append(recipient,element("button","",t("Transfer"))); inspector.append(form);
      form.onsubmit=e=>{e.preventDefault();transfer(current,form);};
    }
    split.append(wall,inspector); host.append(split); loadEditionImages(host);
  }
  function draw() {
    if (activeView !== "atelier" || !snapshot) return;
    const host = root(); host.replaceChildren();
    const title = element("header","atelier-header");
    title.append(element("h1","","Atelier"));
    const nav=element("nav","atelier-filters");
    nav.append(button(t("Gallery"),back));
    if (window.AtelierStudio) nav.append(button(t("Studio"),()=>openStudio()));
    nav.append(button(t("Manage"),()=>{section="manage";draw();}));
    title.append(nav);
    host.append(title);
    if (snapshot.unavailable) host.append(element("p","",t("Some tokens could not be checked.")));
    if (section === "manage") { manage(host); return; }
    if (section === "scan") {
      host.append(element("h2","",t("Scan wallet")));
      const matches=new Set(snapshot.scanned || []);
      const rows=snapshot.collections.filter(row=>matches.has(row.tokenid?.toLowerCase()));
      if (!rows.length) host.append(element("p","",t("No matching items.")));
      for (const row of rows) {
        const entry=element("section","atelier-settings");
        const owned=coins.filter(c=>c.tokenid.toLowerCase()===row.tokenid.toLowerCase());
        entry.append(button(row.name,()=>{section="gallery";inspect(row);}),
          element("p","",t("In your wallet")+" · "+owned.length+" / "+t("Editions")+" · "+row.size),
          identifier(t("Token ID"),row.tokenid));
        if (row.mine) entry.append(element("p","atelier-caption",t("Creator")));
        host.append(entry);
      }
      host.append(button(t("Done"),back));return;
    }
    if (section === "log") {
      const text=logLines.join("\n");
      const copyLog=button(t("Copy"),()=>copy(text)), clearLog=button(t("Clear"),()=>showLog(true));
      copyLog.disabled=clearLog.disabled=!text;
      host.append(button(t("Manage"),()=>{request++;section="manage";draw();}),element("h2","",t("Engine log")),
        copyLog,clearLog,element("pre","atelier-log",text || t("No entries yet.")));
      return;
    }
    if (selected) detail(host); else drawList(host);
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
    section="studio";
    const wallet=snapshot.walletId, ticket=++request;
    await draftFlush;
    if (activeView!=="atelier" || section!=="studio" || request!==ticket || snapshot?.walletId!==wallet) return;
    root().replaceChildren();
    try { await window.AtelierStudio.open(root(),{walletId:wallet,lane,onClose:()=>{section="gallery";open();}}); }
    catch(e) { if (activeView==="atelier" && request===ticket) {section="gallery";draw();toast(ipcError(e),"err");} }
  }
  function scanWallet() {
    request++;section="scan";selected=null;plate=null;
    root().replaceChildren(element("p","",t("Scanning…")));
    return open();
  }
  function manage(host) {
    const controls=element("section","atelier-settings");
    controls.append(element("h2","",t("Wallet")));
    controls.append(button(t("Scan wallet"),scanWallet));
    if (window.AtelierHosts) controls.append(button(t("Manage destinations"),()=>{
      section="hosting"; host.replaceChildren();
      child=window.AtelierHosts.open(host,{app:"atelier",walletId:snapshot.walletId,onClose:()=>{section="manage";draw();}});
    }));
    const engine=element("section","atelier-settings");engine.append(element("h2","",t("Mint engine")));
    for (const row of mintState?.collections || []) {
      if (!["DONE","BURIED"].includes(row.phase)) engine.append(button(row.name+" · "+phaseLabel(row.phase),()=>{
        const found=snapshot.collections.find(c=>c.id===row.id);if(found){section="gallery";inspect(found);}
      }));
    }
    engine.append(button(t("Engine log"),()=>showLog(false)));
    const grid=element("div","atelier-manage-grid");grid.append(controls,engine);
    const version=element("p","atelier-caption");
    controls.append(version);
    api.appVersion().then(v=>{if(typeof v==="string" && version.isConnected)version.textContent="Pandamonium Desktop "+v;}).catch(()=>{});
    host.append(grid);
  }
  async function open() {
    if (["dispatch","studio","hosting"].includes(section)) return;
    const epoch = ++sequence;
    try {
      const next = await api.atelierGallery(section === "scan");
      const [pieces,journal] = await Promise.all([api.nftList(),api.atelierStatus()]);
      if (epoch !== sequence || activeView !== "atelier") return;
      if (journal?.id !== next.walletId || pieces.some(c => c.wallet !== next.walletId)) throw Error(t("The node wallet changed. Review the action again."));
      if (snapshot?.walletId !== next.walletId) { selected = null; plate = null; logLines=[]; if(section==="log")section="manage"; }
      const editing = snapshot?.walletId === next.walletId && (
        root().querySelector("dialog[open]") || root().querySelector(".atelier-transfer input:focus"));
      snapshot = next; coins = pieces; mintState = journal;
      if (selected) selected = next.collections.concat(next.holdings).find(r => selected.id ? selected.id === r.id : selected.tokenid === r.tokenid);

      if (!editing || !selected) draw();
    } catch (e) {
      if (epoch !== sequence || activeView !== "atelier") return;
      root().replaceChildren(element("p","",ipcError(e)),button(t("Retry"),open));
    }
  }
  document.addEventListener("keydown",event=>{
    if (activeView!=="atelier" || section!=="gallery" || document.querySelector("dialog[open]")) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==="n" && window.AtelierStudio && snapshot) {
      event.preventDefault();openStudio("Collection");return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==="f") {
      event.preventDefault();back();root().querySelector(".atelier-search")?.focus();return;
    }
    if (event.target.closest("input,select,textarea,[contenteditable=true]")) return;
    if (selected && event.key==="Escape") {event.preventDefault();back();return;}
    if (selected && ["ArrowLeft","ArrowRight"].includes(event.key)) {
      const buttons=[...root().querySelectorAll(".atelier-lots button")];
      const index=buttons.findIndex(b=>b.getAttribute("aria-pressed")==="true");
      const next=buttons[index+(event.key==="ArrowRight"?1:-1)];
      if(next){event.preventDefault();next.click();root().querySelector(".atelier-lots [aria-pressed=true]")?.focus();}
    }
  });
  return {open,leave};
})();
