"use strict";
const {test,after}=require("node:test"), assert=require("node:assert/strict");
const {Duplex}=require("node:stream"), {generateKeyPairSync}=require("node:crypto");
const {Server,utils}=require("ssh2");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path"),net=require("node:net");
const {createHosting}=require("../main/hosting"),{fingerprint}=require("../main/hosting/sftp");
const {request}=require("../main/netfetch");
const root=fs.mkdtempSync(path.join(os.tmpdir(),"pandamonium-sftp-"));
const realConnect=net.Socket.prototype.connect;
net.Socket.prototype.connect=()=>{throw Error("No external sockets in hosting fixtures");};
after(()=>{net.Socket.prototype.connect=realConnect;fs.rmSync(root,{recursive:true,force:true});});

function pair() {
  function socket() { return new Duplex({read(){},write(bytes,_enc,cb){setImmediate(()=>{if(!this.peer.destroyed)this.peer.push(Buffer.from(bytes));cb();});},
    final(cb){this.peer.push(null);cb();},destroy(err,cb){this.peer.push(null);cb(err);}}); }
  const a=socket(),b=socket();a.peer=b;b.peer=a;
  for (const s of [a,b]) Object.assign(s,{remoteAddress:"192.0.2.5",remotePort:2202,remoteFamily:"IPv4"});
  return [a,b];
}
function newKey() {
  return generateKeyPairSync("rsa",{modulusLength:2048,privateKeyEncoding:{type:"pkcs1",format:"pem"},
    publicKeyEncoding:{type:"spki",format:"pem"}}).privateKey;
}
const keys=[newKey(),newKey()];
const keyring={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>"keyring",encryptString:v=>Buffer.from("fixture "+v),decryptString:b=>b.toString().slice(8)};
const base={name:"Fixtures",type:"sftp",sftp:{host:"files.example.test",user:"artist",port:2202,remoteRoot:"/publish",urlPrefix:"https://cdn.example.test",auth:"password",password:"fixture-password"}};
const data={relPath:"art/set/1.png",bytes:Buffer.from("plate"),mime:"image/png"};
function serverFixture(name,extra={}) {
  let key=keys[0];const accepted=[],dials=[],paths=[],files=new Map(),dirs=new Set(["/","/publish"]),servers=[];
  const options={vetHost:async host=>host==="files.example.test"?{address:"192.0.2.5",family:4}:null,
    dial:(pin,port)=>{
      dials.push([pin,port]);
      const server=new Server({hostKeys:[key]},client=>{
        client.on("error",()=>{}).on("authentication",ctx=>{
          if(ctx.method==="none") {extra.beforeAuth?.();return ctx.reject(["password","publickey"]);}
          accepted.push(ctx.method);
          if(ctx.method==="password" && ctx.password==="fixture-password") ctx.accept();
          else if (ctx.method==="publickey" && extra.acceptKey) ctx.accept();
          else ctx.reject(["password","publickey"]);
        }).on("ready",()=>client.on("session",accept=>accept().on("sftp",start=>{
          const s=start();s.on("error",()=>{});
          if (extra.atomicRename) {
            // ssh2's fixture server advertises plain v3. Add the standard OpenSSH extension to its
            // VERSION packet so the actual client negotiates it across the encrypted duplex.
            const protocol=s._protocol, send=protocol.channelData;
            const wireString=value=>{const buf=Buffer.from(value),len=Buffer.alloc(4);len.writeUInt32BE(buf.length);return Buffer.concat([len,buf]);};
            protocol.channelData=function(id,data) {
              if (id===s.outgoing.id && data.length===9 && data[4]===2) {
                data=Buffer.concat([data,wireString("posix-rename@openssh.com"),wireString("1")]);
                data.writeUInt32BE(data.length-4);
              }
              return send.call(this,id,data);
            };
            s.on("EXTENDED",(id,name,body)=>{
              if (name!=="posix-rename@openssh.com") return s.status(id,8);
              const n=body.readUInt32BE(0),src=body.toString("utf8",4,4+n),dst=body.toString("utf8",8+n);
              if (!files.has(src)) return s.status(id,2);
              files.set(dst,files.get(src));files.delete(src);s.status(id,0);
            });
          }
          const handles=new Map();let num=0;
          s.on("STAT",(id,n)=>{paths.push(["stat",n]);if(dirs.has(n)||files.has(n))s.attrs(id,{mode:dirs.has(n)?0o40755:0o100644,size:files.get(n)?.length||0});else s.status(id,2);});
          s.on("MKDIR",(id,n)=>{dirs.add(n);s.status(id,0);});
          s.on("OPEN",(id,n,flags)=>{paths.push(["open",n,flags]);if(files.has(n)&&(flags&utils.sftp.OPEN_MODE.EXCL))return s.status(id,4);
            const h=Buffer.alloc(4);h.writeUInt32BE(++num);handles.set(num,n);files.set(n,Buffer.alloc(0));s.handle(id,h);});
          s.on("WRITE",(id,h,off,b)=>{const n=handles.get(h.readUInt32BE());if(!n)return s.status(id,4);
            const v=Buffer.alloc(Math.max(off+b.length,files.get(n).length));files.get(n).copy(v);b.copy(v,off);files.set(n,v);s.status(id,0);});
          s.on("CLOSE",(id,h)=>{handles.delete(h.readUInt32BE());s.status(id,0);});
          s.on("REMOVE",(id,n)=>s.status(id,files.delete(n)?0:2));
          s.on("RENAME",(id,src,dst)=>{if(files.has(dst)||!files.has(src))return s.status(id,4);files.set(dst,files.get(src));files.delete(src);s.status(id,0);});
        })));
      });server.on("error",()=>{});servers.push(server);
      const [clientSocket,serverSocket]=pair();server.injectSocket(serverSocket);return clientSocket;
    }};
  const confirms=[],svc=createHosting({file:path.join(root,name),safeStorage:keyring,platform:"linux",checkHost:async()=>{},
    request:async()=>({status:206,body:Buffer.from("x")}),sftpOptions:options,
    confirmHostKey:async args=>{confirms.push(args);return extra.confirm?extra.confirm(args):true;},
    readSalonOwner:extra.owner,guardFor:extra.guardFor});
  return {svc,accepted,dials,paths,files,confirms,changeKey:()=>{key=keys[1];}};
}

