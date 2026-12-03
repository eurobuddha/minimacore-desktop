"use strict";
// The same hosting profile editor is mounted by Studio and Salon. Credentials are write-only here.
const AtelierHosts=(()=>{
  const fields={webdav:["endpoint","urlPrefix","user","password"],sftp:["host","port","user","auth","password","privateKey","remoteRoot","urlPrefix"],
    kubo:["apiUrl","gateway","user","password"],pinata:["jwt","gateway"],github:["owner","repo","branch","token","serve","pagesPrefix"],
    arweave:["endpoint","gateway","jwk"],blossom:["endpoint"],keets:[]};
  const labels={endpoint:"Upload endpoint",urlPrefix:"Public URL prefix",user:"Username",password:"Password",host:"Host",port:"Port",auth:"Authentication",
    privateKey:"Private key",remoteRoot:"Remote directory",apiUrl:"API URL",gateway:"Gateway",owner:"Repository owner",repo:"Repository",branch:"Branch",
    token:"Access token",jwt:"Pinata JWT",serve:"Serving mode",pagesPrefix:"Pages URL prefix",jwk:"Arweave wallet JWK"};
  const names={webdav:"WebDAV",sftp:"SFTP",kubo:"IPFS (kubo)",github:"GitHub",pinata:"Pinata",arweave:"Arweave",blossom:"Blossom",keets:"Keets"};
  function node(tag,text){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;}

  function open(host,options) {
    const api=options.app==="salon"?window.mcd.slnHosts:window.mcd.atlHosts;
    const view=node("section");view.className="atelier-studio atelier-hosts";host.replaceChildren(view);
    const msg=node("output");msg.setAttribute("aria-live","polite");
    let disposed=false,seq=0,working=false;
    const btn=(key,fn)=>{const b=node("button",I18N.t(key));b.type="button";b.onclick=async()=>{
      if(working)return;working=true;b.disabled=true;
      try{await fn();}catch(e){msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(e):e.message);}finally{working=false;b.disabled=false;}
    };return b;};
    function labeled(parent,key,control) {const l=node("label",I18N.t(key));l.append(control);parent.append(l);}
    function layout(title) {
      view.replaceChildren();const h=node("header");h.append(node("h2",I18N.t(title)),btn("Back",options.onClose));view.append(h,msg);msg.textContent="";
    }
    async function list() {
      const ticket=++seq,rows=await api.list();if(disposed || ticket!==seq)return;
      layout("Hosting destinations");view.append(btn("Add destination",()=>edit(null)));
      for(const row of rows) {
        const card=node("article");card.className="atelier-host-card";card.append(node("strong",row.name||names[row.type]),node("span",names[row.type]));
        if(row.def)card.append(node("b",I18N.t("Default")));
        else card.append(btn("Make default",async()=>{await api.setDefault(row.id);await list();}));
        card.append(btn("Test",async()=>{const r=await api.test(row.id);msg.textContent=r.ready?I18N.t("Keets is ready"):r.verified?I18N.t("Uploaded and verified"):r.receipt?I18N.t("Turbo receipt received"):I18N.t("Uploaded. Public URL verification is pending.");}),
          btn("Edit",()=>edit(row)),btn("Delete",async()=>{if(window.confirm(I18N.t("Delete this hosting destination?"))){await api.remove(row.id,row.revision);await list();}}));
        view.append(card);
      }
    }
    function edit(row) {
      ++seq;layout(row?"Edit destination":"Add destination");
      const name=node("input");name.value=row?.name||"";labeled(view,"Name",name);
      const type=node("select");for(const k of Object.keys(fields).filter(k=>options.app==="salon"?k!=="arweave":!["blossom","keets"].includes(k))){const o=node("option",names[k]);o.value=k;type.append(o);}
      type.value=row?.type||"webdav";type.disabled=!!row;labeled(view,"Provider",type);
      const form=node("div");form.className="atelier-host-fields";view.append(form);
      const secrets=["jwk","jwt","privateKey","token","password"];
      function draw() {
        const kind=type.value,cfg=row?.[kind]||{},inputs={},clear={};form.replaceChildren();
        for(const f of fields[kind]){
          let input;
          if(f==="auth"||f==="serve"){input=node("select");for(const v of (f==="auth"?["password","key"]:["raw","pages"])){const opt=node("option",v);opt.value=v;input.append(opt);}input.value=cfg[f]||input.options[0].value;}
          else {input=node(f==="privateKey"||f==="jwk"?"textarea":"input");if(secrets.includes(f)){input.autocomplete="off";if(input.tagName==="INPUT")input.type="password";if(row?.savedSecrets?.includes(f))input.placeholder=I18N.t("Saved credential");}else input.value=cfg[f]||"";}
          inputs[f]=input;labeled(form,labels[f],input);
          if(row?.savedSecrets?.includes(f)){const cb=node("input");cb.type="checkbox";clear[f]=cb;labeled(form,"Remove saved credential",cb);}
        }
        if(kind==="sftp"){
          const toggle=()=>{inputs.password.parentElement.hidden=inputs.auth.value==="key";inputs.privateKey.parentElement.hidden=inputs.auth.value!=="key";};
          inputs.auth.onchange=toggle;toggle();
        }
        if(kind==="blossom" && api.nostrIdentity){
          const info=node("div");form.append(info);
          api.nostrIdentity().then(identity=>{if(!info.isConnected)return;for(const value of [identity.hex,identity.npub]){const copy=node("button",value);copy.type="button";copy.dataset.copy=value;info.append(copy);}}).catch(()=>{});
        }
        const gen=node("input");gen.type="checkbox";
        if(kind==="arweave"){
          if(cfg.address){const address=node("button",cfg.address);address.dataset.copy=cfg.address;form.append(address,btn("Back up wallet",async()=>{if((await api.backupWallet(row.id)).saved)msg.textContent=I18N.t("Wallet backup saved");}));}
          else labeled(form,"Generate wallet",gen);
        }
        if(cfg.hostKeyFp)form.append(node("code",cfg.hostKeyFp));
        const fileTpl=node("input"),dirTpl=node("input");fileTpl.value=row?.pathTemplate||"atelier/{collection}/{name}-{ts}{ext}";dirTpl.value=row?.dirTemplate||"atelier/{collection}-{ts}";
        if(options.app==="atelier"){labeled(form,"File path template",fileTpl);labeled(form,"Directory template",dirTpl);}
        const pin=node("input");pin.type="checkbox";pin.checked=cfg.pin!==false;if(kind==="kubo")labeled(form,"Pin uploaded content",pin);
        async function save(test) {
          const data={};for(const [f,input] of Object.entries(inputs)){if(secrets.includes(f) && !input.value && !clear[f]?.checked)continue;data[f]=clear[f]?.checked?"":input.value;}
          if(kind==="arweave"&&gen.checked)data.generateWallet=true;if(kind==="kubo")data.pin=pin.checked;
          const saved=await api.save({id:row?.id,revision:row?.revision,name:name.value,type:kind,[kind]:data,pathTemplate:fileTpl.value,dirTemplate:dirTpl.value});await list();
          if(test){const checked=await api.test(saved.id);msg.textContent=checked.ready?I18N.t("Keets is ready"):checked.verified?I18N.t("Uploaded and verified"):checked.receipt?I18N.t("Turbo receipt received"):I18N.t("Uploaded. Public URL verification is pending.");}
        }
        form.append(btn("Save",()=>save(false)),btn("Save and test",()=>save(true)),btn("Cancel",list));
      }
      type.onchange=draw;draw();
    }
    list().catch(e=>{msg.textContent=I18N.t(typeof ipcRaw==="function"?ipcRaw(e):e.message);view.append(msg);});return {close(){disposed=true;seq++;view.remove();}};
  }
  return {open};
})();
window.AtelierHosts=AtelierHosts;
