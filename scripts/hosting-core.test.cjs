"use strict";
const {test,after}=require("node:test"), assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), os=require("node:os");
const dns=require("node:dns").promises, http=require("node:http"), https=require("node:https"), net=require("node:net");
const {EventEmitter}=require("node:events"), {Readable}=require("node:stream");
const fetcher=require("../main/netfetch"), p=require("../main/hosting/pure"), {createHosting}=require("../main/hosting");
const {checkedUrl,relative}=require("../main/hosting/policy");
const parity=require("./fixtures/hosting/parity.json");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"pandamonium-hosting-"));
const realConnect=net.Socket.prototype.connect; net.Socket.prototype.connect=()=>{throw Error("Unexpected real socket");};
after(()=>{net.Socket.prototype.connect=realConnect;fs.rmSync(root,{recursive:true,force:true});});
const fakeKeyring={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>"keyring",encryptString:s=>Buffer.from("fixture:"+s),decryptString:b=>b.toString().slice(8)};
const response=(status,body="",location)=>({status,body:Buffer.from(body),location});
function fixture(name,request,extra={}) {
  const file=path.join(root,name);
  const svc=createHosting({file,safeStorage:fakeKeyring,platform:"linux",request,checkHost:async()=>{},sleep:async()=>{},...extra});
  return {svc,file};
}
const dav={name:"DAV",type:"webdav",webdav:{endpoint:"https://write.example.test/dav",urlPrefix:"https://read.example.test/files",user:"artist",password:"fixture-only-secret"}};
const github={name:"GitHub",type:"github",github:{owner:"artist",repo:"art",token:"fixture-github-token",branch:"main"}};
const plate=n=>({relPath:"art/set/"+n+".png",bytes:Buffer.from("image"+n),mime:"image/png"});

