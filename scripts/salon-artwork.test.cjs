"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {createProfiles} = require("../main/salon/profiles");
const {inlineArtwork, projectProfile} = require("../main/salon/domain");
const {mime} = require("../main/salon/editor");
const {SVG_PREFIX} = require("../main/salon/artwork");

const svg = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 64"><defs><style>.logo{fill:#009393}</style></defs><rect class="logo" width="128" height="64"/></svg>';
const encoded = Buffer.from(svg).toString("base64");
const ref = "https://example.test/token.svg";
const profiles = (body = svg) => createProfiles({request: async () => ({status:200, body:Buffer.from(body)})});
const get = (service, url) => service.serve(new Request(service.mediaSrc(url,"image")));

test("remote token icons and sealed state editions preserve styles and proportions in an image-only document", async () => {
  const service = profiles();
  const id = "0x" + "a".repeat(64);
  const display = service.display(projectProfile({nfts:[{tokenid:id,coinid:id,image:ref,editions:[{url:encoded,caption:"Edition #8"}]}]}));
  const artwork = display.nfts[0];
  assert.match(artwork.src, /^salonmedia:/);
  assert.match(artwork.editions[0].src, /^salonmedia:/);
  assert.equal(inlineArtwork(encoded), SVG_PREFIX + encoded);
  assert.equal(inlineArtwork(SVG_PREFIX + encoded), SVG_PREFIX + encoded);
  assert.equal(inlineArtwork(svg.slice(svg.indexOf("<svg "))), SVG_PREFIX + Buffer.from(svg.slice(svg.indexOf("<svg "))).toString("base64"));
  for (const src of [artwork.src, artwork.editions[0].src]) {
    const response = await service.serve(new Request(src));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "image/svg+xml");
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    const csp = response.headers.get("Content-Security-Policy");
    assert.match(csp, /(?:^|; )sandbox(?:;|$)/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /img-src data:/);
    const wrapper = await response.text();
    assert.match(wrapper, /width="128" height="64"/);
    assert.deepEqual([...wrapper.matchAll(/<([a-z]+)\b/g)].map(m=>m[1]), ["svg","image"]);
    assert.ok(wrapper.includes('href="' + SVG_PREFIX + encoded + '"'));
  }
  assert.equal(mime(Buffer.from(svg), "image"), "");
});

test("XML declarations, document types, external references and mismatched media types are handled before display", async () => {
  const tags = [
    '<image href="https://example.test/other.png"/>',
    '<script/>', '<foreignObject/>', '<rect onload=""/>'
  ];
  for (const bytes of [
    ...tags.map(tag=>svg.replace("</svg>", tag+"</svg>")),
    "<!DOCTYPE svg>"+svg,
    svg.replace("<svg ", '<?xml-stylesheet href="https://example.test/main.css"?><svg '),
    "<html>"+svg+"</html>",
    svg+"<svg/>",
    '<svg xmlns="http://www.w3.org/2000/svg">'+"<g>".repeat(65)+"</g>".repeat(65)+"</svg>",
    svg.replace("</svg>", ""),
    "x".repeat(1_000_001)
  ]) {
    assert.equal((await get(profiles(bytes), ref)).status, 404);
    assert.equal(inlineArtwork(SVG_PREFIX+Buffer.from(bytes).toString("base64")), "");
  }
  assert.equal((await get(profiles(), "data:image/png;base64,"+encoded)).status, 404);
  assert.equal(profiles().mediaSrc(SVG_PREFIX+encoded, "audio"), "");
  const png=Buffer.from("89504e470d0a1a0a","hex");
  const response=await get(profiles(png),ref);
  assert.equal(response.headers.get("Content-Type"),"image/png");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
});
