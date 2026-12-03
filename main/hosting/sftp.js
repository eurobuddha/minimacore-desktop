"use strict";
const net = require("node:net");
const path = require("node:path").posix;
const {createHash, randomUUID} = require("node:crypto");
const {Client} = require("ssh2");
const {vetHost} = require("../netfetch");
const {encoded} = require("./policy");
const {publicUrl} = require("./pure");

function fingerprint(key) {
  return "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
}
class FirstContact extends Error {
  constructor(value) { super("Verify the SFTP server fingerprint."); this.fingerprint=value; }
}
function dial(address, port) {
  return net.connect({host:address.address, family:address.family, port});
}
async function openSftp(profile, options={}) {
  const cfg=profile.sftp, pin=await (options.vetHost || vetHost)(cfg.host);
  options.check?.();
  if (!pin) throw Error("The SFTP host is not publicly reachable.");
  const keyMode=cfg.auth==="key";
  if (keyMode && !cfg.privateKey) throw Error("Enter the unencrypted SFTP private key.");
  if (!keyMode && !cfg.password) throw Error("Enter the SFTP password.");

  const client=new Client(), socket=(options.dial || dial)(pin,cfg.port);
  let seen="", closed=false, broken=false;
  const close=()=>{ if (!closed) { closed=true; client.end(); socket.destroy(); } };
  // A host that accepts connections and then stalls must release this operation and its destination lock.
  socket.setTimeout?.(15000);
  client.on("timeout",()=>{broken=true;socket.destroy();});
  client.on("error",()=>{broken=true;});   // also installed after the handshake, until the socket closes
  // Use ssh2's normal none → configured method order, checking the wallet again at the authentication callback.
  const authMethods=["none",keyMode?"publickey":"password"];
  let sftp,guardError;
  function authorized() {
    try {options.check?.();return true;}
    catch(e) {guardError=e;return false;}
  }
  try {
    sftp=await new Promise((resolve,reject)=>{
      const fail=e=>{cleanup();reject(e);};
      const lost=()=>fail(Error("SSH connection closed"));
      const ready=()=>client.sftp((e,channel)=>{if(e) return fail(e); cleanup();resolve(channel);});
      function cleanup() { client.off("error",fail);client.off("close",lost);client.off("ready",ready); }
      client.once("error",fail).once("close",lost).once("ready",ready);
      client.connect({sock:socket,username:cfg.user,readyTimeout:15000,
        ...(keyMode?{privateKey:cfg.privateKey}:{password:cfg.password}),
        authHandler:()=>authorized() && (authMethods.shift() || false),
        hostVerifier:key=>{
          if (!authorized()) return false;
          seen=fingerprint(key);
          return Boolean(cfg.hostKeyFp) && seen===cfg.hostKeyFp;
        }});
    });
  } catch(e) {
    close();
    if (guardError) throw guardError;
    if (seen && !cfg.hostKeyFp) throw new FirstContact(seen);
    if (seen && seen!==cfg.hostKeyFp) throw Error("HOST KEY CHANGED for "+cfg.host+". Server fingerprint "+seen+". Verify the server before trusting a new destination.");
    if (e.level==="client-authentication") throw Error(keyMode ? "The SFTP server rejected the key. Check that it is unencrypted and authorized for this user." : "The SFTP server rejected the password. Check the username and password, or use an authorized private key.");
    throw Error("The SFTP connection could not be established.");
  }
  // Keep server text out of errors. SSH_FX_NO_SUCH_FILE alone establishes that a target is free.
  async function operation(name,...args) {
    options.check?.();
    if (broken || closed) throw Error("The SFTP connection was interrupted.");
    return new Promise((resolve,reject)=>{
      let done=false;
      const timer=setTimeout(()=>{broken=true;finish(Error());socket.destroy();},45000);
      function finish(err,value) {
        if (done) return;
        done=true;clearTimeout(timer);client.off("close",lost);sftp.off("close",lost);
        if (!err) {resolve(value);return;}
        const reason=Error("The SFTP server could not complete the operation.");
        reason.code=typeof err.code==="number"?err.code:null;reject(reason);
      }
      const lost=()=>finish(Error());
      client.once("close",lost);sftp.once("close",lost);
      try {sftp[name](...args,finish);} catch(e) {finish(e);}
    });
  }
  const remote=rel=>path.join(cfg.remoteRoot||"/",rel);
  async function stat(target) {
    try {return await operation("stat",target);}
    catch(e) {if(e.code===2)return null;throw e;}
  }
  async function mkdirs(dir) {
    if (dir==="/" || dir===".") return;
    const parts=dir.split("/").filter(Boolean);
    let parent=path.isAbsolute(dir)?"/":"";
    for(const part of parts) {
      parent=path.join(parent,part);
      const existing=await stat(parent);
      if (existing?.isDirectory()) continue;
      if (existing) throw Error("The SFTP path is not a directory.");
      try {await operation("mkdir",parent);}
      catch(e) {if (!(await stat(parent))?.isDirectory()) throw e;}
    }
  }
  function url(rel) {return publicUrl(profile,encoded(rel),false);}
  async function putFile(entry) {
    const target=remote(entry.relPath);
    await mkdirs(path.dirname(target));
    await operation("writeFile",target,entry.bytes,{flag:"wx",mode:0o644});
    return url(entry.relPath);
  }
  // The old public document stays in place until the new one has been uploaded in full.
  async function putDocument(entry) {
    const target=remote(entry.relPath), dir=path.dirname(target);
    await mkdirs(dir);
    const staged=path.join(dir,".salon-"+randomUUID()+".tmp");
    try {
      await operation("writeFile",staged,entry.bytes,{flag:"wx",mode:0o644});
      if (sftp.extensions?.["posix-rename@openssh.com"] || sftp._extensions?.["posix-rename@openssh.com"]) {
        await operation("ext_openssh_rename",staged,target);
      } else {
        // Standard v3 rename refuses to clobber an existing target.
        if (await stat(target)) throw Error("This SFTP server cannot atomically replace the existing Salon page.");
        await operation("rename",staged,target);
      }
    } finally { try {await operation("unlink",staged);} catch {} }
    return url(entry.relPath);
  }
  return {close,exists:async rel=>Boolean(await stat(remote(rel))),putFile,putDocument,contentAddressed:false};
}
module.exports={FirstContact,fingerprint,openSftp};
