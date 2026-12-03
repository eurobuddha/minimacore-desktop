"use strict";
// Xvfb/Linux preview. Mount only scripts and renderer; node, DHT, wallets and external HTTP are unavailable.
const {app,BrowserWindow,session}=require("electron"),fs=require("node:fs"),assert=require("node:assert/strict");
async function run(){
  session.defaultSession.webRequest.onBeforeRequest({urls:["https://*/*","http://*/*"]},(_r,done)=>done({cancel:true}));
  const base="file:///proof/renderer/";
  const fixtures=fs.existsSync('/proof/atelier-plates.js')?'<script src="file:///proof/atelier-plates.js"></script>':'';
  const scripts=["i18n.js","i18n/en.js","i18n/zh.js","i18n/ru.js","i18n/uk.js","atelier-studio-model.js","atelier-hosts.js","atelier-studio.js"];
  fs.writeFileSync("/tmp/studio.html",'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="'+base+'atelier-studio.css"><main id="app"></main>'+fixtures+scripts.map(s=>'<script src="'+base+s+'"></script>').join(""));
  const w=new BrowserWindow({width:1280,height:800,show:true,useContentSize:true,webPreferences:{backgroundThrottling:false,sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await w.loadFile("/tmp/studio.html");const js=code=>w.webContents.executeJavaScript(code);
  const task=code=>js("(async()=>{"+code+"})()");
  await task(`window.wallet="0x"+"a".repeat(64);window.fixture={drafts:{},receipts:{},pending:[]};window.calls=[];
    window.mcd={atelierStudio:{read:async()=>structuredClone(fixture),save:async(id,k,rev,v)=>{if(id!==wallet || (fixture.drafts[k]?.revision||"")!==rev)throw Error("stale");const revision=String(calls.length+1);calls.push(k);fixture.drafts[k]={value:v,revision};return revision;},mint:async()=>({cancelled:true})},
    atlHosts:{list:async()=>[]},slnHosts:{list:async()=>[]}};
    window.start=()=>AtelierStudio.open(document.querySelector("main"),{walletId:wallet,onClose:()=>{}});window.click=async s=>{const b=[...document.querySelectorAll("button")].find(x=>x.textContent===s);if(!b)throw Error("missing "+s);await b.onclick();};
    await start();`);
  await task('await click("Collection");const d=document.querySelector("[name=name]");d.value="Screen proof";d.dispatchEvent(new Event("input"));await click("Save draft");');
  assert.equal(await js("fixture.drafts.Collection.value.name"),"Screen proof");
  await task('await AtelierStudio.close();await start();await click("Collection");');
  assert.equal(await js('document.querySelector("[name=name]").value'),"Screen proof");
  await js('const m=document.querySelector("[name=mode]");m.value="embed";m.dispatchEvent(new Event("input"));');
  assert.equal(await js('document.querySelectorAll(".atelier-proof-sheet article").length'),2);
  await task('if(window.previewAtelierPlates?.length>=2){await AtelierStudio.close();fixture.drafts.Collection.value.images=previewAtelierPlates.slice(0,2);await start();await click("Collection");}');
  for(const width of [932,1280,1440,2560])for(const theme of ["light","dark"]){
    w.setContentSize(width,800);await js('document.documentElement.dataset.theme='+JSON.stringify(theme));
    await task("await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.ok(await js('document.documentElement.scrollWidth<=innerWidth'),"no horizontal overflow "+width);
    if(process.env.ATELIER_SHOTS)fs.writeFileSync(process.env.ATELIER_SHOTS+"/studio-"+width+"-"+theme+".png",(await w.webContents.capturePage()).toPNG());
  }
  await task('await click("Back");await click("Single NFT");await click("Add trait");');
  assert.equal(await js('document.querySelectorAll("fieldset input").length'),2);
  await task('await click("Back");await click("Custom token");await click("Add field");await click("Back");await click("Hosting destinations");');
  for(let i=0;i<50;i++){if(await js('document.querySelector("h2")?.textContent==="Hosting destinations"'))break;await new Promise(r=>setTimeout(r,40));}
  await task('await click("Add destination");');
  assert.ok(await js('[...document.querySelector("select").options].some(o=>o.value==="arweave")'));
  assert.equal(await js('[...document.querySelector("select").options].some(o=>o.value==="keets")'),false);
  console.log("Studio headless Linux: all three lanes, proof sheet, wallet draft reopen, hosting editor and 8 size/theme checks passed.");w.destroy();
}
app.whenReady().then(run).then(()=>app.quit(),e=>{console.error(e);app.exit(1);});
