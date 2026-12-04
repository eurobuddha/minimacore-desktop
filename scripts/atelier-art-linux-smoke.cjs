/* Run with the project's Electron in a headless, network-disabled Linux container.
 * Mount only this file, main/atelier-room.js and renderer/atelier{,-host.js}. No app, node, wallet or preload data.
 */
"use strict";
if (process.platform !== "linux" || !process.versions.electron) throw new Error("Run with Electron inside an isolated Linux test container");
const {app, BrowserWindow, protocol} = require("electron");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), assert = require("node:assert/strict");
const room = require("../main/atelier-room");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atroom-test-"));
app.setPath("userData", path.join(dir,"profile"));
app.commandLine.appendSwitch("enable-unsafe-swiftshader");
app.commandLine.appendSwitch("use-angle","swiftshader");
protocol.registerSchemesAsPrivileged([room.scheme]); room.register({app,protocol});
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function until(read, name, timeout = 30000) {
  const end = Date.now() + timeout;
  do { const value = await read(); if (value) return value; await pause(100); } while (Date.now() < end);
  throw new Error("Timed out waiting for " + name);
}
app.whenReady().then(async () => {
  fs.copyFileSync(path.join(__dirname, "../renderer/atelier-host.js"),path.join(dir,"host.js"));
  fs.writeFileSync(path.join(dir,"index.html"), '<html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; frame-src atroom:"></head><body style="margin:0"><main style="height:100vh"></main><script src="host.js"></script></body></html>');
  fs.writeFileSync(path.join(dir,"preload.js"), 'require("electron").contextBridge.exposeInMainWorld("mcd",{fixture:true});');
  const win = new BrowserWindow({show:true,width:1450,height:980,webPreferences:{sandbox:true,contextIsolation:true,backgroundThrottling:false,nodeIntegration:false,preload:path.join(dir,"preload.js")}});
  win.webContents.on("console-message", (_,level,message) => { if (level >= 2) console.log("Chromium:",message.slice(0,420)); });
  await win.loadFile(path.join(dir,"index.html"));
  const host = code => win.webContents.executeJavaScript(code);
  let frame;
  async function open(lane) {
    console.log("Opening",lane);
    await host("window.active?.close(); window.received=null; window.active=AtelierArt.open(document.querySelector('main'),{lane:"+JSON.stringify(lane)+", walletId:'0x'+'a'.repeat(64), onCollection(v){received=v}, onNft(v){received=v}});true");
    const previousFrame = frame;
    frame = await until(() => win.webContents.mainFrame.frames.find(f => f !== previousFrame && f.url === "atroom://studio/index.html"),"custom scheme frame");
    await until(() => frame.executeJavaScript("typeof roomPort !== 'undefined' && !!roomPort"),"studio handshake");
  }
  const inFrame = code => frame.executeJavaScript(code);
  async function capture(name) {
    if (!process.env.ATELIER_SHOTS) return;
    await pause(350);
    const image = await Promise.race([
      win.webContents.capturePage(),
      pause(15000).then(()=>{throw Error("Timed out capturing "+name);})
    ]);
    if (image.isEmpty()) throw Error("No pixels available for " + name);
    fs.writeFileSync(path.join(process.env.ATELIER_SHOTS,name + ".png"),image.toPNG());
  }
  async function capturePhone(name) {
    if (!process.env.ATELIER_SHOTS) return;
    const before = win.getContentSize();
    console.log("Checking reference width for",name);
    win.setContentSize(412,name.endsWith("filtr") ? 891 : 827);
    await capture(name+"-412");
    win.setContentSize(...before);
    await pause(100);
  }
  await open("generative");
  assert.equal(await host("window.mcd.fixture"),true);
  assert.deepEqual(await inFrame("({api:typeof window.mcd,node:typeof require,origin:self.origin,topReadable:(()=>{try{return !!parent.document}catch{return false}})()})"),
    {api:"undefined",node:"undefined",origin:"null",topReadable:false});
  assert.equal(await inFrame("document.querySelectorAll('.style-card').length"),19);
  assert.equal(await inFrame("document.querySelectorAll('.art-card').length"),0,"the APK waits for Generate");
  assert.equal(await inFrame("document.querySelector('#art-sheet').hidden"),true);
  assert.ok(await inFrame("document.querySelector('#art-style-picker').getBoundingClientRect().top < document.querySelector('#art-seed').getBoundingClientRect().top"));
  await capture("atelier-native-generator");
  await capturePhone("atelier-native-generator");
  await inFrame("document.querySelector('#art-regen').click();true");
  assert.equal(await inFrame("document.querySelectorAll('.art-card').length"),12);
  await inFrame("document.querySelector('.art-card').click();true");
  assert.equal(await inFrame("document.querySelector('#art-insp-dialog').open"),true);
  await inFrame("document.querySelector('#art-insp-close').click();true");
  const csp = await inFrame(`new Promise(resolve => {
    document.addEventListener("securitypolicyviolation",e=>resolve(e.effectiveDirective),{once:true});
    fetch("https://example.invalid/atroom-smoke").catch(()=>{});
  })`);
  assert.equal(csp,"connect-src");
  await inFrame("document.querySelector('#handoff').click();true");
  assert.equal(await until(()=>host("window.received?.images?.length"),"collection handoff"),12);
  await capture("atelier-generative");
  console.log("Generative passed");
  await open("photo");
  await capture("atelier-native-photo");
  await capturePhone("atelier-native-photo");
  assert.equal(await inFrame("document.querySelector('#handoff').disabled"),true);
  await inFrame(`const sample=document.createElement("canvas");sample.width=sample.height=512;
    const ctx=sample.getContext("2d"),grad=ctx.createLinearGradient(0,0,512,512);grad.addColorStop(0,"#dc5025");grad.addColorStop(1,"#1f458a");
    ctx.fillStyle=grad;ctx.fillRect(0,0,512,512);artPhotoIntake(sample);true`);
  await until(()=>inFrame("!!ART_PHOTO_SRC"),"photo quantizer",120000);
  assert.equal(await inFrame("ART_AI_STATE"), "ready");
  assert.equal(await inFrame("!!ART_PHOTO_SRC.paint"),true);
  await inFrame("document.querySelector('#art-regen').click();true");
  await inFrame("document.querySelector('#handoff').click();true");
  assert.equal(await until(()=>host("window.received?.images?.length"),"photo handoff"),12);
  await capture("atelier-photo");
  console.log("Photo passed");
  await open("filtr");
  await capturePhone("atelier-native-filtr");
  assert.equal(await inFrame("!!FILTR.engine"),true,"WebGL2 shader renderer");
  await inFrame(`const sample=document.createElement("canvas");sample.width=sample.height=128;
    const context=sample.getContext("2d");context.fillStyle="#d2824f";context.fillRect(0,0,128,128);
    sample.toBlob(blob=>filtrLoadFile(new File([blob],"proof.png",{type:"image/png"})));true`);
  await until(()=>inFrame("!!FILTR.full"),"FILTR image import");
  await inFrame("document.querySelector('#filtr-save-mint').click();true");
  assert.ok(await until(()=>host("typeof window.received === 'string' && window.received.startsWith('/9j/')"),"FILTR JPEG handoff"));
  await capture("atelier-filtr");
  // A model-load failure follows the donor's direct quantize+trace fallback.
  await inFrame("ART_AI_STATE='failed'; document.querySelector('#filtr-save-photo').click();true");
  await until(()=>inFrame("!!ART_PHOTO_SRC"),"FILTR-to-photo direct trace");
  assert.equal(await inFrame("ART_STUDIO.style"),"photo");
  assert.equal(await inFrame("!!ART_PHOTO_SRC.paint"),false);
  console.log("PASS: opaque custom origin, blocked external fetch, 19 styles, generative handoff, WASM photo, WebGL2 FILTR, JPEG and direct trace.");
  win.destroy(); app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
