"use strict";
const {checkedUrl}=require("./policy");
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
/** A hosting setup probe checks reachability. Salon publication checks the exact public document. */
async function verifyUrl(url,type,request,sleep=wait,expected) {
  checkedUrl(url);
  const attempts=type==="github"?3:1;
  for (let i=0;i<attempts;i++) {
    if(expected) {
      const document=await request("GET",url,{headers:{"Accept-Encoding":"identity","Cache-Control":"no-cache"},maxBytes:1_000_000,redirects:3});
      if(document.status===200 && document.body && expected.equals(document.body))return true;
      if((document.status===200 || document.status===404) && i+1<attempts){await sleep(5000);continue;}
      throw Error("The public URL is not serving the profile just uploaded. Check the public URL prefix and remote directory, then try again.");
    }
    const r=await request("GET",url,{headers:{Range:"bytes=0-1","Accept-Encoding":"identity"},maxBytes:2,sample:true});
    if ([301,302,303,307,308].includes(r.status) && r.location) return true;
    if ([200,206].includes(r.status) && r.body?.length) return true;
    if (r.status===404 && i+1<attempts) { await sleep(5000); continue; }
    throw Error("The public URL did not serve the file (HTTP "+r.status+").");
  }
}
module.exports={verifyUrl};
