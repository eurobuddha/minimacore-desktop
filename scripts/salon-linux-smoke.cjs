/* Exercise miniMall -> The Salon in the real renderer, with a fixture preload and no node or network. */
"use strict";
if(process.platform!=="linux" || !process.versions.electron)throw Error("Run in the isolated Linux Electron fixture.");
const {app,BrowserWindow,nativeTheme,session,protocol,ipcMain}=require("electron"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const root=path.join(__dirname,"../renderer"),tmp=fs.mkdtempSync(path.join(os.tmpdir(),"salon-ui-"));
app.on("window-all-closed",()=>{});  // The production-shell window closes before the separate generic preview opens.
app.setPath("userData",tmp);app.commandLine.appendSwitch("use-angle","swiftshader");
const files=fs.readdirSync(root).filter(f=>f.endsWith(".js"));
const names=[...new Set(files.flatMap(f=>[...fs.readFileSync(path.join(root,f),"utf8").matchAll(/\bapi\.(\w+)\b/g)].map(m=>m[1])))];
const createSalonPreview=require("./dev-preview/salon-fixture");
protocol.registerSchemesAsPrivileged([{scheme:"salonmedia",privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true}}]);
const preload=path.join(tmp,"preload.js");
fs.writeFileSync(preload,`
const {contextBridge}=require("electron");
const api=Object.fromEntries(${JSON.stringify(names)}.map(k=>[k,k.startsWith("on")?()=>{}:async()=>null]));
Object.assign(api,{flavor:async()=>({id:"pandamonium"}),getConfig:async()=>({setupDone:true,walletDone:true,theme:"light",hiddenApps:[]}),keyMode:async()=>({mode:"classic"}),nodeStatus:async()=>({state:"starting"}),freezeList:async()=>[],shopNewCount:async()=>0,shopInit:async()=>({})},(${createSalonPreview.toString()})(true));
contextBridge.exposeInMainWorld("mcd",api);`);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
app.whenReady().then(async()=>{
  const wav=Buffer.alloc(44+8000*15*2);
  wav.write("RIFF");wav.writeUInt32LE(wav.length-8,4);wav.write("WAVEfmt ",8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write("data",36);wav.writeUInt32LE(wav.length-44,40);
  const icon=fs.readFileSync(path.join(root,"icons/salon.svg"));
  protocol.handle("salonmedia",req=>req.url.endsWith("c".repeat(64))?new Response(wav,{headers:{"Content-Type":"audio/wav"}}):new Response(icon,{headers:{"Content-Type":"image/svg+xml"}}));
  nativeTheme.themeSource="light";
  const w=new BrowserWindow({show:false,width:1440,height:960,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false,preload}});
  const js=code=>w.webContents.executeJavaScript(code,true);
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
  await js('mcd.fixtureDeferProof();document.querySelector(".sl-holding summary").scrollIntoView();true');
  await until('mcd.fixtureProofPending()');
  await js('document.querySelector(".sl-holding summary").click();true');await until('document.querySelectorAll(".sl-editions figure").length===2');
  await js('window.proofButton=document.querySelector("[data-sl=holding]");proofButton.focus();window.proofTop=proofButton.getBoundingClientRect().top;proofButton.click();true');
  await until('document.querySelector(".sl-holding-icon")?.src.endsWith("f".repeat(64))');
  assert(await js('Math.abs(proofButton.getBoundingClientRect().top-proofTop)<2 && document.activeElement===proofButton && proofButton.closest("details").open'));
  await js('mcd.fixtureFinishProof();true');await until('!mcd.fixtureProofPending()');
  assert(await js('document.querySelector("[data-proof-status]").textContent==="Verified holding" && document.querySelectorAll(".sl-holding-art").length===1'));
  assert.deepEqual(await js('[...document.querySelectorAll(".sl-editions figcaption")].map(n=>n.textContent)'),["Edition #2","Edition #12"]);
  await js('document.querySelector(".sl-editions [data-sl=zoom]").click();true');await until('document.querySelector("dialog[open] img")?.src.endsWith("a".repeat(64))');
  await js('document.querySelector("dialog").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));true');await until('document.querySelector("dialog img").src.endsWith("b".repeat(64))');
  await js('document.querySelector("dialog").close();true');await until('document.activeElement.closest(".sl-editions")');
  await js('document.querySelector(".sl-holding summary").click();document.querySelector(".sl-content").scrollTop=0;true');

  const key=(key,mod=false)=>js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(key)+',ctrlKey:'+!!mod+',bubbles:true,cancelable:true}));true');
  await js('document.querySelector("[data-sl=zoom]").click();true');await until('document.querySelector("dialog[open] img")');
  await js('[...document.querySelectorAll("dialog button")].find(b=>b.textContent==="Zoom in").click();true');await until('document.querySelector("dialog img").style.width==="150%"');
  await key("ArrowRight");await until('document.querySelector("dialog img").src.endsWith("b".repeat(64))');
  await js('document.querySelector("dialog").close();true');await until('document.activeElement.dataset.sl==="zoom"');
  await js('document.querySelector("[data-sl=play]").click();true');await until('document.querySelector(".sl-player audio").currentTime>0');
  await key("f",true);await until('document.activeElement.hasAttribute("data-salon-filter")');
  await js('const field=document.activeElement;field.value="offline";field.dispatchEvent(new Event("input",{bubbles:true}));true');
  assert.equal(await js('document.querySelectorAll(".sl-card:not([hidden])").length'),1);
  await js('document.activeElement.value="";document.activeElement.dispatchEvent(new Event("input",{bubbles:true}));true');
  await key("n",true);await until('document.activeElement.name==="newPost"');
  await js('document.querySelector("[name=bio]").value="Live edit";document.querySelector("[name=bio]").dispatchEvent(new Event("input",{bubbles:true}));true');
  await until('document.querySelector("[data-salon-preview] .sl-profile-head")?.textContent.includes("Live edit")');
  await js('document.querySelector("[data-edit=back]").click();true');await until('document.querySelector("[data-sl=edit]")');
  assert(await js('document.querySelector(".sl-player audio").currentTime>0 && !document.querySelector(".sl-player audio").paused'));
  await js('document.querySelector(".sl-player button").click();true');

  await js('mcd.fixtureStage("unknown");document.querySelector("[data-sl=home]").click();true');await until('document.querySelector("[data-sl=beacon]")');
  await js('document.querySelector("[data-sl=beacon]").click();true');await until('document.querySelector(".sl-profile")?.textContent.includes("View published page")');
  assert(await js('mcd.fixtureCalls().includes("beaconStatus") && !mcd.fixtureCalls().includes("publish")'));
  await js('document.querySelector(".sl-profile [data-sl=view]").click();true');await until('document.querySelector("[data-sl=follow]")');
  await js('document.querySelector(".sl-holding summary").scrollIntoView();true');
  await until('document.querySelector(".sl-holding-icon")?.src.endsWith("e".repeat(64))');

  await js('mcd.fixtureStage("draft");document.querySelector("[data-sl=home]").click();true');await until('document.querySelector("[data-sl=publish]")');
  await js('document.querySelector("[data-sl=edit]").click();true');await until('document.querySelector("[data-salon-edit]")');
  assert.deepEqual(await js('[...document.querySelectorAll(".sl-ed-card h3")].map(h=>h.textContent)'),[
    "You","Verify (prove it's you)","Links","Gallery — photos, video, music","Posts","Showcase — proven holdings"
  ]);
  assert.equal(await js('document.querySelector("[name=webvalidate]").placeholder'),"https://eurobuddha.com/salon.txt");
  await js('document.querySelector("[data-edit=link]").click();true');
  await until('document.activeElement.name==="linkLabel"');
  assert.equal(await js('document.activeElement.placeholder'),"My blog");
  await js('document.querySelector("[name=linkLabel]").value="Studio";document.querySelector("[name=linkUrl]").value="https://studio.example";document.querySelector("dialog form").requestSubmit();true');
  await until('!document.querySelector("dialog[open]") && document.activeElement.dataset.edit==="link"');
  assert(await js('[...document.querySelectorAll("[data-edit=editLink]")].some(b=>b.textContent==="Studio")'));
  await js('document.querySelector("input[name=bio]").value="Edited in Linux";document.querySelector("[data-edit=save]").click();true');await until('document.querySelector(".sl-status")?.textContent.includes("Draft saved")');
  await take("salon-editor");await js('document.querySelector("[data-edit=back]").click();true');await until('document.querySelector(".sl-profile-head")?.textContent.includes("Edited in Linux")');
  nativeTheme.themeSource="dark";await until('matchMedia("(prefers-color-scheme: dark)").matches');
  await js('document.documentElement.dataset.theme="dark";document.querySelector("[data-sl=discover]").click();true');await until('document.querySelector("[data-sl=view].sl-card")');
  await js('document.querySelector("[data-sl=view].sl-card").click();true');await until('document.querySelector("[data-sl=follow]")');
  await until('document.querySelector(".sl-profile")?.textContent.includes("Edition #12")');
  await js('document.querySelector(".sl-holding summary").scrollIntoView();document.querySelector(".sl-holding summary").click();true');
  await until('document.querySelector(".sl-holding [data-verified=false]") && document.querySelector(".sl-editions img")?.src.endsWith("b".repeat(64))');
  assert.equal(await js('document.querySelectorAll(".sl-editions figure").length'),1);
  await js('document.querySelector(".sl-holding-art [data-sl=zoom]").click();true');await until('document.querySelector("dialog[open] img")?.src.endsWith("d".repeat(64))');
  await js('document.querySelector("dialog").close();true');await until('document.activeElement.closest(".sl-holding-art")');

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
  await take("salon-tip");await js('document.querySelector("input[name=amount]").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));true');await until('document.querySelector("dialog .sl-status")?.textContent==="submitted"');
  await js('document.querySelector("[data-money=back]").click();true');await until('document.activeElement.dataset.sl==="tip" && !document.querySelector("dialog[open]")');
  await js('document.querySelector("[data-sl=messages]").click();true');await until('document.querySelector("[data-money=thread]")');
  await js('document.querySelector("[data-money=thread]").click();true');await until('document.querySelector("textarea[name=body]")');
  await js('document.querySelector("textarea[name=body]").value="Remember this message";document.querySelector("textarea[name=body]").dispatchEvent(new Event("input",{bubbles:true}));document.querySelector("[data-sl=settings]").click();true');
  await until('document.querySelector("[data-sl=keepalive]")');
  await js('document.querySelector("[data-sl=messages]").click();true');await until('document.querySelector("[data-money=thread]")');
  await js('document.querySelector("[data-money=thread]").click();true');await until('document.querySelector("textarea[name=body]")?.value==="Remember this message"');
  await js('document.querySelector("textarea[name=body]").value="Private fixture note";document.querySelector("textarea[name=body]").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",metaKey:true,bubbles:true}));true');
  await until('document.querySelector(".sl-post")?.textContent.includes("Private fixture note")');
  await take("salon-thread");await js('document.querySelector("[data-money=list]").click();true');await until('document.querySelector("[data-money=thread]")');
  await js('document.querySelector("[data-sl=settings]").click();true');await until('document.querySelector("[data-sl=moneySettings]")');
  assert(await js('document.querySelector("[data-sl=exportBackup][data-key=account]") && document.querySelector("[data-sl=restoreHosted]")'));
  await js('document.querySelector("[data-sl=moneySettings]").click();true');await until('document.querySelector("[data-money=export]")');
  await take("salon-backup-settings");
  w.setSize(520,840);await js('document.querySelector("[data-sl=feed]").click();true');await until('document.querySelector(".sl-content")?.textContent.includes("Your feed is quiet")');
  assert(await js('document.querySelector(".sl-content").scrollWidth<=document.querySelector(".sl-content").clientWidth+1'));await take("salon-narrow-feed");
  await js('selectTab("minimall");true');await until('document.querySelector("#view-minimall.view--active")');w.destroy();
  // Load the generic preview generated by build.js, without a fixture preload.
  const preview=path.join(tmp,"preview.html");
  require("node:child_process").execFileSync(process.execPath,[path.join(__dirname,"dev-preview/build.js")],{
    env:{...process.env,ELECTRON_RUN_AS_NODE:"1",PD_PREVIEW_FILE:preview}
  });
  session.defaultSession.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},(_,done)=>done({cancel:true}));
  const generic=new BrowserWindow({show:true,useContentSize:true,width:932,height:732,
    webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,backgroundThrottling:false}});
  const evaluate=code=>generic.webContents.executeJavaScript(code);
  async function loaded(condition) {
    for(let i=0;i<100;i++){if(await evaluate(condition))return;await wait(60);}
    throw Error("Generic preview did not load: "+condition);
  }
  await generic.loadFile(preview,{query:{view:"salon",tray:"0"}});
  await loaded('document.querySelector("#view-salon.view--active .sl-profile h2")?.textContent==="Ada Morrow"');
  for(const [width,height] of [[932,732],[1024,768],[1280,800],[1440,900],[2560,1440]]) {
    generic.setContentSize(width,height);
    for(const theme of ["light","dark"]) {
      nativeTheme.themeSource=theme;
      await evaluate("document.documentElement.dataset.theme="+JSON.stringify(theme));
      await evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))');
      await wait(170);
      const layout=await evaluate('(()=>{const p=document.querySelector("#salonBody"),heading=p.querySelector(".sl-profile h2"),r=heading.getBoundingClientRect();return {overflow:p.scrollWidth-p.clientWidth,inside:r.top>=0&&r.bottom<innerHeight,content:p.querySelector(".sl-content").innerText,x:r.x,y:r.y,w:r.width,h:r.height};})()');
      assert(layout.overflow<=1 && layout.inside && layout.content.includes("Drawings from the coast"),"Salon layout at "+width+"/"+theme);
      const img=await generic.webContents.capturePage();assert.deepEqual(img.getSize(),{width,height});
      const pixels=img.toBitmap();let lo=255,hi=0;
      for(let y=Math.ceil(layout.y);y<Math.floor(layout.y+layout.h);y++)for(let x=Math.ceil(layout.x);x<Math.floor(layout.x+Math.min(160,layout.w));x++){
        const v=pixels[4*(width*y+x)];lo=Math.min(lo,v);hi=Math.max(hi,v);
      }
      assert(hi-lo>90,"Generic preview's Salon heading was not painted at "+width+"/"+theme);
      if(process.env.SALON_SHOTS)fs.writeFileSync(path.join(process.env.SALON_SHOTS,theme+"-salon-"+width+"x"+height+".png"),img.toPNG());
    }
  }
  const dropFile=path.join(tmp,"field-recording.wav");fs.writeFileSync(dropFile,wav);
  let uploaded=0;
  ipcMain.handle("mcd:salon:droppedFile",(_event,wallet,revision,kind,dest,file)=>{assert.equal(file,dropFile);assert.equal(kind,"audio");uploaded++;return true;});
  const page=path.join(tmp,"native-drop.html");
  fs.writeFileSync(page,'<div id="salonBody"><div style="width:400px;height:200px" data-salon-drop="gallery">Gallery</div></div><script>const target=document.querySelector("[data-salon-drop]");target.ondragover=e=>e.preventDefault();target.ondrop=e=>{e.preventDefault();window.mcd.salonUploadDrop("wallet",1,"audio","destination").catch(()=>{});};</script>');
  ipcMain.on("mcd:langGet",event=>{event.returnValue="en";});
  const dropWin=new BrowserWindow({show:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,preload:path.join(__dirname,"../main/preload.js")}});
  await dropWin.loadFile(page);
  dropWin.webContents.debugger.attach("1.3");
  for(const type of ["dragEnter","dragOver","drop"])await dropWin.webContents.debugger.sendCommand("Input.dispatchDragEvent",{type,x:65,y:65,data:{items:[],files:[dropFile],dragOperationsMask:1}});
  for(let i=0;i<40&&!uploaded;i++)await wait(50);
  assert.equal(uploaded,1);
  assert.equal(await dropWin.webContents.executeJavaScript('window.mcd.salonUploadDrop("wallet",1,"audio","destination").then(()=>false,()=>true)'),true);
  dropWin.destroy();
  console.log("PASS: miniMall launcher, full interaction paths, and generic ?view=salon at five sizes in both themes.");
  generic.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
