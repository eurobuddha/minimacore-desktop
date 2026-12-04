/* Offline fixture shared by the generic preview and the Electron interaction proof. */
"use strict";
function createSalonPreview(withMedia=false) {
  const id = n => "0x"+n.repeat(64);
  const account = {
    wallet:id("1"), revision:2, hostId:"fixture", identity:{tokenid:id("2"),handle:"ada"},
    url:"https://salon.example/ada/profile.json", keepAlive:true, follows:[], candidates:[],
    profile:{handle:"ada", name:"Ada Morrow", bio:"Drawings from the coast",
      about:"A working notebook of sketches, paintings and editions.",
      posts:[{ts:1686927600,text:"A new series of charcoal studies."}], links:[], gallery:[], nfts:[]}
  };
  if(withMedia){
    const gallery=account.profile.gallery;
    const art=(type,key,caption)=>({type,url:"https://salon.example/art/"+key,src:"salonmedia://profile/"+key.repeat(64),caption});
    gallery.push(art("image","a","Drawing I"),art("image","b","Drawing II"),art("audio","c","Field recording"));
  }
  const legacy={tokenid:id("8"),coinid:id("9"),name:"Early plates",editions:[]};
  if(withMedia)account.profile.nfts.push(legacy);
  const image=n=>"salonmedia://profile/"+n.repeat(64);
  const plate=(number,n)=>({caption:"Edition #"+number,src:image(n)});
  let holdProof=false,pendingProof=null;
  const peer = "0x"+"ab".repeat(64), address = "0x"+"bc".repeat(32);
  const visitor = {tokenid:id("3"), handle:"fixture", url:"https://salon.example/fixture/profile.json"};
  const offline = {tokenid:id("4"),handle:"offline",url:"https://salon.example/offline/profile.json"};
  const holdings=[{tokenid:id("5"),coinid:id("6"),name:"Field studies",editions:[{src:"",caption:"Edition #12",url:"mx1:fixture"}]}];
  let copied="",opened="",unread=3;const listeners=new Set(),calls=[];
  const profile = {...account.profile,handle:visitor.handle,name:"Peer Gallery",tipaddr:address,msgpk:peer,bio:"Prints and paper studies.",nfts:holdings};
  const contact = {peer,handle:visitor.handle,address}, messages = [], tips = [];
  async function salon(op,...args) {
    calls.push(op);
    switch(op) {
      case "status": return {...account,unread};
      case "unreadCount": return unread;
      case "readThread": unread=0;for(const fn of listeners)fn();return unread;
      case "beaconStatus": account.publication="published";account.announcement={stage:"confirmed"};return account;
      case "quickHost": return {id:args[1],type:args[1]};
      case "presence": return true;
      case "holding": {
        const [,token,index,force,published,coin]=args,owner=token===account.identity.tokenid;
        const expected=owner?(published?id("a"):legacy.coinid):holdings[0].coinid;
        if(index!==0 || coin!==expected || (!owner && !published))throw Error("Unexpected proof row");
        const artwork={src:image(owner?(published?"e":"f"):"d"),editions:[plate(12,"b")]};
        if(holdProof && !force){
          holdProof=false;
          return new Promise(resolve=>{pendingProof=()=>{pendingProof=null;resolve({verified:true,reason:"Earlier check",artwork:{src:image("0"),editions:[]}});};});
        }
        return {verified:owner,reason:owner?"Verified holding":"Expired proof",artwork};
      }
      case "heldEditions":
        if(args[1]!==account.identity.tokenid || args[2]!==0 || args[3]!==legacy.coinid)throw Error("Unexpected legacy holding");
        return [plate(2,"a"),plate(12,"b")];
      case "publish": account.announcement={stage:"confirmed"};return account;
      case "previewImage": return "";
      case "upload": return {url:"https://salon.example/selected",type:"image",src:"salonmedia://profile/"+"a".repeat(64)};
      case "tipPreview": return {handle:contact.handle,address,label:"MxUSD",sendable:"10"};
      case "sendTip":
        tips.push({amount:args[3],currency:args[2],recipient:address,status:"submitted"});
        return {status:"submitted"};
      case "peerContact": return contact;
      case "inbox":
      case "scan": return {contacts:[{...contact,unread}],rows:messages,tips,notifications:true,hasEarlier:false};
      case "dm":
        messages.push({id:"fixture",ts:1700000000,body:args[2].body,out:true,peer,status:"submitted"});
        return "submitted";
      case "save": Object.assign(account.profile,args[2]);account.revision++;return account;
      case "discover": return {rows:[{...visitor,profile,verified:true},offline],next:null};
      case "open": opened=args[1];return true;
      case "view": if(args[1]===account.identity.tokenid)return {...account.identity,url:account.url,profile:{...account.profile,nfts:[{...legacy,coinid:id("a")}]},verified:true};
        if(args[1]===offline.tokenid)throw Error("Profile unavailable.");return {...visitor,profile,verified:true};
      case "feed": return {rows:[],unavailable:0};
      case "keepAlive": account.keepAlive=args[1]===true;return account;
      case "follow": account.follows=args[2]?[visitor]:[];return account;
      case "assetList": return [];
      default: throw Error("Unsupported Salon preview action: "+op);
    }
  }
  return {salon,onSalonInbox:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
    fixtureDeferProof:()=>{holdProof=true;},fixtureProofPending:()=>!!pendingProof,fixtureFinishProof:()=>pendingProof?.(),
    fixtureCalls:()=>calls,fixtureStage:stage=>{account.publication=stage;account.announcement=stage==="draft"?null:{stage};},
    clip:async value=>{copied=value;},readFixtureClipboard:()=>copied,readFixtureOpened:()=>opened,slnHosts:{list:async()=>[]}};
}
if(typeof module!=="undefined" && module.exports)module.exports=createSalonPreview;
