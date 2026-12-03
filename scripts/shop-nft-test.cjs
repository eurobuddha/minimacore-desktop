// miniMall as the phone apps have it (0.20.42): the currency chosen where a shop is started, the Studio's NFTs tab and the phone
// Studio's schema-v3 .shop, phone pictures read and written, NFT lines in a desktop order, the Inbox's NFT delivery (main/shop-deliver.js),
// its CSV, storefront enquiries and the buyer's added shops kept. The store is the REAL one in a throw-away folder; nothing reaches a node.
"use strict";
const test = require("node:test"), assert = require("node:assert"), fs = require("fs"), os = require("os"), path = require("path");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "shop-nft-test-"));
const Module = require("module"), load = Module._load, electron = { app: { getPath: () => DIR, getVersion: () => "test" } };
Module._load = function (request) { return request === "electron" ? electron : load.apply(this, arguments); };
process.on("exit", () => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (e) {} });
require("../renderer/i18n.js");
const Act = require("../renderer/apps-act.js"), SHOP = Act.shop;
const store = require("../main/shop-store");
store.setLog(() => {});
const standIn = (rel, exports) => {
  if (rel === "main/webwallet.js" && exports.checkedCommand && !exports.nodeReply) {
    exports.nodeReply = async command => {
      try { return { status: true, response: await exports.checkedCommand(command) }; }
      catch (e) { if (e.answered) return { status: false, error: e.message }; throw e; }
    };
  }
  const p = require.resolve(path.join(__dirname, "..", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], exports };
};
const ME = "0x" + "11".repeat(32), BUYER = "0x" + "22".repeat(32), VID = "0x" + "5A".repeat(32), VENDOR = "MxG0VENDORADDRESS0000000000000000000000000000";
const BUYER_ADDR = "MxG0BUYERADDRESS00000000000000000000000000000";
const NFT = "0x" + "AB".repeat(32), COL = "0x" + "CD".repeat(32), MXUSD = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD" + "A".repeat(40), DATA = "data:image/jpeg;base64," + JPEG;
standIn("main/config.js", { getSecret: () => "cached", setSecret() {}, deleteSecret() {}, rpcSecret: () => "" });
standIn("main/node-manager.js", { rpcPort: () => 0 });
standIn("main/rpc.js", { rpcCall: async () => { throw new Error("TEST LEAK: the real rpcCall"); } });
const sealed = [];
standIn("main/shopcrypto.js", { ready: async () => {}, loadIdentity: () => ({ publicId: ME }), isValidPublicId: (v) => /^0x[0-9A-F]{64}$/i.test(String(v)),
  seal: async (_id, to, buf) => { sealed.push({ to, msg: JSON.parse(Buffer.from(buf).toString("utf8")) }); return "ab"; },
  open: async (_id, blob) => ({ valid: true, fromPublicId: BUYER, plaintext: Buffer.from(String(blob).slice(2), "hex") }) });
const shop = require("../main/shop");
const hex = (s) => "0x" + Buffer.from(s, "utf8").toString("hex");
const sent = [];
shop._setRunner(async (c) => { sent.push(c); if (c === "block") return { status: true, response: { block: "5000" } }; if (c === "getaddress") return { status: true, response: { miniaddress: VENDOR } };
  if (c.startsWith("checkaddress")) return { status: true, response: { simple: true } }; if (c.startsWith("coins ")) return { status: true, response: [] }; return { status: true, response: { txpowid: "0x" + "77".repeat(32) } }; });

// ---- the Studio: what a shop with NFT listings becomes ----
const draft = (patch) => Object.assign({ shopName: "Zebra Gallery", currency: "Minima", vendorPublicId: VID, vendorAddress: VENDOR, shipping: SHOP.standardShipping(), products: [], walletRead: true,
  nfts: { [NFT]: { key: NFT, id: "n1", tokenid: NFT, idx: 0, bundle: false, name: "Zebra", description: "", price: "25", units: "1", listed: true, image: DATA, supply: 1, ticker: "ZB", ext: "https://zebra.example/1" },
    [COL + "#3"]: { key: COL + "#3", id: "n2", tokenid: COL, idx: 3, bundle: false, name: "Herd #3", price: "10", units: "1", listed: true, image: "", supply: 10, collection: "Herd" },
    [COL + "#4"]: { key: COL + "#4", id: "n3", tokenid: COL, idx: 4, bundle: false, name: "Herd #4", price: "10", units: "1", listed: false, image: "", supply: 10, collection: "Herd" } },
  nftCols: { [COL]: { name: "Herd", size: 10, icon: DATA } } }, patch);

test("Studio: NFT listings make the phone Studio's schema-v3 shop (token, edition, collection, the one Digital row); only listed ones", () => {
  const c = SHOP.cfgOf(draft({}));
  assert.equal(c.schema, 3); assert.equal(c.shopType, "nft"); assert.equal(c.currency, "Minima"); assert.equal(c.tokenid, "0x00");
  assert.deepEqual(c.shipping, [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }]);
  assert.deepEqual(c.products, [
    { id: "n1", name: "Zebra", description: "", mode: "units", price: "25", maxUnits: 1, image: DATA, nftTokenId: NFT, nftSupply: 1, nftTicker: "ZB", nftExternalUrl: "https://zebra.example/1" },
    { id: "n2", name: "Herd #3", description: "", mode: "units", price: "10", maxUnits: 1, image: "", nftTokenId: COL, nftStateIdx: 3, nftCollection: "Herd", nftSupply: 10 }]);
  assert.deepEqual(c.nftCollections, [{ tokenid: COL, name: "Herd", size: 10, icon: DATA }]);
  // a mixed shop keeps the three delivery rows and is not an NFT-only shop; a bundle is nftBundle with its piece count
  const m = SHOP.cfgOf(draft({ currency: "USDT", products: [{ id: "p1", name: "Mug", price: "5", maxUnits: "3" }], nfts: { [COL + "#ALL"]: { key: COL + "#ALL", id: "b", tokenid: COL, idx: 0, bundle: true, name: "Herd: complete collection", price: "90", listed: true, supply: 10, pieces: 7, collection: "Herd" } } }));
  assert.equal(m.shopType, undefined); assert.equal(m.tokenid, MXUSD); assert.deepEqual(m.shipping.map(s => s.id), ["digital", "domestic", "international"]);
  assert.deepEqual(m.products[1], { id: "b", name: "Herd: complete collection", description: "", mode: "units", price: "90", maxUnits: 1, image: "", nftTokenId: COL, nftBundle: 1, nftPieces: 7, nftCollection: "Herd", nftSupply: 10 });
  // the phone's own Catalog reads every field this writes
  const cat = fs.readFileSync(path.join(__dirname, "..", "..", "..", "apks", "merchshop", "app", "src", "main", "java", "com", "eurobuddha", "merchshop", "Catalog.java"), "utf8");
  for (const f of ["nftTokenId", "nftSupply", "nftTicker", "nftExternalUrl", "nftStateIdx", "nftCollection", "nftBundle", "nftPieces", "nftCollections"]) assert.ok(cat.includes('"' + f + '"'), "the phone Shop reads " + f);
});
test("Studio: a draft is saved only with a read wallet and priced listings; an NFT-only shop saves without typed products", async () => {
  const calls = [], api = { shopSave: async (c) => { calls.push(["save", c]); return c; }, shopExport: async (j, id) => { calls.push(["export", j, id]); return "/tmp/x.shop"; } };
  assert.match((await SHOP.save(api, draft({ walletRead: false }))).err, /Refresh your wallet/);
  const unpriced = draft({}); unpriced.nfts[NFT].price = "0";
  assert.match((await SHOP.save(api, unpriced)).err, /Set a price for Zebra/);
  assert.deepEqual(calls, [], "nothing saved or exported");
  const r = await SHOP.save(api, draft({}));
  assert.equal(r.ok, true); assert.equal(calls[0][0], "save"); assert.equal(calls[1][0], "export");
  const file = JSON.parse(calls[1][1]);
  assert.equal(file.products[0].image, JPEG, "the exported picture is bare base64, as the phone Shop decodes it");
  assert.equal(file.nftCollections[0].icon, JPEG);
  assert.equal(calls[0][1].products[0].image, DATA, "the saved shop keeps the inline picture this app shows");
});
// a .shop as the phone's miniMall Studio 0.3.27 (apks/merchstudio-fix-2026-11-20 captureExport + ShopExport.sealed) writes one
const PHONE_SHOP = { schema: 3, shopType: "nft", shopName: "Zebra Gallery", shopId: "zebra-gallery", about: "Stripes, on-chain", vendorPublicId: ME, vendorAddress: VENDOR,
  currency: "USDT", tokenid: MXUSD, shipping: [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }],
  products: [{ id: "p0", name: "Zebra", description: "One of one", mode: "units", price: "25", image: JPEG, nftTokenId: NFT, maxUnits: 1, nftSupply: 1, nftTicker: "ZB", nftExternalUrl: "https://zebra.example/1" },
    { id: "p1", name: "Herd #3", description: "", mode: "units", price: "10", image: JPEG, nftTokenId: COL, maxUnits: 1, nftStateIdx: 3, nftCollection: "Herd", nftSupply: 10, nftExternalUrl: "https://herd.example" },
    { id: "p2", name: "Herd: complete collection", description: "Every piece", mode: "units", price: "90", image: JPEG, nftTokenId: COL, maxUnits: 1, nftBundle: 1, nftPieces: 7, nftCollection: "Herd", nftSupply: 10 }],
  nftCollections: [{ tokenid: COL, name: "Herd", size: 10, icon: JPEG }], listingSealed: "ab" };
