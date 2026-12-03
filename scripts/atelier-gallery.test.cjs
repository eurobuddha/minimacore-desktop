"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), os=require("node:os"), Module=require("node:module");
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"pd-gallery-")), load=Module._load;
Module._load=function(id) {
  if(id==="electron") return {app:{getPath:()=>tmp}};
  return load.apply(this,arguments);
};
const gallery=require("../main/atelier"), wallet=require("../main/webwallet");
Module._load=load;
test.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
const id=n=>"0x"+n.repeat(64), pk=id("A"), token=id("B");
const script="LET s=PREVSTATE(0) IF s EQ 0 AND SIGNEDBY("+pk+") THEN RETURN TRUE ENDIF RETURN SAMESTATE(0 0) AND VERIFYOUT(@INPUT GETOUTADDR(@INPUT) @AMOUNT @TOKENID TRUE)";
const stateFile=path.join(tmp,"nftwallet",pk+".json");
function fixture(entries, definitions, collections=[]) {
  fs.mkdirSync(path.dirname(stateFile),{recursive:true});
  fs.writeFileSync(stateFile,JSON.stringify({collections,creates:{},payments:[],pending:{},distributions:[]}));
  wallet._setRunner(async c=>{
    if(c==="keys action:list") return {status:true,response:{keys:[{modifier:"0x00",publickey:pk}]}};
    if(c==="block") return {status:true,response:{block:100}};
    if(c==="balance") return {status:true,response:entries};
    if(c.startsWith("tokens tokenid:")) return definitions[c.slice(15)] || {status:false,error:"unavailable"};
    throw Error("Unexpected gallery command "+c);
  });
}
const item={tokenid:token,token:{name:"Paper",mode:"url",size:2,base:"https://example.invalid/p"},total:"2"};
test("a received StateNFT becomes one passive collection under its original token id",async()=>{
  fixture([item],{[token]:{status:true,response:{tokenid:token,script,name:item.token}}});
  const first=await gallery.gallery(), second=await gallery.gallery();
  assert.equal(first.collections.length,1);assert.deepEqual(first,second);
  assert.equal(first.collections[0].creatorpk,pk);
  assert.equal(first.collections[0].mine,true);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile,"utf8")).collections.map(r=>[r.created,r.phase,r.tokenid]),[[0,"DONE",token]]);
});
test("an unreadable definition preserves a received row and never creates a mint",async()=>{
  const prior={id:4,created:0,name:"Paper",phase:"DONE",tokenid:token,items:[]};
  fixture([item],{[token]:{status:true,pending:true,response:{}}},[prior]);
  const view=await gallery.gallery();
  assert.equal(view.unavailable,1);assert.equal(view.collections[0].id,4);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile,"utf8")).collections,[prior]);
});
test("a regular NFT is unfiled only from received rows and reappears among singles",async()=>{
  fixture([{...item,token:{...item.token,nft:"true"}}],{[token]:{status:true,response:{script:"RETURN TRUE",tokenid:token}}},[{id:2,created:0,name:"Paper",phase:"DONE",tokenid:token,items:[]}]);
  const view=await gallery.gallery();assert.deepEqual(view.collections,[]);assert.equal(view.holdings[0].kind,"NFT");
});
test("a pending mint gets the first chance to bind its token",async()=>{
  fixture([item],{[token]:{status:true,response:{script,name:item.token,tokenid:token}}},[{id:9,name:"Paper",phase:"CREATE",tokenid:"",items:[]}]);
  const view=await gallery.gallery();assert.equal(view.collections.length,1);assert.equal(view.collections[0].id,9);
});

test("only a confirmed non-StateNFT definition unfiles a departed adoption",async()=>{
  const row={id:3,created:0,name:"Departed",tokenid:token,phase:"DONE",items:[]};
  fixture([],{[token]:{status:true,response:{script:"RETURN TRUE",tokenid:token}}},[row]);
  assert.deepEqual((await gallery.gallery()).collections,[]);
  fixture([],{[token]:{status:false}},[row]);
  assert.equal((await gallery.gallery()).collections[0].id,3);
});

test("a definition without the requested token identity cannot change adoption",async()=>{
  const prior={id:4,created:0,name:"Paper",phase:"DONE",tokenid:token,items:[]};
  fixture([item],{[token]:{status:true,response:{script:"RETURN TRUE"}}},[prior]);
  assert.equal((await gallery.gallery()).collections[0].id,4);
  fixture([item],{[token]:{status:true,response:{script,name:item.token}}});
  assert.equal((await gallery.gallery()).collections.length,0);
});

test("a manual scan verifies held collections, reports the creator and returns only listed artwork links",async()=>{
  const meta={...item.token,external_url:"https://example.invalid/gallery"};
  fixture([item],{[token]:{status:true,response:{tokenid:token,script,name:meta}}});
  const scan=await gallery.gallery(true);
  assert.deepEqual(scan.scanned,[token.toLowerCase()]);
  assert.equal(scan.collections[0].mine,true);
  assert.equal(await gallery.artworkLink(pk,token,"externalurl"),meta.external_url);
  await assert.rejects(gallery.artworkLink(pk,token,"name"),/Invalid artwork link/);
  await assert.rejects(gallery.artworkLink(pk,id("C"),"base"),/Invalid artwork link/);
});
