"use strict";
// Exercise the renderer and masked hosting bridge in isolation, with no node or network.
const {app,BrowserWindow,session} = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"salon-hosting-preview-"));
app.setPath("userData", path.join(tmp,"user-data"));
async function verify() {
  session.defaultSession.webRequest.onBeforeRequest({urls:["http://*/*","https://*/*"]},(_event,done)=>done({cancel:true}));
  const base = pathToFileURL(path.resolve(__dirname,"../../renderer") + path.sep).href;
  const scripts = ["i18n.js","i18n/zh.js","i18n/ru.js","i18n/uk.js","salon/view.js","atelier.js","atelier-hosts.js"];
  const index = fs.readFileSync(path.resolve(__dirname, "../../renderer/index.html"), "utf8");
  const styles = Array.from(index.matchAll(/<link rel="stylesheet" href="([^"]+)"/g), match => match[1]);
  const fixture = path.join(tmp,"fixture.html");
  fs.writeFileSync(fixture, '<!doctype html><meta charset="utf-8"><style>body{margin:0}#view-salon{height:100vh;display:flex;width:100%}#salonBody{height:100%;width:100%}</style>' +
    styles.map(file=>'<link rel="stylesheet" href="'+base+file+'">').join("") +
    '<div id="view-salon"><div id="salonBody"></div></div><div id="atelierBody" hidden></div>'+scripts.map(file=>'<script src="'+base+file+'"></script>').join(""));
  const w = new BrowserWindow({width:884,height:804,useContentSize:true,show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  await w.loadFile(fixture);
  const js = code => w.webContents.executeJavaScript(code);
  const task = code => js("(async()=>{"+code+"})()");
  await task(`
    window.rows=[];window.submissions=[];window.didTest=false;
    const bridge={
      list:async()=>structuredClone(rows),
      nostrIdentity:async()=>({hex:"abc012",npub:"npub123"}),
      save:async profile=>{
        submissions.push(structuredClone(profile));
        const row=structuredClone(profile),kind=row.type;
        row.id=profile.id||"test-host";row.revision="rev"+submissions.length;row.def=true;
        row.savedSecrets=profile[kind].password?["password"]:[];
        delete row[kind].password;
        if(rows.length)rows[0]=row;else rows.push(row);
        return structuredClone(row);
      },
      test:async id=>{if(id!=="test-host")throw Error("wrong target");didTest=true;rows[0].revision="pinned";return{verified:true,url:"http://example.test/salon/_test/probe.txt"};}
    };
    window.mcd={slnHosts:bridge,atlHosts:bridge};
    window.mount=async app=>{window.openHost?.close();document.querySelector("#atelierBody").hidden=app==="salon";document.querySelector("#view-salon").hidden=app!=="salon";window.openHost=AtelierHosts.open(document.querySelector(app==="salon"?"#salonBody":"#atelierBody"),{app,running:false,keetsUsage:{bytes:2516582},walletId:"fixture",onClose:()=>{}});await Promise.resolve();};
    window.press=async caption=>{const b=[...document.querySelectorAll("button")].find(b=>b.textContent===caption);if(!b)throw Error("Missing button "+caption);await b.onclick();};
    window.fill=(key,value)=>{const input=document.querySelector('[name="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));};
    await mount("salon");await press("Add destination");
  `);
  assert.equal(await js('document.querySelector("[name=endpoint]").value'),"https://blossom.primal.net");
  await task('await press("Host on this device");');
  assert.ok(await js('document.querySelector(".host-provider").textContent.includes("2.4 MB / 24 MB")'));
  await task('await press("SFTP");');
  assert.deepEqual(await js('[...document.querySelectorAll(".host-provider input")].map(i=>[i.name,i.placeholder])'),[
    ["host","31.125.188.214"],["port","22"],["user","root"],["password","••••••"],["remoteRoot","/var/www/html/salon"],["urlPrefix","http://31.125.188.214/salon/"]
  ]);
  assert.equal(await js('document.querySelector("[name=host]").value'),"");
  for (const width of [884,412,392]) {
    w.setContentSize(width,width===412 ? 891 : 804);
    await task('await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.ok(await js('document.documentElement.scrollWidth <= innerWidth'),"no horizontal form overflow at "+width);
    assert.ok(await js('document.querySelector("[name=remoteRoot]").getBoundingClientRect().top < document.querySelector("[name=urlPrefix]").getBoundingClientRect().top'));
    if (process.env.HOSTING_SHOTS) fs.writeFileSync(path.join(process.env.HOSTING_SHOTS,"salon-sftp-"+width+".png"),(await w.webContents.capturePage()).toPNG());
  }
  await task('fill("host","example.test");fill("password","demo");await press("👁");');
  assert.equal(await js('document.querySelector("[name=password]").type'),"text");
  await task('await press("Private key");');
  assert.equal(await js('document.querySelector("[name=password]")'),null);
  await task('await press("Password");await press("GitHub");await press("SFTP");');
  assert.equal(await js('document.querySelector("[name=password]").value'),"demo");
  assert.equal(await js('document.querySelector("[name=host]").value'),"example.test");
  await task('fill("name","Test");fill("user","fixture");fill("remoteRoot","/var/www/html/salon");fill("urlPrefix","http://example.test/salon");await press("Save & test");');
  assert.ok(await js('didTest && document.querySelector(".host-status").textContent.includes("probe.txt")'));
  assert.equal(await js('document.querySelector("[name=password]").value'),"", "secrets stay masked after saving");
  await task('await press("Save");');
  assert.ok(await js('submissions[1].revision==="pinned" && !Object.hasOwn(submissions[1].sftp,"password")'));
  await task('await mount("atelier");await press("Add destination");');
  assert.equal(await js('document.querySelector("[name=urlPrefix]").placeholder'),"https://eurobuddha.com/");
  assert.ok(await js('[...document.querySelectorAll(".host-chip")].some(b=>b.textContent==="Arweave")'));
  await task('I18N.set("uk");await mount("salon");await press(I18N.t("Add destination"));await press("SFTP");');
  assert.ok(await js('document.querySelector("[name=remoteRoot]").parentElement.textContent.includes(I18N.t("Remote root (server dir)"))'));
  w.destroy();
}
app.whenReady().then(verify).then(()=>{console.log("Native hosting UI passed: APK hints, layout, provider drafts, secret handling, saved revision, locale and both apps.");app.quit();},error=>{console.error(error);app.exit(1);});
