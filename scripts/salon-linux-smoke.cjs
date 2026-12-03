/* Exercise miniMall -> The Salon in the real renderer, with a fixture preload and no node or network. */
"use strict";
if(process.platform!=="linux" || !process.versions.electron)throw Error("Run in the isolated Linux Electron fixture.");
const {app,BrowserWindow}=require("electron"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const root=path.join(__dirname,"../renderer"),tmp=fs.mkdtempSync(path.join(os.tmpdir(),"salon-ui-"));
app.setPath("userData",tmp);app.commandLine.appendSwitch("use-angle","swiftshader");
const files=fs.readdirSync(root).filter(f=>f.endsWith(".js"));
const names=[...new Set(files.flatMap(f=>[...fs.readFileSync(path.join(root,f),"utf8").matchAll(/\bapi\.(\w+)\b/g)].map(m=>m[1])))];
const account={wallet:"0x"+"1".repeat(64),revision:2,hostId:"fixture",identity:{tokenid:"0x"+"2".repeat(64),handle:"ada"},url:"https://salon.example/ada/profile.json",follows:[],candidates:[],profile:{handle:"ada",name:"Ada Morrow",bio:"Drawings from the coast",about:"A working notebook of sketches, paintings and editions.",posts:[{ts:1686927600,text:"A new series of charcoal studies."}],links:[],gallery:[],nfts:[]}};
const preload=path.join(tmp,"preload.js");
fs.writeFileSync(preload,`
const {contextBridge}=require("electron");
const api=Object.fromEntries(${JSON.stringify(names)}.map(k=>[k,k.startsWith("on")?()=>{}:async()=>null]));
const account=${JSON.stringify(account)};
Object.assign(api,{flavor:async()=>({id:"pandamonium"}),getConfig:async()=>({setupDone:true,walletDone:true,theme:"light",hiddenApps:[]}),keyMode:async()=>({mode:"classic"}),nodeStatus:async()=>({state:"starting"}),freezeList:async()=>[],slnHosts:{list:async()=>[]},shopNewCount:async()=>0,shopInit:async()=>({}),
salon:async (op,...args)=>{if(op==="status")return account;if(op==="save"){Object.assign(account.profile,args[2]);account.revision++;return account;}if(op==="discover")return {rows:[{...account.identity,url:account.url,profile:account.profile,verified:true}],next:null};if(op==="view")return {...account.identity,url:account.url,profile:account.profile,verified:true};if(op==="feed")return {rows:[],unavailable:0};throw Error(op);}});
contextBridge.exposeInMainWorld("mcd",api);`);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
app.whenReady().then(async()=>{
  const w=new BrowserWindow({show:false,width:1440,height:960,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,preload}});
  const js=code=>w.webContents.executeJavaScript(code);
  const until=async(code)=>{for(let i=0;i<100;i++){if(await js("Boolean("+code+")").catch(()=>false))return;await wait(70);}throw Error("Missing: "+code+"; view="+await js('document.querySelector("#salonBody").innerText.slice(0,180)'));};
  w.webContents.on("console-message",(e,l,m)=>{if(l>=3)console.error("Renderer:",m.slice(0,160));});
  await w.loadFile(path.join(root,"index.html"));await until('TRAY_APPS.some(a=>a.id==="salon")');
  await js('running=true;document.getElementById("setup").style.display="none";selectTab("minimall");true');
  await until('document.querySelector("[data-mall=salon]")?.offsetWidth>0');
  await js('document.querySelector("[data-mall=salon]").click();true');await until('document.querySelector("#view-salon.view--active .sl-profile h2")?.textContent==="Ada Morrow"');
  const take=async(name)=>{await wait(200);if(process.env.SALON_SHOTS){const im=await w.webContents.capturePage(undefined,{stayHidden:true});assert(!im.isEmpty());fs.writeFileSync(path.join(process.env.SALON_SHOTS,name+".png"),im.toPNG());}};
  await take("salon-light-desktop");
  await js('document.querySelector("[data-sl=edit]").click();true');await until('document.querySelector("[data-salon-edit]")');
  await js('document.querySelector("input[name=bio]").value="Edited in Linux";document.querySelector("[data-edit=save]").click();true');await until('document.querySelector(".sl-status")?.textContent.includes("Draft saved")');
  await take("salon-editor");await js('document.querySelector("[data-edit=back]").click();true');await until('document.querySelector(".sl-profile-head")?.textContent.includes("Edited in Linux")');
  await js('document.documentElement.dataset.theme="dark";document.querySelector("[data-sl=discover]").click();true');await until('document.querySelector("[data-sl=view].sl-card")');
  await js('document.querySelector("[data-sl=view].sl-card").click();true');await until('document.querySelector("[data-sl=follow]")');
  await take("salon-dark-profile");
  w.setSize(520,840);await js('document.querySelector("[data-sl=feed]").click();true');await until('document.querySelector(".sl-content")?.textContent.includes("No posts")');
  assert(await js('document.querySelector(".sl-content").scrollWidth<=document.querySelector(".sl-content").clientWidth+1'));await take("salon-narrow-feed");
  await js('selectTab("minimall");true');await until('document.querySelector("#view-minimall.view--active")');console.log("PASS: miniMall card, profile, Discover, foreign profile, Feed, narrow layout, exit.");w.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
