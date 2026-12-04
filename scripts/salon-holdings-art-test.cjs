"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const H=require("../main/salon/holdings"),D=require("../main/salon/domain");
const id=n=>"0x"+n.repeat(64);
const item={tokenid:id("1"),coinid:id("2"),publickey:id("3"),sig:"0xaabb",coinproof:"0x1234",script:"RETURN SIGNEDBY("+id("3")+")"};
const coin={tokenid:item.tokenid,coinid:item.coinid,address:id("4"),amount:"0.00001",spent:false};
const cover="/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
const coverUrl="data:image/jpeg;base64,"+cover;
const plate=Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect x='2' y='2' width='44' height='22' fill='red'/></svg>").toString("base64");

test("balance rows and coin metadata reuse the wallet resolver for covers and preserve the selected holding",()=>{
  const nested={name:{name:"eurobuddha",url:"<artimage>"+cover+"</artimage>"},tokenid:item.tokenid};
  for(const token of [nested,JSON.stringify(nested),nested.name]){
    const [row]=H.assets([{tokenid:item.tokenid,confirmed:"1.0",token}]);
    assert.equal(row.name,"eurobuddha");assert.equal(row.image,coverUrl);
    assert.deepEqual(H.artworkFromCoin(item,{...coin,token}),{image:coverUrl,editions:[]});
  }
  for(const raw of ["<artimage>"+cover,encodeURIComponent("<artimage>"+cover)]){
    assert.equal(H.artworkFromCoin(item,{...coin,token:{name:{url:raw}}}).image,coverUrl);
  }
  assert.equal(H.artworkFromCoin(item,{...coin,token:{name:{icon:"ipfs://abc/cover.png"}}}).image,"https://ipfs.io/ipfs/abc/cover.png");
  assert.equal(H.artworkFromCoin(item,{...coin,token:{name:{image:"https://example.org/cover.png"}}}).image,"https://example.org/cover.png");
  assert.equal(H.artworkFromCoin(item,{...coin,token:{name:{image:"file:///cover.png"}}}).image,"");
});

test("collection cover and exact numbered SVG plate stay separate for MondriaNFT and The Devil Wears Panda",()=>{
  for(const [name,index] of [["MondriaNFT",8],["The Devil Wears Panda",18]]) {
    const definition={tokenid:item.tokenid,name:{name,mode:"embed",url:"<artimage>"+cover}};
    const c={...coin,token:definition,state:[{port:0,data:String(index)},{port:1,data:"["+plate+"]"}]};
    const art=H.artworkFromCoin(item,c);
    assert.equal(art.image,coverUrl);assert.equal(art.editions.length,1);
    assert.match(art.editions[0].url,/^data:image\/svg\+xml;base64,/);
    assert.equal(art.editions[0].caption,"Edition #"+index);
    assert.deepEqual(art.editions,H.editions(definition,[c]));
    const legacy=H.artworkFromCoin(item,{...c,token:{},spent:true});
    assert.equal(legacy.image,art.editions[0].url);assert.deepEqual(legacy.editions,art.editions);
    assert.deepEqual(H.editions(definition,[{...c,spent:true}]),[]);
  }
});

test("artwork extraction rejects mismatched IDs and ignores unrelated state or scripted URLs",()=>{
  const token={tokenid:item.tokenid,name:{url:"<artimage>"+cover}};
  for(const patch of [{coinid:id("5")},{tokenid:id("5")},{token:{...token,tokenid:id("5")}}]){
    assert.deepEqual(H.artworkFromCoin(item,{...coin,token,...patch}),{image:"",editions:[]});
  }
  assert.deepEqual(H.artworkFromCoin({tokenid:"fake",coinid:"bad"},{tokenid:"fake",coinid:"bad",token}),{image:"",editions:[]});
  assert.deepEqual(H.artworkFromCoin(item,{...coin,state:{0:"1",1:"javascript:evil",2:"["+plate+"]"}}),{image:"",editions:[]});
  const hosted={...coin,token:{name:{base:"https://example.org/plates/",ext:".jpg"}},state:{0:"12"}};
  assert.deepEqual(H.artworkFromCoin(item,hosted),{image:"https://example.org/plates/12.jpg",editions:[{url:"https://example.org/plates/12.jpg",caption:"Edition #12"}]});
});

test("a matching expired proof yields artwork from its single coincheck without granting a verified badge",async()=>{
  let calls=0;const observed=[];
  const checked=async cmd=>{assert.equal(cmd,"coincheck data:"+item.coinproof);calls++;return {valid:false,coin};};
  const result=await H.verify(checked,item,id("9"),c=>observed.push(c));
  assert.deepEqual(observed,[coin]);assert.equal(calls,1);
  assert.deepEqual(result,{verified:false,reason:"The coin proof is out of date."});
  for(const patch of [{coinid:id("6")},{tokenid:id("6")},{spent:true},{amount:"0"}]){
    const response=await H.verify(async()=>({valid:true,coin:{...coin,...patch}}),item,id("9"),()=>assert.fail("Unexpected coin callback"));
    assert.equal(response.verified,false);
  }
});