test("unchanged MiniDapp/Android fixtures for slugs, paths, URLs and kubo results",()=>{
  for(const x of parity.slug) assert.equal(p.slug(x.in),x.out);
  for(const x of parity.template) assert.equal(p.fillTemplate(x.tpl,x.tokens),x.out);
  for(const x of parity.publicUrl) assert.equal(p.publicUrl({type:x.type,[x.type]:x.cfg},x.path,x.isDir),x.out);
  for(const x of parity.kuboAdd) assert.equal(p.parseKuboAddResponse(x.ndjson,x.dirName),x.out);
  assert.deepEqual(JSON.parse(p.githubContentsBody(Buffer.from("abc"),"","")),{message:"atelier upload",content:"YWJj",branch:"main"});
});
test("one destination list, independent defaults, versioned edits, and keyring-only credentials",async()=>{
  const {svc,file}=fixture("profiles");
  const a=await svc.save("atelier",dav), b=await svc.save("salon",github);
  assert.deepEqual(a.savedSecrets,["password"]); assert.ok(!JSON.stringify(a).includes("fixture-only-secret"));
  assert.ok(!fs.readFileSync(file,"utf8").includes("fixture-only-secret")); assert.equal(fs.statSync(file).mode&0o777,0o600);
  svc.setDefault("salon",b.id);
  assert.equal(svc.list("atelier").find(r=>r.def).id,a.id);assert.equal(svc.list("salon").find(r=>r.def).id,b.id);
  const changed=await svc.save("atelier",{...a,name:"New name"}); assert.deepEqual(changed.savedSecrets,["password"]);
  await assert.rejects(svc.save("atelier",a),/changed/); assert.throws(()=>svc.remove("salon",a.id,a.revision),/changed/);
  const moved={...changed,webdav:{...changed.webdav,endpoint:"https://other.example.test"}};
  await assert.rejects(svc.save("atelier",moved),/credential again/);
  assert.equal(svc.remove("atelier",changed.id,changed.revision).length,1);
  assert.equal(svc.list("salon").length,1);
});
test("locked or basic_text keyring cannot save credentials, corrupted state is not replaced",async()=>{
  for(const [name,keys] of [["locked",{isEncryptionAvailable:()=>false}],["weak",{isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>"basic_text"}]]) {
    const {svc,file}=fixture(name,null,{safeStorage:keys});await assert.rejects(svc.save("atelier",dav),/could not be encrypted/); assert.ok(!fs.existsSync(file));
  }
  const {svc,file}=fixture("unreadable");
  fs.writeFileSync(file,"broken");await assert.rejects(svc.save("salon",github),/unreadable/);
  assert.equal(fs.readFileSync(file,"utf8"),"broken");
});
test("WebDAV preflights the entire batch, refuses non-404 errors, then creates and conditionally writes in order",async()=>{
  const calls=[]; let lastCode=200;
  const {svc}=fixture("dav",async (m,u,o)=>{calls.push([m,u,o]);return response(m==="HEAD"?(u.endsWith("2.png")?lastCode:404):m==="MKCOL"?405:201);});
  const a=await svc.save("atelier",dav);
  for (const code of [200,403]) { lastCode=code; calls.length=0; await assert.rejects(svc.putSequence("atelier",a.id,"art/set",[plate(1),plate(2)])); assert.deepEqual(calls.map(c=>c[0]),["HEAD","HEAD"]); }
  lastCode=404; calls.length=0; const base=await svc.putSequence("atelier",a.id,"art/set",[plate(1),plate(2)]);
  assert.equal(base,"https://read.example.test/files/art/set/");assert.deepEqual(calls.slice(0,2).map(c=>c[0]),["HEAD","HEAD"]);
  for(const [m,,o] of calls) {assert.equal(o.headers.Authorization,"Basic "+Buffer.from("artist:fixture-only-secret").toString("base64"));if(m==="PUT") assert.equal(o.headers["If-None-Match"],"*");}
});
test("GitHub contents never carries a file SHA for creation; a service conflict never retries or reveals credentials",async()=>{
  const calls=[],{svc}=fixture("git",async(m,u,o)=>{calls.push([m,u,o]);return response(m==="GET"?404:422,"private API error fixture-github-token");});
  const a=await svc.save("atelier",github);
  await assert.rejects(svc.putFile("atelier",a.id,plate(1)),e=>!e.message.includes("fixture-github-token")&&/exists/.test(e.message));
  assert.deepEqual(calls.map(r=>r[0]),["GET","PUT"]);const body=JSON.parse(calls[1][2].body);
  assert.equal(body.branch,"main");assert.equal(body.content,plate(1).bytes.toString("base64"));assert.equal(body.sha,undefined);
});
test("directory IPFS uploads use one multipart request and the directory CID; probes use unique paths and read without credentials",async()=>{
  for (const type of ["pinata","kubo"]) {
    const calls=[],{svc}=fixture(type,async(m,u,o)=>{calls.push([m,u,o]);return response(200,type==="pinata"?'{"IpfsHash":"bafyDir"}':'{"Name":"dir/1.png","Hash":"bafyFile"}\n{"Name":"dir","Hash":"bafyDir"}');});
    const a=await svc.save("atelier",{type,[type]:type==="pinata"?{jwt:"fake"}:{apiUrl:"https://upload.example.test",gateway:"https://gateway.example.test"}});
    assert.match(await svc.putSequence("atelier",a.id,"art/set",[plate(1),plate(2)]),/\/ipfs\/bafyDir\/$/);
    assert.equal(calls.length,1);assert.equal(calls[0][0],"POST");
    const wire=Buffer.concat(calls[0][2].body.map(b=>Buffer.from(b))).toString();
    assert.match(wire,/filename="dir\/1.png"/);assert.match(wire,/filename="dir\/2.png"/);
  }
  const calls=[],{svc}=fixture("probe",async(m,u,o)=>{calls.push([m,u,o]);return response(m==="HEAD"?404:m==="GET"?206:201,"x");});
  const d=await svc.save("atelier",dav);
  const a=await svc.test("salon",d.id),b=await svc.test("atelier",d.id);
  assert.ok(a.uploaded&&a.verified);assert.notEqual(a.url,b.url);assert.match(a.url,/_test\/probe-[a-f0-9-]+\.txt$/);
  for(const [,u,o] of calls.filter(r=>r[0]==="GET")) {assert.match(u,/read\.example/);assert.equal(o.headers.Authorization,undefined);assert.equal(o.headers.Range,"bytes=0-1");}
});
test("cross-scheme destinations and relative traversal are refused before use",()=>{
  for(const s of ["file:///x","ftp://example.test/file","https://u:pass@example.test"]) assert.throws(()=>checkedUrl(s));
  for(const s of ["../a","x/../a","/file","a%2fb","x\\y","x\r\na","f?x=1"]) assert.throws(()=>relative(s));
});
test("transport checks every DNS answer and pins the selected address; each public GET redirect is vetted, uploads and verification do not follow",async()=>{
  const lookup=dns.lookup, h=http.request, s=https.request, calls=[], dnsSeen=[];
  let reply,addresses;
  try {
    dns.lookup=async name=>{dnsSeen.push(name);return addresses[name] || [{address:"93.184.216.34",family:4}];};
    http.request=https.request=(u,o,cb)=>{
      const req=new EventEmitter();req.setTimeout=()=>{};req.destroy=()=>{};req.end=()=>{calls.push([u.hostname,o]);const [status,location,data]=reply(u);
        const res=Readable.from([Buffer.from(data||"")]);res.headers={location};res.statusCode=status;queueMicrotask(()=>cb(res));};return req;
    };
    addresses={"mixed.example.test":[{address:"93.184.216.34",family:4},{address:"10.0.0.5",family:4}]};
    for(const url of ["http://127.0.0.1","http://[::ffff:7f00:1]","http://10.0.0.5","http://169.254.169.254","https://mixed.example.test"])
      await assert.rejects(fetcher.request("HEAD",url),/not publicly reachable/);
    assert.equal(calls.length,0);
    reply=()=>[302,"http://127.0.0.1/",""];
    assert.equal((await fetcher.request("PUT","https://public.example.test/x",{headers:{Authorization:"Bearer fixture"},body:Buffer.from("x")})).status,302);
    const {verifyUrl}=require("../main/hosting/verify");assert.equal(await verifyUrl("https://public.example.test/x",null,fetcher.request),true);
    await assert.rejects(fetcher.request("GET","https://public.example.test/x",{redirects:3}),/not publicly reachable/);
    assert.ok(calls.every(([host])=>host==="public.example.test"));assert.equal(calls.length,3);
    const pin=await new Promise((resolve,reject)=>calls[0][1].lookup("public.example.test",{},(e,addr)=>e?reject(e):resolve(addr)));
    assert.equal(pin,"93.184.216.34");
    reply=u=>u.hostname==="public.example.test"?[302,"https://other.example.test/x"]:[200,null,"hello"];
    assert.equal((await fetcher.request("GET","https://public.example.test/x",{redirects:3})).body.toString(),"hello"); assert.ok(dnsSeen.includes("other.example.test"));
    await assert.rejects(fetcher.request("GET","https://other.example.test/x",{maxBytes:2}),/too large/);
  } finally {dns.lookup=lookup;http.request=h;https.request=s;}
});

