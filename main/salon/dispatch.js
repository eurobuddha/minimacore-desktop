"use strict";
const {read}=require("../cmdverb"),{pinSend}=require("../sendpin"),{TOKEN}=require("./domain");
function createDispatch({call,guard,readWallet,pin=pinSend}) {
  const raw=c=>{guard();return call(c);};
  return async function dispatch(command,wallet,beforeSubmit) {
    const verb=read(command).verb;
    if(!["sign","send","tokencreate"].includes(verb))return raw(command);
    if(!TOKEN(wallet))throw Error("The Salon operation is not bound to a wallet.");
    const assertWallet=async()=>{guard();if(String(await readWallet()).toLowerCase()!==wallet.toLowerCase())throw Error("The node wallet changed. Review this Salon action again.");guard();};
    await assertWallet();
    if(verb==="send"){
      const p=await pin(raw,command,{minCoinage:3,tokens:true});
      if(p.failed || p.blocked && !p.pinned)throw Error("The node could not select an available coin.");
      command=p.command;
    }
    await assertWallet();
    if(beforeSubmit){await beforeSubmit(command);await assertWallet();}
    return raw(command);
  };
}
module.exports={createDispatch};
