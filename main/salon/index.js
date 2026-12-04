"use strict";
const fs=require("node:fs"),path=require("node:path"),{createHash}=require("node:crypto");
const D=require("./domain"),{createStore}=require("./store"),{createProfiles}=require("./profiles");
const {publicUrl}=require("../hosting/pure");
const {usage:keetsProfileUsage}=require("../hosting/keets");
const crypto=require("../mailcrypto");
const pageBytes=fs.readFileSync(path.join(__dirname,"public-page.html"));
if(createHash("sha256").update(pageBytes).digest("hex")!==require("./page-manifest.json").sha256) throw Error("The pinned Salon public page failed verification.");
const page=code=>Buffer.from(pageBytes.toString().replace("__SALON_LANGUAGE__",({en:"en",zh:"zh-Hans","zh-Hans":"zh-Hans",ru:"ru",uk:"uk"})[code] || "en"));
const FRESH=1000,SCAN=1500;
const PAGE_SIZE=24, REVIEW_LIMIT=48, READ_BATCH=4;
function createSalon({dir,safeStorage,platform,run:dispatch,hosting,request,guard=()=>{},language=()=>"en",now=Date.now,readWallet,openPublic,pickFile,resizeJpeg,chooseBackup,confirm,notify,inboxChanged}) {
  const store=createStore(dir,safeStorage,platform);
  const profiles=createProfiles({request,now,fetchKeets:ref=>hosting.fetchSalonKeets(ref)});
  let publishingWallet="",lock=false,lockWallet="",latestWallet="",entriesCache=null;
  let discoveryId=0, verifiedMove=null;
  // Credentials and first-contact host-key pinning can change without moving the upload directory.
  function moveScope(host,url,tokenid) {
    const {hostKeyFp,...route}=host[host.type] || {};
    return createHash("sha256").update(JSON.stringify([host.id,host.type,route,url,tokenid.toLowerCase()])).digest("hex");
  }
  const known=new Map();
  const run=(command,beforeSubmit)=>dispatch(command,lockWallet,beforeSubmit);
  function remember(link) { if(known.size>=2048 && !known.has(link.tokenid.toLowerCase())) known.delete(known.keys().next().value);known.set(link.tokenid.toLowerCase(),link);return link; }
  async function cmd(command) {
    const reply=await run(command);
    if (!reply || reply.status!==true || reply.pending) throw Error("The node could not confirm the Salon request.");
    return reply.response;
  }
  async function walletKey() {
    guard();
    const key=await readWallet();
    if (!D.TOKEN(key)) throw Error("The node wallet identity is unavailable.");
    const wallet=key.toLowerCase();
    if (latestWallet!==wallet) {known.clear();profiles.clear();entriesCache=null;latestWallet=wallet;}
    return wallet;
  }
  async function same(wallet) {if (await walletKey()!==wallet) throw Error("The node wallet changed. Reopen The Salon.");}
  async function withWrite(fn,userWallet) {
    if(lock) throw Error("Another Salon action is running.");
    lock=true;
    try {
      const w=await walletKey(); if(userWallet && w!==userWallet) throw Error("The node wallet changed. Reopen The Salon.");
      lockWallet=w;return await fn(w,store.load(w));
    } finally {lockWallet="";lock=false;}
  }
  async function readSalonSeed() {const w=await walletKey();return store.readSeed(store.load(w));}
  async function myTokens() {return D.identities(await cmd("balance"));}
  async function readSalonOwner() {
    const w=await walletKey(),a=store.load(w);
    if (!a.hostId || !a.profile.handle || (!a.identity && !a.claim)) return null;
    if (a.identity && !(await myTokens()).some(i=>i.tokenid.toLowerCase()===a.identity.tokenid.toLowerCase())) return null;
    await same(w);
    let url=a.url || "";
    if(verifiedMove?.wallet===w && a.identity && a.hostId===verifiedMove.hostId) {
      const host=destination(a.hostId);
      if(moveScope(host,verifiedMove.url,a.identity.tokenid)===verifiedMove.scope)url=verifiedMove.url;
    }
    return {handle:a.profile.handle,hostId:a.hostId,url};
  }
  async function keys(w,a) {
    const seed=store.ensureSeed(w,a);
    const identity=await crypto.deriveIdentityDomain("0x"+seed.toString("hex"),"salon-box-v1","salon-sign-v1");
    if (a.profile.msgpk && a.profile.msgpk.toLowerCase()!==identity.publicId.toLowerCase()) throw Error("The saved messaging key does not match this Salon.");
    a.profile.msgpk=identity.publicId;
    return identity;
  }
  async function persist(w,a) {await same(w);store.save(w,a);}
  async function fetchMine(w,a,identity) {
    const hosted=await profiles.get(identity.url,true).catch(()=>null);
    await same(w);
    if (hosted && hosted.handle===identity.handle && (!hosted.tokenid || hosted.tokenid.toLowerCase()===identity.tokenid.toLowerCase())) {
      for (const k of ["name","bio","about","avatar","banner","links","gallery","posts","nfts","webvalidate"]) if (hosted[k]) a.profile[k]=hosted[k];
    }
  }
  function adopt(w,a,identity) {
    a.identity=identity; a.url=identity.url;
    a.profile={...a.profile,handle:identity.handle,tokenid:identity.tokenid,name:a.profile.name || identity.name,bio:a.profile.bio || identity.bio};
    delete a.claim;store.save(w,a);
  }
  function publicationHash(a) {
    const profile=D.projectProfile(a.profile);
    delete profile.updated;
    return createHash("sha256").update(JSON.stringify([a.hostId||"",profile])).digest("hex");
  }
  function publicationState(w,a) {
    if(publishingWallet===w)return "publishing";
    const last=a.identity && a.announcements[a.identity.tokenid.toLowerCase()];
    if(!last)return "draft";
    if(last.stage==="confirmed")return a.publishedHash===publicationHash(a)?"published":"draft";
    return last.stage;
  }
  async function unreadCount(){
    if(!fs.existsSync(dir))return 0;
    return require("./money").unread(store.load(await walletKey()));
  }
  let profileBudget;
  function summary(w,a,candidates=[]) {
    const profile=D.projectProfile(a.profile);
    if (!profileBudget || profileBudget.wallet!==w || profileBudget.revision!==a.revision) {
      let usage;
      try {usage={bytes:keetsProfileUsage(Buffer.from(JSON.stringify(profile)))};}
      catch(error) {usage={error:error.message};}
      profileBudget={wallet:w,revision:a.revision,usage};
    }
    return {wallet:w,revision:a.revision,profile:profiles.display(profile),keetsUsage:profileBudget.usage,url:a.url || "",hostId:a.hostId || "",
      identity:a.identity || null,claim:a.claim ? {stage:a.claim.stage,handle:a.claim.handle,url:a.claim.url || ""} : null,
      announcement:a.identity ? a.announcements[a.identity.tokenid.toLowerCase()] || null : null,
      follows:a.follows,unread:require("./money").unread(a),publication:publicationState(w,a),keepAlive:a.keepAlive,candidates};
  }
  async function status() {
    const w=await walletKey(),a=store.load(w);
    if (lock || a.identity) return summary(w,a);
    // Never adopt an unrelated coin during a claim. Rows whose balance cannot be read confer no authority to mint.
    let candidates=[]; try {candidates=await myTokens();} catch {return summary(w,a);}
    const candidate=a.claim ? candidates.find(i=>i.handle===a.claim.handle && i.url===a.claim.url)
      : candidates.length===1 ? candidates[0] : null;
    if (!candidate || lock) return summary(w,a,a.claim?[]:candidates);
    return withWrite(async (key,current)=>{
      if (current.identity || current.revision!==a.revision) return summary(key,current);
      if(!current.claim)await fetchMine(key,current,candidate);
      await same(key);const claimed=!!current.claim;adopt(key,current,candidate);
      if(claimed) await announce(key,current,true);
      return summary(key,current);
    },w);
  }
  async function choose(w,tokenid) {
    return withWrite(async(key,a)=>{
      if(a.claim || a.identity || !D.TOKEN(tokenid)) throw Error("Reopen The Salon and check the current identity.");
      const c=(await myTokens()).find(i=>i.tokenid.toLowerCase()===tokenid.toLowerCase());if(!c)throw Error("The identity token is not in this wallet.");
      await fetchMine(key,a,c);await same(key);adopt(key,a,c);return summary(key,a);
    },w);
  }
  // Older Desktop profiles can have a complete coin proof but no cover or edition.
  // Keep already-published artwork and leave enough room for the rest of the profile.
  async function restoreHoldingArtwork(w,a) {
    const proof=require("./holdings");
    let bytes=Buffer.byteLength(JSON.stringify(D.projectProfile(a.profile)));
    for(const item of a.profile.nfts || []) {
      if(item.image && item.editions?.length)continue;
      await same(w);
      let coin;
      try {
        proof.checked(item,a.identity.tokenid);
        coin=(await cmd("coincheck data:"+item.coinproof))?.coin;
      } catch {continue;}
      if(!coin)continue;
      const art=proof.artworkFromCoin(item,coin);
      const patch={};
      if(!item.image && art.image)patch.image=art.image;
      if(!item.editions?.length && art.editions.length)patch.editions=art.editions;
      if(!Object.keys(patch).length)continue;
      const growth=Buffer.byteLength(JSON.stringify({...item,...patch}))-Buffer.byteLength(JSON.stringify(item));
      if(bytes+growth<=1_000_000){Object.assign(item,patch);bytes+=growth;}
    }
    await same(w);
  }
  async function publishFiles(w,a,host) {
    // An adopted identity may have no local host binding. The hosting service reads
    // this record again when authorizing each document write.
    // Older versions persisted the selected host and complete attempted profile before upload.
    // Retain its exact digest for recovery only if its receiving and messaging keys were bound.
    const legacyProfile=!a.pendingMoves && a.hostId===host.id && a.identity && a.profile.updated &&
      a.profile.msgpk && a.tipAddress && a.profile.tipaddr===a.tipAddress ? D.projectProfile(a.profile) : null;
    a.hostId=host.id;
    await keys(w,a);
    a.profile.updated=String(Math.floor(now()/1000));
    if(!a.tipAddress){
      const addr=await cmd("getaddress"); if(!D.TOKEN(addr.address))throw Error("The node’s receiving address is unavailable.");
      a.tipAddress=addr.address;
    }
    a.profile.tipaddr=a.tipAddress;
    if(a.identity && !a.claim)await restoreHoldingArtwork(w,a);
    const stable=["sftp","github","webdav"].includes(host.type);
    const path=a.profile.handle+"/",url=stable?publicUrl(host,path+"profile.json",false):"";
    if(stable && !D.remoteUrl(url))throw Error("This destination has no public profile URL.");
    const first=stable && !(a.url===url && a.identity);
    const scope=first && a.identity ? moveScope(host,url,a.identity.tokenid) : "";
    const draftHash=scope ? publicationHash(a) : "";
    let move=scope && a.pendingMoves?.[scope];
    if(move?.draftHash===draftHash)a.profile.updated=move.updated;
    const bytes=a.claim?.profileJSON || JSON.stringify(D.projectProfile(a.profile));
    const data=Buffer.from(bytes);
    if(data.length>1_000_000) throw Error("The profile exceeds one megabyte.");
    if(a.claim)a.claim.profileJSON=bytes;
    if(scope) {
      a.pendingMoves ||= {};
      if(!move) {
        const replacements=legacyProfile ? [createHash("sha256").update(JSON.stringify(legacyProfile)).digest("hex")] : [];
        move=a.pendingMoves[scope]={profileJSON:bytes,html:page(language()).toString(),replacements};
      }
      move.draftHash=draftHash;
      move.updated=a.profile.updated;
    }
    await persist(w,a);
    if(stable) {
      if(first) {
        // Reconcile create-only files with the exact bytes from this wallet and destination.
        const dest=async(name,original,mime,replacements=[])=>{
          await same(w);
          try {await hosting.putFile("salon",host.id,{relPath:path+name,bytes:original,mime});return original;}
          catch(e) {
            const check=await request("GET",publicUrl(host,path+name,false),{headers:{"Cache-Control":"no-cache","Accept-Encoding":"identity"},maxBytes:1_000_000,redirects:0}).catch(()=>null);
            if(check?.status!==200 || !check.body)throw e;
            const publicBytes=Buffer.from(check.body);
            if(!publicBytes.equals(original) && !replacements.includes(createHash("sha256").update(publicBytes).digest("hex")))throw e;
            return publicBytes;
          }
        };
        await dest("index.html",move?Buffer.from(move.html):page(language()),"text/html");
        const served=await dest("profile.json",move?Buffer.from(move.profileJSON):data,"application/json",move?.replacements);
        await hosting.verify(url,host.type,served);
        let matchesDraft=served.equals(data);
        if(move && !matchesDraft) {
          const updated=JSON.parse(served).updated;
          matchesDraft=served.equals(Buffer.from(JSON.stringify(D.projectProfile({...a.profile,updated}))));
          if(matchesDraft)a.profile.updated=updated;
        }
        if(!matchesDraft) {
          // The draft changed after the first upload. Authorize replacement only after verifying
          // our own previous bytes, and remember this attempt if the public check is interrupted.
          const digest=createHash("sha256").update(data).digest("hex");
          if(!move.replacements.includes(digest))move.replacements.push(digest);
          await persist(w,a);
          verifiedMove={wallet:w,hostId:host.id,url,scope};
          try{await hosting.putSalonDocument(host.id,"profile.json",data);}
          finally{verifiedMove=null;}
          await hosting.verify(url,host.type,data);
        }
        if(move)delete a.pendingMoves[scope];
      } else {
        await hosting.putSalonDocument(host.id,"index.html",page(language()));await same(w);
        await hosting.putSalonDocument(host.id,"profile.json",data);
        await hosting.verify(url,host.type,data);
      }
      return url;
    }
    if(typeof hosting.publishSalonProfile!=="function") throw Error("This hosting destination is unavailable.");
    await same(w);
    return hosting.publishSalonProfile(host.id,a.profile.handle,data,page(language()));
  }
  function destination(id) {const p=hosting.list("salon").find(x=>id?x.id===id:x.def);if(!p)throw Error("Choose a hosting destination first.");return p;}
  async function claim(w,opts) {
    return withWrite(async(key,a)=>{
      if(a.identity)throw Error("This wallet already has a Salon.");
      const input=D.claimFields(opts),host=destination(opts.hostId);
      if(a.claim && (a.claim.handle!==input.handle || a.hostId!==host.id || a.claim.stage==="submitted")) throw Error("An identity claim is pending. Check its status first.");
      const existing=(await myTokens()).find(i=>i.handle===input.handle);
      if(existing){await fetchMine(key,a,existing);await same(key);adopt(key,a,existing);return summary(key,a);}
      a.profile={...a.profile,...input};a.hostId=host.id;a.claim={...a.claim,...input,stage:"hosting",url:a.claim?.url || ""};
      await persist(key,a);
      const url=a.claim.url || await publishFiles(key,a,host);
      a.url=url;a.claim.url=url;a.claim.stage="hosted";await persist(key,a);
      const mine=(await myTokens()).find(i=>i.handle===input.handle);
      if(mine){await same(key);adopt(key,a,mine);return summary(key,a);}
      const command=D.createCommand({...input,url},key);
      a.claim.stage="submitted";await persist(key,a);
      let reply;try{reply=await run(command);}catch{}
      if(reply?.status===false && !reply.pending && !reply.response?.txpowid) {
        a.claim.stage="rejected";await persist(key,a);throw Error("The node rejected the identity mint. You can retry this claim.");
      }
      return summary(key,a);
    },w);
  }
  async function square(depth) {return D.entries(await cmd("coins address:"+D.SQUARE+" order:desc depth:"+depth));}
  function setStage(w,a,stage) {a.announcements[a.identity.tokenid.toLowerCase()]={stage,url:a.url,at:now()};store.save(w,a);}
  async function announce(w,a,allowPost) {
    const id=a.identity.tokenid.toLowerCase(), previous=a.announcements[id],entries=await square(FRESH);
    await same(w);
    if(entries.some(e=>e.tokenid.toLowerCase()===id && e.url===a.url)) {setStage(w,a,"confirmed");return;}
    if(!allowPost || previous?.stage==="submitted" || previous?.stage==="unknown") {
      if(previous?.stage==="submitted" && now()-previous.at>=5*60_000)setStage(w,a,"unknown");
      return;
    }
    const c=D.announceCommand({...a.identity,url:a.url});
    setStage(w,a,"submitted");
    let reply;try{reply=await run(c);}catch{}
    await same(w);
    if(reply?.status===false && !reply.pending && !reply.response?.txpowid) setStage(w,a,"rejected");
    else if(!reply || (!reply.status && !reply.pending)) setStage(w,a,"unknown");
    if(entriesCache) entriesCache.at=-Infinity; // Ongoing pagination keeps its original square snapshot.
  }
  async function publish(w,rev) {
    return withWrite(async(key,a)=>{
      if(!a.identity || a.revision!==rev) throw Error("The profile changed. Review it again.");
      if(!(await myTokens()).some(i=>i.tokenid.toLowerCase()===a.identity.tokenid.toLowerCase()))throw Error("The identity token is no longer in this wallet.");
      const prev=a.announcements[a.identity.tokenid.toLowerCase()];
      if(prev && ["unknown","submitted"].includes(prev.stage)) {await announce(key,a,false);return summary(key,a);}
      const host=destination(a.hostId);
      publishingWallet=key;
      try{
        const url=await publishFiles(key,a,host);
        a.url=url;a.publishedHash=publicationHash(a);await persist(key,a);await announce(key,a,true);
      }finally{publishingWallet="";}
      return summary(key,a);
    },w);
  }
  async function quickHost(w,type) {
    if(!["keets","blossom"].includes(type))throw Error("Unsupported Salon hosting shortcut.");
    return withWrite(async(key,a)=>{
      const pending=a.identity && a.announcements[a.identity.tokenid.toLowerCase()];
      if(a.claim || ["submitted","unknown"].includes(pending?.stage))throw Error("Check the current publication before changing its destination.");
      if(type==="keets" && !await confirm("Host this Salon on this device?","Keets shares the profile and its media while this device is online. The total limit is 24 MB."))return {cancelled:true};
      await same(key);
      const current=hosting.list("salon").find(h=>h.type===type && (type==="keets" || h.blossom?.endpoint==="https://blossom.primal.net"));
      const dest=current || await hosting.save("salon",type==="keets"?{type,name:"Keets",def:true,keets:{}}:{type,name:"Blossom",def:true,blossom:{endpoint:"https://blossom.primal.net"}});
      if(current)await hosting.setDefault("salon",current.id);
      a.hostId=dest.id;await persist(key,a);
      if(type==="keets"){
        const result=await hosting.test("salon",dest.id);
        if(!result?.ready || !result.verified)throw Error("The Keets destination is saved. Check that the node and Keets are running.");
      }
      return {id:dest.id,type};
    },w);
  }
  async function beaconStatus(w) {return withWrite(async(key,a)=>{if(a.identity) await announce(key,a,false);return summary(key,a);},w);}
  async function verified(link) {
    try {
      const tok=await cmd("tokens tokenid:"+link.tokenid),m=D.meta(tok?.name);
      if (!D.TOKEN(tok?.tokenid) || tok.tokenid.toLowerCase()!==link.tokenid.toLowerCase() || !m || String(m.salon)!=="1" || m.handle!==link.handle || m.url!==link.url || !D.TOKEN(m.signedby) || !D.TOKEN(tok.coinid) || !/^0x(?:[a-f\d]{2}){1,30000}$/i.test(m.signature || "")) return false;
      return (await cmd("verify publickey:"+m.signedby+" data:"+tok.coinid+" signature:"+m.signature))==="Signature valid";
    } catch {return false;}
  }
  function beginDiscovery(a) {
    const own=a.identity?.tokenid.toLowerCase();
    const inventory={id:++discoveryId,at:now(),own,ownUrl:a.url,checked:0,emitted:0,
      priority:[],unverified:[],pages:[],pending:null};
    entriesCache=inventory;
    inventory.links=square(SCAN).then(rows=>own
      ? [{...a.identity,url:a.url},...rows.filter(row=>row.tokenid.toLowerCase()!==own)] : rows);
    inventory.links.catch(()=>{if(entriesCache===inventory)entriesCache=null;});
    return inventory;
  }
  function currentInventory(inventory) {
    if(inventory!==entriesCache)throw Error("Refresh Discover and select the Salon again.");
  }
  async function rankPage(w,inventory) {
    const links=await inventory.links, start=inventory.emitted;
    const limit=Math.min(inventory.checked+REVIEW_LIMIT,links.length);
    // Withhold unsigned pointers until the last candidate has been checked. A sparse page may have a continuation.
    while(inventory.checked<limit && inventory.priority.length<start+PAGE_SIZE) {
      currentInventory(inventory);
      const batch=links.slice(inventory.checked,Math.min(inventory.checked+READ_BATCH,limit));
      const marks=await Promise.all(batch.map(verified));
      currentInventory(inventory);
      batch.forEach((link,i)=>{
        const list=marks[i] || link.tokenid.toLowerCase()===inventory.own ? inventory.priority : inventory.unverified;
        list.push({...link,verified:marks[i]});
      });
      inventory.checked+=batch.length;
    }
    const done=inventory.checked===links.length;
    const rows=inventory.priority.slice(start,start+PAGE_SIZE);
    if(done && rows.length<PAGE_SIZE) {
      const first=Math.max(0,start-inventory.priority.length);
      rows.push(...inventory.unverified.slice(first,first+PAGE_SIZE-rows.length));
    }
    await same(w);currentInventory(inventory);
    inventory.emitted+=rows.length;
    const next=(!done || inventory.emitted<links.length)?{id:inventory.id,page:inventory.pages.length+1}:null;
    const page={rows,next};inventory.pages.push(page);return page;
  }
  async function discover(w,cursor=0,force=false) {
    await same(w);
    let inventory=entriesCache;
    const first=cursor===0;
    if(first) {
      const a=store.load(w),own=a.identity?.tokenid.toLowerCase();
      if(force || !inventory || now()-inventory.at>90_000 || inventory.own!==own || inventory.ownUrl!==a.url)
        inventory=beginDiscovery(a);
    } else if(!inventory || cursor?.id!==inventory.id || !Number.isSafeInteger(cursor.page) ||
              cursor.page<1 || cursor.page>inventory.pages.length || !inventory.pages[cursor.page-1]?.next) {
      throw Error("Refresh Discover and select the Salon again.");
    }
    const number=first?0:cursor.page;
    let page=inventory.pages[number];
    if(!page) {
      if(!inventory.pending)inventory.pending=rankPage(w,inventory).finally(()=>{inventory.pending=null;});
      page=await inventory.pending;
    }
    const result=[];
    for(let i=0;i<page.rows.length;i+=READ_BATCH) {
      currentInventory(inventory);
      const batch=page.rows.slice(i,i+READ_BATCH);
      const profilesFound=await Promise.all(batch.map(link=>profiles.get(link.url).catch(()=>null)));
      currentInventory(inventory);
      result.push(...batch.map((link,j)=>({...link,profile:profilesFound[j]?profiles.display(profilesFound[j]):null})));
    }
    await same(w);currentInventory(inventory);for(const link of page.rows)remember(link);
    return {rows:result,next:page.next};
  }
  function linkFor(a,token) {
    if(!D.TOKEN(token))throw Error("Select a Salon from Discover or your follows.");
    const id=token.toLowerCase(), link=known.get(id) || a.follows.find(x=>x.tokenid.toLowerCase()===id) || (a.identity?.tokenid.toLowerCase()===id && {...a.identity,url:a.url});
    if(!link)throw Error("Refresh Discover and select the Salon again.");return link;
  }
  async function view(w,token,force=false) {await same(w);const link=linkFor(store.load(w),token);const p=await profiles.get(link.url,force);await same(w);return {...link,verified:await verified(link),profile:profiles.display(p)};}
  async function follow(w,token,on) {return withWrite(async(key,a)=>{const link=linkFor(a,token),id=link.tokenid.toLowerCase();a.follows=a.follows.filter(x=>x.tokenid.toLowerCase()!==id);if(on && a.follows.length<500) a.follows.push({handle:link.handle,url:link.url,tokenid:link.tokenid});await persist(key,a);return summary(key,a);},w);}
  async function feed(w) {
    await same(w);const a=store.load(w),rows=[];let unavailable=0;
    for(let i=0;i<a.follows.length;i+=4) await Promise.all(a.follows.slice(i,i+4).map(async f=>{
      try {const p=profiles.display(await profiles.get(f.url));for(const post of p.posts) rows.push({...post,author:f,avatarSrc:p.avatarSrc});}catch{unavailable++;}
    }));
    await same(w);rows.sort((a,b)=>b.ts-a.ts);return {rows:rows.slice(0,500),unavailable};
  }
  const renewal=require("./renewal").createRenewal({now,square,cmd,same,verified,myTokens,
    checkpoint:async(w,a)=>{await same(w);store.checkpoint(w,a);},
    dispatch:async(command,w,beforeSubmit)=>{await same(w);return run(command,beforeSubmit);}});
  async function presence(w) {
    // A tab heartbeat selects the cadence only. The actual pass re-reads node identity under withWrite.
    if (w!==latestWallet || !D.TOKEN(w)) await same(w);
    renewal.presence(w);
  }
  async function keepAlive(w,enable) {return withWrite(async(key,a)=>{a.keepAlive=enable===true;await persist(key,a);return summary(key,a);},w);}
  async function tick() {
    if(lock || !fs.existsSync(dir)) return;
    return withWrite(async(w,a)=>{
      if(!a.identity) return;
      if(a.tipAddress || a.profile.tipaddr)await money.poll(w,a).catch(()=>{});
      const id=a.identity.tokenid.toLowerCase(),pending=a.announcements[id];
      if(pending && ["submitted","unknown"].includes(pending.stage)) {await announce(w,a,false);return;}
      await renewal.tick(w,a);
    });
  }
  async function open(w, url) {
    await same(w);
    if (!D.remoteUrl(url) || !/^https?:/.test(url)) throw Error("This Salon link cannot open in a browser.");
    const a=store.load(w), owned=[a.url, ...(a.profile.links || []).map(x=>x.url)];
    if (!owned.includes(url) && !profiles.hasLink(url) && !a.follows.some(f=>f.url===url) && !Array.from(known.values()).some(f=>f.url===url)) throw Error("Select a link from the current Salon.");
    await openPublic(url);
  }
  const internal={store,withWrite,cmd,run,same,keys,profiles,persist,summary,linkFor,verified,now,hosting};
  const editor=require("./editor").createEditor(internal,{pickFile,resizeJpeg,confirm});
  const money=require("./money").createMoney({...internal,persist:async(w,a)=>{await same(w);store.checkpoint(w,a);}}, {confirm,notify,inboxChanged});
  const backups=require("./backup").createBackup(internal,{chooseBackup,confirm});
  return {...editor,...backups,tipPreview:money.tipPreview,sendTip:money.sendTip,checkTip:money.checkTip,peerContact:money.peerContact,dm:money.dm,retryDm:money.retryDm,inbox:money.inbox,readThread:money.readThread,unreadCount,quickHost,scan:money.scan,notifications:money.notifications,burn:money.burn,
    status,open,choose,claim,publish,beaconStatus,discover,view,follow,feed,keepAlive,presence,tick,readSalonOwner,readSalonSeed,
    serveMedia:profiles.serve, busy:()=>lock,
    internal};
}
module.exports={createSalon,page};
