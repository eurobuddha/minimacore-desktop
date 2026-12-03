"use strict";
const { vetHost } = require("../netfetch");
const TYPES = Object.freeze(["webdav","kubo","pinata","github","sftp","arweave","keets","blossom"]);
const SECRET = Object.freeze({webdav:["password"], kubo:["password"], pinata:["jwt"], github:["token"], sftp:["password","privateKey"], arweave:["jwk"], blossom:[], keets:[]});
const FIELDS = Object.freeze({
  arweave:["endpoint","gateway","address"], blossom:["endpoint"], keets:[],
  sftp:["host","user","auth","remoteRoot","urlPrefix"],
  webdav:["endpoint","urlPrefix","user"], kubo:["apiUrl","gateway","user","pin"],
  pinata:["gateway"], github:["owner","repo","branch","serve","pagesPrefix"]
});
function appName(value) {
  if (value !== "atelier" && value !== "salon") throw Error("Unknown hosting app.");
  return value;
}
function supported(app,type) {
  appName(app);
  return type==="arweave" ? app==="atelier" : type==="keets" || type==="blossom" ? app==="salon" : TYPES.includes(type);
}
function checkedUrl(value) {
  let u;
  try { u=new URL(value); } catch { throw Error("Enter an HTTP or HTTPS address."); }
  if (!["http:","https:"].includes(u.protocol) || u.username || u.password || u.hash || String(value).length>4096)
    throw Error("Use an HTTP or HTTPS address without embedded credentials or a fragment.");
  return u;
}
async function publicHost(value) {
  const u=checkedUrl(value);
  if (!await vetHost(u.hostname)) throw Error("This host is not publicly reachable.");
  return u;
}
// Only unencoded relative paths are accepted. Encode one filename component at a time at the HTTP boundary.
function relative(value) {
  if (typeof value!=="string" || !value || value.length>2048 || /[\\%?#"\u0000-\u001f\u007f]/.test(value) ||
      value.split("/").some(part=>!part || part==="." || part===".." || Buffer.byteLength(part)>255))
    throw Error("Invalid relative hosting path.");
  return value;
}
function encoded(path) { return relative(path).split("/").map(encodeURIComponent).join("/"); }
function text(value,max) {
  if (value == null) return "";
  if (typeof value!=="string" || value.length>max || /[\u0000-\u001f\u007f]/.test(value)) throw Error("Invalid hosting field.");
  return value;
}
function clean(profile) {
  if (profile?.type==="relay") throw Error("Encrypted relay hosting is retired. Choose an available hosting destination.");
  if (!profile || !TYPES.includes(profile.type)) throw Error("Unsupported hosting destination.");
  const type=profile.type, raw=profile[type] || {}, config={};
  for (const k of FIELDS[type]) {
    if (k==="pin") { config[k]=raw[k]!==false; continue; }
    const value=text(raw[k],2048);
    if (value) config[k]=value;
  }
  if (type==="arweave") {
    config.endpoint ||= "https://upload.ardrive.io";config.gateway ||= "https://arweave.net";
    if (config.address && !/^[a-zA-Z0-9_-]{43}$/.test(config.address)) throw Error("Invalid Arweave address.");
  }
  if (type==="blossom") config.endpoint ||= "https://blossom.primal.net";
  for (const k of ["endpoint","urlPrefix","apiUrl","gateway","pagesPrefix"]) {
    if (!config[k]) continue;
    const url=checkedUrl(config[k]);
    if (["arweave","blossom"].includes(type) && k==="endpoint" && url.protocol!=="https:") throw Error("This upload destination requires HTTPS.");
    if (url.search) throw Error("Hosting addresses cannot include query parameters.");
    config[k]=url.href.replace(/\/$/,"");
  }
  if (type==="webdav" && (!config.endpoint || !config.urlPrefix) || type==="kubo" && (!config.apiUrl || !config.gateway))
    throw Error("Enter the upload address and public address.");
  if (type==="sftp") {
    const host=config.host || "";
    if (!host || !/^[a-z0-9.:[\]-]+$/i.test(host) || !config.user || !config.urlPrefix)
      throw Error("Enter the SFTP host, username and public address.");
    config.host=host.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    config.port=Number(raw.port || 22);
    config.auth=config.auth || "password";
    if (!Number.isInteger(config.port) || config.port<1 || config.port>65535 || !["password","key"].includes(config.auth))
      throw Error("Invalid SFTP port or authentication mode.");
    const root=config.remoteRoot || "/";
    if (root!=="/" && root!==".") relative(root.replace(/^\//,"").replace(/\/$/,""));
    config.remoteRoot=root;
  }
  if (type==="github") {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(config.owner || "") || !/^[A-Za-z0-9_.-]{1,100}$/.test(config.repo || "") || [".",".."].includes(config.repo))
      throw Error("Enter a GitHub owner and repository.");
    config.branch=config.branch || "main"; relative(config.branch);
    config.serve=config.serve || "raw";
    if (!["raw","pages"].includes(config.serve) || config.serve==="pages" && !config.pagesPrefix) throw Error("Enter the public GitHub Pages address.");
  }
  return {v:1,name:text(profile.name,160),type,pathTemplate:text(profile.pathTemplate || "atelier/{collection}/{name}-{ts}{ext}",2048),
    dirTemplate:text(profile.dirTemplate || "atelier/{collection}-{ts}",2048),[type]:config};
}
function credentialSite(p) {
  const c=p[p.type];
  switch(p.type) {
    case "sftp": return JSON.stringify([p.type,c.host,c.port,c.user,c.auth]);
    case "webdav": return JSON.stringify([p.type,c.endpoint,c.user]);
    case "kubo": return JSON.stringify([p.type,c.apiUrl,c.user]);
    case "github": return JSON.stringify([p.type,c.owner,c.repo]);
    default: return p.type;
  }
}
module.exports={TYPES,SECRET,supported,appName,checkedUrl,publicHost,relative,encoded,clean,credentialSite};
