/* Exercise miniMall -> The Salon in the real renderer, with a fixture preload and no node or network. */
"use strict";
if(process.platform!=="linux" || !process.versions.electron)throw Error("Run in the isolated Linux Electron fixture.");
const {app,BrowserWindow,nativeTheme}=require("electron"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const root=path.join(__dirname,"../renderer"),tmp=fs.mkdtempSync(path.join(os.tmpdir(),"salon-ui-"));
app.setPath("userData",tmp);app.commandLine.appendSwitch("use-angle","swiftshader");
const files=fs.readdirSync(root).filter(f=>f.endsWith(".js"));
const names=[...new Set(files.flatMap(f=>[...fs.readFileSync(path.join(root,f),"utf8").matchAll(/\bapi\.(\w+)\b/g)].map(m=>m[1])))];
const account={wallet:"0x"+"1".repeat(64),revision:2,hostId:"fixture",identity:{tokenid:"0x"+"2".repeat(64),handle:"ada"},url:"https://salon.example/ada/profile.json",follows:[],candidates:[],profile:{handle:"ada",name:"Ada Morrow",bio:"Drawings from the coast",about:"A working notebook of sketches, paintings and editions.",posts:[{ts:1686927600,text:"A new series of charcoal studies."}],links:[],gallery:[],nfts:[]}};
const preload=path.join(tmp,"preload.js");
fs.writeFileSync(preload,`
const {contextBridge}=require("electron");
const api=Object.fromEntries(${JSON.stringify(names)}.map(k=>[k,k.startsWith("on")?()=>{}:async()=>null]));
const account=${JSON.stringify(account)}, peer="0x"+"ab".repeat(64), address="0x"+"bc".repeat(32);
const contact={peer,handle:"fixture",address}, messages=[],tips=[];
const foreign={tokenid:"0x"+"3".repeat(64),handle:"fixture",url:"https://salon.example/fixture/profile.json"};
const offline={tokenid:"0x"+"4".repeat(64),handle:"offline",url:"https://salon.example/offline/profile.json"};
const holdings=[{tokenid:"0x"+"5".repeat(64),coinid:"0x"+"6".repeat(64),name:"Field studies",editions:[{src:"",caption:"Edition #12",url:"mx1:fixture"}]}];
let copied="",opened="",unreadCount=3;const inboxListeners=[],calls=[];api.onSalonInbox=fn=>{inboxListeners.push(fn);return ()=>{};};api.fixtureCalls=()=>calls;api.fixtureStage=stage=>{account.publication=stage;account.announcement=stage==="draft"?null:{stage};};api.clip=async value=>{copied=value;};api.readFixtureClipboard=()=>copied;api.readFixtureOpened=()=>opened;
Object.assign(api,{flavor:async()=>({id:"pandamonium"}),getConfig:async()=>({setupDone:true,walletDone:true,theme:"light",hiddenApps:[]}),keyMode:async()=>({mode:"classic"}),nodeStatus:async()=>({state:"starting"}),freezeList:async()=>[],slnHosts:{list:async()=>[]},shopNewCount:async()=>0,shopInit:async()=>({}),
salon:async (op,...args)=>{calls.push(op);if(op==="status")return {...account,unread:unreadCount};
if(op==="unreadCount")return unreadCount;if(op==="readThread"){unreadCount=0;return 0;}if(op==="beaconStatus"){account.publication="published";account.announcement={stage:"confirmed"};return account;}
if(op==="quickHost")return {id:args[1],type:args[1]};
if(op==="tipPreview")return {handle:"fixture",address,label:"MxUSD",sendable:"10"};
if(op==="sendTip"){tips.push({amount:args[3],currency:args[2],recipient:address,status:"submitted"});return {status:"submitted"};}
if(op==="peerContact")return contact;if(op==="inbox" || op==="scan")return {contacts:[{...contact,unread:unreadCount}],rows:messages,tips,notifications:true,hasEarlier:false};
if(op==="dm"){messages.push({id:"fixture",ts:1700000000,body:args[2].body,out:true,peer,status:"submitted"});return "submitted";}
if(op==="save"){Object.assign(account.profile,args[2]);account.revision++;return account;}if(op==="discover")return {rows:[{...foreign,profile:{...account.profile,name:"Peer Gallery"},verified:true},offline],next:null};
if(op==="view"){if(args[1]===offline.tokenid)throw Error("Profile unavailable.");return {...foreign,profile:{...account.profile,handle:foreign.handle,name:"Peer Gallery",nfts:holdings},verified:true};}
if(op==="open"){opened=args[1];return true;}if(op==="feed")return {rows:[],unavailable:0};throw Error(op);}});
contextBridge.exposeInMainWorld("mcd",api);`);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
app.whenReady().then(async()=>{
  nativeTheme.themeSource="light";
  const w=new BrowserWindow({show:false,width:1440,height:960,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,preload}});
  const js=code=>w.webContents.executeJavaScript(code);
  const until=async(code)=>{for(let i=0;i<100;i++){if(await js("Boolean("+code+")").catch(()=>false))return;await wait(70);}throw Error("Missing: "+code+"; view="+await js('document.querySelector("#salonBody").innerText.slice(0,180)'));};
  w.webContents.on("console-message",(e,l,m)=>{if(l>=3)console.error("Renderer:",m.slice(0,160));});
  await w.loadFile(path.join(root,"index.html"));await until('TRAY_APPS.some(a=>a.id==="salon")');
  await js('running=true;document.getElementById("setup").style.display="none";selectTab("minimall");true');
  await until('document.querySelector("[data-mall=salon]")?.offsetWidth>0');
  await until('document.getElementById("mallSalonUnread")?.textContent==="3"');
  await js('document.querySelector("[data-mall=salon]").click();true');await until('document.querySelector("#view-salon.view--active .sl-profile h2")?.textContent==="Ada Morrow"');
  const take=async(name)=>{
    if(!process.env.SALON_SHOTS)return;
    const target=await js('(()=>{const h=document.querySelector("#salonBody h2, #salonBody h1"); const r=h.getBoundingClientRect(); return {left:r.left+2,top:r.top+2,width:Math.max(4,Math.min(r.width-4,110)),height:Math.max(4,r.height-4)};})()');
    let img;
    for(let i=0;i<6;i++){
      w.webContents.invalidate();await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      await wait(150);img=await w.webContents.capturePage(undefined,{stayHidden:true});assert(!img.isEmpty());
      const {width,height}=img.getSize(),bits=img.toBitmap();let lo=255,hi=0;
      for(let y=Math.floor(target.top);y<Math.min(height,target.top+target.height);y++)for(let x=Math.floor(target.left);x<Math.min(width,target.left+target.width);x++){
        const at=4*(width*y+x);lo=Math.min(lo,bits[at]);hi=Math.max(hi,bits[at]);
      }
      if(i>0 && hi-lo>90){fs.writeFileSync(path.join(process.env.SALON_SHOTS,name+".png"),img.toPNG());return;}
    }
    throw Error("Screenshot did not paint the active Salon heading: "+name);
  };
  await take("salon-light-desktop");
  await js('mcd.fixtureStage("unknown");document.querySelector("[data-sl=home]").click();true');await until('document.querySelector("[data-sl=beacon]")');
  await js('document.querySelector("[data-sl=beacon]").click();true');await until('document.querySelector(".sl-profile")?.textContent.includes("View published page")');
  assert(await js('mcd.fixtureCalls().includes("beaconStatus") && !mcd.fixtureCalls().includes("publish")'));
  await js('mcd.fixtureStage("draft");document.querySelector("[data-sl=home]").click();true');await until('document.querySelector("[data-sl=publish]")');
  await js('document.querySelector("[data-sl=edit]").click();true');await until('document.querySelector("[data-salon-edit]")');
  await js('document.querySelector("input[name=bio]").value="Edited in Linux";document.querySelector("[data-edit=save]").click();true');await until('document.querySelector(".sl-status")?.textContent.includes("Draft saved")');
  await take("salon-editor");await js('document.querySelector("[data-edit=back]").click();true');await until('document.querySelector(".sl-profile-head")?.textContent.includes("Edited in Linux")');
  nativeTheme.themeSource="dark";await until('matchMedia("(prefers-color-scheme: dark)").matches');
  await js('document.documentElement.dataset.theme="dark";document.querySelector("[data-sl=discover]").click();true');await until('document.querySelector("[data-sl=view].sl-card")');
  await js('document.querySelector("[data-sl=view].sl-card").click();true');await until('document.querySelector("[data-sl=follow]")');
  await until('document.querySelector(".sl-profile")?.textContent.includes("Edition #12")');
  await js('document.querySelector("[data-sl=share]").click();true');await until('mcd.readFixtureClipboard()==="https://salon.example/fixture/profile.json"');
  await js('document.querySelector("[data-sl=home]").click();true');await until('document.querySelector("[data-sl=publish]")');
  await js('document.querySelector("[data-sl=share]").click();true');await until('mcd.readFixtureClipboard()==="https://salon.example/ada/profile.json"');
  await js('document.querySelector("[data-sl=discover]").click();true');await until('document.querySelectorAll("[data-sl=view].sl-card").length===2');
  await js('document.querySelectorAll("[data-sl=view].sl-card")[1].click();true');await until('document.querySelector("[data-sl=offlineOpen]")');
  assert(await js('!document.querySelector(".sl-profile") && !document.querySelector("[data-sl=tip]") && !document.querySelector("[data-sl=message]")'));
  await js('document.querySelector("[data-sl=offlineOpen]").click();true');await until('mcd.readFixtureOpened()==="https://salon.example/offline/profile.json"');
  await js('document.querySelector("[data-sl=discover]").click();true');await until('document.querySelector("[data-sl=view].sl-card")');
  await js('document.querySelector("[data-sl=view].sl-card").click();true');await until('document.querySelector("[data-sl=follow]")');
  await take("salon-dark-profile");
  await js('document.querySelector("[data-sl=tip]").click();true');await until('document.querySelector("input[name=amount]")');
  await js('document.querySelectorAll("[data-money=amount]")[1].click();true');await until('document.querySelector("input[name=amount]").value==="5"');
  await take("salon-tip");await js('document.querySelector("input[name=amount]").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));true');await until('document.querySelector(".sl-status")?.textContent==="submitted"');
  await js('document.querySelector("[data-money=back]").click();true');await until('document.querySelector("[data-sl=messages]")');
  await js('document.querySelector("[data-sl=messages]").click();true');await until('document.querySelector("[data-money=thread]")');
  await js('document.querySelector("[data-money=thread]").click();true');await until('document.querySelector("textarea[name=body]")');
  await js('document.querySelector("textarea[name=body]").value="Private fixture note";document.querySelector("textarea[name=body]").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",metaKey:true,bubbles:true}));true');
  await until('document.querySelector(".sl-post")?.textContent.includes("Private fixture note")');
  await take("salon-thread");await js('document.querySelector("[data-money=back]").click();true');await until('document.querySelector("[data-sl=settings]")');
  await js('document.querySelector("[data-sl=settings]").click();true');await until('document.querySelector("[data-sl=moneySettings]")');
  await js('document.querySelector("[data-sl=quickBlossom]").click();true');await until('document.querySelector(".sl-status")?.textContent.includes("Blossom is ready")');
  await js('document.querySelector("[data-sl=moneySettings]").click();true');await until('document.querySelector("[data-money=export]")');
  await take("salon-backup-settings");await js('document.querySelector("[data-money=back]").click();true');await until('document.querySelector("[data-sl=feed]")');
  w.setSize(520,840);await js('document.querySelector("[data-sl=feed]").click();true');await until('document.querySelector(".sl-content")?.textContent.includes("No posts")');
  assert(await js('document.querySelector(".sl-content").scrollWidth<=document.querySelector(".sl-content").clientWidth+1'));await take("salon-narrow-feed");
  await js('selectTab("minimall");true');await until('document.querySelector("#view-minimall.view--active")');console.log("PASS: miniMall card, profile, Discover, foreign profile, Feed, narrow layout, exit.");w.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