test("Studio: a phone-made schema-3 NFT shop imported and saved again keeps every field (NFT products, collections, about, its own delivery rows)", async () => {
  const saved = [], api = { shopSave: async (c) => { saved.push(c); return c; }, shopExport: async () => "/tmp/x.shop" };
  assert.match((await SHOP.importOwn(api, JSON.parse(JSON.stringify(PHONE_SHOP)), VID)).err, /not one of your shops/, "another vendor's file is refused");
  assert.deepEqual(saved, []);
  const imported = shop.checkImported(JSON.parse(JSON.stringify(PHONE_SHOP)));   // as mcd:shopImport hands it over
  const r = await SHOP.importOwn(api, imported, ME); assert.equal(r.ok, true); assert.equal(saved[0].listingSealed, undefined, "the old signature is dropped: an export signs again");
  const d = SHOP.draftOf(saved[0]); d.walletRead = true;   // Edit, the wallet read (every NFT still held)
  await SHOP.save(api, d);
  const again = saved[1], want = JSON.parse(JSON.stringify(PHONE_SHOP)); delete want.listingSealed;
  want.products.forEach(p => { p.image = DATA; }); want.nftCollections[0].icon = DATA;   // kept inline here, written back as bare base64 on export
  assert.deepEqual(again, want, "every field as the phone wrote it");
  // a mixed phone shop keeps its own delivery rows (the phone's uk / intl / digital, its labels and fees), which its orders name by id
  const mixed = Object.assign(JSON.parse(JSON.stringify(PHONE_SHOP)), { shopType: undefined, shipping: [{ id: "uk", label: "UK shipping", fee: "3" }, { id: "intl", label: "International", fee: "9" }, { id: "digital", label: "Digital / collect", fee: "0" }],
    products: [{ id: "t0", name: "Mug", description: "", mode: "units", price: "5", maxUnits: "4", image: "" }].concat(JSON.parse(JSON.stringify(PHONE_SHOP.products))) });
  delete mixed.shopType; delete mixed.listingSealed;
  const dm = SHOP.draftOf(mixed); dm.walletRead = true;
  assert.deepEqual(SHOP.cfgOf(dm).shipping, mixed.shipping);
});
test("pictures: a phone .shop's bare base64 picture is read; a data: URL picture is written as bare base64; anything else is no picture", () => {
  assert.equal(SHOP.imageIn(JPEG), DATA); assert.equal(SHOP.imageIn("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"), "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
  for (const bad of ["AAAAAAAAAAAAAAAAAAAA", "/9j/", "file://x/y.png", "https://example.com/a.jpg", "", null, 5]) assert.equal(SHOP.imageIn(bad), "", String(bad));
  assert.equal(SHOP.imageOut(DATA), JPEG); assert.equal(SHOP.imageOut("https://example.com/a.jpg"), "");
  const cfg = shop.checkImported({ shopName: "Phone", shopId: "phone", currency: "Minima", tokenid: "0x00", vendorPublicId: VID, vendorAddress: VENDOR, shipping: [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }],
    products: [{ id: "p0", name: "Zebra", price: "25", maxUnits: 1, image: JPEG, nftTokenId: NFT, nftSupply: 1 }], nftCollections: [{ tokenid: COL, name: "Herd", size: 10, icon: JPEG }] });
  assert.equal(cfg.products[0].image, DATA, "a phone shop's picture is shown"); assert.equal(cfg.nftCollections[0].icon, DATA);
});

// ---- the buyer: an NFT line names its token; an NFT-only cart needs no postal address ----
const NFTSHOP = { shopName: "Phone Gallery", shopId: "phone-gallery", shopType: "nft", currency: "Minima", tokenid: "0x00", vendorPublicId: VID, vendorAddress: VENDOR,
  shipping: [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }],
  products: [{ id: "p0", name: "Zebra", price: "25", maxUnits: 1, nftTokenId: NFT, nftSupply: 1 }, { id: "p1", name: "Herd #3", price: "10", maxUnits: 1, nftTokenId: COL, nftStateIdx: 3, nftCollection: "Herd", nftSupply: 10 }] };
test("buyer: an NFT line carries nftTokenId (and nftStateIdx), and an NFT-only cart is placed without a postal address, on the Digital row", async () => {
  let placed = null; const api = { shopPlaceOrder: async (...a) => { placed = a; return { ref: "ORD-1" }; } };
  const r = await SHOP.place(api, { confirm: async () => true }, NFTSHOP, { p0: 1, p1: 1 }, null, "", "");
  assert.deepEqual(r, { ref: "ORD-1" });
  assert.deepEqual(placed[1], [{ product: "Zebra", quantity: 1, unitPrice: "25", lineTotal: "25.000000", nftTokenId: NFT }, { product: "Herd #3", quantity: 1, unitPrice: "10", lineTotal: "10.000000", nftTokenId: COL, nftStateIdx: 3 }]);
  assert.equal(placed[2], "35.000000"); assert.equal(placed[3], "digital", "by its id, as the phone Shop sends it (the phone Inbox 0.5.67 matches by id)"); assert.equal(placed[4], "");
  // the vendor's own listing check (main/shop-listing.js, the phone Inbox's rule) accepts exactly these lines
  const chk = require("../main/shop-listing").check(NFTSHOP, { items: placed[1], shipping: placed[3], currency: "Minima" });
  assert.deepEqual(chk, { due: "35", problems: [] });
  // a cart with a regular product still needs an address
  const mixed = Object.assign({}, NFTSHOP, { products: NFTSHOP.products.concat({ id: "p2", name: "Mug", price: "5", maxUnits: "3" }) });
  assert.deepEqual(await SHOP.place(api, { confirm: async () => true }, mixed, { p0: 1, p2: 1 }, "digital", "", ""), { err: "Add a delivery address.", refused: true });
});

test("buyer: a desktop order of regular goods names its delivery method by id, so the phone Inbox 0.5.67 (match by id) and every desktop vendor accept it", async () => {
  const SHOP3 = { shopName: "Mugs", shopId: "mugs", currency: "Minima", tokenid: "0x00", vendorPublicId: VID, vendorAddress: VENDOR,
    shipping: [{ id: "digital", label: "Digital", fee: "0" }, { id: "domestic", label: "Domestic", fee: "2.5" }, { id: "international", label: "International", fee: "6" }],
    products: [{ id: "p1", name: "Mug", price: "12.5", maxUnits: "5" }] };
  let placed = null; const api = { shopPlaceOrder: async (...a) => { placed = a; return { ref: "ORD-1" }; } };
  await SHOP.place(api, { confirm: async () => true }, SHOP3, { p1: 2 }, "domestic", "1 Street", "");
  // the phone Inbox's rule, apks/merchinbox-fix-2026-11-20 Listing.check: a method matches by its id only
  const listingJava = fs.readFileSync(path.join(__dirname, "..", "..", "..", "apks", "merchinbox-fix-2026-11-20", "app", "src", "main", "java", "com", "eurobuddha", "merchinbox", "Listing.java"), "utf8");
  assert.ok(listingJava.includes('s.optString("id").equals(o.shipping)'), "the phone Inbox matches a delivery method by id");
  const phoneRow = SHOP3.shipping.find(s => s.id === placed[3]);
  assert.ok(phoneRow, "the phone Inbox finds the method this order names (" + placed[3] + ")"); assert.equal(phoneRow.fee, "2.5");
  assert.deepEqual(require("../main/shop-listing").check(SHOP3, { items: placed[1], shipping: placed[3], currency: "Minima" }), { due: "27.5", problems: [] }, "and a desktop vendor too");
  assert.equal(SHOP.shipName(placed[3]), "Domestic", "shown as its label");
});

// ---- the vendor's Inbox: NFT delivery, with the phone Inbox 0.5.67's rules (DeliveryRules / DeliveryGuard / DeliveryLedger) ----
const deliver = require("../main/shop-deliver");
const STATE_SCRIPT = "LET s=PREVSTATE(0) IF s EQ 0 AND SIGNEDBY(0xFA4E) THEN RETURN TRUE ENDIF RETURN SAMESTATE(0 0) AND VERIFYOUT(@INPUT GETOUTADDR(@INPUT) @AMOUNT @TOKENID TRUE)";
const tokens = { [NFT]: { tokenid: NFT, decimals: "0", script: "RETURN TRUE" }, [COL]: { tokenid: COL, decimals: "0", script: STATE_SCRIPT } };
let coins = [], transfers = [], sends = [], advanced = [], sendFails = null, transferAnswer = null, transferFails = null, tip = 1000, chain = {}, dryInputs = ["0x" + "61".repeat(32)];
deliver.setDeps({ validAddress: (a) => shop.looksLikeMinimaAddress(a), changed: () => {}, log: () => {}, myId: async () => ME,
  cmd: async (c) => {
    if (c === "block") return { block: String(tip) };
    if (c.startsWith("coins coinid:")) { const id = c.slice(13); return chain[id] ? [JSON.parse(JSON.stringify(chain[id]))] : []; }
    if (c.startsWith("send ") && c.endsWith(" dryrun:true")) return { body: { txn: { inputs: dryInputs.map(coinid => ({ coinid })) } } };
    const id = c.replace("tokens tokenid:", ""); if (!tokens[id]) throw new Error("no such token"); return tokens[id]; },
  send: async (...a) => { sends.push(a); if (sendFails) throw sendFails; return { status: true, response: { txpowid: "0x" + "99".repeat(32), body: { txn: { inputs: dryInputs.map(coinid => ({ coinid })) } } } }; },
  list: async () => coins.map(c => Object.assign({}, c)), identity: async () => ME,
  transfer: async (coinid, to, id) => { transfers.push([coinid, to, id]); if (transferFails) throw transferFails; const c = coins.find(x => x.coinid === coinid); if (c) c.pending = true; return transferAnswer || { txpowid: "0x" + "88".repeat(32) }; },
  advance: async (ref, st) => { advanced.push([ref, st]); store.setStatus(ref, st); } });
const GALLERY = { shopId: "gallery", shopName: "Gallery", currency: "Minima", tokenid: "0x00", vendorPublicId: ME, vendorAddress: VENDOR, shipping: [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }],
  products: [{ id: "a", name: "Zebra", price: "25", maxUnits: 2, nftTokenId: NFT, nftSupply: 2 }, { id: "b", name: "Herd #3", price: "10", maxUnits: 1, nftTokenId: COL, nftStateIdx: 3 },
    { id: "d", name: "Herd #4", price: "10", maxUnits: 1, nftTokenId: COL, nftStateIdx: 4 }, { id: "c", name: "Herd: complete collection", price: "90", maxUnits: 1, nftTokenId: COL, nftBundle: 1, nftPieces: 2 },
    { id: "m", name: "Minima", price: "1", maxUnits: 9, nftTokenId: "0x00" }, { id: "u", name: "Dollar", price: "1", maxUnits: 9, nftTokenId: MXUSD }] };
store.saveShop(JSON.parse(JSON.stringify(GALLERY)));
let k = 0;
const SECRET = "0x" + "AB".repeat(32);
/** A paid order, its payment coin on the stand-in chain (port 1 its ref, port 2 its proof), mined `age` blocks before the tip. */
const order = (items, more, age) => {
  const ref = "ORD-N" + (++k), id = "0x" + (k.toString(16).padStart(4, "0") + "pa").repeat(11).slice(0, 64), o = Object.assign({ ref, role: "sell", shopId: "gallery", counterparty: BUYER, amount: "25", due: "25", currency: "Minima", tokenid: "0x00", status: "PAID", paid: true, paidAmount: "25",
    items, shipping: "digital", buyerPayaddr: BUYER_ADDR, problems: [], date: 1, coins: [id], settled: true, commit: SECRET, coinBlock: tip - (age == null ? 10 : age) }, more);
  chain[id] = { coinid: id, tokenid: "0x00", amount: o.paidAmount, created: String(o.coinBlock), state: Object.assign({ "1": hex(ref) }, o.commit ? { "2": o.commit } : {}) };
  store.upsertOrder(o); return ref;
};
const plain = (n) => ({ coinid: "0x" + "61".repeat(32), tokenid: NFT, collection: false, edition: null, pending: false, amount: String(n) });
const piece = (id, ed, tok) => ({ coinid: "0x" + id.repeat(32), tokenid: tok || COL, collection: true, edition: String(ed), pending: false, amount: "1" });
const reset = () => { coins = []; transfers = []; sends = []; advanced = []; sendFails = null; transferAnswer = null; transferFails = null; tip = 1000; dryInputs = ["0x" + "61".repeat(32)]; deliver._reset(); deliver.setAuto(false);
  const all = store.exportAll(); for (const key of Object.keys(all.meta)) if (/^nft(ledger|paycoin|attempt|spentby):/.test(key)) delete all.meta[key];
  for (const ref of Object.keys(all.orders)) if (all.orders[ref].shopId === "gallery") delete all.orders[ref]; };   // each test's orders only
