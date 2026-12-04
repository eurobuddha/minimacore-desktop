"use strict";
const READ = new Set(["previewImage","readThread","unreadCount","quickHost","presence","status","choose","beaconStatus","discover","view","follow","feed","keepAlive","save","assetList","unprove","holding","heldEditions","upload","uploadChatPhoto","tipPreview","sendTip","checkTip","peerContact","dm","retryDm","inbox","scan","notifications","burn","exportBackup","importBackup","restoreHosted"]);
const CONFIRM = {claim:"Claim this Salon identity?",publish:"Publish this Salon profile?",open:"Open this public link?",prove:"Sign a proof of this holding?"};
function register({ipcMain,protocol,app,ownerWindow,flavor,salon,confirm,guard}) {
  const authorized = event => {
    const w=ownerWindow();
    if(flavor.id!=="pandamonium" || !w || w.isDestroyed() || event.sender!==w.webContents || event.senderFrame!==w.webContents.mainFrame) throw Error("The Salon requires the Pandamonium window.");
    guard();
  };
  ipcMain.handle("mcd:salon:droppedFile",(event,wallet,revision,kind,host,file)=>{
    authorized(event);
    return salon.uploadDropped(wallet,revision,kind,host,file);
  });
  ipcMain.handle("mcd:salon",async(event,op,...args)=>{
    authorized(event);
    if(!READ.has(op) && !Object.hasOwn(CONFIRM,op) && op!=="open")throw Error("Unknown Salon action.");
    if(Object.hasOwn(CONFIRM,op)){
      await salon.internal.same(args[0]);
      const detail=op==="prove"?String(args[2]).slice(0,80):op==="open"?String(args[1]).slice(0,4096):op==="claim"?"@"+String(args[1]?.handle || "").slice(0,40):"The profile and current Salon pointer will be public.";
      if(!await confirm(CONFIRM[op],detail))throw Error("Cancelled");
      authorized(event);
    }
    if(op==="readThread" && ownerWindow().isFocused?.()===false)return null;
    return salon[op](...args);
  });
  app.whenReady().then(()=>protocol.handle("salonmedia",req=>{
    try{guard();if(flavor.id==="pandamonium")return salon.serveMedia(req);}catch{}
    return new Response(null,{status:403});
  }));
}
module.exports={register};
