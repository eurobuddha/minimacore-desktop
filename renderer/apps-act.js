/*
 * apps-act.js: what the tray apps' screens ASK of the main process (Phase 5a, 0.19.108+).
 *
 * The screens of ETH Wallet, Minima Vestr, miniMall and the Web Wallet were rebuilt to look like their originals in
 * Pandamonium. Their money did not move: every call that can spend, sign or reveal a key is made here, in one small
 * function per action, so a test can run it against a recording window.mcd and compare the calls and their arguments
 * with what the screens they replaced sent (scripts/apps-money.test.cjs). No DOM in this file.
 */
if (typeof I18N === "undefined" && typeof require === "function") require("./i18n.js");   // loaded by a test or the main process: the same t(), th(), tr() the window has
(function (root, make) { if (typeof module === "object" && module.exports) module.exports = make(); else root.AppsAct = make(); })(this, function () {
  "use strict";
  // What the main process answered, for the screen: Electron's "Error invoking remote method …" wrapper taken off, then said in the
  // app's language when it is one of main's listed sentences (renderer/mainsaid.js). raw: the English as main said it, for a decision.
  var said = typeof MainSaid !== "undefined" ? MainSaid : typeof require === "function" ? require("./mainsaid.js") : null;
  var errOf = function (e) { var raw = String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""); return { err: said ? said.say(raw) : raw, raw: raw }; };
  var text = function (v) { return String(v == null ? "" : v).trim(); };

  // ---- ETH Wallet (main/ethwallet.js, the AtomiX engine's Ethereum code) ----
  var EXPORT_PHRASE = "SHOW KEY";
  var eth = {
    EXPORT_PHRASE: EXPORT_PHRASE,
    max: function (api, asset) { return api.ewSendMax(asset).catch(function () { return null; }); },
    /** The review of a send. → { err } or the main process's answer with the trimmed `to` and `amt` the send will carry. */
    review: function (api, own, asset, to, amt) {
      to = text(to); amt = text(amt);
      if (own && to && to.toLowerCase() === String(own).toLowerCase()) return Promise.resolve({ err: I18N.t("That's your own address") });
      return api.ewSendReview(asset, to, amt).then(function (r) { return r && !r.err ? Object.assign({}, r, { to: to, amt: amt }) : (r || { err: I18N.t("No answer") }); }, errOf);
    },
    send: function (api, asset, to, amt, tier, confirmRepeat) { return (confirmRepeat == null ? api.ewSend(asset, to, amt, tier) : api.ewSend(asset, to, amt, tier, confirmRepeat)).catch(errOf); },   // confirmRepeat (0.20.06): a repeat confirmed against that transaction
    addToken: function (api, addr) { return api.ewAddToken(text(addr)).catch(errOf); },
    removeToken: function (api, addr) { return api.ewRemoveToken(addr).catch(function () {}); },
    setRpc: function (api, url) { return api.ewSetRpc(text(url)).catch(errOf); },
    /** The key leaves the main process only after the typed phrase (checked again there) and, where the system offers one, its own prompt. */
    exportKey: function (api, typed) {
      if (text(typed) !== EXPORT_PHRASE) return Promise.resolve({ err: I18N.t("Type {exportphrase} exactly to continue.", { exportphrase: EXPORT_PHRASE }) });
      return api.ewExportKey(text(typed)).then(function (r) { return r && r.key ? { key: r.key, system: r.system === true } : { err: I18N.t("No key yet") }; }, errOf);
    }
  };

  // ---- Minima Vestr (main/vestr.js) ----
  // No fee is sent as "" (0.19.109). The screens before sent "0", which main/vestr.js has refused since 0.16.97 ("Invalid
  // burn amount": its amount check wants a figure above zero), so a collect or a create with the fee left alone failed.
  var fee = function (v) { v = text(v); return /^0*(\.0*)?$/.test(v) ? "" : v; };
  var vestr = {
    /** What stops a create before anything is asked of the node, in the original's words and order; "" = nothing. */
    createProblem: function (f, now) {
      if (!text(f.beneficiary)) return I18N.t("Enter a valid withdrawal address.");
      if (!/^\d+(\.\d+)?$/.test(text(f.amount))) return I18N.t("Enter a valid amount.");
      if (!(Number(text(f.amount)) > 0)) return I18N.t("Amount must be greater than zero.");
      if (!isFinite(f.startMs)) return I18N.t("Pick a start date.");
      if (!isFinite(f.endMs)) return I18N.t("Pick an end date.");
      if (!(f.startMs > now)) return I18N.t("Start must be in the future.");
      if (!(f.endMs > f.startMs)) return I18N.t("End must be after the start.");
      return "";
    },
    /** The review (the beneficiary whole: this covenant has no cancel), then the one call. → { ok } | { cancelled } | { err }. */
    create: function (api, ui, f, tokenName, graceName) {
      // graceName: the English period name (what a contract records); translated only in the review text below, where it is shown
      var opts = { tokenid: f.tokenid, amount: text(f.amount), beneficiary: text(f.beneficiary), startMs: f.startMs, endMs: f.endMs,
        graceHours: Number(f.graceHours) || 0, burn: fee(f.burn), password: f.password || "" };
      return ui.confirm(I18N.t("Create vesting contract?"), I18N.t("Lock {amount} {tokenName}\n\nWithdrawal address\n{beneficiary}\n\nCollection: {graceName}, from start to end.\nCheck the address above character by character. This cannot be cancelled.", { amount: opts.amount, tokenName: tokenName, beneficiary: opts.beneficiary, graceName: I18N.t(graceName) }), I18N.t("Lock funds"), false).then(function (yes) {
        if (!yes) return { cancelled: true };
        return api.vestrCreate(opts).then(function () { return { ok: true }; }, errOf);
      });
    },
    collect: function (api, coinid, typed) { return api.vestrCollect(coinid, fee(typed)).then(function (r) { return r || { ok: true }; }, errOf); }
  };

  // ---- miniMall (main/shop.js) ----
  // The figures an order carries are built exactly as the screens before built them (six decimals, as the phone apps send).
  var MXUSD = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90", MINIMA = "0x00";
  // A price, a fee: digits, at most one point with digits after it, at most 44 decimals (Minima's own limit). No sign, no exponent, no hex.
  var plain = function (v) { return (typeof v === "string" || typeof v === "number") && /^\d{1,30}(\.\d{1,44})?$/.test(String(v)); };
  var decimals = function (v) { var i = v.indexOf("."); return i < 0 ? 0 : v.length - i - 1; };
  var units = function (v, dp) { var i = v.indexOf("."), whole = i < 0 ? v : v.slice(0, i), frac = i < 0 ? "" : v.slice(i + 1); return BigInt(whole + frac.padEnd(dp, "0")); };
  var figure = function (n, dp) { var t = n.toString().padStart(dp + 1, "0"); return t.slice(0, -dp) + "." + t.slice(-dp); };
  var shop = {
    /** The label of a shop's currency: the wire value "USDT" is MxUSD on Minima. */
    cur: function (c) { return /^(usdt|mxusdt)$/i.test(String(c)) ? "MxUSD" : String(c == null ? "" : c); },
    slug: function (s) { return String(s || "shop").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "shop"; },
    /** The three delivery methods. Their labels are WIRE values: saved in the .shop, sent in an order and sent back by buyers,
     *  so they stay English (as every other app writes them) and are translated only where shown (shipName). */
    standardShipping: function () { return [{ id: "digital", label: I18N.N_("Digital"), fee: "0" }, { id: "domestic", label: I18N.N_("Domestic"), fee: "0" }, { id: "international", label: I18N.N_("International"), fee: "0" }]; },
    /** A delivery method's label as shown: one of the three standard English labels in the app's language; a vendor's own as written. */
    shipName: function (label) { label = String(label == null ? "" : label); var std = { digital: "Digital", domestic: "Domestic", international: "International" };
      if (Object.hasOwn(std, label)) label = std[label];   // an order names its method by id since 0.20.42: the standard ids are shown as their labels
      return label === "Digital" || label === "Domestic" || label === "International" ? I18N.t(label) : label; },
    normalizeShipping: function (list) { var by = {}; (list || []).forEach(function (s) { if (s && s.id) by[s.id] = s; }); return shop.standardShipping().map(function (std) { return { id: std.id, label: std.label, fee: std.id === "digital" ? "0" : String((by[std.id] && by[std.id].fee) || "0") }; }); },
    shipOf: function (s, shipId) { if (!s || !s.shipping || !s.shipping.length) return null; return s.shipping.find(function (x) { return x.id === shipId; }) || s.shipping[0]; },
    /** The token a shop is paid in, from its CURRENCY alone (0.19.118). A .shop file is the vendor's: one that says "Minima" and
     *  carries another token's id would have a buyer pay that token under the Minima label. → { tokenid, name } | { err }. */
    token: function (s) {
      var c = String(s && s.currency == null ? "" : s && s.currency), t = /^minima$/i.test(c) ? MINIMA : /^(usdt|mxusdt)$/i.test(c) ? MXUSD : "";
      if (!t) return { err: I18N.t("This shop asks to be paid in \"{c}\". This app pays shops in Minima or MxUSD only.", { c: c.slice(0, 40) }) };
      var given = s.tokenid == null || s.tokenid === "" ? "" : String(s.tokenid);
      if (given && given.toLowerCase() !== t.toLowerCase()) return { err: I18N.t("This shop says it is paid in {c} but names another token ({given}). Nothing was sent. Ask the vendor for a corrected .shop file.", { c: shop.cur(c), given: given.slice(0, 80) }) };
      return { tokenid: t, name: t === MINIMA ? "Minima" : "MxUSD" };
    },
    /** A product picture from a .shop: an inline picture or nothing. Any other URL (file://host/… opens an SMB connection on Windows) is no picture. */
    image: function (src) { return typeof src === "string" && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\/]+=*$/.test(src) ? src : ""; },
    /** A picture as a .shop carries it (0.20.42): the phone's Studio writes BARE base64 (a JPEG), this app wrote an inline data: URL.
     *  Either becomes an inline picture (its type read from its first bytes) or nothing; then image() decides as before. */
    imageIn: function (src) {
      if (typeof src !== "string" || /^data:/.test(src) || !/^[A-Za-z0-9+\/]{16,}=*$/.test(src)) return shop.image(src);
      var type = /^\/9j\//.test(src) ? "jpeg" : /^iVBORw0KGgo/.test(src) ? "png" : /^R0lGOD/.test(src) ? "gif" : /^UklGR/.test(src) ? "webp" : "";
      return type ? shop.image("data:image/" + type + ";base64," + src) : "";
    },
    /** A picture as a .shop is WRITTEN (0.20.42): bare base64, which the phone's miniMall decodes (it cannot read a data: URL). */
    imageOut: function (src) { var ok = shop.image(src); return ok ? ok.slice(ok.indexOf(",") + 1) : ""; },
    /** The text of an exported .shop: the saved shop with every picture as the phone reads it. */
    exportJson: function (cfg) {
      var c = JSON.parse(JSON.stringify(cfg));
      (c.products || []).forEach(function (p) { if (p && typeof p === "object" && p.image != null) p.image = shop.imageOut(p.image); });
      (c.nftCollections || []).forEach(function (k) { if (k && typeof k === "object" && k.icon != null) k.icon = shop.imageOut(k.icon); });
      return JSON.stringify(c, null, 2);
    },
    /** A listing that is an NFT (the phone Studio's schema v3): it names the token it sells. */
    isNft: function (p) { return !!(p && typeof p.nftTokenId === "string" && /^0x[0-9A-Fa-f]{64}$/.test(p.nftTokenId)); },
    /** The edition chip a listing shows, as the phone's Shop draws it. */
    nftChip: function (p) {
      if (!shop.isNft(p)) return "";
      var pieces = Number(p.nftPieces) || 0, idx = Number(p.nftStateIdx) || 0, supply = Number(p.nftSupply) || 0;
      if (Number(p.nftBundle) > 0) return pieces > 0 ? I18N.t("◈ complete collection · {n} pieces", { n: pieces }) : I18N.t("◈ complete collection");
      if (idx > 0) return supply > 0 ? "◈ #" + idx + " / " + supply : "◈ #" + idx;
      if (supply === 1 || (!supply && Number(p.maxUnits) === 1)) return I18N.t("◈ 1 of 1");
      return I18N.t("◈ {n} editions", { n: supply || Number(p.maxUnits) || 1 });
    },
    /** A cart that holds only NFTs: delivered on-chain to the buyer's own address, so no postal address is asked for. */
    nftOnly: function (s, cart) {
      var any = false;
      for (var i = 0; i < ((s && s.products) || []).length; i++) { var p = s.products[i]; if (!cart[p.id]) continue; if (!shop.isNft(p)) return false; any = true; }
      return any;
    },
    /** What is wrong with a shop, before it is opened, saved or ordered from; "" = nothing. */
    problem: function (s) {
      if (!s || typeof s !== "object" || !s.shopName || !Array.isArray(s.products)) return I18N.t("That doesn't look like a valid .shop file.");
      var t = shop.token(s); if (t.err) return t.err;
      for (var i = 0; i < s.products.length; i++) {
        var p = s.products[i] || {};
        if (!plain(p.price)) return I18N.t("The price of \"") + String(p.name).slice(0, 60) + "\" is not a plain number (" + String(p.price).slice(0, 40) + ").";
        if (p.maxUnits != null && p.maxUnits !== "" && !/^[1-9]\d{0,8}$/.test(String(p.maxUnits))) return I18N.t("The stock of \"") + String(p.name).slice(0, 60) + "\" is not a whole number above zero.";
      }
      var sh = s.shipping || [];
      if (!Array.isArray(sh)) return I18N.t("This shop's delivery methods cannot be read.");
      for (var j = 0; j < sh.length; j++) if (!sh[j] || !plain(sh[j].fee == null || sh[j].fee === "" ? "0" : sh[j].fee)) return I18N.t("The fee of the delivery method \"") + String(sh[j] && sh[j].label).slice(0, 60) + "\" is not a plain number.";
      return "";
    },
    /** The lines and totals of a cart, in whole units of the smallest decimal in play (BigInt; never a floating-point number).
     *  Six decimals at least, as this app has always sent; more only when a price has more (the exact figure, as the phone
     *  sends it: nothing is rounded and nothing needs cutting). shipId "none": the items alone. → { items, itemsTotal, fee, total } | { err }. */
    totals: function (s, cart, shipId) {
      var why = shop.problem(s); if (why) return { err: why };
      var ship = shipId === "none" ? null : shop.shipOf(s, shipId), fee = ship ? String(ship.fee == null || ship.fee === "" ? "0" : ship.fee) : "0";
      var lines = [], dp = Math.max(6, decimals(fee));
      for (var i = 0; i < s.products.length; i++) {
        var p = s.products[i], q = cart[p.id];
        if (!q) continue;
        if (!Number.isSafeInteger(q) || q < 1) return { err: I18N.t("The quantity of \"") + String(p.name).slice(0, 60) + "\" is not a whole number above zero." };
        lines.push([p, q]); dp = Math.max(dp, decimals(String(p.price)));
      }
      var sum = 0n, items = lines.map(function (l) { var line = units(String(l[0].price), dp) * BigInt(l[1]); sum += line; var it = { product: l[0].name, quantity: l[1], unitPrice: String(l[0].price), lineTotal: figure(line, dp) };
        // an NFT line names its token, and a piece its edition or the whole collection (0.20.42, the phone Shop's order line): the vendor's
        // listing check matches on them, and the vendor's Inbox sends exactly that token to the buyer
        if (shop.isNft(l[0])) { it.nftTokenId = l[0].nftTokenId; if (Number(l[0].nftStateIdx) > 0) it.nftStateIdx = Number(l[0].nftStateIdx); if (Number(l[0].nftBundle) > 0) it.nftBundle = 1; }
        return it; });
      return { items: items, itemsTotal: figure(sum, dp), fee: figure(units(fee, dp), dp), total: figure(sum + units(fee, dp), dp), zero: sum + units(fee, dp) === 0n };
    },
    cartTotal: function (s, cart, shipId) { return shop.totals(s, cart, shipId).total || "0.000000"; },
    orderItems: function (s, cart) { return shop.totals(s, cart, "none").items || []; },
    /** Checkout. ui.confirm(title, text) -> bool (the original's "Pay …?" question, then what is sent, to whom and in which token, each whole
     *  on its own line). The amount shown is the string that is sent. → { ref, payError } | { cancelled } | { err[, refused] }. */
    place: function (api, ui, s, cart, shipId, delivery, note) {
      // an NFT-only cart (0.20.42, as the phone Shop): delivered on-chain to this node's own address, which the order carries; the shop's
      // Digital row is its delivery method (none when the shop lists none) and no postal address is asked for
      var nftOnly = shop.nftOnly(s || {}, cart), digital = nftOnly ? ((s.shipping || []).find(function (x) { return x && x.id === "digital"; }) || null) : null;
      if (nftOnly && (s.shipping || []).length && !digital) return Promise.resolve({ err: I18N.t("This shop has no Digital delivery for NFTs. Ask the vendor for a corrected .shop file."), refused: true });
      var t = shop.totals(s || {}, cart, nftOnly ? (digital ? digital.id : "none") : shipId);
      if (t.err) return Promise.resolve({ err: t.err, refused: true });
      if (!t.items.length) return Promise.resolve({ err: I18N.t("Cart is empty."), refused: true });
      delivery = text(delivery); note = text(note);
      if (!delivery && !nftOnly) return Promise.resolve({ err: I18N.t("Add a delivery address."), refused: true });
      if (t.zero) return Promise.resolve({ err: I18N.t("The total is zero. Nothing was sent."), refused: true });
      var ship = nftOnly ? digital : shop.shipOf(s, shipId), total = t.total, tok = shop.token(s), cur = tok.name;
      return Promise.resolve(ui.confirm(I18N.t("Pay {total} {cur}?", { total: total, cur: cur }), I18N.t("This sends your encrypted order to {shopName} and pays {total} {cur}. Payment is final.\n\nAmount sent\n{total2}\n\nToken: {cur2}\n{tokenid}\n\nVendor's payment address\n{vendorAddress}", { shopName: s.shopName, total: total, cur: cur, total2: total, cur2: cur, tokenid: tok.tokenid, vendorAddress: String(s.vendorAddress) }))).then(function (yes) {
        if (!yes) return { cancelled: true };
        if (ui.busy) ui.busy();
        // the delivery method by its ID (0.20.42), as the phone Shop sends it: the phone Inbox (0.5.67) matches a method by id only, so an
        // order naming its label landed UNCHECKED there; every desktop vendor (main/shop-listing.js) reads an id or a label
        return api.shopPlaceOrder(s, t.items, total, nftOnly ? "digital" : ship ? String(ship.id) : "", delivery, note).catch(errOf);
      });
    },
    /** Retry after a payment the node refused (0.19.241): the same "Pay …?" review as checkout, from the order as stored (the
     *  amount, the token's name and whole id, the vendor's whole address), and only a yes reaches the main process. The main
     *  process pays only an order marked "unpaid" with nothing in flight. → { ok } | { cancelled } | { err[, refused] }. */
    retryPay: function (api, ui, o) {
      var tok = shop.token(o || {}); if (tok.err) return Promise.resolve({ err: tok.err, refused: true });
      if (!o.vendorAddress) return Promise.resolve({ err: I18N.t("Missing vendor address for retry."), refused: true });
      return Promise.resolve(ui.confirm(I18N.t("Pay {total} {cur}?", { total: String(o.amount), cur: tok.name }), I18N.t("This pays order {ref} to {shopName} again: the first payment was refused by the node. Payment is final.\n\nAmount sent\n{total}\n\nToken: {cur}\n{tokenid}\n\nVendor's payment address\n{vendorAddress}",
        { ref: String(o.ref), shopName: String(o.shopName || ""), total: String(o.amount), cur: tok.name, tokenid: tok.tokenid, vendorAddress: String(o.vendorAddress) }), I18N.t("Pay"))).then(function (yes) {
        if (!yes) return { cancelled: true };
        return api.shopRetryPay(o.ref).then(function () { return { ok: true }; }, errOf);
      });
    },
    /** "I checked my History: it was not sent" (0.19.241, as released 0.18.217): for a payment that may have gone through, a
     *  question naming the amount, the token id and the vendor's address whole; a yes offers Retry again. → { ok } | { cancelled } | { err }. */
    notSent: function (api, ui, o) {
      var tok = shop.token(o || {});
      return Promise.resolve(ui.confirm(I18N.t("Not sent?"), I18N.t("Confirm only if your History shows NO payment for this order:\n\nAmount\n{amount} {cur}\n\nToken id\n{tokenid}\n\nVendor's payment address\n{vendorAddress}\n\nThis offers Retry again. If the payment did go through, paying again pays twice.",
        { amount: String(o.amount), cur: shop.cur(o.currency), tokenid: String(tok.tokenid || o.tokenid || ""), vendorAddress: String(o.vendorAddress || "") }), I18N.t("It was not sent"))).then(function (yes) {
        if (!yes) return { cancelled: true };
        return api.shopNotSent(o.ref).then(function () { return { ok: true }; }, errOf);
      });
    },
    /** The one status a vendor may set next (the screens before allowed exactly this): none before payment (or, for an order that
     *  does not match the vendor's listing, before the vendor checked it by hand: 0.19.166), none for an enquiry. */
    nextStatus: function (o) {
      if (!o || o.status === "INQUIRY" || !(o.paid || o.handChecked)) return null;
      var rank = { PAID: -1, CONFIRMED: 0, SHIPPED: 1, DELIVERED: 2 }, cur = rank[o.status] != null ? rank[o.status] : -1;
      return ["CONFIRMED", "SHIPPED", "DELIVERED"][cur + 1] || null;
    },
    advance: function (api, ref, status) { return api.shopAdvance(ref, status).then(function () { return { ok: true }; }, errOf); },
    /** → null when there is nothing to send. */
    reply: function (api, ref, typed) { var t = text(typed); if (!t) return Promise.resolve(null); return api.shopReply(ref, t).then(function () { return { ok: true }; }, errOf); },
    /** A saved or imported shop as a Studio draft: typed products and NFT listings apart (an NFT listing keyed as the phone keys it:
     *  token, token#edition, token#ALL), each NFT product kept whole (orig) so a save writes back every field it had; a shop whose
     *  delivery rows are not this app's three (a phone Studio's uk / intl / digital, with their own labels) keeps its own rows. */
    draftOf: function (src) {
      var c = JSON.parse(JSON.stringify(src)), std = ["digital", "domestic", "international"], rowsIds = (c.shipping || []).map(function (x) { return x && x.id; });
      var own = rowsIds.length && rowsIds.join() !== std.join() && !(rowsIds.length === 1 && rowsIds[0] === "digital");
      var d = { shopId: c.shopId, shopName: c.shopName || "", about: c.about || "", currency: c.currency, vendorPublicId: c.vendorPublicId, vendorAddress: c.vendorAddress,
        shipping: own ? c.shipping.filter(function (x) { return x && typeof x === "object"; }).map(function (x) { return { id: String(x.id), label: String(x.label == null ? "" : x.label), fee: String(x.fee == null ? "0" : x.fee) }; }) : shop.normalizeShipping(c.shipping),
        keepShipping: !!own, products: [], nfts: {}, nftCols: {}, tab: "products", walletRead: false };
      (c.products || []).forEach(function (p) {
        if (!shop.isNft(p)) { d.products.push(p); return; }
        var idx = Number(p.nftStateIdx) || 0, bundle = Number(p.nftBundle) > 0, key = p.nftTokenId + (bundle ? "#ALL" : idx > 0 ? "#" + idx : "");
        d.nfts[key] = { key: key, id: p.id, tokenid: p.nftTokenId, idx: bundle ? 0 : idx, bundle: bundle, name: p.name, description: p.description || "", price: String(p.price), units: String(p.maxUnits || 1), listed: true, image: shop.image(p.image),
          supply: Number(p.nftSupply) || 0, ticker: p.nftTicker || "", ext: p.nftExternalUrl || "", collection: p.nftCollection || "", pieces: Number(p.nftPieces) || 0, orig: p };
      });
      (c.nftCollections || []).forEach(function (k) { if (k && k.tokenid) d.nftCols[k.tokenid] = { name: k.name || "", size: Number(k.size) || 0, icon: shop.image(k.icon) }; });
      if (Object.keys(d.nfts).length && !d.products.length) d.tab = "nfts";
      return d;
    },
    /** The NFT listings of a Studio draft that go into its shop, in the order they were listed. */
    nftListed: function (d) { return Object.keys((d && d.nfts) || {}).map(function (k) { return d.nfts[k]; }).filter(function (l) { return l && l.listed; }); },
    /** One NFT listing as the phone Studio's schema-v3 product (MainActivity.captureExport): the token it sells, and a StateNFT piece's
     *  edition (nftStateIdx) or the complete collection (nftBundle, nftPieces), with the collection's name and size. Counts are numbers. */
    nftProduct: function (l) {
      var p = { id: l.id, name: l.name, description: l.description || "", mode: "units", price: String(l.price), maxUnits: 1, image: l.image || "", nftTokenId: l.tokenid };
      var ext = /^https?:\/\//.test(String(l.ext || "")) ? String(l.ext) : "";
      if (l.bundle) { p.nftBundle = 1; p.nftPieces = Number(l.pieces) || 0; p.nftCollection = String(l.collection || ""); p.nftSupply = Number(l.supply) || 0; }
      else if (Number(l.idx) > 0) { p.nftStateIdx = Number(l.idx); p.nftCollection = String(l.collection || ""); p.nftSupply = Number(l.supply) || 0; }
      else { p.maxUnits = Math.max(1, Number(l.units) || 1); p.nftSupply = Number(l.supply) || 0; if (l.ticker) p.nftTicker = String(l.ticker); }
      if (ext) p.nftExternalUrl = ext;
      if (l.orig && typeof l.orig === "object") { var o = JSON.parse(JSON.stringify(l.orig)); delete o.image; return Object.assign(o, p); }   // a field this app does not edit is written back as it came
      return p;
    },
    /** The .shop a Studio draft becomes. A shop of regular goods only is written exactly as before; one with NFT listings is the phone
     *  Studio's schema 3 (0.20.42): NFT-only is shopType "nft" with the one "Digital / on-chain delivery" row (the phone's), a mixed one
     *  keeps the three delivery rows; nftCollections names each StateNFT collection a listing sells from. About only when written. */
    cfgOf: function (d) {
      var nfts = shop.nftListed(d), typed = d.products.filter(function (p) { return p.name && Number(p.price) > 0; });
      var cfg = { shopName: d.shopName, shopId: d.shopId || shop.slug(d.shopName), vendorPublicId: d.vendorPublicId, vendorAddress: d.vendorAddress,
        currency: d.currency, tokenid: d.currency === "Minima" ? "0x00" : MXUSD,
        shipping: nfts.length && !typed.length ? [{ id: "digital", label: "Digital / on-chain delivery", fee: "0" }] : d.keepShipping ? d.shipping.map(function (x) { return { id: x.id, label: x.label, fee: String(x.fee == null || x.fee === "" ? "0" : x.fee) }; }) : shop.normalizeShipping(d.shipping),
        products: typed.map(function (p) { return { id: p.id, name: p.name, description: p.description || "", mode: "units", price: String(p.price), maxUnits: String(Number(p.maxUnits) || 10), image: p.image || "" }; }) };
      if (text(d.about)) cfg.about = text(d.about);
      if (nfts.length) {
        cfg.schema = 3; if (!typed.length) cfg.shopType = "nft";
        cfg.products = cfg.products.concat(nfts.map(shop.nftProduct));
        var seen = {}, cols = [];
        nfts.forEach(function (l) { if ((l.bundle || Number(l.idx) > 0) && !seen[l.tokenid]) { seen[l.tokenid] = 1; var c = (d.nftCols && d.nftCols[l.tokenid]) || {}; cols.push({ tokenid: l.tokenid, name: String(c.name || l.collection || ""), size: Number(c.size || l.supply) || 0, icon: c.icon || "" }); } });
        if (cols.length) cfg.nftCollections = cols;
      }
      return cfg;
    },
    /** What is wrong with a draft's NFT listings before it is saved; "" = nothing (the phone Studio's export refusals). */
    nftProblem: function (d) {
      var nfts = shop.nftListed(d);
      if (nfts.length && !d.walletRead) return I18N.t("Refresh your wallet before saving NFT listings.");
      for (var i = 0; i < nfts.length; i++) {
        var l = nfts[i];
        if (!plain(String(l.price)) || !/[1-9]/.test(String(l.price))) return I18N.t("Set a price for {name}.", { name: String(l.name).slice(0, 80) });
        if ((l.bundle || Number(l.idx) > 0) && !(Number(l.supply) > 0)) return I18N.t("{name} has no edition size. Refresh the gallery.", { name: String(l.name).slice(0, 80) });
        if (l.bundle && !(Number(l.pieces) > 0)) return I18N.t("{name} has no pieces left. Refresh the gallery.", { name: String(l.name).slice(0, 80) });
      }
      return "";
    },
    /** Studio's Import .shop (0.20.42; the phone Inbox's "import the .shop you published"): one of MY shops, made here or on the phone,
     *  saved as it is (every field kept; the earlier signature dropped: an export signs again). Another vendor's file is refused. */
    importOwn: function (api, cfg, myId) {
      if (!cfg) return Promise.resolve({ cancelled: true });
      if (!myId || String(cfg.vendorPublicId || "").toLowerCase() !== String(myId).toLowerCase()) return Promise.resolve({ err: I18N.t("This .shop is not one of your shops: its vendor key is not this node's shop key."), refused: true });
      var why = shop.problem(cfg); if (why) return Promise.resolve({ err: why, refused: true });
      var c = JSON.parse(JSON.stringify(cfg)); delete c.listingSealed;
      return api.shopSave(c).then(function (r) { return { ok: true, shop: c, dropped: (r && r.droppedPictures) || cfg.droppedPictures || [] }; }, errOf);
    },
    save: function (api, d) {
      if (!d.shopName) return Promise.resolve({ err: I18N.t("Give the shop a name") });
      if (!d.products.length && !shop.nftListed(d).length) return Promise.resolve({ err: I18N.t("Add at least one product") });
      var nftWhy = shop.nftProblem(d); if (nftWhy) return Promise.resolve({ err: nftWhy });
      var cfg = shop.cfgOf(d), wasNew = !d.shopId, why = shop.problem(cfg);
      if (why) return Promise.resolve({ err: why });
      return api.shopSave(cfg).then(function (r) {
        var dropped = (r && r.droppedPictures) || [];   // a picture over its size is removed whole and named (0.20.42)
        if (!wasNew) return dropped.length ? { ok: true, dropped: dropped } : { ok: true };
        return api.shopExport(shop.exportJson(cfg), cfg.shopId).then(function (p) { return dropped.length ? { ok: true, exported: p || "", dropped: dropped } : { ok: true, exported: p || "" }; });
      }).catch(errOf);
    },
    /** The Inbox's orders as a CSV file, the phone Inbox's columns (MainActivity.writeCsv). A cell that a spreadsheet would read as a
     *  formula (= + - @ first) is written with a ' before it. Date: yyyy-mm-dd hh:mm, local time. */
    csv: function (orders) {
      var cell = function (v) { var s = String(v == null ? "" : v); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      var two = function (n) { return (n < 10 ? "0" : "") + n; };
      var when = function (ms) { var d = new Date(Number(ms) || 0); return Number(ms) > 0 ? d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes()) : ""; };
      var product = function (o) { return (o.items || []).filter(Boolean).map(function (i) { return String(i.product) + (Number(i.quantity) > 1 ? " x" + i.quantity : ""); }).join(", "); };
      var rows = ["ref,status,product,total,currency,paid,paidAmount,shipping,delivery,buyerKey,date"];
      (orders || []).forEach(function (o) { rows.push([o.ref, o.status, product(o), o.amount, shop.cur(o.currency), o.paid ? "yes" : "no", o.paidAmount || "", o.shipping || "", o.delivery || "", o.counterparty || "", when(o.date)].map(cell).join(",")); });
      return rows.join("\n") + "\n";
    }
  };

  // ---- Web Wallet (main/webwallet.js) ----
  var ww = {
    problem: function (f) { if (!text(f.to)) return I18N.t("Enter a recipient address"); if (!(Number(text(f.amount)) > 0)) return I18N.t("Enter a valid amount"); return ""; },
    validUses: function (typed, minimum, last = 262143) {
      return typeof typed === "string" && /^\d{1,15}$/.test(typed) &&
        Number.isSafeInteger(minimum) && minimum >= 0 &&
        Number(typed) >= minimum && Number(typed) <= last;
    },
    /** → the main process's answer ({ ok, txnid } | { ambiguous, message } | { message }), or { err } when it threw. */
    send: function (api, f) { return api.wwSend({ seed: f.seed, to: text(f.to), amount: text(f.amount), tokenid: f.tokenid, keyuses: f.keyuses }).catch(function (e) { return { message: String((e && e.message) || I18N.t("Send failed")) }; }); }
  };

  // ---- KeyUses (main/keyuses.js): what the audit's answer is SHOWN as. Pandamonium's KeyUses 0.1.4, MainActivity. ----
  // Wording: apks/base localization bear_strings.xml (l10n_keyuses_*), with the phone-only parts taken out.
  var KU = {
    reuseTitle: L_("Key re-use detected: move these funds now"), riskTitle: L_("Classic counter is behind recorded usage"),
    riskBody: L_("The archive shows more spend blocks than the stored classic counter. Review these keys before signing again. Block-based leaf positions are not compared with spend counts."),
    causes: L_("Common causes"), causesBody: L_("Independent signers using the same seed, restoring an old counter, or restoring an older wallet snapshot can reuse a one-time key. This audit never changes counters or signs transactions."),
    multiTitle: L_("Address signed more than once: not proven safe"),
    okTitle: L_("No known key reuse was found in the checked keys."), partial: L_("Audit needs review"),
    incomplete: L_("Some public audit results are missing or inconsistent. Those rows remain unknown. Confirmed reuse findings still apply."),
    explain: L_("Each one-time signing leaf must sign only once. Classic keys use counters; block-based keys use block-derived positions. The audit combines archive spend counts with witnessed reuse reports for both families. USED/UNUSED describes the archive history; it does not verify a local signing counter."),
    blockLabel: L_("Node seed · block-based"), blockNote: L_("Block-based keys use a block-derived leaf position. A classic keyuses recovery estimate does not apply to these keys."),
    reco: L_("Classic recovery estimate: review before use"), keyAudit: L_("Key audit"),
    mismatch: L_("The server’s address differs from the locally derived address. Treat the audit as incomplete."),
    exhaustion: L_("A key is near its signature capacity. Review it before signing again."),
    // said INSIDE the verdict, beside the checked scope: L_("no reuse in the checked keys") is not a clean bill for the keys that were not checked
    gap: L_("Not checked here: the keys this wallet's seed gives in the other key mode (the phone checks 64 classic and 32 block-based keys derived from the seed), and minimaWallet's keys. If this seed was ever used in the other mode or in another wallet app, those keys can have been reused and this result does not show it.")
  };
  var keyuses = {
    COPY: KU, UNAVAILABLE: L_("The node’s keys could not be read. Check that the node is running, then run the audit again."),
    /** A count the node or the server gave, grouped as the phone groups it; null (nothing was read) is said in words, never as 0. */
    num: function (v) { return typeof v === "number" && isFinite(v) ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : I18N.t("Not read"); },
    // The two key shapes, as main/keyuses.js SHAPES (a test holds the two copies together). A classic key's counter is a
    // count of SIGNATURES; a block-based key's is its KEY BLOCK POSITION (it follows the chain's block number), which is
    // not a count of signatures and is never set beside a classic count.
    SHAPES: { classic: { size: 64, depth: 3, maxuses: 262144 }, block: { size: 128, depth: 4, maxuses: 268435456 } },
    /**
     * The node's key list (`keys action:list`) by family → { classic, block }, each null or { used, cap, count } with
     * `used` the highest counter of that family. → null when the list is empty or ANY row is not exactly a classic or a
     * block key with a whole counter: an unread counter is never shown as 0 and no capacity is assumed.
     */
    families: function (keys) {
      var whole = function (v) { if (typeof v === "number") return Number.isSafeInteger(v) ? v : null; return typeof v === "string" && /^-?\d{1,15}(\.0+)?$/.test(v) ? Number(v.split(".")[0]) : null; };
      if (!Array.isArray(keys) || !keys.length) return null;
      var out = { classic: null, block: null };
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i] || {}, size = whole(k.size), depth = whole(k.depth), cap = whole(k.maxuses), used = whole(k.uses), fam = null;
        for (var f in keyuses.SHAPES) if (keyuses.SHAPES[f].size === size && keyuses.SHAPES[f].depth === depth && keyuses.SHAPES[f].maxuses === cap) fam = f;
        if (!fam || used == null || used < 0) return null;
        if (!out[fam]) out[fam] = { used: used, cap: cap, count: 0 };
        out[fam].count++; if (used > out[fam].used) out[fam].used = used;
      }
      return out;
    },
    /** Settings' "Signing keys" card from families(): one line per family the wallet has. Only a classic line has a share, a bar and the 80% warning. */
    signing: function (f) {
      var rows = [], n = function (c) { return keyuses.num(c) + (" " + I18N.t(c === 1 ? "key" : "keys")); };
      if (f && f.classic) { var pct = Math.min(100, Math.floor(f.classic.used * 100 / f.classic.cap));
        rows.push({ family: "classic", label: I18N.t("Classic keys: most-used key"), value: I18N.t("{used} of {cap} signatures · {count}", { used: keyuses.num(f.classic.used), cap: keyuses.num(f.classic.cap), count: n(f.classic.count) }), pct: pct, warn: pct >= 80,
          note: pct >= 80 ? I18N.t("A classic signing key is {pct}% used. Generate fresh keys or restore with the correct key uses before it is exhausted.", { pct: pct }) : "" }); }
      if (f && f.block) rows.push({ family: "block", label: I18N.t("Block-based keys: key block position"), value: I18N.t("position {used} of {cap} · {count}", { used: keyuses.num(f.block.used), cap: keyuses.num(f.block.cap), count: n(f.block.count) }), pct: null, warn: false,
        note: I18N.t("A block-based key's position follows the chain's block number. It is not a count of signatures, so it is not compared with classic keys.") });
      return rows;
    },
    /** The status chip of one row (MainActivity.row): → { label, tone: "ok" | "warn" | "risk" }. */
    chip: function (r) {
      // 0.20.77: any confirmed re-use is red (one is enough to forge); 2+ signatures are never green (not provably fresh leaves)
      if (r.reused) return { label: I18N.t("REUSED{reuseCount}", { reuseCount: (r.reuseCount > 0 ? " ×" + r.reuseCount : "") }), tone: "risk" };
      if (r.risk) return { label: I18N.t("AT RISK"), tone: "risk" };
      if (!r.checked) return { label: I18N.t("Unknown"), tone: "warn" };
      if (r.sigs >= 2) return { label: I18N.t("USED ×{sigs}", { sigs: keyuses.num(r.sigs) }), tone: "warn" };
      return { label: r.sigs > 0 ? I18N.t("USED {sigs}", { sigs: keyuses.num(r.sigs) }) : I18N.t("UNUSED"), tone: "ok" };
    },
    /** The verdict card (MainActivity.verdictCard, addRecoBlocks): → { tone, title, body, blocks: [{ label, body } | { label, cmd }] }. */
    verdict: function (r) {
      var out, reco = function (b) {
        if (r.complete && r.classicKeys > 0 && r.recommendedKeyUses < 262144) b.push({ label: KU.reco, cmd: "keyuses:" + r.recommendedKeyUses });
        if (r.blockKeys > 0) b.push({ label: KU.blockLabel, body: KU.blockNote });
        return b;
      };
      if (r.verdict === "REUSE_RISK")   // any count: one re-use is enough to forge (a FutureCash stake was stolen this way, 16 Dec 2026)
        out = { tone: "risk", title: KU.reuseTitle, body: I18N.t("Witness-confirmed re-use of a one-time leaf (worst case: {worstReuse} uses). One re-use is enough to forge: the earlier signatures are public in block-explorer archives, and on 16 Dec 2026 a matured FutureCash stake was stolen from an address whose leaf had been re-used just once. Move all funds from the affected addresses to a wallet from a brand-new seed now, and retire the old keys.", { worstReuse: keyuses.num(r.worstReuse) }),
          blocks: [{ label: KU.causes, body: KU.causesBody }] };   // the advice there is to move, so no keyuses estimate is shown (as the original)
      else if (r.verdict === "RISK_HEURISTIC") out = { tone: "risk", title: KU.riskTitle, body: KU.riskBody, blocks: reco([{ label: KU.causes, body: KU.causesBody }, { label: KU.keyAudit, body: KU.riskBody }]) };
      else if (r.verdict === "MULTI_SIGNED") out = { tone: "warn", title: KU.multiTitle, body: I18N.t("Addresses here that signed in 2 or more blocks: {n}. That is safe only if every signature used a fresh one-time leaf. The witness archive found no leaf signed twice, but it cannot see every past signature (nothing before Aug 2024). If this seed was ever restored with too low a keyuses, run on two devices, or rolled back, treat it as re-used and move the funds to a brand-new seed.", { n: keyuses.num(r.multiSigned) }),
        blocks: reco([]) };
      else out = { tone: r.complete ? "ok" : "warn", title: r.complete ? KU.okTitle : KU.partial, body: r.complete ? KU.explain : KU.incomplete, blocks: reco([]) };
      out.scope = I18N.t("Checked scope: {classic} classic · {block} block-based keys held by this node.", { classic: keyuses.num(r.classicKeys), block: keyuses.num(r.blockKeys) });
      out.gap = KU.gap;
      return out;
    },
    /** The table's sections (renderKeySections): classic keys, then block keys; empty ones left out; rows numbered inside each. */
    sections: function (r) {
      return [["classic", I18N.t("Classic keys")], ["block", I18N.t("Blocks-as-keyuses keys")]].map(function (g) {
        var rows = r.rows.filter(function (x) { return x.family === g[0]; });
        return { family: g[0], title: g[1] + " · 1–" + rows.length, rows: rows };
      }).filter(function (s) { return s.rows.length; });
    }
  };

  // ---- Minima Explorer (main/explorer.js): how chain data is READ for the screen. Pandamonium's blockexplorer Util + MainActivity. ----
  var digits = function (v) { v = typeof v === "number" && isFinite(v) ? String(v) : v; return typeof v === "string" && /^[0-9]{1,18}$/.test(v) ? v.replace(/^0+(?=\d)/, "") : ""; };
  var explorer = {
    PAGE: 16, FETCH_GAP_MS: 60, MAX_LIVE_GAP: 5,   // MainActivity's constants: blocks per page, the pause between two block reads, the gap above which the list starts again
    /** What the search box holds (MainActivity.doSearch): → { kind: "block" | "txpow" | "address", arg } , { kind: "bad" } or null for nothing typed. */
    classify: function (q) {
      q = text(q); if (!q) return null;
      if (/^[0-9]+$/.test(q)) return q.length > 15 ? { kind: "bad" } : { kind: "block", arg: digits(q) };
      if (/^0x[0-9a-fA-F]+$/.test(q)) return { kind: "txpow", arg: q };          // a TxPoW id or an address: the id is tried first
      if (/^Mx[0-9A-Za-z]+$/.test(q)) return { kind: "address", arg: q };
      return { kind: "bad" };
    },
    /** 1234567 → "1,234,567", from the digits themselves; "" for anything that is not a whole number. */
    groupNum: function (v) { return digits(v).replace(/\B(?=(\d{3})+(?!\d))/g, ","); },
    isMinima: function (tid) { return tid == null || tid === "" || tid === "0x00"; },
    /** Util.tidyAmount: trailing zeros off a decimal string. The node's own digits; no number is made of them. */
    tidyAmount: function (a) {
      a = a == null ? "" : String(a); if (!a) return "0";
      if (a.indexOf(".") < 0) return a;
      a = a.replace(/0+$/, "").replace(/\.$/, "");
      return a || "0";
    },
    /** Util.coinAmount: a token's human figure is `tokenamount`; Minima's is `amount`. */
    coinAmount: function (c) { c = c || {}; return !explorer.isMinima(c.tokenid) && c.tokenamount != null && c.tokenamount !== "" ? explorer.tidyAmount(c.tokenamount) : explorer.tidyAmount(c.amount == null ? "0" : c.amount); },
    /** A coin's token name as its creator wrote it (a string, or an object with a name), or "". Untrusted: the screen shows the token id beside it. */
    tokenName: function (c) { var t = c && c.token, n = t && t.name; n = n && typeof n === "object" ? n.name : n; return typeof n === "string" && n.charAt(0) !== "{" ? n : ""; },
    height: function (txpow) { return digits(txpow && txpow.header && txpow.header.block); },
    timeMilli: function (txpow) { var d = digits(txpow && txpow.header && txpow.header.timemilli); return d ? Number(d) : 0; },
    /** How many transactions a block row counts (BlockAdapter): the list, plus its own when the TxPoW is one. */
    txCount: function (txpow) { var l = txpow && txpow.body && txpow.body.txnlist; return (Array.isArray(l) ? l.length : 0) + (txpow && txpow.istransaction === true ? 1 : 0); },
    /** The BLOCK TIME tile: seconds per block from the node's blocks-per-second figure, cut to one decimal. "" when it was not given. */
    blockTime: function (speed) { var s = Number(speed); if (!(s > 0) || !isFinite(s)) return ""; var t = Math.floor(10 / s); return Math.floor(t / 10) + "." + (t % 10) + " s"; },
    /** The found record's page (showTxpowSmart): a block gets the block page, anything else the transaction page. */
    pageOf: function (txpow) { return txpow && txpow.isblock === true ? "block" : "txn"; },
    /** The confirmations line under a transaction, from the reply to `txpow onchain:` (showTxnDetail). */
    onchain: function (j) {
      var r = j && j.status === true && j.response;
      if (r && r.found === true) return { ok: true, text: I18N.t("✓ on chain · block {block} · confirmations: {confirmations}", { block: (digits(r.block) || "?"), confirmations: (digits(r.confirmations) || "?") }) };
      return { ok: false, text: I18N.t("not found on chain (mempool or pruned)") };
    }
  };

  return { eth: eth, vestr: vestr, shop: shop, ww: ww, keyuses: keyuses, explorer: explorer };
});
