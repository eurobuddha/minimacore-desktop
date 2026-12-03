"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),{register}=require("../main/salon/ipc");
test("only the Pandamonium main frame can access declared Salon actions; private keys and hosting backup helpers never cross this bridge",async()=>{
  const frame={},wc={mainFrame:frame},win={webContents:wc,isDestroyed:()=>false},event={sender:wc,senderFrame:frame};
  let h,drop,allowed=true,approvals=0,claims=0;
  const ipcMain={handle:(id,handler)=>{if(id==="mcd:salon:droppedFile")drop=handler;else {assert.equal(id,"mcd:salon");h=handler;}}};
  const flavor={id:"pandamonium"},salon={status:()=>({}),internal:{same:async()=>{}},claim:()=>{claims++;}};
  register({ipcMain,protocol:{handle(){}},app:{whenReady:()=>Promise.resolve()},flavor,salon,ownerWindow:()=>win,guard(){if(!allowed)throw Error("Frozen");},confirm:async()=>{approvals++;return false;}});
  for(const op of ["uploadDropped","readSalonSeed","internal","exportSalonHosts","prepareSalonRestore","constructor","__proto__"])await assert.rejects(h(event,op),/Unknown/);
  assert.throws(()=>drop({...event,senderFrame:{}},null,null,null,null,"fixture"),/requires/);
  await assert.rejects(h({...event,senderFrame:{}},"status"),/requires/);
  assert.deepEqual(await h(event,"status"),{});await assert.rejects(h(event,"claim","wallet",{handle:"test"}),/Cancelled/);assert.equal(approvals,1);assert.equal(claims,0);
  allowed=false;await assert.rejects(h(event,"status"),/Frozen/);allowed=true;flavor.id="minimacore";await assert.rejects(h(event,"status"),/requires/);
});

test("native notifications are suppressed in the focused wallet; the unfocused window still receives its badge update",()=>{
  const fs=require("node:fs"),path=require("node:path"),src=fs.readFileSync(path.join(__dirname,"../main/main.js"),"utf8");
  const start=src.indexOf("  inboxChanged: () =>"),end=src.indexOf("  chooseBackup:",start);assert.ok(start>=0 && end>start);
  let focused=true;const sent=[],shown=[],win={isDestroyed:()=>false,isFocused:()=>focused,webContents:{send:x=>sent.push(x)}};
  class Notification { static isSupported(){return true;} constructor(info){this.info=info;}show(){shown.push(this.info);} }
  const handlers=Function("win","Notification","lang","return ({"+src.slice(start,end)+"});")(win,Notification,{t:x=>x});
  handlers.inboxChanged();handlers.notify("Tip","Body");assert.deepEqual(sent,["mcd:salonInbox"]);assert.deepEqual(shown,[]);
  focused=false;handlers.inboxChanged();handlers.notify("Tip","Body");assert.deepEqual(shown,[{title:"Tip",body:"Body"}]);assert.equal(sent.length,2);
});