test("both preload bridges reach only their fixed operations in a running Pandamonium main window",()=>{
  const vm=require("node:vm"), fs=require("node:fs"), calls=[], methods=new Map();
  const main=fs.readFileSync(path.join(__dirname,"../main/main.js"),"utf8");
  const section=main.slice(main.indexOf('for (const appId of ["atelier", "salon"])'),main.indexOf("// Classic Web Wallet."));
  const frame={},win={webContents:{mainFrame:frame}},flavor={id:"pandamonium"};
  const event={sender:win.webContents,senderFrame:frame}; let running=true,locked=false;const node={walletCheck:{held:false}};
  const operations=["list","save","remove","setDefault","test","putFile","putSequence"];
  const hosting=Object.fromEntries(operations.map(op=>[op,(...args)=>calls.push([op,...args])]));
  vm.runInNewContext(section,{win,flavor,hosting,node,freeze:{isFrozen:()=>locked},ipcMain:{handle:(id,f)=>methods.set(id,f)},requireRunning(){ if(!running) throw Error("offline"); }});
  const preload=fs.readFileSync(path.join(__dirname,"../main/preload.js"),"utf8");
  const factory=vm.runInNewContext(preload.slice(preload.indexOf("function hostingBridge"),preload.indexOf('contextBridge.exposeInMainWorld("mcd"'))+";hostingBridge",
    {ipcRenderer:{invoke:(key,...args)=>methods.get(key)(event,...args)}});
  for(const app of ["atelier","salon"]) {
    const bridge=factory(app);assert.deepEqual(Object.keys(bridge).sort(),(app==="atelier"?operations.concat("backupWallet"):operations.concat("nostrIdentity")).sort());
    bridge.list(); assert.deepEqual(calls.at(-1),["list",app]);
  }
  const list=methods.get("mcd:atelier:hosting:list");
  assert.throws(()=>list({...event,senderFrame:{}}),/requires/); flavor.id="core"; assert.throws(()=>list(event),/requires/);
  flavor.id="pandamonium";locked=true;assert.throws(()=>list(event),/paused/);
  locked=false;node.walletCheck.held=true;assert.throws(()=>list(event),/paused/);
  node.walletCheck.held=false;running=false;assert.throws(()=>list(event),/offline/);
});