test("true SSH and SFTP over an in-process duplex pair: first contact stops before authentication, trusts the displayed fingerprint, creates directories and uploads once",async()=>{
  const f=serverFixture("tofu"); const saved=await f.svc.save("atelier",base);
  await f.svc.putFile("atelier",saved.id,data);
  assert.equal(f.confirms.length,1);assert.equal(f.confirms[0].fingerprint,fingerprint(utils.parseKey(keys[0]).getPublicSSH()));
  assert.equal(f.svc.list("salon")[0].sftp.hostKeyFp,f.confirms[0].fingerprint);assert.deepEqual(f.accepted,["password"]);
  assert.deepEqual(f.dials.map(([pin,port])=>[pin.address,port]),[["192.0.2.5",2202],["192.0.2.5",2202]]);
  assert.equal(f.files.get("/publish/art/set/1.png").toString(),"plate");
  assert.ok(f.paths.find(([kind,,flag])=>kind==="open" && (flag&utils.sftp.OPEN_MODE.EXCL)));
  await assert.rejects(f.svc.putFile("atelier",saved.id,data),/already exists/);
  assert.equal(f.confirms.length,1);assert.equal(fingerprint(Buffer.from("abc")),"SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0");
  f.changeKey();const n=f.accepted.length;
  await assert.rejects(f.svc.putFile("atelier",saved.id,data),/HOST KEY CHANGED/);assert.equal(f.confirms.length,1);assert.equal(f.accepted.length,n);
});
test("cancelling first contact saves no pin, sends no credentials and uploads nothing",async()=>{
  const f=serverFixture("cancel",{confirm:()=>false}),a=await f.svc.save("salon",base);
  await assert.rejects(f.svc.test("salon",a.id),/not trusted/);
  assert.equal(f.accepted.length,0);assert.equal(f.svc.list("salon")[0].sftp.hostKeyFp,undefined);assert.equal(f.files.size,0);
});
test("a changed profile invalidates pending consent; a submitted editor pin cannot grant trust",async()=>{
  let entered,release;
  const pending=new Promise(r=>entered=r),answer=new Promise(r=>release=r);
  const f=serverFixture("revision",{confirm:()=>{entered();return answer;}});
  const a=await f.svc.save("atelier",{...base,sftp:{...base.sftp,hostKeyFp:fingerprint(Buffer.from("forged"))}});
  assert.equal(a.sftp.hostKeyFp,undefined);const run=f.svc.test("atelier",a.id);await pending;
  await f.svc.save("atelier",{...a,name:"edited"});release(true);
  await assert.rejects(run,/destination changed/);assert.equal(f.accepted.length,0);assert.equal(f.files.size,0);
});
test("wrong password returns the phone's authentication guidance and does not echo the supplied password",async()=>{
  const f=serverFixture("auth"),a=await f.svc.save("atelier",{...base,sftp:{...base.sftp,password:"fixture-wrong"}});
  await assert.rejects(f.svc.putFile("atelier",a.id,data),e=>/rejected the password/.test(e.message)&&!e.message.includes("fixture-wrong"));
});
test("an unencrypted client key can authenticate after a confirmed host pin",async()=>{
  const f=serverFixture("key",{acceptKey:true}),a=await f.svc.save("atelier",{...base,sftp:{...base.sftp,auth:"key",password:"",privateKey:keys[1]}});
  assert.deepEqual(a.savedSecrets,["privateKey"]);await f.svc.putFile("atelier",a.id,data);
  assert.ok(f.accepted.includes("publickey"));assert.equal(f.files.get("/publish/art/set/1.png").toString(),"plate");
});
test("credential-bearing HTTP is refused before DNS or a socket",async()=>{
  await assert.rejects(request("PUT","http://public.example.test",{headers:{Authorization:"Basic fixture"},body:"x"}),/HTTPS/);
});
test("distribution runtime allowlist contains the full JS dependency graph and omits optional native crypto packages",()=>{
  const pkg=require("../package.json"),lock=require("../package-lock.json"),files=pkg.build.files;
  assert.equal(pkg.dependencies.ssh2,require("ssh2/package.json").version);
  for(const name of ["ssh2","asn1","bcrypt-pbkdf","safer-buffer","tweetnacl"]){
    assert.ok(files.some(f=>f.startsWith("node_modules/"+name+"/"))); assert.ok(require.resolve(name));
    assert.equal(lock.packages["node_modules/"+name].version,require(name+"/package.json").version);
  }
  for(const name of ["nan","cpu-features"]) assert.ok(files.includes("!node_modules/"+name+"/**"));
  assert.ok(files.includes("!node_modules/ssh2/lib/protocol/crypto/build/**"));
});


