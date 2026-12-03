"use strict";
const {randomUUID}=require("node:crypto");
const {relative,encoded,checkedUrl}=require("./policy");
const {publicUrl,parseKuboAddResponse,githubContentsBody}=require("./pure");
const LIMIT=60*1024*1024;

function fileEntry(input) {
  const relPath=relative(input?.relPath);
  if (!(input.bytes instanceof Uint8Array) || !input.bytes.byteLength || input.bytes.byteLength>LIMIT) throw Error("Invalid hosting file size.");
  const mime=input.mime || "application/octet-stream";
  if (typeof mime!=="string" || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mime) || mime.length>127)
    throw Error("Invalid hosting media type.");
  return {relPath,bytes:Buffer.from(input.bytes.buffer,input.bytes.byteOffset,input.bytes.byteLength),mime};
}
function multipart(entries) {
  const boundary="----atelier"+randomUUID(), body=[];
  for(const e of entries) {
    body.push("--"+boundary+"\r\nContent-Disposition: form-data; name=\"file\"; filename=\""+e.relPath+"\"\r\nContent-Type: "+e.mime+"\r\n\r\n",e.bytes,"\r\n");
  }
  body.push("--"+boundary+"--\r\n");
  return {body,headers:{"Content-Type":"multipart/form-data; boundary="+boundary}};
}
function backend(profile,request) {
  const type=profile.type,c=profile[type],basic=c.user ? "Basic "+Buffer.from(c.user+":"+(c.password||""),"utf8").toString("base64") : "";
  function url(path,directory=false) {
    const out=publicUrl(profile,encoded(path),directory);
    checkedUrl(out); return out;
  }
  const contents=path=>"https://api.github.com/repos/"+c.owner+"/"+c.repo+"/contents/"+encoded(path);
  function auth(token) { return token ? {Authorization:token} : {}; }
  const githubHeaders=()=>({...auth(c.token && "Bearer "+c.token),Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"});
  function ok(r,label) {
    if (!r || r.status<200 || r.status>=300) throw Error(label+" failed (HTTP "+(r?.status || 0)+").");
  }
  async function exists(path) {
    const github=type==="github";
    const address=github ? contents(path)+"?ref="+encodeURIComponent(c.branch||"main") : c.endpoint+"/"+encoded(path);
    const r=await request(github?"GET":"HEAD",address,{headers:github?githubHeaders():auth(basic),statusOnly:true});
    if (r.status===404) return false;
    ok(r,"Hosting existence check");
    return true;
  }
  async function putFile(e) {
    let res;
    if(type==="github") {
      if (!c.token) throw Error("Enter a GitHub token.");
      res=await request("PUT",contents(e.relPath),{statusOnly:true,headers:{...githubHeaders(),"Content-Type":"application/json"},
        body:githubContentsBody(e.bytes,"atelier: "+e.relPath,c.branch)});
    } else {
      const parts=e.relPath.split("/");
      for (let n=1;n<parts.length;n++) {
        const r=await request("MKCOL",c.endpoint+"/"+encoded(parts.slice(0,n).join("/"))+"/",{headers:auth(basic),statusOnly:true});
        if (r.status!==405) ok(r,"Creating hosting directory");
      }
      res=await request("PUT",c.endpoint+"/"+encoded(e.relPath),{statusOnly:true,headers:{...auth(basic),"Content-Type":e.mime,"If-None-Match":"*"},body:e.bytes});
    }
    if ([409,412,422].includes(res.status)) throw Error("Remote file already exists or changed. It was not overwritten.");
    ok(res,"Hosting upload"); return url(e.relPath);
  }
  async function putContent(entries,directory) {
    const parts=entries.map(e=>({...e,relPath:(directory?"dir/":"")+e.relPath.split("/").at(-1)}));
    const upload=multipart(parts), pinata=type==="pinata";
    if (pinata && !c.jwt) throw Error("Enter a Pinata JWT.");
    Object.assign(upload.headers,pinata ? auth("Bearer "+c.jwt) : auth(basic)); upload.maxBytes=1024*1024;
    const endpoint=pinata ? "https://api.pinata.cloud/pinning/pinFileToIPFS" : c.apiUrl+"/api/v0/add?pin="+(c.pin!==false)+"&cid-version=1&progress=false";
    const response=await request("POST",endpoint,upload); ok(response,"IPFS upload");
    const body=response.body.toString("utf8"); let cid="";
    if (pinata) { try { cid=JSON.parse(body).IpfsHash; } catch {} }
    else cid=parseKuboAddResponse(body,directory?"dir":"");
    if (typeof cid!=="string" || !/^[A-Za-z0-9]{1,180}$/.test(cid)) throw Error("The IPFS service did not return a valid CID.");
    return url(cid,directory);
  }
  // Salon stable pages have their own update path. Ordinary files and plates always stay create-only.
  async function putDocument(entry) {
    const target=entry.relPath;
    let res;
    if (type==="github") {
      const address=contents(target), headers=githubHeaders();
      const current=await request("GET",address+"?ref="+encodeURIComponent(c.branch||"main"),{
        headers:{...headers,Accept:"application/vnd.github.object+json"},maxBytes:2*1024*1024
      });
      const body=JSON.parse(githubContentsBody(entry.bytes,"salon: "+target,c.branch));
      if (current.status!==404) {
        ok(current,"Checking existing Salon page");
        let info;try {info=JSON.parse(current.body.toString("utf8"));} catch {}
        if (!info || info.type!=="file" || info.path!==target || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(info.sha))
          throw Error("The existing GitHub Salon page could not be identified.");
        body.sha=info.sha;
      }
      res=await request("PUT",address,{statusOnly:true,headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify(body)});
    } else {
      const address=c.endpoint+"/"+encoded(target), headers={...auth(basic),"Content-Type":entry.mime};
      const current=await request("HEAD",address,{headers:auth(basic)});
      if (current.status===404) return putFile(entry);
      ok(current,"Checking existing Salon page");
      if (typeof current.etag==="string" && /^"[^"\r\n]*"$/.test(current.etag)) headers["If-Match"]=current.etag;
      res=await request("PUT",address,{statusOnly:true,headers,body:entry.bytes});
    }
    if ([409,412,422].includes(res.status)) throw Error("The Salon page changed. Read it again before publishing.");
    ok(res,"Publishing Salon page");return url(target);
  }
  return {exists,putFile,putContent,putDocument,contentAddressed:type==="kubo" || type==="pinata"};
}
module.exports={backend,fileEntry,LIMIT};
