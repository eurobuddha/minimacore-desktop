"use strict";
const {checkedUrl}=require("./policy");
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/** Probe the public URL without credentials. A redirect counts as serving; never follow it for a probe. */
async function verifyUrl(url,type,request,sleep=wait) {
  checkedUrl(url);
  const attempts=type==="github"?3:1;
  for (let i=0;i<attempts;i++) {
    const r=await request("GET",url,{headers:{Range:"bytes=0-1","Accept-Encoding":"identity"},maxBytes:2,sample:true});
    if ([301,302,303,307,308].includes(r.status) && r.location) return true;
    if ([200,206].includes(r.status) && r.body?.length) return true;
    if (r.status===404 && i+1<attempts) { await sleep(5000); continue; }
    throw Error("The public URL did not serve the file (HTTP "+r.status+").");
  }
}
module.exports={verifyUrl};
