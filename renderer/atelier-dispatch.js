"use strict";
/* Integrated Atelier's reviewed single-address/list dispatch, with full recipient addresses.
 * The caller owns navigation. Closing this view leaves the durable main-process job intact. */
window.AtelierDispatch = (() => {
  function open(host,{wallet,token,name="",items=[],onClose,api=window.mcd}) {
    const editions=items.filter(i=>!i.pending && Number.isSafeInteger(Number(i.edition ?? i.idx)) && Number(i.edition ?? i.idx)>0)
      .map(i=>({coinid:i.coinid,idx:Number(i.edition ?? i.idx)})).sort((a,b)=>a.idx-b.idx);
    let job,review=null,closed=false,busy=false,sequence=0, timer;
    const el=(tag,label)=>{const node=document.createElement(tag);if(label!==undefined)node.textContent=label;return node;};
    const msg=(key,...values)=>window.AtelierDispatchMessages.get(window.I18N?.lang() || "en",key,values);

    function errorText(error) {
      const raw=typeof ipcRaw==="function" ? ipcRaw(error) : String(error?.message || error);
      const keys={
        "The airdrop record could not be verified.":"delivery_invalid",
        "Could not verify the node reply.":"error_read",
        "The editions changed. Review the mapping again.":"airdrop_preview_first",
        "Review the editions and recipients again.":"airdrop_preview_first",
        "An edition already has a pending transfer.":"error_held",
        "This collection already has an airdrop.":"airdrop_existing"
      };
      if (Object.hasOwn(keys,raw)) return msg(keys[raw]);
      return typeof MainSaid!=="undefined" ? MainSaid.say(raw) : raw;
    }
    const panel=el("section");panel.className="atelier-dispatch";

    function button(text,fn) {const b=el("button",text);b.type="button";b.onclick=fn;return b;}
    function close() {closed=true;sequence++;clearInterval(timer);panel.remove();}
    const page=window.AtelierGallery.frame(host,{title:msg("airdrop_title"),back:()=>{close();onClose?.();}});
    const body=el("div"),notice=el("p");notice.className="at-note";notice.setAttribute("role","status");
    panel.append(body,notice);page.append(panel);
    function lines(values,container) {
      const list=el("ol");list.className="atelier-dispatch-lots";
      for (const row of values) {
        const line=el("li");line.append(el("b",msg("gallery_lot",String(row.idx).padStart(3,"0"))),el("code",row.to));
        if (row.status) line.append(el("span",msg("status_"+row.status)),
          row.error ? el("small",msg("error_"+row.error)) : document.createTextNode(""));
        list.append(line);
      }
      container.replaceChildren(list);
    }
    async function perform(fn) {
      if (busy||closed) return;
      busy=true;sequence++;notice.textContent="";
      const controls=[...body.querySelectorAll("button,input,textarea")].map(node=>[node,node.disabled]);
      for (const [node] of controls)node.disabled=true;
      try { const updated=await fn();if(closed)return;job=updated;review=null;render(); }
      catch (error) {if(!closed){for(const [node,disabled] of controls)node.disabled=disabled;notice.textContent=errorText(error);}}
      finally {busy=false;}
    }
    function render() {
      panel.append(notice);notice.textContent="";body.replaceChildren();
      const lot=el("p",msg("airdrop_dispatch",editions.length));lot.className="at-lot";
      const title=el("h2",name);title.className="at-display";
      body.append(lot,title);
      if (job?.invalid) {body.append(el("p",msg("delivery_invalid")));return;}
      if (job) {
        body.append(el("p",msg("gallery_delivered",job.entries.filter(e=>e.status==="DONE").length,job.entries.length)));
        const rows=el("div");body.append(rows);lines(job.entries,rows);
        const action=key=>perform(()=>api.nftAirdropAction(wallet,token,job.id,key));
        if(job.entries.some(e=>e.status==="UNKNOWN" || e.status==="DONE"))body.append(button(msg("delivery_check"),()=>action("check")));
        if(job.entries.some(e=>e.status==="PENDING"))body.append(button(msg("gallery_abandon"),()=>action("abandon")));
        if(job.entries.every(e=>["DONE","FAIL"].includes(e.status)))body.append(button(msg("gallery_clear_record"),()=>action("clear")));
        return;
      }
      if (!editions.length) {body.append(el("p",msg("airdrop_nothing")));return;}
      const whole=el("section");whole.className="at-card at-send-card";
      const wholeLabel=el("h3",msg("airdrop_whole"));wholeLabel.className="at-lot";
      const help=el("p",msg("airdrop_whole_help",editions.length));help.className="at-note";
      const field=el("input");field.placeholder="Mx… or 0x…";field.setAttribute("aria-label",msg("airdrop_whole"));
      const all=button(msg("airdrop_send_all",editions.length),()=>show(true));all.className="at-action at-primary";
      whole.append(wholeLabel,help,field,all);
      const list=el("header");list.className="at-section-head";const listLabel=el("h2",msg("airdrop_list"));listLabel.className="at-kicker";list.append(listLabel);
      const instructions=el("p",msg("airdrop_list_help",String(editions[0].idx).padStart(3,"0")));instructions.className="at-note";
      const multi=el("textarea");multi.rows=4;multi.placeholder="Mx…\nMx…\n0x…";multi.setAttribute("aria-label",msg("airdrop_list"));
      const preview=el("div"),previewButton=button(msg("airdrop_preview"),()=>show(false));
      previewButton.className="at-action";const submit=button(msg("airdrop_begin"),()=>{if(review)void perform(()=>api.nftAirdropStart(wallet,token,review));});
      submit.className="at-action at-primary";notice.textContent=msg("airdrop_paste");
      submit.disabled=true;
      const reset=()=>{review=null;submit.disabled=true;preview.replaceChildren();notice.textContent=msg("airdrop_preview_first");};
      field.oninput=multi.oninput=reset;
      function show(all) {
        const raw=all ? Array(editions.length).fill(field.value.trim()) : multi.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        const valid=raw.filter(s=>/^0x[0-9a-f]{1,64}$/i.test(s)||/^Mx[0-9A-Za-z]{38,78}$/.test(s));
        if(!valid.length){reset();notice.textContent=msg("airdrop_invalid_address");return;}
        review=editions.slice(0,valid.length).map((e,i)=>({...e,to:valid[i]}));lines(review,preview);submit.disabled=false;
        const summary=[msg("airdrop_ready",review.length)];
        if(raw.length>valid.length)summary.push(msg("airdrop_invalid_lines",raw.length-valid.length));
        if(valid.length>editions.length)summary.push(msg("airdrop_extra_recipients",valid.length-editions.length));
        if(editions.length>valid.length)summary.push(msg("airdrop_remaining",editions.length-valid.length));
        notice.textContent=summary.join(" · ");if(all)submit.focus();
      }
      body.append(whole,list,instructions,multi,notice,preview,previewButton,submit);
    }
    async function refresh() {
      if(closed||busy)return;
      const request=++sequence;
      try {
        const current=await api.nftAirdropStatus(wallet,token);
        if(closed||busy||request!==sequence) return;
        if(JSON.stringify(current)!==JSON.stringify(job)){job=current;render();}
      } catch(error) {if(!closed&&request===sequence)notice.textContent=errorText(error);}
    }
    void refresh();timer=setInterval(refresh,10000);return {close,refresh};
  }
  return {open};
})();