test("GitHub propagation verification retries only the read, and reports a partial upload without reposting",async()=>{
  const {verifyUrl}=require("../main/hosting/verify"); let reads=0; const delays=[];
  assert.equal(await verifyUrl("https://pages.example.test/art","github",async()=>++reads<3?response(404):response(206,"x"),async ms=>delays.push(ms)),true);
  assert.deepEqual(delays,[5000,5000]);
  let writes=0;const {svc}=fixture("partial",async method=>response(method==="HEAD"?404:method==="MKCOL"?405:++writes===1?201:500));
  const profile=await svc.save("atelier",dav);
  await assert.rejects(svc.putSequence("atelier",profile.id,"art/set",[plate(1),plate(2)]),/Confirmed uploads: 1 of 2/);
  assert.equal(writes,2);
});

test("only the owning Salon identity can replace its two stable documents through WebDAV or GitHub",async()=>{
  const bytes=Buffer.from('{"v":1}'), next=Buffer.from('{"v":2}');
  for (const profile of [dav,github]) {
    const isGit=profile.type==="github", calls=[];
    let owner, exists=false, conflict=false, badMeta=false;
    const sha="3".repeat(40);
    const f=fixture("owner-"+profile.type,async (m,u,o)=>{
      calls.push([m,u,o]);
      if (m==="GET" || m==="HEAD") {
        if (!exists) return response(404);
        return {...response(200,JSON.stringify({type:"file",path:badMeta?"elsewhere":"artist/profile.json",sha})),etag:'"v1"'};
      }
      if (m==="MKCOL") return response(405);
      assert.equal(m,"PUT");if (!conflict) exists=true;return response(conflict?412:201);
    },{readSalonOwner:()=>owner});
    const saved=await f.svc.save("salon",profile);
    const url=p.publicUrl(saved,"artist/profile.json",false);
    for(const invalid of [undefined,{handle:"artist",hostId:"elsewhere",url},{handle:"artist",hostId:saved.id,url:"https://wrong.example.test"},{handle:"../artist",hostId:saved.id,url}]) {
      owner=invalid;await assert.rejects(f.svc.putSalonDocument(saved.id,"profile.json",bytes));
    }
    assert.equal(calls.length,0);
    owner={handle:"artist",hostId:saved.id,url};
    await assert.rejects(f.svc.putSalonDocument(saved.id,"art/1.png",bytes));assert.equal(calls.length,0);
    assert.equal(await f.svc.putSalonDocument(saved.id,"profile.json",bytes),url);
    assert.equal(await f.svc.putSalonDocument(saved.id,"profile.json",next),url);
    const puts=calls.filter(v=>v[0]==="PUT");
    assert.equal(puts.length,2);
    if (isGit) {
      assert.equal(JSON.parse(puts[0][2].body).sha,undefined);
      assert.equal(JSON.parse(puts[1][2].body).sha,sha);
      assert.equal(JSON.parse(puts[1][2].body).content,next.toString("base64"));
      badMeta=true;await assert.rejects(f.svc.putSalonDocument(saved.id,"profile.json",next),/identified/);badMeta=false;
      assert.equal(calls.filter(v=>v[0]==="PUT").length,2);
    } else {
      assert.equal(puts[0][2].headers["If-None-Match"],"*");
      assert.equal(puts[1][2].headers["If-Match"],'"v1"');assert.deepEqual(puts[1][2].body,next);
    }
    conflict=true;await assert.rejects(f.svc.putSalonDocument(saved.id,"profile.json",next),/changed/);
    assert.equal(calls.filter(v=>v[0]==="PUT").length,3);
    await assert.rejects(f.svc.putFile("salon",saved.id,{...plate(1),relPath:"artist/profile.json"}),/already exists/);
    assert.equal(calls.filter(v=>v[0]==="PUT").length,3);
  }
});

