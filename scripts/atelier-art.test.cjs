"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const manifest = require("./atelier-art.manifest.json"), room = require("../main/atelier-room");
const dir = path.join(__dirname, "../renderer/atelier"), asset = name => path.join(dir, name);
const art = require(asset("art.js"));
test("The packaged Atelier rendering engines, model and WebAssembly runtime match their source manifest", () => {
  for (const [name, hash] of Object.entries(manifest.files)) {
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(asset(name))).digest("hex"), hash, name);
  }
});
test("Art assets resolve only under the studio origin, with the runtime MIME types and isolated fetch policy", async () => {
  for (const name of ["index.html", ...Object.keys(manifest.files)]) {
    const res = await room.serve({url:"atroom://studio/" + name,method:"GET"});
    assert.equal(res.status, 200, name); assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("content-security-policy"), room.CSP);
    if (name.endsWith(".wasm")) assert.equal(res.headers.get("content-type"), "application/wasm");
    if (name.endsWith(".mjs")) assert.match(res.headers.get("content-type"), /javascript/);
  }
  for (const url of ["atroom://other/art.js","atroom://studio/nftwallet.js","atroom://studio/%2e%2e%2fmain.js","atroom://studio/path/art.js","https://studio/art.js"]) {
    assert.equal((await room.serve({method:"GET",url})).status,404);
  }
  assert.equal((await room.serve({method:"POST",url:"atroom://studio/art.js"})).status,404);
  assert.match(room.CSP, /connect-src atroom:\/\/studio;/);
  assert.match(room.CSP, /worker-src 'none'/);
  assert.doesNotMatch(room.CSP, /script-src[^;]*(?:unsafe-inline|'unsafe-eval'|blob:)/);
  assert.equal(room.scheme.privileges.bypassCSP,undefined);
});
test("Every original style renders distinctly, reproduces its seed, and migrates old trait weights", () => {
  assert.equal(Object.keys(art.ART_STYLES).length, 19);
  for (const style of Object.keys(art.ART_STYLES)) {
    const config = art.artDefaultConfig(style), output = art.artCollection("atelier-genesis", 4, config);
    assert.equal(output.error, null, style); assert.equal(new Set(output.items.map(x => x.svg)).size, 4);
    assert.equal(art.artCollection("atelier-genesis", 4, config).items[0].svg, output.items[0].svg);
    config.slots[0].variants[0].weight = 37; config.slots.pop();
    const migrated = art.artMigrateConfig(config);
    assert.equal(migrated.slots[0].variants[0].weight,37);
    assert.equal(migrated.slots.length, art.artDefaultConfig(style).slots.length);
  }
  const plate = art.artCollection("atelier-genesis", 2, art.artDefaultConfig("mandala")).items[0];
  assert.equal(crypto.createHash("sha256").update(plate.svg).digest("hex"), "353e5e3a32dbc3a8140efad96ade17acdb798ac06fd7ad25d181c0f610407b70");
});
test("The vendored paprika model processes a synthetic 512-square picture with the packaged CPU WASM", async () => {
  const ort = require(asset("ort.wasm.min.js"));
  ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = {mjs:pathToFileURL(asset("ort-wasm-simd-threaded.mjs")).href, wasm:pathToFileURL(asset("ort-wasm-simd-threaded.wasm")).href};
  ort.env.wasm.wasmBinary = fs.readFileSync(asset("ort-wasm-simd-threaded.wasm"));
  const session = await ort.InferenceSession.create(fs.readFileSync(asset("facepaint.onnx")), {executionProviders:["wasm"]});
  try {
    const pixels = Float32Array.from({length:3 * 512 * 512}, (_, i) => (i % 512) / 255.5 - 1);
    const { output } = await session.run({input:new ort.Tensor("float32", pixels, [1, 3, 512, 512])});
    assert.deepEqual(output.dims, [1,3,512,512]); assert.ok(output.data.every(Number.isFinite));
    assert.notEqual(output.data[300], output.data[509]);
  } finally { await session.release(); }
});

test("the art room only resumes the validated current wallet's draft",()=>{
  const vm=require("node:vm"),source=fs.readFileSync(path.join(__dirname,"../renderer/atelier-host.js"),"utf8");
  const storage=new Map([["pandamonium.atelier.art.v1",'{"seed":"unowned","cfgs":{}}']]);
  let frame,channel,opened;
  const env={window:{},localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    MessageChannel:class {constructor(){channel=this;this.port1={close(){}};this.port2={};}},
    document:{documentElement:{dataset:{}},createElement(){return frame={setAttribute(){},style:{},remove(){},addEventListener(_e,fn){this.load=fn;},contentWindow:{postMessage(data){opened=data;}}};}}};
  vm.runInNewContext(source,env);
  const host={replaceChildren(){}}, a="0x"+"a".repeat(64),b="0x"+"b".repeat(64);
  function open(id) {const panel=env.window.AtelierArt.open(host,{lane:"generative",walletId:id});frame.load();return panel;}
  for (const id of [undefined,"",a+"x",{}]) assert.throws(()=>open(id),/wallet changed/);
  const first=open(a);assert.equal(opened.draft,"");
  const draft=JSON.stringify({seed:"artist",cfgs:{}});
  channel.port1.onmessage({data:{type:"draft",json:draft}});first.close();
  open(b).close();assert.equal(opened.draft,"");
  open("0x"+a.slice(2).toUpperCase()).close();assert.equal(opened.draft,draft);
});