const keyOf = (ref) => deliver.state(ref).lines[0].key;

test("Inbox: automatic delivery is OFF until the vendor switches it on (miniMall Inbox 0.5.30); off, nothing leaves by itself", async () => {
  reset(); coins = [plain(2)]; order([{ product: "Zebra", quantity: 1, unitPrice: "25", nftTokenId: NFT }]);
  assert.equal(deliver.autoOn(), false, "off by default");
  await deliver.sweep(); assert.deepEqual(sends, []);
  deliver.setAuto(true); await deliver.sweep(); assert.equal(sends.length, 1, "on: a clean order with its secret is sent");
});
test("Inbox: a plain NFT is sent once, reserved on disk first, with the order's reference, to the buyer's address; then moved on to SHIPPED", async () => {
  reset(); coins = [plain(2)]; const ref = order([{ product: "Zebra", quantity: 2, unitPrice: "12.5", nftTokenId: NFT }]), key = keyOf(ref);
  assert.equal(deliver.state(ref).lines[0].state, "ready");
  assert.deepEqual(await deliver.deliver(ref, key), { sent: true });
  assert.deepEqual(sends, [[BUYER_ADDR, "2", NFT, ref, ""]]);
  const l = deliver.state(ref).lines[0]; assert.equal(l.state, "sent"); assert.equal(l.txpowid, "0x" + "99".repeat(32));
  await assert.rejects(deliver.deliver(ref, key), /this line was already sent/); assert.equal(sends.length, 1, "never twice");
  await deliver.sweep(); assert.deepEqual(advanced, [[ref, "CONFIRMED"], [ref, "SHIPPED"]]);
});
test("Inbox: every rule holds or nothing is sent: paid in full and settled, listed, the quantity, never Minima or MxUSD, whole units, a StateNFT for an edition, a valid address", async () => {
  reset(); coins = [plain(9), piece("31", 3), piece("41", 4)];
  const cases = [
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { paid: false, status: "PENDING" }), /not recorded as paid in full against your listing/],
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { paid: false, status: "UNCHECKED", handChecked: true, problems: ["x"] }), /not recorded as paid in full/],
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { paidAmount: "20" }), /not yet paid in full on chain: 20 of 25 due has enough confirmations/],
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { notes: ["a coin with this order's reference and without its proof: check by hand"] }), /a note to check by hand/],
    [order([{ product: "Herd #9", quantity: 1, nftTokenId: COL, nftStateIdx: 9 }]), /is not one product in your listing/],
    [order([{ product: "Zebra", quantity: 3, nftTokenId: NFT }]), /the quantity 3 is not one you list/],
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { buyerPayaddr: "x; send amount:9" }), /buyer address is not a valid Minima address/],
    [order([{ product: "Minima", quantity: 9, nftTokenId: "0x00" }]), /Minima is never sent as an NFT/],
    [order([{ product: "Dollar", quantity: 9, nftTokenId: MXUSD }]), /MxUSD is never sent as an NFT/],
    [order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { shopId: "nowhere" }), /no listing/]];
  for (const [ref, why] of cases) await assert.rejects(deliver.deliver(ref, keyOf(ref)), why, ref);
  deliver.setAuto(true); await deliver.sweep(); assert.deepEqual(sends, [], "automatic delivery sends none of them either"); assert.deepEqual(transfers, []); deliver.setAuto(false);
  tokens[NFT].decimals = "8"; const d8 = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]);
  await assert.rejects(deliver.deliver(d8, keyOf(d8)), /has 8 decimals; only whole-unit NFTs are sent/); tokens[NFT].decimals = "0";
  tokens[COL].script = "RETURN TRUE"; const ns = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]);
  await assert.rejects(deliver.deliver(ns, keyOf(ns)), /is not a StateNFT collection/); tokens[COL].script = STATE_SCRIPT;
  store.saveShop(Object.assign(JSON.parse(JSON.stringify(GALLERY)), { vendorPublicId: VID })); const other = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]);
  await assert.rejects(deliver.deliver(other, keyOf(other)), /vendor key is not this node's shop key/); store.saveShop(JSON.parse(JSON.stringify(GALLERY)));
  assert.deepEqual(sends, []); assert.deepEqual(transfers, []);
});
test("Inbox: stock across orders and what the wallet holds bound every send; a complete collection and its pieces exclude each other", async () => {
  reset(); coins = [plain(5), piece("31", 3), piece("41", 4)];
  const a = order([{ product: "Zebra", quantity: 2, nftTokenId: NFT }]), b = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]);
  await deliver.deliver(a, keyOf(a));
  await assert.rejects(deliver.deliver(b, keyOf(b)), /you list 2 of this product and 2 are already delivered or being sent/);
  const p3 = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]), all = order([{ product: "Herd: complete collection", quantity: 1, nftTokenId: COL, nftBundle: 1 }]);
  await deliver.deliver(p3, keyOf(p3));
  await assert.rejects(deliver.deliver(all, keyOf(all)), /the complete collection is no longer whole/);
  reset(); coins = [plain(1)]; store.saveShop(JSON.parse(JSON.stringify(GALLERY)));
  const big = order([{ product: "Zebra", quantity: 2, nftTokenId: NFT }]);
  await assert.rejects(deliver.deliver(big, keyOf(big)), /you hold 1 of token/); assert.deepEqual(sends, []);
});
test("Inbox: a plain send that did not finish stays reserved (never counted as failed, never sent again) until the vendor says it was not sent", async () => {
  reset(); coins = [plain(2)]; const ref = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), key = keyOf(ref);
  sendFails = Object.assign(new Error("Payment may have been submitted"), { ambiguous: true });
  await assert.rejects(deliver.deliver(ref, key), /may already have been sent \(Payment may have been submitted\)/);
  assert.equal(deliver.state(ref).lines[0].state, "unknown"); sendFails = null;
  await assert.rejects(deliver.deliver(ref, key), /did not finish and may have gone/);
  deliver.setAuto(true); await deliver.sweep(); assert.equal(sends.length, 1, "no automatic resend");
  // a node that answered "refused" is treated the same: it reached the node
  assert.deepEqual(await deliver.notSent(ref, key), { ok: true }); assert.equal(deliver.state(ref).lines[0].state, "ready");
  await deliver.sweep(); assert.equal(sends.length, 1, "released: sent again only by the vendor's press");
  await deliver.deliver(ref, key); assert.equal(sends.length, 2); assert.equal(deliver.state(ref).lines[0].state, "sent");
});
test("Inbox: a StateNFT piece moves the coin stamped with its edition once; a posted transfer (even unconfirmed) is never redone; delivered when the coin has left", async () => {
  reset(); coins = [piece("31", 3), piece("41", 4)]; transferAnswer = { unknown: true };
  const ref = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]), key = keyOf(ref);
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true });
  assert.deepEqual(transfers, [["0x" + "31".repeat(32), BUYER_ADDR, ME]]);
  assert.equal(deliver.state(ref).lines[0].state, "posted");
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true }); assert.equal(transfers.length, 1, "a posted coin is never moved again");
  await assert.rejects(deliver.notSent(ref, key), /Nothing here may have been sent/, "a coin NFTwallet holds as being spent is never released");
  coins.find(c => c.edition === "3").pending = false;
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true }); assert.equal(transfers.length, 1, "nor when NFTwallet no longer holds it: only the vendor's \"not sent\" frees it");
  coins.find(c => c.edition === "3").pending = true;
  await deliver.sweep(); assert.equal(deliver.state(ref).lines[0].state, "posted", "still in the wallet: not delivered");
  coins = coins.filter(c => c.edition !== "3"); tip += 3; await deliver.sweep();
  assert.equal(deliver.state(ref).lines[0].state, "sent"); assert.equal(transfers.length, 1);
  // a transfer that throws never reached the node (main/nftwallet.js posts inside its own catch): the line is free again
  reset(); coins = [piece("41", 4)]; transferFails = new Error("This node no longer owns a confirmed, transferable NFT at that coin ID.");
  const r4 = order([{ product: "Herd #4", quantity: 1, nftTokenId: COL, nftStateIdx: 4 }]);
  await assert.rejects(deliver.deliver(r4, keyOf(r4)), /no longer owns/); assert.equal(deliver.state(r4).lines[0].state, "ready");
});
test("Inbox: the complete collection moves every stamped piece, one transfer each, and is delivered when none is left", async () => {
  reset(); coins = [piece("51", 1), piece("52", 2), Object.assign(piece("53", 0), { edition: null }), Object.assign(piece("54", 1), { tokenid: NFT, collection: false })];
  const ref = order([{ product: "Herd: complete collection", quantity: 1, nftTokenId: COL, nftBundle: 1 }]), key = keyOf(ref);
  assert.ok(key.endsWith("#ALL"));
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true });
  assert.deepEqual(transfers.map(t => t[0]), ["0x" + "51".repeat(32), "0x" + "52".repeat(32)], "stamped pieces of this collection only");
  coins = coins.filter(c => !["0x" + "51".repeat(32), "0x" + "52".repeat(32)].includes(c.coinid)); tip += 3; await deliver.sweep();
  assert.equal(deliver.state(ref).lines[0].state, "sent");
});
test("Inbox: automatic delivery (when on) waits for an order without a secret, and for one still settling; the vendor's Send still runs every rule", async () => {
  reset(); coins = [plain(2)]; deliver.setAuto(true);
  const old = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { commit: undefined, noSecret: true });
  await deliver.sweep(); assert.deepEqual(sends, [], "an older Shop's order: only the vendor's own Send");
  await deliver.deliver(old, keyOf(old)); assert.equal(sends.length, 1, "which every rule allowed");
});

// ---- the 0.20.43 audit ----
test("audit: an edition NFTwallet holds as being sent is never called \"not in this wallet\": the true reason is given", async () => {
  reset(); coins = [Object.assign(piece("31", 3), { pending: true })];
  const ref = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]);
  await assert.rejects(deliver.deliver(ref, keyOf(ref)), /a transfer of edition #3 is still being confirmed: send again once it has settled/);
  assert.deepEqual(transfers, []);
});
test("audit: while NFTwallet is frozen automatic delivery holds StateNFT pieces (tried again after) and still sends plain NFTs", async () => {
  reset(); coins = [plain(2), piece("31", 3)]; deliver.setAuto(true);
  let frozen = true; deliver.setDeps({ nftFrozen: () => frozen });
  try {
    const a = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), b = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]);
    await deliver.sweep();
    assert.equal(sends.length, 1, "the plain NFT went"); assert.deepEqual(transfers, [], "no piece while frozen");
    frozen = false; await deliver.sweep();
    assert.deepEqual(transfers.map(t => t[0]), ["0x" + "31".repeat(32)], "the piece goes once NFTwallet is unfrozen");
    assert.ok(a && b);
  } finally { deliver.setDeps({ nftFrozen: () => false }); }
});