test("a wallet hold between WebDAV preflight and upload stops the write; frozen profile controls never mutate",async()=>{
  let blocked=false;
  const calls=[];
  const {svc}=fixture("held",async method=>{
    calls.push(method);blocked=true;return response(404);
  },{guardFor:app=>()=>{if (blocked && app==="atelier")throw Error("Atelier is frozen");}});
  const p=await svc.save("atelier",dav);
  await assert.rejects(svc.putFile("atelier",p.id,plate(1)),/frozen/);
  assert.deepEqual(calls,["HEAD"]);
  await assert.rejects(svc.save("atelier",{...p,name:"changed"}),/frozen/);
  assert.throws(()=>svc.remove("atelier",p.id,p.revision),/frozen/);
  assert.throws(()=>svc.setDefault("atelier",p.id),/frozen/);
  assert.equal(svc.list("salon")[0].name,p.name);
});

test("hosting IPC's guard survives wallet replacement, respects sibling freezes and stops during the wallet hold",()=>{
  const vm=require("node:vm");
  const main=fs.readFileSync(path.join(__dirname,"../main/main.js"),"utf8");
  const source=main.slice(main.indexOf("  guardFor(appId) {"),main.indexOf("  async nodeCmd(command) {",main.indexOf("  guardFor(appId) {")));
  const context={requireRunning(){},hostingWalletGeneration:1,node:{},freeze:{isFrozen:app=>app==="salon"}};
  const guard=vm.runInNewContext("({"+source+"}).guardFor",context),check=guard("atelier");
  check();assert.throws(guard("salon"),/stopped/);
  context.node.walletCheck={held:true};assert.throws(check,/wallet changed/);
  context.node.walletCheck=null;context.node.replacingWallet=true;assert.throws(check,/wallet changed/);
  context.node.replacingWallet=false;context.hostingWalletGeneration++;assert.throws(check,/wallet changed/);guard("atelier")();
});

test("saving a keyring-backed destination syncs the file before rename and its directory afterwards",{skip:process.platform==="win32"},async t=>{
  const steps=[],sync=fs.fsyncSync,rename=fs.renameSync;
  t.mock.method(fs,"fsyncSync",fd=>{steps.push(fs.fstatSync(fd).isDirectory()?"directory":"file");return sync(fd);});
  t.mock.method(fs,"renameSync",(...args)=>{steps.push("rename");return rename(...args);});
  await fixture("durable").svc.save("atelier",dav);
  assert.deepEqual(steps,["file","rename","directory"]);
});
