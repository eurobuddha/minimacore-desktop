"use strict";
window.SalonMoney=(()=>{
  const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const MXUSD="0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90",MINIMA="0x00";
  const trText=(k)=>I18N.t(k);
  const b=(op,title,key="")=>'<button type="button" class="sl-btn" data-money="'+esc(op)+'" data-key="'+esc(key)+'">'+esc(trText(title))+'</button>';
  const drafts=new Map();
  function open(host,{api,account,onClose,screen,token}) {
    let active=true,seq=0,working=false,notice="",preview=null,currency=MXUSD,ledger={contacts:[],tips:[],rows:[]},peer=null,limit=200;
    let amount="",note="",draft="",attachment=null,replyTo="";
    let renderedPeer=null,reading=false;
    const draftKey=p=>JSON.stringify([account.wallet,account.identity?.tokenid,p]);
    function remember(){
      if(!peer || screen!=="thread")return;
      const key=draftKey(peer);
      if(draft || attachment || replyTo)drafts.set(key,{draft,attachment,replyTo});
      else drafts.delete(key);
    }
    function selectPeer(next){
      peer=next;limit=200;
      ({draft="",attachment=null,replyTo=""}=drafts.get(draftKey(next))||{});
      ledger={...ledger,rows:[],hasEarlier:false};
    }
    const tipDialog=screen==="tip"?document.createElement("dialog"):null;
    const opener=document.activeElement;
    if(tipDialog){
      tipDialog.className="sl-tip-dialog";
      tipDialog.setAttribute("aria-label",trText("Send a tip"));
      tipDialog.oncancel=e=>{e.preventDefault();if(!working)onClose();};
      host.append(tipDialog);tipDialog.showModal();
    }
    const surface=tipDialog||host;
    const fields=()=>{const f=surface.querySelector("form");if(!f)return;const d=new FormData(f);if(d.has("amount"))amount=d.get("amount");if(d.has("note"))note=d.get("note");if(d.has("body"))draft=d.get("body");};
    const field=(k,title,value,area=false,hint="")=>'<label>'+esc(trText(title))+(area?'<textarea name="'+k+'">'+esc(value)+'</textarea>':'<input name="'+k+'" placeholder="'+esc(trText(hint))+'" value="'+esc(value)+'">')+'</label>';
    function draw(){
      if(!active)return;
      const previous=screen==="thread" && renderedPeer===peer?surface.querySelector(".sl-content"):null;
      const oldTop=previous?.scrollTop||0;
      const oldRows=previous?.querySelectorAll("[data-message-id]");
      const oldLast=oldRows?.length?oldRows[oldRows.length-1].dataset.messageId:null;
      const first=oldRows?.length?Array.from(oldRows).find(row=>row.getBoundingClientRect().bottom>previous.getBoundingClientRect().top):null;
      const offset=first?first.getBoundingClientRect().top-previous.getBoundingClientRect().top:0;
      let body="";
      if(screen==="tip"){
        body=(!preview?(!notice?esc(trText("Loading…")):"")+b("back","Cancel"):'<section class="sl-paper-card sl-tip-form"><h2>'+esc(trText("Send a tip to"))+' @'+esc(preview.handle)+'</h2><form>'+
          b("currency",currency===MXUSD?"Currency: mxUSD":"Currency: MINIMA",currency===MXUSD?MINIMA:MXUSD)+
          field("amount","Amount",amount,false,"1")+(currency===MXUSD?'<div class="sl-presets">'+[1,5,20].map(n=>b("amount","$"+n,n)).join("")+'</div>':"")+
          '<p class="sl-note">'+esc(trText("Available balance"))+' · '+esc(preview.sendable)+' '+esc(preview.label)+'</p>'+
          field("note","Note (optional)",note,false,"nice work!")+'<div class="sl-dialog-actions">'+b("back","Cancel")+b("sendTip","Send")+'</div>' +'</form></section>');
      }else if(screen==="messages"){
        body=!account.identity?'<p class="sl-note">'+esc(trText("Claim your Salon first to send messages."))+'</p>':ledger.contacts.map(c=>'<button type="button" class="sl-paper-card sl-person" data-money="thread" data-key="'+esc(c.peer)+'">'+
          '<span class="sl-person-avatar sl-letter">'+esc(Array.from(c.handle||"·")[0].toUpperCase())+'</span><span class="sl-person-text"><strong>@'+esc(c.handle)+'</strong>'+
          '<span class="sl-note">'+esc(c.lastbody||"")+'</span></span>'+(c.unread?'<span class="sl-stamp">'+Number(c.unread)+'</span>':'')+'</button>').join("")+
          (ledger.contacts.length?"":'<section class="sl-paper-card"><p class="sl-note">'+esc(trText("No messages yet. Open someone in Discover and tap Message to start a private, end-to-end-encrypted chat — sent over the chain, no server, no one can read it but you two."))+'</p></section>');
      }else if(screen==="thread"){
        body=b("list","← Messages")+'<span class="sl-connection">'+esc(trText("⛓ Minima · on-chain"))+'</span>'+
          (!ledger.rows.length?'<p class="sl-note">'+esc(trText("No messages yet — say hi. Everything here is end-to-end encrypted and sent over the chain. Long-press a message to reply."))+'</p>':'')+
          (ledger.hasEarlier?b("more","Load earlier"):"")+ledger.rows.map(m=>'<article data-message-id="'+esc(m.id)+'" class="sl-post sl-bubble '+(m.out?'sl-out':'sl-in')+'">'+
          (m.replybody?'<blockquote>'+esc(m.replybody)+'</blockquote>':'')+'<p>'+esc(m.body)+'</p>'+(m.src?'<img class="sl-art" src="'+esc(m.src)+'" alt="">':/^(?:mx1|relay1):/i.test(m.media||"")?'<span class="sl-note">'+esc(trText("Open on a phone"))+'</span>':'')+
          '<small>'+esc(new Date(m.ts*1000).toLocaleString())+' · '+esc(trText(m.status))+'</small>'+b("quote","Reply",m.id)+(m.out&&["unknown","queued","rejected","posting","submitted"].includes(m.status)?b("retry","Check delivery",m.id):"")+'</article>').join("")+
          '<form class="sl-paper-card">'+(replyTo?'<p>'+esc(trText("Replying to"))+' '+esc(ledger.rows.find(m=>m.id===replyTo)?.body||"")+b("cancelQuote","✕")+'</p>':"")+field("body","Message",draft,true)+(attachment?'<p>'+esc(trText("Image attached"))+'</p>':"")+'<div class="sl-presets">'+'<button type="button" class="sl-btn" data-money="attach" aria-label="'+esc(trText("Attach image"))+'">📎</button>'+b("send","Send")+'</div></form>';
      }else if(screen==="settings"){
        const me=account.profile;let qr="";
        if(me.tipaddr && typeof qrcode==="function"){const q=qrcode(0,"M");q.addData(me.tipaddr);q.make();qr=q.createImgTag(3,0);}
        body='<h2>'+esc(trText("Salon settings"))+'</h2><section><h3>'+esc(trText("Identity"))+'</h3>'+qr+'<div class="sl-wrap">'+esc(me.tipaddr)+'</div>'+b("restoreHosted","Restore page from hosting")+b("burn","Burn spare identities")+'</section>'+
          '<section><h3>'+esc(trText("Backup and restore"))+'</h3>'+b("export","Back up account","account")+b("import","Restore account backup","account")+b("export","Back up messaging key","key")+b("import","Restore messaging key","key")+'</section>'+
          '<section><h3>'+esc(trText("Notifications"))+'</h3><label><input data-notify type="checkbox" '+(ledger.notifications?"checked":"")+'>'+esc(trText("Notify me about tips and messages"))+'</label></section>'+
          '<section><h3>'+esc(trText("Tips"))+'</h3>'+b("scan","Check incoming tips")+ledger.tips.map(r=>'<article>'+esc(r.amount)+' '+esc(r.currency===MXUSD?"MxUSD":"MINIMA")+' · '+esc(r.from||r.recipient)+' · '+esc(trText(r.status))+(!r.incoming?b("checkTip","Check receipt",r.id):"")+(r.note?'<p>'+esc(r.note)+'</p>':"")+'</article>').join("")+'</section>';
      }
      const title=screen==="thread"?"@"+(ledger.contacts.find(c=>c.peer===peer)?.handle||"chat"):screen==="tip"?"Send a tip":screen==="settings"?"Settings":"Messages";
      if(tipDialog)tipDialog.innerHTML='<div class="sl-layout sl-tip-content"><main class="sl-content">'+body+'<p class="sl-status" role="status">'+esc(notice)+'</p></main></div>';
      else host.innerHTML=SalonView.shell(title,screen==="settings"?"settings":screen==="tip"?"discover":"messages",body+'<p class="sl-status" role="status">'+esc(notice)+'</p>',{running:true,unread:ledger.unread??account.unread});
      renderedPeer=screen==="thread"?peer:null;
      if(renderedPeer){
        const scroll=surface.querySelector(".sl-content");
        const last=ledger.rows.at(-1)?.id;
        if(!previous || (last && last!==oldLast))scroll.scrollTop=scroll.scrollHeight;
        else if(first){
          const anchor=Array.from(scroll.querySelectorAll("[data-message-id]")).find(row=>row.dataset.messageId===first.dataset.messageId);
          scroll.scrollTop=anchor?anchor.getBoundingClientRect().top-scroll.getBoundingClientRect().top-offset:oldTop;
        }else scroll.scrollTop=oldTop;
      }
      if(working)surface.querySelectorAll("button,input,textarea").forEach(n=>n.disabled=true);
    }
    async function refresh(){
      const n=++seq,live=()=>active && n===seq;
      try{
        if(screen==="tip"){
          const result=await api.salon("tipPreview",account.wallet,token,currency);
          if(!live())return;
          preview=result;
        }else{
          if(screen==="message"){
            const contact=await api.salon("peerContact",account.wallet,token);
            if(!live())return;
            selectPeer(contact.peer);screen="thread";
          }
          if(screen==="thread" && !document.hidden && document.hasFocus() && !reading){
            reading=true;
            try{await api.salon("readThread",account.wallet,peer);}finally{reading=false;}
            if(!live())return;
          }
          if(account.identity){
            const result=await api.salon("inbox",account.wallet,screen==="thread"?peer:null,limit);
            if(!live())return;
            ledger=result;
          }
        }
      }catch(e){if(!live())return;notice=trText(typeof ipcError==="function"?ipcError(e):e.message);}if(live()){
        const focused=document.activeElement,typing=focused?.matches('input[name],textarea[name]') && surface.contains(focused);
        const pos=typing?[focused.name,focused.selectionStart,focused.selectionEnd]:null;
        if(typing)fields();
        draw();
        if(pos){const next=surface.querySelector('[name="'+pos[0]+'"]');if(next){next.focus({preventScroll:true});if(pos[1]!=null)next.setSelectionRange(pos[1],pos[2]);}}
      }
    }
    async function action(op,k){
      if(working)return;if(op==="back"){onClose();return;}
      fields();working=true;notice="";draw();
      try{
        if(op==="currency"){currency=k;preview=null;await refresh();}
        if(op==="amount")amount=k;
        if(op==="sendTip"){const r=await api.salon("sendTip",account.wallet,token,currency,amount,note);notice=trText(r.status);if(["submitted","confirmed","unknown"].includes(r.status)){amount="";note="";}}
        if(op==="list"){remember();screen="messages";peer=null;limit=200;await refresh();}
        if(op==="thread"){selectPeer(k);screen="thread";await refresh();}
        if(op==="more"){limit+=200;await refresh();}
        if(op==="checkTip"){const r=await api.salon("checkTip",account.wallet,k);notice=trText(r.confirmed?"Confirmed":"No matching receipt yet");await refresh();}
        if(op==="scan"){await api.salon("scan",account.wallet);await refresh();}
        if(op==="quote")replyTo=k;
        if(op==="cancelQuote")replyTo="";
        if(op==="attach"){
          const photo=await api.salon("uploadChatPhoto",account.wallet,account.identity.tokenid,peer);if(photo)attachment=photo;
        }
        if(op==="send"){const r=await api.salon("dm",account.wallet,peer,{body:draft,replyTo,media:attachment?.url,mime:attachment?"image/jpeg":""});draft="";replyTo="";attachment=null;remember();notice=trText(r);await refresh();}
        if(op==="retry"){notice=trText(await api.salon("retryDm",account.wallet,k));await refresh();}
        if(op==="burn"){const r=await api.salon("burn",account.wallet);notice=trText("Submitted")+" · "+r.sent;}
        if(op==="restoreHosted"){if(await api.salon("restoreHosted",account.wallet)){onClose();return;}}
        if(op==="export"||op==="import"){const ok=await api.salon(op==="export"?"exportBackup":"importBackup",account.wallet,k);if(ok)notice=trText(op==="export"?"Backup saved":"Backup restored");}
        if(op==="notify"){await api.salon("notifications",account.wallet,k);await refresh();}
      }catch(e){notice=trText(typeof ipcError==="function"?ipcError(e):e.message);}finally{working=false;remember();draw();}
    }
    host.onclick=e=>{const n=e.target.closest("[data-money]");if(n)action(n.dataset.money,n.dataset.key);};
    host.onchange=e=>{if(e.target.hasAttribute("data-notify"))action("notify",e.target.checked);};host.onsubmit=e=>e.preventDefault();
    host.oninput=e=>{if(e.target.name==="body"){draft=e.target.value;remember();}};
    const changed=()=>{if(active&&!reading&&!working && ["thread","messages"].includes(screen)){fields();refresh();}};
    const unsubscribe=api.onSalonInbox?.(changed);
    window.addEventListener("focus",changed);
    host.onkeydown=e=>{
      if(working || e.repeat || e.isComposing || e.key!=="Enter" || !(e.ctrlKey||e.metaKey) || !e.target.closest("form") || !["tip","thread"].includes(screen))return;
      e.preventDefault();action(screen==="tip"?"sendTip":"send");
    };
    draw();refresh();return {beforeNavigate:()=>!working,close(){fields();remember();active=false;if(tipDialog){tipDialog.close();tipDialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});}seq++;unsubscribe?.();window.removeEventListener("focus",changed);host.onclick=host.onchange=host.onsubmit=host.onkeydown=host.oninput=null;}};
  }
  return {open};
})();
