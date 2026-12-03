/* Offline fixture shared by the generic preview and the Electron interaction proof. */
"use strict";
function createSalonPreview() {
  const id = n => "0x"+n.repeat(64);
  const account = {
    wallet:id("1"), revision:2, hostId:"fixture", identity:{tokenid:id("2"),handle:"ada"},
    url:"https://salon.example/ada/profile.json", keepAlive:true, follows:[], candidates:[],
    profile:{handle:"ada", name:"Ada Morrow", bio:"Drawings from the coast",
      about:"A working notebook of sketches, paintings and editions.",
      posts:[{ts:1686927600,text:"A new series of charcoal studies."}], links:[], gallery:[], nfts:[]}
  };
  const peer = "0x"+"ab".repeat(64), address = "0x"+"bc".repeat(32);
  const visitor = {tokenid:id("3"), handle:"fixture", url:"https://salon.example/fixture/profile.json"};
  const profile = {...account.profile,handle:visitor.handle,name:"Quinn Harper",bio:"Prints and paper studies."};
  const contact = {peer,handle:visitor.handle,address}, messages = [], tips = [];
  async function salon(op,...args) {
    switch(op) {
      case "status": return account;
      case "presence": return true;
      case "tipPreview": return {handle:contact.handle,address,label:"MxUSD",sendable:"10"};
      case "sendTip":
        tips.push({amount:args[3],currency:args[2],recipient:address,status:"submitted"});
        return {status:"submitted"};
      case "peerContact": return contact;
      case "inbox":
      case "scan": return {contacts:[contact],rows:messages,tips,notifications:true,hasEarlier:false};
      case "dm":
        messages.push({id:"fixture",ts:1700000000,body:args[2].body,out:true,peer,status:"submitted"});
        return "submitted";
      case "save": Object.assign(account.profile,args[2]);account.revision++;return account;
      case "discover": return {rows:[{...visitor,profile,verified:true}],next:null};
      case "view": return {...visitor,profile,verified:true};
      case "feed": return {rows:[],unavailable:0};
      case "keepAlive": account.keepAlive=args[1]===true;return account;
      case "follow": account.follows=args[2]?[visitor]:[];return account;
      case "assetList": return [];
      default: throw Error("Unsupported Salon preview action: "+op);
    }
  }
  return {salon, slnHosts:{list:async()=>[]}};
}
if(typeof module!=="undefined" && module.exports)module.exports=createSalonPreview;
