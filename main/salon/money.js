"use strict";
const {toUnits}=require("../sendpin");
const {randomUUID,createHash}=require("node:crypto"),D=require("./domain"),crypto=require("../mailcrypto");
const MINIMA="0x00",MXUSD="0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
const GRAVE="0xABA005476D2B3CD7F251B9783E64C124C9670BB358695F04D91B2057BB64CB49";
const decimal=x=>typeof x==="string" && /^\d{1,20}(?:\.\d{1,20})?$/.test(x);
const ledgerAmount=x=>typeof x==="string" && /^\d{1,20}(?:\.\d{1,44})?$/.test(x);
const addr=x=>typeof x==="string" && /^(?:0x(?:[a-f\d]{2}){1,40}|Mx[0-9A-Za-z]{20,120})$/i.test(x);
// Saved tip fingerprints use the original 20-place representation of the entry.
const units=x=>{const [whole,f=""]=x.split(".");return BigInt(whole+f.padEnd(20,"0"));};
const label=token=>String(token).toLowerCase()===MXUSD.toLowerCase()?"MxUSD":"MINIMA";
const currency=token=>typeof token==="string" && (token===MINIMA || token.toLowerCase()===MXUSD.toLowerCase());
const eq=(x,y)=>typeof x==="string" && typeof y==="string" && x.toLowerCase()===y.toLowerCase();
const validId=id=>typeof id==="string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
function tipCommand(recipient,amount,token,handle,note,receipt) {
  if(!addr(recipient) || !currency(token) || !decimal(amount) || units(amount)<=0n || !D.HANDLE.test(handle) || typeof note!=="string" || note.length>320)throw Error("Check the tip address, currency, amount and note.");
  const ports={1:D.hex("@"+handle)};if(note)ports[2]=D.hex(note);
  if(receipt){if(!/^[0-9a-f-]{36}$/.test(receipt))throw Error("Invalid tip receipt.");ports[3]=D.hex(receipt);}
  return "send amount:"+amount+" address:"+recipient+" tokenid:"+token+" state:"+JSON.stringify(ports);
}
function dmCommand(address,seal) {
  if(!addr(address) || typeof seal!=="string" || !/^(?:[a-f\d]{2})+$/i.test(seal))throw Error("Invalid sealed message.");
  const command='send amount:0.001 address:'+address+' state:{"99":"0x'+seal+'"}';
  if(Buffer.byteLength(command)>65536)throw Error("The sealed message exceeds 65,536 bytes.");
  return command;
}
function outcome(reply){if(reply?.pending || reply?.status===true)return "submitted";if(reply?.status===false && !reply.response?.txpowid)return "rejected";return "unknown";}
function init(a){
  a.messages ||= [];a.contacts ||= {};a.tips ||= [];a.tipSeen ||= [];a.spares ||= {};
}
function unread(a,peer) {
  return (a.messages||[]).reduce((n,m)=>n+(!m.out && m.read===false && (!peer || m.peer===peer)?1:0),0);
}
function createMoney(core,{confirm,notify=()=>{},inboxChanged=()=>{}}){
  const {store,cmd,run,same,keys,profiles,linkFor,withWrite,persist,now}=core;
  const confirmation=async(w,title,detail)=>{if(!await confirm(title,detail))throw Error("Cancelled");await same(w);};
  async function authoritative(w,a){
    if(!a.identity)throw Error("Claim or adopt a Salon first.");
    if(!D.identities(await cmd("balance")).some(t=>eq(t.tokenid,a.identity.tokenid)))throw Error("The Salon identity is no longer in this wallet.");
    await same(w);
  }
  async function recipient(a,token,fresh){
    const link=linkFor(a,token),p=await profiles.get(link.url,!!fresh);
    if(p.handle!==link.handle || (p.tokenid && !eq(p.tokenid,token)) || !addr(p.tipaddr))throw Error("This Salon has no verified recipient address.");
    return {tokenid:token,handle:link.handle,address:p.tipaddr,msgpk:p.msgpk};
  }
  async function balance(token){
    if(!currency(token))throw Error("Invalid Salon currency.");
    const rows=await cmd("balance tokenid:"+token);
    if(!Array.isArray(rows) || rows.length>1 || (rows.length && (!eq(rows[0].tokenid,token) || !ledgerAmount(rows[0].sendable))))throw Error("The available balance could not be read.");
    return rows[0]?.sendable || "0";
  }
  async function tipPreview(w,token,c=MXUSD){await same(w);const r=await recipient(store.load(w),token,false);const have=await balance(c);await same(w);return {...r,currency:c,label:label(c),sendable:have};}
  async function sendTip(w,token,money,amount,note=""){
    if(currency(money))money=money===MINIMA?MINIMA:MXUSD;
    return withWrite(async(key,a)=>{
      init(a);await authoritative(key,a);
      const r=await recipient(a,token,true),id=randomUUID(),command=tipCommand(r.address,amount,money,a.identity.handle,note,id);
      const fingerprint=createHash("sha256").update(JSON.stringify([token.toLowerCase(),/^0x/i.test(r.address)?r.address.toLowerCase():r.address,units(amount).toString(),money,note])).digest("hex");
      if(a.tips.some(t=>t.fingerprint===fingerprint && ["unknown","posting","submitted"].includes(t.status)))throw Error("This tip may already have been sent. Check transaction history before retrying.");
      await cmd("checkaddress address:"+r.address);
      const have=await balance(money);if(toUnits(amount)>toUnits(have))throw Error("Insufficient available balance.");
      await confirmation(key,"Send this tip?",amount+" "+label(money)+"\n@"+r.handle+"\n"+r.address+"\n"+money+(note?"\n"+note:""));
      await authoritative(key,a);const current=await recipient(a,token,true);
      if(current.address!==r.address || toUnits(amount)>toUnits(await balance(money)))throw Error("The recipient or available balance changed. Review this tip again.");
      const row={id,fingerprint,at:now(),token,recipient:r.address,currency:money,amount,note,status:"posting"};
      a.tips.push(row);await persist(key,a);let reply;try{reply=await run(command);}catch{}
      row.status=outcome(reply);if(D.TOKEN(reply?.response?.txpowid))row.txpowid=reply.response.txpowid;await persist(key,a);
      return {status:row.status,txpowid:row.txpowid || ""};
    },w);
  }
  async function checkTip(w,id){
    return withWrite(async(key,a)=>{
      init(a);const row=a.tips.find(t=>!t.incoming && t.id===id);
      if(!row || !addr(row.recipient))throw Error("Select an outgoing tip.");
      const coins=await cmd("coins address:"+row.recipient+" order:desc depth:200");
      if(!Array.isArray(coins))throw Error("The receipt scan could not be read.");
      const c=coins.find(c=>D.TOKEN(c.coinid)&&eq(c.tokenid,row.currency)&&D.unhex(D.state(c,3))===row.id&&
        ledgerAmount(c.tokenid===MINIMA?c.amount:c.tokenamount)&&toUnits(c.tokenid===MINIMA?c.amount:c.tokenamount)===toUnits(row.amount));
      if(c){row.status="confirmed";row.coinid=c.coinid;await persist(key,a);}
      return {status:row.status,confirmed:!!c};
    },w);
  }
  function contact(a,peer){const c=a.contacts[peer];if(!crypto.isValidPublicId(peer) || !addr(c?.address))throw Error("The Salon contact address is unavailable.");return c;}
  async function peerContact(w,token) {
    return withWrite(async(key,a)=>{init(a);const r=await recipient(a,token,true);if(!crypto.isValidPublicId(r.msgpk))throw Error("The Salon messaging key is unavailable.");
      const peer=r.msgpk.toLowerCase();a.contacts[peer]={peer,handle:r.handle,address:r.address,tokenid:token};await persist(key,a);return a.contacts[peer];},w);
  }
  async function height(){const b=await cmd("block"),n=Number(b?.block ?? b);if(!Number.isSafeInteger(n)||n<1)throw Error("The current block height is unavailable.");return n;}
  async function capture(w,a,peer,input){
    const c=contact(a,peer);
    if(typeof input?.body!=="string" || input.body.length>32768 || (!input.body.trim() && !input.media))throw Error("Enter a message.");
    if(input.media && (!D.remoteUrl(input.media)|| !/^image\/(jpeg|png|webp|gif)$/.test(input.mime||"")))throw Error("Invalid message attachment.");
    if(!addr(a.tipAddress || a.profile.tipaddr))throw Error("Publish this Salon’s receiving address first.");
    const identity=await keys(w,a),id=randomUUID(),ts=Math.floor(now()/1000);
    const payload={v:1,from:a.identity.handle,addr:a.tipAddress || a.profile.tipaddr,body:input.body,ts,id};
    if(input.media)Object.assign(payload,{media:input.media,mime:input.mime});
    if(input.replyTo){const old=a.messages.find(m=>m.id===input.replyTo && m.peer===peer);if(!old)throw Error("That message is unavailable.");payload.replybody=old.body.slice(0,8192);payload.replyfrom=old.out?a.identity.handle:c.handle;}
    const seal=await crypto.seal(identity,peer,Buffer.from(JSON.stringify(payload)));
    dmCommand(c.address,seal);
    return {id,ts,out:true,peer,address:c.address,body:input.body,media:payload.media||"",mime:payload.mime||"",replybody:payload.replybody||"",seal,status:"queued",attempt:0};
  }
  async function scanOutgoing(row){
    const raw=await cmd("coins address:"+row.address+" order:desc depth:200");
    if(!Array.isArray(raw))throw Error("The message receipt scan was unavailable.");
    return raw.find(c=>D.TOKEN(c.coinid) && eq(D.state(c,99),"0x"+row.seal) && (!c.address || eq(c.address,row.address)));
  }
  async function postMessage(w,a,row,retry){
    const b=await height();
    if(row.attempt){
      const found=await scanOutgoing(row);if(found){row.status="confirmed";row.coinid=found.coinid;await persist(w,a);return row.status;}
      if(!retry || b-row.attempt<3 || now()-row.attemptAt<180000)throw Error("Wait three blocks and three minutes before checking this message again.");
    }
    await same(w);row.attempt=b;row.attemptAt=now();row.status="posting";await persist(w,a);
    let reply;try{reply=await run(dmCommand(row.address,row.seal));}catch{}
    row.status=outcome(reply);await persist(w,a);return row.status;
  }
  async function dm(w,peer,input){return withWrite(async(key,a)=>{
    init(a);await authoritative(key,a);const c=contact(a,peer);
    if(a.messages.some(m=>m.out && m.peer===peer && m.body===input?.body && m.media===(input?.media||"") && ["queued","posting","unknown"].includes(m.status)))throw Error("This message is already in the outbox.");
    const row=await capture(key,a,peer,input);await confirmation(key,"Send this on-chain message?","@"+c.handle+"\n0.001 MINIMA\n"+c.address);
    if(c.tokenid){const r=await recipient(a,c.tokenid,true);if(r.address!==c.address||!eq(r.msgpk,peer))throw Error("The recipient profile changed. Reopen the conversation.");}
    a.messages.push(row);await persist(key,a);return postMessage(key,a,row,false);
  },w);}
  async function retryDm(w,id){return withWrite(async(key,a)=>{
    init(a);const row=a.messages.find(m=>m.id===id && m.out);
    if(!row || row.status==="confirmed")throw Error("No pending message to retry.");
    await confirmation(key,"Check and retry this message?","0.001 MINIMA\n"+row.address);return postMessage(key,a,row,true);
  },w);}
  function history(a,peer,limit=200) {
    init(a);const num=Math.max(1,Math.min(2000,Number.isInteger(limit)?limit:200));
    return {contacts:Object.values(a.contacts).map(c=>({...c,unread:unread(a,c.peer)})),unread:unread(a),tips:a.tips.slice(-200).reverse().map(({fingerprint,...row})=>row),
      rows:a.messages.filter(m=>!peer||m.peer===peer).slice(-num).map(({seal,attemptAt,...row})=>({...row,src:row.media?profiles.display(D.projectProfile({avatar:row.media})).avatarSrc:""})),
      hasEarlier:a.messages.filter(m=>!peer||m.peer===peer).length>num,notifications:a.notifications!==false};
  }
  async function readThread(w,peer){
    if(!crypto.isValidPublicId(peer))throw Error("Invalid Salon contact.");
    return withWrite(async(key,a)=>{
      if(!unread(a,peer))return unread(a);
      for(const m of a.messages)if(!m.out && m.read===false && m.peer===peer)m.read=true;
      await persist(key,a);const count=unread(a);inboxChanged(count);return count;
    },w);
  }
  async function inbox(w,peer,limit){await same(w);return history(store.load(w),peer,limit);}
  async function poll(w,a){
    init(a);const receive=a.tipAddress||a.profile.tipaddr;if(!addr(receive) || !a.identity)return;
    const coins=await cmd("coins address:"+receive+" order:desc depth:200");if(!Array.isArray(coins))throw Error("The inbox could not be read.");
    const seed=a.msgseed?await keys(w,a):null,seen=new Set(a.tipSeen), notices=[];let changed=!a.baselined,received=false;
    for(const coin of coins.slice(0,2000)){
      if(!D.TOKEN(coin.coinid)|| (coin.address && !eq(coin.address,receive)))continue;
      const wire=D.state(coin,99);
      if(seed && /^0x(?:[a-f0-9]{2}){48,32768}$/i.test(wire) && !a.messages.some(m=>m.coinid===coin.coinid)){
        const opened=await crypto.open(seed,wire);if(!opened?.valid)continue;
        let msg;try{msg=JSON.parse(Buffer.from(opened.plaintext).toString("utf8"));}catch{continue;}
        if(msg?.v!==1 || typeof msg.body!=="string" || msg.body.length>32768 || !addr(msg.addr) || !D.HANDLE.test(String(msg.from).replace(/^@/,"")))continue;
        const id=validId(msg.id)?msg.id:coin.coinid,peer=opened.fromPublicId.toLowerCase();
        if(a.messages.some(m=>m.peer===peer && m.id===id))continue;
        a.contacts[peer]={...a.contacts[peer],peer,handle:String(msg.from).replace(/^@/,""),address:msg.addr};
        a.messages.push({id,peer,coinid:coin.coinid,body:msg.body,out:false,read:false,ts:Number.isSafeInteger(msg.ts)?msg.ts:0,media:D.remoteUrl(msg.media),mime:D.text(msg.mime,128),replybody:D.text(msg.replybody,8192),status:"confirmed"});changed=true;received=true;
        if(a.baselined)notices.push(["New Salon message",a.contacts[peer].handle]);continue;
      }
      if(seen.has(coin.coinid))continue;
      const from=D.unhex(D.state(coin,1));if(!/^@[a-z0-9][a-z0-9-]{0,39}$/.test(from) || !currency(coin.tokenid))continue;
      const amount=coin.tokenid===MINIMA?coin.amount:coin.tokenamount;if(!ledgerAmount(amount)||toUnits(amount)<=0n)continue;
      seen.add(coin.coinid);a.tips.push({id:coin.coinid,incoming:true,from,amount,currency:coin.tokenid,note:D.unhex(D.state(coin,2)),status:"received",at:now()});changed=true;
      if(a.baselined)notices.push(["New Salon tip",amount+" "+label(coin.tokenid)+" · "+from]);
    }
    for(const row of a.messages.filter(x=>x.out && ["posting","unknown","submitted"].includes(x.status)).slice(0,8)){
      const receipt=await scanOutgoing(row);if(receipt){row.status="confirmed";row.coinid=receipt.coinid;changed=true;}
    }
    a.tipSeen=[...seen].slice(-500);a.baselined=true;
    if(changed){await persist(w,a);if(received)inboxChanged(unread(a));if(a.notifications!==false)for(const [title,body]of notices.slice(0,5))notify(title,body);}
  }
  async function scan(w){return withWrite(async(key,a)=>{await poll(key,a);return history(a);},w);}
  async function notifications(w,on){return withWrite(async(key,a)=>{a.notifications=on===true;await persist(key,a);return a.notifications;},w);}
  async function spareTokens(a){
    if(!D.TOKEN(a.identity?.tokenid))throw Error("No active Salon identity.");const all=D.identities(await cmd("balance"));
    if(!all.some(t=>eq(t.tokenid,a.identity.tokenid)))throw Error("The active identity is no longer in this wallet.");
    return [...new Set(all.filter(t=>!eq(t.tokenid,a.identity.tokenid)).map(t=>t.tokenid))];
  }
  async function burn(w){return withWrite(async(key,a)=>{
    init(a);let ids=await spareTokens(a);if(!ids.length)return {sent:0};
    await confirmation(key,"Permanently burn these spare identities?",ids.join("\n")+"\n"+GRAVE);
    const current=await spareTokens(a);if(JSON.stringify(current.sort())!==JSON.stringify(ids.sort()))throw Error("The spare identity list changed.");
    let sent=0;for(const id of ids){
      if(["unknown","posting","submitted"].includes(a.spares[id]))continue;
      a.spares[id]="posting";await persist(key,a);let reply;try{reply=await run("send amount:1 tokenid:"+id+" address:"+GRAVE);}catch{}
      a.spares[id]=outcome(reply);await persist(key,a);if(a.spares[id]!=="submitted")break;sent++;
    }return {sent};
  },w);}
  return {tipPreview,sendTip,checkTip,peerContact,dm,retryDm,inbox,readThread,scan,notifications,burn,poll};
}
module.exports={createMoney,unread,MXUSD,MINIMA,GRAVE,tipCommand,dmCommand,addr,units,decimal};