test("Salon stable documents publish twice with the OpenSSH extension; standard v3 preserves the first copy",async()=>{
  for(const atomicRename of [false,true]) {
    let owner;
    const f=serverFixture("stable-"+atomicRename,{owner:()=>owner,atomicRename}),saved=await f.svc.save("salon",base);
    await assert.rejects(f.svc.putSalonDocument(saved.id,"profile.json",Buffer.from("profile")),/stable Salon/);
    assert.equal(f.dials.length,0);
    owner={handle:"artist",hostId:saved.id,url:"https://cdn.example.test/artist/profile.json"};
    const publish=v=>f.svc.putSalonDocument(saved.id,"index.html",Buffer.from(v));
    assert.equal(await publish("first"),"https://cdn.example.test/artist/index.html");
    if (atomicRename) await publish("second");
    else await assert.rejects(publish("second"),/atomically/);
    assert.deepEqual([...f.files.keys()],["/publish/artist/index.html"]);
    assert.equal(f.files.get("/publish/artist/index.html").toString(),atomicRename?"second":"first");
  }
});

test("wallet hold during native SFTP trust leaves the fingerprint unpinned and sends no credentials",async()=>{
  let held=false;
  const f=serverFixture("held",{guardFor:()=>()=>{if(held)throw Error("wallet held");},confirm:()=>{held=true;return true;}});
  const p=await f.svc.save("atelier",base);
  await assert.rejects(f.svc.putFile("atelier",p.id,data),/wallet held/);
  held=false;assert.ok(!f.svc.list("atelier")[0].sftp.hostKeyFp);
  assert.deepEqual(f.accepted,[]);assert.equal(f.files.size,0);
});

test("freezing after SSH key exchange but before its credential request withholds authentication",async()=>{
  let held=false;
  const f=serverFixture("held-before-auth",{guardFor:()=>()=>{if(held)throw Error("wallet held");},beforeAuth:()=>{held=true;}});
  const profile=await f.svc.save("atelier",base);
  await assert.rejects(f.svc.putFile("atelier",profile.id,data),/wallet held/);
  assert.deepEqual(f.accepted,[]);assert.equal(f.files.size,0);
});