// ---- the 0.20.42 review (C1, R1, O1-O6) ----
test("review C1: an order with a secret whose newest payment coin is at the tip is not sent, by automatic delivery or by Send; 3 confirmations later it is", async () => {
  reset(); coins = [plain(2)]; deliver.setAuto(true);
  const ref = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], {}, 0), key = keyOf(ref);   // coinBlock = tip: 1 confirmation
  assert.equal(store.settleBlock(store.order(ref)), 0, "main/shop.js holds nothing for an order with a secret");
  await deliver.sweep(); assert.deepEqual(sends, [], "auto waits");
  await assert.rejects(deliver.deliver(ref, key), /the payment is still settling: its newest coin needs 3 confirmations \(block 1000, the chain is at 1000\)/);
  tip += 1; await assert.rejects(deliver.deliver(ref, key), /coin 0x\S+ has 2 confirmation\(s\); 3 are needed/);
  tip += 1; await deliver.sweep(); assert.equal(sends.length, 1, "auto tried again on a later block and sent at 3 confirmations");
});
test("review C1: each payment coin is read back by id; one no longer carrying the order's ref and proof, or gone, pays nothing", async () => {
  reset(); coins = [plain(2)];
  const a = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]); const ca = store.order(a).coins[0]; chain[ca].state["2"] = "0x" + "CD".repeat(32);
  await assert.rejects(deliver.deliver(a, keyOf(a)), /coin \S+ is not on chain any more as this order's payment[\s\S]*not yet paid in full on chain: 0 of 25/);
  const b = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]); delete chain[store.order(b).coins[0]];
  await assert.rejects(deliver.deliver(b, keyOf(b)), /is not on chain any more/);
  assert.deepEqual(sends, []);
  // once confirmed it stays confirmed: revenue the vendor spends later still counts
  const c = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]); const cc = store.order(c).coins[0];
  await deliver.deliver(c, keyOf(c)); assert.equal(sends.length, 1); assert.ok(store.getMeta("nftpaycoin:" + cc));
});
test("review R1: a delivery record that cannot be written sends nothing", async () => {
  reset(); coins = [plain(2)]; const ref = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]);
  fs.chmodSync(DIR, 0o500);
  try { await assert.rejects(deliver.deliver(ref, keyOf(ref)), /could not be saved/); } finally { fs.chmodSync(DIR, 0o700); }
  assert.deepEqual(sends, [], "no send"); assert.equal(deliver.state(ref).lines[0].state, "ready", "and no reservation left in memory");
  reset(); coins = [piece("31", 3)]; const p3 = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]);
  fs.chmodSync(DIR, 0o500);
  try { await assert.rejects(deliver.deliver(p3, keyOf(p3)), /could not be saved/); } finally { fs.chmodSync(DIR, 0o700); }
  assert.deepEqual(transfers, [], "no transfer");
});
test("review O1 / P3: a reference another buyer also sent blocks an order without a secret (as the phone) unless the vendor chooses the order of record and the blocks prove it came first; an order with a secret paid by its own proof is delivered", async () => {
  reset(); coins = [plain(2)];
  const contender = (ref, orderBlock, more) => store.upsertOrder(Object.assign({ ref: ref + "~" + VID, wireRef: ref, role: "sell", shopId: "gallery", counterparty: VID, status: "UNCHECKED", paid: false, items: [], date: 1, orderBlock }, more));
  // with a secret: its payment proves it is its own (the phone clears the conflict once it is PAID, MerchDb 0.5.67)
  const s1 = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { notes: ["another buyer sent an order with the same reference X: a payment with it cannot be told apart, so check both orders by hand"] }); contender(s1, tip - 5);
  await deliver.deliver(s1, keyOf(s1)); assert.equal(sends.length, 1);
  // without a secret: refused
  const n1 = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { commit: undefined, noSecret: true, orderBlock: tip - 20 }); contender(n1, tip - 5);
  await assert.rejects(deliver.deliver(n1, keyOf(n1)), /two buyers sent orders with this reference/);
  // the evidence: its order coin (tip-20) is before its payment (tip-10), the other order's coin (tip-5) after the payment, the other has no coins
  const ev = await deliver.recordFirst(n1, false); assert.equal(ev.eligible, true); assert.equal(ev.orderBlock, tip - 20); assert.equal(ev.earliest, tip - 10);
  await deliver.recordFirst(n1, true); await deliver.deliver(n1, keyOf(n1)); assert.equal(sends.length, 2, "delivered to the order of record, by the vendor's choice");
  // no evidence: the other order came before the payment, or its block is unknown
  const n2 = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { commit: undefined, noSecret: true, orderBlock: tip - 20 }); contender(n2, tip - 15);
  assert.equal((await deliver.recordFirst(n2, false)).eligible, false); await assert.rejects(deliver.recordFirst(n2, true), /cannot be shown to have come first/);
  store.setMeta("nftfirst:" + n2, true);   // even a choice kept from before is checked again at the send
  await assert.rejects(deliver.deliver(n2, keyOf(n2)), /two buyers sent orders with this reference/);
  assert.equal(sends.length, 2);
});
test("review O2: after \"It was not sent\" a new send must spend a coin of the first attempt (the dry run); otherwise the vendor says It was sent", async () => {
  reset(); coins = [plain(2)]; const ref = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), key = keyOf(ref);
  dryInputs = ["0xaa01"]; sendFails = Object.assign(new Error("timed out"), { ambiguous: true });
  await assert.rejects(deliver.deliver(ref, key), /may already have been sent/); sendFails = null;
  assert.deepEqual(store.getMeta("nftattempt:" + key), ["0xaa01"]);
  await deliver.notSent(ref, key);
  dryInputs = ["0xbb02"]; await assert.rejects(deliver.deliver(ref, key), /would not spend any coin of the first attempt for this line \(0xaa01\)/);
  assert.equal(sends.length, 1, "refused before anything reached the node");
  assert.equal(deliver.state(ref).lines[0].attempted, true);
  dryInputs = ["0xaa01", "0xbb02"]; await deliver.deliver(ref, key); assert.equal(sends.length, 2, "a send that conflicts with the first may go");
  // the other way out: the History shows it went
  reset(); coins = [plain(2)]; const r2 = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), k2 = keyOf(r2);
  sendFails = new Error("refused"); await assert.rejects(deliver.deliver(r2, k2)); sendFails = null;
  assert.deepEqual(deliver.wasSent(r2, k2), { ok: true }); assert.equal(deliver.state(r2).lines[0].state, "sent");
});
test("re-review N1: when the first attempt's coins were spent by another line, THIS attempt replaces the record, so two later attempts can never both go", async () => {
  reset(); coins = [plain(5)];
  const X = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), kx = keyOf(X), Y = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }]), ky = keyOf(Y);
  const ambiguous = () => Object.assign(new Error("timed out"), { ambiguous: true });
  dryInputs = ["0xa1"]; sendFails = ambiguous(); await assert.rejects(deliver.deliver(X, kx), /may already have been sent/); sendFails = null;   // X tries with A: may have gone
  await deliver.notSent(X, kx);
  dryInputs = ["0xa1"]; await deliver.deliver(Y, ky); assert.equal(store.getMeta("nftspentby:0xa1"), ky, "Y really spends A");
  dryInputs = ["0xb2"]; sendFails = ambiguous(); await assert.rejects(deliver.deliver(X, kx), /may already have been sent/); sendFails = null;   // X tries with B (A is Y's): may have gone
  assert.deepEqual(store.getMeta("nftattempt:" + kx), ["0xb2"], "the record is now B");
  await deliver.notSent(X, kx);
  dryInputs = ["0xc3"]; await assert.rejects(deliver.deliver(X, kx), /would not spend any coin of the first attempt for this line \(0xb2\)/, "C conflicts with nothing B may have done: refused");
  assert.equal(sends.length, 3, "X's B attempt, Y's send, X's A attempt: never a fourth");
  dryInputs = ["0xb2"]; await deliver.deliver(X, kx); assert.equal(sends.length, 4, "a send that shares B may go (if B went, the two conflict)");
});
test("live test 1: on a quiet chain (new tips, no other activity) automatic delivery sends at coinBlock + 2, the line goes SENT and the order SHIPPED", async () => {
  reset(); coins = [piece("31", 3)]; deliver.setAuto(true);
  const onBlock = deliver.blockTicker(() => true, 0);
  const ref = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }], {}, 0), key = keyOf(ref), cb = store.order(ref).coinBlock;   // paid at the tip
  await onBlock(tip); assert.deepEqual(transfers, [], "1 confirmation: waits");
  tip = cb + 1; await onBlock(tip); assert.deepEqual(transfers, [], "2 confirmations: waits");
  tip = cb + 2; await onBlock(tip); assert.equal(transfers.length, 1, "sent at coinBlock + 2 (3 confirmations), with nothing but new tips");
  coins = [];   // the coin left the wallet
  for (let i = 1; i <= 3; i++) { tip = cb + 2 + i; await onBlock(tip); }
  assert.equal(deliver.state(ref).lines[0].state, "sent"); assert.equal(store.order(ref).status, "SHIPPED");
  await onBlock(tip); assert.equal(transfers.length, 1, "a tip seen once");
  const mainJs = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.match(mainJs, /const deliverOnBlock = shopDeliver\.blockTicker\(deliverOk, 3000\);\nnode\.on\("status", \(s\) => \{ if \(s\.state === "running"\) deliverOnBlock\(s\.health && s\.health\.block\); \}\);/, "main.js sweeps on every new tip, debounced");
});
test("live test 2: a txn a stopped transfer left in the node is deleted when the node runs after a start and after a recover, once", async () => {
  const W = "0x" + "AB".repeat(32), cmds = [];
  standIn("main/webwallet.js", { checkedCommand: async (c) => { cmds.push(c); if (c === "keys action:list") return { keys: [{ modifier: "0x00", publickey: W }] }; if (c.startsWith("txndelete")) return "Deleted"; return {}; } });
  delete require.cache[require.resolve("../main/nftjobs")];
  const jobs = require("../main/nftjobs");
  const a = "0b0c7f10-1111-4222-8333-444455556666", b = "0b0c7f10-1111-4222-8333-777788889999";
  fs.mkdirSync(path.join(DIR, "nftwallet"), { recursive: true });
  fs.writeFileSync(path.join(DIR, "nftwallet", W + ".json"), JSON.stringify({ collections: [], pending: {}, distributions: [],
    payments: [{ id: a, kind: "transfer", status: "submitting", inputs: [] }, { id: b, kind: "transfer", status: "confirmed", inputs: [], txnDeleted: true }] }));
  assert.equal(await jobs.cleanBuilt(), 1);
  assert.deepEqual(cmds.filter(c => c.startsWith("txndelete")), ["txndelete id:" + a], "the built, unposted txn only");
  await jobs.cleanBuilt(); assert.equal(cmds.filter(c => c.startsWith("txndelete")).length, 1, "once");
  assert.equal(JSON.parse(fs.readFileSync(path.join(DIR, "nftwallet", W + ".json"), "utf8")).payments[0].txnDeleted, true, "kept in the journal");
  const mainJs = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8"), jobsJs = fs.readFileSync(path.join(__dirname, "..", "main", "nftjobs.js"), "utf8");
  assert.match(mainJs, /require\("\.\/nftjobs"\)\.cleanBuilt\(\)/, "on the node running after a start");
  assert.match(jobsJs, /\}\)\.finally\(\(\) => cleanBuilt\(id\)\.catch\(\(\) => \{\}\)\);/, "and after every recover");
});
// ---- live test 3 (0.20.42): the NFTwallet journal names a txn BEFORE the node holds it, so a stop anywhere leaves nothing cleanBuilt cannot find ----
// A stand-in node with a txn store; `stopAt` hangs the first such command for good (the app was killed there), then the modules are loaded again (a restart).
function journalNode(W, stopAt) {
  const n = { store: new Set(), posts: 0, cmds: [], unnamed: [], reached: null, coin: null, tip: 1000, postFails: null };
  const file = path.join(DIR, "nftwallet", W + ".json"), H = (b) => "0x" + b.repeat(32);
  const journal = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")).payments; } catch (e) { return []; } };
  n.journal = journal; n.stopped = new Promise((r) => { n.reached = r; });
  n.cmd = async (c) => {
    n.cmds.push(c);
    const id = (/ id:([0-9a-f-]{36})/.exec(c) || [])[1];
    if (id && !journal().some((p) => p.id === id)) n.unnamed.push(c);   // the node is asked about a txn the journal on disk does not name
    if (stopAt && c.startsWith(stopAt + " ")) { stopAt = null; n.atStop = journal().find((p) => p.id === id); n.reached(id); return new Promise(() => {}); }
    if (c === "keys action:list") return { keys: [{ modifier: "0x00", publickey: W }] };
    if (c === "block") return { block: String(n.tip) };
    if (c.startsWith("history ")) return { txpows: [] };
    if (c.startsWith("checkaddress")) return { "0x": H("3C"), simple: true };
    if (c === "getaddress") return { address: H("3C") };
    if (c.startsWith("coins ")) { const all = n.coins || (n.coin ? [n.coin] : []), one = (/coinid:(0x[0-9A-Fa-f]+)/.exec(c) || [])[1]; return one ? all.filter((x) => x.coinid === one) : all; }
    if (c.startsWith("txncreate")) { n.store.add(id); return {}; }
    if (c.startsWith("txndelete")) { n.store.delete(id); return "Deleted"; }
    if (c.startsWith("txncheck")) return { validtransaction: true };
    if (c.startsWith("txnlist")) return { transaction: n.tx(id) };
    if (c.startsWith("txnpost")) { if (n.postFails) { const e = n.postFails; n.postFails = null; throw e; } n.posts++; n.store.delete(id); return { txpowid: H("99") }; }
    return {};
  };
  return n;
}
const stops = (n, run) => Promise.race([n.stopped, run.then(() => { throw new Error("it finished: it never reached the stop"); })]);   // → the stopped txn id
function restart(n) {
  standIn("main/webwallet.js", { checkedCommand: n.cmd, _validators: { looksLikeMinimaAddress: () => true } });
  for (const m of ["nftjobs", "nftwallet", "nftcoins"]) delete require.cache[require.resolve("../main/" + m)];
  return { jobs: require("../main/nftjobs"), wallet: require("../main/nftwallet"), coins: require("../main/nftcoins") };
}
const PIECE = "0x" + "E1".repeat(32), PIECE_TOKEN = "0x" + "E2".repeat(32);
function nftNode(W, stopAt) {
  const n = journalNode(W, stopAt);
  n.coin = { coinid: PIECE, tokenid: PIECE_TOKEN, token: { decimals: 0, script: "RETURN TRUE" }, tokenamount: "1", amount: "1", age: "9", state: [], miniaddress: "Mx0" };
  n.tx = () => ({ transactionid: "0x" + "77".repeat(32), inputs: [{ coinid: PIECE }], outputs: [{ coinid: "0x" + "78".repeat(32), address: "0x" + "3C".repeat(32), tokenid: PIECE_TOKEN, tokenamount: "1" }] });
  fs.rmSync(path.join(DIR, "nftwallet", W + ".json"), { force: true });
  return n;
}
test("live test 3: an NFT transfer stopped after txncreate, before txnsign, leaves a \"building\" row; cleanBuilt deletes its txn, marks it not sent and the coin is free; sent once", async () => {
  const W = "0x" + "B1".repeat(32), n = nftNode(W, "txnsign");
  let m = restart(n);
  const id = await stops(n, m.wallet.transfer(PIECE, BUYER_ADDR, W));   // the app is killed here
  assert.equal(n.store.has(id), true, "the node holds the built txn");
  assert.deepEqual(n.unnamed, [], "the journal named the txn before txncreate");
  assert.deepEqual(n.journal().map((p) => [p.id, p.status, p.inputs]), [[id, "building", [PIECE]]]);
  m = restart(n);   // a restart
  assert.equal((await m.wallet.list())[0].pending, true, "a \"building\" row holds its coin until its txn is deleted");
  await assert.rejects(m.wallet.transfer(PIECE, BUYER_ADDR, W), /already has a pending transfer/, "not spent again before cleanBuilt");
  assert.equal(await m.jobs.cleanBuilt(), 1);
  assert.equal(n.store.size, 0, "the orphaned txn is deleted");
  assert.deepEqual(n.journal().map((p) => [p.status, p.txnDeleted]), [["notsent", true]]);
  assert.equal((await m.wallet.list())[0].pending, false, "txnpost was never called: the coin is free");
  assert.deepEqual(await m.wallet.transfer(PIECE, BUYER_ADDR, W), { txpowid: "0x" + "99".repeat(32) }, "the coin is free: the transfer goes");
  assert.equal(n.posts, 1, "sent exactly once"); assert.deepEqual(n.unnamed, []);
  assert.deepEqual(n.journal().map((p) => p.status), ["notsent", "submitted"]);
});
test("live test 3: an NFT transfer stopped right before txnpost leaves a \"submitting\" row; cleanBuilt deletes its txn only and the coin stays held; never sent twice", async () => {
  const W = "0x" + "B2".repeat(32), n = nftNode(W, "txnpost");
  let m = restart(n);
  const id = await stops(n, m.wallet.transfer(PIECE, BUYER_ADDR, W));
  assert.equal(n.atStop.status, "submitting", "\"submitting\" is on disk before txnpost is sent");
  assert.deepEqual(n.unnamed, []);
  m = restart(n);
  assert.equal(await m.jobs.cleanBuilt(), 1);
  assert.equal(n.store.has(id), false, "the txn is deleted");
  assert.deepEqual(n.journal().map((p) => [p.status, p.txnDeleted]), [["submitting", true]], "it may have gone: left to the receipt");
  assert.equal((await m.wallet.list())[0].pending, true, "the coin stays held");
  await assert.rejects(m.wallet.transfer(PIECE, BUYER_ADDR, W), /already has a pending transfer/, "no second send");
  assert.equal(n.posts, 0);
  assert.equal(n.cmds.filter((c) => c.startsWith("txncreate")).length, 1, "nothing new was built");
});
test("live test 3: a throw before txnpost marks the row not sent, deletes the txn and frees the coin", async () => {
  const W = "0x" + "B3".repeat(32), n = nftNode(W, null), cmd = n.cmd;
  n.cmd = async (c) => { if (c.startsWith("txncheck")) return { validtransaction: false }; return cmd(c); };
  const m = restart(n);
  await assert.rejects(m.wallet.transfer(PIECE, BUYER_ADDR, W), /could not validate/);
  assert.deepEqual(n.journal().map((p) => p.status), ["notsent"]); assert.equal(n.store.size, 0);
  assert.equal((await m.wallet.list())[0].pending, false);
});
test("live test 3: an NFTwallet payment stopped after txncreate leaves a \"building\" row too; cleanBuilt frees its coins for the next payment", async () => {
  const W = "0x" + "B4".repeat(32), n = journalNode(W, "txnsign"), COIN = "0x" + "C9".repeat(32), dest = "0x" + "3C".repeat(32);
  n.coin = { coinid: COIN, tokenid: "0x00", amount: "5", tokenamount: "5", age: "9", state: [] };
  n.tx = () => ({ transactionid: "0x" + "71".repeat(32), inputs: [{ coinid: COIN, tokenid: "0x00" }],
    outputs: [{ coinid: "0x" + "72".repeat(32), address: dest, tokenid: "0x00", amount: "1" }, { coinid: "0x" + "73".repeat(32), address: dest, tokenid: "0x00", amount: "4" }] });
  fs.rmSync(path.join(DIR, "nftwallet", W + ".json"), { force: true });
  const pay = { tokenid: "0x00", outputs: [{ address: BUYER_ADDR, amount: "1" }] };
  let m = restart(n);
  const id = await stops(n, m.coins.pay(W, pay));
  assert.deepEqual(n.unnamed, []); assert.deepEqual(n.journal().map((p) => [p.id, p.status, p.inputs]), [[id, "building", [COIN]]]);
  m = restart(n);
  await assert.rejects(m.coins.pay(W, pay), /Insufficient spendable funds/, "its coin is held until cleanBuilt");
  assert.equal(await m.jobs.cleanBuilt(), 1); assert.equal(n.store.size, 0);
  assert.equal(n.journal()[0].status, "notsent");
  assert.equal((await m.coins.pay(W, pay)).status, "submitted", "its coin is spendable again");
  assert.equal(n.posts, 1);
});
test("live test 3: a txndelete that never reached the node leaves the \"building\" row as it is, its coin held, and is tried again next time", async () => {
  const W = "0x" + "B5".repeat(32), n = nftNode(W, "txnsign");
  let m = restart(n);
  const id = await stops(n, m.wallet.transfer(PIECE, BUYER_ADDR, W));
  const cmd = n.cmd; let down = true;
  n.cmd = async (c) => { if (down && c.startsWith("txndelete")) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); return cmd(c); };
  m = restart(n);
  assert.equal(await m.jobs.cleanBuilt(), 0);
  assert.equal(n.store.has(id), true, "still on the node");
  assert.deepEqual(n.journal().map((p) => [p.status, !!p.txnDeleted]), [["building", false]], "left as it is");
  assert.equal((await m.wallet.list())[0].pending, true, "the coin stays held");
  down = false;
  assert.equal(await m.jobs.cleanBuilt(), 1, "tried again");
  assert.equal(n.store.size, 0); assert.deepEqual(n.journal().map((p) => [p.status, p.txnDeleted]), [["notsent", true]]);
  assert.equal((await m.wallet.list())[0].pending, false); assert.equal(n.posts, 0);
});
test("third review R-A: the record is always the newest attempt, so multi-coin attempts k, k+1, k+2 can never leave two that do not conflict", async () => {
  reset(); coins = [plain(5)];
  const X = order([{ product: "Zebra", quantity: 2, nftTokenId: NFT }]), kx = keyOf(X);
  const ambiguous = () => Object.assign(new Error("timed out"), { ambiguous: true });
  dryInputs = ["0xa", "0xb"]; sendFails = ambiguous(); await assert.rejects(deliver.deliver(X, kx), /may already have been sent/); sendFails = null; await deliver.notSent(X, kx);   // k = {A, B}
  dryInputs = ["0xa", "0xc"]; sendFails = ambiguous(); await assert.rejects(deliver.deliver(X, kx), /may already have been sent/); sendFails = null; await deliver.notSent(X, kx);   // k+1 = {A, C}: shares A
  assert.deepEqual(store.getMeta("nftattempt:" + kx), ["0xa", "0xc"], "the record is k+1");
  dryInputs = ["0xb", "0xd"]; await assert.rejects(deliver.deliver(X, kx), /would not spend any coin of the first attempt for this line \(0xa, 0xc\)/, "k+2 = {B, D} shares nothing with k+1: refused");
  assert.equal(sends.length, 2);
});
test("third review R-B: \"Deliver to the order of record\" says what the phone says: the blocks do not prove the order is the buyer's; confirm with the buyer", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8"), I18N = require("../renderer/i18n.js"); for (const c of ["zh", "ru", "uk"]) require("../renderer/i18n/" + c + ".js");
  const warn = "That does not prove this order is the buyer's: a payment's reference can be read while the payment waits to be mined, so a copy made from it can be mined before it. Confirm with the buyer before you send.";
  const help = "An order mined before the payment can still be a copy made from the payment while it waited to be mined, so confirm with the buyer before sending. Nothing else changes: every other check still applies.";
  const phone = fs.readFileSync(path.join(__dirname, "..", "..", "..", "apks", "merchinbox-fix-2026-11-20", "app", "src", "main", "java", "com", "eurobuddha", "merchinbox", "MainActivity.java"), "utf8").replace(/"\s*\+\s*"/g, "");
  assert.ok(phone.includes(warn) && phone.includes(help), "the phone Inbox's own words");
  assert.ok(app.includes(warn) && app.includes(help), "said on the order screen and in the question");
  assert.ok(!/so the payment is this order's|this order came first\./.test(app), "never that the payment is proven to be this order's");
  const keys = Object.keys(I18N.catalog("zh")).filter(k => k.includes(warn) || k.includes(help));
  assert.equal(keys.length, 2);
  for (const c of ["zh", "ru", "uk"]) for (const k of keys) assert.ok(I18N.catalog(c)[k] && I18N.catalog(c)[k] !== k, c);
});
test("re-review P1: a collection that resumes hands no new piece to the node once its payment no longer holds", async () => {
  reset(); coins = [piece("51", 1)];
  const ref = order([{ product: "Herd: complete collection", quantity: 1, nftTokenId: COL, nftBundle: 1 }]), key = keyOf(ref);
  await deliver.deliver(ref, key); assert.equal(transfers.length, 1);
  coins.push(piece("52", 2));   // another piece arrives in the wallet
  const o = store.order(ref); o.paid = false; o.problems = ["another buyer sent an order with the same reference " + ref + ": a payment with it cannot be told apart, so check both orders by hand"]; store.flush();   // main/shop.js unpaid it
  await assert.rejects(deliver.deliver(ref, key), /not yet paid in full: the order is not recorded as paid in full/);
  assert.equal(transfers.length, 1, "no new piece handed over");
});
test("re-review nit: the buyer's address is sent trimmed", async () => {
  reset(); coins = [plain(2)]; const ref = order([{ product: "Zebra", quantity: 1, nftTokenId: NFT }], { buyerPayaddr: "  " + BUYER_ADDR + " " });
  await deliver.deliver(ref, keyOf(ref)); assert.equal(sends[0][0], BUYER_ADDR);
});
test("review O3: coins already being spent are not counted as held", async () => {
  reset(); coins = [plain(1), Object.assign(plain(5), { coinid: "0x" + "62".repeat(32), pending: true })];
  const ref = order([{ product: "Zebra", quantity: 2, nftTokenId: NFT }]);
  await assert.rejects(deliver.deliver(ref, keyOf(ref)), /you hold 1 of token/); assert.deepEqual(sends, []);
});
test("review O4: a wallet read that comes back empty marks nothing delivered until the tip is 3 blocks past the post", async () => {
  reset(); coins = [piece("31", 3)]; const ref = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]), key = keyOf(ref);
  await deliver.deliver(ref, key); coins = [];
  await deliver.sweep(); assert.equal(deliver.state(ref).lines[0].state, "posted", "same tip");
  tip += 2; await deliver.sweep(); assert.equal(deliver.state(ref).lines[0].state, "posted", "an empty read 2 blocks on");
  tip += 1; await deliver.sweep(); assert.equal(deliver.state(ref).lines[0].state, "sent");
});
test("review O5: two lines of one token in one order are two lines; the listing check sums a product's lines (L6) and refuses a collection with its pieces (L1)", () => {
  const lines = deliver.linesOf({ ref: "ORD-X", items: [{ product: "Zebra", quantity: 1, nftTokenId: NFT }, { product: "Zebra", quantity: 1, nftTokenId: NFT }] });
  assert.equal(lines.length, 2); assert.notEqual(lines[0].key, lines[1].key);
  const L = require("../main/shop-listing");
  assert.match(L.check(GALLERY, { currency: "Minima", shipping: "digital", items: [{ product: "Zebra", quantity: 2, unitPrice: "25", nftTokenId: NFT }, { product: "Zebra", quantity: 1, unitPrice: "25", nftTokenId: NFT }] }).problems.join(), /lines together ask for 3, more than you list \(2\)/);
  assert.match(L.check(GALLERY, { currency: "Minima", shipping: "digital", items: [{ product: "Herd: complete collection", quantity: 1, unitPrice: "90", nftTokenId: COL, nftBundle: 1 }, { product: "Herd #3", quantity: 1, unitPrice: "10", nftTokenId: COL, nftStateIdx: 3 }] }).problems.join(), /the complete collection of token .* and for more of the same token/);
});
test("review O6: a .shop is kept only as its own fields, capped; a structure nested 100 000 deep never reaches the store", () => {
  let bomb = []; for (let i = 0; i < 100000; i++) bomb = [bomb];
  const evil = Object.assign(JSON.parse(JSON.stringify(PHONE_SHOP)), { extra: bomb }); evil.products[0].evil = bomb; evil.shipping[0].nested = bomb; delete evil.listingSealed;
  const list = shop.addShop(evil);
  const kept = list[list.length - 1]; assert.equal(kept.extra, undefined); assert.equal(kept.products[0].evil, undefined); assert.equal(kept.shipping[0].nested, undefined); assert.equal(kept.shopName, PHONE_SHOP.shopName);
  store.flush(); const raw = JSON.parse(fs.readFileSync(path.join(DIR, "shop.json"), "utf8")); assert.ok(raw.meta.added_shops.length >= 1, "the store still saves");
  assert.equal(shop.cleanShop(evil).products[0].nftStateIdx, undefined); assert.equal(shop.cleanShop(evil).products[1].nftStateIdx, 3, "every field a shop has is kept");
  shop.removeAddedShop(PHONE_SHOP.shopId, PHONE_SHOP.vendorPublicId);
});
// ---- the Inbox's CSV, enquiries, the buyer's added shops ----
test("Inbox CSV: the phone Inbox's columns; a cell a spreadsheet would run as a formula is written as text", () => {
  const csv = SHOP.csv([{ ref: "ORD-1", status: "PAID", items: [{ product: "Mug", quantity: 2 }, { product: "Tea", quantity: 1 }], amount: "5", currency: "USDT", paid: true, paidAmount: "5", shipping: "Domestic", delivery: "=HYPERLINK(\"x\")", counterparty: BUYER, date: 0 }]);
  const [head, row] = csv.trim().split("\n");
  assert.equal(head, "ref,status,product,total,currency,paid,paidAmount,shipping,delivery,buyerKey,date");
  assert.equal(row, 'ORD-1,PAID,"Mug x2, Tea",5,MxUSD,yes,5,Domestic,"\'=HYPERLINK(""x"")",' + BUYER + ",");
});
test("enquiry: a sealed INQUIRY to the vendor, one thread per vendor kept as a buy order; the vendor keeps every message of a buyer's thread", async () => {
  sealed.length = 0;
  const r = await shop.enquire(Object.assign({}, NFTSHOP), "Is #3 still for sale?");
  assert.match(r.ref, /^INQ-[0-9A-F]{16}$/);
  assert.equal(sealed[0].to, VID); assert.equal(sealed[0].msg.type, "INQUIRY"); assert.equal(sealed[0].msg.message, "Is #3 still for sale?"); assert.equal(sealed[0].msg.shopId, "phone-gallery");
  const o = store.order(r.ref); assert.equal(o.role, "buy"); assert.equal(o.status, "INQUIRY"); assert.equal(o.counterparty, VID);
  await shop.enquire(Object.assign({}, NFTSHOP), "And #4?"); assert.deepEqual(store.chat(r.ref).map(m => m.message), ["Is #3 still for sale?", "And #4?"]);
  await assert.rejects(shop.enquire(Object.assign({}, NFTSHOP), "   "), /Write a message first/);
  // vendor side: the phone Shop sends each message of an enquiry as an INQUIRY with the same ref; all are kept
  store.saveShop({ shopId: "tea", shopName: "Tea", currency: "Minima", tokenid: "0x00", products: [{ id: "p1", name: "Tea", price: "1.5" }], shipping: [] });
  const msgs = [{ type: "INQUIRY", ref: "INQ-0123456789ABCDEF", randomid: "r1", shopId: "tea", message: "hello" }, { type: "INQUIRY", ref: "INQ-0123456789ABCDEF", randomid: "r2", shopId: "tea", message: "anyone there?" }];
  shop._setRunner(async (c) => { if (c === "block") return { status: true, response: { block: "5000" } }; if (c === "getaddress") return { status: true, response: { miniaddress: VENDOR } };
    if (c.startsWith("coins address:" + shop.MINIMERCH)) return { status: true, response: msgs.map((w, i) => ({ coinid: "0xQ" + i, created: 4990 + i, state: { "99": hex(JSON.stringify(Object.assign({ from: BUYER, date: 1 }, w))) } })) };
    return { status: true, response: [] }; });
  await shop.scanOnce();
  assert.equal(store.order("INQ-0123456789ABCDEF").status, "INQUIRY");
  assert.deepEqual(store.chat("INQ-0123456789ABCDEF").map(m => m.message).sort(), ["anyone there?", "hello"], "the follow-up is kept (it was dropped)");
});
test("re-review P2: nothing of a vendor's shop is cut short: a text too long is refused with the reason, a picture too large is removed whole and named", async () => {
  store.saveShop(shop.cleanShop(Object.assign(JSON.parse(JSON.stringify(PHONE_SHOP)), { products: [] })));   // the same payout address as before: not checked again
  const long = JSON.parse(JSON.stringify(PHONE_SHOP)); delete long.listingSealed; long.products[0].description = "d".repeat(2001);
  await assert.rejects(shop.saveShop(long), /product 1 description has 2001 characters, 2000 at most\. Nothing was saved/);
  assert.throws(() => shop.addShop(long), /2000 at most/);
  const many = JSON.parse(JSON.stringify(PHONE_SHOP)); many.products = Array.from({ length: 41 }, (_, i) => ({ id: "p" + i, name: "N" + i, price: "1" }));
  await assert.rejects(shop.saveShop(many), /This shop's products: 41, 40 at most\. Nothing was saved/);
  const big = JSON.parse(JSON.stringify(PHONE_SHOP)); delete big.listingSealed; big.products[1].image = "/9j/" + "A".repeat(400000);
  const saved = await shop.saveShop(big);
  assert.deepEqual(saved.droppedPictures, ["Herd #3"], "named, so the vendor can add it again");
  const kept = store.shop(PHONE_SHOP.shopId);
  assert.equal(kept.products[1].image, undefined, "removed whole: never a cut base64"); assert.equal(kept.products[0].image, JPEG, "the others kept"); assert.equal(kept.droppedPictures, undefined, "the notice is never stored");
  const app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8");
  assert.ok(app.includes('t("Picture too large, removed: re-add it ({names}).", { names: r.dropped.join(", ") })'), "Studio says it");
  store.deleteShop(PHONE_SHOP.shopId);
});
test("review nit: an enquiry or a reply the node refused is not kept as said", async () => {
  sealed.length = 0; const before = Object.keys(store.exportAll().chat).length;
  shop._setRunner(async (c) => { if (c === "getaddress") return { status: true, response: { miniaddress: VENDOR } }; if (c.startsWith("send ")) return { status: false, error: "refused" }; return { status: true, response: [] }; });
  const other = Object.assign({}, NFTSHOP, { vendorPublicId: "0x" + "7C".repeat(32) });
  await assert.rejects(shop.enquire(other, "hello?"), /refused|failed/);
  assert.equal(Object.keys(store.exportAll().chat).length, before, "no chat line"); assert.ok(!store.orders().some(o => o.counterparty === other.vendorPublicId), "no thread");
  const ref = store.orders().find(o => o.ref.startsWith("INQ-")).ref;
  await assert.rejects(shop.reply(ref, "anyone?"), /refused|failed/); assert.equal(Object.keys(store.exportAll().chat).length, before);
  shop._setRunner(async (c) => { if (c === "block") return { status: true, response: { block: "5000" } }; if (c === "getaddress") return { status: true, response: { miniaddress: VENDOR } }; return { status: true, response: [] }; });
});

test("buyer: added shops are kept across restarts, each checked as an imported file", () => {
  const list = shop.addShop(Object.assign({}, NFTSHOP, { products: NFTSHOP.products.map(p => Object.assign({}, p, { image: JPEG })) }));
  assert.equal(list.length, 1); assert.equal(shop.addedShops()[0].products[0].image, DATA);
  shop.addShop(Object.assign({}, NFTSHOP, { shopName: "Phone Gallery 2" })); assert.equal(shop.addedShops().length, 1, "the same shop replaces its older copy");
  assert.throws(() => shop.addShop(Object.assign({}, NFTSHOP, { currency: "Minima", tokenid: MXUSD })), /names another token/);
  store.flush(); const raw = JSON.parse(fs.readFileSync(path.join(DIR, "shop.json"), "utf8"));
  assert.equal(raw.meta.added_shops[0].shopName, "Phone Gallery 2", "on disk");
  shop.removeAddedShop("phone-gallery", VID); assert.deepEqual(shop.addedShops(), []);
});

test("export: one of my shops carries its signed listing (the phone Studio's listingSealed): no pictures, no collections, kind minimall-listing-v1, sealed to my own key", async () => {
  sealed.length = 0;
  const out = await shop.sealListing(JSON.parse(JSON.stringify(PHONE_SHOP)));
  assert.equal(out, "ab"); assert.equal(sealed[0].to, ME);
  const l = sealed[0].msg;
  assert.equal(l.kind, "minimall-listing-v1"); assert.ok(l.signedAt > 0); assert.equal(l.nftCollections, undefined); assert.equal(l.listingSealed, undefined);
  assert.ok(l.products.every(p => p.image === undefined)); assert.equal(l.products[1].nftStateIdx, 3);
  assert.equal(await shop.sealListing(Object.assign({}, PHONE_SHOP, { vendorPublicId: VID })), "", "another vendor's shop is never signed");
  const mainJs = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  assert.match(mainJs, /sealed = await shop\.sealListing\(c\); if \(sealed\) \{ c\.listingSealed = sealed;/);
});

test("Inbox: every reason main/shop-deliver.js gives is listed (renderer/mainsaid.js NFTR_*) and said in zh, ru and uk inside \"Not sent:\"", () => {
  const MS = require("../renderer/mainsaid.js"), I18N = require("../renderer/i18n.js"); for (const c of ["zh", "ru", "uk"]) require("../renderer/i18n/" + c + ".js");
  const src = fs.readFileSync(path.join(__dirname, "..", "main", "shop-deliver.js"), "utf8").replace(/\\"/g, '"'), codes = MS.codes().filter(c => c.startsWith("NFTR_"));
  assert.ok(codes.length >= 25);
  for (const c of codes) for (const piece of MS.template(c).split(/\{\w+\}/).map(x => x.trim()).filter(x => x.length >= 8)) assert.ok(src.includes(piece), c + ": " + piece);
  try { for (const lang of ["zh", "ru", "uk"]) { I18N.set(lang); const out = MS.say("Not sent:\n• this line was already sent\n• the payment is still settling (until block 12)");
    assert.ok(!/Not sent|already sent|still settling/.test(out), lang + ": " + out); assert.ok(out.includes("12")); } } finally { I18N.set("en"); }
});

// ---- the screens ----
test("screens: Pays in is on a shop's first Studio screen (and its last); the Studio has the NFTs tab; the Inbox delivers NFTs and exports CSV", () => {
  const app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8");
  const products = app.slice(app.indexOf("function renderShopProducts(d)"), app.indexOf("function renderShopNftListing"));
  assert.ok(products.includes("${shopPaysIn(d)}"), "the first screen of a shop offers Minima / MxUSD");
  assert.ok(app.slice(app.indexOf("function renderShopDetails(d)")).includes("${shopPaysIn(d)}"));
  assert.match(app, /function shopPaysIn\(d\) \{[^\n]*data-cur="USDT"[^\n]*>MxUSD</, "MxUSD on the label, USDT on the wire");
  assert.ok(products.includes('tab("nfts"'), "Products | NFTs");
  assert.ok(app.includes("api.nftList()") && app.includes("function renderShopCollection(") && app.includes('id="sdBundle"') && app.includes('id="sdPriceEach"'));
  assert.ok(app.includes("api.shopNftSend(ref, l.key)") && app.includes("api.shopCsv()") && app.includes("api.shopEnquire(") && app.includes("api.shopAdded()"));
  const preload = fs.readFileSync(path.join(__dirname, "..", "main", "preload.js"), "utf8"), mainJs = fs.readFileSync(path.join(__dirname, "..", "main", "main.js"), "utf8");
  for (const ch of ["shopAdded", "shopAddShop", "shopRemoveAdded", "shopEnquire", "shopNftState", "shopNftSend", "shopNftNotSent", "shopNftAuto", "shopCsv"]) {
    assert.ok(preload.includes(ch + ": "), "preload " + ch); assert.ok(mainJs.includes('"mcd:' + ch + '"'), "main " + ch);
  }
  // 0.20.43 (audit): changed on purpose. miniMall frozen stops every delivery here; an NFTwallet freeze stops StateNFT pieces only,
  // inside main/nftwallet.js move itself (a plain NFT is shop.sendPayment, never the mint engine)
  assert.match(mainJs, /mcd:shopNftSend", \(_e, ref, key\) => \{ requireRunning\(\); if \(freeze\.isFrozen\("minimall"\) \|\| node\.walletCheck\?\.held\)/, "no delivery with the node down or miniMall frozen");
  assert.ok(mainJs.includes('freeze.isFrozen(caller || "nftwallet")') && mainJs.includes('nftCaller.run("atelier",fn'), "background delivery uses NFTwallet; Atelier checks its own freeze");
  assert.match(mainJs, /require\("\.\/nftwallet"\)\.setFrozenCheck\(nftCallerFrozen\)/, "an NFTwallet freeze is a barrier inside move");
});

// ---- review of d7f6c1f (0.20.42): findings 1, 2 and 3 ----
test("review 1: a \"submitting\" that cannot be saved is \"notsent\" (txnpost was never called): the distribution batch pauses instead of waiting forever, and a resume pays once with the same coin", async () => {
  const W = "0x" + "B6".repeat(32), n = journalNode(W, null), COIN = "0x" + "C6".repeat(32), dest = "0x" + "3C".repeat(32);
  n.coin = { coinid: COIN, tokenid: "0x00", amount: "5", tokenamount: "5", age: "9", state: [] };
  n.tx = () => ({ transactionid: "0x" + "76".repeat(32), inputs: [{ coinid: COIN, tokenid: "0x00" }],
    outputs: [{ coinid: "0x" + "72".repeat(32), address: dest, tokenid: "0x00", amount: "1" }, { coinid: "0x" + "73".repeat(32), address: dest, tokenid: "0x00", amount: "4" }] });
  fs.rmSync(path.join(DIR, "nftwallet", W + ".json"), { force: true });
  let armed = false, once = true; const rename = fs.renameSync, cmd = n.cmd;
  n.cmd = async (c) => { if (once && c.startsWith("txncheck")) { once = false; armed = true; } return cmd(c); };   // the first batch's next save is the one of "submitting"
  fs.renameSync = function (a, b) { if (armed && String(b).endsWith(W + ".json")) { armed = false; throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); } return rename.apply(this, arguments); };
  try {
    const m = restart(n), file = () => JSON.parse(fs.readFileSync(path.join(DIR, "nftwallet", W + ".json"), "utf8"));
    const { job } = await m.coins.distribute(W, { recipients: [BUYER_ADDR], tokenid: "0x00", per: "1" });
    await m.jobs.tick();
    assert.equal(n.posts, 0); assert.equal(n.store.size, 0, "its txn is deleted");
    assert.deepEqual(file().payments.map((p) => p.status), ["notsent"], "never posted: not left \"submitting\"");
    await m.jobs.tick();
    assert.deepEqual([file().distributions[0].status, file().distributions[0].error], ["paused", "The last batch was not sent. Resume to send it again."]);
    await m.jobs.recover(W, job, "resume"); await m.jobs.tick();
    assert.equal(n.posts, 1, "paid once");
    assert.deepEqual(n.cmds.filter((c) => c.startsWith("txninput")).map((c) => c.split(" coinid:")[1]), [COIN, COIN], "with the same coin");
  } finally { fs.renameSync = rename; }
});
test("review 3: a txndelete with no node reply (an RPC timeout) leaves the \"building\" row for a retry; the node's own reply, deleted or not found, counts", async () => {
  const W = "0x" + "B7".repeat(32), n = nftNode(W, "txnsign");
  let m = restart(n);
  const id = await stops(n, m.wallet.transfer(PIECE, BUYER_ADDR, W));
  const cmd = n.cmd; let answer = () => { throw new Error("RPC timeout"); };   // rpc.js: no .code, no .notSent
  n.cmd = async (c) => (c.startsWith("txndelete") ? answer() : cmd(c));
  m = restart(n);
  assert.equal(await m.jobs.cleanBuilt(), 0);
  assert.deepEqual(n.journal().map((p) => [p.status, !!p.txnDeleted]), [["building", false]], "a timeout is not a reply");
  assert.equal((await m.wallet.list())[0].pending, true);
  answer = () => { throw Object.assign(new Error("Transaction not found"), { answered: true }); };   // the node said so (webwallet.checkedCommand, status false)
  assert.equal(await m.jobs.cleanBuilt(), 1);
  assert.deepEqual(n.journal().map((p) => [p.status, p.txnDeleted]), [["notsent", true]]);
  assert.equal(n.store.has(id), true, "the stand-in kept it: only the reply was read"); assert.equal(n.posts, 0);
  // webwallet.checkedCommand marks a node reply, and only that
  const wp = require.resolve("../main/webwallet"), stand = require.cache[wp]; delete require.cache[wp];
  try {
    const ww = require("../main/webwallet"), why = async (r) => { ww._setRunner(r); try { await ww.checkedCommand("txndelete id:" + id); return "resolved"; } catch (e) { return [e.message, e.answered]; } };
    assert.deepEqual(await why(async () => ({ status: false, error: "Transaction not found" })), ["Transaction not found", true]);
    assert.deepEqual(await why(async () => { throw new Error("RPC timeout"); }), ["RPC timeout", undefined]);
    assert.deepEqual(await why(async () => null), ["Could not read the node reply", false]);
    assert.deepEqual(await why(async () => ({ status: true, response: { deleted: true } })), "resolved");
  } finally { require.cache[wp] = stand; }
});
test("review 2: a transfer that may have gone holds its coin until it is known dead (txn deleted, 12 blocks and 10 minutes after the post, the coin unspent and out of the mempool); then the shop line can be marked not sent and a resend moves the same coin once", async () => {
  const n = nftNode(ME, null), PIECE3 = "0x" + "E3".repeat(32);
  n.coin = { coinid: PIECE3, tokenid: COL, token: { decimals: 0, script: STATE_SCRIPT }, tokenamount: "1", amount: "1", age: "9", state: [{ port: 0, data: "3" }], miniaddress: "Mx0" };
  n.tx = () => ({ transactionid: "0x" + "75".repeat(32), inputs: [{ coinid: PIECE3 }], outputs: [{ coinid: "0x" + "78".repeat(32), address: "0x" + "3C".repeat(32), tokenid: COL, tokenamount: "1" }] });
  let m = restart(n);
  // after this test the Inbox's node-facing parts are the real NFTwallet's: it is the last test of the file
  deliver.setDeps({ list: () => m.wallet.list(), transfer: (c, to, id) => m.wallet.transfer(c, to, id) });
  reset();
  const ref = order([{ product: "Herd #3", quantity: 1, nftTokenId: COL, nftStateIdx: 3 }]), key = keyOf(ref);
  n.postFails = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true });
  assert.deepEqual(n.journal().map((p) => p.status), ["unknown"]);
  await assert.rejects(deliver.notSent(ref, key), /Nothing here may have been sent/, "held: it may have gone");
  m = restart(n);
  await m.jobs.tick();   // its txn deleted (the node answered), the tip first seen after the post
  assert.deepEqual(n.journal().map((p) => [p.status, p.txnDeleted, p.postedBlock]), [["unknown", true, 1000]]);
  n.tip = 1011; await m.jobs.tick();
  const now = Date.now; Date.now = () => now() + 11 * 60 * 1000;
  try {
    await m.jobs.tick(); assert.equal(n.journal()[0].status, "unknown", "11 blocks: not yet");
    n.tip = 1012; const coin = n.coin; n.coin = null; await m.jobs.tick();
    assert.equal(n.journal()[0].status, "unknown", "a coin spent or being spent (not listed with checkmempool:true) stays held");
    n.coin = coin; await m.jobs.tick();
  } finally { Date.now = now; }
  assert.deepEqual(n.journal().map((p) => p.status), ["notsent"], "known dead: the coin is free");
  assert.ok(n.cmds.includes("coins relevant:true checkmempool:true coinid:" + PIECE3));
  assert.deepEqual(await deliver.notSent(ref, key), { ok: true });
  assert.deepEqual(await deliver.deliver(ref, key), { posted: true });
  assert.equal(n.posts, 1, "sent once");
  assert.deepEqual(n.cmds.filter((c) => c.startsWith("txninput")).map((c) => c.split(" coinid:")[1]), [PIECE3, PIECE3], "the resend moves the same coin: at most one can land");
});

// ---- review of 0518dba (0.20.42): R1 (a resumed batch spends the coins of the batch that did not go) and O1 (a resume never reuses a stale "waiting") ----
const W_ADDR = "0x" + "3C".repeat(32), cash = (id, amount) => ({ coinid: id, tokenid: "0x00", amount, tokenamount: amount, age: "9", state: [], address: W_ADDR });
/** The stand-in node's txn as its txninput / txnoutput commands built it. */
function builtTx(n, id) {
  const of = (verb) => n.cmds.filter((c) => c.startsWith(verb + " id:" + id + " "));
  return { transactionid: "0x" + require("crypto").createHash("sha256").update(id).digest("hex").toUpperCase(),
    inputs: of("txninput").map((c) => ({ coinid: c.split(" coinid:")[1], tokenid: "0x00" })),
    outputs: of("txnoutput").map((c, i) => ({ coinid: "0x" + require("crypto").createHash("sha256").update(id + ":" + i).digest("hex").toUpperCase(),
      address: /address:(\S+)/.exec(c)[1], amount: /amount:(\S+)/.exec(c)[1], tokenid: /tokenid:(\S+)/.exec(c)[1] })) };
}
/** A distribution whose first batch was posted with no answer ("unknown", the job "waiting"). */
async function unansweredBatch(W, coins, recipients) {
  const n = journalNode(W, null); n.coins = coins; n.tx = (id) => builtTx(n, id);
  fs.rmSync(path.join(DIR, "nftwallet", W + ".json"), { force: true });
  const m = restart(n), { job } = await m.coins.distribute(W, { recipients, tokenid: "0x00", per: "1" });
  n.postFails = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  await m.jobs.tick();
  const file = () => JSON.parse(fs.readFileSync(path.join(DIR, "nftwallet", W + ".json"), "utf8"));
  assert.deepEqual([file().payments.map((p) => p.status), file().distributions[0].status], [["unknown"], "waiting"]);
  return { n, m, job, file, inputs: () => n.cmds.filter((c) => c.startsWith("txninput")).map((c) => c.split(" coinid:")[1]) };
}
/** releaseDead: the txn deleted and the tip noted, then 12 blocks and 11 minutes later the batch is known dead. */
async function letDie(n, m) {
  await m.jobs.tick(); n.tip += 12;
  const now = Date.now; Date.now = () => now() + 11 * 60 * 1000;
  try { await m.jobs.tick(); } finally { Date.now = now; }
}
test("review R1: a batch released as known dead is pinned to its own coins: the resume spends A again, never a larger coin B that arrived later", async () => {
  const W = "0x" + "C1".repeat(32), A = "0x" + "A1".repeat(32), B = "0x" + "B1".repeat(32);
  const { n, m, job, file, inputs } = await unansweredBatch(W, [cash(A, "5")], [BUYER_ADDR]);
  await letDie(n, m);
  assert.deepEqual([file().payments[0].status, file().distributions[0].status], ["notsent", "paused"]);
  n.coins = [cash(A, "5"), cash(B, "50")];   // B arrives late; the first txpow on A may still sit with a peer
  await m.jobs.recover(W, job, "resume"); await m.jobs.tick();
  assert.deepEqual(inputs(), [A, A], "the resend spends A again: at most one of the two can land");
  assert.equal(n.posts, 1); assert.deepEqual(file().distributions[0].inputs, [A]);
});
test("review R1: when the dead batch's coin is gone (its txpow landed after all), the resume refuses and stays paused", async () => {
  const W = "0x" + "C4".repeat(32), A = "0x" + "A4".repeat(32), B = "0x" + "B4".repeat(32);
  const { n, m, job, file } = await unansweredBatch(W, [cash(A, "5")], [BUYER_ADDR]);
  await letDie(n, m);
  n.coins = [cash(B, "50")];
  await m.jobs.recover(W, job, "resume"); await m.jobs.tick();
  assert.equal(n.posts, 0, "nothing built from B");
  assert.deepEqual([file().distributions[0].status, file().distributions[0].error], ["paused", "A selected coin is unavailable."]);
});
test("review O1: a stop while waiting, a resume, a known-dead pause and a resume: the batch is sent again (no stale \"waiting\" to loop on)", async () => {
  const W = "0x" + "C2".repeat(32), A = "0x" + "A2".repeat(32);
  const { n, m, job, file, inputs } = await unansweredBatch(W, [cash(A, "5")], [BUYER_ADDR]);
  await m.jobs.recover(W, job, "stop"); await m.jobs.recover(W, job, "resume");
  assert.equal(file().distributions[0].status, "waiting");
  await letDie(n, m); assert.equal(file().distributions[0].status, "paused");
  await m.jobs.recover(W, job, "resume"); await m.jobs.tick();
  assert.equal(n.posts, 1, "sent again, not paused again"); assert.equal(file().distributions[0].status, "waiting"); assert.deepEqual(inputs(), [A, A]);
  assert.equal(file().distributions[0].previous, undefined, "used once");
});
test("review O1: a batch that fails before txnpost after a stop and resume is paused, and a resume sends it: no batch is skipped", async () => {
  const W = "0x" + "C3".repeat(32), A = "0x" + "A3".repeat(32), recipients = Array(15).fill(BUYER_ADDR);
  const n = journalNode(W, null); n.coins = [cash(A, "20")]; n.tx = (id) => builtTx(n, id);
  const cmd = n.cmd; let invalid = false;
  n.cmd = async (c) => (invalid && c.startsWith("txncheck") ? { validtransaction: false } : cmd(c));   // before restart(): the stand-in binds n.cmd there
  fs.rmSync(path.join(DIR, "nftwallet", W + ".json"), { force: true });
  const m = restart(n), { job } = await m.coins.distribute(W, { recipients, tokenid: "0x00", per: "1" });
  const file = () => JSON.parse(fs.readFileSync(path.join(DIR, "nftwallet", W + ".json"), "utf8"));
  await m.jobs.tick(); assert.equal(n.posts, 1, "batch 1 (14)");
  await m.jobs.recover(W, job, "stop"); await m.jobs.recover(W, job, "resume");   // waiting again
  const first = file().payments[0], change = first.outputs[first.change];
  n.coins = [cash(change.coinid, change.amount)];   // batch 1 landed: A spent, its change confirmed
  invalid = true; await m.jobs.tick();
  assert.deepEqual([file().distributions[0].status, file().distributions[0].next, n.posts], ["paused", 14, 1], "batch 2 failed before txnpost");
  invalid = false;
  await m.jobs.recover(W, job, "resume"); await m.jobs.tick();
  assert.equal(n.posts, 2, "batch 2 is sent, not counted as done"); assert.deepEqual([file().distributions[0].status, file().distributions[0].next], ["waiting", 14]);
  assert.equal(n.cmds.filter((c) => c.startsWith("txnoutput") && c.includes(" amount:1 ")).length, 14 + 1 + 1, "15 recipients paid once each (batch 2 built twice, posted once)");
});
test("review O2: a row released as known dead is shown on the Coins page with its coins in full, in every language", () => {
  const I18N = require("../renderer/i18n.js"); for (const c of ["zh", "ru", "uk"]) require("../renderer/i18n/" + c + ".js");
  const src = fs.readFileSync(path.join(__dirname, "..", "renderer", "companion-wallets.js"), "utf8"), K = "Not sent, and known not to have gone: its coins are free again. To send it again, use these exact coins:";
  assert.ok(src.includes('jobs.payments.filter(p=>p.deadAt && Array.isArray(p.inputs))') && src.includes('t("' + K + '")') && src.includes("code.textContent=id;") && src.includes("b.onclick=()=>copy(id)"), "the full coin id, copyable");
  for (const c of ["zh", "ru", "uk"]) assert.ok(typeof I18N.catalog(c)[K] === "string" && I18N.catalog(c)[K] !== K, c);
});
