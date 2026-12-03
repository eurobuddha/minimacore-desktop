"use strict";
// Inspect the installed resources of each native installer without opening its application or wallet.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {createRequire} = require("node:module");
const {pathToFileURL} = require("node:url");
const asar = require("@electron/asar");
const {jarProblem} = require("./build-flavor.cjs");
const source = path.join(__dirname,"..");
const pkg = require("../package.json");
const art = require("./atelier-art.manifest.json");
const lock = require("../package-lock.json");
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");

async function verify(resources) {
  const archive=path.join(resources,"app.asar");
  // Git returns slash-separated paths on Windows as well. ASAR walks its header using the host separator.
  const read=name=>asar.extractFile(archive,path.normalize(name));
  const data=name=>JSON.parse(read(name));
  const installed=data("package.json");
  assert.equal(installed.productName,pkg.flavors.pandamonium.productName);
  assert.equal(installed.version,pkg.version);
  assert.equal(installed.flavor,"pandamonium");
  assert.equal(jarProblem(resources,pkg.flavors.pandamonium.jars),"");
  for (const [jar,hash] of Object.entries({
    "classic-webwallet.jar":"910c0a0348deceb0b6945b314a896eabea728f7902bda56101b1c96c5ff5a721",
    "nftwallet.jar":"9b491f7794a6c70d6441b11be9f7a5419f9d0e4e0c76b4a2093a4be76536e0b2"
  })) assert.equal(sha(fs.readFileSync(path.join(resources,jar))),hash,jar);

  // Includes the complete main process, bridges, views, four locales and any later Salon feature files.
  const tracked=execFileSync("git",["ls-files","-z","--","main","renderer"],{cwd:source,encoding:"utf8"}).split("\0").filter(Boolean);
  assert.ok(tracked.includes("main/main.js") && tracked.includes("renderer/index.html"),"runtime source inventory");
  // The private candidate precedes S11; the final suite must contain the payments, messaging and backup components.
  if (!pkg.version.includes("-")) for (const file of ["main/salon/money.js","main/salon/backup.js","renderer/salon/money.js"])
    assert.ok(tracked.includes(file),"Final Salon release is missing "+file);
  for (const file of tracked.filter(f=>f!=="main/casino.js" && !f.startsWith("main/casino/"))) {
    assert.equal(sha(read(file)),sha(fs.readFileSync(path.join(source,file))),file);
  }
  for (const [name,hash] of Object.entries(art.files))
    assert.equal(sha(read("renderer/atelier/"+name)),hash,name);
  const page=data("main/salon/page-manifest.json");
  assert.equal(sha(read("main/salon/"+page.asset)),page.sha256,"Salon public page");
  for (const name of ["ssh2","asn1","bcrypt-pbkdf","safer-buffer","tweetnacl","sql.js","libsodium-wrappers","libsodium"]) {
    const module="node_modules/"+name;
    assert.equal(data(module+"/package.json").version,lock.packages[module].version,name);
  }
  const files=asar.listPackage(archive).map(f=>f.replaceAll("\\","/"));
  assert.ok(!files.some(f=>/^\/node_modules\/(?:cpu-features|nan)(?:\/|$)|^\/node_modules\/ssh2\/lib\/protocol\/crypto\/build\//.test(f)),"Only the packaged JS SSH implementation is required");
  const codecs=process.platform==="darwin"
    ? path.join(resources,"../Frameworks/Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib")
    : path.join(resources,"..",process.platform==="win32"?"ffmpeg.dll":"libffmpeg.so");
  assert.ok(fs.statSync(codecs).size>0,"Electron media codecs");
  await WebAssembly.compile(read("node_modules/sql.js/dist/sql-wasm.wasm"));

  // The SDK files are loaded only from the installed archive. Test SSH and ORT without a network or wallet.
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"pandamonium-packaged-"));
  try {
    asar.extractAll(archive,dir);
    const fromPackage=createRequire(path.join(dir,"package.json"));
    const ssh=fromPackage("ssh2");
    assert.equal(typeof ssh.Client,"function");assert.equal(typeof ssh.utils.parseKey,"function");
    const room=path.join(dir,"renderer","atelier");
    const ort=require(path.join(room,"ort.wasm.min.js"));
    ort.env.wasm.numThreads=1;
    ort.env.wasm.proxy=false;
    ort.env.wasm.wasmPaths={mjs:pathToFileURL(path.join(room,"ort-wasm-simd-threaded.mjs")).href,
      wasm:pathToFileURL(path.join(room,"ort-wasm-simd-threaded.wasm")).href};
    ort.env.wasm.wasmBinary=fs.readFileSync(path.join(room,"ort-wasm-simd-threaded.wasm"));
    const session=await ort.InferenceSession.create(fs.readFileSync(path.join(room,"facepaint.onnx")),{executionProviders:["wasm"]});
    try {
      const image=Float32Array.from({length:3*512*512},(_,i)=>(i%512)/255.5-1);
      const {output}=await session.run({input:new ort.Tensor("float32",image,[1,3,512,512])});
      assert.deepEqual(output.dims,[1,3,512,512]);
      assert.ok(output.data.every(Number.isFinite));assert.notEqual(output.data[300],output.data[509]);
    } finally {await session.release();}
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
  console.log("Verified Pandamonium Desktop "+installed.version+", "+tracked.length+" tracked runtime files, node and wallet JARs, SSH dependencies, Electron codecs, SQL and ONNX inference.");
}
if (!process.argv[2]) throw Error("Pass the installed app's resources directory.");
verify(path.resolve(process.argv[2])).catch(e=>{console.error(e);process.exitCode=1;});
