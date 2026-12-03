"use strict";
// Run in the isolated Linux Electron preview image. Only the stub and renderer are mounted.
const {app,BrowserWindow,session,nativeTheme} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const assert = require("node:assert/strict");
const base = "/proof/renderer/";
const shots = process.env.ATELIER_SHOTS;
async function ready(win, selector) {
  for (let attempt=0; attempt<100; attempt++) {
    if (await win.webContents.executeJavaScript("Boolean(document.querySelector("+JSON.stringify(selector)+"))")) return;
    await new Promise(resolve=>setTimeout(resolve,60));
  }
  throw Error("Missing preview element "+selector);
}
async function run() {
  session.defaultSession.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},(_,done)=>done({cancel:true}));
  const shell=fs.readFileSync(base+"index.html","utf8").replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/,"")
    .replace("<head>",'<head><base href="'+pathToFileURL(base)+'">')
    .replace('<script src="i18n.js">','<script src="file:///proof/atelier-plates.js"></script><script src="file:///proof/stub.js"></script><script src="i18n.js">');
  fs.writeFileSync("/tmp/preview.html",shell);
  const win = new BrowserWindow({show:true,useContentSize:true,width:1440,height:900,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
  const js=code=>win.webContents.executeJavaScript(code);
  await win.loadFile("/tmp/preview.html",{query:{view:"atelier",tray:"0"}});
  await ready(win,"#atelierBody .atelier-card");
  for (const [width,height] of [[932,732],[1024,768],[1280,800],[1440,900],[2560,1440]]) {
    win.setContentSize(width,height);
    for (const theme of ["dark","light"]) {
      nativeTheme.themeSource=theme;
      await js('document.documentElement.setAttribute("data-theme",'+JSON.stringify(theme)+')');
      await js("new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))");
      await new Promise(resolve=>setTimeout(resolve,250));
      assert.ok(await js('document.querySelector("#atelierBody").scrollWidth <= document.querySelector("#atelierBody").clientWidth + 1'));
      if (shots) fs.writeFileSync(path.join(shots,theme+"-atelier-"+width+"x"+height+".png"),(await win.webContents.capturePage()).toPNG());
    }
  }
  await js('document.querySelector("#atelierBody .atelier-card").click()');
  await ready(win,".atelier-lots button:nth-child(4)");
  await js('document.querySelector(".atelier-lots button:nth-child(4)").click()');
  assert.equal(await js('Boolean(document.querySelector(".atelier-transfer [name=recipient]"))'),false);
  assert.equal(await js('Array.from(document.querySelectorAll(".atelier-copy")).every(b=>b.textContent===b.dataset.copy)'),true);
  await js('document.querySelector(".atelier-lots button").click()');
  await ready(win,".atelier-transfer [name=recipient]");
  win.setContentSize(1440,900);
  if(shots) fs.writeFileSync(path.join(shots,"light-atelier-detail-1440x900.png"),(await win.webContents.capturePage()).toPNG());
  await js('document.querySelector(".atelier-hero").click()');
  await ready(win,"dialog.atelier-viewer[open]");
  await js("AtelierGallery.open()");
  await ready(win,"dialog.atelier-viewer[open]");
  assert.ok(await js('Array.from(document.querySelectorAll(".atelier-viewer button")).some(b=>b.textContent==="Transfer")'));
  await js('Array.from(document.querySelectorAll(".atelier-viewer button")).find(b=>b.textContent==="Transfer").click()');
  assert.ok(await js('document.activeElement?.name==="recipient"'));
  await js('document.querySelector(".atelier-back").click()');
  await js('Array.from(document.querySelectorAll("#atelierBody button")).find(b=>b.textContent==="Scan wallet").click()');
  await ready(win,"#atelierBody .atelier-settings");
  assert.ok(await js('document.getElementById("atelierBody").textContent.includes("Tidal Studies")'));
  await js('selectTab("minimall")');
  await ready(win,'[data-mall=atelier]');
  await js('document.querySelector("[data-mall=atelier]").click()');
  await ready(win,"#atelierBody .atelier-card");
  if (await js('Boolean(window.AtelierStudio)')) {
    const press=text=>js('Array.from(document.querySelectorAll("#atelierBody button")).find(b=>b.textContent==='+JSON.stringify(text)+').click()');
    await press("Studio");
    await ready(win,".atelier-studio button");
    await press("Collection");
    await ready(win,'#atelierBody [name=name]');
    await js('const n=document.querySelector("#atelierBody [name=name]"); n.value="Tidal notebook";n.dispatchEvent(new Event("input"));selectTab("minimall");');
    await js('document.querySelector("[data-mall=atelier]").click()');await ready(win,".atelier-card");
    await press("Studio");await ready(win,".atelier-studio button");
    await js('const b=Array.from(document.querySelectorAll(".atelier-studio button")).find(b=>b.textContent.includes("Collection"));b.click()');
    await ready(win,'#atelierBody [name=name]');
    assert.equal(await js('document.querySelector("#atelierBody [name=name]").value'),"Tidal notebook");
  }
  console.log("Gallery and detail via miniMall passed at five sizes in both themes.");
  win.destroy();
}
app.whenReady().then(run).then(()=>app.quit(),error=>{console.error(error);app.exit(1);});
