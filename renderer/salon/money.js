"use strict";
window.SalonMoney=(()=>{
  const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const MXUSD="0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90",MINIMA="0x00";
  const trText=(k)=>I18N.t(k);
  const b=(op,title,key="")=>'<button type="button" class="sl-btn" data-money="'+esc(op)+'" data-key="'+esc(key)+'">'+esc(trText(title))+'</button>';
  function open(host,{api,account,onClose,screen,token}) {
    let active=true,seq=0,working=false,notice="",preview=null,currency=MXUSD,ledger={contacts:[],tips:[],rows:[]},peer=null,limit=200;
    let amount="1",note="",draft="",attachment=null,replyTo="";
    const fields=()=>{const f=host.querySelector("form");if(!f)return;const d=new FormData(f);if(d.has("amount"))amount=d.get("amount");if(d.has("note"))note=d.get("note");if(d.has("body"))draft=d.get("body");};
    const field=(k,title,value,area=false)=>'<label>'+esc(trText(title))+(area?'<textarea name="'+k+'">'+esc(value)+'</textarea>':'<input name="'+k+'" value="'+esc(value)+'">')+'</label>';
    function draw(){
      if(!active)return;let body="";
      if(screen==="tip"){
        body='<h2>'+esc(trText("Send a tip"))+'</h2>'+(!preview?esc(trText("Loading…")):'<p>@'+esc(preview.handle)+'</p><p class="sl-wrap">'+esc(preview.address)+'</p><div class="sl-actions">'+b("currency","MxUSD",MXUSD)+b("currency","MINIMA",MINIMA)+'</div><p>'+esc(trText("Available balance"))+' · '+esc(preview.sendable)+' '+esc(preview.label)+'</p><form>'+field("amount","Amount",amount)+(currency===MXUSD?[1,5,20].map(n=>b("amount","$"+n,n)).join(""):"")+field("note","Note",note,true)+b("sendTip","Review tip")+'</form>');
      }else if(screen==="messages"){
        body='<h2>'+esc(trText("Messages"))+'</h2>'+b("scan","Check inbox")+ledger.contacts.map(c=>'<div class="sl-row">'+b("thread","@"+c.handle+(c.unread?" ("+c.unread+")":""),c.peer)+'</div>').join("")+(ledger.contacts.length?"":'<p>'+esc(trText("Open a Salon profile to start a conversation."))+'</p>');
      }else if(screen==="thread"){
        const c=ledger.contacts.find(x=>x.peer===peer);
        body='<h2>@'+esc(c?.handle)+'</h2><p>'+esc(trText("Encrypted on-chain messages"))+'</p>'+b("list","Conversations")+
          (ledger.hasEarlier?b("more","Load earlier"):"")+ledger.rows.map(m=>'<article class="sl-post"><small>'+esc(m.out?trText("You"):"@"+(c?.handle||""))+' · '+esc(new Date(m.ts*1000).toLocaleString())+'</small>'+
            (m.replybody?'<blockquote>'+esc(m.replybody)+'</blockquote>':"")+'<p>'+esc(m.body)+'</p>'+(m.src?'<img class="sl-art" src="'+esc(m.src)+'" alt="">':"")+
            '<small>'+esc(trText(m.status))+'</small>'+b("quote","Reply",m.id)+(m.out&&["unknown","queued","rejected","posting","submitted"].includes(m.status)?b("retry","Check delivery",m.id):"")+'</article>').join("")+
          '<form>'+(replyTo?'<p>'+esc(trText("Replying to"))+' '+esc(ledger.rows.find(m=>m.id===replyTo)?.body||"")+'</p>':"")+field("body","Message",draft,true)+(attachment?'<p>'+esc(trText("Image attached"))+'</p>':"")+b("attach","Attach image")+b("send","Send message")+'</form>';
      }else if(screen==="settings"){
        const me=account.profile;let qr="";
        if(me.tipaddr && typeof qrcode==="function"){const q=qrcode(0,"M");q.addData(me.tipaddr);q.make();qr=q.createImgTag(3,0);}
        body='<h2>'+esc(trText("Salon settings"))+'</h2><section><h3>'+esc(trText("Identity"))+'</h3>'+qr+'<div class="sl-wrap">'+esc(me.tipaddr)+'</div>'+b("restoreHosted","Restore page from hosting")+b("burn","Burn spare identities")+'</section>'+
          '<section><h3>'+esc(trText("Backup and restore"))+'</h3>'+b("export","Back up account","account")+b("import","Restore account backup","account")+b("export","Back up messaging key","key")+b("import","Restore messaging key","key")+'</section>'+
          '<section><h3>'+esc(trText("Notifications"))+'</h3><label><input data-notify type="checkbox" '+(ledger.notifications?"checked":"")+'>'+esc(trText("Notify me about tips and messages"))+'</label></section>'+
          '<section><h3>'+esc(trText("Tips"))+'</h3>'+b("scan","Check incoming tips")+ledger.tips.map(r=>'<article>'+esc(r.amount)+' '+esc(r.currency===MXUSD?"MxUSD":"MINIMA")+' · '+esc(r.from||r.recipient)+' · '+esc(trText(r.status))+(!r.incoming?b("checkTip","Check receipt",r.id):"")+(r.note?'<p>'+esc(r.note)+'</p>':"")+'</article>').join("")+'</section>';
      }
      host.innerHTML='<div class="sl-layout"><nav class="sl-nav"><h1>'+esc(trText("The Salon"))+'</h1>'+b("back","Back")+'</nav><main class="sl-content">'+body+'<p class="sl-status" role="status">'+esc(notice)+'</p></main></div>';
      if(working)host.querySelectorAll("button,input,textarea").forEach(n=>n.disabled=true);
    }
    async function refresh(){
      const n=++seq;
      try{if(screen==="tip")preview=await api.salon("tipPreview",account.wallet,token,currency);
        else if(screen==="message"){const c=await api.salon("peerContact",account.wallet,token);peer=c.peer;screen="thread";}
        if(screen==="thread" && !document.hidden && document.hasFocus())await api.salon("readThread",account.wallet,peer);
        if(screen!=="tip")ledger=await api.salon("inbox",account.wallet,screen==="thread"?peer:null,limit);
      }catch(e){notice=trText(typeof ipcError==="function"?ipcError(e):e.message);}if(active&&n===seq)draw();
    }
    async function action(op,k){
      if(op==="back"){onClose();return;}if(working)return;
      fields();working=true;notice="";draw();
      try{
        if(op==="currency"){currency=k;await refresh();}
        if(op==="amount")amount=k;
        if(op==="sendTip"){const r=await api.salon("sendTip",account.wallet,token,currency,amount,note);notice=trText(r.status);}
        if(op==="list"){screen="messages";peer=null;limit=200;await refresh();}
        if(op==="thread"){screen="thread";peer=k;limit=200;draft="";attachment=null;replyTo="";await refresh();}
        if(op==="more"){limit+=200;await refresh();}
        if(op==="checkTip"){const r=await api.salon("checkTip",account.wallet,k);notice=trText(r.confirmed?"Confirmed":"No matching receipt yet");await refresh();}
        if(op==="scan"){await api.salon("scan",account.wallet);await refresh();}
        if(op==="quote")replyTo=k;
        if(op==="attach"){
          const me=await api.salon("status");const m=await api.salon("upload",me.wallet,me.revision,"image",me.hostId);if(m)attachment=m;
        }
        if(op==="send"){const r=await api.salon("dm",account.wallet,peer,{body:draft,replyTo,media:attachment?.url,mime:attachment?"image/jpeg":""});draft="";replyTo="";attachment=null;notice=trText(r);await refresh();}
        if(op==="retry"){notice=trText(await api.salon("retryDm",account.wallet,k));await refresh();}
        if(op==="burn"){const r=await api.salon("burn",account.wallet);notice=trText("Submitted")+" · "+r.sent;}
        if(op==="restoreHosted"){if(await api.salon("restoreHosted",account.wallet)){onClose();return;}}
        if(op==="export"||op==="import"){const ok=await api.salon(op==="export"?"exportBackup":"importBackup",account.wallet,k);if(ok)notice=trText(op==="export"?"Backup saved":"Backup restored");}
        if(op==="notify"){await api.salon("notifications",account.wallet,k);await refresh();}
      }catch(e){notice=trText(typeof ipcError==="function"?ipcError(e):e.message);}finally{working=false;draw();}
    }
    host.onclick=e=>{const n=e.target.closest("[data-money]");if(n)action(n.dataset.money,n.dataset.key);};
    host.onchange=e=>{if(e.target.hasAttribute("data-notify"))action("notify",e.target.checked);};host.onsubmit=e=>e.preventDefault();
    const changed=()=>{if(active&&!working && ["thread","messages"].includes(screen)){fields();refresh();}};
    const unsubscribe=api.onSalonInbox?.(changed);
    window.addEventListener("focus",changed);
    host.onkeydown=e=>{
      if(working || e.repeat || e.isComposing || e.key!=="Enter" || !(e.ctrlKey||e.metaKey) || !e.target.closest("form") || !["tip","thread"].includes(screen))return;
      e.preventDefault();action(screen==="tip"?"sendTip":"send");
    };
    draw();refresh();return {close(){active=false;seq++;unsubscribe?.();window.removeEventListener("focus",changed);host.onclick=host.onchange=host.onsubmit=host.onkeydown=null;}};
  }
  return {open};
})();
